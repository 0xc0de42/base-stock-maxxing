// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IFusionLaunchAdapter} from "../common/IFusionLaunchAdapter.sol";
import {BankrTypes, IBankrNativeFactory, IBankrNativeLedger} from "./IBankrNative.sol";

/// @notice Fixed-supply Fusion inventory and fee routing on Bankr's native launch suite.
/// @dev The caller prepares the vault's restricted ledger policy before launch. The
/// vault then excludes itself from holder rewards and claims its zero-duration
/// allocation in the same outer transaction. The native LP is a one-sided curve;
/// quoteBudget buys from that curve, and all bought shares go to the vault.
contract FusionBankrAdapter is IFusionLaunchAdapter, ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public constant BASE_NATIVE_FACTORY = 0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E;
    address public constant BASE_LEDGER = 0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7;
    address public constant BASE_NATIVE_HOOK = 0xf8Df392d399aF9c1235B02e5df8c56fEdb7978Cc;
    address public constant BASE_POOL_MANAGER = 0x498581fF718922c3f8e6A244956aF099B2652b2b;

    /// @notice ABI-encoded as LaunchConfig.protocolData. No recipient, transfer cap,
    /// metadata administrator, extension, or vesting schedule is caller-selectable.
    /// @dev A launch plan must resolve and pin both native terms and predicted token.
    struct NativeConfig {
        uint256 poolShares;
        int24 expectedStartTick;
        uint256 curveId;
        uint24 buyFeePips;
        uint24 sellFeePips;
        uint16 holdersBps;
        uint16 autoLpBps;
        uint256 devBuyMinOut;
        bytes32 expectedTermsHash;
        address expectedToken;
        bytes32 operatorPayeesHash;
        BankrTypes.LaunchAuthorization authorization;
        BankrTypes.PriceAttestation priceAttestation;
    }

    struct Market {
        address vault;
        address quote;
        bytes32 poolId;
    }

    address public immutable fusionFactory;
    IBankrNativeFactory public immutable nativeFactory;
    IBankrNativeLedger public immutable ledger;
    address public immutable poolManager;
    address public immutable nativeHook;
    uint64 public immutable launchpadId;
    mapping(address token => Market) public markets;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidNativeResult();
    error ClaimPolicyNotPrepared();
    error CommunityTakeoverEnabled();
    error UnsupportedTransferBehavior();
    error UnknownMarket();
    error Expired();

    event NativeLaunch(address indexed token, address indexed vault, bytes32 indexed poolId,
        uint256 nominalPoolShares, uint256 devBuyOut, uint256 quoteSpent);

    constructor(address fusionFactory_, IBankrNativeFactory nativeFactory_, uint64 launchpadId_) {
        if (fusionFactory_ == address(0) || address(nativeFactory_).code.length == 0) revert InvalidConfiguration();
        address ledger_ = nativeFactory_.ledger();
        address manager_ = nativeFactory_.poolManager();
        address hook_ = nativeFactory_.hook();
        if (ledger_.code.length == 0 || manager_.code.length == 0 || hook_.code.length == 0) revert InvalidConfiguration();
        if (block.chainid != 31337 && (block.chainid != 8453 || address(nativeFactory_) != BASE_NATIVE_FACTORY
            || ledger_ != BASE_LEDGER || manager_ != BASE_POOL_MANAGER || hook_ != BASE_NATIVE_HOOK)) {
            revert InvalidConfiguration();
        }
        fusionFactory = fusionFactory_;
        nativeFactory = nativeFactory_;
        ledger = IBankrNativeLedger(ledger_);
        poolManager = manager_;
        nativeHook = hook_;
        launchpadId = launchpadId_;
    }

    function venue() external pure returns (bytes32) {
        return keccak256("BANKR_NATIVE");
    }

    function feeLedger() external view returns (address) {
        return address(ledger);
    }

    function launch(address vault, address quote, LaunchConfig calldata config)
        external payable nonReentrant returns (LaunchResult memory result)
    {
        if (msg.sender != fusionFactory) revert Unauthorized();
        if (msg.value != 0 || vault.code.length == 0 || quote.code.length == 0) revert InvalidConfiguration();
        if (block.timestamp > config.deadline) revert Expired();
        NativeConfig memory n = abi.decode(config.protocolData, (NativeConfig));
        _validate(config, n, true);
        if (!ledger.claimRestricted(vault) || !ledger.isClaimOperator(vault, address(this))) {
            revert ClaimPolicyNotPrepared();
        }

        BankrTypes.LaunchParams memory p = _params(vault, quote, config, n);
        IERC20 quoteToken = IERC20(quote);
        uint256 quoteBefore = quoteToken.balanceOf(address(this));
        if (config.quoteBudget != 0) {
            quoteToken.safeTransferFrom(msg.sender, address(this), config.quoteBudget);
            if (quoteToken.balanceOf(address(this)) - quoteBefore != config.quoteBudget) {
                revert UnsupportedTransferBehavior();
            }
            quoteToken.forceApprove(address(nativeFactory), config.quoteBudget);
        }
        BankrTypes.LaunchResult memory launched = nativeFactory.launch(p);
        if (config.quoteBudget != 0) quoteToken.forceApprove(address(nativeFactory), 0);
        result = _verifyAndRecord(vault, quote, config, n, launched);

        // Bankr's launcher receives the optional dev buy. Fusion never leaves it
        // on the adapter, where it would be outside reserve/creator accounting.
        uint256 shares = IERC20(result.token).balanceOf(address(this));
        if (shares != launched.devBuyOut) revert InvalidNativeResult();
        if (shares != 0) IERC20(result.token).safeTransfer(vault, shares);

        uint256 quoteAfter = quoteToken.balanceOf(address(this));
        if (quoteAfter < quoteBefore || quoteAfter - quoteBefore > config.quoteBudget) revert InvalidNativeResult();
        uint256 refund = quoteAfter - quoteBefore;
        if (refund != 0) quoteToken.safeTransfer(msg.sender, refund);
        emit NativeLaunch(result.token, vault, launched.poolId, n.poolShares,
            launched.devBuyOut, config.quoteBudget - refund);
    }

    /// @notice Settles into the vault's ledger balance, then withdraws to that same
    /// vault. Bankr collectFeesFor is reserved for protocol sinks and is NOT used.
    function claimRevenue(address token, address quote, address vault) external nonReentrant {
        Market memory m = _market(token, quote, vault);
        if (msg.sender != vault && msg.sender != fusionFactory) revert Unauthorized();
        address[] memory accounts = new address[](1);
        accounts[0] = vault;
        ledger.settle(_buckets(m.poolId), accounts);
        Currency[] memory currencies = new Currency[](1);
        currencies[0] = Currency.wrap(quote);
        ledger.withdrawFor(vault, currencies);
    }

    /// @notice Includes settled pull balances as well as both possible pool buckets.
    /// A third-party settlement cannot make unclaimed quote invisible to Fusion.
    function pendingRevenue(address token, address quote, address vault) external view returns (uint256 pending) {
        Market memory m = _market(token, quote, vault);
        pending = ledger.balances(vault, Currency.wrap(quote));
        bytes32[] memory buckets = _buckets(m.poolId);
        for (uint256 i; i < buckets.length; ++i) {
            (uint256 a, uint256 b) = ledger.claimable(buckets[i], vault);
            pending += quote < token ? a : b;
        }
    }

    /// @notice The exact native call plan, useful for offchain term resolution and
    /// signed-launch authorization. This never executes arbitrary caller calldata.
    function buildParams(address vault, address quote, LaunchConfig calldata config)
        external view returns (BankrTypes.LaunchParams memory)
    {
        NativeConfig memory n = abi.decode(config.protocolData, (NativeConfig));
        _validate(config, n, false);
        return _params(vault, quote, config, n);
    }

    function _validate(LaunchConfig calldata c, NativeConfig memory n, bool requirePins) private pure {
        if (c.maxSupply == 0 || c.maxSupply > type(uint128).max || c.seedShares > c.maxSupply
            || n.poolShares == 0 || n.poolShares > c.seedShares || n.poolShares >= c.maxSupply
            || n.buyFeePips == 0 || n.sellFeePips == 0 || n.buyFeePips > 100_000 || n.sellFeePips > 100_000
            || uint256(n.holdersBps) + n.autoLpBps >= 10_000
            || (c.quoteBudget == 0 && n.devBuyMinOut != 0)) revert InvalidConfiguration();
        if (requirePins && (n.expectedTermsHash == bytes32(0) || n.expectedToken == address(0)
            || n.operatorPayeesHash == bytes32(0))) revert InvalidConfiguration();
        // Bankr's absolute allocation ceiling is 99.99%; a pad can be stricter.
        if ((c.maxSupply - n.poolShares) * 10_000 > c.maxSupply * 9_999) revert InvalidConfiguration();
    }

    function _params(address vault, address quote, LaunchConfig calldata c, NativeConfig memory n)
        private view returns (BankrTypes.LaunchParams memory p)
    {
        p.name = c.name;
        p.symbol = c.symbol;
        p.metadataUri = c.metadataURI;
        // metadataAdmin stays zero: the launch metadata is immutable.
        // Native escrow CREATE2 keys only (launcher, salt), so two creators must
        // not collide merely because they chose the same public config salt.
        p.salt = keccak256(abi.encode(vault, c.salt));
        p.quote = quote;
        p.totalSupply = c.maxSupply;
        p.expectedStartTick = n.expectedStartTick;
        p.deadline = c.deadline;
        p.curveId = n.curveId;
        p.econ.buy = BankrTypes.FeeSchedule(n.buyFeePips, n.buyFeePips, 0);
        p.econ.sell = BankrTypes.FeeSchedule(n.sellFeePips, n.sellFeePips, 0);
        p.econ.holdersBps = n.holdersBps;
        p.econ.autoLpBps = n.autoLpBps;
        p.feeRecipients = new BankrTypes.FeeRecipient[](1);
        p.feeRecipients[0] = BankrTypes.FeeRecipient(vault, 10_000);
        // The native factory checks this contract recipient even at vestBps=0.
        p.vestingRecipient = vault;
        p.allowCodeVestingRecipient = true;
        p.extraAllocations = new BankrTypes.VestingAllocation[](1);
        p.extraAllocations[0] = BankrTypes.VestingAllocation(vault, c.maxSupply - n.poolShares, 0, 0, false);
        p.capExclusions = new address[](0);
        p.devBuyAmountIn = c.quoteBudget;
        p.devBuyMinOut = n.devBuyMinOut;
        p.launchpadId = launchpadId;
        // No optional operator share, creator vest, extension, native buyback,
        // or referral share. The configured holder and LP slices leave a
        // positive native creator residual payable only to the Fusion vault.
        p.operatorPayeesHash = n.operatorPayeesHash;
        p.authorization = n.authorization;
        p.priceAttestation = n.priceAttestation;
        // set bit 0 is the verified OPT_CAP; zero capBps/capSecs disables it.
        BankrTypes.LaunchOptions memory options;
        options.set = 1;
        options.expectedTermsHash = n.expectedTermsHash;
        options.expectedToken = n.expectedToken;
        p.options = abi.encode(options);
    }

    function _verifyAndRecord(address vault, address quote, LaunchConfig calldata c, NativeConfig memory n,
        BankrTypes.LaunchResult memory launched) private returns (LaunchResult memory result)
    {
        if (launched.token != n.expectedToken || launched.token == quote || launched.token.code.length == 0
            || launched.vestingEscrow.code.length == 0 || launched.distributor.code.length == 0
            || markets[launched.token].vault != address(0)
            || IERC20(launched.token).totalSupply() != c.maxSupply
            || IERC20(launched.token).balanceOf(launched.vestingEscrow) != c.maxSupply - n.poolShares) {
            revert InvalidNativeResult();
        }
        (bytes32 id, PoolKey memory key) = nativeFactory.poolOf(launched.token);
        if (id != launched.poolId || id != PoolId.unwrap(PoolIdLibrary.toId(key))
            || Currency.unwrap(key.currency0) != (quote < launched.token ? quote : launched.token)
            || Currency.unwrap(key.currency1) != (quote < launched.token ? launched.token : quote)
            || address(key.hooks) != nativeHook) revert InvalidNativeResult();
        if (ledger.ctoEligible(keccak256(abi.encodePacked(id, "creator")))) revert CommunityTakeoverEnabled();
        if (c.seedShares - n.poolShares + launched.devBuyOut < c.minCreatorShares) revert InvalidNativeResult();
        markets[launched.token] = Market(vault, quote, id);
        result.token = launched.token;
        result.pool = key;
        result.vestingEscrow = launched.vestingEscrow;
        result.distributor = launched.distributor;
        result.buyFeeBps = uint16((n.buyFeePips + 99) / 100);
    }

    function _market(address token, address quote, address vault) private view returns (Market memory m) {
        m = markets[token];
        if (m.vault == address(0) || m.vault != vault || m.quote != quote) revert UnknownMarket();
    }

    function _buckets(bytes32 id) private pure returns (bytes32[] memory buckets) {
        buckets = new bytes32[](2);
        buckets[0] = keccak256(abi.encodePacked(id, "creator"));
        buckets[1] = keccak256(abi.encodePacked(id, "decay"));
    }
}
