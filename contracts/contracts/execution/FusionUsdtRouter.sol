// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {FusionFactory} from "../common/FusionFactory.sol";
import {FusionVault} from "../common/FusionVault.sol";
import {ExactERC20} from "../common/ExactERC20.sol";

interface IStableV3Factory {
    function getPool(address, address, uint24) external view returns (address);
}

interface IStableSwapRouter02 {
    struct ExactOutputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountOut;
        uint256 amountInMaximum;
        uint160 sqrtPriceLimitX96;
    }
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function factory() external view returns (address);
    function exactOutputSingle(ExactOutputSingleParams calldata) external payable returns (uint256);
    function exactInputSingle(ExactInputSingleParams calldata) external payable returns (uint256);
}

/// @notice Atomic Base USDT entry and exit for USDC vaults registered by one Fusion factory.
contract FusionUsdtRouter is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    IERC20 public constant USDT = IERC20(0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2);
    IERC20 public constant USDC = IERC20(0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913);
    address public constant POOL = 0xD56da2B74bA826f19015E6B7Dd9Dae1903E85DA1;
    uint24 public constant FEE = 100;
    IStableSwapRouter02 public constant SWAP_ROUTER = IStableSwapRouter02(0x2626664c2603336E57B271c5C0b26F421741e481);
    FusionFactory public immutable factory;

    error InvalidRoute();
    error InvalidOrder();
    error UnexpectedBalance();
    event DepositedUsdt(address indexed user, address indexed vault, uint256 shares, uint256 usdtSpent, uint256 usdcSpent);
    event RedeemedUsdt(address indexed user, address indexed vault, uint256 shares, uint256 usdtReceived, uint256 usdcReceived);

    constructor(FusionFactory factory_) {
        address v3 = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
        if (factory_.settlementToken() != address(USDC) || SWAP_ROUTER.factory() != v3
            || IStableV3Factory(v3).getPool(address(USDT), address(USDC), FEE) != POOL
            || POOL.code.length == 0) revert InvalidRoute();
        factory = factory_;
    }

    function _share(FusionVault vault, uint256 shares, uint256 deadline) private view returns (IERC20) {
        if (shares == 0 || block.timestamp > deadline) revert InvalidOrder();
        if (!factory.isVault(address(vault))) revert InvalidRoute();
        address token = vault.token();
        if (factory.vaultOf(token) != address(vault)) revert InvalidRoute();
        return IERC20(token);
    }

    /// @param quoteBudget Exact USDC to acquire for depositQuote. Excess is swapped back to USDT.
    /// @param maxUsdt Maximum gross USDT input, including conversion fees.
    function depositUsdt(FusionVault vault, uint256 shares, uint256 quoteBudget, uint256 maxUsdt, uint256 deadline)
        external nonReentrant returns (uint256 spent)
    {
        IERC20 share = _share(vault, shares, deadline);
        if (quoteBudget == 0 || maxUsdt == 0) revert InvalidOrder();
        uint256 priorUsdt = USDT.balanceOf(address(this));
        uint256 priorUsdc = USDC.balanceOf(address(this));
        uint256 priorShares = share.balanceOf(address(this));

        ExactERC20.transfer(USDT, msg.sender, address(this), maxUsdt);
        USDT.forceApprove(address(SWAP_ROUTER), maxUsdt);
        uint256 gross = SWAP_ROUTER.exactOutputSingle(IStableSwapRouter02.ExactOutputSingleParams(
            address(USDT), address(USDC), FEE, address(this), quoteBudget, maxUsdt, 0));
        USDT.forceApprove(address(SWAP_ROUTER), 0);
        if (USDT.balanceOf(address(this)) != priorUsdt + (maxUsdt - gross)
            || USDC.balanceOf(address(this)) != priorUsdc + quoteBudget) revert UnexpectedBalance();

        USDC.forceApprove(address(vault), quoteBudget);
        uint256 quoteSpent = vault.depositQuote(shares, quoteBudget, deadline);
        USDC.forceApprove(address(vault), 0);
        uint256 excess = quoteBudget - quoteSpent;
        if (USDC.balanceOf(address(this)) != priorUsdc + excess
            || share.balanceOf(address(this)) != priorShares + shares) revert UnexpectedBalance();
        uint256 rebate = excess == 0 ? 0 : _sellUsdc(excess, 0);
        spent = gross - rebate;
        ExactERC20.transfer(USDT, address(this), msg.sender, maxUsdt - spent);
        ExactERC20.transfer(share, address(this), msg.sender, shares);
        emit DepositedUsdt(msg.sender, address(vault), shares, spent, quoteSpent);
    }

    function redeemUsdt(FusionVault vault, uint256 shares, uint256 minUsdt, uint256 deadline)
        external nonReentrant returns (uint256 received)
    {
        IERC20 share = _share(vault, shares, deadline);
        if (minUsdt == 0) revert InvalidOrder();
        uint256 priorShares = share.balanceOf(address(this));
        uint256 priorUsdc = USDC.balanceOf(address(this));
        ExactERC20.transfer(share, msg.sender, address(this), shares);
        share.forceApprove(address(vault), shares);
        uint256 quote = vault.redeemQuote(shares, 1, deadline);
        share.forceApprove(address(vault), 0);
        if (USDC.balanceOf(address(this)) != priorUsdc + quote
            || share.balanceOf(address(this)) != priorShares) revert UnexpectedBalance();
        received = _sellUsdc(quote, minUsdt);
        ExactERC20.transfer(USDT, address(this), msg.sender, received);
        emit RedeemedUsdt(msg.sender, address(vault), shares, received, quote);
    }

    function _sellUsdc(uint256 amount, uint256 minimum) private returns (uint256 received) {
        uint256 beforeIn = USDC.balanceOf(address(this));
        uint256 beforeOut = USDT.balanceOf(address(this));
        USDC.forceApprove(address(SWAP_ROUTER), amount);
        received = SWAP_ROUTER.exactInputSingle(IStableSwapRouter02.ExactInputSingleParams(
            address(USDC), address(USDT), FEE, address(this), amount, minimum, 0));
        USDC.forceApprove(address(SWAP_ROUTER), 0);
        if (received < minimum || USDC.balanceOf(address(this)) != beforeIn - amount
            || USDT.balanceOf(address(this)) != beforeOut + received) revert UnexpectedBalance();
    }
}
