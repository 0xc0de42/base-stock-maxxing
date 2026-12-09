// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {V4Executor} from "./V4Executor.sol";
import {IFusionExecutionV2} from "../common/IFusionExecutionV2.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

interface IFusionV3Factory {
    function getPool(address, address, uint24) external view returns (address);
}
interface IFusionV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function liquidity() external view returns (uint128);
}
interface IFusionV3Router {
    struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }
    struct ExactOutputParams { bytes path; address recipient; uint256 amountOut; uint256 amountInMaximum; }
    function factory() external view returns (address);
    function WETH9() external view returns (address);
    function exactInput(ExactInputParams calldata params) external payable returns (uint256);
    function exactOutput(ExactOutputParams calldata params) external payable returns (uint256);
}

/// @notice Versioned V3 basket execution alongside the existing V4 interface.
/// V3 paths use immutable canonical infrastructure and at most one WETH intermediary.
contract FusionExecutor is V4Executor {
    using SafeERC20 for IERC20;
    address public immutable v3Factory;
    IFusionV3Router public immutable v3Router;
    address public immutable weth;

    constructor(IPoolManager manager_, address[] memory hooks, address factory_, IFusionV3Router router_, address weth_)
        V4Executor(manager_, hooks)
    {
        if (factory_.code.length == 0 || address(router_).code.length == 0 || weth_.code.length == 0
            || router_.factory() != factory_ || router_.WETH9() != weth_) revert InvalidRoute();
        if (block.chainid == 8453 && (factory_ != 0x33128a8fC17869897dcE68Ed026d694621f6FDfD
            || address(router_) != 0x2626664c2603336E57B271c5C0b26F421741e481
            || weth_ != 0x4200000000000000000000000000000000000006)) revert InvalidRoute();
        v3Factory = factory_;
        v3Router = router_;
        weth = weth_;
    }

    function validateTypedRoute(IFusionExecutionV2.Route calldata route, address input, address output) public view {
        if (route.protocol == IFusionExecutionV2.Protocol.V4) {
            if (route.tokens.length != 0 || route.fees.length != 0) revert InvalidRoute();
            validateRoute(route.v4, input, output);
            return;
        }
        uint256 n = route.fees.length;
        if (route.v4.length != 0 || n == 0 || n > 2 || route.tokens.length != n + 1
            || input == output || route.tokens[0] != input || route.tokens[n] != output
            || (n == 2 && route.tokens[1] != weth)) revert InvalidRoute();
        for (uint256 i; i <= n; ++i) {
            if (route.tokens[i].code.length == 0) revert InvalidRoute();
            for (uint256 j; j < i; ++j) if (route.tokens[i] == route.tokens[j]) revert InvalidRoute();
        }
        for (uint256 i; i < n; ++i) {
            address a = route.tokens[i];
            address b = route.tokens[i + 1];
            address pool = IFusionV3Factory(v3Factory).getPool(a, b, route.fees[i]);
            if (pool.code.length == 0) revert InvalidRoute();
            (address low, address high) = a < b ? (a, b) : (b, a);
            if (IFusionV3Pool(pool).token0() != low || IFusionV3Pool(pool).token1() != high
                || IFusionV3Pool(pool).fee() != route.fees[i] || IFusionV3Pool(pool).liquidity() == 0)
                revert InvalidRoute();
        }
    }

    function exactInputTyped(IFusionExecutionV2.Route calldata route, address input, address output,
        uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) external returns (uint256)
    {
        validateTypedRoute(route, input, output);
        if (route.protocol == IFusionExecutionV2.Protocol.V4)
            return exactInput(route.v4, input, output, amountIn, minOut, recipient, deadline);
        return _v3(route, input, output, amountIn, minOut, recipient, deadline, false, false);
    }

    function exactOutputTyped(IFusionExecutionV2.Route calldata route, address input, address output,
        uint256 amountOut, uint256 maxIn, address recipient, uint256 deadline) external returns (uint256)
    {
        validateTypedRoute(route, input, output);
        if (route.protocol == IFusionExecutionV2.Protocol.V4)
            return exactOutput(route.v4, input, output, amountOut, maxIn, recipient, deadline);
        return _v3(route, input, output, amountOut, maxIn, recipient, deadline, true, false);
    }

    /// Sell along the reverse of a committed settlement-to-asset V3 route.
    function exactInputReverseV3(IFusionExecutionV2.Route calldata forwardRoute, address input, address output,
        uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) external returns (uint256)
    {
        if (forwardRoute.protocol != IFusionExecutionV2.Protocol.V3) revert InvalidRoute();
        validateTypedRoute(forwardRoute, output, input);
        return _v3(forwardRoute, input, output, amountIn, minOut, recipient, deadline, false, true);
    }

    function _v3(IFusionExecutionV2.Route calldata route, address input, address output,
        uint256 specified, uint256 limit, address recipient, uint256 deadline, bool exactOut, bool reverse)
        private nonReentrant returns (uint256 result)
    {
        if (block.timestamp > deadline || specified == 0 || (exactOut && limit == 0)
            || recipient == address(0) || recipient == address(this) || recipient == address(v3Router))
            revert InvalidExecution();
        uint256 budget = exactOut ? limit : specified;
        uint256 beforeIn = IERC20(input).balanceOf(address(this));
        uint256 beforeOut = IERC20(output).balanceOf(recipient);
        ExactERC20.transfer(IERC20(input), msg.sender, address(this), budget);
        IERC20(input).forceApprove(address(v3Router), budget);
        bytes memory path = _path(route, exactOut != reverse);
        if (exactOut) {
            result = v3Router.exactOutput(IFusionV3Router.ExactOutputParams(path, recipient, specified, limit));
        } else {
            result = v3Router.exactInput(IFusionV3Router.ExactInputParams(path, recipient, specified, limit));
        }
        IERC20(input).forceApprove(address(v3Router), 0);
        uint256 spent = exactOut ? result : specified;
        uint256 received = exactOut ? specified : result;
        if (spent == 0 || spent > budget || (!exactOut && received < limit)
            || IERC20(input).balanceOf(address(this)) != beforeIn + budget - spent
            || IERC20(output).balanceOf(recipient) != beforeOut + received) revert BalanceMismatch();
        ExactERC20.transfer(IERC20(input), address(this), msg.sender, budget - spent);
        if (IERC20(input).balanceOf(address(this)) != beforeIn) revert BalanceMismatch();
    }

    function _path(IFusionExecutionV2.Route calldata route, bool reverse) private pure returns (bytes memory path) {
        uint256 n = route.fees.length;
        path = abi.encodePacked(route.tokens[reverse ? n : 0]);
        for (uint256 i; i < n; ++i) {
            uint256 edge = reverse ? n - 1 - i : i;
            path = bytes.concat(path, abi.encodePacked(route.fees[edge], route.tokens[reverse ? edge : edge + 1]));
        }
    }
}
