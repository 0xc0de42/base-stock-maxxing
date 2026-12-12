// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";

/// @dev Deterministic ERC-4626 venue with an exit charge and selectable settlement failures.
contract AvantisStrategyFixture is ERC4626 {
    error VenueUnavailable();
    error WrongAllowance();

    enum Fault { None, Refuse, BelowPreview, WrongReturn, WrongDebit }

    Fault public fault;
    uint256 private depositLimit = type(uint256).max;
    uint256 private redeemLimit = type(uint256).max;
    uint256 private exitFee;

    constructor(IERC20 settlement) ERC20("Test avUSDC", "avUSDC") ERC4626(settlement) {}

    function setFault(Fault value) external { fault = value; }
    function setExitFee(uint256 value) external { exitFee = value; }
    function setCapacity(uint256 assets, uint256 shares) external {
        depositLimit = assets;
        redeemLimit = shares;
    }

    function maxDeposit(address) public view override returns (uint256) { return depositLimit; }

    function maxRedeem(address owner) public view override returns (uint256) {
        uint256 available = balanceOf(owner);
        return redeemLimit < available ? redeemLimit : available;
    }

    function previewRedeem(uint256 shares) public view override returns (uint256) {
        uint256 gross = super.previewRedeem(shares);
        return gross > exitFee ? gross - exitFee : 0;
    }

    function deposit(uint256 assets, address receiver) public override returns (uint256) {
        if (IERC20(asset()).allowance(msg.sender, address(this)) != assets) revert WrongAllowance();
        if (fault == Fault.Refuse) revert VenueUnavailable();
        uint256 shares = previewDeposit(assets);
        if (fault == Fault.BelowPreview) shares--;
        _deposit(msg.sender, receiver, fault == Fault.WrongDebit ? assets - 1 : assets, shares);
        return fault == Fault.WrongReturn ? shares + 1 : shares;
    }

    function redeem(uint256 shares, address receiver, address owner) public override returns (uint256) {
        if (fault == Fault.Refuse) revert VenueUnavailable();
        uint256 assets = previewRedeem(shares);
        if (fault == Fault.BelowPreview) assets--;
        _withdraw(msg.sender, receiver, owner, assets, fault == Fault.WrongDebit ? shares - 1 : shares);
        return fault == Fault.WrongReturn ? assets + 1 : assets;
    }
}
