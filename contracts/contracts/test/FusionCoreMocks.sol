// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20,SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IFusionLaunchAdapter} from "../common/IFusionLaunchAdapter.sol";
import {IFusionExecution,IFusionPriceGuard} from "../common/IFusionExecution.sol";

contract FusionTestToken is ERC20 {
    uint8 private immutable precision;
    bool public chargeTax;
    bool public rejectTransfers;
    constructor(string memory n,uint8 d) ERC20(n,n) {precision=d;}
    function decimals() public view override returns(uint8){return precision;}
    function mint(address to,uint256 amount) external {_mint(to,amount);}
    function setTax(bool enabled) external {chargeTax=enabled;}
    function setReject(bool enabled) external {rejectTransfers=enabled;}
    function _update(address from,address to,uint256 value) internal override {
        if(from!=address(0) && to!=address(0)) {
            require(!rejectTransfers,"frozen");
            if(chargeTax && value>=100) { super._update(from,address(0),value/100);value-=value/100; }
        }
        super._update(from,to,value);
    }
}
contract FusionTestExecution is IFusionExecution {
    using SafeERC20 for IERC20;
    IPoolManager public immutable manager;
    mapping(address=>uint256) public prices;
    bool public fail;
    constructor(IPoolManager m){manager=m;}
    function setPrice(address asset,uint256 p) external {prices[asset]=p;}
    function setFail(bool b) external {fail=b;}
    function validateRoute(PoolKey[] calldata path,address input,address output) external pure {
        require(path.length>0,"no route");
        address a=input;
        for(uint256 i;i<path.length;++i) {
            address c0=Currency.unwrap(path[i].currency0);address c1=Currency.unwrap(path[i].currency1);
            require(a==c0 || a==c1,"route");a=a==c0?c1:c0;
        }
        require(a==output,"endpoint");
    }
    function exactOutput(PoolKey[] calldata,address input,address output,uint256 amount,uint256 cap,address to,uint256 deadline)
        external returns(uint256 used) {
        require(!fail && block.timestamp<=deadline,"execution");
        used=Math.mulDiv(amount,prices[output],1e36,Math.Rounding.Ceil); require(used>0 && used<=cap,"cap");
        IERC20(input).safeTransferFrom(msg.sender,address(this),used);IERC20(output).safeTransfer(to,amount);
    }
    function exactInput(PoolKey[] calldata,address input,address output,uint256 amount,uint256 minimum,address to,uint256 deadline)
        external returns(uint256 received) {
        require(!fail && block.timestamp<=deadline,"execution");
        received=prices[output]>0 ? Math.mulDiv(amount,1e36,prices[output]) : Math.mulDiv(amount,prices[input],1e36);
        require(received>=minimum,"minimum");
        IERC20(input).safeTransferFrom(msg.sender,address(this),amount);IERC20(output).safeTransfer(to,received);
    }
}
contract FusionTestGuard is IFusionPriceGuard {
    mapping(address=>uint256) public prices;
    uint256 public limit=type(uint128).max;
    function set(address asset,uint256 price) external {prices[asset]=price;}
    function setLimit(uint256 amount) external {limit=amount;}
    function bounds(address asset,address) external view returns(uint256,uint256){
        require(prices[asset]>0,"NoMatureReference");return(prices[asset],limit);
    }
}
contract FusionTestLaunchAdapter is IFusionLaunchAdapter {
    using SafeERC20 for IERC20;
    address public immutable poolManager;
    address public immutable execution;
    mapping(address=>uint256) public owed;
    bool public claimsFail;
    constructor(address m,address e){poolManager=m;execution=e;}
    function venue() external pure returns(bytes32){return "TEST_ONLY";}
    function feeLedger() external pure returns(address){return address(0);}
    function launch(address vault,address quote,LaunchConfig calldata c) external payable returns(LaunchResult memory result){
        uint256 sale=abi.decode(c.protocolData,(uint256));
        FusionTestToken share=new FusionTestToken(c.symbol,18);share.mint(address(this),c.maxSupply);
        share.transfer(execution,sale);share.transfer(vault,c.maxSupply-sale);
        if(c.quoteBudget>0) IERC20(quote).safeTransferFrom(msg.sender,execution,c.quoteBudget);
        address token=address(share);
        result.token=token;
        result.pool=PoolKey(Currency.wrap(token<quote?token:quote),Currency.wrap(token<quote?quote:token),3000,60,IHooks(address(0)));
    }
    function setOwed(address vault,uint256 value) external {owed[vault]=value;}
    function setClaimsFail(bool b) external {claimsFail=b;}
    function pendingRevenue(address,address,address vault) external view returns(uint256){return owed[vault];}
    function claimRevenue(address,address quote,address vault) external {
        require(!claimsFail,"claim service unavailable");uint256 q=owed[vault];owed[vault]=0;
        if(q>0) IERC20(quote).safeTransfer(vault,q);
    }
}
