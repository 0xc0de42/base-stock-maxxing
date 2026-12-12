// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAeroCLPool, IAeroCLFactory} from "../vault/AeroStockExecutor.sol";

interface IVaultCLCallback {
    function uniswapV3SwapCallback(int256, int256, bytes calldata) external;
}

/// @dev ABI and accounting test doubles, not liquidity or native pricing models.
contract VaultCLFactoryMock is IAeroCLFactory {
    mapping(bytes32 => address) private pools;
    function setPool(address a, address b, int24 spacing, address pool) external {
        pools[keccak256(abi.encode(a < b ? a : b, a < b ? b : a, spacing))] = pool;
    }
    function getPool(address a, address b, int24 spacing) external view override returns (address) {
        return pools[keccak256(abi.encode(a < b ? a : b, a < b ? b : a, spacing))];
    }
}
contract VaultCLPoolMock is IAeroCLPool {
    using SafeERC20 for IERC20;
    address public immutable override token0;
    address public immutable override token1;
    address public immutable usdc;
    int24 public constant override tickSpacing = 10;
    uint128 public override liquidity = 1;
    bool public partialFill;
    constructor(address usdc_, address stock) {
        usdc = usdc_;
        (token0, token1) = usdc_ < stock ? (usdc_, stock) : (stock, usdc_);
    }
    function setPartialFill(bool value) external { partialFill = value; }
    function setLiquidity(uint128 value) external { liquidity = value; }
    function swap(address recipient, bool zeroForOne, int256 specified, uint160, bytes calldata data)
        external override returns (int256, int256)
    {
        address input = zeroForOne ? token0 : token1;
        address output = zeroForOne ? token1 : token0;
        uint256 paid;
        uint256 got;
        // Fixed 100 USDC per 1 stock: raw units have equal value.
        if (specified > 0) { paid = uint256(specified); got = paid; }
        else { got = uint256(-specified); paid = got; }
        if (partialFill) { paid /= 2; got /= 2; }
        uint256 beforeIn = IERC20(input).balanceOf(address(this));
        IERC20(output).safeTransfer(recipient, got);
        (int256 d0, int256 d1) = zeroForOne ? (int256(paid), -int256(got)) : (-int256(got), int256(paid));
        IVaultCLCallback(msg.sender).uniswapV3SwapCallback(d0, d1, data);
        require(IERC20(input).balanceOf(address(this)) == beforeIn + paid, "underpaid");
        return (d0, d1);
    }
}
