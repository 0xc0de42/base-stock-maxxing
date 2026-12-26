// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {A3StockPools} from "./A3StockPools.sol";

interface IAeroCLFactory {
    function getPool(address, address, int24) external view returns (address);
}
interface IAeroCLPool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function tickSpacing() external view returns (int24);
    function liquidity() external view returns (uint128);
    function swap(address, bool, int256, uint160, bytes calldata) external returns (int256, int256);
}
interface IStockExecutor {
    function settlementToken() external view returns (address);
    function poolOf(address stock) external view returns (address);
    function exactOutput(address stock, uint256 amountOut, uint256 maxUSDC, address recipient, uint256 deadline)
        external returns (uint256);
    function sell(address stock, uint256 amountIn, uint256 minUSDC, address recipient, uint256 deadline)
        external returns (uint256);
}

/// @notice Fixed USDC/cStock CL10 pool registry and direct swaps. No arbitrary
/// call targets, router approvals, or custody. Base configuration is pinned to A3.
/// @dev The current factory's swap/callback ABI must be qualified on a B20-aware
/// fork before this deployment is enabled. Catalog membership is not a transfer guarantee.
contract AeroStockExecutor is IStockExecutor, ReentrancyGuardTransient {
    error InvalidPool();
    error InvalidSwap();
    error InvalidCallback();
    error Slippage();

    address public constant BASE_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    address public constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    uint256 private constant MAX_STOCKS = 64;
    uint160 private constant MIN_PRICE = 4295128740;
    uint160 private constant MAX_PRICE = 1461446703485210103287273052203988822378723970341;
    IAeroCLFactory public immutable aeroFactory;
    address public immutable override settlementToken;
    mapping(address => address) public override poolOf;

    address private transient callbackPool;
    address private transient callbackPayer;
    address private transient callbackInput;
    uint256 private transient callbackCap;
    uint256 private transient callbackPaid;

    constructor(address factory_, address usdc, address[] memory stocks, address[] memory pools) {
        if (factory_.code.length == 0 || usdc.code.length == 0 || stocks.length == 0
            || stocks.length > MAX_STOCKS|| stocks.length != pools.length) revert InvalidPool();
        if (block.chainid != 31337 && (block.chainid != 8453 || factory_ != BASE_FACTORY || usdc != BASE_USDC))
            revert InvalidPool();
        if (IERC20Metadata(usdc).decimals() != 6) revert InvalidPool();
        aeroFactory = IAeroCLFactory(factory_);
        settlementToken = usdc;
        for (uint256 i; i < stocks.length; ++i) {
            address stock = stocks[i];
            if (stock == usdc || stock.code.length == 0 || IERC20Metadata(stock).decimals() != 8
                || poolOf[stock] != address(0)) revert InvalidPool();
            if (block.chainid == 8453 && A3StockPools.pool(stock) != pools[i]) revert InvalidPool();
            _checkPool(stock, pools[i]);
            poolOf[stock] = pools[i];
        }
    }

    function _checkPool(address stock, address pool) private view {
        if (pool.code.length == 0 || aeroFactory.getPool(settlementToken, stock, 10) != pool)
            revert InvalidPool();
        (address a, address b) = settlementToken < stock ? (settlementToken, stock) : (stock, settlementToken);
        if (IAeroCLPool(pool).token0() != a || IAeroCLPool(pool).token1() != b
            || IAeroCLPool(pool).tickSpacing() != 10) revert InvalidPool();
    }

    function exactOutput(address stock, uint256 amountOut, uint256 maxUSDC, address recipient, uint256 deadline)
        external override nonReentrant returns (uint256 spent)
    {
        return _swap(stock, settlementToken, stock, amountOut, maxUSDC, recipient, deadline, true);
    }

    function sell(address stock, uint256 amountIn, uint256 minUSDC, address recipient, uint256 deadline)
        external override nonReentrant returns (uint256 received)
    {
        return _swap(stock, stock, settlementToken, amountIn, minUSDC, recipient, deadline, false);
    }

    function _swap(address stock, address input, address output, uint256 amount, uint256 limit,
        address recipient, uint256 deadline, bool exactOut) private returns (uint256 result)
    {
        address pool = poolOf[stock];
        _checkPool(stock, pool);
        if (IAeroCLPool(pool).liquidity() == 0 || block.timestamp > deadline || amount == 0 || limit == 0
            || amount > uint256(type(int256).max) || recipient == address(0) || recipient == pool
            || recipient == address(this)) revert InvalidSwap();
        bool zeroForOne = input < output;
        uint256 beforeIn = IERC20(input).balanceOf(msg.sender);
        uint256 beforeOut = IERC20(output).balanceOf(recipient);
        callbackPool = pool;
        callbackPayer = msg.sender;
        callbackInput = input;
        callbackCap = exactOut ? limit : amount;
        (int256 d0, int256 d1) = IAeroCLPool(pool).swap(recipient, zeroForOne,
            exactOut ? -int256(amount) : int256(amount), zeroForOne ? MIN_PRICE : MAX_PRICE, "");
        int256 inDelta = zeroForOne ? d0 : d1;
        int256 outDelta = zeroForOne ? d1 : d0;
        if (callbackPool != address(0) || inDelta <= 0 || outDelta >= 0 || outDelta == type(int256).min)
            revert InvalidCallback();
        uint256 paid = uint256(inDelta);
        uint256 got = uint256(-outDelta);
        if (paid != callbackPaid || IERC20(input).balanceOf(msg.sender) + paid != beforeIn
            || IERC20(output).balanceOf(recipient) != beforeOut + got) revert InvalidSwap();
        if (exactOut ? (got != amount || paid > limit) : (paid != amount || got < limit)) revert Slippage();
        callbackPaid = 0;
        return exactOut ? paid : got;
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (msg.sender != callbackPool || callbackPool == address(0)) revert InvalidCallback();
        bool zeroForOne = IAeroCLPool(msg.sender).token0() == callbackInput;
        int256 owed = zeroForOne ? amount0Delta : amount1Delta;
        int256 other = zeroForOne ? amount1Delta : amount0Delta;
        if (owed <= 0 || other >= 0 || uint256(owed) > callbackCap) revert Slippage();
        address payer = callbackPayer;
        address input = callbackInput;
        callbackPool = address(0);
        callbackPayer = address(0);
        callbackInput = address(0);
        callbackCap = 0;
        callbackPaid = uint256(owed);
        ExactERC20.transfer(IERC20(input), payer, msg.sender, uint256(owed));
    }
}
