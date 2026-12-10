import assert from 'node:assert/strict';
import {chromium,expect}from'@playwright/test';
import{Contract,JsonRpcProvider,toQuantity,parseEther,formatUnits}from'ethers';
import{spawn}from'node:child_process';import fs from'node:fs';import{emptyCatalogPage}from'./fork-cases/catalog-fixture.cjs';
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce',url='http://127.0.0.1:3000',rpcUrl='http://127.0.0.1:18548';
const save=(name,data)=>fs.writeFileSync(`${dir}/${name}.json`,JSON.stringify(data,(_,v)=>typeof v==='bigint'?String(v):v,2)+'\n');
const original=new JsonRpcProvider('http://127.0.0.1:8545',undefined,{cacheTimeout:-1}),head=await original.getBlock('latest');
const child=spawn('/home/user/.foundry/bin/anvil',['--silent','--port','18548','--chain-id','31337','--fork-url','http://127.0.0.1:8545','--fork-block-number',String(head.number)],{stdio:'ignore'});
const rpc=new JsonRpcProvider(rpcUrl,undefined,{cacheTimeout:-1,pollingInterval:100}),browser=await chromium.launch(),results=[];
try{
for(let i=0;i<50;i++){try{await rpc.getBlockNumber();break}catch{await new Promise(r=>setTimeout(r,200));}}
const cfg=await(await fetch(url+'/api/config')).json(),signer=await rpc.getSigner(8),account=signer.address;
const erc=['function balanceOf(address) view returns(uint256)','function approve(address,uint256) returns(bool)','function transfer(address,uint256) returns(bool)'];
const usdc=new Contract(cfg.manifest.settlementToken,erc,signer),donor='0xd0b53D9277642d899DF5C87A3966A349A798F224';
await rpc.send('anvil_impersonateAccount',[donor]);await rpc.send('anvil_setBalance',[donor,toQuantity(parseEther('1'))]);await(await usdc.connect(await rpc.getSigner(donor)).transfer(account,1000_000000n)).wait();await rpc.send('anvil_stopImpersonatingAccount',[donor]);
const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(60000);
await page.route('**/api/assets?*',emptyCatalogPage);
await page.route('**/api/rpc*',async route=>{const r=await fetch(rpcUrl,{method:'POST',headers:{'content-type':'application/json'},body:route.request().postData()});await route.fulfill({json:await r.json()});});
await page.route('**/api/config',route=>route.fulfill({json:{...cfg,localWalletRpc:rpcUrl}}));
const submitted=[];let connected=false;
await page.exposeFunction('requestLocalWallet',async({method,params=[]})=>{if(method==='eth_accounts')return connected?[account]:[];if(method==='eth_requestAccounts'){connected=true;return[account]}const result=await rpc.send(method,params);if(method==='eth_sendTransaction')submitted.push(result);return result;});
await page.addInitScript(()=>{localStorage.setItem('fusion.quickbuy',JSON.stringify({amount:'100',slippage:'1'}));window.ethereum={request:a=>window.requestLocalWallet(a)};});await page.goto(url);
for(const[venue,symbol,token]of[['clanker','QACLANKER','0xd330DD29Ba493A85Defa42742B24963f88f9cCCC'],['bankr','QABANKR','0x60D8CE51975A914fa8F792Aa980a581c3F57968e']]){
const manifest=cfg.deployments[venue],f=new Contract(manifest.contracts.factory,['function vaultOf(address) view returns(address)'],rpc);
const vault=new Contract(await f.vaultOf(token),JSON.parse(fs.readFileSync('src/fusion/live/abis/FusionVault.json')),signer),share=new Contract(token,erc,signer),assets=await vault.constituents(),creator=await vault.creator(),creatorShares=await share.balanceOf(creator);
// Normal creator redemption frees existing inventory on this child only; the buyer is a different wallet.
const owner=await rpc.getSigner(creator),owned=await share.balanceOf(creator),released=owned*9n/10n;
await(await share.connect(owner).approve(vault.target,released)).wait();
await(await vault.connect(owner).redeemInKind(released,assets.map(()=>0n),0n,(await rpc.getBlock('latest')).timestamp+300,{gasLimit:3000000})).wait();
const remainingCreatorShares=await share.balanceOf(creator);
const state=async()=>({outstanding:await vault.outstandingSupply(),inventory:await vault.inventory(),backing:await Promise.all(assets.map(a=>vault.collateralBalance(a))),buyerShares:await share.balanceOf(account),usdc:await usdc.balanceOf(account)}),initial=await state();
for(let repeat=0;repeat<2;repeat++){
const before=await state(),count=submitted.length;await page.getByRole('button',{name:`Buy ${symbol} · 100`,exact:true}).first().click();
try{await page.getByText(new RegExp(`Issued .* ${symbol} .*Confirmed in block`)).first().waitFor()}catch(e){console.error(await page.locator('[role="alert"],[role="status"]').allTextContents());throw e}
const receipt=await rpc.getTransactionReceipt(submitted.at(-1)),after=await state();assert.equal(receipt.to.toLowerCase(),vault.target.toLowerCase());
const fill=receipt.logs.map(l=>{try{return vault.interface.parseLog(l)}catch{return null}}).find(l=>l?.name==='DepositedQuote');assert(fill);assert.equal(after.buyerShares-before.buyerShares,fill.args.shares);assert.equal(after.outstanding-before.outstanding,fill.args.shares);assert.equal(before.usdc-after.usdc,fill.args.spent);assert(fill.args.spent<=100_000000n);
for(let i=0;i<assets.length;i++){assert(after.backing[i]>before.backing[i]);assert(after.backing[i]*remainingCreatorShares/after.outstanding>=before.backing[i]*remainingCreatorShares/before.outstanding)}
const buy=page.getByRole('button',{name:`Buy ${symbol} · 100`,exact:true}).first();await expect.poll(async()=>Number(await buy.locator('xpath=ancestor::li').getAttribute('data-market-block'))).toBeGreaterThanOrEqual(receipt.blockNumber);
await page.screenshot({path:`${dir}/case5-${venue}-${repeat?'repeat':'first'}.png`,fullPage:true});results.push({venue,repeat,vault:vault.target,token,assets,creator,remainingCreatorShares,fixtureCreatorRedemption:released,buyer:account,before,after,spent:fill.args.spent,refund:100_000000n-fill.args.spent,gas:receipt.gasUsed,hash:receipt.hash,submitted:submitted.slice(count)});save(`case5-${venue}-${repeat}-receipt`,await rpc.send('eth_getTransactionReceipt',[receipt.hash]));save('case5-browser',results);
}
const before=await state(),deadline=(await rpc.getBlock('latest')).timestamp+300,quantity=before.buyerShares-initial.buyerShares;await(await share.approve(vault.target,quantity)).wait();assert(await vault.redeemQuote.staticCall(quantity,1n,deadline)>0n);let rejected=false;try{await vault.redeemQuote.staticCall(quantity,1000_000000n,deadline)}catch{rejected=true}assert(rejected);await(await share.approve(vault.target,0n)).wait();
await page.getByRole('button',{name:`Open ${symbol}`,exact:true}).first().click();
const panel=page.locator('section').filter({has:page.getByRole('heading',{name:'Redeem to USDC',exact:true})});
await page.getByLabel(`Shares to redeem for USDC (${symbol})`,{exact:true}).fill(formatUnits(quantity,18));
const count=submitted.length;
await panel.getByRole('button',{name:'Prepare review',exact:true}).click();
await panel.getByRole('button',{name:'Approve bounded amounts',exact:true}).click();
await panel.getByRole('button',{name:'Confirm transaction',exact:true}).click();
try{await panel.getByText(/Transaction confirmed in block/).waitFor()}catch(e){console.error(await page.locator('[role="alert"],[role="status"]').allTextContents());await page.screenshot({path:`${dir}/case5-redeem-failure.png`,fullPage:true});throw e}
assert(submitted.length>count);
const receipt=await rpc.getTransactionReceipt(submitted.at(-1)),after=await state();
await page.screenshot({path:`${dir}/case5-${venue}-redeem.png`,fullPage:true});
await page.getByRole('button',{name:'Markets',exact:true}).first().click();assert.equal(after.buyerShares,initial.buyerShares);assert(after.usdc>before.usdc);assert.equal(after.outstanding,initial.outstanding);for(let i=0;i<assets.length;i++)assert(after.backing[i]>=initial.backing[i]);results.push({venue,operation:'redeem',before,after,gas:receipt.gasUsed,hash:receipt.hash,failedMinimum:'PASS'});save(`case5-${venue}-redeem-receipt`,await rpc.send('eth_getTransactionReceipt',[receipt.hash]));save('case5-browser',results);
}
}finally{save('case5-original-preserved',{before:head.hash,after:(await original.getBlock('latest')).hash});await browser.close();rpc.destroy();original.destroy();child.kill();}
