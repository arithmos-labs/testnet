// End to end on three local chains: the hub (Arithmos Testnet, 7777001), an ML-DSA-87 spoke (Hegotá, 705632405) and
// the ML-DSA-65 spoke (BNB Smart Chain testnet, 97). One Ledger claims on the hub, bridges to each spoke, between the
// two spokes through the hub, and back, and every rule of the hub holds. 0x71 on the BNB chain holds a stand-in for
// the BEP-736 precompile that accepts only inputs a real ML-DSA-65 verifier (noble, FIPS 204) accepted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ganache from "ganache";
import solc from "solc";
import { Contract, JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, keccak256, parseEther, hexlify } from "ethers";

process.env.BRIDGE_ARITHMOS_RPC_URL = "http://127.0.0.1:18946";
process.env.BRIDGE_HEGOTA_RPC_URL = "http://127.0.0.1:18947";
process.env.BRIDGE_BSC_RPC_URL = "http://127.0.0.1:18948";
const { ARITHMOS, HEGOTA, BSC_TESTNET, ASSETS, KIND } = await import("../config.mjs");
const { actionHash, accountOf, addPeerOpId, linkHash, deployContract, hubArgs, opTuple, pqSpokeArgs, signOp, spokeArgs, TOKEN_ABI } = await import("../lib.mjs");
const { createEncryptedCredential, signActionHash, decodePublicKey } = await import("../lib-ml-dsa-credential.mjs");
const { precompileInput, signActionHash65 } = await import("../lib-ml-dsa-65.mjs");
const { startService } = await import("../service/server.mjs");

const KEYS = Array.from({ length: 3 }, (_, i) => `0x${(i + 51).toString(16).padStart(64, "0")}`);
const A = Object.fromEntries(ASSETS.map((a) => [a.symbol, a.id]));
async function chain(chainId, port) {
  const server = ganache.server({ logging: { quiet: true }, miner: { blockTime: 1 }, chain: { chainId, hardfork: "london" }, wallet: { accounts: KEYS.map((secretKey) => ({ secretKey, balance: `0x${parseEther("100000").toString(16)}` })) } });
  await server.listen(port);
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
  return { server, provider, wallet: (i) => new Wallet(KEYS[i], provider) };
}
const until = async (check, ms = 120_000) => {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error(`timed out ${JSON.stringify(globalThis.__last)}`); await new Promise((r) => setTimeout(r, 300)); }
};
function standIn() {
  const source = "// SPDX-License-Identifier: MIT\npragma solidity ^0.8.24;\ncontract StandIn { mapping(bytes32 => bool) private valid; function allow(bytes32 h) external { valid[h] = true; } fallback(bytes calldata input) external returns (bytes memory) { return abi.encode(valid[keccak256(input)] ? uint256(1) : uint256(0)); } }";
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "s.sol": { content: source } }, settings: { evmVersion: "london", outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } } } })));
  return `0x${out.contracts["s.sol"].StandIn.evm.deployedBytecode.object}`;
}
const reverts = (contract, promise, name) => assert.rejects(promise, (error) => {
  const raw = error.data ?? error.info?.error?.data;
  const data = typeof raw === "string" ? raw : raw?.result;
  assert.equal(error.revert?.name ?? contract.interface.parseError(data)?.name, name);
  return true;
});

test("hub and spokes: claims, bridges to and between spokes, withdrawals, and the hub's rules", async (t) => {
  const a = await chain(ARITHMOS.chainId, 18946);
  const h = await chain(HEGOTA.chainId, 18947);
  const b = await chain(BSC_TESTNET.chainId, 18948);
  const dataDir = await mkdtemp(path.join(tmpdir(), "ledger-hub-"));
  const setup = await startService({ port: 18949, host: "127.0.0.1", dataDir, bridges: {} });
  const status = await (await fetch("http://127.0.0.1:18949/api/status")).json();
  setup.close();
  assert.equal(status.configured, false);

  await b.provider.send("evm_setAccountCode", [BSC_TESTNET.mlDsa65Verifier, standIn()]);
  const standInContract = new Contract(BSC_TESTNET.mlDsa65Verifier, ["function allow(bytes32)"], b.wallet(2));
  const hub = await deployContract("TestnetLedgerHub", a.wallet(0), hubArgs(status.attestors, [HEGOTA.chainId, BSC_TESTNET.chainId], "10000000"));
  const hegota = await deployContract("TestnetLedgerSpoke", h.wallet(0), spokeArgs(status.attestors));
  const bsc = await deployContract("PqLedgerSpoke", b.wallet(0), pqSpokeArgs(status.attestors));
  await (await hub.fundPool(A.tARITHM, parseEther("5000"), { value: parseEther("5000") })).wait();
  for (const c of [a, h, b]) await (await c.wallet(1).sendTransaction({ to: status.relayer, value: parseEther("50") })).wait();

  // Reserves: 10,000,000 of each reserve token created and held by the hub.
  for (const symbol of ["tArithmETH", "tArithmBNB", "tArithmUSDC"]) {
    assert.equal(await hub.pool(A[symbol]), parseEther("10000000"));
    const token = new Contract(await hub.tokenOf(A[symbol]), TOKEN_ABI, a.provider);
    assert.equal(await token.symbol(), symbol);
    assert.equal(await token.balanceOf(hub.target), parseEther("10000000"));
  }
  assert.deepEqual([...(await hub.peers())].map(Number), [HEGOTA.chainId, BSC_TESTNET.chainId]);

  const service = await startService({ port: 18950, host: "127.0.0.1", dataDir, bridges: { [ARITHMOS.chainId]: hub.target, [HEGOTA.chainId]: hegota.target, [BSC_TESTNET.chainId]: bsc.target } });
  t.after(async () => { service.close(); await a.server.close(); await h.server.close(); await b.server.close(); });
  const api = (p, body) => fetch(`http://127.0.0.1:18950${p}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const cfg = await (await api("/api/config")).json();
  assert.equal(cfg.configured, true);
  assert.deepEqual(cfg.chains.map((c) => c.chainId), [ARITHMOS.chainId, HEGOTA.chainId, BSC_TESTNET.chainId]);
  assert.equal(cfg.assets.length, 4);

  const password = "testnet-password";
  const credential = await createEncryptedCredential(password);
  const publicKey = hexlify(decodePublicKey(credential));
  const account = accountOf(publicKey).toLowerCase();
  const view = async () => (await api(`/api/account?id=${account}`)).json();
  const bal = async (chainId, symbol) => BigInt((await view()).chains[chainId].assets[symbol].balance);
  const done = (actionId, state) => until(async () => {
    const { action } = await (await api(`/api/actions?id=${actionId}`)).json(); globalThis.__last = action;
    if (action?.state === "failed") throw new Error(action.error);
    return action?.state === state ? action : null;
  });
  const bridges = { [ARITHMOS.chainId]: hub.target, [HEGOTA.chainId]: hegota.target, [BSC_TESTNET.chainId]: bsc.target };
  async function act(chainId, { kind, symbol, amount, peerChainId = 0, peerAccount, recipient, tamper = false, badLink = false }) {
    const onBsc = chainId === BSC_TESTNET.chainId;
    const who = account;
    if (kind === "bridge" && !peerAccount) peerAccount = account; // your own Ledger, as the page does
    const nonce = Number((await view()).chains[chainId].nonce);
    const hash = actionHash({ chainId, bridge: bridges[chainId], account: who, nonce, kind: kind === "bridge" ? KIND.out : KIND[kind], asset: A[symbol], amount, peerChainId, peerAccount: peerAccount || ZeroAddress, recipient: recipient || ZeroAddress });
    let signature, link;
    if (onBsc) {
      const signed = await signActionHash65(password, credential, hash);
      await (await standInContract.allow(keccak256(precompileInput(signed.publicKey, hash, signed.signature)))).wait();
      signature = signed.signature;
      const lh = linkHash({ chainId, bridge: bridges[chainId], account: badLink ? ZeroAddress : account, publicKey65: signed.publicKey });
      link = { publicKey65: signed.publicKey, signature: await signActionHash(password, credential, lh) };
    } else {
      signature = await signActionHash(password, credential, hash);
    }
    return api("/api/action", { publicKey, signature, link, action: { kind, chainId, asset: symbol, amount: (tamper ? amount + 1n : amount).toString(), nonce, peerChainId, peerAccount, recipient } });
  }
  const ok = async (response) => { const body = await response.json(); assert.ok(response.ok, body.error); return body.action; };

  // Claims happen on the hub, from the reserves.
  await done((await ok(await act(ARITHMOS.chainId, { kind: "claim", symbol: "tARITHM", amount: parseEther("100") }))).id, "done");
  await done((await ok(await act(ARITHMOS.chainId, { kind: "claim", symbol: "tArithmUSDC", amount: parseEther("1000") }))).id, "done");
  assert.equal(await bal(ARITHMOS.chainId, "tArithmUSDC"), parseEther("1000"));
  assert.equal((await act(HEGOTA.chainId, { kind: "claim", symbol: "tARITHM", amount: parseEther("100") })).status, 400, "no claims on a spoke");

  // Hub to Hegotá and hub to BNB: the same Ledger address everywhere, your own by default.
  await done((await ok(await act(ARITHMOS.chainId, { kind: "bridge", symbol: "tARITHM", amount: parseEther("30"), peerChainId: HEGOTA.chainId, peerAccount: account }))).id, "delivered");
  assert.equal(await bal(HEGOTA.chainId, "tARITHM"), parseEther("30"));
  await done((await ok(await act(ARITHMOS.chainId, { kind: "bridge", symbol: "tArithmUSDC", amount: parseEther("10"), peerChainId: BSC_TESTNET.chainId }))).id, "delivered");
  assert.equal(await bal(BSC_TESTNET.chainId, "tArithmUSDC"), parseEther("10"));

  // Hegotá to BNB: through the hub, which moves the backing from Hegotá to BNB.
  const across = await ok(await act(HEGOTA.chainId, { kind: "bridge", symbol: "tARITHM", amount: parseEther("5"), peerChainId: BSC_TESTNET.chainId }));
  assert.equal(across.via, ARITHMOS.chainId);
  const acrossDone = await done(across.id, "delivered");
  assert.ok(acrossDone.forwardTx);
  assert.equal(await bal(HEGOTA.chainId, "tARITHM"), parseEther("25"));
  assert.equal(await bal(BSC_TESTNET.chainId, "tARITHM"), parseEther("5"));
  assert.equal(await hub.lockedFor(HEGOTA.chainId, A.tARITHM), parseEther("25"));
  assert.equal(await hub.lockedFor(BSC_TESTNET.chainId, A.tARITHM), parseEther("5"));

  // BNB to Hegotá and BNB to the hub, signed with ML-DSA-65 and verified on-chain; a tampered amount is refused first.
  assert.equal((await act(BSC_TESTNET.chainId, { kind: "bridge", symbol: "tARITHM", amount: parseEther("3"), peerChainId: HEGOTA.chainId, peerAccount: account, tamper: true })).status, 401);
  assert.equal((await act(BSC_TESTNET.chainId, { kind: "bridge", symbol: "tARITHM", amount: parseEther("3"), peerChainId: HEGOTA.chainId, badLink: true })).status, 401, "a link signed for another address is refused");
  assert.equal(await bsc.keyOf(account), ZeroHash, "not linked before the first BNB action");
  const back = await done((await ok(await act(BSC_TESTNET.chainId, { kind: "bridge", symbol: "tARITHM", amount: parseEther("3"), peerChainId: HEGOTA.chainId }))).id, "delivered");
  assert.ok(back.linkTx, "the first BNB action links the ML-DSA-65 key");
  assert.notEqual(await bsc.keyOf(account), ZeroHash);
  assert.equal(back.mldsa, "ML-DSA-65, verified on-chain by BNB Smart Chain");
  const receipt = await b.provider.getTransactionReceipt(back.sourceTx);
  assert.ok(receipt.logs.some((log) => { try { return bsc.interface.parseLog(log)?.name === "PostQuantumVerified"; } catch { return false; } }));
  assert.equal(await bal(HEGOTA.chainId, "tARITHM"), parseEther("28"));
  const second = await done((await ok(await act(BSC_TESTNET.chainId, { kind: "bridge", symbol: "tArithmUSDC", amount: parseEther("4"), peerChainId: ARITHMOS.chainId }))).id, "delivered");
  assert.equal(second.linkTx, undefined, "linked only once");
  assert.equal(await bal(ARITHMOS.chainId, "tArithmUSDC"), parseEther("994"));
  assert.equal(await hub.lockedFor(BSC_TESTNET.chainId, A.tArithmUSDC), parseEther("6"));

  // Withdraw to a wallet: the reserve token on the hub, the bridged token on a spoke.
  const wallet = Wallet.createRandom().address;
  await done((await ok(await act(ARITHMOS.chainId, { kind: "withdraw", symbol: "tArithmUSDC", amount: parseEther("7"), recipient: wallet }))).id, "done");
  const usdc = new Contract(await hub.tokenOf(A.tArithmUSDC), TOKEN_ABI, a.provider);
  assert.equal(await usdc.balanceOf(wallet), parseEther("7"));
  await done((await ok(await act(HEGOTA.chainId, { kind: "withdraw", symbol: "tARITHM", amount: parseEther("2"), recipient: wallet }))).id, "done");
  const hTarithm = new Contract(await hegota.tokenOf(A.tARITHM), TOKEN_ABI, h.provider);
  assert.equal(await hTarithm.balanceOf(wallet), parseEther("2"));

  // The hub's own rules: coins return from a spoke only up to what it locked for that spoke, and a new spoke
  // joins only with 2 of 3 attestor signatures.
  const attestorWallets = service.keys.attestors;
  const sign = (op, n = 2) => Promise.all(attestorWallets.slice(0, n).map((w) => signOp(w, ARITHMOS.chainId, hub.target, op)));
  const tooMuch = { id: keccak256("0x01"), kind: KIND.in, account, asset: A.tARITHM, amount: parseEther("1000"), nonce: 0n, peerChainId: HEGOTA.chainId, peerAccount: account, recipient: ZeroAddress };
  await reverts(hub, hub.execute(opTuple(tooMuch), await sign(tooMuch)), "NotBacked");
  const strangerIn = { ...tooMuch, id: keccak256("0x02"), amount: 1n, peerChainId: 12345 };
  await reverts(hub, hub.execute(opTuple(strangerIn), await sign(strangerIn)), "WrongPeer");
  const addPeer = { id: addPeerOpId(12345), kind: KIND.addPeer, account: ZeroAddress, asset: keccak256("0x00"), amount: 0n, nonce: 0n, peerChainId: 12345, peerAccount: ZeroAddress, recipient: ZeroAddress };
  await reverts(hub, hub.execute(opTuple(addPeer), await sign(addPeer, 1)), "NotEnoughSignatures");
  await (await hub.connect(a.wallet(1)).execute(opTuple(addPeer), await sign(addPeer))).wait();
  assert.equal(await hub.isPeer(12345), true);
  const again = { ...addPeer, id: keccak256("0x03") };
  await reverts(hub, hub.execute(opTuple(again), await sign(again)), "WrongPeer");

  // The public feed lists every bridge.
  const feed = await (await api("/api/bridges")).json();
  assert.equal(feed.total, 5);
  assert.equal(feed.delivered, 5);
});
