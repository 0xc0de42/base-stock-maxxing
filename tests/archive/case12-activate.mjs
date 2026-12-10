import {readFile,writeFile} from 'node:fs/promises';
import {JsonRpcProvider} from 'ethers';
import {loadLiveLibrary,forkVenueAdapter} from '../fork/cases/fixture.mjs';
import {poolPurchase} from '../fork/cases/pool-purchase.mjs';
const file=process.argv[2],markets=JSON.parse(await readFile(file)),origin=new URL(process.env.FRONTEND_URL);
const rpc=new JsonRpcProvider(process.env.LOCAL_BASE_RPC_URL,undefined,{cacheTimeout:-1,pollingInterval:100});
try {
 const config=await(await fetch(new URL('/api/config',origin))).json(),lib=await loadLiveLibrary(),buyer=await rpc.getSigner(3);
 for(const [venue,m] of Object.entries(markets)){
  const backend=new lib.LiveBackend(config.deployments[venue],rpc,()=>Promise.resolve(buyer),forkVenueAdapter(lib,venue,origin),Object.values(config.deployments));
  const fill=await poolPurchase(backend,{account:buyer.address,token:m.token,amountIn:1000000n,slippageBps:100});
  m.activation={hash:fill.hash,block:fill.blockNumber,received:String(fill.received)};
 }
 await writeFile(file,JSON.stringify(markets,null,2));
}finally{rpc.destroy()}
