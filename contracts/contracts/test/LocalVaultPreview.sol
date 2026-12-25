// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {ClankerVault} from "../vault/ClankerVault.sol";
import {LocalClankerVaultFactory} from "../vault/LocalClankerVaultFactory.sol";

IERC20 constant USDC = IERC20(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
uint256 constant CAP = 5_000_000;

error PurchaseFailed();
error DepositFailed();
error SaleFailed();

/// @dev Created only during the call so a different address buys and sells the new shares.
contract LocalPreviewHolder {
    using SafeERC20 for IERC20;

    address private immutable preview = msg.sender;
    ClankerVault private immutable vault;

    constructor(ClankerVault launched) {
        vault = launched;
    }

    function trade(uint256 shares, uint256 deadline) external returns (uint256 deposited, uint256 received) {
        if (msg.sender != preview || shares == 0) revert DepositFailed();
        uint256 beforeDeposit = USDC.balanceOf(address(this));
        USDC.forceApprove(address(vault), CAP);
        try vault.depositQuote(shares, CAP, deadline) returns (uint256 spent) {
            deposited = spent;
        } catch { revert DepositFailed(); }
        uint256 afterDeposit = USDC.balanceOf(address(this));
        if (deposited == 0 || deposited > CAP || afterDeposit + deposited != beforeDeposit
            || vault.balanceOf(address(this)) != shares) revert DepositFailed();

        _checkLegs(shares);
        try vault.redeemQuote(shares, 1, deadline) returns (uint256 proceeds) {
            received = proceeds;
        } catch { revert SaleFailed(); }
        if (received == 0 || USDC.balanceOf(address(this)) != afterDeposit + received || vault.balanceOf(address(this)) != 0)
            revert SaleFailed();
    }

    /// @dev redeemQuote skips zero quantities. Check the child too, since its cash can mask a skipped sale.
    function _checkLegs(uint256 shares) private view {
        uint256[] memory amounts = vault.previewRedeem(shares);
        address[] memory assets = vault.constituents();
        LocalClankerVaultFactory registry = LocalClankerVaultFactory(vault.factory());
        for (uint256 i; i < amounts.length; ++i) {
            if (amounts[i] == 0) revert SaleFailed();
            if (!registry.isVault(assets[i])) continue;
            uint256[] memory child = ClankerVault(assets[i]).previewRedeem(amounts[i]);
            for (uint256 j; j < child.length; ++j) if (child[j] == 0) revert SaleFailed();
        }
    }
}

/// @notice Local eth_call only. The dedicated demo funder supplies both caps in the discarded call state.
contract LocalVaultPreview {
    using SafeERC20 for IERC20;

    error InvalidPreview();

    // Written once in the constructor. Keeping them in storage gives every deployment
    // the same verifiable runtime bytecode, independent of its factory and funding account.
    LocalClankerVaultFactory public factory;
    address public funder;

    constructor(LocalClankerVaultFactory target) {
        if (block.chainid != 31337 || address(target).code.length == 0 || target.executionVersion() != 5
            || target.settlementToken() != address(USDC) || target.MAX_LAUNCH_USDC() != CAP) revert InvalidPreview();
        factory = target;
        funder = msg.sender;
    }

    function simulate(bytes calldata creation) external returns (
        address target, bytes32 creationHash, uint256 spent, uint256 shares, uint256 deposited, uint256 received
    ) {
        if (msg.sender != address(0) || block.chainid != 31337 || creation.length < 4
            || bytes4(creation[:4]) != LocalClankerVaultFactory.createPortfolio.selector) revert InvalidPreview();
        ClankerVault.Creation memory config = abi.decode(creation[4:], (ClankerVault.Creation));
        target = address(factory);
        creationHash = keccak256(creation);
        if (config.maxQuote != CAP || creationHash != keccak256(abi.encodeCall(factory.createPortfolio, (config))))
            revert InvalidPreview();
        if (USDC.balanceOf(funder) < 2 * CAP || USDC.allowance(funder, address(this)) < 2 * CAP)
            revert InvalidPreview();

        ExactERC20.transfer(USDC, funder, address(this), 2 * CAP);
        uint256 beforePurchase = USDC.balanceOf(address(this));
        USDC.forceApprove(target, CAP);
        ClankerVault vault;
        try factory.createPortfolio(config) returns (address launched) {
            vault = ClankerVault(launched);
        } catch { revert PurchaseFailed(); }
        spent = beforePurchase - USDC.balanceOf(address(this));
        shares = vault.balanceOf(address(this));
        if (spent == 0 || spent > CAP || shares == 0 || vault.totalSupply() != shares || !factory.isVault(address(vault))
            || address(vault) != factory.predictVault(address(this), config.salt) || vault.factory() != target
            || vault.creator() != address(this)) revert PurchaseFailed();

        LocalPreviewHolder holder = new LocalPreviewHolder(vault);
        ExactERC20.transfer(USDC, address(this), address(holder), CAP);
        (deposited, received) = holder.trade(shares / 2, config.deadline);
    }
}
