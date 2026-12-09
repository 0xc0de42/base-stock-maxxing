// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// @dev ABI-compatible types extracted from the verified Base Clanker v5 sources.
/// Source/provenance and hashes: contracts/clanker/PROVENANCE.md.
library ClankerV5Types {
    struct FeeSlotInput { address recipient; address admin; uint16 relativeWeightBps; bool isCreator; }
    struct FeeSlot { address recipient; address admin; uint16 weightBps; bool isCreator; }
    struct TaxConfiguration {
        uint32 buyTaxRate;
        uint32 sellTaxRate;
        uint32 creatorAllocationShare;
        uint32 burnAllocationShare;
        uint32 dividendAllocationShare;
        uint32 integratorAllocationShare;
        uint256 minimumDividendHolding;
    }
    struct TaxFeeBounds { uint32 minimumBuyTaxRate; uint32 maximumBuyTaxRate; uint32 minimumSellTaxRate; uint32 maximumSellTaxRate; }
    struct ProtocolFeeConfiguration { uint32 protocolTaxShare; uint32 minimumProtocolFeeRate; uint32 maximumProtocolFeeRate; address protocolFeeRecipient; }
    struct AntiSnipeConfiguration { uint32 startTotalFeeRate; uint32 windowSeconds; }
    struct TaxPolicy {
        TaxFeeBounds taxFeeBounds;
        ProtocolFeeConfiguration protocolFeeConfiguration;
        AntiSnipeConfiguration antiSnipeConfiguration;
        uint256 minimumDividendHoldingRequirement;
    }
    struct LaunchParams {
        address creator;
        FeeSlotInput[] feeSlots;
        string tokenName;
        string tokenSymbol;
        string tokenContractURI;
        bytes32 creatorSalt;
        address quoteToken;
        uint64 expectedConfigVersion;
        uint64 deadline;
        bool metadataEditable;
        string[] metadataKeys;
        string[] metadataValues;
        TaxConfiguration taxConfiguration;
        address creatorFeeRecipient;
        address integratorFeeRecipient;
        bool antiSnipeEnabled;
    }
    struct LaunchBuyParams { address fundingToken; uint256 amountIn; uint256 minAmountOut; bytes routeData; }
    struct CreatorRights {
        address originalCreator;
        address currentCreator;
        address pendingCreator;
        address creatorFeeRecipient;
        bytes32 poolId;
        bool metadataEditable;
    }
    struct PoolConfig {
        bool initialized;
        bool tokenIsCurrency0;
        address token;
        address quoteToken;
        address currentCreator;
        address creatorFeeRecipient;
        ProtocolFeeConfiguration protocolFeeConfiguration;
        AntiSnipeConfiguration antiSnipeConfiguration;
        uint48 launchTime;
        bool antiSnipeEnabled;
        address integratorFeeRecipient;
        address dividend;
        TaxConfiguration taxConfiguration;
    }
    /// @dev ISwapX.SwapDesc, verified in the native launch-buy adapter sources.
    struct SwapDesc {
        uint8 swapType;
        address tokenIn;
        address tokenOut;
        address poolAddress;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
        bytes hookData;
    }
}

interface IClankerV5Factory {
    function createLaunchAndBuy(ClankerV5Types.LaunchParams calldata launchParams, ClankerV5Types.LaunchBuyParams calldata launchBuyParams)
        external payable returns (address token, bytes32 poolId, uint256 amountOut);
    function launchTokenInitCodeHash(ClankerV5Types.LaunchParams calldata launchParams) external view returns (bytes32);
    function creatorRights(address token) external view returns (ClankerV5Types.CreatorRights memory);
    function isLaunchToken(address token) external view returns (bool);
    function quoteConfig(address quoteToken) external view returns (bool registered, uint8 quoteDecimals, int24 startTickToken0Frame);
    function quoteRevision(address quoteToken) external view returns (uint64);
    function configVersion() external view returns (uint64);
    function taxPolicy() external view returns (ClankerV5Types.TaxPolicy memory);
    function launchSupply() external view returns (uint256);
    function nativeLaunchFee() external view returns (uint256);
    function tickSpacing() external view returns (int24);
    function launchCreationEnabled() external view returns (bool);
    function tokenDeployer() external view returns (address);
    function launchBuyAdapter() external view returns (address);
    function hook() external view returns (address);
    function poolManager() external view returns (address);
}

interface IClankerV5Hook {
    function factory() external view returns (address);
    function poolManager() external view returns (address);
    function feeEscrow() external view returns (address);
    function launchBuyAdapter() external view returns (address);
    function poolFeeSlots(bytes32 poolId) external view returns (ClankerV5Types.FeeSlot[] memory);
    // The deployed public struct getter returns these thirteen fields, not an invented custom struct ABI.
    function poolConfig(bytes32 poolId) external view returns (
        bool initialized, bool tokenIsCurrency0, address token, address quoteToken,
        address currentCreator, address creatorFeeRecipient,
        ClankerV5Types.ProtocolFeeConfiguration memory protocolFeeConfiguration,
        ClankerV5Types.AntiSnipeConfiguration memory antiSnipeConfiguration,
        uint48 launchTime, bool antiSnipeEnabled, address integratorFeeRecipient, address dividend,
        ClankerV5Types.TaxConfiguration memory taxConfiguration
    );
}

interface IClankerFeeEscrow {
    function hook() external view returns (address);
    function poolManager() external view returns (address);
    function owed(address recipient, address currency) external view returns (uint256);
    function claimFor(address recipient, address currency) external;
    function claimTo(address currency, address destination) external;
}

interface IClankerLaunchBuyAdapter {
    function factory() external view returns (address);
    function launchHook() external view returns (address);
    function poolManager() external view returns (address);
}

interface IClankerLaunchToken {
    function factory() external view returns (address);
    function supplyCap() external view returns (uint256);
    function dividendsEnabled() external view returns (bool);
    function dividend() external view returns (address);
}

interface IClankerDividend {
    function owner() external view returns (address);
    function taxToken() external view returns (address);
    function quoteToken() external view returns (address);
    function hook() external view returns (address);
    function feeEscrow() external view returns (address);
    function poolManager() external view returns (address);
    function minimumDividendHolding() external view returns (uint256);
    function excludedFromDividends(address holder) external view returns (bool);
    function mandatoryExclusion(address holder) external view returns (bool);
}

interface IClankerFusionVault {
    function factory() external view returns (address);
    function launchAdapter() external view returns (address);
    function funded() external view returns (bool);
}
