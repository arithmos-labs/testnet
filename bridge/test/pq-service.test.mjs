// End to end on two local chains: claim tARITHM on Arithmos, bridge it to the BNB Smart Chain testnet lane, then
// bring part of it back with an action signed by the Ledger's ML-DSA-65 key and verified by the contract.
// 0x71 holds a stand-in for the BEP-736 precompile that accepts only inputs a real ML-DSA-65 verifier accepts.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ganache from "ganache";
import solc from "solc";
import { Contract, JsonRpcProvider, Wallet, ZeroAddress, keccak256, parseEther, hexlify } from "ethers";

process.env.BRIDGE_ARITHMOS_RPC_URL = "http://127.0.0.1:18846";
process.env.BRIDGE_BSC_RPC_URL = "http://127.0.0.1:18847";
const { ARITHMOS, BSC_TESTNET, ASSETS, KIND } = await import("../config.mjs");
const { actionHash, accountOf, deployContract, pqArithmosBridgeArgs, pqRemoteBridgeArgs } = await import("../lib.mjs");
const { createEncryptedCredential, signActionHash, decodePublicKey } = await import("../lib-ml-dsa-credential.mjs");
const { account65Of, precompileInput, signActionHash65, mlDsa65PublicKey } = await import("../lib-ml-dsa-65.mjs");
const { startService } = await import("../service/server.mjs");

const KEYS = Array.from({ length: 3 }, (_, i) => `0x${(i + 31).toString(16).padStart(64, "0")}`);
const TARITHM = ASSETS.find((a) => a.symbol === "tARITHM").id;
async function chain(chainId, port) {
  const server = ganache.server({ logging: { quiet: true }, chain: { chainId, hardfork: "london" }, wallet: { accounts: KEYS.map((secretKey) => ({ secretKey, balance: `0x${parseEther("10000").toString(16)}` })) } });
  await server.listen(port);
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
  return { server, provider, wallet: (i) => new Wallet(KEYS[i], provider) };
}
const until = async (check, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error("timed out " + JSON.stringify(globalThis.__last)); await new Promise((r) => setTimeout(r, 250)); }
};
function standIn() {
  const source = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\ncontract StandIn { mapping(bytes32 => bool) private valid; function allow(bytes32 h) external { valid[h] = true; } fallback(bytes calldata input) external returns (bytes memory) { return abi.encode(valid[keccak256(input)] ? uint256(1) : uint256(0)); } }";
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "s.sol": { content: source } }, settings: { evmVersion: "london", outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } } } })));
  return `0x${out.contracts["s.sol"].StandIn.evm.deployedBytecode.object}`;
}

test("post-quantum lane: Arithmos (ML-DSA-87) to BSC testnet (ML-DSA-65 on-chain) and back", async (t) => {
  const a = await chain(ARITHMOS.chainId, 18846);
  const b = await chain(BSC_TESTNET.chainId, 18847);
  const dataDir = await mkdtemp(path.join(tmpdir(), "ledger-bridge-pq-"));
  const setup = await startService({ port: 18848, host: "127.0.0.1", dataDir, bridges: {}, tusd: null });
  const status = await (await fetch("http://127.0.0.1:18848/api/status")).json();
  setup.close();
  assert.equal(status.pq.configured, false);

  await b.provider.send("evm_setAccountCode", [BSC_TESTNET.mlDsa65Verifier, standIn()]);
  const standInContract = new Contract(BSC_TESTNET.mlDsa65Verifier, ["function allow(bytes32)"], b.wallet(2));
  const home = await deployContract("TestnetLedgerBridge", a.wallet(0), pqArithmosBridgeArgs(status.attestors));
  const remote = await deployContract("PqLedgerBridge", b.wallet(0), pqRemoteBridgeArgs(status.attestors));
  await (await home.fundPool(TARITHM, parseEther("500"), { value: parseEther("500") })).wait();
  await (await a.wallet(1).sendTransaction({ to: status.relayer, value: parseEther("5") })).wait();
  await (await b.wallet(1).sendTransaction({ to: status.relayer, value: parseEther("5") })).wait();

  const service = await startService({ port: 18849, host: "127.0.0.1", dataDir, bridges: {}, tusd: null, pqBridges: { [ARITHMOS.chainId]: home.target, [BSC_TESTNET.chainId]: remote.target } });
  t.after(async () => { service.close(); await a.server.close(); await b.server.close(); });
  const api = (p, body) => fetch(`http://127.0.0.1:18849${p}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);

  const password = "testnet-password";
  const credential = await createEncryptedCredential(password);
  const publicKey = hexlify(decodePublicKey(credential));
  const account = accountOf(publicKey).toLowerCase();
  const publicKey65 = await mlDsa65PublicKey(password, credential);
  const account65 = account65Of(publicKey65).toLowerCase();
  assert.notEqual(account65, account);

  const cfg = await (await api("/api/pq/config")).json();
  assert.equal(cfg.configured, true);
  assert.equal(cfg.verifier, "0x0000000000000000000000000000000000000071");

  const view = async () => (await api(`/api/pq/account?arithmos=${account}&bsc=${account65}`)).json();
  const done = (actionId, state = "done") => until(async () => {
    const { action } = await (await api(`/api/pq/actions?id=${actionId}`)).json(); globalThis.__last = action;
    if (action?.state === "failed") throw new Error(action.error);
    return action?.state === state ? action : null;
  });
  async function onArithmos({ kind, amount, peerAccount, recipient }) {
    const n = Number((await view()).chains[ARITHMOS.chainId].nonce);
    const hash = actionHash({ chainId: ARITHMOS.chainId, bridge: home.target, account, nonce: n, kind: kind === "bridge" ? KIND.out : KIND[kind], asset: TARITHM, amount, peerChainId: kind === "bridge" ? BSC_TESTNET.chainId : 0, peerAccount: peerAccount || ZeroAddress, recipient: recipient || ZeroAddress });
    const signature = await signActionHash(password, credential, hash);
    return api("/api/pq/action", { publicKey, signature, action: { kind, chainId: ARITHMOS.chainId, asset: "tARITHM", amount: amount.toString(), nonce: n, peerAccount, recipient } });
  }
  async function onBsc({ kind, amount, peerAccount, recipient, tamper = false }) {
    const n = Number((await view()).chains[BSC_TESTNET.chainId].nonce);
    const hash = actionHash({ chainId: BSC_TESTNET.chainId, bridge: remote.target, account: account65, nonce: n, kind: kind === "bridge" ? KIND.out : KIND[kind], asset: TARITHM, amount, peerChainId: kind === "bridge" ? ARITHMOS.chainId : 0, peerAccount: peerAccount || ZeroAddress, recipient: recipient || ZeroAddress });
    const signed = await signActionHash65(password, credential, hash);
    // The stand-in precompile learns this input is valid only because a real ML-DSA-65 check passed in the service.
    await (await standInContract.allow(keccak256(precompileInput(signed.publicKey, hash, signed.signature)))).wait();
    const sent = tamper ? (BigInt(amount) + 1n).toString() : amount.toString();
    return api("/api/pq/action", { publicKey: signed.publicKey, signature: signed.signature, action: { kind, chainId: BSC_TESTNET.chainId, asset: "tARITHM", amount: sent, nonce: n, peerAccount, recipient } });
  }

  // Claim on Arithmos, then bridge 40 to the Ledger's ML-DSA-65 address on BSC.
  await done((await (await onArithmos({ kind: "claim", amount: parseEther("100") })).json()).action.id);
  const out = (await (await onArithmos({ kind: "bridge", amount: parseEther("40"), peerAccount: account65 })).json()).action;
  await done(out.id, "delivered");
  let v = await view();
  assert.equal(v.chains[BSC_TESTNET.chainId].assets.tARITHM.balance, parseEther("40").toString());
  assert.equal(v.chains[ARITHMOS.chainId].assets.tARITHM.balance, parseEther("60").toString());

  // A tampered amount fails the ML-DSA-65 check before anything is sent.
  assert.equal((await onBsc({ kind: "bridge", amount: parseEther("15"), peerAccount: account, tamper: true })).status, 401);

  // Bring 15 back, signed with ML-DSA-65: the BSC contract verifies it through the precompile.
  const back = (await (await onBsc({ kind: "bridge", amount: parseEther("15"), peerAccount: account })).json()).action;
  assert.equal(back.mldsa, "ML-DSA-65, verified on-chain by BNB Smart Chain");
  assert.equal(back.pq, undefined, "the signature is not echoed back");
  await until(async () => { const r = await (await api(`/api/pq/actions?id=${back.id}`)).json(); return ["confirmed", "delivering", "delivered"].includes(r.action.state); });
  for (let i = 0; i < 3; i++) await b.provider.send("evm_mine", []); // BSC testnet needs 3 confirmations
  const delivered = await done(back.id, "delivered");
  assert.ok(delivered.sourceTx && delivered.deliveryTx);
  v = await view();
  assert.equal(v.chains[BSC_TESTNET.chainId].assets.tARITHM.balance, parseEther("25").toString());
  assert.equal(v.chains[ARITHMOS.chainId].assets.tARITHM.balance, parseEther("75").toString());

  // The source transaction on BSC carries the post-quantum verification event.
  const receipt = await b.provider.getTransactionReceipt(delivered.sourceTx);
  const verified = receipt.logs.map((log) => { try { return remote.interface.parseLog(log); } catch { return null; } }).find((e) => e?.name === "PostQuantumVerified");
  assert.equal(verified.args.account.toLowerCase(), account65);

  // Withdraw 5 tARITHM on BSC to a wallet, signed with ML-DSA-65.
  const holder = Wallet.createRandom().address;
  await done((await (await onBsc({ kind: "withdraw", amount: parseEther("5"), recipient: holder })).json()).action.id);
  const token = new Contract(cfg.token, ["function balanceOf(address) view returns (uint256)"], b.provider);
  assert.equal(await token.balanceOf(holder), parseEther("5"));
});
