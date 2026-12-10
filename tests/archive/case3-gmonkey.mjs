import {writeFile} from 'node:fs/promises';
const address='0x49C3331f8a97F65dE26715e52DF1E1fdbab0Ba5E', url='https://mainnet.base.org';
async function rpc(method,params){const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(20000)});const j=await r.json();if(j.error)throw Error(JSON.stringify(j.error));return j.result;}
const latest=await rpc('eth_getBlockByNumber',['latest',false]);
let low=68001374, high=parseInt(latest.number,16), reads=[];
while(low+1<high){const n=Math.floor((low+high)/2),code=await rpc('eth_getCode',[address,'0x'+n.toString(16)]);reads.push({block:n,codeBytes:(code.length-2)/2});if(code==='0x')low=n;else high=n;}
const before=await rpc('eth_getBlockByNumber',['0x'+low.toString(16),false]), deployment=await rpc('eth_getBlockByNumber',['0x'+high.toString(16),true]);
const code=await rpc('eth_getCode',[address,deployment.number]);
const receipts=[];
for(const tx of deployment.transactions){const receipt=await rpc('eth_getTransactionReceipt',[tx.hash]);if(receipt.logs.some(l=>l.address.toLowerCase()===address.toLowerCase()||l.topics.some(t=>t.toLowerCase().includes(address.slice(2).toLowerCase()))))receipts.push(receipt);}
await writeFile('../test-results/portfolio-fixes/20261210-preserve-reproduce/case3-gmonkey-deployment.json',JSON.stringify({observedAt:new Date().toISOString(),source:url,address,latest,before,deployment:{...deployment,transactions:deployment.transactions.map(t=>t.hash)},code,reads,receipts},null,2));
console.log(JSON.stringify({block:high,hash:deployment.hash,receipts:receipts.length,latest:parseInt(latest.number,16)}));
