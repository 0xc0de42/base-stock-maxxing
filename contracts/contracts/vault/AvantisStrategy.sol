// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

/// @notice Holds a single allocator's avUSDC outside the portfolio's redeemable backing.
/// @dev The allocator enforces route credit, limits and pauses. Only measured deposits
/// enter the cost ledger, so donated cash or shares confer no spending authority.
contract AvantisStrategy is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    error InvalidConfiguration();
    error Unauthorized();
    error InvalidAmount();
    error Expired();
    error CapacityExceeded();
    error MinimumNotMet();

    IERC20 public immutable settlement;
    IERC4626 public immutable savings;
    address public immutable allocator;

    uint256 public accountedShares;
    uint256 public costBasis;
    uint256 public realizedProceeds;
    uint256 public realizedCost;

    event Invested(uint256 assets, uint256 shares);
    event Unwound(uint256 shares, uint256 assets, uint256 cost);

    constructor(IERC20 settlement_, IERC4626 savings_, address allocator_) {
        if (address(settlement_).code.length == 0 || address(savings_).code.length == 0
            || address(settlement_) == address(savings_) || savings_.asset() != address(settlement_)
            || IERC20Metadata(address(settlement_)).decimals() != 6 || savings_.decimals() != 6
            || allocator_ == address(0) || allocator_ == address(this)
            || allocator_ == address(settlement_) || allocator_ == address(savings_)) revert InvalidConfiguration();
        settlement = settlement_;
        savings = savings_;
        allocator = allocator_;
    }

    function invest(uint256 assets, uint256 minShares, uint256 deadline)
        external nonReentrant returns (uint256 shares)
    {
        if (msg.sender != allocator) revert Unauthorized();
        if (block.timestamp > deadline) revert Expired();
        if (assets == 0 || minShares == 0) revert InvalidAmount();
        if (assets > savings.maxDeposit(address(this))) revert CapacityExceeded();
        if (savings.previewDeposit(assets) < minShares) revert MinimumNotMet();

        uint256 cashBefore = settlement.balanceOf(address(this));
        uint256 sharesBefore = savings.balanceOf(address(this));
        ExactERC20.transfer(settlement, allocator, address(this), assets);
        settlement.forceApprove(address(savings), assets);
        shares = savings.deposit(assets, address(this));
        settlement.forceApprove(address(savings), 0);
        if (shares < minShares) revert MinimumNotMet();
        if (settlement.balanceOf(address(this)) != cashBefore
            || settlement.allowance(address(this), address(savings)) != 0
            || savings.balanceOf(address(this)) != sharesBefore + shares) revert ExactERC20.BalanceMismatch();

        accountedShares += shares;
        costBasis += assets;
        emit Invested(assets, shares);
    }

    function unwind(uint256 shares, uint256 minAssets, uint256 deadline)
        external nonReentrant returns (uint256 assets)
    {
        if (msg.sender != allocator) revert Unauthorized();
        if (block.timestamp > deadline) revert Expired();
        uint256 owned = accountedShares;
        if (shares == 0 || shares > owned || minAssets == 0) revert InvalidAmount();
        if (shares > savings.maxRedeem(address(this))) revert CapacityExceeded();
        if (savings.previewRedeem(shares) < minAssets) revert MinimumNotMet();

        uint256 sharesBefore = savings.balanceOf(address(this));
        uint256 cashBefore = settlement.balanceOf(allocator);
        assets = savings.redeem(shares, allocator, address(this));
        if (assets < minAssets) revert MinimumNotMet();
        if (settlement.balanceOf(allocator) != cashBefore + assets
            || savings.balanceOf(address(this)) + shares != sharesBefore) revert ExactERC20.BalanceMismatch();

        // Keep rounding dust with the remaining position until the final redemption.
        uint256 cost = shares == owned ? costBasis : Math.mulDiv(costBasis, shares, owned);
        accountedShares = owned - shares;
        costBasis -= cost;
        realizedCost += cost;
        realizedProceeds += assets;
        emit Unwound(shares, assets, cost);
    }
}
