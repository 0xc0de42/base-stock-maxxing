// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Test} from "forge-std/Test.sol";
import {ClankerVaultExecutionMock} from "../contracts/test/ClankerVaultExecutionMock.sol";
import {FusionTestToken} from "../contracts/test/FusionCoreMocks.sol";
import {ClankerVault} from "../contracts/vault/ClankerVault.sol";
import {ClankerVaultFactory} from "../contracts/vault/ClankerVaultFactory.sol";
import {VaultFeePolicy} from "../contracts/vault/VaultFeePolicy.sol";

/// @dev A factory with two stocks and USDC. In the mock market one raw unit of a stock costs one raw unit of USDC.
abstract contract VaultFixture is Test {
    uint256 internal constant USDC = 1e6;
    uint256 internal constant MARKET_DEPTH = 1e30;

    FusionTestToken internal quote;
    FusionTestToken internal stock;
    FusionTestToken internal otherStock;
    ClankerVaultExecutionMock internal executor;
    ClankerVaultFactory internal factory;
    address internal creator = makeAddr("creator");
    address internal protocol = makeAddr("protocol");
    uint256 private launches;

    function _deployMarket() internal {
        quote = new FusionTestToken("USDC", 6);
        stock = new FusionTestToken("STOCK", 6);
        otherStock = new FusionTestToken("OTHER", 6);
        executor = new ClankerVaultExecutionMock(address(quote), address(stock));
        executor.addAsset(address(otherStock));
        quote.mint(address(executor), MARKET_DEPTH);
        stock.mint(address(executor), MARKET_DEPTH);
        otherStock.mint(address(executor), MARKET_DEPTH);
        factory = new ClankerVaultFactory(address(quote), executor, protocol);
    }

    /// 50 USDC of one stock, 30 of the other and 20 USDC held as part of the basket.
    function _basket() internal view returns (address[] memory assets, uint256[] memory amounts) {
        assets = new address[](3);
        amounts = new uint256[](3);
        (assets[0], amounts[0]) = (address(stock), 50 * USDC);
        (assets[1], amounts[1]) = (address(otherStock), 30 * USDC);
        (assets[2], amounts[2]) = (address(quote), 20 * USDC);
    }

    function _launch(VaultFeePolicy.Config memory fees) internal returns (ClankerVault) {
        (address[] memory assets, uint256[] memory amounts) = _basket();
        return _launch(assets, amounts, fees);
    }

    function _launch(address[] memory assets, uint256[] memory amounts, VaultFeePolicy.Config memory fees)
        internal returns (ClankerVault)
    {
        ClankerVault.Creation memory creation = _creation(assets, amounts, fees);
        _fund(creation);
        vm.prank(creator);
        return ClankerVault(factory.createPortfolio(creation));
    }

    /// The creator has the money and the approval, so only the vault's own rules can refuse the launch.
    function _assertLaunchRefused(ClankerVault.Creation memory creation, bytes4 reason) internal {
        _fund(creation);
        vm.prank(creator);
        vm.expectRevert(reason);
        factory.createPortfolio(creation);
    }

    /// The limit is twice the sum of the amounts, more than a launch costs: no amount here costs more than one raw unit
    /// of USDC per raw unit.
    function _creation(address[] memory assets, uint256[] memory amounts, VaultFeePolicy.Config memory fees)
        internal returns (ClankerVault.Creation memory)
    {
        uint256 principal;
        for (uint256 i; i < amounts.length; ++i) principal += amounts[i];
        return ClankerVault.Creation({
            name: "Stock Basket",
            symbol: "STOK",
            metadataURI: "ipfs://test",
            salt: bytes32(++launches),
            assets: assets,
            amounts: amounts,
            maxQuote: 2 * principal,
            deadline: block.timestamp,
            fees: fees
        });
    }

    function _fund(ClankerVault.Creation memory creation) private {
        quote.mint(creator, creation.maxQuote);
        vm.prank(creator);
        quote.approve(address(factory), creation.maxQuote);
    }

    function _launchDefault() internal returns (ClankerVault) { return _launch(_defaultFees()); }

    function _defaultFees() internal pure returns (VaultFeePolicy.Config memory) {
        return VaultFeePolicy.Config({depositRate: 2_000_000, withdrawalRate: 3_000_000, accumulationBps: 7_000});
    }

    /// What a seller of these shares gets before the fee, for the basket above.
    function _worth(ClankerVault vault, uint256 shares) internal view returns (uint256 gross) {
        uint256 supply = vault.totalSupply();
        (address[] memory assets,) = _basket();
        gross = vault.cashBalance() * shares / supply;
        for (uint256 i; i < assets.length; ++i) gross += vault.collateralBalance(assets[i]) * shares / supply;
    }
}
