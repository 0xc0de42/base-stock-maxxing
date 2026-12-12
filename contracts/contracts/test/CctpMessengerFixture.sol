// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ICctpTokenMessengerV2} from "../vault/CctpUsdcDispatcher.sol";

/// @dev Deterministic debit double. Its event is deliberately distinct from Circle's.
contract CctpMessengerFixture is ICctpTokenMessengerV2 {
    error InsufficientFee();
    error WrongAllowance();

    event FixtureDebit(address sender, uint256 amount, uint32 domain, bytes32 recipient,
        address token, bytes32 caller, uint256 maxFee, uint32 finality);

    uint256 public fee;
    bool public debitLess;

    function configure(uint256 fee_, bool debitLess_) external {
        fee = fee_;
        debitLess = debitLess_;
    }

    function depositForBurn(uint256 amount, uint32 domain, bytes32 recipient, address token,
        bytes32 caller, uint256 maxFee, uint32 finality) external
    {
        if (maxFee < fee) revert InsufficientFee();
        if (IERC20(token).allowance(msg.sender, address(this)) != amount) revert WrongAllowance();
        require(IERC20(token).transferFrom(msg.sender, address(this), debitLess ? amount - 1 : amount));
        emit FixtureDebit(msg.sender, amount, domain, recipient, token, caller, maxFee, finality);
    }
}
