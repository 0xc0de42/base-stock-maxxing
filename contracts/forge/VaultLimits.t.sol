// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ClankerVault} from "../contracts/vault/ClankerVault.sol";
import {ClankerVaultFactory} from "../contracts/vault/ClankerVaultFactory.sol";
import {FeeRules} from "./FeeRules.sol";
import {MisreportingExecution} from "./MisreportingExecution.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @dev Trades the vault must refuse. Each test also makes the same trade within the limit, so that a refusal can only
/// come from the limit.
contract VaultLimitsTest is VaultFixture {
    uint256 private constant BUDGET = 1e15;

    address private investor = makeAddr("investor");
    ClankerVault private vault;
    uint256 private supply;

    function setUp() public {
        vm.warp(1_900_000_000);
        _deployMarket();
        vault = _launchDefault();
        supply = vault.totalSupply();
        quote.mint(investor, BUDGET);
        vm.prank(investor);
        quote.approve(address(vault), BUDGET);
    }

    // Price limits

    function testFuzz_buyerNeverPaysMoreThanTheirLimit(uint256 shares) public {
        shares = bound(shares, 1, 10 * supply);
        uint256 price = _price(shares);

        vm.startPrank(investor);
        vm.expectRevert(ClankerVault.Slippage.selector);
        vault.depositQuote(shares, price - 1, block.timestamp);
        assertEq(vault.depositQuote(shares, price, block.timestamp), price, "the exact price is enough");
        vm.stopPrank();
    }

    function testFuzz_sellerNeverGetsLessThanTheirMinimum(uint256 shares) public {
        // From a thousandth of the vault, which is worth enough to pay out, up to the last exit.
        shares = bound(shares, supply / 1_000, supply);
        uint256 gross = _worth(vault, shares);
        (, uint32 rate,) = vault.fees();
        uint256 payout = gross - FeeRules.fee(gross, rate);

        vm.startPrank(creator);
        vm.expectRevert(ClankerVault.Slippage.selector);
        vault.redeemQuote(shares, payout + 1, block.timestamp);
        assertEq(vault.redeemQuote(shares, payout, block.timestamp), payout, "the exact payout is enough");
        vm.stopPrank();
    }

    // Reinvesting

    function test_onlyTheCreatorReinvests() public {
        vm.prank(investor);
        vault.depositQuote(supply, BUDGET, block.timestamp);
        uint256 cash = vault.cashBalance();
        // The investor is a holder as well: owning shares isn't enough.
        address[4] memory callers = [investor, protocol, address(factory), makeAddr("stranger")];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(ClankerVault.Unauthorized.selector);
            vault.reinvestCash(supply / 1_000, cash, block.timestamp);
        }
        vm.prank(creator);
        assertGt(vault.reinvestCash(supply / 1_000, cash, block.timestamp), 0, "the creator reinvests");
    }

    function test_reinvestingStaysWithinTheCreatorsLimit() public {
        // A thousandth of a basket of 100 USDC.
        uint256 cost = USDC / 10;
        vm.startPrank(creator);
        vm.expectRevert(ClankerVault.Slippage.selector);
        vault.reinvestCash(supply / 1_000, cost - 1, block.timestamp);
        assertEq(vault.reinvestCash(supply / 1_000, cost, block.timestamp), cost, "the exact cost is enough");
        vm.stopPrank();
    }

    // Deadlines

    /// The market has a deadline too, but reports `InvalidTrade`. `Slippage` shows that the vault refused by itself.
    function test_noTradeRunsAfterItsDeadline() public {
        uint256 cash = vault.cashBalance();
        _tradeUntil(block.timestamp - 1, cash, ClankerVault.Slippage.selector);
        _tradeUntil(block.timestamp, cash, bytes4(0));
    }

    function test_noLaunchRunsAfterItsDeadline() public {
        (address[] memory assets, uint256[] memory amounts) = _basket();
        ClankerVault.Creation memory creation = _creation(assets, amounts, _defaultFees());
        creation.deadline = block.timestamp - 1;
        _assertLaunchRefused(creation, ClankerVaultFactory.InvalidCreation.selector);
    }

    // The market's word

    function test_buyIsMeasuredNotTrusted() public {
        _misreport(0, 0);
        _buy(bytes4(0));
        _misreport(-1, 0);
        _buy(ClankerVault.BalanceMismatch.selector);
        _misreport(1, 0);
        _buy(ClankerVault.BalanceMismatch.selector);
        _misreport(0, 1);
        _buy(ClankerVault.BalanceMismatch.selector);
    }

    function test_saleIsMeasuredNotTrusted() public {
        _misreport(0, 0);
        _sell(bytes4(0));
        _misreport(-1, 0);
        _sell(ClankerVault.BalanceMismatch.selector);
        _misreport(1, 0);
        _sell(ClankerVault.BalanceMismatch.selector);
        _misreport(0, 1);
        _sell(ClankerVault.BalanceMismatch.selector);
    }

    // Steps. A `refusal` of zero means that the trade must succeed.

    function _buy(bytes4 refusal) private {
        vm.prank(investor);
        if (refusal != 0) vm.expectRevert(refusal);
        vault.depositQuote(supply / 10, BUDGET / 10, block.timestamp);
    }

    function _sell(bytes4 refusal) private {
        vm.prank(creator);
        if (refusal != 0) vm.expectRevert(refusal);
        vault.redeemQuote(supply / 10, 1, block.timestamp);
    }

    function _tradeUntil(uint256 deadline, uint256 cash, bytes4 refusal) private {
        vm.prank(investor);
        if (refusal != 0) vm.expectRevert(refusal);
        vault.depositQuote(supply / 10, BUDGET / 10, deadline);
        vm.prank(creator);
        if (refusal != 0) vm.expectRevert(refusal);
        vault.reinvestCash(supply / 1_000, cash, deadline);
        vm.prank(creator);
        if (refusal != 0) vm.expectRevert(refusal);
        vault.redeemQuote(supply / 10, 1, deadline);
    }

    /// From now on the market reports `reportError` more USDC than it moved, and moves `missing` less of the asset.
    function _misreport(int256 reportError, uint256 missing) private {
        address market = address(new MisreportingExecution(IERC20(address(quote)), reportError, missing));
        vm.mockFunction(address(executor), market, abi.encodeWithSelector(executor.exactOutput.selector));
        vm.mockFunction(address(executor), market, abi.encodeWithSelector(executor.sell.selector));
    }

    /// What a buyer pays for these shares: their part of the cash and of each asset, rounded up, plus the fee.
    function _price(uint256 shares) private view returns (uint256) {
        (address[] memory assets,) = _basket();
        uint256 principal = FeeRules.ceilDiv(vault.cashBalance() * shares, supply);
        for (uint256 i; i < assets.length; ++i)
            principal += FeeRules.ceilDiv(vault.collateralBalance(assets[i]) * shares, supply);
        (uint32 rate,,) = vault.fees();
        return FeeRules.grossFor(principal, rate);
    }
}
