// Deploys the post-quantum lane: tARITHM between Arithmos Testnet and BNB Smart Chain testnet, where every
// Ledger action is verified on-chain with ML-DSA-65. Run from the bridge/ folder on the machine that holds
// the deployer key:
//
//   node scripts/deploy-pq.mjs plan      checks the BSC precompile with a real ML-DSA-65 signature, reads the
//                                        attestors from the running service and shows the deployer's balances
//   node scripts/deploy-pq.mjs deploy    deploys PqLedgerBridge on BSC testnet and this lane's bridge on Arithmos,
//                                        fills the tARITHM claim pool, and funds the relayer's tBNB gas
//
// The deployer key is read from BRIDGE_DEPLOYER_KEY_FILE (default ~/arithmos-keys/hegota-testnet-deployer.json),
// the same key as the Hegotá lane; it needs tBNB from the BNB Smart Chain testnet faucet. The key is never
// printed. Progress is saved to deployment-pq.json so a second run continues where the first one stopped.
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { JsonRpcProvider, Wallet, formatEther, hexlify, parseEther, randomBytes } from "ethers";
import { ARITHMOS, ASSETS, BSC_TESTNET } from "../config.mjs";
import { bridgeAt, deployContract, feesFor, gasLimitFor, pqArithmosBridgeArgs, pqRemoteBridgeArgs, sortAttestors, waitReceipt } from "../lib.mjs";
import { precompileInput } from "../lib-ml-dsa-65.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestFile = path.resolve(here, "..", "deployment-pq.json");
const SERVICE = process.env.BRIDGE_SERVICE_URL || "https://testnet-bridge.arithmos.fun";
const KEY_FILE = process.env.BRIDGE_DEPLOYER_KEY_FILE || path.join(os.homedir(), "arithmos-keys", "hegota-testnet-deployer.json");
const RELAYER_TBNB = parseEther(process.env.BRIDGE_RELAYER_TBNB || "0.3");
const POOL_TARITHM = parseEther(process.env.BRIDGE_PQ_POOL_TARITHM || "100000");
const TARITHM = ASSETS.find((a) => a.symbol === "tARITHM").id;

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

/** Asks BSC testnet to verify a fresh ML-DSA-65 signature, and that a corrupted one fails, before anything is deployed. */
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

async function plan() {
  const deployer = await loadDeployer();
  const status = await serviceStatus();
  const b = provider(BSC_TESTNET), a = provider(ARITHMOS);
  await checkPrecompile(b);
  console.log(`Deployer   ${deployer.address}`);
  console.log(`Attestors  ${sortAttestors(status.attestors).join(", ")}`);
  console.log(`Relayer    ${status.relayer}`);
  for (const [chain, p, need] of [[BSC_TESTNET, b, RELAYER_TBNB], [ARITHMOS, a, POOL_TARITHM]]) {
    const [balance, nonce] = await Promise.all([p.getBalance(deployer.address), p.getTransactionCount(deployer.address, "latest")]);
    console.log(`${chain.name.padEnd(24)} balance ${formatEther(balance)} ${chain.native.symbol}, needs ${formatEther(need)} plus gas, nonce ${nonce}`);
  }
}

async function deploy() {
  const deployer = await loadDeployer();
  const status = await serviceStatus();
  const attestors = sortAttestors(status.attestors);
  const manifest = await loadManifest();
  if (manifest.attestors && manifest.attestors.join() !== attestors.join()) throw new Error("deployment-pq.json was made for other attestors; move it away to start over.");
  manifest.attestors = attestors;
  manifest.relayer = status.relayer;
  manifest.deployer = deployer.address;
  const b = provider(BSC_TESTNET), a = provider(ARITHMOS);
  const bs = deployer.connect(b), as = deployer.connect(a);
  await checkPrecompile(b);

  if (!manifest.bscBridge) {
    const bridge = await deployContract("PqLedgerBridge", bs, pqRemoteBridgeArgs(attestors), await feesFor(b));
    manifest.bscBridge = bridge.target;
    manifest.bscToken = await bridge.token();
    await saveManifest(manifest);
    console.log(`PqLedgerBridge on ${BSC_TESTNET.name}: ${bridge.target} (${bridge.deployHash}), tARITHM token ${manifest.bscToken}`);
  }
  if (!manifest.arithmosBridge) {
    const bridge = await deployContract("TestnetLedgerBridge", as, pqArithmosBridgeArgs(attestors), await feesFor(a));
    manifest.arithmosBridge = bridge.target; await saveManifest(manifest);
    console.log(`Lane bridge on ${ARITHMOS.name}: ${bridge.target} (${bridge.deployHash})`);
  }
  if (!manifest.poolTARITHM) {
    const balance = await a.getBalance(deployer.address);
    if (balance < POOL_TARITHM + parseEther("1")) throw new Error(`The deployer has ${formatEther(balance)} tARITHM on ${ARITHMOS.name}; the pool needs ${formatEther(POOL_TARITHM)} plus gas.`);
    const bridge = bridgeAt(manifest.arithmosBridge, as);
    const data = bridge.interface.encodeFunctionData("fundPool", [TARITHM, POOL_TARITHM]);
    const gasLimit = await gasLimitFor(a, { from: deployer.address, to: manifest.arithmosBridge, data, value: POOL_TARITHM }, 200_000n);
    const tx = await as.sendTransaction({ to: manifest.arithmosBridge, data, value: POOL_TARITHM, gasLimit, ...(await feesFor(a)) });
    if ((await waitReceipt(a, tx.hash)).status !== 1) throw new Error(`Transaction ${tx.hash} reverted.`);
    manifest.poolTARITHM = tx.hash; await saveManifest(manifest);
    console.log(`tARITHM pool on ${ARITHMOS.name}: ${formatEther(POOL_TARITHM)} (${tx.hash})`);
  }
  if (!manifest.relayerFundedBsc && RELAYER_TBNB > 0n) {
    const gasLimit = await gasLimitFor(b, { from: deployer.address, to: status.relayer, value: RELAYER_TBNB }, 50_000n);
    const tx = await bs.sendTransaction({ to: status.relayer, value: RELAYER_TBNB, gasLimit, ...(await feesFor(b)) });
    if ((await waitReceipt(b, tx.hash)).status !== 1) throw new Error(`Transaction ${tx.hash} reverted.`);
    manifest.relayerFundedBsc = tx.hash; await saveManifest(manifest);
    console.log(`Relayer funded on ${BSC_TESTNET.name} with ${formatEther(RELAYER_TBNB)} tBNB (${tx.hash})`);
  }
  console.log("\nSet these on the bridge service:");
  console.log(`BRIDGE_PQ_ARITHMOS_ADDRESS=${manifest.arithmosBridge}`);
  console.log(`BRIDGE_PQ_BSC_ADDRESS=${manifest.bscBridge}`);
}

const step = process.argv[2];
const run = step === "plan" ? plan : step === "deploy" ? deploy : null;
if (!run) { console.error("Usage: node scripts/deploy-pq.mjs plan|deploy"); process.exit(1); }
run().catch((error) => { console.error(error.shortMessage || error.message); process.exit(1); });
