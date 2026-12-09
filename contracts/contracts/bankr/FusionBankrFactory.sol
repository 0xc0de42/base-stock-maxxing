// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {FusionFactory} from "../common/FusionFactory.sol";
import {FusionVault} from "../common/FusionVault.sol";
import {FusionBankrAdapter} from "./FusionBankrAdapter.sol";
contract FusionBankrFactory is FusionFactory {
    constructor(FusionVault implementation_) FusionFactory(implementation_) {
        if (launchAdapter.venue() != keccak256("BANKR_NATIVE")
            || FusionBankrAdapter(address(launchAdapter)).fusionFactory() != address(this)) revert InvalidCreation();
    }
}
