// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Inclusive Clanker v5-style fees for a USDC-settled vault.
/// @dev The protocol clamp and proportional fee partition are adapted from the verified
/// Clanker v5 TaxFeeMath. See PROVENANCE.md for the source pin and rounding changes.
library VaultFeePolicy {
    uint256 internal constant RATE_SCALE = 100_000_000;
    uint256 internal constant BPS = 10_000;
    uint32 internal constant MIN_TOTAL_RATE = 1_000_000;
    uint32 internal constant MAX_TOTAL_RATE = 10_000_000;
    uint256 internal constant PROTOCOL_TAX_SHARE = 10_000_000;
    uint256 internal constant MIN_PROTOCOL_RATE = 500_000;
    uint256 internal constant MAX_PROTOCOL_RATE = 1_000_000;

    error InvalidFeeRate();
    error InvalidAccumulationWeight();

    struct Config {
        uint32 depositRate;
        uint32 withdrawalRate;
        uint16 accumulationBps;
    }

    struct Breakdown {
        uint256 totalFee;
        uint256 protocolFee;
        uint256 creatorFee;
        uint256 accumulationFee;
    }

    function validate(Config memory config) internal pure {
        _validateRate(config.depositRate);
        _validateRate(config.withdrawalRate);
        if (config.accumulationBps > BPS) revert InvalidAccumulationWeight();
    }

    /// @dev Smallest gross amount that pays exactly `principal` after the inclusive fee.
    function grossForPrincipal(uint256 principal, uint32 rate) internal pure returns (uint256) {
        _validateRate(rate);
        return Math.mulDiv(principal, RATE_SCALE, RATE_SCALE - rate, Math.Rounding.Ceil);
    }

    function netFromGross(uint256 gross, uint32 rate) internal pure returns (uint256) {
        _validateRate(rate);
        return gross - Math.mulDiv(gross, rate, RATE_SCALE, Math.Rounding.Ceil);
    }

    function split(uint256 gross, uint32 rate, uint16 accumulationBps)
        internal pure returns (Breakdown memory result)
    {
        _validateRate(rate);
        if (accumulationBps > BPS) revert InvalidAccumulationWeight();

        result.totalFee = Math.mulDiv(gross, rate, RATE_SCALE, Math.Rounding.Ceil);
        // Preserve the fractional protocol rate until the final USDC division.
        uint256 protocolNumerator = Math.min(
            Math.max(uint256(rate) * PROTOCOL_TAX_SHARE, MIN_PROTOCOL_RATE * RATE_SCALE),
            MAX_PROTOCOL_RATE * RATE_SCALE
        );
        result.protocolFee = Math.mulDiv(result.totalFee, protocolNumerator, uint256(rate) * RATE_SCALE);
        uint256 remainder = result.totalFee - result.protocolFee;
        result.creatorFee = Math.mulDiv(remainder, BPS - accumulationBps, BPS);
        result.accumulationFee = remainder - result.creatorFee;
    }

    function _validateRate(uint32 rate) private pure {
        if (rate < MIN_TOTAL_RATE || rate > MAX_TOTAL_RATE) revert InvalidFeeRate();
    }
}
