// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @dev The fee rules, written out again for the tests. It must not call VaultFeePolicy: that is what the tests check.
library FeeRules {
    uint256 internal constant ONE = 100_000_000;

    /// The fee is a part of the gross amount, rounded up.
    function fee(uint256 gross, uint256 rate) internal pure returns (uint256) {
        return ceilDiv(gross * rate, ONE);
    }

    /// What a buyer pays in total, so that `principal` is left after the fee.
    function grossFor(uint256 principal, uint256 rate) internal pure returns (uint256) {
        return ceilDiv(principal * ONE, ONE - rate);
    }

    function ceilDiv(uint256 a, uint256 b) internal pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }
}
