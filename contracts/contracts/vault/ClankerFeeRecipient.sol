// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IClankerFeeEscrow} from "../clanker/ClankerV5Spec.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

/// @notice Receives USDC assigned by a Clanker v5 fee slot and forwards it to a fixed beneficiary.
/// @dev Use a dedicated recipient for each project. The native escrow aggregates by recipient and currency.
contract ClankerFeeRecipient is ReentrancyGuardTransient {
    address private constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant BASE_ESCROW = 0x5dd237d1f716C65426CCd2FAe82B95109825FA61;

    /// @dev Configuration label. Native escrow claims do not distinguish pools or fee slots.
    address public immutable projectToken;
    IClankerFeeEscrow public immutable nativeEscrow;
    IERC20 public immutable settlement;
    address public immutable beneficiary;

    error InvalidConfiguration();
    error BalanceMismatch();

    event EscrowFeesForwarded(address indexed beneficiary, uint256 amount);
    event UnattributedCashForwarded(address indexed beneficiary, uint256 amount);

    constructor(address projectToken_, IClankerFeeEscrow escrow_, IERC20 settlement_, address beneficiary_) {
        if (block.chainid != 31337 && (block.chainid != 8453
            || address(escrow_) != BASE_ESCROW || address(settlement_) != BASE_USDC)) revert InvalidConfiguration();
        if (projectToken_.code.length == 0 || projectToken_ == address(settlement_)
            || address(escrow_).code.length == 0 || address(settlement_).code.length == 0
            || beneficiary_ == address(0) || beneficiary_ == address(this) || beneficiary_ == address(escrow_)) {
            revert InvalidConfiguration();
        }
        projectToken = projectToken_;
        nativeEscrow = escrow_;
        settlement = settlement_;
        beneficiary = beneficiary_;
    }

    /// @notice Anyone can trigger a claim. Only the newly received USDC is forwarded.
    function claimAndForward() external nonReentrant returns (uint256 amount) {
        amount = nativeEscrow.owed(address(this), address(settlement));
        if (amount == 0) return 0;
        uint256 beforeBalance = settlement.balanceOf(address(this));
        nativeEscrow.claimFor(address(this), address(settlement));
        if (settlement.balanceOf(address(this)) != beforeBalance + amount
            || nativeEscrow.owed(address(this), address(settlement)) != 0) revert BalanceMismatch();
        ExactERC20.transfer(settlement, address(this), beneficiary, amount);
        emit EscrowFeesForwarded(beneficiary, amount);
    }

    /// @notice Forward previously collected fees or direct transfers without attributing their origin.
    function forwardUnattributed() external nonReentrant returns (uint256 amount) {
        amount = settlement.balanceOf(address(this));
        if (amount == 0) return 0;
        ExactERC20.transfer(settlement, address(this), beneficiary, amount);
        emit UnattributedCashForwarded(beneficiary, amount);
    }
}
