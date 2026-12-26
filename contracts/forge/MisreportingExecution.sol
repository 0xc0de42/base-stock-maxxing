// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ExactERC20} from "../contracts/common/ExactERC20.sol";

/// @dev Trades like ClankerVaultExecutionMock, one raw unit for one raw unit, but reports a wrong USDC amount or moves
/// too little of the asset. `vm.mockFunction` runs this code in place of the executor's, with the executor's balances.
contract MisreportingExecution {
    IERC20 private immutable quote;
    int256 private immutable reportError;
    uint256 private immutable missing;

    constructor(IERC20 quote_, int256 reportError_, uint256 missing_) {
        quote = quote_;
        reportError = reportError_;
        missing = missing_;
    }

    function exactOutput(address asset, uint256 amount, uint256, address recipient, uint256) external returns (uint256) {
        ExactERC20.transfer(quote, msg.sender, address(this), amount);
        ExactERC20.transfer(IERC20(asset), address(this), recipient, amount - missing);
        return uint256(int256(amount) + reportError);
    }

    function sell(address asset, uint256 amount, uint256, address recipient, uint256) external returns (uint256) {
        ExactERC20.transfer(IERC20(asset), msg.sender, address(this), amount - missing);
        ExactERC20.transfer(quote, address(this), recipient, amount);
        return uint256(int256(amount) + reportError);
    }
}
