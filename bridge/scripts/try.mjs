// End-to-end check of the live testnet bridge from a terminal, through the same API and signatures the page uses.
//
//   node scripts/try.mjs
//
// 1. The page: every file it loads answers, /api/config lists three chains and four coins, /bsc redirects home.
// 2. A throwaway Ledger gets 60 tARITHM on the hub from the deployer key (deposit, so no claim or security check).
// 3. Every route, both ways, three bridges each (18 in total), each followed to delivery:
//      Arithmos → BNB, Arithmos → Hegotá, BNB → Hegotá, Hegotá → BNB, BNB → Arithmos, Hegotá → Arithmos
//    BNB actions are signed with ML-DSA-65 and verified on-chain (the first one links the Ledger's key); bridges
//    between BNB and Hegotá pass the hub.
// 4. A send to a second Ledger on each chain.
// 5. Final balances of both Ledgers on every chain, and the bridges listed on /api/bridges.
//
// BRIDGE_SERVICE_URL changes the service (default https://testnet-bridge.arithmos.fun). The deployer key is read
// from BRIDGE_DEPLOYER_KEY_FILE (default ~/arithmos-keys/hegota-testnet-deployer.json) and never printed.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JsonRpcProvider, Wallet, formatEther, hexlify, parseEther } from "ethers";
import { ARITHMOS, ASSETS, BSC_TESTNET, HEGOTA, KIND } from "../config.mjs";
import { accountOf, actionHash, feesFor, gasLimitFor, hubAt, linkHash, waitReceipt } from "../lib.mjs";
import { createEncryptedCredential, decodePublicKey, signActionHash } from "../lib-ml-dsa-credential.mjs";
import { signActionHash65 } from "../lib-ml-dsa-65.mjs";

const SERVICE = (process.env.BRIDGE_SERVICE_URL || "https://testnet-bridge.arithmos.fun").replace(/\/+$/, "");
const KEY_FILE = process.env.BRIDGE_DEPLOYER_KEY_FILE || path.join(os.homedir(), "arithmos-keys", "hegota-testnet-deployer.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const A = ARITHMOS, H = HEGOTA, B = BSC_TESTNET;
const CHAINS = { [A.chainId]: A, [H.chainId]: H, [B.chainId]: B };
const TARITHM = ASSETS.find((a) => a.symbol === "tARITHM");
const short = (id) => ({ [A.chainId]: "Arithmos", [H.chainId]: "Hegotá", [B.chainId]: "BNB" }[id]);
let checks = 0;
const ok = (cond, what) => { if (!cond) throw new Error(`Check failed: ${what}`); checks += 1; };

async function api(p, body) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${SERVICE}${p}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
    if ((response.status === 502 || response.status === 503) && attempt < 30) { await sleep(3000); continue; }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${p}: ${data.error || response.status}`);
    return data;
  }
}

function findKey(value) {
  if (typeof value === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(value)) return value.startsWith("0x") ? value : `0x${value}`;
  if (value && typeof value === "object") {
    for (const [name, inner] of Object.entries(value)) {
      if (/private/i.test(name) && typeof inner === "string") { const key = findKey(inner); if (key) return key; }
    }
    for (const inner of Object.values(value)) { const key = findKey(inner); if (key) return key; }
  }
  return null;
}
async function loadDeployer() {
  const raw = (await readFile(KEY_FILE, "utf8")).trim();
  let key = null;
  try { key = findKey(JSON.parse(raw)); } catch { key = findKey(raw); }
  if (!key) throw new Error(`No private key found in ${KEY_FILE}.`);
  return new Wallet(key);
}

async function newLedger() {
  const password = hexlify(randomBytes(16));
  const credential = await createEncryptedCredential(password);
  const publicKey = hexlify(decodePublicKey(credential));
  return { password, credential, publicKey, address: accountOf(publicKey), account: accountOf(publicKey).toLowerCase() };
}

async function checkPage() {
  console.log("Page");
  for (const p of ["/", "/bridges", "/app.js", "/bridges.js", "/styles.css", "/ml-dsa-65.js", "/vendor/ethers.umd.min.js"]) {
    const response = await fetch(`${SERVICE}${p}`);
    ok(response.status === 200, `${p} answers 200 (got ${response.status})`);
  }
  const bsc = await fetch(`${SERVICE}/bsc`, { redirect: "manual" });
  ok(bsc.status === 301, "/bsc redirects to the bridge");
  const config = await api("/api/config");
  ok(config.configured, "the bridge is configured");
  ok(config.chains.length === 3 && config.hub === A.chainId, "three chains with Arithmos Testnet as the hub");
  ok(config.assets.map((a) => a.symbol).join() === ASSETS.map((a) => a.symbol).join(), "four coins");
  const status = await api("/api/status");
  ok(status.running, "the engine is running");
  ok(Object.values(status.reserves).every((v) => Number(v) > 0), "every reserve is filled");
  console.log(`  ${checks} checks passed. Relayer gas: ${Object.entries(status.relayerGas).map(([id, v]) => `${Number(v).toFixed(4)} ${CHAINS[id].native.symbol}`).join(", ")}`);
  console.log(`  Reserves: ${Object.entries(status.reserves).map(([s, v]) => `${Number(v).toLocaleString("en-US")} ${s}`).join(", ")}\n`);
  return config;
}

async function main() {
  const config = await checkPage();
  const me = await newLedger(), friend = await newLedger();
  console.log(`Throwaway Ledger ${me.address} (the same address on every chain)`);
  console.log(`Second Ledger    ${friend.address}\n`);

  // 60 tARITHM into the throwaway Ledger on the hub, paid by the deployer.
  const provider = new JsonRpcProvider(A.rpcUrl, A.chainId, { staticNetwork: true });
  const deployer = (await loadDeployer()).connect(provider);
  const hub = hubAt(config.bridges[A.chainId], deployer);
  const amount = parseEther("60");
  const data = hub.interface.encodeFunctionData("deposit", [me.account, TARITHM.id, amount]);
  const gasLimit = await gasLimitFor(provider, { from: deployer.address, to: hub.target, data, value: amount }, 200_000n);
  const sent = await deployer.sendTransaction({ to: hub.target, data, value: amount, gasLimit, ...(await feesFor(provider)) });
  if ((await waitReceipt(provider, sent.hash)).status !== 1) throw new Error(`Deposit ${sent.hash} reverted.`);
  console.log(`Deposit 60 tARITHM on Arithmos: ${A.explorerTx(sent.hash)}\n`);

  // The same action, hash and signatures the page builds (web/app.js signAndSend).
  async function act(kind, fromId, value, { toId = 0, peerAccount } = {}) {
    const from = CHAINS[fromId];
    const { chains: view } = await api(`/api/account?id=${me.account}`);
    const nonce = view[fromId].nonce;
    const peer = kind === "bridge" ? (peerAccount || me.account) : peerAccount;
    const hash = actionHash({ chainId: fromId, bridge: config.bridges[fromId], account: me.account, nonce, kind: kind === "bridge" ? KIND.out : KIND[kind], asset: TARITHM.id, amount: value, peerChainId: kind === "bridge" ? toId : 0, peerAccount: peer });
    let signature, link;
    if (from.pq) {
      const signed = await signActionHash65(me.password, me.credential, hash);
      signature = signed.signature;
      const lh = linkHash({ chainId: fromId, bridge: config.bridges[fromId], account: me.account, publicKey65: signed.publicKey });
      link = { publicKey65: signed.publicKey, signature: await signActionHash(me.password, me.credential, lh) };
    } else {
      signature = await signActionHash(me.password, me.credential, hash);
    }
    const { action } = await api("/api/action", { publicKey: me.publicKey, signature, link, action: { kind, chainId: fromId, asset: "tARITHM", amount: value.toString(), nonce, peerChainId: kind === "bridge" ? toId : undefined, peerAccount: peer } });
    const goal = kind === "bridge" ? "delivered" : "done";
    const started = Date.now();
    for (let i = 0; i < 300; i += 1) {
      await sleep(2500);
      const { action: r } = await api(`/api/actions?id=${action.id}`);
      if (r.state === "failed") throw new Error(`${kind} from ${from.name} failed: ${r.error}`);
      if (r.state === goal) return { ...r, seconds: Math.round((Date.now() - started) / 1000) };
    }
    throw new Error(`taking too long; check ${SERVICE}/api/actions?id=${action.id}`);
  }

  // Every route both ways, three bridges each. The amounts leave 3 tARITHM on each spoke for the sends at the end.
  const routes = [[A, B, "2"], [A, H, "2"], [B, H, "1"], [H, B, "1"], [B, A, "1"], [H, A, "1"]];
  const ids = [];
  for (const [from, to, each] of routes) {
    console.log(`${short(from.chainId)} → ${short(to.chainId)}`);
    for (let n = 1; n <= 3; n += 1) {
      const r = await act("bridge", from.chainId, parseEther(each), { toId: to.chainId });
      ids.push(r.id);
      console.log(`  ${n}. ${each} tARITHM delivered in ${r.seconds}s${r.linkTx ? " (ML-DSA-65 key linked first)" : ""}`);
      if (r.linkTx) console.log(`     key link  ${from.explorerTx(r.linkTx)}`);
      console.log(`     ${short(from.chainId).padEnd(9)} ${from.explorerTx(r.sourceTx)}`);
      if (r.forwardTx) console.log(`     via hub   ${A.explorerTx(r.forwardTx)}`);
      console.log(`     ${short(to.chainId).padEnd(9)} ${to.explorerTx(r.deliveryTx)}`);
    }
  }

  console.log("\nSend 1 tARITHM to the second Ledger on each chain");
  for (const c of [A, H, B]) {
    const r = await act("transfer", c.chainId, parseEther("1"), { peerAccount: friend.account });
    console.log(`  ${short(c.chainId).padEnd(9)} done in ${r.seconds}s  ${c.explorerTx(r.sourceTx)}`);
  }

  const mine = (await api(`/api/account?id=${me.account}`)).chains;
  const theirs = (await api(`/api/account?id=${friend.account}`)).chains;
  const bal = (v, id) => formatEther(v[id].assets.tARITHM.balance);
  console.log("\nBalances   Arithmos  Hegotá  BNB");
  console.log(`  yours    ${bal(mine, A.chainId).padEnd(9)} ${bal(mine, H.chainId).padEnd(7)} ${bal(mine, B.chainId)}`);
  console.log(`  second   ${bal(theirs, A.chainId).padEnd(9)} ${bal(theirs, H.chainId).padEnd(7)} ${bal(theirs, B.chainId)}`);
  ok(bal(mine, A.chainId) === "53.0" && bal(mine, H.chainId) === "2.0" && bal(mine, B.chainId) === "2.0", "your balances are 53, 2 and 2");
  ok([A, H, B].every((c) => bal(theirs, c.chainId) === "1.0"), "the second Ledger has 1 on each chain");
  const { bridges } = await api("/api/bridges");
  ok(ids.slice(-3).every((id) => bridges.some((b) => b.id === id)), "the latest bridges are listed on /bridges");
  console.log(`\n18 bridges, 3 sends and ${checks} checks passed. All good.`);
}

main().catch((error) => { console.error(`\n${error.shortMessage || error.message}`); process.exit(1); });
