import {readFile,writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce';
const original=JSON.parse(await readFile(`${dir}/api-config.json`));
const current=await(await fetch('http://127.0.0.1:3000/api/config')).json();assert.deepEqual(current,original);
async function rpc(method,params){return (await(await fetch('http://127.0.0.1:8545',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json()).result;}
const saved=JSON.parse(await readFile(`${dir}/creation-receipt.json`)),receipt=await rpc('eth_getTransactionReceipt',[saved.transactionHash]);assert.deepEqual(receipt,saved);
const head=await rpc('eth_getBlockByNumber',['latest',false]);assert.equal(head.hash,JSON.parse(await readFile(`${dir}/chain.json`)).head.hash);
await writeFile(`${dir}/case3-preservation.json`,JSON.stringify({configUnchanged:true,receiptUnchanged:true,headUnchanged:true,head:head.hash,buildID:(await readFile('/tmp/fusion-bankr-app.9a3mqz/frontend/.next/BUILD_ID','utf8')).trim(),frontendPid:process.env.FRONTEND_PID},null,2));console.log('Original configuration, TST receipt and head unchanged');
