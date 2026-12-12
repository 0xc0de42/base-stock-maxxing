// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {AvantisStrategy} from "./AvantisStrategy.sol";
import {CctpUsdcDispatcher} from "./CctpUsdcDispatcher.sol";

interface IStrategyVault {
    function closed() external view returns (bool);
}

/// @notice Per-portfolio, local-only treasury. There is deliberately no cash withdrawal path.
/// @dev Route indices: 0 Avantis, 1 LLP, 2 HLP. Bridge fee indices: 0 LLP, 1 HLP.
contract FusionFeeAllocator is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    struct Routes {
        address operator;
        address guardian;
        address avUSDC;
        address messenger;
        address llpReceiver;
        address hlpReceiver;
        uint256[3] thresholds;
        uint256[3] maxAmounts;
        uint256[2] maxBridgeFees;
    }

    error InvalidConfiguration();
    error Unauthorized();
    error InvalidRoute();
    error InactiveRoute();
    error InvalidAmount();
    error BalanceMismatch();

    event Configured(address indexed vault, bytes32 indexed routeConfigHash, address settlement,
        uint16[5] weights, address avantis, address dispatcher);
    event RoutePaused(uint8 indexed route, bool paused);

    address public immutable vault;
    IERC20 public immutable settlement;
    address public immutable operator;
    address public immutable guardian;
    AvantisStrategy public immutable avantis;
    CctpUsdcDispatcher public immutable dispatcher;
    bytes32 public immutable routeConfigHash;

    // Fixed at construction. Weights in basket, creator, Avantis, LLP, HLP order.
    uint16[5] public weights;
    uint256[3] public threshold;
    uint256[3] public maxAmount;
    uint256[2] public maxBridgeFee;

    uint256[3] public idle;
    uint256[3] public dispatched;
    bool[3] public paused;

    constructor(address vault_, IERC20 settlement_, uint16[5] memory weights_, Routes memory routes) {
        if (block.chainid != 31337 || vault_.code.length == 0 || address(settlement_).code.length == 0
            || routes.operator == address(0) || routes.guardian == address(0)) revert InvalidConfiguration();
        uint256 total;
        for (uint256 i; i < 5; ++i) total += weights_[i];
        if (total != 10_000) revert InvalidConfiguration();
        for (uint256 i; i < 3; ++i) {
            if (weights_[i + 2] == 0) continue;
            if (routes.thresholds[i] == 0 || routes.maxAmounts[i] < routes.thresholds[i]
                || (i != 0 && routes.maxBridgeFees[i - 1] >= routes.thresholds[i])) revert InvalidConfiguration();
        }
        vault = vault_;
        settlement = settlement_;
        operator = routes.operator;
        guardian = routes.guardian;
        weights = weights_;
        threshold = routes.thresholds;
        maxAmount = routes.maxAmounts;
        maxBridgeFee = routes.maxBridgeFees;
        routeConfigHash = keccak256(abi.encode(settlement_, routes));
        if (weights_[2] != 0) avantis = new AvantisStrategy(settlement_, IERC4626(routes.avUSDC), address(this));
        if (weights_[3] != 0 || weights_[4] != 0) {
            dispatcher = new CctpUsdcDispatcher(settlement_, routes.messenger, address(this), vault_,
                routes.llpReceiver, routes.hlpReceiver);
        }
        emit Configured(vault_, routeConfigHash, address(settlement_), weights_, address(avantis), address(dispatcher));
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert Unauthorized();
        _;
    }

    /// @notice Split the ordinary non-basket pool. The last enabled leg absorbs dust.
    function partition(uint256 pool) external view returns (uint256 creator, uint256[3] memory strategies) {
        uint256 denominator = 10_000 - weights[0];
        uint256 remainingWeight = denominator;
        uint256 remaining = pool;
        for (uint256 i = 1; i < 5; ++i) {
            uint256 weight = weights[i];
            if (weight == 0) continue;
            remainingWeight -= weight;
            uint256 amount = remainingWeight == 0 ? remaining : Math.mulDiv(pool, weight, denominator);
            remaining -= amount;
            if (i == 1) creator = amount;
            else strategies[i - 2] = amount;
        }
        if (remaining != 0) revert InvalidAmount();
    }

    function credit(uint256[3] calldata amounts) external nonReentrant {
        if (msg.sender != vault) revert Unauthorized();
        uint256 total;
        for (uint256 i; i < 3; ++i) {
            if (amounts[i] != 0 && weights[i + 2] == 0) revert InvalidRoute();
            total += amounts[i];
            idle[i] += amounts[i];
        }
        if (total == 0) revert InvalidAmount();
        ExactERC20.transfer(settlement, vault, address(this), total);
    }

    function setPaused(uint8 route, bool value) external {
        if (msg.sender != guardian) revert Unauthorized();
        if (route > 2 || weights[route + 2] == 0) revert InvalidRoute();
        paused[route] = value;
        emit RoutePaused(route, value);
    }

    function invest(uint256 assets, uint256 minShares, uint256 deadline)
        external onlyOperator nonReentrant returns (uint256 shares)
    {
        uint256 beforeBalance = _reserve(0, assets, address(avantis));
        shares = avantis.invest(assets, minShares, deadline);
        _checkDebit(beforeBalance, assets, address(avantis));
    }

    /// @notice Pausing or closing can never strand an authorized unwind.
    function unwind(uint256 shares, uint256 minAssets, uint256 deadline)
        external onlyOperator nonReentrant returns (uint256 assets)
    {
        if (address(avantis) == address(0)) revert InvalidRoute();
        uint256 beforeBalance = settlement.balanceOf(address(this));
        assets = avantis.unwind(shares, minAssets, deadline);
        if (settlement.balanceOf(address(this)) != beforeBalance + assets) revert BalanceMismatch();
        idle[0] += assets;
    }

    function dispatch(uint8 route, uint256 amount, uint256 maxFee, uint256 minProceeds, uint256 deadline,
        bytes32 operationId) external onlyOperator nonReentrant
    {
        if (route != 1 && route != 2) revert InvalidRoute();
        if (maxFee > maxBridgeFee[route - 1]) revert InvalidAmount();
        uint256 beforeBalance = _reserve(route, amount, address(dispatcher));
        dispatcher.dispatch(route, amount, maxFee, minProceeds, deadline, operationId);
        _checkDebit(beforeBalance, amount, address(dispatcher));
        dispatched[route] += amount;
    }

    function _reserve(uint8 route, uint256 amount, address target) private returns (uint256 beforeBalance) {
        if (weights[route + 2] == 0 || paused[route] || IStrategyVault(vault).closed()) revert InactiveRoute();
        if (amount < threshold[route] || amount > maxAmount[route] || amount > idle[route]) revert InvalidAmount();
        idle[route] -= amount;
        beforeBalance = settlement.balanceOf(address(this));
        settlement.forceApprove(target, amount);
    }

    function _checkDebit(uint256 beforeBalance, uint256 amount, address target) private {
        settlement.forceApprove(target, 0);
        if (settlement.balanceOf(address(this)) + amount != beforeBalance) revert BalanceMismatch();
    }
}
