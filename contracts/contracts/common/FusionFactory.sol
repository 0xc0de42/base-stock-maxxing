// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {IERC20,SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId,PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {IFusionLaunchAdapter} from "./IFusionLaunchAdapter.sol";
import {IFusionExecution} from "./IFusionExecution.sol";
import {IFusionExecutionV2} from "./IFusionExecutionV2.sol";
import {FusionVault} from "./FusionVault.sol";
import {ExactERC20} from "./ExactERC20.sol";

/// @notice Each independent system deploys its own factory, adapter, inventory,
/// executor and immutable vault implementation. No dependency on the other system.
contract FusionFactory is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using PoolIdLibrary for PoolKey;
    error InvalidCreation();
    error Slippage();
    address public immutable implementation;
    address public immutable settlementToken;
    uint256 public immutable maxSupply;
    IFusionLaunchAdapter public immutable launchAdapter;
    IFusionExecution public immutable executor;
    mapping(address=>address) public vaultOf;
    mapping(address=>bool) public isVault;
    struct Basket { address[] assets; uint256[] amounts; PoolKey[][] routes; }
    struct BasketV2 { address[] assets; uint256[] amounts; IFusionExecutionV2.Route[] routes; }
    function executionVersion() external pure returns (uint256) { return 2; }
    event PortfolioLaunched(address indexed creator,address indexed vault,address indexed token,
        bytes32 poolId,uint256 outstandingSupply,uint256 creatorShares,bytes32 venue);
    constructor(FusionVault implementation_) {
        if(address(implementation_).code.length==0) revert InvalidCreation();
        implementation=address(implementation_);
        settlementToken=implementation_.settlementToken();
        maxSupply=implementation_.maxSupply();
        launchAdapter=implementation_.launchAdapter();
        executor=implementation_.executor();
        if(block.chainid!=31337 && block.chainid!=8453) revert InvalidCreation();
    }
    receive() external payable {}
    function _prepare(Basket calldata b,IFusionLaunchAdapter.LaunchConfig calldata c,
        FusionVault.RevenueConfig calldata r) private returns(FusionVault v) {
        if(block.timestamp>c.deadline || c.maxSupply!=maxSupply || c.seedShares==0 || c.seedShares>maxSupply
            || c.minCreatorShares==0 || c.minCreatorShares>=c.seedShares || bytes(c.name).length==0
            || bytes(c.symbol).length==0 || b.assets.length==0 || b.assets.length>10
            || b.assets.length!=b.amounts.length || b.routes.length!=b.assets.length) revert InvalidCreation();
        v=FusionVault(payable(Clones.cloneDeterministic(implementation,keccak256(abi.encode(msg.sender,c.salt)))));
        v.initialize(msg.sender,b.assets,r,b.routes);
        isVault[address(v)]=true;
    }
    function createVaultInKind(Basket calldata b,IFusionLaunchAdapter.LaunchConfig calldata c,
        FusionVault.RevenueConfig calldata r) external payable nonReentrant returns(address vault) {
        uint256 priorNative=address(this).balance-msg.value;
        uint256 priorQuote=IERC20(settlementToken).balanceOf(address(this));
        FusionVault v=_prepare(b,c,r);
        for(uint256 i;i<b.assets.length;++i) {
            if(b.amounts[i]==0) revert InvalidCreation();
            ExactERC20.transfer(IERC20(b.assets[i]),msg.sender,address(v),b.amounts[i]);
        }
        v.recordInitialBacking(b.amounts);
        ExactERC20.transfer(IERC20(settlementToken),msg.sender,address(this),c.quoteBudget);
        _launch(v,c);
        _refund(priorQuote,priorNative);
        return address(v);
    }
    /// Exact-output basket acquisitions and launch are one transaction. The maximum
    /// covers collateral acquisition AND launch inventory funding, which are separate costs.
    function createVaultWithQuote(Basket calldata b,IFusionLaunchAdapter.LaunchConfig calldata c,
        FusionVault.RevenueConfig calldata r,uint256 maxQuote) external payable nonReentrant returns(address vault) {
        if(maxQuote<c.quoteBudget) revert InvalidCreation();
        uint256 priorNative=address(this).balance-msg.value;
        uint256 priorQuote=IERC20(settlementToken).balanceOf(address(this));
        FusionVault v=_prepare(b,c,r);
        ExactERC20.transfer(IERC20(settlementToken),msg.sender,address(this),maxQuote);
        uint256 remaining=maxQuote-c.quoteBudget;
        for(uint256 i;i<b.assets.length;++i) {
            address asset=b.assets[i]; uint256 amount=b.amounts[i];
            if(amount==0) revert InvalidCreation();
            if(asset==settlementToken) {
                if(amount>remaining) revert Slippage();
                remaining-=amount;
                ExactERC20.transfer(IERC20(asset),address(this),address(v),amount);
            } else {
                if(remaining==0 || b.routes[i].length==0) revert Slippage();
                uint256 beforeAsset=IERC20(asset).balanceOf(address(v));
                uint256 beforeCash=IERC20(settlementToken).balanceOf(address(this));
                IERC20(settlementToken).forceApprove(address(executor),remaining);
                uint256 spent=executor.exactOutput(b.routes[i],settlementToken,asset,amount,remaining,address(v),c.deadline);
                IERC20(settlementToken).forceApprove(address(executor),0);
                if(spent==0 || spent>remaining || IERC20(asset).balanceOf(address(v))!=beforeAsset+amount
                    || IERC20(settlementToken).balanceOf(address(this))<beforeCash-spent) revert Slippage();
                remaining-=spent;
            }
        }
        v.recordInitialBacking(b.amounts);
        _launch(v,c);
        _refund(priorQuote,priorNative);
        return address(v);
    }
    function createVaultWithRoutes(BasketV2 calldata b,IFusionLaunchAdapter.LaunchConfig calldata c,
        FusionVault.RevenueConfig calldata r,uint256 maxQuote) external payable nonReentrant returns(address vault) {
        if (block.timestamp > c.deadline || c.maxSupply != maxSupply || c.seedShares == 0 || c.seedShares > maxSupply
            || c.minCreatorShares == 0 || c.minCreatorShares >= c.seedShares || bytes(c.name).length == 0
            || bytes(c.symbol).length == 0 || b.assets.length == 0 || b.assets.length > 10
            || b.assets.length != b.amounts.length || b.routes.length != b.assets.length || maxQuote < c.quoteBudget)
            revert InvalidCreation();
        uint256 priorNative = address(this).balance - msg.value;
        uint256 priorQuote = IERC20(settlementToken).balanceOf(address(this));
        FusionVault v = FusionVault(payable(Clones.cloneDeterministic(implementation,keccak256(abi.encode(msg.sender,c.salt)))));
        v.initializeWithRoutes(msg.sender,b.assets,r,b.routes);
        isVault[address(v)] = true;
        ExactERC20.transfer(IERC20(settlementToken),msg.sender,address(this),maxQuote);
        uint256 remaining = maxQuote - c.quoteBudget;
        for (uint256 i; i < b.assets.length; ++i) {
            address asset = b.assets[i];
            uint256 amount = b.amounts[i];
            if (amount == 0) revert InvalidCreation();
            if (asset == settlementToken) {
                if (amount > remaining) revert Slippage();
                remaining -= amount;
                ExactERC20.transfer(IERC20(asset),address(this),address(v),amount);
            } else {
                if (remaining == 0) revert Slippage();
                uint256 beforeAsset = IERC20(asset).balanceOf(address(v));
                uint256 beforeCash = IERC20(settlementToken).balanceOf(address(this));
                IERC20(settlementToken).forceApprove(address(executor),remaining);
                uint256 spent = IFusionExecutionV2(address(executor)).exactOutputTyped(
                    b.routes[i],settlementToken,asset,amount,remaining,address(v),c.deadline);
                IERC20(settlementToken).forceApprove(address(executor),0);
                if (spent == 0 || spent > remaining || IERC20(asset).balanceOf(address(v)) != beforeAsset + amount
                    || IERC20(settlementToken).balanceOf(address(this)) != beforeCash - spent) revert Slippage();
                remaining -= spent;
            }
        }
        v.recordInitialBacking(b.amounts);
        _launch(v,c);
        _refund(priorQuote,priorNative);
        return address(v);
    }
    function _launch(FusionVault v,IFusionLaunchAdapter.LaunchConfig calldata c) private {
        IERC20(settlementToken).forceApprove(address(launchAdapter),c.quoteBudget);
        IFusionLaunchAdapter.LaunchResult memory result=launchAdapter.launch{value:msg.value}(address(v),settlementToken,c);
        IERC20(settlementToken).forceApprove(address(launchAdapter),0);
        if(vaultOf[result.token]!=address(0)) revert InvalidCreation();
        uint256 creatorShares=v.finalize(result,c.seedShares,c.minCreatorShares,c.deadline);
        vaultOf[result.token]=address(v);
        emit PortfolioLaunched(msg.sender,address(v),result.token,PoolId.unwrap(PoolIdLibrary.toId(result.pool)),
            c.seedShares,creatorShares,launchAdapter.venue());
    }
    function _refund(uint256 priorQuote,uint256 priorNative) private {
        uint256 quote=IERC20(settlementToken).balanceOf(address(this));
        if(quote<priorQuote || address(this).balance<priorNative) revert Slippage();
        ExactERC20.transfer(IERC20(settlementToken),address(this),msg.sender,quote-priorQuote);
        uint256 nativeRefund=address(this).balance-priorNative;
        if(nativeRefund!=0) {
            (bool ok,)=payable(msg.sender).call{value:nativeRefund}("");
            if(!ok) revert Slippage();
        }
    }
    function predictVault(address creator,bytes32 salt) external view returns(address) {
        return Clones.predictDeterministicAddress(implementation,keccak256(abi.encode(creator,salt)),address(this));
    }
}
