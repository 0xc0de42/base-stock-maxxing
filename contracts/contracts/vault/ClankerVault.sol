// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {IClankerVaultExecution} from "./IClankerVaultExecution.sol";
import {VaultFeeEscrow} from "./VaultFeeEscrow.sol";
import {VaultFeePolicy} from "./VaultFeePolicy.sol";

interface IClankerVaultRegistry {
    function isVault(address vault) external view returns (bool);
}

/// @notice Basket shares purchased and redeemed against USDC. Only accounted assets back the shares.
contract ClankerVault is ERC20, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    error InvalidConfiguration();
    error Unauthorized();
    error Inactive();
    error InvalidAmount();
    error Slippage();
    error BalanceMismatch();

    uint256 public constant MAX_ASSETS = 10;
    uint256 public constant MAX_EXECUTION_LEGS = 20;
    uint256 public constant MAX_NESTING_DEPTH = 1;

    address public immutable factory;
    address public immutable settlementToken;
    IClankerVaultExecution public immutable executor;
    address public immutable protocolRecipient;
    uint256 public immutable shareScale;

    address public creator;
    string private portfolioName;
    string private portfolioSymbol;
    string public metadataURI;
    bool public funded;
    bool public closed;
    uint256 public nestingDepth;
    uint256 public executionLegCount;
    uint256 public cashBalance;
    VaultFeePolicy.Config public fees;
    VaultFeeEscrow public feeEscrow;

    address[] private assets;
    mapping(address => uint256) private collateral;
    mapping(address => bool) private admitted;
    mapping(address => bool) private child;

    struct Creation {
        string name;
        string symbol;
        string metadataURI;
        bytes32 salt;
        address[] assets;
        uint256[] amounts;
        uint256 maxQuote;
        uint256 deadline;
        VaultFeePolicy.Config fees;
    }

    event Deposited(address indexed holder, uint256 shares, uint256 spentQuote, uint256[] amounts);
    event Redeemed(address indexed holder, uint256 shares, uint256 receivedQuote, uint256[] amounts);
    event FeeCharged(address indexed holder, bool indexed isDeposit, uint256 gross, uint256 totalFee,
        uint256 protocolFee, uint256 creatorFee, uint256 accumulationFee);
    event CashReinvested(address indexed operator, uint256 proportionalShares, uint256 spentQuote, uint256[] amounts);
    event Closed();

    constructor(address factory_, address quote, IClankerVaultExecution execution, address protocolRecipient_)
        ERC20("", "")
    {
        if (factory_ == address(0) || quote.code.length == 0 || address(execution).code.length == 0
            || execution.settlementToken() != quote || protocolRecipient_ == address(0)
            || IERC20Metadata(quote).decimals() != 6) revert InvalidConfiguration();
        factory = factory_;
        settlementToken = quote;
        executor = execution;
        protocolRecipient = protocolRecipient_;
        shareScale = 1e12;
        // The implementation itself cannot be initialized. A clone starts unfunded.
        funded = true;
        closed = true;
    }

    modifier active() {
        if (!funded || closed || totalSupply() == 0) revert Inactive();
        _;
    }

    function name() public view override returns (string memory) { return portfolioName; }
    function symbol() public view override returns (string memory) { return portfolioSymbol; }
    function constituents() external view returns (address[] memory) { return assets; }
    function collateralBalance(address asset) external view returns (uint256) { return collateral[asset]; }

    /// @dev The factory transfers the gross cap before calling initialize.
    function initialize(address creator_, Creation calldata c) external nonReentrant returns (uint256 spent, uint256 shares) {
        if (msg.sender != factory) revert Unauthorized();
        _checkDeadline(c.deadline);
        if (funded || creator_ == address(0) || bytes(c.name).length == 0 || bytes(c.name).length > 100
            || bytes(c.symbol).length == 0 || bytes(c.symbol).length > 25 || bytes(c.metadataURI).length > 2048
            || c.assets.length == 0 || c.assets.length > MAX_ASSETS || c.amounts.length != c.assets.length
            || c.maxQuote == 0) revert InvalidConfiguration();
        VaultFeePolicy.validate(c.fees);

        creator = creator_;
        portfolioName = c.name;
        portfolioSymbol = c.symbol;
        metadataURI = c.metadataURI;
        fees = c.fees;
        feeEscrow = new VaultFeeEscrow(IERC20(settlementToken), address(this), protocolRecipient, creator_, creator_);
        for (uint256 i; i < c.assets.length; ++i) _admit(c.assets[i], c.amounts[i]);

        uint256 principal = _buy(c.amounts, VaultFeePolicy.netFromGross(c.maxQuote, c.fees.depositRate), c.deadline);
        shares = principal * shareScale;
        if (shares == 0) revert InvalidAmount();
        funded = true;
        _mint(creator_, shares);
        spent = _finishDeposit(creator_, principal, c.maxQuote, shares, c.amounts);
    }

    function previewDeposit(uint256 shares) public view active returns (uint256[] memory amounts) {
        if (shares == 0) revert InvalidAmount();
        amounts = _proportional(shares, Math.Rounding.Ceil);
    }

    function previewRedeem(uint256 shares) public view active returns (uint256[] memory amounts) {
        if (shares == 0 || shares > totalSupply()) revert InvalidAmount();
        amounts = _proportional(shares, Math.Rounding.Floor);
    }

    function previewCash(uint256 shares, bool isDeposit) public view active returns (uint256) {
        if (shares == 0 || (!isDeposit && shares > totalSupply())) revert InvalidAmount();
        return Math.mulDiv(cashBalance, shares, totalSupply(), isDeposit ? Math.Rounding.Ceil : Math.Rounding.Floor);
    }

    function previewFee(uint256 gross, bool isDeposit) external view virtual active returns (VaultFeePolicy.Breakdown memory) {
        return VaultFeePolicy.split(gross, isDeposit ? fees.depositRate : fees.withdrawalRate, fees.accumulationBps);
    }

    function previewExitFee(uint256 gross, uint256 shares) external view virtual active returns (VaultFeePolicy.Breakdown memory) {
        if (shares == 0 || shares > totalSupply()) revert InvalidAmount();
        return VaultFeePolicy.split(gross, fees.withdrawalRate, shares == totalSupply() ? 0 : fees.accumulationBps);
    }

    function depositQuote(uint256 shares, uint256 maxQuote, uint256 deadline)
        external nonReentrant active returns (uint256 spent)
    {
        _checkDeadline(deadline);
        if (maxQuote == 0) revert InvalidAmount();
        uint256[] memory amounts = previewDeposit(shares);
        uint256 requiredCash = previewCash(shares, true);
        uint256 principalCap = VaultFeePolicy.netFromGross(maxQuote, fees.depositRate);
        if (requiredCash > principalCap) revert Slippage();
        ExactERC20.transfer(IERC20(settlementToken), msg.sender, address(this), maxQuote);
        uint256 principal = requiredCash + _buy(amounts, principalCap - requiredCash, deadline);
        cashBalance += requiredCash;
        _mint(msg.sender, shares);
        spent = _finishDeposit(msg.sender, principal, maxQuote, shares, amounts);
    }

    function redeemQuote(uint256 shares, uint256 minQuote, uint256 deadline)
        external nonReentrant active returns (uint256 received)
    {
        _checkDeadline(deadline);
        uint256[] memory amounts = previewRedeem(shares);
        uint256 gross = previewCash(shares, false);
        cashBalance -= gross;
        _burn(msg.sender, shares);
        for (uint256 i; i < assets.length; ++i) {
            uint256 amount = amounts[i];
            if (amount == 0) continue;
            address asset = assets[i];
            collateral[asset] -= amount;
            gross += asset == settlementToken ? amount : _sell(asset, amount, deadline);
        }
        if (gross == 0) revert InvalidAmount();

        bool finalExit = totalSupply() == 0;
        VaultFeePolicy.Breakdown memory fee = VaultFeePolicy.split(gross, fees.withdrawalRate,
            finalExit ? 0 : fees.accumulationBps);
        received = gross - fee.totalFee;
        if (received == 0 || received < minQuote) revert Slippage();
        _creditFee(msg.sender, false, gross, fee);
        ExactERC20.transfer(IERC20(settlementToken), address(this), msg.sender, received);
        emit Redeemed(msg.sender, shares, received, amounts);
        if (finalExit) {
            closed = true;
            emit Closed();
        }
    }

    /// @notice Spend accounted cash on the proportional basket amounts shown by previewRedeem.
    /// @dev The creator supplies a live price cap. No shares are issued and no assets leave for the creator.
    function reinvestCash(uint256 proportionalShares, uint256 maxCash, uint256 deadline)
        external nonReentrant active returns (uint256 spent)
    {
        if (msg.sender != creator) revert Unauthorized();
        _checkDeadline(deadline);
        if (maxCash == 0 || maxCash > cashBalance) revert InvalidAmount();
        uint256[] memory amounts = previewRedeem(proportionalShares);
        spent = _buy(amounts, maxCash, deadline);
        cashBalance -= spent;
        emit CashReinvested(msg.sender, proportionalShares, spent, amounts);
    }

    function _admit(address asset, uint256 amount) private {
        if (asset == address(this) || asset.code.length == 0 || amount == 0 || admitted[asset])
            revert InvalidConfiguration();
        uint256 legs = 1;
        if (IClankerVaultRegistry(factory).isVault(asset)) {
            ClankerVault nested = ClankerVault(asset);
            if (nested.factory() != factory || nested.settlementToken() != settlementToken || !nested.funded()
                || nested.closed() || nested.nestingDepth() >= MAX_NESTING_DEPTH) revert InvalidConfiguration();
            child[asset] = true;
            nestingDepth = 1;
            legs = nested.executionLegCount();
        } else if (asset != settlementToken && !executor.isAssetSupported(asset)) revert InvalidConfiguration();
        executionLegCount += legs;
        if (executionLegCount > MAX_EXECUTION_LEGS) revert InvalidConfiguration();
        admitted[asset] = true;
        assets.push(asset);
    }

    function _proportional(uint256 shares, Math.Rounding rounding) private view returns (uint256[] memory amounts) {
        amounts = new uint256[](assets.length);
        uint256 supply = totalSupply();
        for (uint256 i; i < assets.length; ++i)
            amounts[i] = Math.mulDiv(collateral[assets[i]], shares, supply, rounding);
    }

    function _finishDeposit(address holder, uint256 principal, uint256 cap, uint256 shares, uint256[] memory amounts)
        private returns (uint256 gross)
    {
        gross = VaultFeePolicy.grossForPrincipal(principal, fees.depositRate);
        VaultFeePolicy.Breakdown memory fee = VaultFeePolicy.split(gross, fees.depositRate, fees.accumulationBps);
        if (gross > cap || gross - fee.totalFee != principal) revert Slippage();
        _creditFee(holder, true, gross, fee);
        ExactERC20.transfer(IERC20(settlementToken), address(this), holder, cap - gross);
        emit Deposited(holder, shares, gross, amounts);
    }

    function _creditFee(address holder, bool isDeposit, uint256 gross, VaultFeePolicy.Breakdown memory fee) internal virtual {
        cashBalance += fee.accumulationFee;
        uint256 payableFee = fee.creatorFee + fee.protocolFee;
        if (payableFee != 0) {
            IERC20 quote = IERC20(settlementToken);
            quote.forceApprove(address(feeEscrow), payableFee);
            feeEscrow.credit(fee.protocolFee, fee.creatorFee);
            quote.forceApprove(address(feeEscrow), 0);
        }
        emit FeeCharged(holder, isDeposit, gross, fee.totalFee, fee.protocolFee, fee.creatorFee, fee.accumulationFee);
    }

    function _buy(uint256[] memory amounts, uint256 budget, uint256 deadline) private returns (uint256 spent) {
        uint256 remaining = budget;
        for (uint256 i; i < assets.length; ++i) {
            uint256 amount = amounts[i];
            if (amount == 0) revert InvalidAmount();
            address asset = assets[i];
            uint256 cost = asset == settlementToken ? amount : _buyAsset(asset, amount, remaining, deadline);
            if (cost == 0 || cost > remaining) revert Slippage();
            remaining -= cost;
            collateral[asset] += amount;
        }
        spent = budget - remaining;
    }

    function _buyAsset(address asset, uint256 amount, uint256 cap, uint256 deadline) private returns (uint256 cost) {
        if (cap == 0) revert Slippage();
        IERC20 quote = IERC20(settlementToken);
        IERC20 token = IERC20(asset);
        uint256 quoteBefore = quote.balanceOf(address(this));
        uint256 assetBefore = token.balanceOf(address(this));
        address target = child[asset] ? asset : address(executor);
        quote.forceApprove(target, cap);
        cost = child[asset] ? ClankerVault(asset).depositQuote(amount, cap, deadline)
            : executor.exactOutput(asset, amount, cap, address(this), deadline);
        quote.forceApprove(target, 0);
        if (quote.balanceOf(address(this)) + cost != quoteBefore || token.balanceOf(address(this)) != assetBefore + amount)
            revert BalanceMismatch();
    }

    function _sell(address asset, uint256 amount, uint256 deadline) private returns (uint256 received) {
        IERC20 quote = IERC20(settlementToken);
        IERC20 token = IERC20(asset);
        uint256 quoteBefore = quote.balanceOf(address(this));
        uint256 assetBefore = token.balanceOf(address(this));
        if (child[asset]) {
            received = ClankerVault(asset).redeemQuote(amount, 1, deadline);
        } else {
            token.forceApprove(address(executor), amount);
            received = executor.sell(asset, amount, 1, address(this), deadline);
            token.forceApprove(address(executor), 0);
        }
        if (received == 0 || token.balanceOf(address(this)) + amount != assetBefore
            || quote.balanceOf(address(this)) != quoteBefore + received) revert BalanceMismatch();
    }

    function _checkDeadline(uint256 deadline) private view {
        if (block.timestamp > deadline) revert Slippage();
    }
}
