// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";

/// @notice ABI-compatible subset of Bankr's verified Base launch suite.
/// @dev Struct field order and types are copied from the exact-match Sourcify source
/// for factory 0x8cdE4Edb9A51909eef93F102f5Ce1b950769792E and ledger
/// 0x7C836e937831Cd5931A1ACbB9117dF9714D7d1F7, contract source commit
/// 5bffed4ea0936473fb09c6fd027312762f5bf692 (Bankr Launch SDK 1.0.0).
/// Only the pragma, namespacing, and interface subset differ. See PROVENANCE.md.
library BankrTypes {
    struct FeeSchedule {
        uint24 startPips;
        uint24 steadyPips;
        uint32 decaySecs;
    }

    struct LaunchEconomics {
        FeeSchedule buy;
        FeeSchedule sell;
        uint16 referrerBps;
        uint16 holdersBps;
        uint16 autoLpBps;
        uint16 buybackBps;
        uint16 vestToHoldersBps;
        uint64 vestToHoldersCliff;
        uint64 vestToHoldersDuration;
    }

    struct FeeRecipient {
        address recipient;
        uint16 shareBps;
    }

    struct VestingAllocation {
        address recipient;
        uint256 amount;
        uint64 cliff;
        uint64 duration;
        bool push;
    }

    struct LaunchAuthorization {
        bytes32 nonce;
        uint256 deadline;
        bytes signature;
    }

    struct PriceAttestation {
        uint256 priceUsdE18;
        uint64 observedAt;
        uint64 expiresAt;
        bytes signature;
    }

    struct LaunchExtension {
        uint8 id;
        bytes params;
        address payee;
        address ext;
        bytes32 codehash;
        uint24 maxBuyPips;
        uint24 maxSellPips;
        bool quoteOnly;
        uint32 sunsetSecs;
        uint24 quoteGas;
        uint24 afterGas;
    }

    struct LaunchParams {
        string name;
        string symbol;
        string metadataUri;
        address metadataAdmin;
        bytes32 salt;
        address quote;
        uint256 totalSupply;
        int24 expectedStartTick;
        uint256 deadline;
        uint256 curveId;
        LaunchEconomics econ;
        FeeRecipient[] feeRecipients;
        bool allowOpenCodeFeeRecipients;
        address vestingRecipient;
        uint16 vestBps;
        bool allowCodeVestingRecipient;
        VestingAllocation[] extraAllocations;
        address[] capExclusions;
        uint256 devBuyAmountIn;
        uint256 devBuyMinOut;
        uint64 launchpadId;
        uint16 maxOperatorShareBps;
        bytes32 operatorPayeesHash;
        LaunchAuthorization authorization;
        PriceAttestation priceAttestation;
        LaunchExtension extension;
        uint64 startTime;
        bytes options;
    }

    struct LaunchResult {
        address token;
        bytes32 poolId;
        address distributor;
        address vestingEscrow;
        uint256 devBuyOut;
    }

    struct LaunchOptions {
        uint32 set;
        uint16 capBps;
        uint32 capSecs;
        uint32 vestCliffSecs;
        uint32 vestSecs;
        uint128 compoundFloor;
        uint128 compoundCap;
        uint32 compoundInterval;
        uint16 compoundShareBps;
        uint16 compoundDeviationTicks;
        uint16 bandHalfWidth;
        uint16 bandGrid;
        uint32 buybackInterval;
        uint32 buybackRetry;
        uint32 rewardStreamSecs;
        uint16 rewardRestartBps;
        uint24 feeCeilingPips;
        bytes32 expectedTermsHash;
        address expectedToken;
    }
}

interface IBankrNativeFactory {
    function launch(BankrTypes.LaunchParams calldata p)
        external payable returns (BankrTypes.LaunchResult memory);
    function computeTokenAddress(address launcher, bytes32 salt, BankrTypes.LaunchParams calldata p)
        external view returns (address);
    function poolOf(address token) external view returns (bytes32 poolId, PoolKey memory key);
    function poolManager() external view returns (address);
    function ledger() external view returns (address);
    function hook() external view returns (address);
    function paused() external view returns (bool);
    function launchGated() external view returns (bool);
}

interface IBankrNativeLedger {
    function setClaimRestricted(bool restricted) external;
    function setClaimOperator(address operator, bool allowed) external;
    function claimRestricted(address account) external view returns (bool);
    function isClaimOperator(address account, address operator) external view returns (bool);
    function settle(bytes32[] calldata bucketIds, address[] calldata accounts) external;
    function withdrawFor(address account, Currency[] calldata currencies) external;
    function claimable(bytes32 bucketId, address beneficiary) external view returns (uint256 fees0, uint256 fees1);
    function balances(address account, Currency currency) external view returns (uint256);
    function ctoEligible(bytes32 bucketId) external view returns (bool);
}

interface IBankrNativeVestingEscrow {
    function release(uint256 amount) external;
}

interface IBankrNativeHolderRewards {
    function excludeSelf() external;
    function rewardExcluded(address account) external view returns (bool);
}
