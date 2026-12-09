// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IFusionV3Router} from "../execution/FusionExecutor.sol";

contract TypedTestV3Pool {
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    uint128 public liquidity = 1;
    constructor(address a, address b, uint24 f) {
        (token0, token1) = a < b ? (a,b) : (b,a);
        fee = f;
    }
    function setLiquidity(uint128 amount) external { liquidity = amount; }
}
contract TypedTestV3Factory {
    mapping(bytes32 => address) private pools;
    function setPool(address a, address b, uint24 fee, address pool) external {
        pools[keccak256(abi.encode(a < b ? a : b, a < b ? b : a, fee))] = pool;
    }
    function getPool(address a, address b, uint24 fee) external view returns (address) {
        return pools[keccak256(abi.encode(a < b ? a : b, a < b ? b : a, fee))];
    }
}
/// Fixed-price router for testing custody and atomicity; fork tests use the canonical router.
contract TypedTestV3Router is IFusionV3Router {
    address public immutable factory;
    address public immutable WETH9;
    uint256 public numerator = 1;
    bool public shortOutput;
    bytes public lastPath;
    constructor(address factory_, address weth_) { factory = factory_; WETH9 = weth_; }
    function setNumerator(uint256 n) external { numerator = n; }
    function setShortOutput(bool enabled) external { shortOutput = enabled; }
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 received) {
        lastPath = params.path;
        received = params.amountIn / numerator;
        require(received >= params.amountOutMinimum, "minimum");
        _transfer(params.path, params.recipient, params.amountIn, received, false);
    }
    function exactOutput(ExactOutputParams calldata params) external payable returns (uint256 spent) {
        lastPath = params.path;
        spent = params.amountOut * numerator;
        require(spent <= params.amountInMaximum, "maximum");
        _transfer(params.path, params.recipient, spent, params.amountOut, true);
    }
    function _transfer(bytes calldata path, address recipient, uint256 spent, uint256 received, bool reverse) private {
        address first = address(bytes20(path[:20]));
        address last = address(bytes20(path[path.length-20:]));
        IERC20(reverse ? last : first).transferFrom(msg.sender, address(this), spent);
        IERC20(reverse ? first : last).transfer(recipient, received - (shortOutput ? 1 : 0));
    }
}
