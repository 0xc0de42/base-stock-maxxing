import {spawn} from 'node:child_process';
import {readFile,writeFile} from 'node:fs/promises';
import {JsonRpcProvider} from 'ethers';
const dir='../test-results/portfolio-fixes/20261210-preserve-reproduce';
const deployment=JSON.parse(await readFile(`${dir}/case3-gmonkey-deployment.json`));
const pin=Number.parseInt(deployment.latest.number,16),hash=deployment.latest.hash;
const child=spawn('/home/user/.foundry/bin/anvil',['--silent','--host','127.0.0.1','--port','18546','--chain-id','31337','--fork-url','https://mainnet.base.org','--fork-block-number',String(pin)],{stdio:['ignore','ignore','inherit']});
const rpc=new JsonRpcProvider('http://127.0.0.1:18546',undefined,{cacheTimeout:-1});
try{for(let i=0;i<30;i++){try{const r=await fetch('http://127.0.0.1:18546',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_chainId',params:[]})});if(r.ok)break;}catch{}await new Promise(r=>setTimeout(r,1000));}const block=await rpc.getBlock(pin),code=await rpc.getCode(deployment.address,pin),accounts=await rpc.send('eth_accounts',[]);if(block.hash!==hash||code==='0x')throw Error('Later fixture mismatch');
await writeFile(`${dir}/case3-later-fixture.json`,JSON.stringify({pin,hash,address:deployment.address,code,chainId:String((await rpc.getNetwork()).chainId),accounts:await Promise.all(accounts.slice(0,2).map(async address=>({address,ethBalance:String(await rpc.getBalance(address))}))),command:`anvil --host 127.0.0.1 --port 18546 --chain-id 31337 --fork-url https://mainnet.base.org --fork-block-number ${pin}`,scope:'Isolated presence fixture only. ETH funded wallets; matching Fusion deployments and USDC-funded mixed creation/buy remain open. Original chain untouched.',stopped:true},null,2));console.log('later presence fixture passed',pin,hash);
}finally{rpc.destroy();child.kill();}
