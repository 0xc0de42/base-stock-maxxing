// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

/// Market execution for the vault's constituents. Route identities are committed
/// at deployment. The settlement asset and registered child vaults need no route here.
interface IClankerVaultExecution {
    function settlementToken() external view returns (address);
    function isAssetSupported(address asset) external view returns (bool);
    function exactOutput(address asset, uint256 amount, uint256 maxUSDC, address recipient, uint256 deadline)
        external returns (uint256 spent);
    function sell(address asset, uint256 amount, uint256 minUSDC, address recipient, uint256 deadline)
        external returns (uint256 received);
}
