import assert from 'node:assert/strict';
import {chromium,expect} from '@playwright/test';
import {writeFile} from 'node:fs/promises';
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce',gm='0x49C3331f8a97F65dE26715e52DF1E1fdbab0Ba5E',noice='0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69';
const browser=await chromium.launch(),results=[];
try{for(const venue of ['clanker','bankr']){
 const page=await browser.newPage({viewport:{width:1440,height:1000}});let outage=false;
 await page.route('**/api/assets?*',route=>{const source=new URL(route.request().url()).searchParams.get('source');return route.fulfill({json:{source,chainId:8453,assets:source==='bankr'?[{address:gm,symbol:'GMONKEY',name:'Green monkey'},{address:noice,symbol:'NOICE',name:'NOICE'},{address:'0x60d8Ce51975a914FA8f792aA980A581c3f57968e',symbol:'QABANKR',name:'Bankr portfolio'}].map(a=>({...a,chainId:8453,group:'base',sources:['bankr']})):[],nextCursor:null,incomplete:false,observedAt:Date.now()}})});
 await page.route('**/api/rpc',async route=>{const data=route.request().postDataJSON(),list=Array.isArray(data)?data:[data];if(!outage||!list.some(x=>x.method==='eth_getCode'&&x.params[0].toLowerCase()===noice.toLowerCase()))return route.continue();const response=await route.fetch(),body=await response.json();for(const item of Array.isArray(body)?body:[body])if(list.some(x=>x.id===item.id&&x.method==='eth_getCode'&&x.params[0].toLowerCase()===noice.toLowerCase())){delete item.result;item.error={code:-32000,message:'Controlled RPC read outage'};}return route.fulfill({response,json:body});});
 await page.goto('http://127.0.0.1:3000');await page.locator('[data-live-block]').waitFor({timeout:60000});
 await page.getByRole('button',{name:'Launch a market',exact:true}).first().click();
 await page.getByRole('group',{name:'Launch venue',exact:true}).getByRole('button',{name:venue==='bankr'?'Bankr':'Clanker',exact:true}).click();
 await page.getByRole('button',{name:'02 Vault',exact:true}).click();
 const picker=page.locator('#launch-assets');
 const bankr=picker.getByRole('button',{name:'Bankr',exact:true});if(await bankr.count())await bankr.click();
 await picker.getByRole('row').filter({hasText:'GMONKEY'}).click();
 const status=page.getByRole('list',{name:'Selected asset funding routes'});
 await expect(status).toContainText('Unavailable on this fork snapshot',{timeout:90000});await expect(page.getByRole('button',{name:/^03 /})).toBeDisabled();
 results.push({venue,phase:'absence',text:await status.innerText()});await page.screenshot({path:`${dir}/case3-${venue}-absence.png`,fullPage:true});
 await picker.getByRole('row').filter({hasText:'GMONKEY'}).click();outage=true;
 await picker.getByRole('row').filter({hasText:'NOICE'}).click();await expect(status).toContainText('Could not read constituent availability from RPC',{timeout:90000});
 await expect(page.getByRole('button',{name:/^03 /})).toBeDisabled();results.push({venue,phase:'controlled-rpc-outage',text:await status.innerText()});
 await page.screenshot({path:`${dir}/case3-${venue}-rpc-error.png`,fullPage:true});outage=false;await page.getByRole('button',{name:'Refresh eligibility',exact:true}).click();
 await expect(status).toContainText('V3',{timeout:120000});await expect(page.getByRole('button',{name:/^03 /})).toBeEnabled();results.push({venue,phase:'recovered',text:await status.innerText()});
 await page.screenshot({path:`${dir}/case3-${venue}-recovered.png`,fullPage:true});
 await picker.getByRole('row').filter({hasText:'QABANKR'}).click(); await expect(status).toContainText('QABANKR: USDC',{timeout:120000}); await expect(page.getByRole('button',{name:/^03 /})).toBeEnabled(); results.push({venue,phase:'mixed-progress',text:await status.innerText()});await page.screenshot({path:`${dir}/case3-${venue}-mixed.png`,fullPage:true});await page.close();
}}finally{await writeFile(`${dir}/case3-browser.json`,JSON.stringify(results,null,2));await browser.close();}
console.log('PASS',results);
