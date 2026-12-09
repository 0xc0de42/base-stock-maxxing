// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IFusionExecutionV2} from "../common/IFusionExecutionV2.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {IndexVault} from "./IndexVault.sol";

contract IndexFactory is ReentrancyGuardTransient {
    error InvalidCreation();
    address public immutable implementation;
    address public immutable settlementToken;
    IFusionExecutionV2 public immutable executor;
    mapping(address => bool) public isVault;
    mapping(address => address) public vaultOf;
    struct Creation {
        string name;
        string symbol;
        string metadataURI;
        bytes32 salt;
        address[] assets;
        uint256[] amounts;
        IFusionExecutionV2.Route[] routes;
        uint256 maxQuote;
        uint256 deadline;
    }
    event PortfolioCreated(address indexed creator, address indexed vault, address indexed token, uint256 shares, uint256 spent);
    constructor(address quote, IFusionExecutionV2 execution) {
        if (block.chainid != 31337 && block.chainid != 8453) revert InvalidCreation();
        settlementToken = quote;
        executor = execution;
        implementation = address(new IndexVault(address(this), quote, execution));
    }
    function issuanceModel() external pure returns (string memory) { return "deposit"; }
    function executionVersion() external pure returns (uint256) { return 2; }
    function predictVault(address creator, bytes32 salt) public view returns (address) {
        return Clones.predictDeterministicAddress(implementation, keccak256(abi.encode(creator, salt)), address(this));
    }
    function createPortfolio(Creation calldata c) external nonReentrant returns (address vault) {
        if (block.timestamp > c.deadline || c.maxQuote == 0) revert InvalidCreation();
        vault = Clones.cloneDeterministic(implementation, keccak256(abi.encode(msg.sender, c.salt)));
        ExactERC20.transfer(IERC20(settlementToken), msg.sender, vault, c.maxQuote);
        (uint256 spent, uint256 shares) = IndexVault(vault).initialize(msg.sender, c.name, c.symbol, c.metadataURI,
            c.assets, c.amounts, c.routes, c.maxQuote, c.deadline);
        isVault[vault] = true;
        vaultOf[vault] = vault;
        emit PortfolioCreated(msg.sender, vault, vault, shares, spent);
    }
}
