// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {VaultFeePolicy} from "../vault/VaultFeePolicy.sol";

contract VaultFeePolicyHarness {
    function validate(VaultFeePolicy.Config calldata config) external pure {
        VaultFeePolicy.validate(config);
    }

    function grossForPrincipal(uint256 principal, uint32 rate) external pure returns (uint256) {
        return VaultFeePolicy.grossForPrincipal(principal, rate);
    }

    function netFromGross(uint256 gross, uint32 rate) external pure returns (uint256) {
        return VaultFeePolicy.netFromGross(gross, rate);
    }

    function split(uint256 gross, uint32 rate, uint16 accumulationBps)
        external pure returns (VaultFeePolicy.Breakdown memory)
    {
        return VaultFeePolicy.split(gross, rate, accumulationBps);
    }
}
