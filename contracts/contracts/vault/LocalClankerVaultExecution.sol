// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IClankerLaunchToken, IClankerV5Factory, IClankerV5Hook} from "../clanker/ClankerV5Spec.sol";
import {IFusionExecutionV2} from "../common/IFusionExecutionV2.sol";
import {FusionExecutor, IFusionV3Factory} from "../execution/FusionExecutor.sol";
import {A3StockPools} from "./A3StockPools.sol";
import {AeroStockExecutor, IStockExecutor} from "./AeroStockExecutor.sol";
import {ClankerVaultExecution} from "./ClankerVaultExecution.sol";

interface IClankerV3Registry {
    function deploymentInfoForToken(address) external view returns (address token, uint256 positionId, address locker);
}
interface IClankerV4Registry {
    function deploymentInfoForToken(address) external view returns (address token, address hook, address locker);
}
interface IClankerLocker {
    struct Rewards {
        address token;
        PoolKey poolKey;
        uint256 positionId;
        uint256 numPositions;
        uint16[] rewardBps;
        address[] rewardAdmins;
        address[] rewardRecipients;
    }
    function factory() external view returns (address);
    function tokenRewards(address) external view returns (Rewards memory);
}
interface IV3Positions {
    function positions(uint256) external view returns (uint96, address, address token0, address token1, uint24 fee,
        int24, int24, uint128, uint256, uint256, uint128, uint128);
}
interface IV3Spacing {
    function tickSpacing() external view returns (int24);
}

/// @notice Append-only registration on the isolated Base fork. Every holder of an asset
/// uses the same immutable path, including for sales from already issued portfolios.
contract LocalClankerVaultExecution is ClankerVaultExecution {
    using PoolIdLibrary for PoolKey;

    error InvalidAttestation();
    error InvalidProvenance();
    error InvalidPool();
    error AlreadyRegistered();

    address private constant V0 = 0x250c9FB2b411B48273f69879007803790A6AeA47;
    address private constant V1 = 0x9B84fcE5Dcd9a38d2D01d5D72373F6b6b067c3e1;
    address private constant V2 = 0x732560fa1d1A76350b1A500155BA978031B53833;
    address private constant V3 = 0x375C15db32D28cEcdcAB5C03Ab889bf15cbD2c5E;
    address private constant V3_PRESALE = 0x71cDc0bDF30F5601fb0ac80Cf1d20B771342C035;
    address private constant V3_1 = 0x2A787b2362021cC3eEa3C24C4748a6cD5B687382;
    address private constant V4 = 0xE85A59c628F7d27878ACeB4bf3b35733630083a9;
    address private constant V4_HOOK = 0xb429d62f8f3bFFb98CdB9569533eA23bF0Ba28CC;

    address private constant WETH = 0x4200000000000000000000000000000000000006;
    address private constant MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address private constant FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address private constant ROUTER = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address private constant POSITIONS = 0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1;
    address private constant AERO = 0x9CB220581b91b0C83223012FE69688b92aD07a76;

    uint256 public constant routePolicyVersion = 2;
    address public immutable verifier;
    mapping(address => bytes32) public routeDigest;

    event RouteRegistered(address indexed asset, address indexed issuer, bytes32 indexed digest, uint256 positionId);

    constructor(address usdc, IStockExecutor stocks_, FusionExecutor market_, IClankerV5Factory native_, address verifier_)
        ClankerVaultExecution(usdc, stocks_, market_, native_, new ClankerMarket[](0), new LegacyMarket[](0))
    {
        if (block.chainid != 31337 || usdc != BASE_USDC || verifier_ == address(0)
            || address(native_) != BASE_CLANKER_FACTORY || hook != BASE_CLANKER_HOOK
            || address(market_.manager()) != MANAGER || market_.v3Factory() != FACTORY
            || address(market_.v3Router()) != ROUTER || market_.weth() != WETH
            || !market_.allowedHooks(hook) || !market_.allowedHooks(V4_HOOK)) revert InvalidConfiguration();
        if (address(stocks_) != address(0) && address(AeroStockExecutor(address(stocks_)).aeroFactory()) != AERO)
            revert InvalidConfiguration();
        verifier = verifier_;
    }

    function stockPool(address asset) public view override returns (address) {
        address pool = super.stockPool(asset);
        return pool == A3StockPools.pool(asset) ? pool : address(0);
    }

    /// @dev The local verifier's transaction binds this chain and immutable policy contract
    /// to the exact launch evidence, typed candidate and deadline. Only v0/v1 need a
    /// receipt-derived position ID. Other factories must supply the evidence on chain.
    function registerRoute(address asset, address issuer, IFusionExecutionV2.Route calldata route,
        uint256 positionId, uint256 deadline) external nonReentrant
    {
        if (block.chainid != 31337 || msg.sender != verifier || block.timestamp > deadline
            || deadline > block.timestamp + 15 minutes) revert InvalidAttestation();
        if (assetKind(asset) != AssetKind.Unsupported) revert AlreadyRegistered();
        if (asset.code.length == 0 || asset == BASE_USDC || asset == WETH || A3StockPools.pool(asset) != address(0)
            || IERC20Metadata(asset).decimals() > 18 || issuer.code.length == 0
            || nativeFactory.isLaunchToken(asset) != (issuer == BASE_CLANKER_FACTORY)) revert InvalidProvenance();

        IFusionExecutionV2 typed = IFusionExecutionV2(address(market));
        typed.validateTypedRoute(route, BASE_USDC, asset);
        typed.validateTypedRoute(_reverse(route), asset, BASE_USDC);
        if (route.protocol == IFusionExecutionV2.Protocol.V3) {
            positionId = _verifyV3(asset, issuer, route, positionId);
        } else {
            if (positionId != 0) revert InvalidProvenance();
            positionId = _verifyV4(asset, issuer, route.v4);
        }

        bytes32 digest = keccak256(abi.encode(route));
        routeDigest[asset] = digest;
        if (issuer == BASE_CLANKER_FACTORY && route.v4.length == 1) {
            clankerTickSpacing[asset] = route.v4[0].tickSpacing;
            emit ClankerMarketRegistered(asset, PoolId.unwrap(route.v4[0].toId()), route.v4[0].tickSpacing);
        } else {
            legacy[asset] = abi.encode(route);
        }
        emit RouteRegistered(asset, issuer, digest, positionId);
    }

    function _verifyV3(address asset, address issuer, IFusionExecutionV2.Route calldata route, uint256 id)
        private view returns (uint256)
    {
        if (issuer != V0 && issuer != V1) {
            if (id != 0 || (issuer != V2 && issuer != V3 && issuer != V3_PRESALE && issuer != V3_1))
                revert InvalidProvenance();
            (address token, uint256 registered,) = IClankerV3Registry(issuer).deploymentInfoForToken(asset);
            if (token != asset) revert InvalidProvenance();
            id = registered;
        }
        if (id == 0) revert InvalidProvenance();
        (,, address a, address b, uint24 fee,,,,,,,) = IV3Positions(POSITIONS).positions(id);
        uint256 n = route.fees.length;
        address quote = n == 1 ? BASE_USDC : WETH;
        if (a != (asset < quote ? asset : quote) || b != (asset < quote ? quote : asset)
            || route.fees[n - 1] != fee || (n == 2 && route.fees[0] != 100)) revert InvalidPool();
        for (uint256 i; i < n; ++i) {
            uint24 tier = route.fees[i];
            int24 spacing = tier == 100 ? int24(1) : tier == 500 ? int24(10) : tier == 3000 ? int24(60)
                : tier == 10000 ? int24(200) : int24(0);
            address pool = IFusionV3Factory(FACTORY).getPool(route.tokens[i], route.tokens[i + 1], tier);
            if (spacing == 0 || IV3Spacing(pool).tickSpacing() != spacing) revert InvalidPool();
        }
        return id;
    }

    function _verifyV4(address asset, address issuer, PoolKey[] calldata pools) private view returns (uint256) {
        address quote = BASE_USDC;
        if (pools.length == 2) {
            PoolKey calldata bridge = pools[0];
            quote = Currency.unwrap(bridge.currency0);
            if (Currency.unwrap(bridge.currency1) != BASE_USDC || address(bridge.hooks) != address(0))
                revert InvalidPool();
            if (quote == address(0)) {
                // The typed route checks already bind the final key to ETH and this asset.
                if (issuer != BASE_CLANKER_FACTORY || bridge.fee != 500 || bridge.tickSpacing != 10
                    || pools[1].tickSpacing != 200) revert InvalidPool();
            } else if (quote != WETH || bridge.fee != 3000 || bridge.tickSpacing != 60) {
                revert InvalidPool();
            }
        }
        for (uint256 i; i < pools.length; ++i) {
            PoolId id = pools[i].toId();
            (uint160 price,,,) = StateLibrary.getSlot0(market.manager(), id);
            if (price == 0 || StateLibrary.getLiquidity(market.manager(), id) == 0) revert InvalidPool();
        }
        PoolKey calldata key = pools[pools.length - 1];
        if (issuer == BASE_CLANKER_FACTORY) {
            bytes32 poolId = PoolId.unwrap(key.toId());
            if (IClankerLaunchToken(asset).factory() != issuer || nativeFactory.creatorRights(asset).poolId != poolId
                || key.fee != 0 || address(key.hooks) != hook) revert InvalidProvenance();
            (bool initialized, bool tokenFirst, address token, address paired,,,,,,,,,) = IClankerV5Hook(hook).poolConfig(poolId);
            if (!initialized || token != asset || quote != paired || tokenFirst != (asset < quote)) revert InvalidPool();
            return 0;
        }
        if (issuer != V4) revert InvalidProvenance();
        (address registered, address registeredHook, address locker) = IClankerV4Registry(V4).deploymentInfoForToken(asset);
        if (registered != asset || registeredHook != V4_HOOK || locker.code.length == 0
            || IClankerLocker(locker).factory() != V4) revert InvalidProvenance();
        IClankerLocker.Rewards memory rewards = IClankerLocker(locker).tokenRewards(asset);
        if (rewards.token != asset || rewards.positionId == 0 || address(key.hooks) != V4_HOOK
            || key.fee != 0x800000 || PoolId.unwrap(rewards.poolKey.toId()) != PoolId.unwrap(key.toId())) revert InvalidPool();
        return rewards.positionId;
    }

    // Preserve any pre-existing balances. No intermediate tokens belong to a holder.
    modifier noResidualIntermediates() {
        uint256 localEth = address(this).balance;
        uint256 marketEth = address(market).balance;
        uint256 routerEth = ROUTER.balance;
        IERC20 weth = IERC20(WETH);
        uint256 localBefore = weth.balanceOf(address(this));
        uint256 marketBefore = weth.balanceOf(address(market));
        uint256 routerBefore = weth.balanceOf(ROUTER);
        _;
        if (address(this).balance != localEth || address(market).balance != marketEth || ROUTER.balance != routerEth
            || weth.balanceOf(address(this)) != localBefore || weth.balanceOf(address(market)) != marketBefore
            || weth.balanceOf(ROUTER) != routerBefore) revert BalanceMismatch();
    }

    function exactOutput(address asset, uint256 amount, uint256 cap, address recipient, uint256 deadline)
        public override noResidualIntermediates returns (uint256)
    {
        return super.exactOutput(asset, amount, cap, recipient, deadline);
    }

    function sell(address asset, uint256 amount, uint256 minimum, address recipient, uint256 deadline)
        public override noResidualIntermediates returns (uint256)
    {
        return super.sell(asset, amount, minimum, recipient, deadline);
    }
}
