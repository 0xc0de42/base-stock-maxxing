import { chromium } from '@playwright/test';
import { AbiCoder, id } from 'ethers';
import { mkdir, writeFile } from 'node:fs/promises';
const dir=process.env.EVIDENCE_DIR || '../test-results/portfolio-fixes/20261210-preserve-reproduce';
await mkdir(dir,{recursive:true});
const browser=await chromium.launch();
const cid='bafkreihqi2d75krnm4h4w2b533nxlf3akrfzxjcamnoku2k734pd3q3t7e';
const bankr='0x60d8ce51975a914fa8f792aa980a581c3f57968e';
const tstImage=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAQUlEQVR4nGP4dccIOwqQw45IVM8wasGoBUPBAioZhEv9qAWjFgwJC6hkEC71oxaMWjAkLKCSQbjUj1owasEQsAAAxZ3gW+AEI0sAAAAASUVORK5CYII=','base64');
const bankrImage=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAQklEQVR4nGOQu3MHKxKxeYYVkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgKFhALYNwqR+1YNSCIWABAJYwGFufoYSBAAAAAElFTkSuQmCC','base64');
const results=[];
try{
for(const mode of (process.env.MODES?.split(',') ?? ['actual','controlled-success','controlled-failure','controlled-broken-image']))for(const [device,width,height]of [['desktop',1440,1000],['mobile',390,844]]){
 const page=await browser.newPage({viewport:{width,height}});const responses=[];
 page.on('response',r=>{if(/images.example|ipfs.io/.test(r.url()))responses.push({url:r.url(),status:r.status()});});
 if(mode!=='actual'){
  await page.route('**/api/rpc',async route=>{
   const request=route.request();let data;try{data=request.postDataJSON()}catch{return route.continue()}
   const list=Array.isArray(data)?data:[data];
   const matching=list.filter(x=>x.method==='eth_call'&&x.params?.[0]?.to?.toLowerCase()===bankr&&x.params?.[0]?.data===id('metadataUri()').slice(0,10));
   if(!matching.length)return route.continue();
   const response=await route.fetch();const body=await response.json();
   for(const item of Array.isArray(body)?body:[body])if(matching.some(x=>x.id===item.id)){delete item.error;item.result=AbiCoder.defaultAbiCoder().encode(['string'],['https://images.example/bankr.json']);}
   return route.fulfill({response,json:body});
  });
  await page.route('https://images.example/**',async route=>{
   const url=route.request().url();
   if(mode==='controlled-failure')return route.fulfill({status:503,body:'Fixture outage'});
   if(url.endsWith('.json'))return route.fulfill({json:{image:'ipfs://bafyfixture/image.png'}});
   return route.fulfill({contentType:'image/png',body:mode==='controlled-broken-image'?Buffer.from('broken image'):tstImage});
  });
  await page.route('https://ipfs.io/ipfs/**',async route=>{
   if(mode==='controlled-failure')return route.fulfill({status:429,body:'Fixture outage'});
   if(route.request().url().endsWith(cid))return route.fulfill({json:{image:'https://images.example/tst.png'}});
   return route.fulfill({contentType:'image/png',body:mode==='controlled-broken-image'?Buffer.from('broken image'):bankrImage});
  });
 }
 await page.goto('http://127.0.0.1:3000',{waitUntil:'domcontentloaded'});
 await page.getByText('QABANKR',{exact:true}).first().waitFor({timeout:60000});
 await page.waitForTimeout(mode==='actual'?6500:800);
 await page.reload({waitUntil:'domcontentloaded'});
 await page.getByText('QABANKR',{exact:true}).first().waitFor({timeout:60000});
 await page.waitForTimeout(mode==='actual'?6500:800);
 const images=await page.evaluate(()=>[...document.images].map(i=>({src:i.src,width:i.naturalWidth,height:i.naturalHeight,renderedWidth:i.getBoundingClientRect().width,renderedHeight:i.getBoundingClientRect().height,loaded:i.complete})));
 if(mode==='controlled-success'&&images.filter(i=>i.width>0&&i.renderedWidth>0).length<4)throw Error('Expected loaded TST and Bankr image pixels in table and ticker '+JSON.stringify(images));
 if(['controlled-failure','controlled-broken-image'].includes(mode)&&images.length)throw Error('Expected stable fallback');
 const buyCount=await page.locator('button[data-fusion-qb]:visible').count();
 if(buyCount<3)throw Error('Expected at least the three preserved market buy buttons to remain usable, got '+buyCount);
 await page.getByRole('region',{name:'Registered Fusion markets'}).getByRole('button').filter({hasText:'TST'}).isEnabled().then(enabled=>{if(!enabled)throw Error('TST navigation disabled')});
 await page.screenshot({path:`${dir}/case2-${mode}-${device}.png`,fullPage:true});
 results.push({mode,device,images,responses,buyCount,text:(await page.locator('body').innerText()).slice(0,2500)});
 console.log(mode,device,images.length,buyCount);
 await writeFile(`${dir}/case2-browser.json`,JSON.stringify(results,null,2));
 await page.close();
}
}finally{await browser.close()}
