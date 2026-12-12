import assert from "node:assert/strict";
import { Interface, ZeroHash, dataLength, dataSlice, keccak256, toBigInt, zeroPadValue, type TransactionReceipt } from "ethers";
import type { Manifest } from "./strategy-manifest.mts";

const events = new Interface([
  "event DepositForBurn(address indexed burnToken,uint256 amount,address indexed depositor,bytes32 mintRecipient,uint32 destinationDomain,bytes32 destinationTokenMessenger,bytes32 destinationCaller,uint256 maxFee,uint32 indexed minFinalityThreshold,bytes hookData)",
  "event MessageSent(bytes message)",
  "event Dispatched(uint8 indexed route,bytes32 indexed operationId,uint32 indexed domain,bytes32 recipient,uint256 amount,uint256 maxFee,uint256 minProceeds)",
]);

export function burnEvidence(receipt: TransactionReceipt, manifest: Manifest, dispatcher: string,
  route: 1 | 2, amount: bigint, operationId: string) {
  function event(emitter: string, name: string) {
    const matches = receipt.logs.filter(log => log.address === emitter && log.topics[0] === events.getEvent(name)?.topicHash);
    assert.equal(matches.length, 1, name);
    const log = matches[0];
    return { index: log.index, args: events.decodeEventLog(name, log.data, log.topics) };
  }
  const { usdc, messenger, transmitter } = manifest.tokens;
  const recipient = zeroPadValue(route === 1 ? manifest.llpReceiver : manifest.hlpReceiver, 32);
  const domain = BigInt(manifest.domains[route - 1]);
  const remote = zeroPadValue(messenger, 32);
  const dispatch = event(dispatcher, "Dispatched");
  const burn = event(messenger, "DepositForBurn");
  const sent = event(transmitter, "MessageSent");
  assert.deepEqual([...dispatch.args], [BigInt(route), operationId, domain, recipient, amount, 0n, amount]);
  assert.deepEqual([...burn.args], [usdc, amount, dispatcher, recipient, domain, remote, ZeroHash, 0n, 2000n, "0x"]);
  // CCTP V2 message header (148 bytes), followed by the fixed 228-byte burn body.
  const message: string = sent.args.message;
  assert.equal(dataLength(message), 376);
  assert.equal(toBigInt(dataSlice(message, 0, 4)), 1n);
  assert.equal(toBigInt(dataSlice(message, 4, 8)), 6n);
  assert.equal(toBigInt(dataSlice(message, 8, 12)), domain);
  assert.equal(dataSlice(message, 44, 76), remote);
  assert.equal(dataSlice(message, 76, 108), remote);
  assert.equal(dataSlice(message, 108, 140), ZeroHash);
  assert.equal(toBigInt(dataSlice(message, 140, 144)), 2000n);
  assert.equal(toBigInt(dataSlice(message, 148, 152)), 1n);
  assert.equal(dataSlice(message, 152, 184), zeroPadValue(usdc, 32));
  assert.equal(dataSlice(message, 184, 216), recipient);
  assert.equal(toBigInt(dataSlice(message, 216, 248)), amount);
  assert.equal(dataSlice(message, 248, 280), zeroPadValue(dispatcher, 32));
  assert.equal(toBigInt(dataSlice(message, 280, 312)), 0n);
  return {
    state: "confirmed-source-burn-on-fork", destinationEvidence: "unobserved",
    operationId, sourceDomain: 6, domain, recipient, amount, finality: 2000, maxFee: 0,
    messageHash: keccak256(message), message, logIndices: {
      Dispatched: dispatch.index, DepositForBurn: burn.index, MessageSent: sent.index,
    },
  };
}
