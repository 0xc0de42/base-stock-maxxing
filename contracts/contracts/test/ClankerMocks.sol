// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ClankerV5Types as V5} from "../clanker/ClankerV5Spec.sol";

/// @dev Local ABI/provenance adversaries. These are not a Uniswap execution simulation.
contract ClankerQuoteMock is ERC20 {
    bool public transferFee;
    constructor() ERC20("Mock quote", "MQUOTE") {}
    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function setTransferFee(bool value) external { transferFee = value; }
    function _update(address from, address to, uint256 amount) internal override {
        if (transferFee && from != address(0) && to != address(0) && amount != 0) {
            super._update(from, address(0), 1);
            amount -= 1;
        }
        super._update(from, to, amount);
    }
}

contract ClankerManagerMock { function marker() external pure returns (bool) { return true; } }

contract ClankerFeeEscrowMock {
    address public hook;
    address public immutable poolManager;
    mapping(address => mapping(address => uint256)) public owed;
    uint256 public claims;
    constructor(address manager) { poolManager = manager; }
    function setHook(address value) external { hook = value; }
    function credit(address recipient, address currency, uint256 amount) external { owed[recipient][currency] += amount; }
    function claimFor(address recipient, address currency) external {
        uint256 amount = owed[recipient][currency];
        require(amount != 0, "NothingToClaim");
        owed[recipient][currency] = 0;
        claims++;
        require(IERC20(currency).transfer(recipient, amount));
    }
}

contract ClankerHookMock {
    address public factory;
    address public immutable poolManager;
    address public immutable feeEscrow;
    address public launchBuyAdapter;
    mapping(bytes32 => V5.PoolConfig) public poolConfig;
    mapping(bytes32 => V5.FeeSlot[]) private slots;
    constructor(address manager, address escrow) { poolManager = manager; feeEscrow = escrow; }
    function wire(address factory_, address adapter_) external { factory = factory_; launchBuyAdapter = adapter_; }
    function register(bytes32 id, V5.PoolConfig calldata pc, V5.FeeSlot[] calldata fs) external {
        require(msg.sender == factory);
        poolConfig[id] = pc;
        for (uint256 i; i < fs.length; i++) slots[id].push(fs[i]);
    }
    function poolFeeSlots(bytes32 id) external view returns (V5.FeeSlot[] memory) { return slots[id]; }
}

contract ClankerBuyAdapterMock {
    address public factory;
    address public immutable poolManager;
    address public immutable launchHook;
    address public lastFundingCaller;
    uint256 public lastSpent;
    constructor(address manager, address hook_) { poolManager = manager; launchHook = hook_; }
    function setFactory(address value) external { factory = value; }
    function pull(address from, address quote, uint256 amount) external {
        require(msg.sender == factory);
        lastFundingCaller = from;
        lastSpent = amount;
        require(IERC20(quote).transferFrom(from, address(this), amount));
    }
}

contract ClankerTokenMock is ERC20 {
    address public immutable factory;
    uint256 public immutable supplyCap;
    bool public immutable dividendsEnabled;
    address public dividend;
    constructor(address f, string memory n, string memory s, uint256 supply, bool divs) ERC20(n, s) {
        factory = f; supplyCap = supply; dividendsEnabled = divs; _mint(f, supply);
    }
    function setDividend(address value) external { require(msg.sender == factory); dividend = value; }
}

contract ClankerTokenDeployerMock {
    address public immutable factory;
    constructor() { factory = msg.sender; }
    function deploy(bytes32 salt, string calldata n, string calldata s, uint256 supply, bool divs)
        external returns (address)
    {
        require(msg.sender == factory);
        return address(new ClankerTokenMock{salt: salt}(factory, n, s, supply, divs));
    }
}

contract ClankerDividendMock {
    address public immutable owner;
    address public immutable taxToken;
    address public immutable quoteToken;
    address public immutable hook;
    address public immutable feeEscrow;
    address public immutable poolManager;
    uint256 public immutable minimumDividendHolding;
    mapping(address => bool) public excludedFromDividends;
    mapping(address => bool) public mandatoryExclusion;
    constructor(address token_, address quote_, address hook_, address escrow_, address manager_,
        uint256 holding_, bool excludeManager)
    {
        owner = msg.sender; taxToken = token_; quoteToken = quote_; hook = hook_; feeEscrow = escrow_;
        poolManager = manager_;
        minimumDividendHolding = holding_;
        excludedFromDividends[manager_] = excludeManager;
        mandatoryExclusion[manager_] = excludeManager;
    }
}

contract ClankerVaultMock {
    address public immutable factory;
    address public immutable launchAdapter;
    bool public funded;
    constructor(address factory_, address adapter_) { factory = factory_; launchAdapter = adapter_; }
    function setFunded(bool value) external { funded = value; }
}

contract ClankerNativeFactoryMock {
    address public immutable hook;
    address public immutable poolManager;
    address public immutable tokenDeployer;
    address public launchBuyAdapter;
    uint256 public launchSupply = 1_000_000 ether;
    uint256 public nativeLaunchFee;
    int24 public tickSpacing = 60;
    uint64 public configVersion = 1;
    bool public launchCreationEnabled = true;
    struct Quote { bool registered; uint8 quoteDecimals; int24 startTickToken0Frame; }
    mapping(address => Quote) public quoteConfig;
    mapping(address => uint64) public quoteRevision;
    mapping(address => V5.CreatorRights) public creatorRights;
    mapping(address => bool) public isLaunchToken;
    mapping(bytes32 => bool) public isLaunchSaltUsed;
    V5.TaxPolicy private policy;
    uint8 public mode;
    uint256 public acquired = 900_000 ether;
    uint16 public spendBps = 10_000;
    uint256 public lastMinAmountOut;
    bytes32 public lastRouteHash;
    address public lastCaller;

    constructor(address manager_, address hook_, address buy_, address quote_) {
        poolManager = manager_; hook = hook_; launchBuyAdapter = buy_;
        tokenDeployer = address(new ClankerTokenDeployerMock());
        quoteConfig[quote_] = Quote(true, 6, -200_000);
        quoteRevision[quote_] = 1;
        policy = V5.TaxPolicy(V5.TaxFeeBounds(1_000_000, 10_000_000, 1_000_000, 10_000_000),
            V5.ProtocolFeeConfiguration(10_000_000, 500_000, 1_000_000, address(0x1234)),
            V5.AntiSnipeConfiguration(99_000_000, 20), 1 ether);
    }
    function taxPolicy() external view returns (V5.TaxPolicy memory) { return policy; }
    function setMode(uint8 value) external { mode = value; }
    function setAcquired(uint256 value) external { acquired = value; }
    function setSpendBps(uint16 value) external { spendBps = value; }
    function setConfigVersion(uint64 value) external { configVersion = value; }
    function setQuoteRevision(address quote, uint64 value) external { quoteRevision[quote] = value; }
    function setQuoteTick(address quote, int24 value) external { quoteConfig[quote].startTickToken0Frame = value; }
    function setBuyAdapter(address value) external { launchBuyAdapter = value; }
    function setNativeLaunchFee(uint256 value) external { nativeLaunchFee = value; }

    function launchTokenInitCodeHash(V5.LaunchParams calldata p) external view returns (bytes32) {
        return keccak256(abi.encodePacked(type(ClankerTokenMock).creationCode,
            abi.encode(address(this), p.tokenName, p.tokenSymbol, _supply(), p.taxConfiguration.dividendAllocationShare != 0)));
    }

    function createLaunchAndBuy(V5.LaunchParams calldata p, V5.LaunchBuyParams calldata buy)
        external payable returns (address token, bytes32 poolId, uint256 amountOut)
    {
        require(p.expectedConfigVersion == configVersion && p.deadline >= block.timestamp, "native config");
        require(quoteConfig[p.quoteToken].registered && buy.fundingToken == p.quoteToken, "native quote");
        require(msg.value == nativeLaunchFee && buy.amountIn > 0 && buy.minAmountOut > 0, "native funding");
        require(p.creator != address(0) && p.creatorFeeRecipient != address(0), "native recipient");
        V5.TaxConfiguration calldata t = p.taxConfiguration;
        require(t.buyTaxRate >= policy.taxFeeBounds.minimumBuyTaxRate && t.buyTaxRate <= policy.taxFeeBounds.maximumBuyTaxRate, "native buy tax");
        require(t.sellTaxRate >= policy.taxFeeBounds.minimumSellTaxRate && t.sellTaxRate <= policy.taxFeeBounds.maximumSellTaxRate, "native sell tax");
        require(uint256(t.creatorAllocationShare) + t.burnAllocationShare + t.dividendAllocationShare + t.integratorAllocationShare == 100_000_000, "native tax shares");
        uint256 weight;
        for (uint256 i; i < p.feeSlots.length; i++) weight += p.feeSlots[i].relativeWeightBps;
        require(weight == 10_000, "native slots");
        bool dividends = t.dividendAllocationShare != 0;
        bytes32 scoped = keccak256(abi.encode(msg.sender, p.creatorSalt));
        require(!isLaunchSaltUsed[scoped], "native salt used");
        isLaunchSaltUsed[scoped] = true;
        token = ClankerTokenDeployerMock(tokenDeployer).deploy(scoped,
            p.tokenName, p.tokenSymbol, _supply(), dividends);
        require(uint16(uint160(token)) == 0xcccc, "native vanity");
        (address a, address b) = token < p.quoteToken ? (token, p.quoteToken) : (p.quoteToken, token);
        poolId = keccak256(abi.encode(a, b, uint24(0), tickSpacing, hook));
        V5.SwapDesc[] memory route = abi.decode(buy.routeData, (V5.SwapDesc[]));
        require(route.length == 1 && route[0].swapType == 2 && route[0].tokenIn == p.quoteToken
            && route[0].tokenOut == token && route[0].poolAddress == address(0) && route[0].fee == 0
            && route[0].tickSpacing == tickSpacing && route[0].hooks == hook && route[0].hookData.length == 0, "native route");
        lastMinAmountOut = buy.minAmountOut; lastRouteHash = keccak256(buy.routeData); lastCaller = msg.sender;
        address dividend;
        if (dividends) {
            dividend = address(new ClankerDividendMock(token, p.quoteToken, hook, ClankerHookMock(hook).feeEscrow(),
                poolManager, t.minimumDividendHolding, mode != 6));
            ClankerTokenMock(token).setDividend(dividend);
        }
        V5.PoolConfig memory pc = V5.PoolConfig(true, token < p.quoteToken, token, p.quoteToken,
            p.creator, mode == 5 ? address(0xbeef) : p.creatorFeeRecipient,
            policy.protocolFeeConfiguration, policy.antiSnipeConfiguration, uint48(block.timestamp), p.antiSnipeEnabled,
            p.integratorFeeRecipient, dividend, t);
        if (mode == 10) pc.taxConfiguration.buyTaxRate += 1;
        V5.FeeSlot[] memory fs = new V5.FeeSlot[](p.feeSlots.length);
        for (uint256 i; i < fs.length; i++) {
            fs[i] = V5.FeeSlot(p.feeSlots[i].recipient, mode == 7 ? address(0xbeef) : p.feeSlots[i].admin,
                p.feeSlots[i].relativeWeightBps, p.feeSlots[i].isCreator);
        }
        ClankerHookMock(hook).register(poolId, pc, fs);
        creatorRights[token] = V5.CreatorRights(p.creator, p.creator, address(0), p.creatorFeeRecipient, poolId, p.metadataEditable);
        isLaunchToken[token] = mode != 8;
        ClankerBuyAdapterMock(launchBuyAdapter).pull(msg.sender, p.quoteToken, buy.amountIn * spendBps / 10_000);
        amountOut = acquired;
        // Mode 9 deliberately violates the real adapter's minimum-output guard.
        require(mode == 9 || amountOut >= buy.minAmountOut, "native min out");
        require(IERC20(token).transfer(msg.sender, amountOut));
        require(IERC20(token).transfer(hook, IERC20(token).balanceOf(address(this))));
        if (mode == 1) token = p.quoteToken;
        if (mode == 2) poolId = bytes32(uint256(poolId) ^ 1);
        if (mode == 3) amountOut += 1;
    }
    function _supply() private view returns (uint256) { return launchSupply + (mode == 4 ? 1 : 0); }
}
