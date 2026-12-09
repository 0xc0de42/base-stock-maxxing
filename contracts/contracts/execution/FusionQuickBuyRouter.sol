// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IStableSwapRouter02} from "./FusionUsdtRouter.sol";

interface IWithdrawWETH { function withdraw(uint256 amount) external; }

/// @notice Exact USDC buys through Base's canonical Uniswap contracts. The
/// caller selects its typed route and always receives the entire net output.
contract FusionQuickBuyRouter is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant WETH = 0x4200000000000000000000000000000000000006;
    IPoolManager public constant MANAGER = IPoolManager(0x498581fF718922c3f8e6A244956aF099B2652b2b);
    IStableSwapRouter02 public constant SWAP_ROUTER = IStableSwapRouter02(0x2626664c2603336E57B271c5C0b26F421741e481);

    struct Route {
        address token;
        address paired;
        uint24 bridgeFee; // USDC -> paired (WETH for native)
        uint24 legacyFee;
        bool legacy;
        PoolKey key;
    }

    error InvalidOrder();
    error IncompleteSwap();
    error QuoteResult(uint256 received);
    event QuickBuy(address indexed buyer, address indexed token, uint256 amountIn, uint256 received);
    bytes32 private transient commitment;
    address private transient caller;

    /// @dev Some v4 extensions inspect the current swap initiator.
    function msgSender() external view returns (address) { return caller; }

    receive() external payable { if (msg.sender != WETH) revert InvalidOrder(); }

    function buy(Route calldata route, uint256 input, uint256 minimum, uint256 deadline)
        external nonReentrant returns (uint256 received)
    {
        if (minimum == 0 || deadline < block.timestamp) revert InvalidOrder();
        bytes memory data = _bind(route, input, minimum);
        received = abi.decode(MANAGER.unlock(data), (uint256));
        emit QuickBuy(msg.sender, route.token, input, received);
        caller = address(0);
    }

    /// @notice Runs the full swap, including the token transfer to the caller,
    /// then rolls it back before collecting USDC. Intended for eth_call.
    function quote(Route calldata route, uint256 input) external nonReentrant returns (uint256) {
        bytes memory data = _bind(route, input, 0);
        try MANAGER.unlock(data) { revert InvalidOrder(); }
        catch (bytes memory reason) {
            if (reason.length == 36 && bytes4(reason) == QuoteResult.selector) {
                uint256 received;
                assembly ("memory-safe") { received := mload(add(reason, 36)) }
                caller = address(0);
                commitment = bytes32(0);
                return received;
            }
            assembly ("memory-safe") { revert(add(reason, 32), mload(reason)) }
        }
    }

    function _bind(Route calldata r, uint256 input, uint256 minimum) private returns (bytes memory data) {
        if (input == 0 || input > uint128(type(int128).max) || r.token.code.length == 0
            || r.token == USDC || r.token == r.paired || (r.legacy && r.paired == address(0))) revert InvalidOrder();
        if (!r.legacy) {
            address a = Currency.unwrap(r.key.currency0);
            address b = Currency.unwrap(r.key.currency1);
            if (!((a == r.paired && b == r.token) || (b == r.paired && a == r.token))) revert InvalidOrder();
        }
        caller = msg.sender;
        data = abi.encode(r, input, minimum);
        commitment = keccak256(data);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(MANAGER) || commitment != keccak256(data)) revert InvalidOrder();
        commitment = bytes32(0);
        (Route memory r, uint256 input, uint256 minimum) = abi.decode(data, (Route, uint256, uint256));
        uint256 beforeOutput = IERC20(r.token).balanceOf(caller);
        uint256 spend = input;
        Currency usdc = Currency.wrap(USDC);
        if (r.legacy || r.paired != USDC) {
            MANAGER.take(usdc, address(this), input);
            if (r.paired != USDC) {
                address bridgeToken = r.paired == address(0) ? WETH : r.paired;
                spend = _swapV3(USDC, bridgeToken, r.bridgeFee, input, address(this));
                if (r.paired == address(0)) IWithdrawWETH(WETH).withdraw(spend);
            }
        }
        if (r.legacy) {
            _swapV3(r.paired, r.token, r.legacyFee, spend, caller);
        } else {
            _swapV4(r, spend);
        }

        uint256 received = IERC20(r.token).balanceOf(caller) - beforeOutput;
        if (received == 0 || received < minimum) revert IncompleteSwap();
        if (minimum == 0) revert QuoteResult(received);

        MANAGER.sync(usdc);
        IERC20(USDC).safeTransferFrom(caller, address(MANAGER), input);
        if (MANAGER.settle() != input) revert IncompleteSwap();
        return abi.encode(received);
    }

    function _swapV3(address input, address output, uint24 fee, uint256 amount, address recipient)
        private returns (uint256 received)
    {
        uint256 beforeInput = IERC20(input).balanceOf(address(this));
        uint256 beforeOutput = IERC20(output).balanceOf(recipient);
        IERC20(input).forceApprove(address(SWAP_ROUTER), amount);
        SWAP_ROUTER.exactInputSingle(IStableSwapRouter02.ExactInputSingleParams(
            input, output, fee, recipient, amount, 0, 0));
        IERC20(input).forceApprove(address(SWAP_ROUTER), 0);
        if (IERC20(input).balanceOf(address(this)) + amount != beforeInput) revert IncompleteSwap();
        received = IERC20(output).balanceOf(recipient) - beforeOutput;
    }

    function _swapV4(Route memory r, uint256 spend) private {
        if (spend == 0 || spend > uint128(type(int128).max)) revert InvalidOrder();
        bool zeroForOne = Currency.unwrap(r.key.currency0) == r.paired;
        BalanceDelta d = MANAGER.swap(r.key, SwapParams(zeroForOne, -int256(spend),
            zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), "");
        int128 paid = zeroForOne ? d.amount0() : d.amount1();
        int128 out = zeroForOne ? d.amount1() : d.amount0();
        if (int256(paid) != -int256(spend) || out <= 0) revert IncompleteSwap();
        // For a direct USDC pool the final pull from the buyer settles this debt.
        if (r.paired != USDC) {
            MANAGER.sync(Currency.wrap(r.paired));
            uint256 settled;
            if (r.paired == address(0)) settled = MANAGER.settle{value: spend}();
            else {
                IERC20(r.paired).safeTransfer(address(MANAGER), spend);
                settled = MANAGER.settle();
            }
            if (settled != spend) revert IncompleteSwap();
        }
        MANAGER.take(Currency.wrap(r.token), caller, uint128(out));
    }
}
