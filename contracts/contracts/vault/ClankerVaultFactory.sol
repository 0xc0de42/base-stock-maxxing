// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {ClankerVault} from "./ClankerVault.sol";
import {IClankerVaultExecution} from "./IClankerVaultExecution.sol";

contract ClankerVaultFactory is ReentrancyGuardTransient {
    error InvalidCreation();

    address public immutable implementation;
    address public immutable settlementToken;
    IClankerVaultExecution public immutable executor;
    address public immutable protocolRecipient;
    mapping(address => bool) public isVault;
    mapping(address => address) public vaultOf;

    event PortfolioCreated(address indexed creator, address indexed vault, address indexed token, uint256 shares, uint256 spent);

    constructor(address quote, IClankerVaultExecution execution, address protocolRecipient_) {
        if (block.chainid != 31337 && (block.chainid != 8453 || quote != 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913))
            revert InvalidCreation();
        settlementToken = quote;
        executor = execution;
        protocolRecipient = protocolRecipient_;
        implementation = address(new ClankerVault(address(this), quote, execution, protocolRecipient_));
    }

    function issuanceModel() external pure returns (string memory) { return "clanker-vault"; }
    function executionVersion() external pure returns (uint256) { return 5; }

    function predictVault(address creator, bytes32 salt) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(creator, salt)), address(this));
    }

    function createPortfolio(ClankerVault.Creation calldata c) public virtual nonReentrant returns (address vault) {
        if (block.timestamp > c.deadline || c.maxQuote == 0) revert InvalidCreation();
        vault = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, c.salt)));
        ExactERC20.transfer(IERC20(settlementToken), msg.sender, vault, c.maxQuote);
        (uint256 spent, uint256 shares) = ClankerVault(vault).initialize(msg.sender, c);
        isVault[vault] = true;
        vaultOf[vault] = vault;
        emit PortfolioCreated(msg.sender, vault, vault, shares, spent);
    }
}
