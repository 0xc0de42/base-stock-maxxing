// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @dev The fee rules, written out again for the tests. It must not call VaultFeePolicy: that is what the tests check.
library FeeRules {
    uint256 internal constant ONE = 100_000_000;
    uint256 internal constant ONE_BPS = 10_000;

    struct Parts {
        uint256 protocol;
        uint256 creator;
        uint256 basket;
    }

    /// Who gets a fee. The protocol gets a tenth of it, but at least 0.5% and at most 1% of the trade. The creator and
    /// the basket share the rest. Both divisions round down, so the basket gets what is left over.
    function split(uint256 totalFee, uint256 rate, uint256 accumulationBps) internal pure returns (Parts memory parts) {
        // Ten times the protocol's rate, because a tenth of a rate isn't always a whole number.
        uint256 protocolRateTimesTen = rate;
        if (protocolRateTimesTen < ONE / 20) protocolRateTimesTen = ONE / 20;
        if (protocolRateTimesTen > ONE / 10) protocolRateTimesTen = ONE / 10;
        parts.protocol = totalFee * protocolRateTimesTen / (10 * rate);
        uint256 rest = totalFee - parts.protocol;
        parts.creator = rest * (ONE_BPS - accumulationBps) / ONE_BPS;
        parts.basket = rest - parts.creator;
    }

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
