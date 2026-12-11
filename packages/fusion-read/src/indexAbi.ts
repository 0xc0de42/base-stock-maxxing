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
