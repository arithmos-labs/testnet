// End-to-end check of the live testnet bridge from a terminal, without the page or a wallet. It makes a throwaway
// Ledger, pays 30 tARITHM into it on the hub from the deployer key (deposit, so no claim or security check is
// needed), then bridges through every route and prints each transaction with its explorer link:
//
//   Arithmos → BNB Smart Chain      the hub locks the coins for the BNB spoke, the spoke mints them
//   BNB Smart Chain → Hegotá        signed with ML-DSA-65 and verified on-chain (the first BNB action also links
//                                   the Ledger's ML-DSA-65 key), then forwarded through the hub
//   Hegotá → Arithmos               signed with ML-DSA-87, back to the hub
//
//   node scripts/try.mjs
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
const CHAINS = { [ARITHMOS.chainId]: ARITHMOS, [HEGOTA.chainId]: HEGOTA, [BSC_TESTNET.chainId]: BSC_TESTNET };
const TARITHM = ASSETS.find((a) => a.symbol === "tARITHM");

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

async function main() {
  const config = await api("/api/config");
  if (!config.configured) throw new Error("The bridge is still in setup mode.");
  const status = await api("/api/status");
  console.log(`Relayer gas: ${Object.entries(status.relayerGas).map(([id, v]) => `${v} ${CHAINS[id].native.symbol} on ${CHAINS[id].name}`).join(", ")}`);

  const password = hexlify(randomBytes(16));
  const credential = await createEncryptedCredential(password);
  const publicKey = hexlify(decodePublicKey(credential));
  const account = accountOf(publicKey).toLowerCase();
  console.log(`Throwaway Ledger: ${accountOf(publicKey)} (the same address on every chain)\n`);

  // 30 tARITHM into the throwaway Ledger on the hub, paid by the deployer.
  const a = new JsonRpcProvider(ARITHMOS.rpcUrl, ARITHMOS.chainId, { staticNetwork: true });
  const deployer = (await loadDeployer()).connect(a);
  const hub = hubAt(config.bridges[ARITHMOS.chainId], deployer);
  const amount = parseEther("30");
  const data = hub.interface.encodeFunctionData("deposit", [account, TARITHM.id, amount]);
  const gasLimit = await gasLimitFor(a, { from: deployer.address, to: hub.target, data, value: amount }, 200_000n);
  const sent = await deployer.sendTransaction({ to: hub.target, data, value: amount, gasLimit, ...(await feesFor(a)) });
  if ((await waitReceipt(a, sent.hash)).status !== 1) throw new Error(`Deposit ${sent.hash} reverted.`);
  console.log(`deposit 30 tARITHM on ${ARITHMOS.name}\n  ${ARITHMOS.explorerTx(sent.hash)}`);

  async function bridge(fromId, toId, value) {
    const from = CHAINS[fromId], to = CHAINS[toId];
    const { chains: view } = await api(`/api/account?id=${account}`);
    const nonce = view[fromId].nonce;
    const hash = actionHash({ chainId: fromId, bridge: config.bridges[fromId], account, nonce, kind: KIND.out, asset: TARITHM.id, amount: value, peerChainId: toId, peerAccount: account });
    let signature, link;
    if (from.pq) {
      const signed = await signActionHash65(password, credential, hash);
      signature = signed.signature;
      const lh = linkHash({ chainId: fromId, bridge: config.bridges[fromId], account, publicKey65: signed.publicKey });
      link = { publicKey65: signed.publicKey, signature: await signActionHash(password, credential, lh) };
    } else {
      signature = await signActionHash(password, credential, hash);
    }
    const { action } = await api("/api/action", { publicKey, signature, link, action: { kind: "bridge", chainId: fromId, asset: "tARITHM", amount: value.toString(), nonce, peerChainId: toId, peerAccount: account } });
    process.stdout.write(`bridge ${formatEther(value)} tARITHM ${from.name} → ${to.name} sent`);
    for (let i = 0; i < 200; i += 1) {
      await sleep(3000);
      const { action: r } = await api(`/api/actions?id=${action.id}`);
      if (r.state === "failed") throw new Error(`\nfailed: ${r.error}`);
      if (r.state === "delivered") {
        process.stdout.write(" → delivered\n");
        if (r.linkTx) console.log(`  key link on ${from.name}: ${from.explorerTx(r.linkTx)}`);
        console.log(`  ${from.name}: ${from.explorerTx(r.sourceTx)}`);
        if (r.forwardTx) console.log(`  through the hub on ${ARITHMOS.name}: ${ARITHMOS.explorerTx(r.forwardTx)}`);
        if (r.deliveryTx) console.log(`  ${to.name}: ${to.explorerTx(r.deliveryTx)}`);
        return r;
      }
      process.stdout.write(".");
    }
    throw new Error(`\ntaking too long; check ${SERVICE}/api/actions?id=${action.id}`);
  }

  await bridge(ARITHMOS.chainId, BSC_TESTNET.chainId, parseEther("10"));
  await bridge(BSC_TESTNET.chainId, HEGOTA.chainId, parseEther("4"));
  await bridge(HEGOTA.chainId, ARITHMOS.chainId, parseEther("1"));

  const { chains: view } = await api(`/api/account?id=${account}`);
  const bal = (id) => formatEther(view[id].assets.tARITHM.balance);
  console.log(`\nBalances: ${bal(ARITHMOS.chainId)} on Arithmos, ${bal(BSC_TESTNET.chainId)} on BNB Smart Chain, ${bal(HEGOTA.chainId)} on Hegotá`);
  console.log("Expected: 21, 6 and 3.");
  console.log("All good.");
}

main().catch((error) => { console.error(`\n${error.shortMessage || error.message}`); process.exit(1); });
