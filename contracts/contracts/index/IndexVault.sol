// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IFusionExecutionV2} from "../common/IFusionExecutionV2.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

/// @notice Deposit-driven basket shares. No prefunded share inventory, launch buy,
/// admin backing withdrawal, or price oracle is needed for proportional issuance.
/// Only explicitly deposited backing participates in accounting; unsolicited
/// token transfers do not alter share issuance or redemption entitlements.
contract IndexVault is ERC20, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    error InvalidConfiguration();
    error Unauthorized();
    error Inactive();
    error InvalidAmount();
    error Slippage();
    error BalanceMismatch();

    address public immutable factory;
    address public immutable settlementToken;
    IFusionExecutionV2 public immutable executor;
    uint256 public immutable shareScale;
    address public creator;
    string private portfolioName;
    string private portfolioSymbol;
    string public metadataURI;
    bool public funded;
    bool public closed;
    address[] private assets;
    mapping(address => uint256) private collateral;
    mapping(address => bytes) private paths;

    event Deposited(address indexed holder, uint256 shares, uint256 spentQuote, uint256[] amounts);
    event Redeemed(address indexed holder, uint256 shares, uint256 receivedQuote, uint256[] amounts);
    event Closed();

    constructor(address factory_, address quote, IFusionExecutionV2 execution) ERC20("", "") {
        if (factory_ == address(0) || quote.code.length == 0 || address(execution).code.length == 0)
            revert InvalidConfiguration();
        uint8 decimals_ = IERC20Metadata(quote).decimals();
        if (decimals_ > 18) revert InvalidConfiguration();
        factory = factory_;
        settlementToken = quote;
        executor = execution;
        shareScale = 10 ** (18 - decimals_);
        // Lock implementation. Clone storage starts unfunded.
        funded = true;
        closed = true;
    }
    function name() public view override returns (string memory) { return portfolioName; }
    function symbol() public view override returns (string memory) { return portfolioSymbol; }
    function constituents() external view returns (address[] memory) { return assets; }
    function collateralBalance(address asset) external view returns (uint256) { return collateral[asset]; }
    function executionRoute(address asset) public view returns (IFusionExecutionV2.Route memory) {
        if (paths[asset].length == 0) revert InvalidConfiguration();
        return abi.decode(paths[asset], (IFusionExecutionV2.Route));
    }
    modifier active() { if (!funded || closed || totalSupply() == 0) revert Inactive(); _; }
    function _deadline(uint256 deadline) private view { if (block.timestamp > deadline) revert Slippage(); }

    /// @dev Factory transfers exactly maxQuote before initialization. Any tokens
    /// sent to a predicted clone earlier remain excluded from accounting.
    function initialize(address creator_, string calldata name_, string calldata symbol_, string calldata uri,
        address[] calldata assets_, uint256[] calldata amounts, IFusionExecutionV2.Route[] calldata routes,
        uint256 maxQuote, uint256 deadline) external nonReentrant returns (uint256 spent, uint256 shares)
    {
        if (msg.sender != factory) revert Unauthorized();
        _deadline(deadline);
        if (funded || creator_ == address(0) || bytes(name_).length == 0 || bytes(name_).length > 100
            || bytes(symbol_).length == 0 || bytes(symbol_).length > 25 || bytes(uri).length > 2048
            || assets_.length == 0 || assets_.length > 10 || amounts.length != assets_.length
            || routes.length != assets_.length || maxQuote == 0) revert InvalidConfiguration();
        creator = creator_;
        portfolioName = name_;
        portfolioSymbol = symbol_;
        metadataURI = uri;
        for (uint256 i; i < assets_.length; ++i) {
            address asset = assets_[i];
            if (asset == address(this) || asset.code.length == 0 || amounts[i] == 0 || paths[asset].length != 0)
                revert InvalidConfiguration();
            if (asset == settlementToken) {
                if (routes[i].protocol != IFusionExecutionV2.Protocol.V4 || routes[i].v4.length != 0
                    || routes[i].tokens.length != 0 || routes[i].fees.length != 0) revert InvalidConfiguration();
            } else executor.validateTypedRoute(routes[i], settlementToken, asset);
            assets.push(asset);
            paths[asset] = abi.encode(routes[i]);
        }
        spent = _buy(amounts, maxQuote, deadline);
        shares = spent * shareScale;
        if (shares == 0) revert InvalidAmount();
        funded = true;
        _mint(creator_, shares);
        ExactERC20.transfer(IERC20(settlementToken), address(this), creator_, maxQuote - spent);
        emit Deposited(creator_, shares, spent, amounts);
    }

    function previewDeposit(uint256 shares) public view active returns (uint256[] memory amounts) {
        if (shares == 0) revert InvalidAmount();
        amounts = new uint256[](assets.length);
        uint256 supply = totalSupply();
        for (uint256 i; i < assets.length; ++i)
            amounts[i] = Math.mulDiv(collateral[assets[i]], shares, supply, Math.Rounding.Ceil);
    }
    function previewRedeem(uint256 shares) public view active returns (uint256[] memory amounts) {
        uint256 supply = totalSupply();
        if (shares == 0 || shares > supply) revert InvalidAmount();
        amounts = new uint256[](assets.length);
        for (uint256 i; i < assets.length; ++i)
            amounts[i] = Math.mulDiv(collateral[assets[i]], shares, supply);
    }

    /// Mint an exact number of shares by buying the proportional basket with USDC.
    function depositQuote(uint256 shares, uint256 maxQuote, uint256 deadline) external nonReentrant active returns (uint256 spent) {
        _deadline(deadline);
        if (maxQuote == 0) revert InvalidAmount();
        uint256[] memory amounts = previewDeposit(shares);
        ExactERC20.transfer(IERC20(settlementToken), msg.sender, address(this), maxQuote);
        spent = _buy(amounts, maxQuote, deadline);
        _mint(msg.sender, shares);
        ExactERC20.transfer(IERC20(settlementToken), address(this), msg.sender, maxQuote - spent);
        emit Deposited(msg.sender, shares, spent, amounts);
    }
    function depositInKind(uint256 shares, uint256 deadline) external nonReentrant active {
        _deadline(deadline);
        uint256[] memory amounts = previewDeposit(shares);
        for (uint256 i; i < assets.length; ++i) {
            ExactERC20.transfer(IERC20(assets[i]), msg.sender, address(this), amounts[i]);
            collateral[assets[i]] += amounts[i];
        }
        _mint(msg.sender, shares);
        emit Deposited(msg.sender, shares, 0, amounts);
    }
    function redeemInKind(uint256 shares, uint256 deadline) external nonReentrant active {
        _deadline(deadline);
        uint256[] memory amounts = _burnBacking(shares);
        for (uint256 i; i < assets.length; ++i)
            ExactERC20.transfer(IERC20(assets[i]), address(this), msg.sender, amounts[i]);
        emit Redeemed(msg.sender, shares, 0, amounts);
    }
    function redeemQuote(uint256 shares, uint256 minQuote, uint256 deadline) external nonReentrant active returns (uint256 received) {
        _deadline(deadline);
        uint256[] memory amounts = _burnBacking(shares);
        for (uint256 i; i < assets.length; ++i) {
            address asset = assets[i];
            uint256 amount = amounts[i];
            if (amount == 0) continue;
            if (asset == settlementToken) { received += amount; continue; }
            uint256 beforeQuote = IERC20(settlementToken).balanceOf(address(this));
            uint256 beforeAsset = IERC20(asset).balanceOf(address(this));
            IFusionExecutionV2.Route memory route = executionRoute(asset);
            IERC20(asset).forceApprove(address(executor), amount);
            uint256 output;
            if (route.protocol == IFusionExecutionV2.Protocol.V3)
                output = executor.exactInputReverseV3(route, asset, settlementToken, amount, 0, address(this), deadline);
            else {
                PoolKey[] memory reverse = new PoolKey[](route.v4.length);
                for (uint256 j; j < reverse.length; ++j) reverse[j] = route.v4[reverse.length - 1 - j];
                route.v4 = reverse;
                output = executor.exactInputTyped(route, asset, settlementToken, amount, 0, address(this), deadline);
            }
            IERC20(asset).forceApprove(address(executor), 0);
            if (IERC20(asset).balanceOf(address(this)) + amount != beforeAsset
                || IERC20(settlementToken).balanceOf(address(this)) != beforeQuote + output) revert BalanceMismatch();
            received += output;
        }
        if (received < minQuote || received == 0) revert Slippage();
        ExactERC20.transfer(IERC20(settlementToken), address(this), msg.sender, received);
        emit Redeemed(msg.sender, shares, received, amounts);
    }
    function _burnBacking(uint256 shares) private returns (uint256[] memory amounts) {
        amounts = previewRedeem(shares);
        _burn(msg.sender, shares);
        bool nonzero;
        for (uint256 i; i < assets.length; ++i) {
            collateral[assets[i]] -= amounts[i];
            if (amounts[i] != 0) nonzero = true;
        }
        if (!nonzero) revert InvalidAmount();
        if (totalSupply() == 0) { closed = true; emit Closed(); }
    }
    function _buy(uint256[] memory amounts, uint256 budget, uint256 deadline) private returns (uint256 spent) {
        uint256 remaining = budget;
        for (uint256 i; i < assets.length; ++i) {
            address asset = assets[i];
            uint256 amount = amounts[i];
            if (amount == 0) revert InvalidAmount();
            if (asset == settlementToken) {
                if (amount > remaining) revert Slippage();
                remaining -= amount;
            } else {
                uint256 beforeQuote = IERC20(settlementToken).balanceOf(address(this));
                uint256 beforeAsset = IERC20(asset).balanceOf(address(this));
                IERC20(settlementToken).forceApprove(address(executor), remaining);
                uint256 input = executor.exactOutputTyped(executionRoute(asset), settlementToken, asset, amount,
                    remaining, address(this), deadline);
                IERC20(settlementToken).forceApprove(address(executor), 0);
                if (input == 0 || input > remaining || IERC20(settlementToken).balanceOf(address(this)) + input != beforeQuote
                    || IERC20(asset).balanceOf(address(this)) != beforeAsset + amount) revert BalanceMismatch();
                remaining -= input;
            }
            collateral[asset] += amount;
        }
        spent = budget - remaining;
    }
}
