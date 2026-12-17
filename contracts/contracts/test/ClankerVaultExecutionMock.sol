// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {IClankerVaultExecution} from "../vault/IClankerVaultExecution.sol";

/// @dev A fixed raw-unit quote for testing basket accounting independently of market pricing.
contract ClankerVaultExecutionMock is IClankerVaultExecution {
    address public immutable settlementToken;
    address public immutable constituent;
    mapping(address => bool) private additionalAssets;
    bool public sellDisabled;

    error InvalidTrade();

    constructor(address quote, address asset) {
        settlementToken = quote;
        constituent = asset;
    }

    function setSellDisabled(bool disabled) external { sellDisabled = disabled; }
    function addAsset(address asset) external { additionalAssets[asset] = true; }
    function isAssetSupported(address asset) public view returns (bool) {
        return asset == constituent || additionalAssets[asset];
    }

    function exactOutput(address asset, uint256 amount, uint256 maxUSDC, address recipient, uint256 deadline)
        external returns (uint256)
    {
        if (!isAssetSupported(asset) || amount == 0 || amount > maxUSDC || block.timestamp > deadline)
            revert InvalidTrade();
        ExactERC20.transfer(IERC20(settlementToken), msg.sender, address(this), amount);
        ExactERC20.transfer(IERC20(asset), address(this), recipient, amount);
        return amount;
    }

    function sell(address asset, uint256 amount, uint256 minUSDC, address recipient, uint256 deadline)
        external returns (uint256)
    {
        if (sellDisabled || !isAssetSupported(asset) || amount < minUSDC || block.timestamp > deadline) revert InvalidTrade();
        ExactERC20.transfer(IERC20(asset), msg.sender, address(this), amount);
        ExactERC20.transfer(IERC20(settlementToken), address(this), recipient, amount);
        return amount;
    }
}
