// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {ClankerVault} from "../vault/ClankerVault.sol";
import {FusionFeeAllocator} from "../vault/FusionFeeAllocator.sol";
import {FusionStrategyFactory} from "../vault/FusionStrategyFactory.sol";
import {FusionStrategyVault} from "../vault/FusionStrategyVault.sol";
import {USDC, CAP, PurchaseFailed, DepositFailed, SaleFailed} from "./LocalVaultPreview.sol";

/// @dev Only created in the discarded call. The second buyer starts with its own full cap.
contract LocalStrategyPreviewHolder {
    using SafeERC20 for IERC20;

    address private immutable preview = msg.sender;

    function trade(FusionStrategyVault vault, uint256 shares, uint256 deadline)
        external returns (uint256 deposited, uint256 received, uint256 buyGas, uint256 sellGas)
    {
        if (msg.sender != preview || shares == 0) revert DepositFailed();
        uint256 beforeBuy = USDC.balanceOf(address(this));
        USDC.forceApprove(address(vault), CAP);
        uint256 start = gasleft();
        try vault.depositQuote(shares, CAP, deadline) returns (uint256 spent) {
            deposited = spent;
        } catch { revert DepositFailed(); }
        buyGas = start - gasleft();
        uint256 afterBuy = USDC.balanceOf(address(this));
        if (deposited == 0 || deposited > CAP || afterBuy + deposited != beforeBuy
            || vault.balanceOf(address(this)) != shares) revert DepositFailed();

        // redeemQuote skips zero quantities. Check the child too, since its cash can mask a skipped sale.
        uint256[] memory amounts = vault.previewRedeem(shares);
        address[] memory assets = vault.constituents();
        FusionStrategyFactory registry = FusionStrategyFactory(vault.factory());
        for (uint256 i; i < amounts.length; ++i) {
            if (amounts[i] == 0) revert SaleFailed();
            if (!registry.isVault(assets[i])) continue;
            uint256[] memory child = ClankerVault(assets[i]).previewRedeem(amounts[i]);
            for (uint256 j; j < child.length; ++j) if (child[j] == 0) revert SaleFailed();
        }
        start = gasleft();
        try vault.redeemQuote(shares, 1, deadline) returns (uint256 proceeds) {
            received = proceeds;
        } catch { revert SaleFailed(); }
        sellGas = start - gasleft();
        if (received == 0 || USDC.balanceOf(address(this)) != afterBuy + received
            || vault.balanceOf(address(this)) != 0) revert SaleFailed();
    }
}

/// @notice Local eth_call only. The public result is compatible with the basket quote reader.
contract LocalStrategyVaultPreview {
    using SafeERC20 for IERC20;

    error InvalidPreview();

    uint256 public constant executionVersion = 6;
    // Written once in the constructor. Keeping bindings in storage gives every deployment
    // the same verifiable runtime bytecode, independent of its factory and funding account.
    FusionStrategyFactory public factory;
    address public funder;
    bytes32 public routeConfigHash;

    struct Simulation {
        uint256 spent;
        uint256 shares;
        uint256 deposited;
        uint256 received;
        uint256 creationGas;
        uint256 buyGas;
        uint256 sellGas;
    }

    constructor(FusionStrategyFactory target) {
        if (block.chainid != 31337 || address(target).code.length == 0 || target.executionVersion() != executionVersion
            || target.settlementToken() != address(USDC) || target.MAX_LAUNCH_USDC() != CAP) revert InvalidPreview();
        factory = target;
        funder = msg.sender;
        routeConfigHash = keccak256(abi.encode(USDC, target.routeConfig()));
    }

    function simulate(bytes calldata creation) external returns (
        address target, bytes32 creationHash, uint256 spent, uint256 shares, uint256 deposited, uint256 received
    ) {
        Simulation memory result = _simulate(creation);
        return (address(factory), keccak256(creation), result.spent, result.shares, result.deposited, result.received);
    }

    /// @dev In-call gas deltas for the deployment smoke test. These exclude transaction overhead.
    function measure(bytes calldata creation) external returns (uint256 creationGas, uint256 buyGas, uint256 sellGas) {
        Simulation memory result = _simulate(creation);
        return (result.creationGas, result.buyGas, result.sellGas);
    }

    function _simulate(bytes calldata creation) private returns (Simulation memory result) {
        if (msg.sender != address(0) || block.chainid != 31337 || creation.length < 4
            || bytes4(creation[:4]) != FusionStrategyFactory.createPortfolio.selector) revert InvalidPreview();
        (ClankerVault.Creation memory config, uint16[5] memory weights) =
            abi.decode(creation[4:], (ClankerVault.Creation, uint16[5]));
        uint256 total;
        for (uint256 i; i < weights.length; ++i) total += weights[i];
        if (config.maxQuote != CAP || total != 10_000 || config.fees.accumulationBps != weights[0]
            || keccak256(creation) != keccak256(abi.encodeCall(factory.createPortfolio, (config, weights))))
            revert InvalidPreview();
        if (USDC.balanceOf(funder) < 2 * CAP || USDC.allowance(funder, address(this)) < 2 * CAP)
            revert InvalidPreview();

        ExactERC20.transfer(USDC, funder, address(this), 2 * CAP);
        uint256 beforePurchase = USDC.balanceOf(address(this));
        USDC.forceApprove(address(factory), CAP);
        FusionStrategyVault vault;
        uint256 start = gasleft();
        try factory.createPortfolio(config, weights) returns (address launched) {
            vault = FusionStrategyVault(launched);
        } catch { revert PurchaseFailed(); }
        result.creationGas = start - gasleft();
        result.spent = beforePurchase - USDC.balanceOf(address(this));
        result.shares = vault.balanceOf(address(this));
        if (result.spent == 0 || result.spent > CAP || result.shares == 0 || vault.totalSupply() != result.shares
            || !factory.isVault(address(vault)) || address(vault) != factory.predictVault(address(this), config.salt)
            || vault.factory() != address(factory) || vault.creator() != address(this)) revert PurchaseFailed();
        FusionFeeAllocator allocator = vault.allocator();
        if (allocator.vault() != address(vault) || allocator.routeConfigHash() != routeConfigHash) revert InvalidPreview();
        for (uint256 i; i < weights.length; ++i) if (allocator.weights(i) != weights[i]) revert InvalidPreview();

        LocalStrategyPreviewHolder holder = new LocalStrategyPreviewHolder();
        ExactERC20.transfer(USDC, address(this), address(holder), CAP);
        (result.deposited, result.received, result.buyGas, result.sellGas) =
            holder.trade(vault, result.shares / 2, config.deadline);
    }
}
