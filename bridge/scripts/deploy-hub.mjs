// Deploys the Arithmos Testnet Ledger bridge as a hub with two spokes. Run from the bridge/ folder on the machine
// that holds the deployer key:
//
//   node scripts/deploy-hub.mjs plan      checks the BNB Smart Chain ML-DSA-65 precompile with a real signature, reads
//                                         the attestors and relayer from the running service, and shows what the
//                                         deployer holds and needs on each chain
//   node scripts/deploy-hub.mjs deploy    deploys the hub on Arithmos Testnet (with the tArithmETH, tArithmBNB and
//                                         tArithmUSDC reserves), pays the tARITHM reserve into it, deploys the spokes
//                                         on Hegotá devnet-0 and BNB Smart Chain testnet, and funds the relayer's gas
//                                         on all three chains
//
// The deployer key is read from BRIDGE_DEPLOYER_KEY_FILE (default ~/arithmos-keys/hegota-testnet-deployer.json, the
// JSON written by `cast wallet new --json`). The key is never printed. Progress is saved to deployment-hub.json so a
// second run continues where the first one stopped.
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { JsonRpcProvider, Wallet, formatEther, hexlify, parseEther, randomBytes } from "ethers";
import { ARITHMOS, ASSETS, BSC_TESTNET, HEGOTA, RESERVE } from "../config.mjs";
import { deployContract, feesFor, gasLimitFor, hubArgs, hubAt, pqSpokeArgs, sortAttestors, spokeArgs, waitReceipt } from "../lib.mjs";
import { precompileInput } from "../lib-ml-dsa-65.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestFile = path.resolve(here, "..", "deployment-hub.json");
const SERVICE = process.env.BRIDGE_SERVICE_URL || "https://testnet-bridge.arithmos.fun";
const KEY_FILE = process.env.BRIDGE_DEPLOYER_KEY_FILE || path.join(os.homedir(), "arithmos-keys", "hegota-testnet-deployer.json");
const NATIVE_RESERVE = parseEther(process.env.BRIDGE_RESERVE_TARITHM || RESERVE);
const RELAYER = {
  [ARITHMOS.chainId]: parseEther(process.env.BRIDGE_RELAYER_TARITHM || "1000"),
  [HEGOTA.chainId]: parseEther(process.env.BRIDGE_RELAYER_ETH || "1"),
  [BSC_TESTNET.chainId]: parseEther(process.env.BRIDGE_RELAYER_TBNB || "0.1"),
};
const GAS_ROOM = { [ARITHMOS.chainId]: parseEther("10"), [HEGOTA.chainId]: parseEther("0.2"), [BSC_TESTNET.chainId]: parseEther("0.05") };
const native = ASSETS.find((a) => a.native);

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
const provider = (chain) => new JsonRpcProvider(chain.rpcUrl, chain.chainId, { staticNetwork: true, cacheTimeout: -1 });
async function loadManifest() { try { return JSON.parse(await readFile(manifestFile, "utf8")); } catch { return {}; } }
const saveManifest = (m) => writeFile(manifestFile, `${JSON.stringify(m, null, 2)}\n`);

async function serviceStatus() {
  const response = await fetch(`${SERVICE}/api/status`);
  if (!response.ok) throw new Error(`${SERVICE}/api/status answered ${response.status}`);
  const status = await response.json();
  if (!Array.isArray(status.attestors) || status.attestors.length !== 3) throw new Error("The service did not report three attestors.");
  return status;
}

/** Asks BNB Smart Chain testnet to verify a fresh ML-DSA-65 signature, and that a corrupted one fails, before anything is deployed. */
async function checkPrecompile(p) {
  const key = ml_dsa65.keygen(randomBytes(32));
  const message = randomBytes(32);
  const signature = ml_dsa65.sign(message, key.secretKey);
  const bad = Uint8Array.from(signature); bad[0] ^= 1;
  const call = (sig) => p.call({ to: BSC_TESTNET.mlDsa65Verifier, data: precompileInput(hexlify(key.publicKey), hexlify(message), hexlify(sig)) });
  const [good, wrong] = await Promise.all([call(signature), call(bad)]);
  if (BigInt(good || "0x0") !== 1n || BigInt(wrong || "0x0") !== 0n) {
    throw new Error(`The ML-DSA-65 precompile on ${BSC_TESTNET.name} did not answer as expected (valid ${good}, corrupted ${wrong}).`);
  }
  console.log(`ML-DSA-65 precompile at ${BSC_TESTNET.mlDsa65Verifier}: valid signature accepted, corrupted signature refused`);
}

/** What the deployer needs on each chain: the relayer's gas, the tARITHM reserve on the hub, and room for deploy gas. */
const needs = (chain) => RELAYER[chain.chainId] + GAS_ROOM[chain.chainId] + (chain.hub ? NATIVE_RESERVE : 0n);

async function plan() {
  const deployer = await loadDeployer();
  const status = await serviceStatus();
  await checkPrecompile(provider(BSC_TESTNET));
  console.log(`Deployer   ${deployer.address}`);
  console.log(`Attestors  ${sortAttestors(status.attestors).join(", ")}`);
  console.log(`Relayer    ${status.relayer}`);
  console.log(`Reserves   ${RESERVE} each of ${ASSETS.map((a) => a.symbol).join(", ")}`);
  let short = false;
  for (const chain of [ARITHMOS, HEGOTA, BSC_TESTNET]) {
    const p = provider(chain);
    const [balance, nonce] = await Promise.all([p.getBalance(deployer.address), p.getTransactionCount(deployer.address, "latest")]);
    const need = needs(chain);
    const ok = balance >= need;
    short ||= !ok;
    console.log(`${chain.name.padEnd(26)} has ${formatEther(balance)} ${chain.native.symbol}, needs about ${formatEther(need)} ${ok ? "(enough)" : "(NOT ENOUGH)"}, nonce ${nonce}`);
  }
  if (short) console.log("\nTop up the chains marked NOT ENOUGH before running deploy.");
}

async function send(p, signer, tx, fallback) {
  const gasLimit = await gasLimitFor(p, { from: signer.address, ...tx }, fallback);
  const sent = await signer.sendTransaction({ ...tx, gasLimit, ...(await feesFor(p)) });
  if ((await waitReceipt(p, sent.hash)).status !== 1) throw new Error(`Transaction ${sent.hash} reverted.`);
  return sent.hash;
}

async function deploy() {
  const deployer = await loadDeployer();
  const status = await serviceStatus();
  const attestors = sortAttestors(status.attestors);
  const manifest = await loadManifest();
  if (manifest.attestors && manifest.attestors.join() !== attestors.join()) throw new Error("deployment-hub.json was made for other attestors; move it away to start over.");
  Object.assign(manifest, { attestors, relayer: status.relayer, deployer: deployer.address });
  const a = provider(ARITHMOS), h = provider(HEGOTA), b = provider(BSC_TESTNET);
  const as = deployer.connect(a), hs = deployer.connect(h), bs = deployer.connect(b);
  await checkPrecompile(b);

  if (!manifest.hub) {
    const hub = await deployContract("TestnetLedgerHub", as, hubArgs(attestors, [HEGOTA.chainId, BSC_TESTNET.chainId]), await feesFor(a));
    manifest.hub = hub.target;
    manifest.reserveTokens = {};
    for (const x of ASSETS.filter((y) => !y.native)) manifest.reserveTokens[x.symbol] = await hub.tokenOf(x.id);
    await saveManifest(manifest);
    console.log(`Hub on ${ARITHMOS.name}: ${hub.target} (${hub.deployHash})`);
    for (const [symbol, token] of Object.entries(manifest.reserveTokens)) console.log(`  ${symbol} reserve token ${token}`);
  }
  if (!manifest.nativeReserve) {
    const balance = await a.getBalance(deployer.address);
    if (balance < NATIVE_RESERVE + GAS_ROOM[ARITHMOS.chainId]) throw new Error(`The deployer has ${formatEther(balance)} tARITHM on ${ARITHMOS.name}; the reserve needs ${formatEther(NATIVE_RESERVE)} plus gas.`);
    const hub = hubAt(manifest.hub, as);
    const data = hub.interface.encodeFunctionData("fundPool", [native.id, NATIVE_RESERVE]);
    manifest.nativeReserve = await send(a, as, { to: manifest.hub, data, value: NATIVE_RESERVE }, 200_000n);
    await saveManifest(manifest);
    console.log(`${native.symbol} reserve on the hub: ${formatEther(NATIVE_RESERVE)} (${manifest.nativeReserve})`);
  }
  if (!manifest.hegota) {
    const spoke = await deployContract("TestnetLedgerSpoke", hs, spokeArgs(attestors), await feesFor(h));
    manifest.hegota = spoke.target; await saveManifest(manifest);
    console.log(`Spoke on ${HEGOTA.name}: ${spoke.target} (${spoke.deployHash})`);
  }
  if (!manifest.bsc) {
    const spoke = await deployContract("PqLedgerSpoke", bs, pqSpokeArgs(attestors), await feesFor(b));
    manifest.bsc = spoke.target; await saveManifest(manifest);
    console.log(`Spoke on ${BSC_TESTNET.name}: ${spoke.target} (${spoke.deployHash})`);
  }
  manifest.relayerFunded = manifest.relayerFunded || {};
  for (const [chain, p, signer] of [[ARITHMOS, a, as], [HEGOTA, h, hs], [BSC_TESTNET, b, bs]]) {
    const amount = RELAYER[chain.chainId];
    if (manifest.relayerFunded[chain.chainId] || amount === 0n) continue;
    manifest.relayerFunded[chain.chainId] = await send(p, signer, { to: status.relayer, value: amount }, 50_000n);
    await saveManifest(manifest);
    console.log(`Relayer funded on ${chain.name} with ${formatEther(amount)} ${chain.native.symbol} (${manifest.relayerFunded[chain.chainId]})`);
  }
  console.log("\nSet these on the bridge service:");
  console.log(`BRIDGE_HUB_ADDRESS=${manifest.hub}`);
  console.log(`BRIDGE_HEGOTA_ADDRESS=${manifest.hegota}`);
  console.log(`BRIDGE_BSC_ADDRESS=${manifest.bsc}`);
}

const step = process.argv[2];
const run = step === "plan" ? plan : step === "deploy" ? deploy : null;
if (!run) { console.error("Usage: node scripts/deploy-hub.mjs plan|deploy"); process.exit(1); }
run().catch((error) => { console.error(error.shortMessage || error.message); process.exit(1); });
