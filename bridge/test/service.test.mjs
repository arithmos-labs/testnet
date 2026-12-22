import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import ganache from "ganache";
import { Contract, JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, getCreateAddress, hexlify, parseEther } from "ethers";

process.env.BRIDGE_HEGOTA_RPC_URL = "http://127.0.0.1:18645";
process.env.BRIDGE_ARITHMOS_RPC_URL = "http://127.0.0.1:18646";
const { ARITHMOS, HEGOTA, ASSETS, KIND } = await import("../config.mjs");
const { bridgeArgs, deployContract, actionHash, accountOf } = await import("../lib.mjs");
const { createEncryptedCredential, signActionHash, decodePublicKey } = await import("../lib-ml-dsa-credential.mjs");
const { startService } = await import("../service/server.mjs");

const KEYS = Array.from({ length: 3 }, (_, i) => `0x${(i + 11).toString(16).padStart(64, "0")}`);
const id = (symbol) => ASSETS.find((a) => a.symbol === symbol).id;
async function chain(chainId, port) {
  const server = ganache.server({ logging: { quiet: true }, chain: { chainId, hardfork: "london" }, wallet: { accounts: KEYS.map((secretKey) => ({ secretKey, balance: `0x${parseEther("1000").toString(16)}` })) } });
  await server.listen(port);
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
  return { server, provider, wallet: (i) => new Wallet(KEYS[i], provider) };
}
const until = async (check, ms = 40_000) => {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error("timed out " + JSON.stringify(globalThis.__last)); await new Promise((r) => setTimeout(r, 250)); }
};

test("walletless actions: claims, a bridge both ways, a withdrawal, and refusals", async (t) => {
  const h = await chain(HEGOTA.chainId, 18645);
  const a = await chain(ARITHMOS.chainId, 18646);
  const dataDir = await mkdtemp(path.join(tmpdir(), "ledger-bridge-"));
  const setup = await startService({ port: 18647, host: "127.0.0.1", dataDir, bridges: {}, tusd: null });
  const status = await (await fetch("http://127.0.0.1:18647/api/status")).json();
  setup.close();
  assert.equal(status.configured, false);

  const deployer = h.wallet(0);
  const nonce = await h.provider.getTransactionCount(deployer.address);
  const tusd = await deployContract("TestUSD", deployer, [getCreateAddress({ from: deployer.address, nonce: nonce + 1 })]);
  const hb = await deployContract("TestnetLedgerBridge", deployer, bridgeArgs(HEGOTA.chainId, status.attestors, tusd.target));
  const ab = await deployContract("TestnetLedgerBridge", a.wallet(0), bridgeArgs(ARITHMOS.chainId, status.attestors, tusd.target));
  await (await hb.fundPool(id("tETH"), parseEther("1"), { value: parseEther("1") })).wait();
  await (await ab.connect(a.wallet(0)).fundPool(id("tARITHM"), parseEther("500"), { value: parseEther("500") })).wait();
  await (await h.wallet(1).sendTransaction({ to: status.relayer, value: parseEther("5") })).wait();
  await (await a.wallet(1).sendTransaction({ to: status.relayer, value: parseEther("5") })).wait();

  const service = await startService({ port: 18648, host: "127.0.0.1", dataDir, tusd: tusd.target, bridges: { [ARITHMOS.chainId]: ab.target, [HEGOTA.chainId]: hb.target } });
  t.after(async () => { service.close(); await h.server.close(); await a.server.close(); });
  const api = (p, body) => fetch(`http://127.0.0.1:18648${p}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);

  const password = "testnet-password";
  const credential = await createEncryptedCredential(password);
  const publicKey = hexlify(decodePublicKey(credential));
  const account = accountOf(publicKey).toLowerCase();
  const bridges = { [HEGOTA.chainId]: hb.target, [ARITHMOS.chainId]: ab.target };
  async function act({ kind, chainId, asset, amount, peerAccount, recipient, nonceOverride, signWith = credential }) {
    const view = await (await api(`/api/account?id=${account}`)).json();
    const n = nonceOverride ?? Number(view.chains[chainId].nonce);
    const kindCode = kind === "bridge" ? KIND.out : KIND[kind];
    const peerChainId = kind === "bridge" ? (chainId === HEGOTA.chainId ? ARITHMOS.chainId : HEGOTA.chainId) : 0;
    const hash = actionHash({ chainId, bridge: bridges[chainId], account, nonce: n, kind: kindCode, asset: id(asset), amount, peerChainId, peerAccount: kind === "bridge" ? (peerAccount || account) : kind === "transfer" ? peerAccount : ZeroAddress, recipient: recipient || ZeroAddress });
    const signature = await signActionHash(password, signWith, hash);
    return api("/api/action", { publicKey, signature, action: { kind, chainId, asset, amount: amount.toString(), nonce: n, peerAccount, recipient } });
  }
  const done = (actionId, state = "done") => until(async () => {
    const { action } = await (await api(`/api/actions?id=${actionId}`)).json(); globalThis.__last = action;
    if (action?.state === "failed") throw new Error(action.error);
    return action?.state === state ? action : null;
  });

  // Claim tETH on Hegotá.
  let response = await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tETH", amount: parseEther("0.05") });
  assert.equal(response.status, 202);
  const claim = (await response.json()).action;
  await done(claim.id);
  // A second claim within 24 hours, a claim on the wrong chain, and a wrong amount are refused.
  assert.equal((await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tETH", amount: parseEther("0.05") })).status, 429);
  assert.equal((await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tARITHM", amount: parseEther("100") })).status, 400);
  assert.equal((await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("5") })).status, 400);
  // A signature from another key, or for another nonce, is refused.
  const otherKey = await createEncryptedCredential(password);
  assert.equal((await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("1000"), signWith: otherKey })).status, 401);
  assert.equal((await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("1000"), nonceOverride: 7 })).status, 409);

  // Claim tUSD, then bridge 400 tUSD to Arithmos.
  await done((await (await act({ kind: "claim", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("1000") })).json()).action.id);
  response = await act({ kind: "bridge", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("400") });
  assert.equal(response.status, 202);
  const out = (await response.json()).action;
  // While it is in flight, the next action on Hegotá waits.
  assert.equal((await act({ kind: "bridge", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("1") })).status, 409);
  await until(async () => { const r = await (await api(`/api/actions?id=${out.id}`)).json(); return r.action.state === "confirmed" || r.action.state === "delivering" || r.action.state === "delivered"; });
  await h.provider.send("evm_mine", []);
  const delivered = await done(out.id, "delivered");
  assert.ok(delivered.sourceTx && delivered.deliveryTx);
  let view = await (await api(`/api/account?id=${account}`)).json();
  assert.equal(view.chains[ARITHMOS.chainId].assets.tUSD.balance, parseEther("400").toString());
  assert.equal(view.chains[HEGOTA.chainId].assets.tUSD.balance, parseEther("600").toString());

  // Claim tARITHM on Arithmos and bring 20 to Hegotá (Arithmos needs 1 confirmation).
  await done((await (await act({ kind: "claim", chainId: ARITHMOS.chainId, asset: "tARITHM", amount: parseEther("100") })).json()).action.id);
  const arOut = (await (await act({ kind: "bridge", chainId: ARITHMOS.chainId, asset: "tARITHM", amount: parseEther("20") })).json()).action;
  await done(arOut.id, "delivered");
  view = await (await api(`/api/account?id=${account}`)).json();
  assert.equal(view.chains[HEGOTA.chainId].assets.tARITHM.balance, parseEther("20").toString());
  // On Hegotá tARITHM is an ERC-20; sending it to a wallet moves the token there.
  const cfg = await (await api("/api/config")).json();
  assert.ok(cfg.tokens[HEGOTA.chainId].tARITHM);
  const holder = Wallet.createRandom().address;
  await done((await (await act({ kind: "withdraw", chainId: HEGOTA.chainId, asset: "tARITHM", amount: parseEther("5"), recipient: holder })).json()).action.id);
  const tArithm = new Contract(cfg.tokens[HEGOTA.chainId].tARITHM, ["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)"], h.provider);
  assert.equal(await tArithm.balanceOf(holder), parseEther("5"));
  assert.equal(await tArithm.symbol(), "tARITHM");

  // Withdraw tETH to a wallet on Hegotá; more than the balance is refused.
  const to = Wallet.createRandom().address;
  assert.equal((await act({ kind: "withdraw", chainId: HEGOTA.chainId, asset: "tETH", amount: parseEther("1"), recipient: to })).status, 400);
  await done((await (await act({ kind: "withdraw", chainId: HEGOTA.chainId, asset: "tETH", amount: parseEther("0.03"), recipient: to })).json()).action.id);
  assert.equal(await h.provider.getBalance(to), parseEther("0.03"));

  // Send tUSD to another Ledger on Hegotá; the receiver sees it as incoming, and becomes a known Ledger.
  const otherLedger = accountOf(hexlify(decodePublicKey(otherKey))).toLowerCase();
  assert.equal((await (await api(`/api/ledger?id=${otherLedger}`)).json()).known, false);
  assert.equal((await act({ kind: "transfer", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("1"), peerAccount: account })).status, 400);
  const sentResponse = await (await act({ kind: "transfer", chainId: HEGOTA.chainId, asset: "tUSD", amount: parseEther("100"), peerAccount: otherLedger })).json();
  assert.ok(sentResponse.action, sentResponse.error);
  const sent = sentResponse.action;
  await done(sent.id);
  const theirs = await (await api(`/api/account?id=${otherLedger}`)).json();
  assert.equal(theirs.chains[HEGOTA.chainId].assets.tUSD.balance, parseEther("100").toString());
  assert.equal((await (await api(`/api/ledger?id=${otherLedger}`)).json()).known, true);
  assert.equal((await (await api(`/api/actions?account=${otherLedger}`)).json()).actions[0].id, sent.id);

  const history = await (await api(`/api/actions?account=${account}`)).json();
  assert.equal(history.actions.length, 8);
  const feed = await (await api("/api/bridges")).json();
  assert.match(await (await api("/bridges")).text(), /Recent bridges/);
  assert.ok(feed.total >= 1 && feed.bridges.every((r) => r.kind === "bridge" && r.ip === undefined));
  const st = await (await api("/api/status")).json();
  assert.equal(st.pools[HEGOTA.chainId].tETH, "0.95");
});
