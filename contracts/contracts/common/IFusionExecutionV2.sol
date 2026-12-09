// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IFusionExecution} from "./IFusionExecution.sol";

interface IFusionExecutionV2 is IFusionExecution {
    enum Protocol { V4, V3 }
    struct Route {
        Protocol protocol;
        PoolKey[] v4;
        address[] tokens;
        uint24[] fees;
    }
    function validateTypedRoute(Route calldata route, address input, address output) external view;
    function exactInputTyped(Route calldata route, address input, address output,
        uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) external returns (uint256);
    function exactInputReverseV3(Route calldata forwardRoute, address input, address output,
        uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) external returns (uint256);
    function exactOutputTyped(Route calldata route, address input, address output,
        uint256 amountOut, uint256 maxIn, address recipient, uint256 deadline) external returns (uint256);
}
