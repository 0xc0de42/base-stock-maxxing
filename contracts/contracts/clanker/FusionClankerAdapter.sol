// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IFusionLaunchAdapter} from "../common/IFusionLaunchAdapter.sol";
import {ClankerV5Types as V5, IClankerV5Factory, IClankerV5Hook, IClankerFeeEscrow,
    IClankerLaunchBuyAdapter, IClankerLaunchToken, IClankerDividend, IClankerFusionVault} from "./ClankerV5Spec.sol";

/// @notice A native Clanker v5 launch and inventory purchase for an independently backed Fusion vault.
/// @dev All native supply starts in Clanker's pool. Acquired tokens are inventory/creator allocation;
///      the common vault backs every token outside its own inventory, including pool-held tokens.
contract FusionClankerAdapter is IFusionLaunchAdapter, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;

    uint32 public constant TAX_SCALE = 100_000_000;
    address public constant BASE_FACTORY = 0x572e88D3cD7f23E4241EB6ceDD96667271bF09A0;
    address public constant BASE_HOOK = 0x5E320eA6278107968C119942E57d876c5F922AcC;
    address public constant BASE_ESCROW = 0x5dd237d1f716C65426CCd2FAe82B95109825FA61;
    address public constant BASE_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address public constant BASE_BUY_ADAPTER = 0xb1C24BF5dD08f8EEB948f6911ab253B482Ede544;

    IClankerV5Factory public immutable nativeFactory;
    IClankerV5Hook public immutable nativeHook;
    IClankerFeeEscrow public immutable nativeFeeEscrow;
    address public immutable nativeBuyAdapter;
    address public immutable poolManager;

    /// @dev ABI encoding is exactly ten words; version 1 supports permanent buy/sell taxes only.
    /// Rates and dividend allocation use 1e8 = 100%; minimum holding uses 18-decimal token units.
    struct OptionsV5 {
        uint8 version;
        uint32 buyTaxRate;
        uint32 sellTaxRate;
        uint32 dividendAllocationShare;
        uint256 minimumDividendHolding;
        uint64 expectedConfigVersion;
        uint64 expectedQuoteRevision;
        int24 expectedStartTick;
        bool antiSnipeEnabled;
        bool metadataEditable;
    }
    struct Binding { address vault; address quote; bytes32 poolId; }
    mapping(address token => Binding) public bindings;
    mapping(address vault => address token) public tokenOfVault;

    error InvalidConfiguration();
    error UnsupportedOptions();
    error UnauthorizedVault();
    error StaleNativeConfiguration();
    error InvalidNativeResult();
    error BalanceMismatch();
    error InsufficientInventory(uint256 required, uint256 acquired);
    error InvalidBinding();

    event NativeLaunchBound(address indexed token, address indexed vault, bytes32 indexed poolId, uint256 acquiredShares);

    constructor(address factory_, address buyAdapter_) {
        if (factory_.code.length == 0 || buyAdapter_.code.length == 0) revert InvalidConfiguration();
        IClankerV5Factory f = IClankerV5Factory(factory_);
        address h = f.hook();
        address m = f.poolManager();
        if (h.code.length == 0 || m.code.length == 0) revert InvalidConfiguration();
        address e = IClankerV5Hook(h).feeEscrow();
        if (e.code.length == 0) revert InvalidConfiguration();
        if (block.chainid != 31337) {
            if (block.chainid != 8453 || factory_ != BASE_FACTORY || h != BASE_HOOK || e != BASE_ESCROW
                || m != BASE_MANAGER || buyAdapter_ != BASE_BUY_ADAPTER) revert InvalidConfiguration();
        }
        nativeFactory = f;
        nativeHook = IClankerV5Hook(h);
        nativeFeeEscrow = IClankerFeeEscrow(e);
        nativeBuyAdapter = buyAdapter_;
        poolManager = m;
        _checkWiring();
    }

    function venue() external pure returns (bytes32) { return "CLANKER_V5"; }
    function feeLedger() external pure returns (address) { return address(0); }

    function launch(address vault, address quote, LaunchConfig calldata c)
        external payable nonReentrant returns (LaunchResult memory result)
    {
        if (vault.code.length == 0 || tokenOfVault[vault] != address(0)
            || IClankerFusionVault(vault).factory() != msg.sender
            || IClankerFusionVault(vault).launchAdapter() != address(this)
            || IClankerFusionVault(vault).funded()) revert UnauthorizedVault();
        if (quote.code.length == 0 || c.seedShares == 0 || c.seedShares > c.maxSupply
            || c.minCreatorShares > c.seedShares || c.quoteBudget == 0 || c.quoteBudget > type(uint128).max
            || c.deadline < block.timestamp || c.deadline > type(uint64).max) revert InvalidConfiguration();
        uint256 required = c.maxSupply - c.seedShares + c.minCreatorShares;
        if (required == 0 || required > type(uint128).max) revert InvalidConfiguration();
        _checkWiring();
        OptionsV5 memory options = _options(c.protocolData);
        _checkPolicy(quote, c.maxSupply, options);
        if (msg.value != nativeFactory.nativeLaunchFee()) revert InvalidConfiguration();

        V5.LaunchParams memory params = _params(vault, quote, c, options);
        address predicted = _predict(params);
        if (predicted.code.length != 0 || uint16(uint160(predicted)) != 0xcccc) revert InvalidConfiguration();
        int24 spacing = nativeFactory.tickSpacing();
        if (spacing <= 0) revert InvalidConfiguration();
        result.pool = _pool(predicted, quote, spacing);
        uint256 quoteBefore = IERC20(quote).balanceOf(address(this));
        IERC20(quote).safeTransferFrom(msg.sender, address(this), c.quoteBudget);
        if (IERC20(quote).balanceOf(address(this)) != quoteBefore + c.quoteBudget) revert BalanceMismatch();
        // A quote-token callback must not move the price/config between validation and launch.
        _checkPolicy(quote, c.maxSupply, options);
        IERC20(quote).forceApprove(nativeBuyAdapter, c.quoteBudget);
        V5.SwapDesc[] memory hops = new V5.SwapDesc[](1);
        hops[0] = V5.SwapDesc(2, quote, predicted, address(0), 0, spacing, address(nativeHook), "");
        (address token, bytes32 poolId, uint256 reported) = nativeFactory.createLaunchAndBuy{value: msg.value}(
            params, V5.LaunchBuyParams(quote, c.quoteBudget, required, abi.encode(hops))
        );
        IERC20(quote).forceApprove(nativeBuyAdapter, 0);
        if (IERC20(quote).allowance(address(this), nativeBuyAdapter) != 0) revert BalanceMismatch();
        if (token != predicted || poolId != PoolId.unwrap(result.pool.toId())) revert InvalidNativeResult();
        _validateLaunch(token, vault, quote, poolId, c.maxSupply, params, options);
        uint256 acquired = IERC20(token).balanceOf(address(this));
        if (acquired != reported) revert BalanceMismatch();
        if (acquired < required) revert InsufficientInventory(required, acquired);
        uint256 vaultBefore = IERC20(token).balanceOf(vault);
        IERC20(token).safeTransfer(vault, acquired);
        if (IERC20(token).balanceOf(vault) != vaultBefore + acquired || IERC20(token).balanceOf(address(this)) != 0)
            revert BalanceMismatch();

        uint256 remaining = IERC20(quote).balanceOf(address(this));
        if (remaining < quoteBefore) revert BalanceMismatch();
        if (remaining != quoteBefore) {
            uint256 refund = remaining - quoteBefore;
            uint256 callerBefore = IERC20(quote).balanceOf(msg.sender);
            IERC20(quote).safeTransfer(msg.sender, refund);
            if (IERC20(quote).balanceOf(msg.sender) != callerBefore + refund) revert BalanceMismatch();
        }
        if (IERC20(quote).balanceOf(address(this)) != quoteBefore) revert BalanceMismatch();
        bindings[token] = Binding(vault, quote, poolId);
        tokenOfVault[vault] = token;
        result.token = token;
        // Native v5 buyTaxRate includes the protocol fee; it is not an added charge.
        // With burnAllocationShare=0 all ordinary fees are quote-denominated.
        result.buyFeeBps = uint16((uint256(options.buyTaxRate) + 9_999) / 10_000);
        emit NativeLaunchBound(token, vault, poolId, acquired);
    }

    /// @notice Inputs for local CREATE2 salt mining. Native creatorSalt is keccak256(abi.encode(vault, salt));
    ///         native factory then scopes that value by this adapter's address.
    function tokenAddressInputs(address vault, address quote, LaunchConfig calldata c)
        external view returns (address deployer, bytes32 initCodeHash)
    {
        V5.LaunchParams memory p = _params(vault, quote, c, _options(c.protocolData));
        return (nativeFactory.tokenDeployer(), nativeFactory.launchTokenInitCodeHash(p));
    }

    function predictToken(address vault, address quote, LaunchConfig calldata c) external view returns (address) {
        return _predict(_params(vault, quote, c, _options(c.protocolData)));
    }

    function claimRevenue(address token, address quote, address vault) external nonReentrant {
        _binding(token, quote, vault);
        uint256 amount = nativeFeeEscrow.owed(vault, quote);
        if (amount == 0) return;
        uint256 beforeBalance = IERC20(quote).balanceOf(vault);
        nativeFeeEscrow.claimFor(vault, quote);
        if (IERC20(quote).balanceOf(vault) != beforeBalance + amount) revert BalanceMismatch();
    }

    function pendingRevenue(address token, address quote, address vault) external view returns (uint256) {
        _binding(token, quote, vault);
        return nativeFeeEscrow.owed(vault, quote);
    }

    function _binding(address token, address quote, address vault) private view {
        Binding memory b = bindings[token];
        if (b.vault == address(0) || b.vault != vault || b.quote != quote) revert InvalidBinding();
    }

    function _options(bytes calldata data) private pure returns (OptionsV5 memory o) {
        if (data.length != 320) revert UnsupportedOptions();
        o = abi.decode(data, (OptionsV5));
        if (o.version != 1 || o.dividendAllocationShare >= TAX_SCALE
            || (o.dividendAllocationShare == 0 && o.minimumDividendHolding != 0)) revert UnsupportedOptions();
    }

    function _checkWiring() private view {
        if (nativeFactory.hook() != address(nativeHook) || nativeFactory.poolManager() != poolManager
            || nativeFactory.launchBuyAdapter() != nativeBuyAdapter
            || nativeHook.factory() != address(nativeFactory) || nativeHook.poolManager() != poolManager
            || nativeHook.feeEscrow() != address(nativeFeeEscrow) || nativeHook.launchBuyAdapter() != nativeBuyAdapter
            || nativeFeeEscrow.hook() != address(nativeHook) || nativeFeeEscrow.poolManager() != poolManager
            || IClankerLaunchBuyAdapter(nativeBuyAdapter).factory() != address(nativeFactory)
            || IClankerLaunchBuyAdapter(nativeBuyAdapter).launchHook() != address(nativeHook)
            || IClankerLaunchBuyAdapter(nativeBuyAdapter).poolManager() != poolManager) revert StaleNativeConfiguration();
    }

    function _checkPolicy(address quote, uint256 supply, OptionsV5 memory o) private view {
        (bool registered, uint8 decimals, int24 startTick) = nativeFactory.quoteConfig(quote);
        if (!nativeFactory.launchCreationEnabled() || nativeFactory.launchSupply() != supply
            || nativeFactory.configVersion() != o.expectedConfigVersion || !registered
            || nativeFactory.quoteRevision(quote) != o.expectedQuoteRevision || startTick != o.expectedStartTick
            || IERC20Metadata(quote).decimals() != decimals) revert StaleNativeConfiguration();
        V5.TaxPolicy memory policy = nativeFactory.taxPolicy();
        V5.TaxFeeBounds memory bounds = policy.taxFeeBounds;
        if (o.buyTaxRate < bounds.minimumBuyTaxRate || o.buyTaxRate > bounds.maximumBuyTaxRate
            || o.sellTaxRate < bounds.minimumSellTaxRate || o.sellTaxRate > bounds.maximumSellTaxRate
            || (o.antiSnipeEnabled && policy.antiSnipeConfiguration.windowSeconds == 0)
            || (o.dividendAllocationShare != 0 && (o.minimumDividendHolding < policy.minimumDividendHoldingRequirement
                || o.minimumDividendHolding > supply))) revert UnsupportedOptions();
    }

    function _params(address vault, address quote, LaunchConfig calldata c, OptionsV5 memory o)
        private pure returns (V5.LaunchParams memory p)
    {
        p.creator = vault;
        p.feeSlots = new V5.FeeSlotInput[](1);
        // A native token creator never receives authority over this vault's revenue slot.
        p.feeSlots[0] = V5.FeeSlotInput(vault, vault, 10_000, false);
        p.tokenName = c.name;
        p.tokenSymbol = c.symbol;
        p.tokenContractURI = c.metadataURI;
        // Separate creators/vaults cannot consume each other's salt through the shared adapter.
        p.creatorSalt = keccak256(abi.encode(vault, c.salt));
        p.quoteToken = quote;
        p.expectedConfigVersion = o.expectedConfigVersion;
        p.deadline = uint64(c.deadline);
        p.metadataEditable = o.metadataEditable;
        p.metadataKeys = new string[](0);
        p.metadataValues = new string[](0);
        p.taxConfiguration = V5.TaxConfiguration(o.buyTaxRate, o.sellTaxRate,
            TAX_SCALE - o.dividendAllocationShare, 0, o.dividendAllocationShare, 0, o.minimumDividendHolding);
        p.creatorFeeRecipient = vault;
        p.antiSnipeEnabled = o.antiSnipeEnabled;
    }

    function _predict(V5.LaunchParams memory p) private view returns (address) {
        bytes32 scopedSalt = keccak256(abi.encode(address(this), p.creatorSalt));
        return Create2.computeAddress(scopedSalt, nativeFactory.launchTokenInitCodeHash(p), nativeFactory.tokenDeployer());
    }

    function _pool(address token, address quote, int24 spacing) private view returns (PoolKey memory) {
        (address a, address b) = token < quote ? (token, quote) : (quote, token);
        return PoolKey(Currency.wrap(a), Currency.wrap(b), 0, spacing, IHooks(address(nativeHook)));
    }

    function _validateLaunch(address token, address vault, address quote, bytes32 poolId, uint256 supply,
        V5.LaunchParams memory p, OptionsV5 memory o) private view
    {
        if (!nativeFactory.isLaunchToken(token) || token.code.length == 0 || token == quote
            || IClankerLaunchToken(token).factory() != address(nativeFactory)
            || IClankerLaunchToken(token).supplyCap() != supply || IERC20(token).totalSupply() != supply
            || IERC20Metadata(token).decimals() != 18) revert InvalidNativeResult();
        V5.CreatorRights memory rights = nativeFactory.creatorRights(token);
        if (rights.originalCreator != vault || rights.currentCreator != vault || rights.pendingCreator != address(0)
            || rights.creatorFeeRecipient != vault || rights.poolId != poolId || rights.metadataEditable != o.metadataEditable)
            revert InvalidNativeResult();
        (bool ok, bytes memory raw) = address(nativeHook).staticcall(abi.encodeCall(IClankerV5Hook.poolConfig, (poolId)));
        if (!ok) revert InvalidNativeResult();
        // All thirteen outputs are static ABI values; their encoding is identical to this exact source struct.
        V5.PoolConfig memory pc = abi.decode(raw, (V5.PoolConfig));
        if (!pc.initialized || pc.token != token || pc.quoteToken != quote || pc.tokenIsCurrency0 != (token < quote)
            || pc.currentCreator != vault || pc.creatorFeeRecipient != vault || pc.integratorFeeRecipient != address(0)
            || pc.antiSnipeEnabled != o.antiSnipeEnabled || pc.launchTime != block.timestamp
            || keccak256(abi.encode(pc.taxConfiguration)) != keccak256(abi.encode(p.taxConfiguration)))
            revert InvalidNativeResult();
        V5.FeeSlot[] memory slots = nativeHook.poolFeeSlots(poolId);
        if (slots.length != 1 || slots[0].recipient != vault || slots[0].admin != vault
            || slots[0].weightBps != 10_000 || slots[0].isCreator) revert InvalidNativeResult();
        bool enabled = o.dividendAllocationShare != 0;
        if (IClankerLaunchToken(token).dividendsEnabled() != enabled || IClankerLaunchToken(token).dividend() != pc.dividend)
            revert InvalidNativeResult();
        if (!enabled) {
            if (pc.dividend != address(0)) revert InvalidNativeResult();
        } else {
            if (pc.dividend.code.length == 0) revert InvalidNativeResult();
            IClankerDividend d = IClankerDividend(pc.dividend);
            if (d.owner() != address(nativeFactory) || d.taxToken() != token || d.quoteToken() != quote
                || d.hook() != address(nativeHook) || d.feeEscrow() != address(nativeFeeEscrow)
                || d.poolManager() != poolManager
                || d.minimumDividendHolding() != o.minimumDividendHolding
                || !d.excludedFromDividends(poolManager) || !d.mandatoryExclusion(poolManager)) revert InvalidNativeResult();
        }
    }
}
