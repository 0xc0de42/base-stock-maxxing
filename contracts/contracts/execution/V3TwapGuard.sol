// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {IFusionPriceGuard} from "../common/IFusionExecution.sol";

interface IFusionV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

interface IFusionV3Pool {
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function liquidity() external view returns (uint128);
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function observations(uint256 index) external view returns (uint32, int56, uint160, bool);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
}

/// @notice Treasury-only reference from one immutable canonical v3 factory and
/// fee tier. This is a new reference venue, not the former Flap V2 oracle.
/// @dev No observation writer/operator/fallback. Missing mature liquid reference
/// pools fail closed; primary in-kind operations remain independent of this.
/// Tick/seconds-per-liquidity consultation follows Uniswap v3 OracleLibrary:
/// https://github.com/Uniswap/v3-periphery/blob/main/contracts/libraries/OracleLibrary.sol
contract V3TwapGuard is IFusionPriceGuard {
    error InvalidConfiguration();
    error PriceUnavailable();
    error PriceDeviation();

    uint32 public constant WINDOW = 1800;
    uint32 public constant MAX_AGE = 3600;
    uint256 public constant PRICE_SCALE = 1e36;
    uint256 private constant Q96 = 1 << 96;
    address public constant BASE_V3_FACTORY = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    IFusionV3Factory public immutable factory;
    uint24 public immutable fee;

    constructor(IFusionV3Factory factory_, uint24 fee_) {
        if (address(factory_).code.length == 0 || factory_.feeAmountTickSpacing(fee_) <= 0
            || (block.chainid == 8453 && address(factory_) != BASE_V3_FACTORY)) revert InvalidConfiguration();
        factory = factory_;
        fee = fee_;
    }

    function bounds(address asset, address quote) external view returns (uint256 highPriceE36, uint256 maxQuoteInput) {
        if (asset == quote || asset == address(0) || quote == address(0)) revert PriceUnavailable();
        address poolAddress = factory.getPool(asset, quote, fee);
        if (poolAddress.code.length == 0) revert PriceUnavailable();
        IFusionV3Pool pool = IFusionV3Pool(poolAddress);
        bool assetIs0 = asset < quote;
        if (pool.factory() != address(factory) || pool.fee() != fee
            || pool.token0() != (assetIs0 ? asset : quote)
            || pool.token1() != (assetIs0 ? quote : asset)) revert PriceUnavailable();
        (uint160 spot,, uint16 index, uint16 cardinality,,, bool unlocked) = pool.slot0();
        uint128 currentLiquidity = pool.liquidity();
        if (!unlocked || cardinality < 2 || currentLiquidity == 0
            || spot < TickMath.MIN_SQRT_PRICE || spot >= TickMath.MAX_SQRT_PRICE) revert PriceUnavailable();
        (uint32 timestamp,,, bool initialized) = pool.observations(index);
        uint32 age;
        unchecked { age = uint32(block.timestamp) - timestamp; }
        if (!initialized || age > MAX_AGE) revert PriceUnavailable();

        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = WINDOW;
        int56[] memory ticks;
        uint160[] memory liquidityCumulatives;
        try pool.observe(secondsAgos) returns (int56[] memory t, uint160[] memory l) {
            ticks = t;
            liquidityCumulatives = l;
        } catch { revert PriceUnavailable(); }
        if (ticks.length != 2 || liquidityCumulatives.length != 2) revert PriceUnavailable();
        int56 tickDelta;
        uint160 liquidityDelta;
        // Both v3 accumulators intentionally wrap at their declared widths.
        unchecked {
            tickDelta = ticks[1] - ticks[0];
            liquidityDelta = liquidityCumulatives[1] - liquidityCumulatives[0];
        }
        if (liquidityDelta == 0) revert PriceUnavailable();
        int56 meanTick = tickDelta / int56(uint56(WINDOW));
        if (tickDelta < 0 && tickDelta % int56(uint56(WINDOW)) != 0) --meanTick;
        if (meanTick < TickMath.MIN_TICK || meanTick > TickMath.MAX_TICK) revert PriceUnavailable();
        uint160 meanSqrt = TickMath.getSqrtPriceAtTick(int24(meanTick));
        _checkDeviation(spot, meanSqrt, assetIs0);
        uint256 price = _price(meanSqrt, assetIs0);
        if (price == 0) revert PriceUnavailable();
        highPriceE36 = FullMath.mulDiv(price, 10200, 10000);

        // The harmonic mean cannot be inflated by a momentary liquidity add.
        // Taking its minimum with current active liquidity also handles removal.
        uint256 harmonic = (uint256(WINDOW) * type(uint160).max) / (uint256(liquidityDelta) << 32);
        uint256 conservativeLiquidity = harmonic < currentLiquidity ? harmonic : currentLiquidity;
        uint160 conservativeSqrt = assetIs0
            ? (spot < meanSqrt ? spot : meanSqrt)
            : (spot > meanSqrt ? spot : meanSqrt);
        uint256 virtualQuote = assetIs0
            ? FullMath.mulDiv(conservativeLiquidity, conservativeSqrt, Q96)
            : FullMath.mulDiv(conservativeLiquidity, Q96, conservativeSqrt);
        maxQuoteInput = virtualQuote / 100;
        if (maxQuoteInput == 0) revert PriceUnavailable();
    }

    function _checkDeviation(uint160 spot, uint160 referenceSqrt, bool assetIs0) private pure {
        uint256 ratio = assetIs0
            ? FullMath.mulDiv(spot, 1e18, referenceSqrt)
            : FullMath.mulDiv(referenceSqrt, 1e18, spot);
        // Bound before squaring, independently of absolute asset price/decimals.
        if (ratio < 9e17 || ratio > 11e17) revert PriceDeviation();
        uint256 relativePrice = FullMath.mulDiv(ratio, ratio, 1e18);
        if (relativePrice < 98e16 || relativePrice > 102e16) revert PriceDeviation();
    }

    function _price(uint160 sqrtPrice, bool assetIs0) private pure returns (uint256) {
        // The two precisions mirror OracleLibrary.getQuoteAtTick and avoid
        // squaring a 160-bit sqrt in a 256-bit value. 1e36 supports tiny memes
        // with 18 decimals quoted against 6-decimal USDC.
        if (sqrtPrice <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtPrice) * sqrtPrice;
            return assetIs0 ? FullMath.mulDiv(ratioX192, PRICE_SCALE, 1 << 192)
                : FullMath.mulDiv(1 << 192, PRICE_SCALE, ratioX192);
        }
        uint256 ratioX128 = FullMath.mulDiv(sqrtPrice, sqrtPrice, 1 << 64);
        return assetIs0 ? FullMath.mulDiv(ratioX128, PRICE_SCALE, 1 << 128)
            : FullMath.mulDiv(1 << 128, PRICE_SCALE, ratioX128);
    }
}
