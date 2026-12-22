// End-to-end check of the live testnet bridge from a terminal, without the page or a wallet:
// makes a throwaway ML-DSA-87 Ledger, claims tARITHM on Arithmos and tETH on Hegota, bridges each coin
// away from its home chain and part of it back, and prints every transaction with its explorer link.
//
//   node scripts/try.mjs
//
// BRIDGE_SERVICE_URL changes the service (default https://testnet-bridge.arithmos.fun).
import { randomBytes } from "node:crypto";
import { hexlify, parseEther } from "ethers";
import { ARITHMOS, HEGOTA, ASSETS, KIND } from "../config.mjs";
import { accountOf, actionHash } from "../lib.mjs";
import { createEncryptedCredential, decodePublicKey, signActionHash } from "../lib-ml-dsa-credential.mjs";

const SERVICE = (process.env.BRIDGE_SERVICE_URL || "https://testnet-bridge.arithmos.fun").replace(/\/+$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(`${SERVICE}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
    if ((response.status === 502 || response.status === 503) && attempt < 30) { await sleep(3000); continue; }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${path}: ${data.error || response.status}`);
    return data;
  }
}

const chains = { [ARITHMOS.chainId]: ARITHMOS, [HEGOTA.chainId]: HEGOTA };
const link = (chainId, hash) => chains[chainId].explorerTx(hash);

async function main() {
  const config = await api("/api/config");
  if (!config.configured) throw new Error("The bridge is still in setup mode.");
  const status = await api("/api/status");
  console.log(`Relayer gas: ${status.relayerGas[HEGOTA.chainId]} ETH on Hegotá, ${status.relayerGas[ARITHMOS.chainId]} tARITHM on Arithmos`);

  const password = hexlify(randomBytes(16));
  const credential = await createEncryptedCredential(password);
  const publicKey = hexlify(decodePublicKey(credential));
  const account = accountOf(publicKey).toLowerCase();
  console.log(`Throwaway Ledger: ${accountOf(publicKey)}\n`);

  async function act(kind, chainId, symbol, amount, extra = {}) {
    const asset = ASSETS.find((a) => a.symbol === symbol);
    const { chains: view } = await api(`/api/account?id=${account}`);
    const nonce = view[chainId].nonce;
    const peerChainId = kind === "bridge" ? (chainId === ARITHMOS.chainId ? HEGOTA.chainId : ARITHMOS.chainId) : 0;
    const peerAccount = kind === "bridge" ? account : undefined;
    const hash = actionHash({ chainId, bridge: config.bridges[chainId], account, nonce, kind: kind === "bridge" ? KIND.out : KIND[kind], asset: asset.id, amount, peerChainId, peerAccount, ...extra });
    const signature = await signActionHash(password, credential, hash);
    const { action } = await api("/api/action", { publicKey, signature, action: { kind, chainId, asset: symbol, amount: amount.toString(), nonce } });
    const label = `${kind} ${symbol}`;
    process.stdout.write(`${label.padEnd(16)} sent`);
    const goal = kind === "bridge" ? "delivered" : "done";
    for (let i = 0; i < 200; i += 1) {
      await sleep(3000);
      const { action: r } = await api(`/api/actions?id=${action.id}`);
      if (r.state === "failed") throw new Error(`\n${label} failed: ${r.error}`);
      if (r.state === goal) {
        process.stdout.write(` → ${r.state}\n  ${chains[chainId].name}: ${link(chainId, r.sourceTx)}\n`);
        if (r.deliveryTx) process.stdout.write(`  ${chains[r.peerChainId].name}: ${link(r.peerChainId, r.deliveryTx)}\n`);
        return r;
      }
      process.stdout.write(".");
    }
    throw new Error(`\n${label} is taking too long; check ${SERVICE}/api/actions?id=${action.id}`);
  }

  console.log("tARITHM: Arithmos → Hegotá → Arithmos");
  await act("claim", ARITHMOS.chainId, "tARITHM", parseEther("100"));
  await act("bridge", ARITHMOS.chainId, "tARITHM", parseEther("20"));
  await act("bridge", HEGOTA.chainId, "tARITHM", parseEther("10"));
  console.log("\ntETH: Hegotá → Arithmos → Hegotá");
  await act("claim", HEGOTA.chainId, "tETH", parseEther("0.05"));
  await act("bridge", HEGOTA.chainId, "tETH", parseEther("0.02"));
  await act("bridge", ARITHMOS.chainId, "tETH", parseEther("0.01"));

  const { chains: view } = await api(`/api/account?id=${account}`);
  const bal = (chainId, symbol) => Number(BigInt(view[chainId].assets[symbol].balance) / 10n ** 15n) / 1000;
  console.log(`\nBalances: tARITHM ${bal(ARITHMOS.chainId, "tARITHM")} on Arithmos, ${bal(HEGOTA.chainId, "tARITHM")} on Hegotá; `
    + `tETH ${bal(HEGOTA.chainId, "tETH")} on Hegotá, ${bal(ARITHMOS.chainId, "tETH")} on Arithmos`);
  console.log("Expected: tARITHM 90 and 10, tETH 0.04 and 0.01.");
  console.log("All good.");
}

main().catch((error) => { console.error(`\n${error.message}`); process.exit(1); });
