import {chromium,expect} from '@playwright/test';
import {JsonRpcProvider} from 'ethers';
import {writeFile} from 'node:fs/promises';
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce';
const prefix=process.env.EVIDENCE_PREFIX || 'case8';
const browser=await chromium.launch();const rpc=new JsonRpcProvider('http://127.0.0.1:8545',undefined,{cacheTimeout:-1});
try{
 const page=await browser.newPage({viewport:{width:1280,height:1100}});page.setDefaultTimeout(60000);
 const account=(await rpc.send('eth_accounts',[]))[2];
 await page.exposeFunction('readOnlyWallet',async({method,params=[]})=>{if(['eth_accounts','eth_requestAccounts'].includes(method))return[account];if(method==='eth_sendTransaction')throw Error('Read-only original smoke');return rpc.send(method,params)});
 await page.addInitScript(()=>{window.ethereum={request:args=>window.readOnlyWallet(args),on:()=>{},removeListener:()=>{}}});
 await page.goto('http://127.0.0.1:3000');await page.locator('[data-live-block]').waitFor();
 await expect(page.locator('#markets').getByRole('button',{name:/Buy TST ·/})).toBeVisible();
 await page.screenshot({path:`${dir}/${prefix}-original-home.png`,fullPage:true});
 await page.getByRole('button',{name:'Launch a market',exact:true}).first().click();
 await expect(page.getByRole('button',{name:'03 Budget',exact:true})).toBeVisible();
 await expect(page.getByText('Launch venue',{exact:true})).toHaveCount(0);
 await expect(page.locator('#fusion-create-image-url')).toBeVisible();
 await page.screenshot({path:`${dir}/${prefix}-original-wizard.png`,fullPage:true});
 await writeFile(`${dir}/${prefix}-original-smoke.json`,JSON.stringify({status:'passed',tstVisible:true,indexWizardDefault:true,nativeLaunchSelectorAbsent:true,transactions:0},null,2));
}finally{await browser.close();rpc.destroy();}
