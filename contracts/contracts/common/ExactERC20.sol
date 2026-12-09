// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
/// Exact deltas intentionally reject fee-on-transfer and rebasing constituents.
library ExactERC20 {
    using SafeERC20 for IERC20;
    error BalanceMismatch();
    function transfer(IERC20 token, address from, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (from == to || to == address(0)) revert BalanceMismatch();
        uint256 a = token.balanceOf(from);
        uint256 b = token.balanceOf(to);
        if (from == address(this)) token.safeTransfer(to, amount);
        else token.safeTransferFrom(from, to, amount);
        if (token.balanceOf(from) + amount != a || token.balanceOf(to) != b + amount)
            revert BalanceMismatch();
    }
}
