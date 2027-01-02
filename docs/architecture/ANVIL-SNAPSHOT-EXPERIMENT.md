# Local Anvil snapshot experiment

January 2, 2027. This experiment used a disposable loopback node with no upstream connection. AWS and the standard Anvil binary were unchanged.

## Configuration

The [local patch](../../scripts/demo/base-anvil-v1.5.1-snapshots.patch) targets Base Anvil v1.5.1 at commit `571865d16650580623d69a1eba4840badbaa1843`. It constructs the serialized transaction without cloning its trace array. Live transactions retain their traces. The change applies to every state export that calls the same serialization routine. After a restore, old call traces are absent.

The executable was a local Linux x86-64 debug build with Rust 1.96.0, debug symbols and incremental compilation disabled. Its SHA-256 was `678649502d08b87a1c65c682b64fe549f926e1fe4b4b097b355d620564f8d31d`. The invocation used `--base --chain-id 31337 --prune-history 32 --state-interval 300` with a private copy of the state file.

To reproduce the build, run the following from the project root in a fresh temporary directory.

```sh
root="$PWD"
work="$(mktemp -d)"
git clone --depth 1 --branch v1.5.1 https://github.com/base/base-anvil.git "$work/base-anvil"
cd "$work/base-anvil"
test "$(git rev-parse HEAD)" = 571865d16650580623d69a1eba4840badbaa1843 &&
  git apply "$root/scripts/demo/base-anvil-v1.5.1-snapshots.patch" &&
  CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_INCREMENTAL=false cargo +1.96.0 build --locked -j 4 -p anvil --bin anvil
```

## Observations

Two independent checks separated the effect on new traces from compatibility with the large demo.

* Twelve fresh local transactions each emitted one log. The stock binary saved 12 nonempty trace arrays in 50,673 bytes. The modified build saved zero nonempty arrays in 42,693 bytes. Both restored all twelve transactions, receipts and logs.
* The stopped 452-vault volume was mounted read-only. The existing trace trimmer streamed 8,905,378,794 bytes into a 30,538,018-byte disposable copy. That size change came from the trimmer. The modified node loaded this copy in about 1.1 seconds. Its first five-minute save and graceful shutdown produced a 30,540,365-byte file.
* During the idle five-minute run, process peak RSS reached 165,500 KiB (about 162 MiB). All 2,187 loopback chain-ID requests succeeded. The longest took 14.7 ms. The original 1,584 blocks and 1,579 transactions compared equal after restart. Receipt logs matched all 41,701 entries, all 452 vaults had matching bytecode and all 1,039 original account records matched, including storage and balances. The tip stayed at 73,279,345 with the same hash.
* Booting the fork state offline added two default accounts and one synthetic block at height zero per start. The unmodified binary produced the same additions over two starts.

This was an idle restore test and a small write test. It does not establish memory use during full seeding, AWS latency, in-memory trace growth or compatibility with workflows that replay old debug traces. The patch leaves the live trace store unchanged. The deployment pin and release workflow remain unchanged.
