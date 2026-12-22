// Shared helpers: contract artifacts, constructor arguments, ML-DSA-87 action hashes and attestor signatures.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AbiCoder, Contract, ContractFactory, ZeroAddress, ZeroHash, getAddress, keccak256, parseEther, toUtf8Bytes } from "ethers";
import { ASSETS, ARITHMOS, HEGOTA, OP_TYPES, PQ_LANE, eip712Domain } from "./config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ARTIFACTS = JSON.parse(readFileSync(path.join(here, "artifacts", "contracts.json"), "utf8")).contracts;
export const BRIDGE_ABI = ARTIFACTS.TestnetLedgerBridge.abi;
export const PQ_BRIDGE_ABI = ARTIFACTS.PqLedgerBridge.abi;
export const TUSD_ABI = ARTIFACTS.TestUSD.abi;
const coder = AbiCoder.defaultAbiCoder();

export const sortAttestors = (list) => [...list].map(getAddress).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
export const peerChainOf = (chainId) => (Number(chainId) === ARITHMOS.chainId ? HEGOTA.chainId : ARITHMOS.chainId);

/** Constructor arguments of the bridge on `chainId`. `tusd` is the tUSD address on Hegotá. */
export function bridgeArgs(chainId, attestors, tusd) {
  const ids = [], home = [], tokens = [], mintable = [], claims = [], names = [], symbols = [];
  for (const asset of ASSETS) {
    const isHome = asset.home === Number(chainId);
    ids.push(asset.id);
    home.push(isHome);
    tokens.push(isHome && asset.homeToken === "tUSD" ? getAddress(tusd) : ZeroAddress);
    mintable.push(isHome && asset.homeToken === "tUSD");
    claims.push(isHome ? parseEther(asset.claim) : 0n);
    names.push(asset.name);
    symbols.push(asset.symbol);
  }
  return [peerChainOf(chainId), sortAttestors(attestors), ids, home, tokens, mintable, claims, names, symbols];
}

/** Constructor arguments of the post-quantum lane's bridge on Arithmos: a TestnetLedgerBridge whose peer is BSC testnet. */
export function pqArithmosBridgeArgs(attestors) {
  const assets = ASSETS.filter((asset) => PQ_LANE.symbols.includes(asset.symbol));
  return [
    PQ_LANE.remote.chainId,
    sortAttestors(attestors),
    assets.map((a) => a.id),
    assets.map(() => true),
    assets.map(() => ZeroAddress),
    assets.map(() => false),
    assets.map((a) => parseEther(a.claim)),
    assets.map((a) => a.name),
    assets.map((a) => a.symbol),
  ];
}

/** Constructor arguments of PqLedgerBridge on BSC testnet. `verifier` defaults to the BEP-736 ML-DSA-65 precompile. */
export function pqRemoteBridgeArgs(attestors, verifier = PQ_LANE.remote.mlDsa65Verifier) {
  const asset = ASSETS.find((a) => a.symbol === PQ_LANE.symbols[0]);
  return [verifier, PQ_LANE.home.chainId, sortAttestors(attestors), asset.id, asset.name, asset.symbol];
}

/** Sends a deployment and returns the contract at the receipt's address. */

/* Devnet nodes for new forks can return blocks and receipts in shapes ethers does not parse yet (for example a
   block without gasLimit), so fees and receipts are read from the raw JSON-RPC answers. */
export const PRIORITY_FEE = 1_000_000_000n;
export async function feesFor(provider) {
  const block = await provider.send("eth_getBlockByNumber", ["latest", false]);
  const base = block?.baseFeePerGas ? BigInt(block.baseFeePerGas) : 0n;
  return { type: 2, maxPriorityFeePerGas: PRIORITY_FEE, maxFeePerGas: base * 2n + PRIORITY_FEE };
}
export async function receiptOf(provider, hash) {
  const r = await provider.send("eth_getTransactionReceipt", [hash]);
  if (!r) return null;
  return {
    status: r.status === undefined || r.status === null ? 1 : Number(BigInt(r.status)),
    blockNumber: Number(BigInt(r.blockNumber)),
    contractAddress: r.contractAddress ? getAddress(r.contractAddress) : null,
  };
}
export async function waitReceipt(provider, hash, timeoutMs = 300_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const receipt = await receiptOf(provider, hash).catch(() => null);
    if (receipt) return receipt;
    if (Date.now() > end) throw new Error(`No receipt for ${hash} after ${timeoutMs / 1000} s.`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const DEPLOY_GAS = { TestUSD: 2_000_000n, TestnetLedgerBridge: 9_000_000n, PqLedgerBridge: 5_000_000n };

/**
 * Gas for a transaction from the node's own estimate, with headroom. Some devnet nodes answer eth_estimateGas
 * with null or an error that is not a revert; then the fallback is used. A revert is passed on to the caller.
 */
export async function gasLimitFor(provider, tx, fallback) {
  const hex = (v) => (v === undefined || v === null ? undefined : `0x${BigInt(v).toString(16)}`);
  try {
    const result = await provider.send("eth_estimateGas", [{ from: tx.from, to: tx.to ?? undefined, data: tx.data, value: hex(tx.value) }]);
    if (typeof result === "string" && /^0x[0-9a-f]+$/i.test(result) && BigInt(result) > 0n) return (BigInt(result) * 5n) / 4n + 10_000n;
  } catch (error) {
    const text = `${error?.shortMessage || ""} ${error?.message || ""} ${error?.error?.message || ""}`;
    if (error?.code === "CALL_EXCEPTION" || error?.error?.code === 3 || /revert/i.test(text)) throw error;
  }
  return fallback;
}

export async function deployContract(name, signer, args = [], overrides = {}) {
  const factory = new ContractFactory(ARTIFACTS[name].abi, ARTIFACTS[name].bytecode, signer);
  const request = await factory.getDeployTransaction(...args);
  const from = await signer.getAddress();
  const gasLimit = overrides.gasLimit ?? await gasLimitFor(signer.provider, { from, data: request.data }, DEPLOY_GAS[name] ?? 6_000_000n);
  const sent = await signer.sendTransaction({ ...request, ...overrides, gasLimit });
  const receipt = await waitReceipt(signer.provider, sent.hash);
  if (!receipt || receipt.status !== 1 || !receipt.contractAddress) throw new Error(`${name} deployment failed (${sent.hash}).`);
  const contract = new Contract(receipt.contractAddress, ARTIFACTS[name].abi, signer);
  contract.deployHash = sent.hash;
  return contract;
}

export const bridgeAt = (address, runner) => new Contract(address, BRIDGE_ABI, runner);

/* ---------- ML-DSA-87 accounts and actions (same encoding as the contract's actionHash) ---------- */

export const ACTION_TYPEHASH = keccak256(toUtf8Bytes(
  "ArithmosTestnetLedgerAction(uint256 chainId,address bridge,address account,uint256 nonce,uint8 kind,bytes32 asset,uint256 amount,uint256 peerChainId,address peerAccount,address recipient)",
));

/** A Ledger address: the last 20 bytes of keccak256 of the ML-DSA-87 public key bytes, as for an Ethereum address. */
export const accountOf = (publicKeyHex) => getAddress(`0x${keccak256(publicKeyHex).slice(-40)}`);

export function actionHash({ chainId, bridge, account, nonce, kind, asset, amount, peerChainId = 0, peerAccount = ZeroAddress, recipient = ZeroAddress }) {
  return keccak256(coder.encode(
    ["bytes32", "uint256", "address", "address", "uint256", "uint8", "bytes32", "uint256", "uint256", "address", "address"],
    [ACTION_TYPEHASH, chainId, bridge, account, nonce, kind, asset, amount, peerChainId, peerAccount, recipient],
  ));
}

/** Operation IDs: one per user action (account, nonce, chain), and one per delivery of an OUT. */
export const userOpId = (chainId, account, nonce) => keccak256(coder.encode(["string", "uint256", "address", "uint256"], ["user", chainId, account, nonce]));
export const inOpId = (sourceChainId, outOpId) => keccak256(coder.encode(["string", "uint256", "bytes32"], ["in", sourceChainId, outOpId]));

export function signOp(wallet, chainId, bridge, op) {
  return wallet.signTypedData(eip712Domain(chainId, bridge), OP_TYPES, op);
}

export const opTuple = (op) => [op.id, op.kind, op.account, op.asset, op.amount, op.nonce, op.peerChainId, op.peerAccount, op.recipient];
