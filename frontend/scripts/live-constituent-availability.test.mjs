import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
const require = createRequire(import.meta.url), loaded = {exports:{}};
const code = buildSync({entryPoints:['src/fusion/live/constituentAvailability.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
new Function('require','module','exports',code)(require,loaded,loaded.exports);
const {requireConstituentAtSnapshot:check} = loaded.exports;
const block={number:68001374,hash:'0xabc'}, token='0x49C3331f8a97F65dE26715e52DF1E1fdbab0Ba5E';
const provider=(code='0x')=>({getNetwork:async()=>({chainId:31337n}),getBlock:async()=>block,getCode:async()=>code});
test('confirmed absence includes exact address and snapshot; deployed code progresses', async()=>{
 await assert.rejects(check(provider(),31337,token,block),e=>e.code==='ABSENT'&&e.message.includes(token)&&e.message.includes('68001374'));
 await check(provider('0x1234'),31337,token,block);
});
test('RPC outage never proves absence and same snapshot recovers',async()=>{
 const p=provider();p.getCode=async()=>{throw Error('connection refused')};
 await assert.rejects(check(p,31337,token,block),e=>e.code==='READ_FAILED');
 p.getCode=async()=>'0x1234';await check(p,31337,token,block);
});
test('mismatched network and hash are distinct; reorg during empty-code read does not prove absence',async()=>{
 await assert.rejects(check(provider(),8453,token,block),e=>e.code==='NETWORK');
 await assert.rejects(check(provider(),31337,token,{...block,hash:'0xdef'}),e=>e.code==='SNAPSHOT');
 const p=provider();let calls=0;p.getBlock=async()=>++calls===1?block:{...block,hash:'0xdef'};
 await assert.rejects(check(p,31337,token,block),e=>e.code==='SNAPSHOT');
});
