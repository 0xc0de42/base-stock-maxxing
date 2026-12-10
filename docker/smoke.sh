#!/bin/sh
# Isolated end-to-end test; intentionally removes only the test project's volumes.
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
export COMPOSE_PROJECT_NAME="fusion-smoke-$$"
export DEMO_HISTORY="${DEMO_HISTORY:-6}" DEMO_LIVE_COUNT="${DEMO_LIVE_COUNT:-1}"
export DEMO_RPC_PORT="${DEMO_RPC_PORT:-18545}" DEMO_APP_PORT="${DEMO_APP_PORT:-13000}"
cleanup() { docker compose down --volumes >/dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 130' INT TERM
wait_for_population() {
  container=$(docker compose ps -aq populate)
  attempts=0
  while [ "$attempts" -lt 900 ]; do
    state=$(docker inspect --format '{{.State.Status}}' "$container")
    if [ "$state" = exited ]; then
      code=$(docker inspect --format '{{.State.ExitCode}}' "$container")
      if [ "$code" = 0 ]; then return; fi
      docker compose logs --tail=50 bootstrap frontend populate
      return 1
    fi
    attempts=$((attempts + 1))
    sleep 2
  done
  printf '%s\n' 'Timed out waiting for demo population.' >&2
  return 1
}
fingerprint() {
  docker compose exec -T anvil node -e '
    (async()=>{
      const fs=require("node:fs"), hash=require("node:crypto").createHash("sha256");
      for(const file of ["/demo/bootstrap.json", ...fs.readdirSync("/demo/population").filter(n=>/^D.*\.json$/.test(n)).sort().map(n=>"/demo/population/"+n)]) hash.update(fs.readFileSync(file));
      const {JsonRpcProvider,Contract}=require("ethers");
      const rpc=new JsonRpcProvider("http://127.0.0.1:"+process.env.DEMO_RPC_PORT);
      try {
        const manifest=JSON.parse(fs.readFileSync("/demo/deployment.json"));
        const token=new Contract(manifest.settlementToken,["function balanceOf(address) view returns(uint256)"],rpc);
        for(const address of JSON.parse(fs.readFileSync("/demo/bootstrap.json")).accounts) {
          hash.update(String(await token.balanceOf(address)));
          hash.update(String(await rpc.getTransactionCount(address)));
        }
        console.log(hash.digest("hex"));
      } finally {rpc.destroy();}
    })().catch(e=>{console.error(e.message);process.exitCode=1});'
}
docker compose up -d --build
wait_for_population
docker compose run --rm --no-deps populate node -e '
  (async()=>{
    const value={name:"Persistent demo identity",symbol:"CHECK",description:"Compose restart check"};
    const response=await fetch(new URL("/api/identity",process.env.FRONTEND_URL),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(value)});
    if(!response.ok)throw Error("Metadata upload failed");
    const {uri}=await response.json();
    require("node:fs").writeFileSync("/demo/metadata-check.json",JSON.stringify({uri,value}));
  })().catch(e=>{console.error(e.message);process.exitCode=1});'
sh docker/demo.sh verify
before=$(fingerprint)
docker compose down
docker compose up -d --no-build
wait_for_population
sh docker/demo.sh verify
after=$(fingerprint)
[ "$before" = "$after" ] || { printf '%s\n' 'Restart changed funding or completed journals.' >&2; exit 1; }
printf '%s\n' 'Compose smoke test passed, including full container recreation and persistent metadata.'
