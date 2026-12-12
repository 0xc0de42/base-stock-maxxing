// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {ClankerV5Types as V5} from "../clanker/ClankerV5Spec.sol";
import {IClankerLocker} from "../vault/LocalClankerVaultExecution.sol";
import {TypedTestV3Pool} from "./TypedExecutionMocks.sol";

contract RouteV3Pool is TypedTestV3Pool {
    int24 public immutable tickSpacing;
    constructor(address a, address b, uint24 f, int24 spacing) TypedTestV3Pool(a, b, f) {
        tickSpacing = spacing;
    }
}

contract RoutePositions {
    struct Position { uint96 nonce; address operator; address token0; address token1; uint24 fee;
        int24 lower; int24 upper; uint128 liquidity; uint256 growth0; uint256 growth1; uint128 owed0; uint128 owed1; }
    mapping(uint256 => Position) public positions;
    function set(uint256 id, address a, address b, uint24 fee) external {
        Position storage position = positions[id];
        (position.token0, position.token1) = a < b ? (a, b) : (b, a);
        position.fee = fee;
    }
}

contract RouteV3Registry {
    struct Registration { address token; uint256 id; address locker; }
    mapping(address => Registration) public deploymentInfoForToken;
    function set(address token, uint256 id) external {
        deploymentInfoForToken[token] = Registration(token, id, address(this));
    }
}

contract RouteV4Registry {
    struct Registration { address token; address hook; address locker; }
    mapping(address => Registration) public deploymentInfoForToken;
    mapping(address => IClankerLocker.Rewards) private rewards;
    function factory() external view returns (address) { return address(this); }
    function set(address token, PoolKey calldata key) external {
        deploymentInfoForToken[token] = Registration(token, address(key.hooks), address(this));
        rewards[token].token = token;
        rewards[token].positionId = 19;
        rewards[token].poolKey = key;
    }
    function tokenRewards(address token) external view returns (IClankerLocker.Rewards memory) {
        return rewards[token];
    }
}

contract RoutePoolState {
    using PoolIdLibrary for PoolKey;
    mapping(bytes32 => bytes32) public extsload;
    function setLiquidity(PoolKey calldata key, uint128 liquidity) external {
        bytes32 slot = keccak256(abi.encode(key.toId(), uint256(6)));
        extsload[slot] = bytes32(uint256(1 << 96));
        extsload[bytes32(uint256(slot) + 3)] = bytes32(uint256(liquidity));
    }
}

contract RouteV5Registry {
    using PoolIdLibrary for PoolKey;
    address public immutable poolManager;
    address public immutable hook;
    mapping(address => bool) public isLaunchToken;
    mapping(address => V5.CreatorRights) public creatorRights;
    constructor(address manager, address hook_) { poolManager = manager; hook = hook_; }
    function set(address token, address quote, PoolKey calldata key) external {
        bytes32 id = PoolId.unwrap(key.toId());
        isLaunchToken[token] = true;
        creatorRights[token].poolId = id;
        V5.PoolConfig memory config;
        config.initialized = true;
        config.tokenIsCurrency0 = token < quote;
        config.token = token;
        config.quoteToken = quote;
        IRouteHookFixture(hook).register(id, config, new V5.FeeSlot[](0));
    }
}

interface IRouteHookFixture {
    function register(bytes32 id, V5.PoolConfig calldata config, V5.FeeSlot[] calldata slots) external;
}
