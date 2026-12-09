// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {FusionFactory} from "../common/FusionFactory.sol";
import {FusionVault} from "../common/FusionVault.sol";
contract FusionClankerFactory is FusionFactory {
    constructor(FusionVault implementation_) FusionFactory(implementation_) {
        if (launchAdapter.venue() != bytes32("CLANKER_V5")) revert InvalidCreation();
    }
}
