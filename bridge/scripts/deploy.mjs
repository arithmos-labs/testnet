// Deploys the Arithmos Testnet Bridge. Run from the bridge/ folder on the machine that holds the deployer key:
//
//   node scripts/deploy.mjs plan      reads the attestors from the running service and checks the deployer's balances
//   node scripts/deploy.mjs deploy    deploys tUSD and the bridge on Hegota, the bridge on Arithmos, fills the
//                                     tETH and tARITHM claim pools, and funds the relayer's gas on both chains
//
// The deployer key is read from BRIDGE_DEPLOYER_KEY_FILE (default ~/arithmos-keys/hegota-testnet-deployer.json,
// the JSON written by `cast wallet new --json`). The key is never printed. Progress is saved to
// deployment.json so a second run continues where the first one stopped.
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, formatEther, getCreateAddress, parseEther } from "ethers";
import { ARITHMOS, ASSETS, HEGOTA } from "../config.mjs";
import { bridgeArgs, bridgeAt, deployContract, feesFor, gasLimitFor, sortAttestors, waitReceipt } from "../lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const manifestFile = path.resolve(here, "..", "deployment.json");
const SERVICE = process.env.BRIDGE_SERVICE_URL || "https://testnet-bridge.arithmos.fun";
const KEY_FILE = process.env.BRIDGE_DEPLOYER_KEY_FILE || path.join(os.homedir(), "arithmos-keys", "hegota-testnet-deployer.json");
const RELAYER_FUNDING = { [HEGOTA.chainId]: parseEther(process.env.BRIDGE_RELAYER_ETH || "1"), [ARITHMOS.chainId]: parseEther(process.env.BRIDGE_RELAYER_TARITHM || "1000") };
const POOL = { tETH: parseEther(process.env.BRIDGE_POOL_TETH || "8"), tARITHM: parseEther(process.env.BRIDGE_POOL_TARITHM || "1000000") };
const ONE_GWEI = 1_000_000_000n;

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
const fees = feesFor;
async function loadManifest() { try { return JSON.parse(await readFile(manifestFile, "utf8")); } catch { return {}; } }
const saveManifest = (m) => writeFile(manifestFile, `${JSON.stringify(m, null, 2)}\n`);

async function serviceStatus() {
  const response = await fetch(`${SERVICE}/api/status`);
  if (!response.ok) throw new Error(`${SERVICE}/api/status answered ${response.status}`);
  const status = await response.json();
  if (!Array.isArray(status.attestors) || status.attestors.length !== 3) throw new Error("The service did not report three attestors.");
  return status;
}

async function plan() {
  const deployer = await loadDeployer();
  const status = await serviceStatus();
  console.log(`Deployer   ${deployer.address}`);
  console.log(`Attestors  ${sortAttestors(status.attestors).join(", ")}`);
  console.log(`Relayer    ${status.relayer}`);
  for (const chain of [HEGOTA, ARITHMOS]) {
    const p = provider(chain);
    const [balance, nonce, block] = await Promise.all([p.getBalance(deployer.address), p.getTransactionCount(deployer.address, "latest"), p.getBlockNumber()]);
    const need = (chain === HEGOTA ? POOL.tETH : POOL.tARITHM) + RELAYER_FUNDING[chain.chainId];
    console.log(`${chain.name.padEnd(18)} balance ${formatEther(balance)} ${chain.native.symbol}, needs ${formatEther(need)} plus gas, nonce ${nonce}, block ${block}`);
  }
}

async function deploy() {
  const deployer = await loadDeployer();
  const status = await serviceStatus();
  const attestors = sortAttestors(status.attestors);
  const manifest = await loadManifest();
  if (manifest.attestors && manifest.attestors.join() !== attestors.join()) throw new Error("deployment.json was made for other attestors; move it away to start over.");
  manifest.attestors = attestors;
  manifest.relayer = status.relayer;
  manifest.deployer = deployer.address;
  const h = provider(HEGOTA), a = provider(ARITHMOS);
  const hs = deployer.connect(h), as = deployer.connect(a);

  // tUSD is minted only by the Hegota bridge, so tUSD is deployed with the bridge's future address.
  if (!manifest.tusd) {
    const nonce = await h.getTransactionCount(deployer.address, "latest");
    manifest.hegotaBridgeExpected = getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
    const tusd = await deployContract("TestUSD", hs, [manifest.hegotaBridgeExpected], await fees(h));
    manifest.tusd = tusd.target; await saveManifest(manifest);
    console.log(`tUSD on ${HEGOTA.name}: ${tusd.target} (${tusd.deployHash})`);
  }
  if (!manifest.hegotaBridge) {
    const next = getCreateAddress({ from: deployer.address, nonce: await h.getTransactionCount(deployer.address, "latest") });
    if (next !== manifest.hegotaBridgeExpected) throw new Error(`The deployer sent another transaction on ${HEGOTA.name} after tUSD, so the bridge would not be its minter. Move deployment.json away and run deploy again.`);
    const bridge = await deployContract("TestnetLedgerBridge", hs, bridgeArgs(HEGOTA.chainId, attestors, manifest.tusd), await fees(h));
    manifest.hegotaBridge = bridge.target; await saveManifest(manifest);
    console.log(`Bridge on ${HEGOTA.name}: ${bridge.target} (${bridge.deployHash})`);
  }
  if (!manifest.arithmosBridge) {
    const bridge = await deployContract("TestnetLedgerBridge", as, bridgeArgs(ARITHMOS.chainId, attestors, manifest.tusd), await fees(a));
    manifest.arithmosBridge = bridge.target; await saveManifest(manifest);
    console.log(`Bridge on ${ARITHMOS.name}: ${bridge.target} (${bridge.deployHash})`);
  }
  // Pools pay claims of the native home assets: tETH on Hegota, tARITHM on Arithmos.
  for (const [chain, p, signer, symbol, address] of [[HEGOTA, h, hs, "tETH", manifest.hegotaBridge], [ARITHMOS, a, as, "tARITHM", manifest.arithmosBridge]]) {
    const flag = `pool${symbol}`;
    if (manifest[flag]) continue;
    const amount = POOL[symbol];
    const balance = await p.getBalance(deployer.address);
    if (balance < amount + parseEther("0.05")) throw new Error(`The deployer has ${formatEther(balance)} ${chain.native.symbol} on ${chain.name}; the ${symbol} pool needs ${formatEther(amount)} plus gas.`);
    const bridge = bridgeAt(address, signer);
    const assetId = ASSETS.find((x) => x.symbol === symbol).id;
    const data = bridge.interface.encodeFunctionData("fundPool", [assetId, amount]);
    const gasLimit = await gasLimitFor(p, { from: deployer.address, to: address, data, value: amount }, 200_000n);
    const tx = await signer.sendTransaction({ to: address, data, value: amount, gasLimit, ...(await fees(p)) });
    if ((await waitReceipt(p, tx.hash)).status !== 1) throw new Error(`Transaction ${tx.hash} reverted.`);
    manifest[flag] = tx.hash; await saveManifest(manifest);
    console.log(`${symbol} pool on ${chain.name}: ${formatEther(amount)} (${tx.hash})`);
  }
  for (const [chain, p, signer] of [[HEGOTA, h, hs], [ARITHMOS, a, as]]) {
    const flag = `relayerFunded${chain.chainId}`;
    if (manifest[flag]) continue;
    if (RELAYER_FUNDING[chain.chainId] === 0n) { console.log(`Relayer funding on ${chain.name} skipped (set to 0)`); continue; }
    // A transfer to a new account can cost more than 21,000 gas on new forks, so ask the node first.
    const gasLimit = await gasLimitFor(p, { from: deployer.address, to: status.relayer, value: RELAYER_FUNDING[chain.chainId] }, 150_000n);
    const tx = await signer.sendTransaction({ to: status.relayer, value: RELAYER_FUNDING[chain.chainId], gasLimit, ...(await fees(p)) });
    if ((await waitReceipt(p, tx.hash)).status !== 1) throw new Error(`Transaction ${tx.hash} reverted.`);
    manifest[flag] = tx.hash; await saveManifest(manifest);
    console.log(`Relayer funded on ${chain.name} with ${formatEther(RELAYER_FUNDING[chain.chainId])} ${chain.native.symbol} (${tx.hash})`);
  }
  console.log("\nSet these on the bridge service:");
  console.log(`BRIDGE_HEGOTA_ADDRESS=${manifest.hegotaBridge}`);
  console.log(`BRIDGE_ARITHMOS_ADDRESS=${manifest.arithmosBridge}`);
  console.log(`BRIDGE_TUSD_ADDRESS=${manifest.tusd}`);
}

const step = process.argv[2];
const run = step === "plan" ? plan : step === "deploy" ? deploy : null;
if (!run) { console.error("Usage: node scripts/deploy.mjs plan|deploy"); process.exit(1); }
run().catch((error) => { console.error(error.shortMessage || error.message); process.exit(1); });
