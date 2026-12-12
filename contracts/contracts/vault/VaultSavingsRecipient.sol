// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

/// @notice Optional creator fee recipient for a selected USDC savings vault such as Avantis.
/// The investment shares go directly to the beneficiary. This contract holds no Fusion backing.
contract VaultSavingsRecipient is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    error InvalidConfiguration();
    error Unauthorized();
    error InvalidInvestment();
    error BalanceMismatch();

    IERC20 public immutable settlement;
    IERC4626 public immutable savings;
    address public immutable beneficiary;

    event Invested(uint256 assets, uint256 savingsShares);
    event PaidCash(uint256 assets);

    constructor(IERC20 settlement_, IERC4626 savings_, address beneficiary_) {
        if (address(settlement_).code.length == 0 || address(savings_).code.length == 0
            || address(settlement_) == address(savings_) || savings_.asset() != address(settlement_)
            || beneficiary_ == address(0) || beneficiary_ == address(this)) revert InvalidConfiguration();
        settlement = settlement_;
        savings = savings_;
        beneficiary = beneficiary_;
    }

    function invest(uint256 assets, uint256 minSavingsShares, uint256 deadline)
        external nonReentrant returns (uint256 shares)
    {
        if (msg.sender != beneficiary) revert Unauthorized();
        uint256 cashBefore = settlement.balanceOf(address(this));
        if (assets == 0 || assets > cashBefore || minSavingsShares == 0 || block.timestamp > deadline
            || assets > savings.maxDeposit(beneficiary)) revert InvalidInvestment();
        uint256 sharesBefore = savings.balanceOf(beneficiary);
        settlement.forceApprove(address(savings), assets);
        shares = savings.deposit(assets, beneficiary);
        settlement.forceApprove(address(savings), 0);
        if (shares < minSavingsShares) revert InvalidInvestment();
        if (settlement.balanceOf(address(this)) != cashBefore - assets
            || savings.balanceOf(beneficiary) != sharesBefore + shares) revert BalanceMismatch();
        emit Invested(assets, shares);
    }

    /// @notice Recover fees as USDC when the selected external vault cannot accept a deposit.
    function payCash(uint256 assets) external nonReentrant {
        if (msg.sender != beneficiary) revert Unauthorized();
        if (assets == 0 || assets > settlement.balanceOf(address(this))) revert InvalidInvestment();
        ExactERC20.transfer(settlement, address(this), beneficiary, assets);
        emit PaidCash(assets);
    }
}
