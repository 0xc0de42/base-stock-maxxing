// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
// TEST ONLY. Not a Clanker or Bankr implementation. It gives the common frontend
// real v4 swap/custody behavior while keeping external native launches explicit mocks.
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IFusionLaunchAdapter} from "fusion/common/IFusionLaunchAdapter.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId,PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
contract LiveIntegrationToken is ERC20 {
    uint8 private immutable unitDecimals;
    constructor(string memory symbol_, uint8 d) ERC20(symbol_,symbol_) {unitDecimals=d;}
    function decimals() public view override returns(uint8){return unitDecimals;}
    function mint(address who,uint256 amount) external {_mint(who,amount);}
}
contract LiveMissingV3 {
    function feeAmountTickSpacing(uint24 fee) external pure returns(int24){return fee==3000?int24(60):int24(0);}
    function getPool(address,address,uint24) external pure returns(address){return address(0);}
}
abstract contract LiveIntegrationAdapter is IFusionLaunchAdapter,IUnlockCallback {
    IPoolManager public immutable manager;
    function venue() external pure virtual returns(bytes32);
    mapping(address=>uint256) public owed;
    constructor(IPoolManager m){manager=m;}
    function poolManager() external view returns(address){return address(manager);}
    function feeLedger() external pure returns(address){return address(0);}
    function key(address a,address b) public pure returns(PoolKey memory){
        return PoolKey(Currency.wrap(a<b?a:b),Currency.wrap(a<b?b:a),3000,60,IHooks(address(0)));
    }
    function initializeAndProvide(address a,address b,int256 liquidity) external {
        PoolKey memory p=key(a,b);manager.initialize(p,uint160(1<<96));
        manager.unlock(abi.encode(msg.sender,p,liquidity));
    }
    function spot(PoolKey memory p) external view returns(uint160 sqrtPriceX96,uint128 liquidity){
        PoolId poolId=PoolIdLibrary.toId(p);
        (sqrtPriceX96,,,)=StateLibrary.getSlot0(manager,poolId);
        liquidity=StateLibrary.getLiquidity(manager,poolId);
    }
    function launch(address vault,address quote,LaunchConfig calldata c) external payable returns(LaunchResult memory r){
        require(msg.value==0);uint256 sale=abi.decode(c.protocolData,(uint256));
        LiveIntegrationToken token=new LiveIntegrationToken{salt:c.salt}(c.symbol,18);
        token.mint(address(this),c.maxSupply);
        IERC20(quote).transferFrom(msg.sender,address(this),c.quoteBudget);
        r.token=address(token);r.pool=key(address(token),quote);manager.initialize(r.pool,uint160(1<<96));
        manager.unlock(abi.encode(address(this),r.pool,int256(sale*10)));
        token.transfer(vault,c.maxSupply-sale);
        IERC20(quote).transfer(msg.sender,IERC20(quote).balanceOf(address(this)));
    }
    function predict(string memory symbol_,bytes32 salt) external view returns(address){
        bytes32 hash=keccak256(abi.encodePacked(type(LiveIntegrationToken).creationCode,abi.encode(symbol_,uint8(18))));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff),address(this),salt,hash)))));
    }
    function unlockCallback(bytes calldata data) external returns(bytes memory){
        require(msg.sender==address(manager));(address payer,PoolKey memory p,int256 amount)=abi.decode(data,(address,PoolKey,int256));
        (BalanceDelta d,)=manager.modifyLiquidity(p,ModifyLiquidityParams(-600,600,amount,bytes32(0)),"");
        settle(p.currency0,payer,d.amount0());settle(p.currency1,payer,d.amount1());return "";
    }
    function settle(Currency currency,address payer,int128 amount) private {
        require(amount<=0);if(amount==0)return;uint256 value=uint256(-int256(amount));
        manager.sync(currency);
        if(payer==address(this))IERC20(Currency.unwrap(currency)).transfer(address(manager),value);
        else IERC20(Currency.unwrap(currency)).transferFrom(payer,address(manager),value);
        require(manager.settle()==value);
    }
    function setOwed(address vault,uint256 value) external {owed[vault]=value;}
    function pendingRevenue(address,address,address vault) external view returns(uint256){return owed[vault];}
    function claimRevenue(address,address quote,address vault) external {uint256 amount=owed[vault];owed[vault]=0;IERC20(quote).transfer(vault,amount);}
}
// Venue identities only. Neither fixture imports or implements a native launchpad.
contract LiveIntegrationBankrAdapter is LiveIntegrationAdapter {
    constructor(IPoolManager m) LiveIntegrationAdapter(m) {}
    function venue() external pure override returns(bytes32){return keccak256("BANKR_NATIVE");}
}
contract LiveIntegrationClankerAdapter is LiveIntegrationAdapter {
    constructor(IPoolManager m) LiveIntegrationAdapter(m) {}
    function venue() external pure override returns(bytes32){return bytes32("CLANKER_V5");}
}
