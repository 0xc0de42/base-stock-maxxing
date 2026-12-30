// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FeeTakingHook} from "@uniswap/v4-core/src/test/FeeTakingHook.sol";

/// Test-only mintable asset with deliberately hostile transfer behavior switches.
contract ExecutionTestToken is ERC20 {
    uint8 private immutable unitDecimals;
    uint16 public transferFeeBps;
    address public reentryTarget;
    bytes public reentryData;
    bytes4 public lastReentryError;
    bool private entering;
    constructor(string memory name_, uint8 decimals_) ERC20(name_, name_) { unitDecimals = decimals_; }
    function decimals() public view override returns (uint8) { return unitDecimals; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function setTransferFee(uint16 bps) external { require(bps <= 10000); transferFeeBps = bps; }
    function setReentry(address target, bytes calldata data) external { reentryTarget = target; reentryData = data; }
    function _update(address from, address to, uint256 amount) internal override {
        if (from != address(0) && to != address(0)) {
            if (reentryTarget != address(0) && !entering) {
                entering = true;
                (bool ok, bytes memory result) = reentryTarget.call(reentryData);
                require(!ok, "unexpected reentrant success");
                if (result.length >= 4) lastReentryError = bytes4(result);
                entering = false;
            }
            uint256 fee = amount * transferFeeBps / 10000;
            if (fee != 0) { super._update(from, address(0), fee); amount -= fee; }
        }
        super._update(from, to, amount);
    }
}

/// Real core hook implementation, compiled as a test artifact. Tests place its
/// runtime at an address containing the afterSwap/returnDelta permission bits.
contract ExecutionFeeHook is FeeTakingHook {
    constructor(IPoolManager manager_) FeeTakingHook(manager_) {}
}

interface IExecutionV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function mint(address recipient, int24 lower, int24 upper, uint128 liquidity, bytes calldata data)
        external returns (uint256, uint256);
    function burn(int24 lower, int24 upper, uint128 liquidity) external returns (uint256, uint256);
    function swap(address recipient, bool zeroForOne, int256 amount, uint160 limit, bytes calldata data)
        external returns (int256, int256);
}

/// Test-only liquidity provision to official v3/v4 bytecode, never production.
contract ExecutionLiquidityHarness is IUnlockCallback {
    using SafeERC20 for IERC20;
    IPoolManager public immutable manager;
    address private transient callbackPool;
    address private transient payer;
    constructor(IPoolManager manager_) { manager = manager_; }

    function provideV4(PoolKey calldata key, int256 liquidity) external {
        manager.unlock(abi.encode(msg.sender, key, liquidity));
    }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(manager));
        (address from, PoolKey memory key, int256 liquidity) = abi.decode(data, (address, PoolKey, int256));
        (BalanceDelta delta,) = manager.modifyLiquidity(key, ModifyLiquidityParams(-600, 600, liquidity, bytes32(0)), "");
        _settle(key.currency0, from, delta.amount0());
        _settle(key.currency1, from, delta.amount1());
        return "";
    }
    function _settle(Currency currency, address from, int128 delta) private {
        if (delta < 0) {
            manager.sync(currency);
            uint256 owed = uint256(-int256(delta));
            if (currency.isAddressZero()) {
                manager.settle{value: owed}();
            } else {
                IERC20(Currency.unwrap(currency)).safeTransferFrom(from, address(manager), owed);
                manager.settle();
            }
        } else if (delta > 0) manager.take(currency, from, uint128(delta));
    }

    function provideV3(address pool, uint128 liquidity) external {
        callbackPool = pool;
        payer = msg.sender;
        IExecutionV3Pool(pool).mint(address(this), -887220, 887220, liquidity, "");
        delete callbackPool;
        delete payer;
    }
    function burnV3(address pool, uint128 liquidity) external {
        IExecutionV3Pool(pool).burn(-887220, 887220, liquidity);
    }
    function swapV3(address pool, bool zeroForOne, int256 amount) external {
        callbackPool = pool;
        payer = msg.sender;
        IExecutionV3Pool(pool).swap(msg.sender, zeroForOne, amount,
            zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1, "");
        delete callbackPool;
        delete payer;
    }
    function uniswapV3MintCallback(uint256 amount0, uint256 amount1, bytes calldata) external {
        require(msg.sender == callbackPool && payer != address(0));
        _payV3(amount0, amount1);
    }
    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata) external {
        require(msg.sender == callbackPool && payer != address(0));
        _payV3(amount0 > 0 ? uint256(amount0) : 0, amount1 > 0 ? uint256(amount1) : 0);
    }
    function _payV3(uint256 amount0, uint256 amount1) private {
        if (amount0 != 0) IERC20(IExecutionV3Pool(callbackPool).token0()).safeTransferFrom(payer, callbackPool, amount0);
        if (amount1 != 0) IERC20(IExecutionV3Pool(callbackPool).token1()).safeTransferFrom(payer, callbackPool, amount1);
    }
    function sqrtAtTick(int24 tick) external pure returns (uint160) { return TickMath.getSqrtPriceAtTick(tick); }
}
