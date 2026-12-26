// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {VaultFeeEscrow} from "../contracts/vault/VaultFeeEscrow.sol";
import {VaultHandler} from "./VaultHandler.sol";

/// @dev What must hold after any sequence of trades. The handler checks what must hold for each single trade.
contract VaultAccountingTest is Test {
    VaultHandler private handler;

    function setUp() public {
        handler = new VaultHandler();
        bytes4[] memory actions = new bytes4[](7);
        actions[0] = VaultHandler.buy.selector;
        actions[1] = VaultHandler.sell.selector;
        actions[2] = VaultHandler.sellAll.selector;
        actions[3] = VaultHandler.buyThenSell.selector;
        actions[4] = VaultHandler.reinvest.selector;
        actions[5] = VaultHandler.donate.selector;
        actions[6] = VaultHandler.claim.selector;
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: actions}));
    }

    function invariant_vaultHoldsWhatItRecords() public view {
        address[] memory tokens = handler.basket();
        for (uint256 i; i < tokens.length; ++i) {
            assertEq(IERC20(tokens[i]).balanceOf(address(handler.vault())), handler.recorded(tokens[i]),
                "the vault holds exactly what it records");
        }
    }

    function invariant_escrowHoldsWhatItOwes() public view {
        VaultFeeEscrow escrow = handler.escrow();
        address settlement = handler.settlement();
        (address protocol, address creator) = handler.feeRecipients();
        assertEq(IERC20(settlement).balanceOf(address(escrow)), escrow.totalOwed(), "the escrow holds what it owes");
        assertEq(escrow.owed(protocol, settlement) + escrow.owed(creator, settlement), escrow.totalOwed(),
            "the escrow owes the protocol and the creator");
    }

    /// The handler returns early when the vault would refuse a call. This shows that it doesn't refuse all of them.
    function test_handlerReachesEveryAction() public {
        for (uint256 step; step < 700; ++step) {
            uint256 a = _random(step, "a");
            uint256 b = _random(step, "b");
            uint256 c = _random(step, "c");
            uint256 d = _random(step, "d");
            uint256 action = step % 7;
            if (action == 0) handler.buy(a, b, c, d);
            else if (action == 1) handler.sell(a, b, c);
            else if (action == 2) handler.sellAll(a, b, c, d);
            else if (action == 3) handler.buyThenSell(a, b, c);
            else if (action == 4) handler.reinvest(a);
            else if (action == 5) handler.donate(a, b);
            else handler.claim(a);
        }
        string[7] memory actions = ["buy", "sell", "buyThenSell", "reinvest", "donate", "claim", "close"];
        for (uint256 i; i < actions.length; ++i) {
            uint256 count = handler.done(bytes32(bytes(actions[i])));
            emit log_named_uint(actions[i], count);
            assertGt(count, 0, actions[i]);
        }
        invariant_vaultHoldsWhatItRecords();
        invariant_escrowHoldsWhatItOwes();
    }

    function _random(uint256 step, string memory name) private pure returns (uint256) {
        return uint256(keccak256(abi.encode(step, name)));
    }
}
