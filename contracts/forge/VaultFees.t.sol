// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ClankerVault} from "../contracts/vault/ClankerVault.sol";
import {VaultFeeEscrow} from "../contracts/vault/VaultFeeEscrow.sol";
import {VaultFeePolicy} from "../contracts/vault/VaultFeePolicy.sol";
import {FeeRules} from "./FeeRules.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @dev Who gets the fee of a trade, and who may touch the escrow that holds it.
contract VaultFeesTest is VaultFixture {
    struct Balances {
        uint256 protocol;
        uint256 creator;
        uint256 cash;
    }

    address private investor = makeAddr("investor");
    address private stranger = makeAddr("stranger");

    function setUp() public {
        _deployMarket();
    }

    // The split

    /// Written out by hand, so that a mistake in FeeRules shows as well. The basket gets 70% of what the protocol leaves.
    function test_splitOfAHundredDollarTrade() public {
        // The lowest rate: 0.5% of the trade is more than a tenth of the fee.
        _assertSplit(1_000_000, 1_000_000, 500_000, 150_000, 350_000);
        // From 5% on, the protocol gets a tenth of the fee.
        _assertSplit(5_000_000, 5_000_000, 500_000, 1_350_000, 3_150_000);
        _assertSplit(8_000_000, 8_000_000, 800_000, 2_160_000, 5_040_000);
        // The highest rate: a tenth of the fee is 1% of the trade.
        _assertSplit(10_000_000, 10_000_000, 1_000_000, 2_700_000, 6_300_000);
    }

    function testFuzz_buyersFeeIsSplit(uint256 rate, uint256 otherRate, uint256 accumulationBps, uint256 shares) public {
        VaultFeePolicy.Config memory fees = _fees(rate, otherRate, accumulationBps);
        ClankerVault vault = _launch(fees);
        shares = bound(shares, 1, 10 * vault.totalSupply());
        uint256 cashPart = FeeRules.ceilDiv(vault.cashBalance() * shares, vault.totalSupply());
        Balances memory before = _balances(vault);

        uint256 spent = _buy(vault, shares);

        _assertCredited(vault, before, cashPart,
            FeeRules.split(FeeRules.fee(spent, fees.depositRate), fees.depositRate, fees.accumulationBps));
    }

    function testFuzz_sellersFeeIsSplit(uint256 rate, uint256 otherRate, uint256 accumulationBps, uint256 shares) public {
        VaultFeePolicy.Config memory fees = _fees(otherRate, rate, accumulationBps);
        ClankerVault vault = _launch(fees);
        uint256 supply = vault.totalSupply();
        // From a thousandth of the vault, which is worth enough to pay out, up to all but one share.
        shares = bound(shares, supply / 1_000, supply - 1);
        uint256 gross = _worth(vault, shares);
        uint256 cashPart = vault.cashBalance() * shares / supply;
        Balances memory before = _balances(vault);
        before.cash -= cashPart;

        vm.prank(creator);
        vault.redeemQuote(shares, 1, block.timestamp);

        _assertCredited(vault, before, 0,
            FeeRules.split(FeeRules.fee(gross, fees.withdrawalRate), fees.withdrawalRate, fees.accumulationBps));
    }

    /// Nobody is left to own the basket's part, so it goes to the creator and not into a closed vault.
    function testFuzz_lastExitPaysTheBasketsPartToTheCreator(uint256 rate, uint256 otherRate, uint256 accumulationBps) public {
        VaultFeePolicy.Config memory fees = _fees(otherRate, rate, accumulationBps);
        ClankerVault vault = _launch(fees);
        uint256 supply = vault.totalSupply();
        uint256 totalFee = FeeRules.fee(_worth(vault, supply), fees.withdrawalRate);
        uint256 protocolPart = FeeRules.split(totalFee, fees.withdrawalRate, fees.accumulationBps).protocol;
        Balances memory before = _balances(vault);

        vm.prank(creator);
        vault.redeemQuote(supply, 1, block.timestamp);

        Balances memory afterwards = _balances(vault);
        assertTrue(vault.closed(), "the last exit closes the vault");
        assertEq(afterwards.cash, 0, "a closed vault keeps no fee");
        assertEq(afterwards.protocol - before.protocol, protocolPart, "the protocol gets its usual part");
        assertEq(afterwards.creator - before.creator, totalFee - protocolPart, "the creator gets all of the rest");
    }

    // The rates

    function test_ratesAreOneToTenPercent() public {
        _launch(VaultFeePolicy.Config({depositRate: 1_000_000, withdrawalRate: 10_000_000, accumulationBps: 0}));
        _launch(VaultFeePolicy.Config({depositRate: 10_000_000, withdrawalRate: 1_000_000, accumulationBps: 10_000}));
        _assertRefused(999_999, 5_000_000, 0, VaultFeePolicy.InvalidFeeRate.selector);
        _assertRefused(10_000_001, 5_000_000, 0, VaultFeePolicy.InvalidFeeRate.selector);
        _assertRefused(5_000_000, 999_999, 0, VaultFeePolicy.InvalidFeeRate.selector);
        _assertRefused(5_000_000, 10_000_001, 0, VaultFeePolicy.InvalidFeeRate.selector);
        _assertRefused(5_000_000, 5_000_000, 10_001, VaultFeePolicy.InvalidAccumulationWeight.selector);
    }

    // The escrow

    function test_onlyTheVaultCreditsFees() public {
        ClankerVault vault = _launchDefault();
        VaultFeeEscrow escrow = vault.feeEscrow();
        // A credit takes USDC from the vault. With this approval, only the check on the caller protects the basket.
        vm.prank(address(vault));
        quote.approve(address(escrow), 2 * USDC);
        address[3] memory callers = [stranger, creator, protocol];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(VaultFeeEscrow.Unauthorized.selector);
            escrow.credit(USDC, USDC);
        }
    }

    function test_onlyTheCreatorRedirectsCreatorFees() public {
        VaultFeeEscrow escrow = _launchDefault().feeEscrow();
        address[3] memory callers = [stranger, protocol, escrow.vault()];
        for (uint256 i; i < callers.length; ++i) {
            vm.prank(callers[i]);
            vm.expectRevert(VaultFeeEscrow.Unauthorized.selector);
            escrow.setCreatorRecipient(callers[i]);
        }
        assertEq(escrow.creatorRecipient(), creator, "the creator still gets the fees");
    }

    function test_redirectedFeesStartWithTheNextTrade() public {
        ClankerVault vault = _launchDefault();
        VaultFeeEscrow escrow = vault.feeEscrow();
        address treasury = makeAddr("treasury");
        uint256 earned = escrow.owed(creator, address(quote));

        vm.prank(creator);
        escrow.setCreatorRecipient(treasury);
        uint256 spent = _buy(vault, vault.totalSupply());

        (uint32 rate,, uint16 accumulationBps) = vault.fees();
        uint256 creatorPart = FeeRules.split(FeeRules.fee(spent, rate), rate, accumulationBps).creator;
        assertGt(creatorPart, 0, "the trade pays a creator fee");
        assertEq(escrow.owed(treasury, address(quote)), creatorPart, "the new recipient gets the next fee");
        assertEq(escrow.owed(creator, address(quote)), earned, "the creator keeps what was already earned");
    }

    function test_claimToPaysOnlyTheCallersFees() public {
        VaultFeeEscrow escrow = _launchDefault().feeEscrow();
        address destination = makeAddr("destination");
        uint256 creatorOwed = escrow.owed(creator, address(quote));
        uint256 protocolOwed = escrow.owed(protocol, address(quote));

        vm.prank(stranger);
        vm.expectRevert(VaultFeeEscrow.NothingToClaim.selector);
        escrow.claimTo(address(quote), stranger);

        vm.prank(creator);
        escrow.claimTo(address(quote), destination);
        assertEq(quote.balanceOf(destination), creatorOwed, "the destination gets the creator's fees");
        assertEq(escrow.owed(protocol, address(quote)), protocolOwed, "the protocol's fees stay");

        vm.prank(creator);
        vm.expectRevert(VaultFeeEscrow.NothingToClaim.selector);
        escrow.claimTo(address(quote), destination);
    }

    // Steps

    /// External, so that a test can expect the whole launch to be refused.
    function launch(VaultFeePolicy.Config memory fees) external { _launch(fees); }

    function _assertRefused(uint32 depositRate, uint32 withdrawalRate, uint16 accumulationBps, bytes4 reason) private {
        vm.expectRevert(reason);
        this.launch(VaultFeePolicy.Config(depositRate, withdrawalRate, accumulationBps));
        // The refused launch ended before it stopped acting as the creator.
        vm.stopPrank();
    }

    function _assertSplit(uint32 rate, uint256 total, uint256 protocolPart, uint256 creatorPart, uint256 basketPart) private {
        ClankerVault vault = _launch(VaultFeePolicy.Config(rate, rate, 7_000));
        VaultFeePolicy.Breakdown memory fee = vault.previewFee(100 * USDC, true);
        assertEq(fee.totalFee, total, "total");
        assertEq(fee.protocolFee, protocolPart, "protocol");
        assertEq(fee.creatorFee, creatorPart, "creator");
        assertEq(fee.accumulationFee, basketPart, "basket");
    }

    function _assertCredited(ClankerVault vault, Balances memory before, uint256 cashPart, FeeRules.Parts memory parts)
        private view
    {
        Balances memory afterwards = _balances(vault);
        assertEq(afterwards.protocol - before.protocol, parts.protocol, "the protocol's part");
        assertEq(afterwards.creator - before.creator, parts.creator, "the creator's part");
        assertEq(afterwards.cash - before.cash, cashPart + parts.basket, "the basket's part");
    }

    function _balances(ClankerVault vault) private view returns (Balances memory) {
        VaultFeeEscrow escrow = vault.feeEscrow();
        return Balances({
            protocol: escrow.owed(protocol, address(quote)),
            creator: escrow.owed(creator, address(quote)),
            cash: vault.cashBalance()
        });
    }

    /// What a seller of these shares gets before the fee. One raw unit of a stock is worth one raw unit of USDC.
    function _worth(ClankerVault vault, uint256 shares) private view returns (uint256 gross) {
        uint256 supply = vault.totalSupply();
        (address[] memory assets,) = _basket();
        gross = vault.cashBalance() * shares / supply;
        for (uint256 i; i < assets.length; ++i) gross += vault.collateralBalance(assets[i]) * shares / supply;
    }

    function _buy(ClankerVault vault, uint256 shares) private returns (uint256 spent) {
        uint256 budget = 1e15;
        quote.mint(investor, budget);
        vm.startPrank(investor);
        quote.approve(address(vault), budget);
        spent = vault.depositQuote(shares, budget, block.timestamp);
        vm.stopPrank();
    }

    function _launchDefault() private returns (ClankerVault) {
        return _launch(VaultFeePolicy.Config({depositRate: 2_000_000, withdrawalRate: 3_000_000, accumulationBps: 7_000}));
    }

    function _fees(uint256 depositRate, uint256 withdrawalRate, uint256 accumulationBps)
        private pure returns (VaultFeePolicy.Config memory)
    {
        return VaultFeePolicy.Config({
            depositRate: uint32(bound(depositRate, 1_000_000, 10_000_000)),
            withdrawalRate: uint32(bound(withdrawalRate, 1_000_000, 10_000_000)),
            accumulationBps: uint16(bound(accumulationBps, 0, 10_000))
        });
    }
}
