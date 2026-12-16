// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ExactERC20} from "../common/ExactERC20.sol";
import {AvantisStrategy} from "./AvantisStrategy.sol";

interface IStrategyVault {
    function closed() external view returns (bool);
}

/// @notice Per-portfolio, local-only treasury. There is deliberately no cash withdrawal path.
/// @dev Avantis is the only strategy route. The legacy V6 ABI keeps three route slots and five
/// weight slots: route 0 is Avantis, routes 1 and 2 (weights 3 and 4) are reserved and must be zero.
contract FusionFeeAllocator is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint8 private constant AVANTIS = 0;

    /// @dev `reservedAddresses`, `reservedFees` and the route 1 and 2 limits keep the legacy V6
    /// tuple encoding so existing readers can decode and hash it. They must all be zero.
    struct Routes {
        address operator;
        address guardian;
        address avUSDC;
        address[3] reservedAddresses;
        uint256[3] thresholds;
        uint256[3] maxAmounts;
        uint256[2] reservedFees;
    }

    error InvalidConfiguration();
    error Unauthorized();
    error InvalidRoute();
    error InactiveRoute();
    error InvalidAmount();
    error BalanceMismatch();

    /// @dev `reserved` is always the zero address. It keeps the legacy V6 event signature.
    event Configured(address indexed vault, bytes32 indexed routeConfigHash, address settlement,
        uint16[5] weights, address avantis, address reserved);
    event RoutePaused(uint8 indexed route, bool paused);

    address public immutable vault;
    IERC20 public immutable settlement;
    address public immutable operator;
    address public immutable guardian;
    AvantisStrategy public immutable avantis;
    bytes32 public immutable routeConfigHash;

    // Fixed at construction. Weights in basket, creator, Avantis, reserved, reserved order.
    uint16[5] public weights;
    // Route-indexed. Slots 1 and 2 are reserved and stay zero.
    uint256[3] public threshold;
    uint256[3] public maxAmount;
    uint256[3] public idle;
    bool[3] public paused;

    constructor(address vault_, IERC20 settlement_, uint16[5] memory weights_, Routes memory routes) {
        if (block.chainid != 31337 || vault_.code.length == 0 || address(settlement_).code.length == 0
            || routes.operator == address(0) || routes.guardian == address(0) || !_reservedClear(weights_, routes))
            revert InvalidConfiguration();
        uint256 total;
        for (uint256 i; i < 5; ++i) total += weights_[i];
        if (total != 10_000) revert InvalidConfiguration();
        if (weights_[2] != 0 && (routes.thresholds[AVANTIS] == 0
            || routes.maxAmounts[AVANTIS] < routes.thresholds[AVANTIS])) revert InvalidConfiguration();
        vault = vault_;
        settlement = settlement_;
        operator = routes.operator;
        guardian = routes.guardian;
        weights = weights_;
        threshold = routes.thresholds;
        maxAmount = routes.maxAmounts;
        routeConfigHash = keccak256(abi.encode(settlement_, routes));
        if (weights_[2] != 0) avantis = new AvantisStrategy(settlement_, IERC4626(routes.avUSDC), address(this));
        emit Configured(vault_, routeConfigHash, address(settlement_), weights_, address(avantis), address(0));
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert Unauthorized();
        _;
    }

    /// @notice Split the ordinary non-basket pool. The last enabled leg absorbs dust.
    /// @dev Reserved strategy slots 1 and 2 are always zero.
    function partition(uint256 pool) external view returns (uint256 creator, uint256[3] memory strategies) {
        uint256 denominator = 10_000 - weights[0];
        uint256 remainingWeight = denominator;
        uint256 remaining = pool;
        for (uint256 i = 1; i < 3; ++i) {
            uint256 weight = weights[i];
            if (weight == 0) continue;
            remainingWeight -= weight;
            uint256 amount = remainingWeight == 0 ? remaining : Math.mulDiv(pool, weight, denominator);
            remaining -= amount;
            if (i == 1) creator = amount;
            else strategies[AVANTIS] = amount;
        }
        if (remaining != 0) revert InvalidAmount();
    }

    function credit(uint256[3] calldata amounts) external nonReentrant {
        if (msg.sender != vault) revert Unauthorized();
        if (amounts[1] != 0 || amounts[2] != 0 || (amounts[AVANTIS] != 0 && weights[2] == 0)) revert InvalidRoute();
        if (amounts[AVANTIS] == 0) revert InvalidAmount();
        idle[AVANTIS] += amounts[AVANTIS];
        ExactERC20.transfer(settlement, vault, address(this), amounts[AVANTIS]);
    }

    function setPaused(uint8 route, bool value) external {
        if (msg.sender != guardian) revert Unauthorized();
        if (route != AVANTIS || weights[2] == 0) revert InvalidRoute();
        paused[route] = value;
        emit RoutePaused(route, value);
    }

    function invest(uint256 assets, uint256 minShares, uint256 deadline)
        external onlyOperator nonReentrant returns (uint256 shares)
    {
        if (weights[2] == 0 || paused[AVANTIS] || IStrategyVault(vault).closed()) revert InactiveRoute();
        if (assets < threshold[AVANTIS] || assets > maxAmount[AVANTIS] || assets > idle[AVANTIS]) revert InvalidAmount();
        idle[AVANTIS] -= assets;
        uint256 beforeBalance = settlement.balanceOf(address(this));
        settlement.forceApprove(address(avantis), assets);
        shares = avantis.invest(assets, minShares, deadline);
        settlement.forceApprove(address(avantis), 0);
        if (settlement.balanceOf(address(this)) + assets != beforeBalance) revert BalanceMismatch();
    }

    /// @notice Pausing or closing can never strand an authorized unwind.
    function unwind(uint256 shares, uint256 minAssets, uint256 deadline)
        external onlyOperator nonReentrant returns (uint256 assets)
    {
        if (address(avantis) == address(0)) revert InvalidRoute();
        uint256 beforeBalance = settlement.balanceOf(address(this));
        assets = avantis.unwind(shares, minAssets, deadline);
        if (settlement.balanceOf(address(this)) != beforeBalance + assets) revert BalanceMismatch();
        idle[AVANTIS] += assets;
    }

    function _reservedClear(uint16[5] memory weights_, Routes memory routes) private pure returns (bool) {
        for (uint256 i; i < 3; ++i) if (routes.reservedAddresses[i] != address(0)) return false;
        for (uint256 i = 1; i < 3; ++i) if (routes.thresholds[i] != 0 || routes.maxAmounts[i] != 0) return false;
        return weights_[3] == 0 && weights_[4] == 0 && routes.reservedFees[0] == 0 && routes.reservedFees[1] == 0;
    }
}
