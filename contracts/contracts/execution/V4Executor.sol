// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {TransientStateLibrary} from "@uniswap/v4-core/src/libraries/TransientStateLibrary.sol";
import {IFusionExecution} from "../common/IFusionExecution.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

/// @notice Uniswap v4 execution with ERC20 settlement. Native ETH can only
/// appear as an intermediate currency netted inside one PoolManager unlock.
/// @dev The caller commits its route. Each deployment fixes its reviewed hooks.
/// Hook fees must be reflected in PoolManager's returned deltas. A hook which
/// does not support exact output cannot be used by an exact-output strategy.
contract V4Executor is IFusionExecution, IUnlockCallback, ReentrancyGuardTransient {
    using TransientStateLibrary for IPoolManager;

    error InvalidRoute();
    error InvalidExecution();
    error UnauthorizedCallback();
    error Slippage();
    error BalanceMismatch();

    IPoolManager public immutable manager;
    // Set only in the constructor: there is deliberately no mutable allowlist.
    mapping(address => bool) public allowedHooks;
    bytes32 private transient callbackHash;

    struct Execution {
        PoolKey[] route;
        address[] currencies;
        address payer;
        address recipient;
        uint256 specified;
        uint256 limit;
        bool exactOutput;
    }

    constructor(IPoolManager manager_, address[] memory hooks) {
        if (address(manager_).code.length == 0) revert InvalidExecution();
        manager = manager_;
        for (uint256 i; i < hooks.length; ++i) {
            if (hooks[i] == address(0) || hooks[i].code.length == 0 || allowedHooks[hooks[i]]) {
                revert InvalidRoute();
            }
            allowedHooks[hooks[i]] = true;
        }
    }

    function validateRoute(PoolKey[] calldata route, address input, address output) public view {
        // A settlement-token basket leg needs no swap.
        if (route.length == 0 && input == output && input != address(0) && input.code.length != 0) return;
        _currencies(route, input, output);
    }

    function exactInput(
        PoolKey[] calldata route,
        address input,
        address output,
        uint256 amountIn,
        uint256 minOut,
        address recipient,
        uint256 deadline
    ) public nonReentrant returns (uint256 amountOut) {
        (, amountOut) = _execute(route, input, output, amountIn, minOut, recipient, deadline, false);
    }

    function exactOutput(
        PoolKey[] calldata route,
        address input,
        address output,
        uint256 amountOut,
        uint256 maxIn,
        address recipient,
        uint256 deadline
    ) public nonReentrant returns (uint256 amountIn) {
        (amountIn,) = _execute(route, input, output, amountOut, maxIn, recipient, deadline, true);
    }

    function _execute(
        PoolKey[] calldata route,
        address input,
        address output,
        uint256 specified,
        uint256 limit,
        address recipient,
        uint256 deadline,
        bool outputSpecified
    ) private returns (uint256 amountIn, uint256 amountOut) {
        if (block.timestamp > deadline || specified == 0 || (outputSpecified && limit == 0)
            || specified > uint256(uint128(type(int128).max))
            || recipient == address(0) || recipient == address(this) || recipient == address(manager)) {
            revert InvalidExecution();
        }
        address[] memory currencies = _currencies(route, input, output);
        bytes memory data = abi.encode(Execution(route, currencies, msg.sender, recipient, specified, limit, outputSpecified));
        callbackHash = keccak256(data);
        bytes memory result = manager.unlock(data);
        if (callbackHash != bytes32(0)) revert UnauthorizedCallback();
        return abi.decode(result, (uint256, uint256));
    }

    function _currencies(PoolKey[] calldata route, address input, address output)
        private view returns (address[] memory path)
    {
        if (route.length == 0 || route.length > 3 || input == output || input == address(0)
            || output == address(0) || input.code.length == 0 || output.code.length == 0) revert InvalidRoute();
        path = new address[](route.length + 1);
        path[0] = input;
        for (uint256 i; i < route.length; ++i) {
            PoolKey calldata key = route[i];
            address a = Currency.unwrap(key.currency0);
            address b = Currency.unwrap(key.currency1);
            // Sorted keys place native ETH at currency0. Every other currency needs code.
            if (a >= b || (a != address(0) && a.code.length == 0) || b.code.length == 0
                || key.tickSpacing <= 0 || key.tickSpacing > 32767
                || (key.fee > 1_000_000 && key.fee != 0x800000)
                || (address(key.hooks) != address(0) && !allowedHooks[address(key.hooks)])) {
                revert InvalidRoute();
            }
            if (path[i] == a) path[i + 1] = b;
            else if (path[i] == b) path[i + 1] = a;
            else revert InvalidRoute();
            // Prevent cycles, repeat pools, and a currency being settled twice.
            for (uint256 j; j <= i; ++j) if (path[j] == path[i + 1]) revert InvalidRoute();
        }
        if (path[route.length] != output) revert InvalidRoute();
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || callbackHash == bytes32(0) || callbackHash != keccak256(data)) {
            revert UnauthorizedCallback();
        }
        callbackHash = bytes32(0);
        Execution memory e = abi.decode(data, (Execution));
        uint256 amountIn;
        uint256 amountOut;
        if (e.exactOutput) {
            amountOut = e.specified;
            amountIn = amountOut;
            // Flash accounting permits later hops to run first. Each earlier
            // hop produces exactly the intermediate currency the later owes.
            for (uint256 i = e.route.length; i != 0; --i) {
                (uint256 paid, uint256 received) = _swap(e.route[i - 1], e.currencies[i - 1], amountIn, true);
                if (received != amountIn) revert Slippage();
                amountIn = paid;
            }
            if (amountIn > e.limit) revert Slippage();
        } else {
            amountIn = e.specified;
            amountOut = amountIn;
            for (uint256 i; i < e.route.length; ++i) {
                (uint256 paid, uint256 received) = _swap(e.route[i], e.currencies[i], amountOut, false);
                if (paid != amountOut) revert Slippage();
                amountOut = received;
            }
            if (amountOut < e.limit) revert Slippage();
        }

        for (uint256 i; i < e.currencies.length; ++i) {
            int256 expected = i == 0 ? -int256(amountIn)
                : (i == e.route.length ? int256(amountOut) : int256(0));
            if (manager.currencyDelta(address(this), Currency.wrap(e.currencies[i])) != expected) {
                revert BalanceMismatch();
            }
        }

        Currency input = Currency.wrap(e.currencies[0]);
        Currency output = Currency.wrap(e.currencies[e.route.length]);
        manager.sync(input);
        // Pull only the actual cost. The executor never grants any allowance,
        // and no refund/custodial balance can become another user's property.
        ExactERC20.transfer(IERC20(Currency.unwrap(input)), e.payer, address(manager), amountIn);
        if (manager.settle() != amountIn) revert BalanceMismatch();
        IERC20 out = IERC20(Currency.unwrap(output));
        uint256 recipientBefore = out.balanceOf(e.recipient);
        uint256 managerBefore = out.balanceOf(address(manager));
        manager.take(output, e.recipient, amountOut);
        if (out.balanceOf(e.recipient) != recipientBefore + amountOut
            || out.balanceOf(address(manager)) + amountOut != managerBefore) revert BalanceMismatch();
        return abi.encode(amountIn, amountOut);
    }

    function _swap(PoolKey memory key, address input, uint256 specified, bool outputSpecified)
        private returns (uint256 paid, uint256 received)
    {
        if (specified == 0 || specified > uint256(uint128(type(int128).max))) revert InvalidExecution();
        bool zeroForOne = Currency.unwrap(key.currency0) == input;
        BalanceDelta delta = manager.swap(key, SwapParams({
            zeroForOne: zeroForOne,
            amountSpecified: outputSpecified ? int256(specified) : -int256(specified),
            sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
        }), "");
        int128 inputDelta = zeroForOne ? delta.amount0() : delta.amount1();
        int128 outputDelta = zeroForOne ? delta.amount1() : delta.amount0();
        if (inputDelta >= 0 || outputDelta <= 0) revert BalanceMismatch();
        paid = uint256(-int256(inputDelta));
        received = uint256(int256(outputDelta));
    }
}
