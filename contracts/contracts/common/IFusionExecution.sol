// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";

/// Routes are committed at market creation; callers cannot supply arbitrary call targets.
interface IFusionExecution {
    function manager() external view returns (IPoolManager);
    function validateRoute(PoolKey[] calldata route, address input, address output) external view;
    function exactInput(PoolKey[] calldata route, address input, address output,
        uint256 amountIn, uint256 minOut, address recipient, uint256 deadline) external returns (uint256 amountOut);
    function exactOutput(PoolKey[] calldata route, address input, address output,
        uint256 amountOut, uint256 maxIn, address recipient, uint256 deadline) external returns (uint256 amountIn);
}

/// Treasury-only guard. Primary in-kind issue/redeem never depends on this oracle.
/// Prices use quote raw units per asset raw unit, scaled by 1e36 for low-priced tokens.
interface IFusionPriceGuard {
    function bounds(address asset, address quote) external view returns (uint256 highPriceE36, uint256 maxQuoteInput);
}
