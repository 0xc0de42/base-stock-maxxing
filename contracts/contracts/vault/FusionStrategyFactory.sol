// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {ClankerVault} from "./ClankerVault.sol";
import {FusionFeeAllocator} from "./FusionFeeAllocator.sol";
import {FusionStrategyVault} from "./FusionStrategyVault.sol";
import {IClankerVaultExecution} from "./IClankerVaultExecution.sol";

/// @notice Opt-in strategy deployment for disposable local forks and deterministic fixtures.
contract FusionStrategyFactory is ReentrancyGuardTransient {
    error InvalidCreation();

    uint256 public constant MAX_LAUNCH_USDC = 5_000_000;
    address public immutable implementation;
    address public immutable settlementToken;
    IClankerVaultExecution public immutable executor;
    address public immutable protocolRecipient;
    mapping(address => bool) public isVault;
    mapping(address => address) public vaultOf;
    FusionFeeAllocator.Routes private routes;

    event PortfolioCreated(address indexed creator, address indexed vault, address indexed token,
        uint256 shares, uint256 spent);

    constructor(address quote, IClankerVaultExecution execution, address protocolRecipient_, address operator,
        address guardian, address avUSDC, address messenger, address llpReceiver, address hlpReceiver,
        uint256[3] memory thresholds, uint256[3] memory maxAmounts, uint256[2] memory maxBridgeFees)
    {
        if (block.chainid != 31337 || operator == address(0) || guardian == address(0)) revert InvalidCreation();
        settlementToken = quote;
        executor = execution;
        protocolRecipient = protocolRecipient_;
        implementation = address(new FusionStrategyVault(address(this), quote, execution, protocolRecipient_));
        routes = FusionFeeAllocator.Routes(operator, guardian, avUSDC, messenger, llpReceiver, hlpReceiver,
            thresholds, maxAmounts, maxBridgeFees);
    }

    function issuanceModel() external pure returns (string memory) { return "clanker-vault"; }
    function executionVersion() external pure returns (uint256) { return 6; }

    function routeConfig() external view returns (FusionFeeAllocator.Routes memory) { return routes; }

    function predictVault(address creator, bytes32 salt) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(creator, salt)), address(this));
    }

    function createPortfolio(ClankerVault.Creation calldata c, uint16[5] calldata weights)
        external nonReentrant returns (address vault)
    {
        if (block.timestamp > c.deadline || c.maxQuote == 0 || c.maxQuote > MAX_LAUNCH_USDC
            || c.fees.accumulationBps != weights[0]) revert InvalidCreation();
        vault = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, c.salt)));
        FusionFeeAllocator allocator = new FusionFeeAllocator(vault, IERC20(settlementToken), weights, routes);
        FusionStrategyVault(vault).bind(allocator);
        ExactERC20.transfer(IERC20(settlementToken), msg.sender, vault, c.maxQuote);
        (uint256 spent, uint256 shares) = FusionStrategyVault(vault).initialize(msg.sender, c);
        isVault[vault] = true;
        vaultOf[vault] = vault;
        emit PortfolioCreated(msg.sender, vault, vault, shares, spent);
    }
}
