// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

import {IERC20, SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ClankerVault} from "./ClankerVault.sol";
import {FusionFeeAllocator} from "./FusionFeeAllocator.sol";
import {IClankerVaultExecution} from "./IClankerVaultExecution.sol";
import {VaultFeePolicy} from "./VaultFeePolicy.sol";

/// @notice A v6 share token. Only the basket leg contributes to backing.
contract FusionStrategyVault is ClankerVault {
    using SafeERC20 for IERC20;

    FusionFeeAllocator public allocator;

    /// @dev `reserved1` and `reserved2` are always zero. They keep the legacy V6 event signature.
    event FeeAllocated(address indexed holder, bool indexed isDeposit, uint256 gross, uint256 totalFee,
        uint256 protocol, uint256 basket, uint256 creatorFee, uint256 avantis, uint256 reserved1, uint256 reserved2);

    constructor(address factory_, address quote, IClankerVaultExecution execution, address protocolRecipient_)
        ClankerVault(factory_, quote, execution, protocolRecipient_) {}

    /// @dev Called by the factory in the same transaction as initialize, before any funds move.
    function bind(FusionFeeAllocator allocator_) external {
        if (msg.sender != factory || funded || address(allocator) != address(0)) revert Unauthorized();
        if (allocator_.vault() != address(this) || address(allocator_.settlement()) != settlementToken)
            revert InvalidConfiguration();
        allocator = allocator_;
    }

    function previewFee(uint256 gross, bool isDeposit)
        external view override active returns (VaultFeePolicy.Breakdown memory fee)
    {
        (fee,) = _preview(gross, isDeposit, false);
    }

    function previewExitFee(uint256 gross, uint256 shares)
        external view override returns (VaultFeePolicy.Breakdown memory fee)
    {
        (fee,) = previewAllocation(gross, false, shares);
    }

    function previewAllocation(uint256 gross, bool isDeposit, uint256 shares)
        public view active returns (VaultFeePolicy.Breakdown memory fee, uint256[3] memory strategies)
    {
        if (!isDeposit && (shares == 0 || shares > totalSupply())) revert InvalidAmount();
        return _preview(gross, isDeposit, !isDeposit && shares == totalSupply());
    }

    function _preview(uint256 gross, bool isDeposit, bool finalExit)
        private view returns (VaultFeePolicy.Breakdown memory fee, uint256[3] memory strategies)
    {
        fee = VaultFeePolicy.split(gross, isDeposit ? fees.depositRate : fees.withdrawalRate, fees.accumulationBps);
        return _partition(fee, finalExit);
    }

    function _partition(VaultFeePolicy.Breakdown memory fee, bool finalExit)
        private view returns (VaultFeePolicy.Breakdown memory, uint256[3] memory strategies)
    {
        (fee.creatorFee, strategies) = allocator.partition(fee.creatorFee);
        if (finalExit) {
            fee.creatorFee += fee.accumulationFee;
            fee.accumulationFee = 0;
        }
        return (fee, strategies);
    }

    function _creditFee(address holder, bool isDeposit, uint256 gross, VaultFeePolicy.Breakdown memory fee)
        internal override
    {
        uint256[3] memory strategies;
        // V5 rolls all accumulation into the creator claim before calling this hook.
        // On close, restore the ordinary split so only the basket leg changes hands.
        if (!isDeposit && totalSupply() == 0) (fee, strategies) = _preview(gross, false, true);
        else (fee, strategies) = _partition(fee, false);

        uint256 amount = strategies[0] + strategies[1] + strategies[2];
        assert(fee.totalFee == fee.protocolFee + fee.accumulationFee + fee.creatorFee + amount);
        if (amount != 0) {
            IERC20 quote = IERC20(settlementToken);
            quote.forceApprove(address(allocator), amount);
            allocator.credit(strategies);
            quote.forceApprove(address(allocator), 0);
        }
        super._creditFee(holder, isDeposit, gross, fee);
        emit FeeAllocated(holder, isDeposit, gross, fee.totalFee, fee.protocolFee, fee.accumulationFee,
            fee.creatorFee, strategies[0], strategies[1], strategies[2]);
    }
}
