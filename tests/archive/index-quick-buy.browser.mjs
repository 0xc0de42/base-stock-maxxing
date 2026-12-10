import assert from 'node:assert/strict';
import { readFile,writeFile,mkdir } from 'node:fs/promises';
import { chromium,expect as baseExpect } from '@playwright/test';
import { Contract,Interface,JsonRpcProvider,getAddress } from 'ethers';
const dir=process.env.EVIDENCE_DIR,origin=process.env.FRONTEND_URL || 'http://127.0.0.1:3000';assert(dir);
const endpoint=process.env.LOCAL_BASE_RPC_URL || 'http://127.0.0.1:18550';
for(const url of [origin,endpoint])assert.equal(new URL(url).hostname,'127.0.0.1');
await mkdir(dir,{recursive:true});
const demo=JSON.parse(await readFile(process.env.INDEX_DEMO_PATH || new URL('../../test-results/portfolio-fixes/20261210-preserve-reproduce/case8-economics-final/live-demo.json',import.meta.url)));
const symbol=demo.symbol || 'DINDEX';
const rpc=new JsonRpcProvider(endpoint,undefined,{cacheTimeout:-1});
const va=new Interface(['function depositQuote(uint256 shares,uint256 maxQuote,uint256 deadline) returns(uint256)','function redeemQuote(uint256 shares,uint256 minQuote,uint256 deadline) returns(uint256)','function totalSupply() view returns(uint256)','function balanceOf(address) view returns(uint256)','function collateralBalance(address) view returns(uint256)','function constituents() view returns(address[])','event Deposited(address indexed holder,uint256 shares,uint256 spentQuote,uint256[] amounts)','event Redeemed(address indexed holder,uint256 shares,uint256 receivedQuote,uint256[] amounts)']);
const erc=new Interface(['function balanceOf(address) view returns(uint256)','function allowance(address,address) view returns(uint256)','function approve(address,uint256) returns(bool)']);
const expect=baseExpect.configure({timeout:120000}), evidence={status:'failed',submissions:[],buys:[],pageErrors:[]};
const browser=await chromium.launch();let page,snapshot;
try {
 const config=await(await fetch(origin+'/api/config')).json();assert.equal(await rpc.getCode(config.indexDeployment.contracts.factory) === '0x',false); if(demo.factory)assert.equal(config.indexDeployment.contracts.factory.toLowerCase(),demo.factory.toLowerCase());
 snapshot=await rpc.send('evm_snapshot',[]);
 await rpc.send('evm_mine',[]);
 const accounts=await rpc.send('eth_accounts',[]),account=getAddress(accounts[3]);let connected=false,current=account;
 const vault=new Contract(demo.vault,va,rpc),cash=new Contract(config.indexDeployment.settlementToken,erc,rpc),assets=await vault.constituents();
 const balances=async()=>({cash:await cash.balanceOf(account),shares:await vault.balanceOf(account),supply:await vault.totalSupply(),backing:await Promise.all(assets.map(a=>vault.collateralBalance(a)))});
 page=await browser.newPage({viewport:{width:1440,height:1100}});page.setDefaultTimeout(30000);page.on('pageerror',e=>evidence.pageErrors.push(e.message));
 await page.exposeFunction('qaWallet',async({method,params=[]})=>{
  if(method==='eth_accounts')return connected?[current]:[];
  if(method==='eth_requestAccounts'){connected=true;return[current];}
  if(method==='wallet_switchEthereumChain')return null;
  if(method==='eth_sendTransaction'){
   const tx=params[0];assert([cash.target.toLowerCase(),demo.vault.toLowerCase()].includes(tx.to.toLowerCase()));
   const request={...tx,hash:await rpc.send(method,params)};evidence.submissions.push(request);return request.hash;
  }
  return rpc.send(method,params);
 });
 await page.addInitScript(()=>{window.ethereum={request:args=>window.qaWallet(args),on:()=>{},removeListener:()=>{}};});
 await page.goto(origin);await page.locator('[data-live-block]').waitFor();
 await page.getByRole('button',{name:/Quick buy\s*10 USDC/i}).first().click();
 const settings=page.getByRole('dialog',{name:'Quick buy',exact:true});await settings.getByRole('button',{name:'100',exact:true}).click();await settings.getByRole('button',{name:'1%',exact:true}).click();await page.getByRole('button',{name:/Quick buy\s*100 USDC/i}).first().click();
 // Latest demo is the first DINDEX discovery row (creation order descending).
 const buy=page.locator('#markets').getByRole('button',{name:`Buy ${symbol} · 100`,exact:true}).first();
 const row=buy.locator('xpath=ancestor::li');
 for(let n=1;n<=2;n++){
  const before=await balances(),start=evidence.submissions.length;await buy.click();console.log('buy',n,'clicked');
  await expect(row.getByRole('status')).toContainText('Issued');await expect(buy).toBeEnabled();
  const submits=evidence.submissions.slice(start);assert.equal(submits.length,2);
  const approval=erc.decodeFunctionData('approve',submits[0].data);assert.equal(getAddress(approval[0]),getAddress(demo.vault));assert.equal(approval[1],100000000n);
  const tx=submits[1],call=va.decodeFunctionData('depositQuote',tx.data);assert.equal(call.maxQuote,100000000n);assert.equal(getAddress(tx.to),getAddress(demo.vault));
  const receipt=await rpc.getTransactionReceipt(tx.hash),fill=receipt.logs.map(l=>{try{return va.parseLog(l)}catch{return null}}).find(l=>l?.name==='Deposited');
  const after=await balances();assert.equal(await cash.allowance(account,demo.vault),0n);assert.equal(fill.args.holder,account);assert.equal(fill.args.shares,call.shares);assert.equal(after.shares-before.shares,call.shares);assert.equal(after.supply-before.supply,call.shares);assert.equal(before.cash-after.cash,fill.args.spentQuote);assert(fill.args.spentQuote>90000000n&&fill.args.spentQuote<=100000000n);
  assets.forEach((a,i)=>{assert.equal(after.backing[i]-before.backing[i],fill.args.amounts[i]);assert.equal(fill.args.amounts[i],(before.backing[i]*call.shares+before.supply-1n)/before.supply);});
  evidence.buys.push({number:n,before,after,signedShares:call.shares,cap:call.maxQuote,spent:fill.args.spentQuote,refund:call.maxQuote-fill.args.spentQuote,hash:tx.hash,gasUsed:receipt.gasUsed});
  for(let i=0;i<submits.length;i++)await writeFile(`${dir}/buy-${n}-${i}-receipt.json`,JSON.stringify(await rpc.send('eth_getTransactionReceipt',[submits[i].hash]),null,2));
  await page.screenshot({path:`${dir}/buy-${n}.png`,fullPage:true});
 }
 console.log('buys passed');
 await page.reload();await page.locator('[data-live-block]').waitFor();await expect(buy).toBeVisible();await row.getByRole('button',{name:`Open ${symbol}`,exact:true}).click();console.log('detail opened');
 await page.getByRole('button',{name:'Redeem',exact:true}).click();
 const before=await balances();await page.getByRole('button',{name:'Review quote',exact:true}).click();await expect(page.getByRole('button',{name:'Confirm redemption',exact:true})).toBeVisible();
 const start=evidence.submissions.length;await page.getByRole('button',{name:'Confirm redemption',exact:true}).click();
 await expect.poll(()=>evidence.submissions.length).toBe(start+1);const tx=evidence.submissions.at(-1),call=va.decodeFunctionData('redeemQuote',tx.data);assert.equal(call.shares,before.shares);
 await rpc.waitForTransaction(tx.hash);await expect(page.getByRole('status').filter({hasText:'Confirmed'})).toBeVisible();
 const receipt=await rpc.getTransactionReceipt(tx.hash),fill=receipt.logs.map(l=>{try{return va.parseLog(l)}catch{return null}}).find(l=>l?.name==='Redeemed'),after=await balances();
 assert.equal(after.shares,0n);assert.equal(before.supply-after.supply,call.shares);assert.equal(after.cash-before.cash,fill.args.receivedQuote);assert(fill.args.receivedQuote>=call.minQuote);
 assets.forEach((a,i)=>assert.equal(before.backing[i]-after.backing[i],before.backing[i]*call.shares/before.supply));
 evidence.redemption={before,after,minimum:call.minQuote,received:fill.args.receivedQuote,hash:tx.hash,gasUsed:receipt.gasUsed};await writeFile(`${dir}/redemption-receipt.json`,JSON.stringify(await rpc.send('eth_getTransactionReceipt',[tx.hash]),null,2));
 await page.screenshot({path:`${dir}/redemption.png`,fullPage:true});assert.deepEqual(evidence.pageErrors,[]);evidence.status='passed';
} catch(e){evidence.error=e.stack;console.error(e);process.exitCode=1;await page?.screenshot({path:`${dir}/failure.png`,fullPage:true});}
finally{if(snapshot)evidence.restored=await rpc.send('evm_revert',[snapshot]);await writeFile(`${dir}/result.json`,JSON.stringify(evidence,(_,v)=>typeof v==='bigint'?v.toString():v,2));await browser.close();rpc.destroy();}
