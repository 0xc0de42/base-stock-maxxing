// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

interface ICctpTokenMessengerV2 {
    function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient,
        address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold) external;
}

/// @notice Fork-only CCTP V2 Standard Transfer initiation. Dispatch does not imply a destination mint.
/// @dev The paired allocator enforces the route budget, per-burn caps, threshold and pause.
contract CctpUsdcDispatcher is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    error InvalidConfiguration();
    error Unauthorized();
    error InvalidRoute();
    error InvalidOperation();
    error InvalidProceeds();
    error Expired();

    event Dispatched(uint8 indexed route, bytes32 indexed operationId, uint32 indexed domain,
        bytes32 recipient, uint256 amount, uint256 maxFee, uint256 minProceeds);

    IERC20 public immutable settlement;
    ICctpTokenMessengerV2 public immutable messenger;
    address public immutable allocator;
    address public immutable vault;
    address public immutable llpReceiver;
    address public immutable hlpReceiver;
    mapping(uint8 => uint256) public sequence;

    constructor(IERC20 settlement_, address messenger_, address allocator_, address vault_,
        address llpReceiver_, address hlpReceiver_)
    {
        if (block.chainid != 31337 || address(settlement_).code.length == 0 || messenger_.code.length == 0
            || allocator_ == address(0) || vault_ == address(0) || llpReceiver_ == address(0)
            || hlpReceiver_ == address(0) || llpReceiver_ == hlpReceiver_) revert InvalidConfiguration();
        settlement = settlement_;
        messenger = ICctpTokenMessengerV2(messenger_);
        allocator = allocator_;
        vault = vault_;
        llpReceiver = llpReceiver_;
        hlpReceiver = hlpReceiver_;
    }

    function nextOperationId(uint8 route) public view returns (bytes32) {
        if (route != 1 && route != 2) revert InvalidRoute();
        return keccak256(abi.encode(block.chainid, vault, route, sequence[route]));
    }

    function dispatch(uint8 route, uint256 amount, uint256 maxFee, uint256 minProceeds, uint256 deadline,
        bytes32 operationId) external nonReentrant
    {
        if (msg.sender != allocator) revert Unauthorized();
        if (block.timestamp > deadline) revert Expired();
        if (operationId != nextOperationId(route)) revert InvalidOperation();
        if (maxFee >= amount || minProceeds == 0 || minProceeds > amount - maxFee) revert InvalidProceeds();
        ++sequence[route];

        // CCTP domains are not EVM chain IDs. Ethereum is zero, HyperEVM is 19.
        uint32 domain = route == 1 ? 0 : 19;
        bytes32 recipient = bytes32(uint256(uint160(route == 1 ? llpReceiver : hlpReceiver)));
        uint256 beforeBalance = settlement.balanceOf(address(this));
        ExactERC20.transfer(settlement, allocator, address(this), amount);
        settlement.forceApprove(address(messenger), amount);
        messenger.depositForBurn(amount, domain, recipient, address(settlement), bytes32(0), maxFee, 2000);
        settlement.forceApprove(address(messenger), 0);
        if (settlement.balanceOf(address(this)) != beforeBalance
            || settlement.allowance(address(this), address(messenger)) != 0) revert ExactERC20.BalanceMismatch();
        emit Dispatched(route, operationId, domain, recipient, amount, maxFee, minProceeds);
    }
}
