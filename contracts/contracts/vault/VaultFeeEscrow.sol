// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

/// @notice Pull claims for a vault's funded creator and protocol fees.
/// @dev Uses the claim interface of Clanker v5 FeeEscrow. Each instance accepts USDC from its own vault.
contract VaultFeeEscrow is ReentrancyGuardTransient {
    IERC20 public immutable settlement;
    address public immutable vault;
    address public immutable protocolRecipient;
    address public immutable creatorAdmin;
    address public creatorRecipient;
    uint256 public totalOwed;
    mapping(address recipient => uint256 amount) private balances;

    error InvalidConfiguration();
    error Unauthorized();
    error NothingToClaim();
    error ZeroDestination();

    event Credited(address indexed recipient, address indexed currency, uint256 amount);
    event Claimed(address indexed recipient, address indexed currency, address indexed destination, uint256 amount);
    event CreatorRecipientUpdated(address indexed previousRecipient, address indexed nextRecipient);

    constructor(IERC20 settlement_, address vault_, address protocolRecipient_, address creatorRecipient_, address creatorAdmin_) {
        if (address(settlement_).code.length == 0 || vault_ == address(0) || creatorAdmin_ == address(0)) {
            revert InvalidConfiguration();
        }
        settlement = settlement_;
        vault = vault_;
        _validateRecipient(protocolRecipient_);
        _validateRecipient(creatorRecipient_);
        protocolRecipient = protocolRecipient_;
        creatorRecipient = creatorRecipient_;
        creatorAdmin = creatorAdmin_;
    }

    function setCreatorRecipient(address recipient) external nonReentrant {
        if (msg.sender != creatorAdmin) revert Unauthorized();
        _validateRecipient(recipient);
        address previous = creatorRecipient;
        creatorRecipient = recipient;
        emit CreatorRecipientUpdated(previous, recipient);
    }

    function credit(uint256 protocolAmount, uint256 creatorAmount) external nonReentrant {
        if (msg.sender != vault) revert Unauthorized();
        uint256 amount = protocolAmount + creatorAmount;
        if (amount == 0) return;

        ExactERC20.transfer(settlement, vault, address(this), amount);
        totalOwed += amount;
        _credit(protocolRecipient, protocolAmount);
        _credit(creatorRecipient, creatorAmount);
    }

    function owed(address recipient, address currency) public view returns (uint256) {
        return currency == address(settlement) ? balances[recipient] : 0;
    }

    function claimFor(address recipient, address currency) external nonReentrant {
        _claim(recipient, currency, recipient);
    }

    function claimTo(address currency, address destination) external nonReentrant {
        if (destination == address(0)) revert ZeroDestination();
        _claim(msg.sender, currency, destination);
    }

    function _validateRecipient(address recipient) private view {
        if (recipient == address(0) || recipient == address(this) || recipient == vault) revert InvalidConfiguration();
    }

    function _credit(address recipient, uint256 amount) private {
        if (amount == 0) return;
        balances[recipient] += amount;
        emit Credited(recipient, address(settlement), amount);
    }

    function _claim(address recipient, address currency, address destination) private {
        uint256 amount = owed(recipient, currency);
        if (amount == 0) revert NothingToClaim();
        delete balances[recipient];
        totalOwed -= amount;
        ExactERC20.transfer(settlement, address(this), destination, amount);
        emit Claimed(recipient, currency, destination, amount);
    }
}
