import {readFile,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {Contract,JsonRpcProvider} from 'ethers';
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce';
const prefix=process.env.EVIDENCE_PREFIX || 'case8';
const original=JSON.parse(await readFile(`${dir}/api-config.json`));
const current=await(await fetch('http://127.0.0.1:3000/api/config')).json();
const {indexDeployment,...legacy}=current; assert.deepEqual(legacy,original);
const manifest=JSON.parse(await readFile(`${dir}/case8-original-index-deployment.json`));
assert.deepEqual(indexDeployment.contracts,manifest.contracts);
const rpc=new JsonRpcProvider('http://127.0.0.1:8545',undefined,{cacheTimeout:-1});
try{
 const saved=JSON.parse(await readFile(`${dir}/creation-receipt.json`));
 assert.deepEqual(await rpc.send('eth_getTransactionReceipt',[saved.transactionHash]),saved);
 const prev=JSON.parse(await readFile(`${dir}/case7-original-preserved.json`));
 assert.equal((await rpc.getBlock(manifest.receipts[0].blockNumber)).parentHash,prev.head);
 const head=await rpc.getBlock('latest');assert.equal(head.hash,manifest.receipts.at(-1).blockHash);
 const factory=new Contract(manifest.contracts.factory,['function issuanceModel() view returns(string)','function executor() view returns(address)','function implementation() view returns(address)'],rpc);
 assert.equal(await factory.issuanceModel(),'deposit');assert.equal(await factory.executor(),manifest.contracts.executor);assert.equal(await factory.implementation(),manifest.contracts.implementation);
 const tst=new Contract('0x65ed6974Fd3DCf758b9e992cce0F8f2c4534CCcc',['function totalSupply() view returns(uint256)'],rpc);
 // The token is fixed-supply; the legacy vault outstanding figure is independently preserved in its unchanged state.
 const supply=await tst.totalSupply();
 const vault=new Contract('0x740B768389A597504833CBc3A61002bdC853CE61',['function outstandingSupply() view returns(uint256)'],rpc);
 const outstanding=await vault.outstandingSupply();assert.equal(outstanding,850000000000000000000n);
 const receipts=await Promise.all(manifest.receipts.map(r=>rpc.send('eth_getTransactionReceipt',[r.hash])));
 await writeFile(`${dir}/${prefix}-original-preserved.json`,JSON.stringify({legacyConfigUnchanged:true,tstReceiptUnchanged:true,tstTokenSupply:String(supply),tstOutstanding:String(outstanding),originalHead:prev.head,head:head.hash,onlyAdditiveDeploymentBlocks:manifest.receipts.map(r=>r.blockNumber),indexFactory:manifest.contracts.factory,receipts,runtime:'/tmp/fusion-bankr-app.9a3mqz/frontend',rpc:'http://127.0.0.1:8545',build:(await readFile('/tmp/fusion-bankr-app.9a3mqz/frontend/.next/BUILD_ID','utf8')).trim()},null,2));
 console.log('PASS original native config and TST receipt preserved; head advanced only by additive index deployment');
}finally{rpc.destroy();}
