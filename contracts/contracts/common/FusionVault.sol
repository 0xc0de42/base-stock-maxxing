// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IFusionLaunchAdapter} from "./IFusionLaunchAdapter.sol";
import {IFusionExecution, IFusionPriceGuard} from "./IFusionExecution.sol";
import {IFusionExecutionV2} from "./IFusionExecutionV2.sol";
import {FusionInventory} from "./FusionInventory.sol";
import {ExactERC20} from "./ExactERC20.sol";

interface IFusionFeeLedgerSetup {
    function setClaimRestricted(bool restricted) external;
    function setClaimOperator(address operator, bool allowed) external;
}
interface IImmediateVesting { function release(uint256 amount) external; }
interface IHolderRewardExclusion { function excludeSelf() external; }

/// @notice Immutable-code basket clone, preserving Fusion's fixed total supply
/// and variable outstanding supply. No creator/admin withdrawal of backing.
contract FusionVault is Initializable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    error InvalidConfiguration();
    error Unauthorized();
    error Inactive();
    error InvalidAmount();
    error Slippage();
    error BackingMismatch();
    error DispatchRequired();

    struct RevenueConfig {
        // Relative weights of NET revenue delivered to this vault. They can use
        // the former Flap VAULT-slot denominator without lossy normalization.
        uint16 denominator;
        uint16 accumulation;
        uint16 retirement;
        uint256 minStrategyQuote;
    }

    address public immutable settlementToken;
    uint256 public immutable maxSupply;
    IFusionLaunchAdapter public immutable launchAdapter;
    IFusionExecution public immutable executor;
    IFusionPriceGuard public immutable priceGuard;
    FusionInventory public immutable inventoryCustody;
    address public factory;
    address public creator;
    address public token;
    bool public funded;
    uint256 private _outstandingSupply;
    uint256 private _creatorCredit;
    uint256 private _accumulationCash;
    uint256 private _retirementCash;
    uint256 private strategyRemainder;
    uint256 private accumulationRemainder;
    uint256 public lastAccumulation;
    uint256 public lastRetirement;
    uint16 public buyFeeBps;
    RevenueConfig public revenueConfig;
    PoolKey public pool;
    address[] private basket;
    mapping(address => uint256) private _collateral;
    mapping(address => PoolKey[]) private routes;
    bool private initialBackingRecorded;
    mapping(address => bytes) private v3Routes;

    event Initialized(address indexed creator);
    event Funded(address indexed token, uint256 outstanding, uint256 creatorShares);
    event DepositedInKind(address indexed holder, uint256 shares, uint256[] amounts, uint256 strategyQuote);
    event DepositedQuote(address indexed holder, uint256 shares, uint256 spent);
    event RedeemedInKind(address indexed holder, uint256 shares, uint256[] amounts, uint256 strategyQuote);
    event RedeemedQuote(address indexed holder, uint256 shares, uint256 received);
    event RevenueSynced(uint256 creatorAmount, uint256 accumulationAmount, uint256 retirementAmount);
    event Accumulated(uint256 cashUsed, uint256 scaleWad);
    event Retired(uint256 cashUsed, uint256 shares);
    event VaultClosed();

    constructor(address quote, uint256 cap, IFusionLaunchAdapter adapter,
        IFusionExecution execution, IFusionPriceGuard guard, FusionInventory custody) {
        if (quote.code.length == 0 || cap < 1000e18 || cap > 1e33
            || address(adapter).code.length == 0 || address(execution).code.length == 0
            || address(guard).code.length == 0 || address(custody).code.length == 0
            || IERC20Metadata(quote).decimals() > 18) revert InvalidConfiguration();
        if (address(execution.manager()) != address(custody.manager())
            || adapter.poolManager() != address(custody.manager())) revert InvalidConfiguration();
        settlementToken = quote;
        maxSupply = cap;
        launchAdapter = adapter;
        executor = execution;
        priceGuard = guard;
        inventoryCustody = custody;
        _disableInitializers();
    }
    modifier onlyFactory() { if (msg.sender != factory) revert Unauthorized(); _; }
    modifier active() { if (!funded || _outstandingSupply == 0) revert Inactive(); _; }
    receive() external payable {}

    function initialize(address creator_, address[] calldata assets, RevenueConfig calldata revenue,
        PoolKey[][] calldata paths) external initializer {
        _initialize(creator_, assets, revenue, paths);
    }
    function initializeWithRoutes(address creator_, address[] calldata assets, RevenueConfig calldata revenue,
        IFusionExecutionV2.Route[] calldata paths) external initializer {
        if (paths.length != assets.length) revert InvalidConfiguration();
        PoolKey[][] memory legacy = new PoolKey[][](paths.length);
        for (uint256 i; i < paths.length; ++i) {
            IFusionExecutionV2(address(executor)).validateTypedRoute(paths[i], settlementToken, assets[i]);
            if (paths[i].protocol == IFusionExecutionV2.Protocol.V3) {
                v3Routes[assets[i]] = abi.encode(paths[i]);
            } else {
                legacy[i] = paths[i].v4;
            }
        }
        _initialize(creator_, assets, revenue, legacy);
    }
    function _initialize(address creator_, address[] calldata assets, RevenueConfig calldata revenue,
        PoolKey[][] memory paths) private {
        uint256 strategy = uint256(revenue.accumulation) + revenue.retirement;
        if (creator_ == address(0) || assets.length == 0 || assets.length > 10 || paths.length != assets.length
            || revenue.denominator == 0 || revenue.denominator > 10000 || strategy > revenue.denominator
            || (strategy == 0 ? revenue.minStrategyQuote != 0 : revenue.minStrategyQuote == 0))
            revert InvalidConfiguration();
        creator = creator_;
        factory = msg.sender;
        revenueConfig = revenue;
        for (uint256 i; i < assets.length; ++i) {
            address a = assets[i];
            if (a.code.length == 0 || IERC20Metadata(a).decimals() > 18
                || (i != 0 && a <= assets[i - 1])) revert InvalidConfiguration();
            if (a == settlementToken) {
                if (paths[i].length != 0) revert InvalidConfiguration();
            } else if (paths[i].length != 0) {
                executor.validateRoute(paths[i], settlementToken, a);
                for (uint256 j; j < paths[i].length; ++j) routes[a].push(paths[i][j]);
            }
            // Empty routes deliberately permit in-kind-only constituents.
            basket.push(a);
        }
        address ledger = launchAdapter.feeLedger();
        if (ledger != address(0)) {
            IFusionFeeLedgerSetup(ledger).setClaimRestricted(true);
            IFusionFeeLedgerSetup(ledger).setClaimOperator(address(launchAdapter), true);
        }
        emit Initialized(creator_);
    }
    function recordInitialBacking(uint256[] calldata amounts) external onlyFactory nonReentrant {
        if (initialBackingRecorded || funded || amounts.length != basket.length) revert InvalidConfiguration();
        initialBackingRecorded = true;
        for (uint256 i; i < amounts.length; ++i) {
            if (amounts[i] == 0 || IERC20(basket[i]).balanceOf(address(this)) < amounts[i]) revert BackingMismatch();
            _collateral[basket[i]] = amounts[i];
        }
    }
    function finalize(IFusionLaunchAdapter.LaunchResult calldata result, uint256 seedShares,
        uint256 minCreatorShares, uint256 deadline) external onlyFactory nonReentrant returns (uint256 creatorShares) {
        if (funded || !initialBackingRecorded || result.token.code.length == 0 || block.timestamp > deadline
            || seedShares == 0 || seedShares > maxSupply || minCreatorShares == 0) revert InvalidConfiguration();
        token = result.token;
        if (IERC20Metadata(token).decimals() != 18 || IERC20(token).totalSupply() != maxSupply)
            revert InvalidConfiguration();
        for (uint256 i; i < basket.length; ++i) if (basket[i] == token) revert InvalidConfiguration();
        address a = Currency.unwrap(result.pool.currency0);
        address b = Currency.unwrap(result.pool.currency1);
        if (!((a == token && b == settlementToken) || (b == token && a == settlementToken)))
            revert InvalidConfiguration();
        PoolKey[] memory path = new PoolKey[](1);
        path[0] = result.pool;
        executor.validateRoute(path, settlementToken, token);
        routes[token].push(result.pool);
        pool = result.pool;
        if (result.buyFeeBps > 1000) revert InvalidConfiguration();
        buyFeeBps = result.buyFeeBps;
        if (result.distributor != address(0)) IHolderRewardExclusion(result.distributor).excludeSelf();
        if (result.vestingEscrow != address(0)) IImmediateVesting(result.vestingEscrow).release(0);
        uint256 received = IERC20(token).balanceOf(address(this));
        uint256 reserve = maxSupply - seedShares;
        if (received < reserve + minCreatorShares || received >= maxSupply) revert InvalidConfiguration();
        creatorShares = received - reserve;
        if (creatorShares >= seedShares) revert InvalidConfiguration();
        _outstandingSupply = seedShares;
        if (reserve != 0) _returnToInventory(reserve);
        ExactERC20.transfer(IERC20(token), address(this), creator, creatorShares);
        funded = true;
        _assertBacking();
        emit Funded(token, seedShares, creatorShares);
    }
    function constituents() external view returns (address[] memory) { return basket; }
    function route(address asset) external view returns (PoolKey[] memory) { return routes[asset]; }
    function executionRoute(address asset) external view returns (IFusionExecutionV2.Route memory result) {
        if (v3Routes[asset].length != 0) return abi.decode(v3Routes[asset], (IFusionExecutionV2.Route));
        result.v4 = routes[asset];
    }
    function outstandingSupply() external view nonReentrantView returns (uint256) { return _outstandingSupply; }
    function inventory() external view nonReentrantView returns (uint256) { return maxSupply - _outstandingSupply; }
    function collateralBalance(address asset) external view nonReentrantView returns (uint256) { return _collateral[asset]; }
    function creatorCredit() external view nonReentrantView returns (uint256) { return _creatorCredit; }
    function accumulationCash() external view nonReentrantView returns (uint256) { return _accumulationCash; }
    function retirementCash() external view nonReentrantView returns (uint256) { return _retirementCash; }
    function closed() external view returns (bool) { return funded && _outstandingSupply == 0; }

    function _splitRevenue() private view returns (uint256 c, uint256 a, uint256 r, uint256 sr, uint256 ar) {
        uint256 reserved = _collateral[settlementToken] + _creatorCredit + _accumulationCash + _retirementCash;
        uint256 balance = IERC20(settlementToken).balanceOf(address(this));
        if (balance < reserved) revert BackingMismatch();
        uint256 excess = balance - reserved;
        uint256 strategy = uint256(revenueConfig.accumulation) + revenueConfig.retirement;
        if (_outstandingSupply == 0 || strategy == 0) return (excess, 0, 0, 0, 0);
        uint256 rem = mulmod(excess, strategy, revenueConfig.denominator) + strategyRemainder;
        uint256 strategies = Math.mulDiv(excess, strategy, revenueConfig.denominator) + rem / revenueConfig.denominator;
        sr = rem % revenueConfig.denominator;
        c = excess - strategies;
        rem = mulmod(strategies, revenueConfig.accumulation, strategy) + accumulationRemainder;
        a = Math.mulDiv(strategies, revenueConfig.accumulation, strategy) + rem / strategy;
        ar = rem % strategy;
        r = strategies - a;
    }
    function pendingRevenue() external view nonReentrantView returns (uint256 c, uint256 a, uint256 r) {
        (c,a,r,,) = _splitRevenue();
    }
    function unclaimedRevenue() external view returns (uint256) {
        return launchAdapter.pendingRevenue(token, settlementToken, address(this));
    }
    function _syncRevenue() private {
        (uint256 c,uint256 a,uint256 r,uint256 sr,uint256 ar) = _splitRevenue();
        strategyRemainder = sr;
        accumulationRemainder = ar;
        _creatorCredit += c; _accumulationCash += a; _retirementCash += r;
        if (c + a + r != 0) emit RevenueSynced(c,a,r);
    }
    function syncRevenue() external nonReentrant { if (!funded) revert Inactive(); _syncRevenue(); }
    function claimRevenue() external nonReentrant {
        if (!funded) revert Inactive();
        launchAdapter.claimRevenue(token, settlementToken, address(this));
        _syncRevenue(); _assertBacking();
    }
    function forwardTaxRevenue() external nonReentrant returns (uint256 amount) {
        if (!funded) revert Inactive();
        _syncRevenue(); amount = _creatorCredit; _creatorCredit = 0;
        ExactERC20.transfer(IERC20(settlementToken), address(this), creator, amount);
        _assertBacking();
    }
    function forwardNativeTaxRevenue() external nonReentrant returns (uint256 amount) {
        if (!funded) revert Inactive();
        amount = address(this).balance;
        (bool ok,) = payable(creator).call{value:amount}("");
        if (!ok) revert BackingMismatch();
    }
    function _checkIssuance(uint256 shares) private view {
        if (shares == 0 || shares > maxSupply - _outstandingSupply) revert InvalidAmount();
        if ((revenueConfig.accumulation != 0 || revenueConfig.retirement != 0)
            && launchAdapter.pendingRevenue(token, settlementToken, address(this)) != 0) revert DispatchRequired();
    }
    function _strategy(uint256 shares, Math.Rounding rounding, uint256 pa, uint256 pr)
        private view returns (uint256 a,uint256 r) {
        a = Math.mulDiv(_accumulationCash + pa, shares, _outstandingSupply, rounding);
        r = Math.mulDiv(_retirementCash + pr, shares, _outstandingSupply, rounding);
    }
    function _amounts(uint256 shares, Math.Rounding rounding) private view returns (uint256[] memory amounts) {
        amounts = new uint256[](basket.length);
        for (uint256 i; i < basket.length; ++i)
            amounts[i] = Math.mulDiv(_collateral[basket[i]], shares, _outstandingSupply, rounding);
    }
    function previewDeposit(uint256 shares) external view nonReentrantView active returns (uint256[] memory) {
        _checkIssuance(shares); return _amounts(shares,Math.Rounding.Ceil);
    }
    function previewRedeem(uint256 shares) external view nonReentrantView active returns (uint256[] memory) {
        if (shares == 0 || shares > _outstandingSupply) revert InvalidAmount();
        return _amounts(shares,Math.Rounding.Floor);
    }
    function previewStrategyCash(uint256 shares, bool issuance) external view nonReentrantView active
        returns (uint256 a, uint256 r) {
        if (issuance) _checkIssuance(shares);
        else if (shares == 0 || shares > _outstandingSupply) revert InvalidAmount();
        (,uint256 pa,uint256 pr,,) = _splitRevenue();
        return _strategy(shares,issuance ? Math.Rounding.Ceil : Math.Rounding.Floor,pa,pr);
    }
    function _beneficiary(address beneficiary) private view {
        if (beneficiary == address(0) || beneficiary == address(this) || beneficiary == address(inventoryCustody)
            || beneficiary == address(inventoryCustody.manager())) revert InvalidAmount();
    }
    function depositInKind(uint256 shares, uint256[] calldata caps, uint256 maxStrategy, uint256 deadline)
        external active nonReentrant { _deposit(msg.sender, shares,caps,maxStrategy,deadline); }
    function depositInKindFor(address beneficiary, uint256 shares, uint256[] calldata caps, uint256 maxStrategy, uint256 deadline)
        external active nonReentrant { _deposit(beneficiary,shares,caps,maxStrategy,deadline); }
    function _deposit(address beneficiary,uint256 shares,uint256[] calldata caps,uint256 maxStrategy,uint256 deadline) private {
        _beneficiary(beneficiary);
        if (block.timestamp > deadline || caps.length != basket.length) revert InvalidAmount();
        _syncRevenue(); _assertBacking(); _checkIssuance(shares);
        uint256[] memory amounts = _amounts(shares,Math.Rounding.Ceil);
        (uint256 a,uint256 r) = _strategy(shares,Math.Rounding.Ceil,0,0);
        if (a+r > maxStrategy) revert Slippage();
        for (uint256 i; i < basket.length; ++i) {
            if (amounts[i] > caps[i]) revert Slippage();
            ExactERC20.transfer(IERC20(basket[i]),msg.sender,address(this),amounts[i]);
            _collateral[basket[i]] += amounts[i];
        }
        ExactERC20.transfer(IERC20(settlementToken),msg.sender,address(this),a+r);
        _accumulationCash += a; _retirementCash += r;
        _release(beneficiary,shares); _assertBacking();
        emit DepositedInKind(beneficiary,shares,amounts,a+r);
    }
    /// Atomic quote issuance replaces asynchronous VaultEx escrows; any bad leg reverts everything.
    function depositQuote(uint256 shares, uint256 maxQuote, uint256 deadline) external active nonReentrant returns (uint256 spent) {
        if (block.timestamp > deadline || maxQuote == 0) revert InvalidAmount();
        _beneficiary(msg.sender); _syncRevenue(); _assertBacking(); _checkIssuance(shares);
        uint256[] memory amounts = _amounts(shares,Math.Rounding.Ceil);
        (uint256 a,uint256 r) = _strategy(shares,Math.Rounding.Ceil,0,0);
        spent = a+r;
        for (uint256 i; i < basket.length; ++i) if (basket[i] == settlementToken) spent += amounts[i];
        if (spent > maxQuote) revert Slippage();
        ExactERC20.transfer(IERC20(settlementToken),msg.sender,address(this),maxQuote);
        for (uint256 i; i < basket.length; ++i) {
            if (basket[i] != settlementToken) spent += _buy(basket[i],amounts[i],maxQuote-spent,deadline);
            _collateral[basket[i]] += amounts[i];
        }
        _accumulationCash += a; _retirementCash += r;
        _release(msg.sender,shares);
        ExactERC20.transfer(IERC20(settlementToken),address(this),msg.sender,maxQuote-spent);
        _assertBacking(); emit DepositedQuote(msg.sender,shares,spent);
    }
    function _takeRedemption(uint256 shares,uint256 deadline) private returns (uint256[] memory amounts,uint256 strategy) {
        if (block.timestamp > deadline || shares == 0 || shares > _outstandingSupply) revert InvalidAmount();
        _beneficiary(msg.sender); _syncRevenue(); _assertBacking();
        amounts = _amounts(shares,Math.Rounding.Floor);
        (uint256 a,uint256 r) = _strategy(shares,Math.Rounding.Floor,0,0);
        strategy = a+r; _accumulationCash -= a; _retirementCash -= r;
        _outstandingSupply -= shares;
        for (uint256 i; i < basket.length; ++i) _collateral[basket[i]] -= amounts[i];
        ExactERC20.transfer(IERC20(token),msg.sender,address(this),shares);
        _returnToInventory(shares);
    }
    function redeemInKind(uint256 shares,uint256[] calldata minima,uint256 minQuote,uint256 deadline) external active nonReentrant {
        if (minima.length != basket.length) revert InvalidAmount();
        (uint256[] memory amounts,uint256 strategy) = _takeRedemption(shares,deadline);
        uint256 quote = strategy; bool paidAsset;
        for (uint256 i; i < basket.length; ++i) {
            if (amounts[i] < minima[i]) revert Slippage();
            if (basket[i] == settlementToken) quote += amounts[i];
            else if (amounts[i] != 0) {
                ExactERC20.transfer(IERC20(basket[i]),address(this),msg.sender,amounts[i]); paidAsset = true;
            }
        }
        if (quote < minQuote || (!paidAsset && quote == 0)) revert Slippage();
        ExactERC20.transfer(IERC20(settlementToken),address(this),msg.sender,quote);
        _finishRedemption(); emit RedeemedInKind(msg.sender,shares,amounts,strategy);
    }
    function redeemQuote(uint256 shares,uint256 minQuote,uint256 deadline) external active nonReentrant returns (uint256 received) {
        if (minQuote == 0) revert InvalidAmount();
        (uint256[] memory amounts,uint256 strategy) = _takeRedemption(shares,deadline);
        received = strategy;
        for (uint256 i; i < basket.length; ++i) {
            if (basket[i] == settlementToken) received += amounts[i];
            else if (amounts[i] != 0) received += _sell(basket[i],amounts[i],deadline);
        }
        if (received < minQuote) revert Slippage();
        ExactERC20.transfer(IERC20(settlementToken),address(this),msg.sender,received);
        _finishRedemption(); emit RedeemedQuote(msg.sender,shares,received);
    }
    function _finishRedemption() private { _assertBacking(); if (_outstandingSupply == 0) emit VaultClosed(); }
    function _buy(address asset,uint256 amount,uint256 cap,uint256 deadline) private returns (uint256 spent) {
        bool v3 = v3Routes[asset].length != 0;
        if (cap == 0 || amount == 0 || (!v3 && routes[asset].length == 0)) revert Slippage();
        uint256 cashBefore = IERC20(settlementToken).balanceOf(address(this));
        uint256 assetBefore = IERC20(asset).balanceOf(address(this));
        IERC20(settlementToken).forceApprove(address(executor),cap);
        spent = v3
            ? IFusionExecutionV2(address(executor)).exactOutputTyped(abi.decode(v3Routes[asset], (IFusionExecutionV2.Route)),settlementToken,asset,amount,cap,address(this),deadline)
            : executor.exactOutput(routes[asset],settlementToken,asset,amount,cap,address(this),deadline);
        IERC20(settlementToken).forceApprove(address(executor),0);
        if (spent == 0 || spent > cap || IERC20(settlementToken).balanceOf(address(this)) < cashBefore-spent
            || IERC20(asset).balanceOf(address(this)) != assetBefore+amount) revert BackingMismatch();
    }
    function _sell(address asset,uint256 amount,uint256 deadline) private returns (uint256 received) {
        uint256 cashBefore = IERC20(settlementToken).balanceOf(address(this));
        uint256 assetBefore = IERC20(asset).balanceOf(address(this));
        IERC20(asset).forceApprove(address(executor),amount);
        if (v3Routes[asset].length != 0) {
            received = IFusionExecutionV2(address(executor)).exactInputReverseV3(
                abi.decode(v3Routes[asset], (IFusionExecutionV2.Route)),asset,settlementToken,amount,0,address(this),deadline);
        } else {
            received = executor.exactInput(_reverse(asset),asset,settlementToken,amount,0,address(this),deadline);
        }
        IERC20(asset).forceApprove(address(executor),0);
        if (IERC20(asset).balanceOf(address(this))+amount != assetBefore
            || IERC20(settlementToken).balanceOf(address(this)) < cashBefore+received) revert BackingMismatch();
    }
    function _reverse(address asset) private view returns (PoolKey[] memory path) {
        uint256 n=routes[asset].length;
        if(n==0) revert InvalidAmount();
        path=new PoolKey[](n);
        for(uint256 i;i<n;++i) path[i]=routes[asset][n-1-i];
    }
    /// Treasury uses a mature independent V3 reference; an absent oracle fails closed.
    function executeAccumulation(uint256 scaleWad) external active nonReentrant returns (uint256 used) {
        if (revenueConfig.accumulation == 0 || scaleWad == 0 || block.timestamp < lastAccumulation+30 minutes) revert InvalidAmount();
        _syncRevenue(); _assertBacking();
        uint256 budget=_accumulationCash;
        if (budget < revenueConfig.minStrategyQuote) revert InvalidAmount();
        for(uint256 i;i<basket.length;++i) {
            address asset=basket[i]; uint256 amount=Math.mulDiv(_collateral[asset],scaleWad,1e18);
            if(amount==0) revert InvalidAmount();
            uint256 cost=amount;
            if(asset!=settlementToken) {
                (uint256 high,uint256 maxIn)=priceGuard.bounds(asset,settlementToken);
                uint256 cap=Math.min(Math.mulDiv(amount,high,1e36),Math.min(maxIn,budget-used));
                cost=_buy(asset,amount,cap,block.timestamp);
            }
            if(cost>budget-used) revert Slippage();
            used+=cost; _collateral[asset]+=amount;
        }
        if(used<revenueConfig.minStrategyQuote) revert InvalidAmount();
        _accumulationCash-=used; lastAccumulation=block.timestamp;
        _assertBacking(); emit Accumulated(used,scaleWad);
    }
    /// Buyback is guarded against reference market price, not against NAV.
    function executeRetirement(uint256 budget) external active nonReentrant returns (uint256 shares) {
        if(revenueConfig.retirement==0 || budget<revenueConfig.minStrategyQuote || block.timestamp<lastRetirement+30 minutes) revert InvalidAmount();
        _syncRevenue(); _assertBacking();
        if(budget>_retirementCash) revert InvalidAmount();
        (uint256 high,uint256 maxIn)=priceGuard.bounds(token,settlementToken);
        if(high==0 || budget>maxIn) revert Slippage();
        uint256 minimum=Math.mulDiv(budget,1e36,high,Math.Rounding.Ceil);
        minimum=Math.mulDiv(minimum,10000-buyFeeBps,10000,Math.Rounding.Ceil);
        if(minimum==0) revert Slippage();
        uint256 cashBefore=IERC20(settlementToken).balanceOf(address(this));
        uint256 shareBefore=IERC20(token).balanceOf(address(this));
        IERC20(settlementToken).forceApprove(address(executor),budget);
        shares=executor.exactInput(routes[token],settlementToken,token,budget,minimum,address(this),block.timestamp);
        IERC20(settlementToken).forceApprove(address(executor),0);
        if(shares<minimum || shares>=_outstandingSupply || IERC20(token).balanceOf(address(this))!=shareBefore+shares
            || IERC20(settlementToken).balanceOf(address(this))<cashBefore-budget) revert BackingMismatch();
        _retirementCash-=budget; _outstandingSupply-=shares;
        _returnToInventory(shares); lastRetirement=block.timestamp;
        _assertBacking(); emit Retired(budget,shares);
    }
    function _returnToInventory(uint256 amount) private {
        uint256 beforeCredit=inventoryCustody.balanceOf(token,address(this));
        IERC20(token).forceApprove(address(inventoryCustody),amount);
        inventoryCustody.deposit(token,amount);
        IERC20(token).forceApprove(address(inventoryCustody),0);
        if(inventoryCustody.balanceOf(token,address(this))!=beforeCredit+amount) revert BackingMismatch();
    }
    function _release(address beneficiary,uint256 amount) private {
        inventoryCustody.withdraw(token,amount,beneficiary);
        _outstandingSupply+=amount;
    }
    function _assertBacking() private view {
        if(IERC20(token).totalSupply()!=maxSupply
            || inventoryCustody.balanceOf(token,address(this))<maxSupply-_outstandingSupply) revert BackingMismatch();
        for(uint256 i;i<basket.length;++i)
            if(IERC20(basket[i]).balanceOf(address(this))<_collateral[basket[i]]) revert BackingMismatch();
        if(IERC20(settlementToken).balanceOf(address(this))<_collateral[settlementToken]+_creatorCredit+_accumulationCash+_retirementCash)
            revert BackingMismatch();
    }
}
