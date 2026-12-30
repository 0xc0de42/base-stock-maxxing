#!/bin/sh
# Disposable Compose project. Use a new name even if the previous shell was interrupted.
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
export FUSION_PRESET_PROJECT="fusion-demo-indexed-$(node -p 'crypto.randomUUID()')-smoke"
export COMPOSE_PROJECT_NAME="$FUSION_PRESET_PROJECT" SPLIT_IMAGE="$FUSION_PRESET_PROJECT:local"
export FORK_MODE=fresh DEMO_HISTORY=3 DEMO_LIVE_COUNT=0 DEMO_CURATED=0 CLANKER_INDEX_ENABLED=0
export DEMO_APP_PORT="${DEMO_APP_PORT:-13000}"
export FUSION_IDENTITY_ORIGIN="http://127.0.0.1:$DEMO_APP_PORT"

smoke_compose() {
  docker compose --env-file .env.example -p "$FUSION_PRESET_PROJECT" -f compose.yaml "$@"
}
cleanup() {
  smoke_compose --profile jobs down --volumes
  rm -f ".demo-local/$FUSION_PRESET_PROJECT.env"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fingerprint() {
  smoke_compose exec -T anvil node /app/scripts/demo/demo-fingerprint.cts
}

npm run demo:smoke
uri=$(node -e '
  (async()=>{
    const value={name:"Persistent demo identity",symbol:"CHECK",description:"Compose restart check"};
    const origin=process.env.FUSION_IDENTITY_ORIGIN;
    const response=await fetch(new URL("/api/identity",origin),{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(value)});
    if(!response.ok)throw Error("Metadata upload failed");
    const {uri}=await response.json();
    if(!uri.startsWith(origin+"/api/identity/"))throw Error("Unexpected identity origin");
    console.log(uri);
  })().catch(e=>{console.error(e.message);process.exitCode=1});')
smoke_compose run --rm --no-deps -T populate node /app/tests/integration/funding-transfer-test.cts
before=$(fingerprint)
npm run demo:preset -- resume
after=$(fingerprint)
[ "$before" = "$after" ] || { printf '%s\n' 'Restart changed funding or completed journals.' >&2; exit 1; }
node -e '
  fetch(process.argv[1],{redirect:"error"}).then(async response=>{
    require("node:assert/strict").deepEqual(await response.json(),{name:"Persistent demo identity",symbol:"CHECK",description:"Compose restart check"});
  }).catch(e=>{console.error(e.message);process.exitCode=1});' "$uri"
printf '%s\n' 'Compose smoke passed, including full container recreation and persistent metadata.'
