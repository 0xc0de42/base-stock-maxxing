// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IClankerLaunchToken, IClankerV5Factory, IClankerV5Hook} from "../clanker/ClankerV5Spec.sol";
import {IFusionExecution} from "../common/IFusionExecution.sol";
import {IFusionExecutionV2} from "../common/IFusionExecutionV2.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {IStockExecutor} from "./AeroStockExecutor.sol";
import {IClankerVaultExecution} from "./IClankerVaultExecution.sol";

/// @notice Approved Aerodrome stock markets and existing Clanker v5 USDC pools.
/// @dev Availability of a configured route does not imply a funded, executable quote.
contract ClankerVaultExecution is IClankerVaultExecution, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    error InvalidConfiguration();
    error InvalidExecution();
    error BalanceMismatch();
    error Slippage();

    enum AssetKind { Unsupported, Stock, Clanker, LegacyClanker }
    struct ClankerMarket { address asset; int24 tickSpacing; }
    struct LegacyMarket { address asset; IFusionExecutionV2.Route route; }
    mapping(address => bytes) internal legacy;

    address internal constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant BASE_CLANKER_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    address internal constant BASE_CLANKER_HOOK = 0x5E320eA6278107968C119942E57d876c5F922AcC;

    address public immutable override settlementToken;
    IStockExecutor public immutable stocks;
    IFusionExecution public immutable market;
    IClankerV5Factory public immutable nativeFactory;
    address public immutable hook;
    mapping(address => int24) public clankerTickSpacing;

    event ClankerMarketRegistered(address indexed asset, bytes32 indexed poolId, int24 tickSpacing);

    constructor(address usdc, IStockExecutor stocks_, IFusionExecution market_, IClankerV5Factory native_,
        ClankerMarket[] memory markets, LegacyMarket[] memory olderMarkets)
    {
        if ((block.chainid != 31337 && (block.chainid != 8453 || usdc != BASE_USDC)) || usdc.code.length == 0
            || IERC20Metadata(usdc).decimals() != 6) revert InvalidConfiguration();
        if (address(stocks_) != address(0) && (address(stocks_).code.length == 0 || stocks_.settlementToken() != usdc)) {
            revert InvalidConfiguration();
        }
        settlementToken = usdc;
        stocks = stocks_;
        market = market_;
        nativeFactory = native_;
        if (markets.length == 0 && (block.chainid != 31337 || address(market_) == address(0))) {
            if (address(market_) != address(0) || address(native_) != address(0)) revert InvalidConfiguration();
            hook = address(0);
        } else {
            if (address(market_).code.length == 0 || address(native_).code.length == 0
                || (block.chainid == 8453 && address(native_) != BASE_CLANKER_FACTORY)) revert InvalidConfiguration();
            hook = native_.hook();
            address manager = native_.poolManager();
            if (hook.code.length == 0 || manager.code.length == 0 || (block.chainid == 8453 && hook != BASE_CLANKER_HOOK)
                || IClankerV5Hook(hook).factory() != address(native_) || IClankerV5Hook(hook).poolManager() != manager
                || address(market_.manager()) != manager) revert InvalidConfiguration();
            for (uint256 i; i < markets.length; ++i) _registerMarket(markets[i]);
        }
        // Only the local fork uses the additional reviewed, two-hop markets.
        if (olderMarkets.length != 0 && (block.chainid != 31337 || address(market_) == address(0)))
            revert InvalidConfiguration();
        for (uint256 i; i < olderMarkets.length; ++i) {
            address asset = olderMarkets[i].asset;
            IFusionExecutionV2.Route memory route = olderMarkets[i].route;
            if (asset == usdc || assetKind(asset) != AssetKind.Unsupported || native_.isLaunchToken(asset))
                revert InvalidConfiguration();
            if (route.protocol == IFusionExecutionV2.Protocol.V3 ? route.fees.length != 2 : route.v4.length != 2)
                revert InvalidConfiguration();
            IFusionExecutionV2 typed = IFusionExecutionV2(address(market_));
            typed.validateTypedRoute(route, usdc, asset);
            legacy[asset] = abi.encode(route);
            typed.validateTypedRoute(_reverse(route), asset, usdc);
        }
    }

    function legacyRoute(address asset) public view returns (IFusionExecutionV2.Route memory) {
        if (legacy[asset].length == 0) revert InvalidConfiguration();
        return abi.decode(legacy[asset], (IFusionExecutionV2.Route));
    }

    /// @dev Reverses the validated forward path in memory, including V3 fee order.
    function _reverse(IFusionExecutionV2.Route memory route) internal pure returns (IFusionExecutionV2.Route memory) {
        if (route.protocol == IFusionExecutionV2.Protocol.V3) {
            uint256 n = route.fees.length;
            if (n == 0 || n > 2 || route.tokens.length != n + 1) revert InvalidConfiguration();
            (route.tokens[0], route.tokens[n]) = (route.tokens[n], route.tokens[0]);
            if (n == 2) (route.fees[0], route.fees[1]) = (route.fees[1], route.fees[0]);
        } else {
            if (route.v4.length == 0 || route.v4.length > 2) revert InvalidConfiguration();
            if (route.v4.length == 2) (route.v4[0], route.v4[1]) = (route.v4[1], route.v4[0]);
        }
        return route;
    }

    function stockPool(address asset) public view virtual returns (address) {
        if (address(stocks) == address(0)) return address(0);
        return stocks.poolOf(asset);
    }

    function assetKind(address asset) public view returns (AssetKind) {
        if (asset == address(0) || asset == settlementToken) return AssetKind.Unsupported;
        if (clankerTickSpacing[asset] != 0) return AssetKind.Clanker;
        if (legacy[asset].length != 0) return AssetKind.LegacyClanker;
        return stockPool(asset) == address(0) ? AssetKind.Unsupported : AssetKind.Stock;
    }

    function isAssetSupported(address asset) external view override returns (bool) {
        return assetKind(asset) != AssetKind.Unsupported;
    }

    function exactOutput(address asset, uint256 amount, uint256 maxUSDC, address recipient, uint256 deadline)
        public virtual override nonReentrant returns (uint256 spent)
    {
        address spender = _spender(asset, amount, maxUSDC, recipient, deadline);
        IERC20 usdc = IERC20(settlementToken);
        uint256 balance = usdc.balanceOf(address(this));
        uint256 beforeOut = IERC20(asset).balanceOf(recipient);
        ExactERC20.transfer(usdc, msg.sender, address(this), maxUSDC);
        usdc.forceApprove(spender, maxUSDC);
        if (spender == address(stocks)) spent = stocks.exactOutput(asset, amount, maxUSDC, recipient, deadline);
        else if (legacy[asset].length != 0) spent = IFusionExecutionV2(spender).exactOutputTyped(
            legacyRoute(asset), settlementToken, asset, amount, maxUSDC, recipient, deadline);
        else spent = market.exactOutput(_clankerRoute(asset), settlementToken, asset, amount, maxUSDC, recipient, deadline);
        usdc.forceApprove(spender, 0);
        if (spent == 0 || spent > maxUSDC) revert Slippage();
        uint256 refund = maxUSDC - spent;
        if (usdc.balanceOf(address(this)) != balance + refund
            || IERC20(asset).balanceOf(recipient) != beforeOut + amount) revert BalanceMismatch();
        ExactERC20.transfer(usdc, address(this), msg.sender, refund);
    }

    function sell(address asset, uint256 amount, uint256 minUSDC, address recipient, uint256 deadline)
        public virtual override nonReentrant returns (uint256 received)
    {
        address spender = _spender(asset, amount, minUSDC, recipient, deadline);
        IERC20 input = IERC20(asset);
        uint256 balance = input.balanceOf(address(this));
        uint256 beforeOut = IERC20(settlementToken).balanceOf(recipient);
        ExactERC20.transfer(input, msg.sender, address(this), amount);
        input.forceApprove(spender, amount);
        if (spender == address(stocks)) received = stocks.sell(asset, amount, minUSDC, recipient, deadline);
        else if (legacy[asset].length != 0) received = IFusionExecutionV2(spender).exactInputTyped(
            _reverse(legacyRoute(asset)), asset, settlementToken, amount, minUSDC, recipient, deadline);
        else received = market.exactInput(_clankerRoute(asset), asset, settlementToken, amount, minUSDC, recipient, deadline);
        input.forceApprove(spender, 0);
        if (received < minUSDC) revert Slippage();
        if (input.balanceOf(address(this)) != balance
            || IERC20(settlementToken).balanceOf(recipient) != beforeOut + received) revert BalanceMismatch();
    }

    function _spender(address asset, uint256 amount, uint256 limit, address recipient, uint256 deadline)
        private view returns (address)
    {
        AssetKind kind = assetKind(asset);
        if (kind == AssetKind.Unsupported || amount == 0 || limit == 0 || recipient == address(0)
            || recipient == address(this) || block.timestamp > deadline) revert InvalidExecution();
        return kind == AssetKind.Stock ? address(stocks) : address(market);
    }

    function _registerMarket(ClankerMarket memory entry) private {
        address asset = entry.asset;
        if (asset == settlementToken || asset.code.length == 0 || assetKind(asset) != AssetKind.Unsupported
            || entry.tickSpacing <= 0 || !nativeFactory.isLaunchToken(asset)
            || IClankerLaunchToken(asset).factory() != address(nativeFactory)) revert InvalidConfiguration();
        clankerTickSpacing[asset] = entry.tickSpacing;
        PoolKey[] memory route = _clankerRoute(asset);
        bytes32 poolId = PoolId.unwrap(route[0].toId());
        if (nativeFactory.creatorRights(asset).poolId != poolId) revert InvalidConfiguration();
        (bool initialized,, address token, address quote,,,,,,,,,) = IClankerV5Hook(hook).poolConfig(poolId);
        if (!initialized || token != asset || quote != settlementToken) revert InvalidConfiguration();
        market.validateRoute(route, settlementToken, asset);
        market.validateRoute(route, asset, settlementToken);
        emit ClankerMarketRegistered(asset, poolId, entry.tickSpacing);
    }

    function _clankerRoute(address asset) private view returns (PoolKey[] memory route) {
        (address a, address b) = settlementToken < asset ? (settlementToken, asset) : (asset, settlementToken);
        route = new PoolKey[](1);
        route[0] = PoolKey(Currency.wrap(a), Currency.wrap(b), 0, clankerTickSpacing[asset], IHooks(hook));
    }
}
