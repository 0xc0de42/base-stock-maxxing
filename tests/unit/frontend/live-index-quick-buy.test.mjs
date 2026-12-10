import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { Interface } from 'ethers';
const compiled=buildSync({stdin:{contents:'export * from "./src/fusion/index/quickBuy"; export * from "./src/fusion/index/abi";',resolveDir:new URL('../../../frontend/',import.meta.url).pathname},bundle:true,platform:'node',format:'cjs',write:false,external:['ethers']});
const loaded={exports:{}};new Function('require','module','exports',compiled.outputFiles[0].text)(createRequire(import.meta.url),loaded,loaded.exports);
const {runIndexQuickBuy,indexDepositFill,INDEX_VAULT_ABI}=loaded.exports,abi=new Interface(INDEX_VAULT_ABI);
const a='0x1111111111111111111111111111111111111111',v='0x2222222222222222222222222222222222222222';
const q={kind:'deposit',binding:{account:a},to:v,shares:97n,maxUsdc:100000000n,rows:[{amount:123n}],data:abi.encodeFunctionData('depositQuote',[97n,100000000n,12345n])};
const event=(holder=a,shares=97n,spent=99000000n,amount=123n)=>({address:v,...abi.encodeEventLog(abi.getEvent('Deposited'),[holder,shares,spent,[amount]])});
const receipt={status:1,to:v,from:a,hash:'0x123',blockNumber:42,logs:[event()]};
test('index Quick Buy verifies signed shares, cap, backing, holder and refund',()=>{
 assert.deepEqual(indexDepositFill(q,receipt),{hash:'0x123',blockNumber:42,received:97n,decimals:18,spent:99000000n,refund:1000000n,issuance:true});
 for(const patch of [{from:v},{to:a},{status:0},{logs:[]},{logs:[event(),event()]},{logs:[event(v)]},{logs:[event(a,96n)]},{logs:[event(a,97n,100000001n)]},{logs:[event(a,97n,99000000n,122n)]},{logs:[{...event(),address:a}]}])assert.throws(()=>indexDepositFill(q,{...receipt,...patch}),/receipt/);
 assert.equal(indexDepositFill(q,{...receipt,logs:[event(a,97n,99000000n,124n)]}).received,97n);
});
test('row adapter preserves the preset, exact quote and session checks',async()=>{
 let executions=0; const progress=[];
 const client={prepareDeposit:async(...args)=>{assert.deepEqual(args,[a,v,'100','1']);return q;},execute:async quote=>{assert.equal(quote,q);executions++;return receipt;}};
 const result=await runIndexQuickBuy(client,{account:a,token:v,amount:'100',slippage:'1'},async()=>({}),p=>progress.push(p),()=>true);
 assert.equal(result.refund,1000000n);assert.equal(executions,1);assert.equal(progress.at(-1).transactionStatus,'confirmed');
 let active=true;client.prepareDeposit=async()=>{active=false;return q;};
 await assert.rejects(runIndexQuickBuy(client,{account:a,token:v,amount:'100',slippage:'1'},async()=>({}),()=>{},()=>active),/Wallet/);assert.equal(executions,1);
});
test('unverified index deposit is never reported as successful',async()=>{
 const progress=[]; const client={prepareDeposit:async()=>q,execute:async()=>({...receipt,logs:[]})};
 await assert.rejects(runIndexQuickBuy(client,{account:a,token:v,amount:'100',slippage:'1'},async()=>({}),p=>progress.push(p),()=>true),/receipt/);
 assert.equal(progress.at(-1).stage,'failed');assert.equal(progress.some(p=>p.transactionStatus==='confirmed'),false);
});
