// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ClankerVault} from "./ClankerVault.sol";
import {ClankerVaultFactory} from "./ClankerVaultFactory.sol";
import {LocalClankerVaultExecution} from "./LocalClankerVaultExecution.sol";

/// @notice Same v5 issuance ABI and share accounting, with a fixed gross launch ceiling.
contract LocalClankerVaultFactory is ClankerVaultFactory {
    uint256 public constant MAX_LAUNCH_USDC = 5_000_000;

    constructor(address quote, LocalClankerVaultExecution execution, address protocolRecipient_)
        ClankerVaultFactory(quote, execution, protocolRecipient_)
    {
        if (block.chainid != 31337 || quote != 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
            || execution.routePolicyVersion() != 1 || execution.verifier() == address(0)) revert InvalidCreation();
    }

    function createPortfolio(ClankerVault.Creation calldata c) public override returns (address) {
        if (c.maxQuote > MAX_LAUNCH_USDC) revert InvalidCreation();
        return super.createPortfolio(c);
    }
}
