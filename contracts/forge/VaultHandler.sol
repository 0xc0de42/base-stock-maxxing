// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {FusionTestToken} from "../contracts/test/FusionCoreMocks.sol";
import {ClankerVault} from "../contracts/vault/ClankerVault.sol";
import {VaultFeeEscrow} from "../contracts/vault/VaultFeeEscrow.sol";
import {VaultFeePolicy} from "../contracts/vault/VaultFeePolicy.sol";
import {FeeRules} from "./FeeRules.sol";
import {VaultFixture} from "./VaultFixture.sol";

/// @dev Random trades by the creator and three investors. Every call must succeed, because a failed assertion here is
/// a revert as well. So each action works out first whether the vault would refuse the trade, and returns early if so.
/// When the last holder leaves, the vault closes and the handler launches the next one with other fees.
contract VaultHandler is VaultFixture {
    /// Above this a buyer is out of money. After everyone but a tiny holder has left, a share can cost more than this.
    uint256 private constant BUYER_LIMIT = 1e15;

    struct Books {
        uint256 supply;
        uint256 cash;
        uint256[] collateral;
        uint256 backing;
    }

    ClankerVault public vault;
    VaultFeeEscrow public escrow;
    address[] private actors;
    address[] private assets;
    /// Tokens sent to the current vault outside of a trade.
    mapping(address vault => mapping(address token => uint256 amount)) private donated;
    /// Successful calls of each action.
    mapping(bytes32 action => uint256 count) public done;

    constructor() {
        _deployMarket();
        (assets,) = _basket();
        actors.push(creator);
        actors.push(makeAddr("investor one"));
        actors.push(makeAddr("investor two"));
        actors.push(makeAddr("investor three"));
        _open(VaultFeePolicy.Config({depositRate: 2_000_000, withdrawalRate: 3_000_000, accumulationBps: 7_000}));
    }

    // Actions

    function buy(uint256 actorSeed, uint256 shareSeed, uint256 magnitude, uint256 slack) external {
        _buy(_actor(actorSeed), _shares(shareSeed, magnitude), bound(slack, 0, 1_000 * USDC));
    }

    function sell(uint256 actorSeed, uint256 shareSeed, uint256 magnitude) external {
        address actor = _actor(actorSeed);
        uint256 held = vault.balanceOf(actor);
        uint256 shares = _shares(shareSeed, magnitude);
        if (shares > held) shares = held;
        // The last redemption closes the vault. That is what sellAll is for: it launches the next one.
        if (shares == vault.totalSupply()) return;
        _sell(actor, shares);
    }

    function sellAll(uint256 actorSeed, uint256 depositRate, uint256 withdrawalRate, uint256 accumulationBps) external {
        address actor = _actor(actorSeed);
        _sell(actor, vault.balanceOf(actor));
        if (vault.totalSupply() != 0) return;

        assertTrue(vault.closed(), "the last redemption closes the vault");
        assertEq(_books().backing, 0, "a closed vault has no backing");
        assertEq(quote.balanceOf(address(escrow)), escrow.totalOwed(), "a closed vault leaves its fees claimable");
        ++done["close"];
        _open(VaultFeePolicy.Config({
            depositRate: uint32(bound(depositRate, 1_000_000, 10_000_000)),
            withdrawalRate: uint32(bound(withdrawalRate, 1_000_000, 10_000_000)),
            accumulationBps: uint16(bound(accumulationBps, 0, 10_000))
        }));
    }

    function buyThenSell(uint256 actorSeed, uint256 shareSeed, uint256 magnitude) external {
        address actor = _actor(actorSeed);
        uint256 shares = _shares(shareSeed, magnitude);
        uint256 spent = _buy(actor, shares, 0);
        if (spent == 0) return;
        uint256 received = _sell(actor, shares);
        if (received == 0) return;
        assertLe(received, spent, "a buy followed by a sale makes no profit");
        ++done["buyThenSell"];
    }

    function reinvest(uint256 shareSeed) external {
        Books memory before = _books();
        // Enough shares to buy one unit of each asset, and no more than the retained cash pays for.
        uint256 smallest = before.collateral[0];
        for (uint256 i = 1; i < assets.length; ++i)
            if (before.collateral[i] < smallest) smallest = before.collateral[i];
        uint256 lowest = FeeRules.ceilDiv(before.supply, smallest);
        uint256 highest = before.supply * before.cash / (before.backing - before.cash);
        if (highest > before.supply) highest = before.supply;
        if (lowest > highest) return;
        uint256 shares = bound(shareSeed, lowest, highest);

        vm.prank(creator);
        uint256 spent = vault.reinvestCash(shares, before.cash, block.timestamp);

        Books memory afterwards = _books();
        assertGt(spent, 0, "reinvesting spends cash");
        assertEq(afterwards.cash, before.cash - spent, "reinvesting spends recorded cash");
        assertEq(afterwards.supply, before.supply, "reinvesting issues no shares");
        assertEq(afterwards.backing, before.backing, "reinvesting at an unchanged price keeps the backing");
        ++done["reinvest"];
    }

    function donate(uint256 tokenSeed, uint256 amount) external {
        address token = assets[bound(tokenSeed, 0, assets.length - 1)];
        amount = bound(amount, 1, 1_000 * USDC);
        Books memory before = _books();
        donated[address(vault)][token] += amount;
        FusionTestToken(token).mint(address(vault), amount);
        assertEq(_books().backing, before.backing, "a donation is not backing");
        ++done["donate"];
    }

    function claim(uint256 recipientSeed) external {
        address recipient = recipientSeed % 2 == 0 ? protocol : creator;
        uint256 owed = escrow.owed(recipient, address(quote));
        if (owed == 0) return;
        uint256 balance = quote.balanceOf(recipient);
        escrow.claimFor(recipient, address(quote));
        assertEq(quote.balanceOf(recipient), balance + owed, "a claim pays what is owed");
        assertEq(escrow.owed(recipient, address(quote)), 0, "a claim pays once");
        ++done["claim"];
    }

    // What the invariants compare

    /// What the vault should hold of a token: what it records, plus what someone sent it outside of a trade.
    function recorded(address token) external view returns (uint256) {
        uint256 cash = token == address(quote) ? vault.cashBalance() : 0;
        return cash + vault.collateralBalance(token) + donated[address(vault)][token];
    }

    function basket() external view returns (address[] memory) { return assets; }
    function settlement() external view returns (address) { return address(quote); }
    function feeRecipients() external view returns (address, address) { return (protocol, creator); }

    // Steps

    function _open(VaultFeePolicy.Config memory fees) private {
        vault = _launch(fees);
        escrow = vault.feeEscrow();
        for (uint256 i; i < actors.length; ++i) {
            vm.prank(actors[i]);
            quote.approve(address(vault), type(uint256).max);
        }
    }

    /// Returns what the buyer paid, or 0 when the purchase costs more than any buyer has.
    function _buy(address actor, uint256 shares, uint256 slack) private returns (uint256 spent) {
        Books memory before = _books();
        uint256 principal = FeeRules.ceilDiv(before.cash * shares, before.supply);
        for (uint256 i; i < assets.length; ++i)
            principal += FeeRules.ceilDiv(before.collateral[i] * shares, before.supply);
        (uint32 rate,,) = vault.fees();
        uint256 gross = FeeRules.grossFor(principal, rate);
        if (gross > BUYER_LIMIT) return 0;

        uint256 cash = vault.previewCash(shares, true);
        assertGe(cash * before.supply, before.cash * shares, "a buyer pays at least their part of the cash");
        quote.mint(actor, gross + slack);
        uint256 balance = quote.balanceOf(actor);
        uint256 held = vault.balanceOf(actor);

        vm.prank(actor);
        spent = vault.depositQuote(shares, gross + slack, block.timestamp);

        assertEq(spent, gross, "a buyer pays the principal and the fee");
        assertEq(quote.balanceOf(actor), balance - spent, "a buyer gets unused USDC back");
        assertEq(vault.balanceOf(actor), held + shares, "a buyer gets the shares");
        _assertNotDiluted(before);
        ++done["buy"];
    }

    /// Returns what the seller received, or 0 when the shares are worth too little to pay anything out.
    function _sell(address actor, uint256 shares) private returns (uint256 received) {
        if (shares == 0) return 0;
        Books memory before = _books();
        uint256 gross = before.cash * shares / before.supply;
        for (uint256 i; i < assets.length; ++i) gross += before.collateral[i] * shares / before.supply;
        (, uint32 rate,) = vault.fees();
        uint256 payout = gross - FeeRules.fee(gross, rate);
        if (payout == 0) return 0;

        uint256 cash = vault.previewCash(shares, false);
        assertLe(cash * before.supply, before.cash * shares, "a seller gets at most their part of the cash");
        uint256 balance = quote.balanceOf(actor);
        uint256 held = vault.balanceOf(actor);

        vm.prank(actor);
        received = vault.redeemQuote(shares, payout, block.timestamp);

        assertEq(received, payout, "a seller gets their part minus the fee");
        assertEq(quote.balanceOf(actor), balance + received, "a seller is paid in USDC");
        assertEq(vault.balanceOf(actor), held - shares, "a seller gives up the shares");
        _assertNotDiluted(before);
        ++done["sell"];
    }

    /// Each part of the backing is compared on its own: a gain in one must not hide a loss in another.
    function _assertNotDiluted(Books memory before) private view {
        Books memory afterwards = _books();
        if (afterwards.supply == 0) return;
        assertGe(afterwards.cash * before.supply, before.cash * afterwards.supply, "cash per share never falls");
        for (uint256 i; i < assets.length; ++i)
            assertGe(afterwards.collateral[i] * before.supply, before.collateral[i] * afterwards.supply,
                "assets per share never fall");
    }

    function _books() private view returns (Books memory books) {
        books.supply = vault.totalSupply();
        books.cash = vault.cashBalance();
        books.backing = books.cash;
        books.collateral = new uint256[](assets.length);
        for (uint256 i; i < assets.length; ++i) {
            books.collateral[i] = vault.collateralBalance(assets[i]);
            books.backing += books.collateral[i];
        }
    }

    function _actor(uint256 seed) private view returns (address) { return actors[bound(seed, 0, actors.length - 1)]; }

    /// From a millionth of a raw unit of USDC at the launch price up to 10,000 USDC, each size equally likely.
    function _shares(uint256 seed, uint256 magnitude) private pure returns (uint256) {
        return bound(seed, 1, 10 ** bound(magnitude, 6, 22));
    }
}
