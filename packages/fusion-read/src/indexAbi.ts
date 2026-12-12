export const ROUTE_TUPLE = "(uint8 protocol,(address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)[] v4,address[] tokens,uint24[] fees)";
export const INDEX_FACTORY_ABI = [
  "function issuanceModel() view returns(string)", "function executionVersion() view returns(uint256)",
  "function implementation() view returns(address)", "function settlementToken() view returns(address)", "function executor() view returns(address)",
  "function isVault(address) view returns(bool)", "function vaultOf(address) view returns(address)",
  "function predictVault(address,bytes32) view returns(address)",
  `function createPortfolio((string name,string symbol,string metadataURI,bytes32 salt,address[] assets,uint256[] amounts,${ROUTE_TUPLE}[] routes,uint256 maxQuote,uint256 deadline)) returns(address vault)`,
  "event PortfolioCreated(address indexed creator,address indexed vault,address indexed token,uint256 shares,uint256 spent)",
];
export const INDEX_VAULT_ABI = [
  "event Deposited(address indexed holder,uint256 shares,uint256 spentQuote,uint256[] amounts)",
  "event Redeemed(address indexed holder,uint256 shares,uint256 receivedQuote,uint256[] amounts)",
  "function name() view returns(string)", "function symbol() view returns(string)", "function metadataURI() view returns(string)",
  "function creator() view returns(address)", "function factory() view returns(address)", "function settlementToken() view returns(address)",
  "function executor() view returns(address)", "function funded() view returns(bool)", "function closed() view returns(bool)",
  "function constituents() view returns(address[])", "function collateralBalance(address) view returns(uint256)",
  `function executionRoute(address) view returns(${ROUTE_TUPLE})`,
  "function totalSupply() view returns(uint256)", "function balanceOf(address) view returns(uint256)",
  "function previewDeposit(uint256) view returns(uint256[])", "function previewRedeem(uint256) view returns(uint256[])",
  "function depositQuote(uint256 shares,uint256 maxQuote,uint256 deadline) returns(uint256 spent)",
  "function redeemQuote(uint256 shares,uint256 minQuote,uint256 deadline) returns(uint256 received)",
  "function redeemInKind(uint256 shares,uint256 deadline)",
];
export const INDEX_ERC20_ABI = ["function name() view returns(string)", "function symbol() view returns(string)",
  "function decimals() view returns(uint8)", "function balanceOf(address) view returns(uint256)",
  "function allowance(address,address) view returns(uint256)", "function approve(address,uint256) returns(bool)"];

export const VAULT_FEE_CONFIG = "(uint32 depositRate,uint32 withdrawalRate,uint16 accumulationBps)";
const VAULT_CREATION = `(string name,string symbol,string metadataURI,bytes32 salt,address[] assets,uint256[] amounts,uint256 maxQuote,uint256 deadline,${VAULT_FEE_CONFIG} fees)`;
const FEE_BREAKDOWN = "(uint256 totalFee,uint256 protocolFee,uint256 creatorFee,uint256 accumulationFee)";
const factoryReads = INDEX_FACTORY_ABI.filter(entry => !entry.includes("function createPortfolio("));
export const FEE_VAULT_FACTORY_ABI = [
  ...factoryReads,
  `function createPortfolio(${VAULT_CREATION}) returns(address vault)`,
];
export const FEE_VAULT_ABI = [
  ...INDEX_VAULT_ABI.filter(entry => !entry.includes("function redeemInKind(") && !entry.includes("function executionRoute(")),
  "function fees() view returns(uint32 depositRate,uint32 withdrawalRate,uint16 accumulationBps)",
  "function previewCash(uint256 shares,bool isDeposit) view returns(uint256)",
  "function cashBalance() view returns(uint256)",
  "function feeEscrow() view returns(address)",
  `function previewFee(uint256 gross,bool isDeposit) view returns(${FEE_BREAKDOWN})`,
  `function previewExitFee(uint256 gross,uint256 shares) view returns(${FEE_BREAKDOWN})`,
  "function nestingDepth() view returns(uint256)",
  "event FeeCharged(address indexed holder,bool indexed isDeposit,uint256 gross,uint256 totalFee,uint256 protocolFee,uint256 creatorFee,uint256 accumulationFee)",
];

export const STRATEGY_ROUTES = "(address operator,address guardian,address avUSDC,address messenger,address llpReceiver,address hlpReceiver,uint256[3] thresholds,uint256[3] maxAmounts,uint256[2] maxBridgeFees)";
export const STRATEGY_FACTORY_ABI = [
  ...factoryReads,
  "function MAX_LAUNCH_USDC() view returns(uint256)",
  "function protocolRecipient() view returns(address)",
  `function routeConfig() view returns(${STRATEGY_ROUTES})`,
  `function createPortfolio(${VAULT_CREATION} c,uint16[5] weights) returns(address vault)`,
];
export const STRATEGY_VAULT_ABI = [
  ...FEE_VAULT_ABI,
  "function allocator() view returns(address)",
  "function protocolRecipient() view returns(address)",
  `function previewAllocation(uint256 gross,bool isDeposit,uint256 shares) view returns(${FEE_BREAKDOWN} fee,uint256[3] strategies)`,
  "event FeeAllocated(address indexed holder,bool indexed isDeposit,uint256 gross,uint256 totalFee,uint256 protocol,uint256 basket,uint256 creatorFee,uint256 avantis,uint256 llp,uint256 hlp)",
];
export const ALLOCATOR_ABI = [
  "function vault() view returns(address)",
  "function settlement() view returns(address)",
  "function routeConfigHash() view returns(bytes32)",
  "function weights(uint256) view returns(uint16)",
  "function operator() view returns(address)",
  "function guardian() view returns(address)",
  "function avantis() view returns(address)",
  "function dispatcher() view returns(address)",
  "function idle(uint256) view returns(uint256)",
  "function dispatched(uint256) view returns(uint256)",
  "function paused(uint256) view returns(bool)",
  "function threshold(uint256) view returns(uint256)",
  "function maxAmount(uint256) view returns(uint256)",
  "function maxBridgeFee(uint256) view returns(uint256)",
  "function partition(uint256 pool) view returns(uint256 creator,uint256[3] strategies)",
  "event Configured(address indexed vault,bytes32 indexed routeConfigHash,address settlement,uint16[5] weights,address avantis,address dispatcher)",
  "event RoutePaused(uint8 indexed route,bool paused)",
];
