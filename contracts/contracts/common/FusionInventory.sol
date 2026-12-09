// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {ExactERC20} from "./ExactERC20.sol";

/// @notice Non-administered replacement for Token Dock. Reserve ERC20s are held
/// in PoolManager (excluded by native holder rewards), with exact ERC6909 claims.
contract FusionInventory is ReentrancyGuardTransient, IUnlockCallback {
    using SafeERC20 for IERC20;
    error InvalidInventoryOperation();
    IPoolManager public immutable manager;
    mapping(address => mapping(address => uint256)) public balanceOf;
    mapping(address => uint256) public totalCredit;
    bytes32 private transient callbackHash;
    constructor(IPoolManager manager_) {
        if (address(manager_).code.length == 0) revert InvalidInventoryOperation();
        manager = manager_;
    }
    function deposit(address token, uint256 amount) external nonReentrant {
        if (token.code.length == 0 || amount == 0) revert InvalidInventoryOperation();
        ExactERC20.transfer(IERC20(token), msg.sender, address(this), amount);
        uint256 previous = manager.balanceOf(address(this), uint160(token));
        _unlock(abi.encode(true, token, address(this), amount));
        if (manager.balanceOf(address(this), uint160(token)) != previous + amount)
            revert InvalidInventoryOperation();
        balanceOf[token][msg.sender] += amount;
        totalCredit[token] += amount;
        _check(token);
    }
    function withdraw(address token, uint256 amount, address to) external nonReentrant {
        if (to == address(0) || to == address(this) || to == address(manager) || amount == 0
            || amount > balanceOf[token][msg.sender]) revert InvalidInventoryOperation();
        balanceOf[token][msg.sender] -= amount;
        totalCredit[token] -= amount;
        uint256 beforeClaim = manager.balanceOf(address(this), uint160(token));
        uint256 beforeTo = IERC20(token).balanceOf(to);
        _unlock(abi.encode(false, token, to, amount));
        if (manager.balanceOf(address(this), uint160(token)) + amount != beforeClaim
            || IERC20(token).balanceOf(to) != beforeTo + amount) revert InvalidInventoryOperation();
        _check(token);
    }
    function _check(address token) private view {
        if (manager.balanceOf(address(this), uint160(token)) < totalCredit[token])
            revert InvalidInventoryOperation();
    }
    function _unlock(bytes memory data) private {
        callbackHash = keccak256(data);
        manager.unlock(data);
        if (callbackHash != bytes32(0)) revert InvalidInventoryOperation();
    }
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager) || callbackHash == bytes32(0)
            || callbackHash != keccak256(data)) revert InvalidInventoryOperation();
        callbackHash = bytes32(0);
        (bool deposit_, address token, address to, uint256 amount) = abi.decode(data, (bool,address,address,uint256));
        Currency currency = Currency.wrap(token);
        if (deposit_) {
            manager.sync(currency);
            ExactERC20.transfer(IERC20(token), address(this), address(manager), amount);
            if (manager.settle() != amount) revert InvalidInventoryOperation();
            manager.mint(address(this), uint160(token), amount);
        } else {
            manager.burn(address(this), uint160(token), amount);
            manager.take(currency, to, amount);
        }
        return "";
    }
}
