// Real native launches on disposable child state; never write to port8545.
const {ethers,artifacts}=require('../../../scripts/contracts/hardhat-runtime.cjs').loadHardhat(),{spawn}=require('node:child_process'),fs=require('node:fs');
const {buildPlan}=require('../../../scripts/contracts/plan-clanker.cjs'),{plan}=require('../../../scripts/contracts/plan-bankr.cjs'),abi=require('../../../scripts/contracts/abi/bankr-native.json');
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce',Q=1000000n,W=10n**18n;
const save=(name,x)=>fs.writeFileSync(`${dir}/${name}.json`,JSON.stringify(x,(_,v)=>typeof v==='bigint'?String(v):v,2)+'\n');
async function main(){
 const original=new ethers.JsonRpcProvider('http://127.0.0.1:8545',undefined,{cacheTimeout:-1}),head=await original.getBlock('latest');
 const child=spawn('/home/user/.foundry/bin/anvil',['--silent','--host','127.0.0.1','--port','18547','--chain-id','31337','--fork-url','http://127.0.0.1:8545','--fork-block-number',String(head.number)],{stdio:'ignore'});
 const p=new ethers.JsonRpcProvider('http://127.0.0.1:18547',undefined,{cacheTimeout:-1,pollingInterval:100}),rows=[];
 try{
  for(let i=0;i<40;i++){try{await p.getBlockNumber();break;}catch{await new Promise(r=>setTimeout(r,250));}}
  const cfg=JSON.parse(fs.readFileSync(`${dir}/api-config.json`));
  for(const venue of ['clanker','bankr']){
   const snapshot=await p.send('evm_snapshot',[]);
   try{
    const manifest=cfg.deployments[venue],creator=await p.getSigner(9),factory=new ethers.Contract(manifest.contracts.factory,(await artifacts.readArtifact('FusionFactory')).abi,creator);
    const quote=new ethers.Contract(manifest.settlementToken,['function balanceOf(address) view returns(uint256)','function transfer(address,uint256) returns(bool)','function approve(address,uint256) returns(bool)'],creator),donor='0xd0b53D9277642d899DF5C87A3966A349A798F224';
    const existing=await quote.balanceOf(creator.address);if(existing)await(await quote.transfer(donor,existing)).wait();
    await p.send('anvil_impersonateAccount',[donor]);await p.send('anvil_setBalance',[donor,ethers.toQuantity(ethers.parseEther('1'))]);
    await(await quote.connect(new ethers.JsonRpcSigner(p,donor)).transfer(creator.address,850n*Q)).wait();await p.send('anvil_stopImpersonatingAccount',[donor]);
    const cap=BigInt(manifest.maxSupply),deadline=(await p.getBlock('latest')).timestamp+10000,basket={assets:[quote.target],amounts:[800n*Q],routes:[[]]},revenue={denominator:10000,accumulation:0,retirement:0,minStrategyQuote:0};
    let c,predicted;
    if(venue==='clanker'){
     const r=await buildPlan({provider:p,manifest,artifactLoader:n=>artifacts.readArtifact(n),config:{creator:creator.address,name:'E1 real Clanker',symbol:'E1C',metadataURI:'ipfs://e1',seedShares:cap-100n*W,minCreatorShares:W,quoteBudget:50n*Q,deadline,simulate:false,basket,revenue,options:{buyTaxRate:2000000n,sellTaxRate:2000000n,dividendAllocationShare:0n,minimumDividendHolding:0n,metadataEditable:false}}});c=r.launchConfig;predicted=r.prediction.vault;
    }else{
     const settings=new ethers.Contract(manifest.native.settings,abi.settings,p),[lo,hi]=await settings.startTickBounds(manifest.launchpadId,quote.target,cap,[0,0,0,'0x']);
     const r=await plan({factory:factory.target,creator:creator.address,launch:{name:'E1 real Bankr',symbol:'E1B',metadataURI:'ipfs://e1',salt:ethers.id('e1-real'),seedShares:String(cap*9n/10n),minCreatorShares:String(cap/10n),quoteBudget:'0'},bankr:{poolShares:String(cap*8n/10n),expectedStartTick:Math.round(Number((lo+hi)/2n)/200)*200}},p);if(r.blockers.length)throw Error(JSON.stringify(r.blockers));c=r.fusionConfig;predicted=r.addresses.vault;
    }
    await(await quote.approve(factory.target,850n*Q)).wait();
    let rollback=false;try{await factory.createVaultWithQuote.staticCall(basket,c,revenue,799n*Q);}catch{rollback=true;}
    if(!rollback||await p.getCode(predicted)!=='0x'||await factory.isVault(predicted))throw Error('rollback failed');
    const before=await quote.balanceOf(creator.address),receipt=await(await factory.createVaultWithQuote(basket,c,revenue,850n*Q,{gasLimit:16000000})).wait();
    const vault=new ethers.Contract(predicted,(await artifacts.readArtifact('FusionVault')).abi,p),token=await vault.token(),share=new ethers.Contract(token,['function balanceOf(address) view returns(uint256)'],p);
    const outstanding=await vault.outstandingSupply(),creatorShares=await share.balanceOf(creator.address),debit=before-await quote.balanceOf(creator.address);
    rows.push({venue,pin:head.hash,creator:creator.address,vault:predicted,token,cap:850n*Q,backing:await vault.collateralBalance(quote.target),debit,refund:850n*Q-debit,launchCharges:debit-800n*Q,gas:receipt.gasUsed,outstanding,creatorShares,poolClaims:outstanding-creatorShares,capGate:debit<=850n*Q?'PASS':'FAIL',ownershipGate:creatorShares===outstanding?'PASS':'FAIL',rollbackGate:'PASS',receipt:receipt.hash});save(`case4-${venue}-receipt`,await p.send('eth_getTransactionReceipt',[receipt.hash]));
   }catch(e){rows.push({venue,error:String(e),ownershipGate:'UNVERIFIED'});}finally{await p.send('evm_revert',[snapshot]);save('case4-real-e1',{method:'Real native curves;800USDC cash backing. Viable fixtures differ from historical850-outstanding TST; not mixed-basket or gas-comparison evidence.',rows});}
  }
 }finally{save('case4-original-preserved',{before:head.hash,after:(await original.getBlock('latest')).hash});p.destroy();original.destroy();child.kill();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
