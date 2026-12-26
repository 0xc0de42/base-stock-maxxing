// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {FusionTestToken} from "../contracts/test/FusionCoreMocks.sol";
import {ClankerVault} from "../contracts/vault/ClankerVault.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @dev Which baskets can be launched. An index is a vault that holds shares of another vault.
contract VaultLaunchTest is VaultFixture {
    function setUp() public {
        _deployMarket();
    }

    function test_basketListsEachAssetOnce() public {
        _assertPairRefused(address(stock), 50 * USDC, address(stock), 30 * USDC);
        _assertPairRefused(address(quote), 50 * USDC, address(quote), 30 * USDC);
        ClankerVault nested = _launchDefault();
        uint256 shares = nested.totalSupply() / 10;
        _assertPairRefused(address(nested), shares, address(nested), shares);
    }

    function test_basketNeedsAMarketAndAnAmountForEachAsset() public {
        _assertPairRefused(address(stock), 50 * USDC, address(new FusionTestToken("UNKNOWN", 6)), 30 * USDC);
        _assertPairRefused(address(stock), 50 * USDC, makeAddr("no contract"), 30 * USDC);
        _assertPairRefused(address(stock), 50 * USDC, address(otherStock), 0);
    }

    function test_indexNestsOneLevel() public {
        ClankerVault nested = _launchDefault();
        ClankerVault index = _launchIndex(nested);
        assertEq(nested.nestingDepth(), 0, "a basket of stocks nests nothing");
        assertEq(index.nestingDepth(), 1, "an index nests one level");
        _assertPairRefused(address(index), index.totalSupply() / 10, address(stock), 10 * USDC);
    }

    function test_indexRefusesAClosedVault() public {
        ClankerVault nested = _launchDefault();
        uint256 shares = nested.totalSupply();
        vm.prank(creator);
        nested.redeemQuote(shares, 1, block.timestamp);
        assertTrue(nested.closed(), "the last exit closes the vault");
        _assertPairRefused(address(nested), shares, address(stock), 10 * USDC);
    }

    /// The invariants only trade a basket of stocks. Here each trade of the index is a trade in the nested vault as well.
    function test_indexHoldsWhatItRecordsOfItsNestedVault() public {
        ClankerVault nested = _launchDefault();
        ClankerVault index = _launchIndex(nested);
        uint256 supply = index.totalSupply();
        uint256 atLaunch = index.collateralBalance(address(nested));
        assertEq(atLaunch, nested.totalSupply() - 100 * USDC * index.shareScale(), "the launch buys new nested shares");
        _assertHoldsWhatItRecords(index, nested);

        address investor = makeAddr("investor");
        uint256 budget = 1_000 * USDC;
        quote.mint(investor, budget);
        vm.startPrank(investor);
        quote.approve(address(index), budget);
        index.depositQuote(supply, budget, block.timestamp);
        assertEq(index.collateralBalance(address(nested)), 2 * atLaunch, "twice the shares need twice the basket");
        _assertHoldsWhatItRecords(index, nested);

        index.redeemQuote(supply, 1, block.timestamp);
        vm.stopPrank();
        assertEq(index.collateralBalance(address(nested)), atLaunch, "the seller's part leaves the basket");
        _assertHoldsWhatItRecords(index, nested);
    }

    // Steps

    /// A tenth of the nested vault and 10 USDC of a stock.
    function _launchIndex(ClankerVault nested) private returns (ClankerVault) {
        (address[] memory assets, uint256[] memory amounts) =
            _pair(address(nested), nested.totalSupply() / 10, address(stock), 10 * USDC);
        return _launch(assets, amounts, _defaultFees());
    }

    function _assertPairRefused(address first, uint256 firstAmount, address second, uint256 secondAmount) private {
        (address[] memory assets, uint256[] memory amounts) = _pair(first, firstAmount, second, secondAmount);
        _assertLaunchRefused(_creation(assets, amounts, _defaultFees()), ClankerVault.InvalidConfiguration.selector);
    }

    function _assertHoldsWhatItRecords(ClankerVault index, ClankerVault nested) private view {
        assertEq(nested.balanceOf(address(index)), index.collateralBalance(address(nested)), "nested shares");
        assertEq(stock.balanceOf(address(index)), index.collateralBalance(address(stock)), "stock");
        assertEq(quote.balanceOf(address(index)), index.cashBalance(), "USDC");
    }

    function _pair(address first, uint256 firstAmount, address second, uint256 secondAmount)
        private pure returns (address[] memory assets, uint256[] memory amounts)
    {
        assets = new address[](2);
        amounts = new uint256[](2);
        (assets[0], amounts[0]) = (first, firstAmount);
        (assets[1], amounts[1]) = (second, secondAmount);
    }
}
