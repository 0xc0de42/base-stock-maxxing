// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";

/// @notice The same basket accounting uses different immutable native launch integrations.
interface IFusionLaunchAdapter {
    struct LaunchConfig {
        string name;
        string symbol;
        string metadataURI;
        bytes32 salt;
        uint256 maxSupply;
        uint256 seedShares;
        uint256 minCreatorShares;
        uint256 quoteBudget;
        uint256 deadline;
        bytes protocolData;
    }
    struct LaunchResult {
        address token;
        PoolKey pool;
        // Bankr's immediately vested inventory is claimed by the vault itself.
        // Clanker returns zero: its launch buy delivers inventory to the vault.
        address vestingEscrow;
        address distributor;
        uint16 buyFeeBps;
    }

    /// Pull at most quoteBudget from msg.sender. Refund unused quote/native value
    /// to msg.sender. Deliver ALL acquired non-pool shares to vault. Set the native
    /// creator fee recipient to vault. Native options must be validated, not blindly forwarded.
    function launch(address vault, address quote, LaunchConfig calldata config)
        external payable returns (LaunchResult memory result);

    /// Must only deliver to the specified vault, never to the transaction caller.
    function claimRevenue(address token, address quote, address vault) external;
    /// Unclaimed quote attributable to this vault, used to prevent dilutive issuance.
    function pendingRevenue(address token, address quote, address vault) external view returns (uint256);
    function feeLedger() external view returns (address);
    function poolManager() external view returns (address);
    function venue() external pure returns (bytes32);
}
