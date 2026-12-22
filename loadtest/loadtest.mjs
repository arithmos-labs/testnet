#!/usr/bin/env node
// Measures sustained transfer throughput on Arithmos Testnet (or any EVM JSON-RPC endpoint).
//
//   node loadtest.mjs init            create the funding key in ./data (prints only its address)
//   node loadtest.mjs fund            split the funding balance across the sender accounts
//   node loadtest.mjs run             send at each rate in RATES and report what the chain included
//   node loadtest.mjs auto            init, wait for the funding coins, fund, run, then idle (for a one-off service)
//
// Settings come from environment variables (see README.md). Keys stay in ./data, which is ignored by git.
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { Wallet, keccak256, concat, getBytes, toBeHex, formatEther, parseEther } from "ethers";

export const CONFIG = {
  rpcUrl: process.env.RPC_URL ?? "https://testnet-rpc.arithmos.fun",
  origin: process.env.RPC_ORIGIN ?? "",
  chainId: BigInt(process.env.CHAIN_ID ?? "7777001"),
  dataDir: process.env.DATA_DIR ?? join(import.meta.dirname, "data"),
  senders: Number(process.env.SENDERS ?? "200"),
  // Each step is "rate" or "rate:seconds"; steps without seconds use STEP_SECONDS.
  rates: (process.env.RATES ?? "50,100,200,400,700").split(",").map((x) => x.trim()),
  stepSeconds: Number(process.env.STEP_SECONDS ?? "60"),
  batchSize: Number(process.env.BATCH_SIZE ?? "20"),
  concurrency: Number(process.env.CONCURRENCY ?? "16"),
  fundEach: process.env.FUND_EACH ?? "0.05",
  explorer: process.env.EXPLORER ?? "https://testnet-explorer.arithmos.fun",
};
const TRANSFER_GAS = 21000n;

// ---------- JSON-RPC ----------
let rpcId = 0;
export async function rpcBatch(calls, cfg = CONFIG) {
  const body = calls.map(([method, params]) => ({ jsonrpc: "2.0", id: ++rpcId, method, params }));
  const headers = { "content-type": "application/json" };
  if (cfg.origin) headers.origin = cfg.origin;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(cfg.rpcUrl, { method: "POST", headers, body: JSON.stringify(body.length === 1 ? body[0] : body) });
    } catch (e) {
      // The node may be restarting; retry for about a minute before giving up.
      if (attempt < 20) { await sleep(3000); continue; }
      throw e;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 20) { await sleep(Math.min(3000, 250 * (attempt + 1))); continue; }
    if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
    const json = await res.json();
    const list = Array.isArray(json) ? json : [json];
    const byId = new Map(list.map((r) => [r.id, r]));
    return body.map((b) => byId.get(b.id) ?? { error: { message: "no response" } });
  }
}
export async function rpc(method, params = [], cfg = CONFIG) {
  const [r] = await rpcBatch([[method, params]], cfg);
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- keys ----------
export function senderKey(fundingKey, index) {
  return keccak256(concat([getBytes(fundingKey), getBytes(toBeHex(index, 32))]));
}
function loadFunding(cfg) {
  const file = join(cfg.dataDir, "funding.key");
  if (!existsSync(file)) throw new Error("No funding key. Run: node loadtest.mjs init");
  return new Wallet(readFileSync(file, "utf8").trim());
}
function senders(cfg) {
  const funding = loadFunding(cfg);
  return Array.from({ length: cfg.senders }, (_, i) => new Wallet(senderKey(funding.privateKey, i)));
}

// ---------- fees ----------
async function fees(cfg) {
  const block = await rpc("eth_getBlockByNumber", ["latest", false], cfg);
  const base = BigInt(block.baseFeePerGas ?? "0x0");
  // Testnet validators accept a zero tip; pay a small one so ordering stays natural.
  const tip = BigInt(process.env.TIP_WEI ?? "1");
  // Full blocks raise the base fee by up to 12.5% per block (EIP-1559). A fixed ceiling keeps signed
  // transactions valid through a peak step; the chain still charges only the base fee plus the tip.
  const ceiling = BigInt(process.env.MAX_FEE_WEI ?? "1000000000");
  const floor = base * 4n + tip + 1n;
  return { maxPriorityFeePerGas: tip, maxFeePerGas: floor > ceiling ? floor : ceiling };
}

// ---------- sending ----------
async function sendRaw(raws, cfg) {
  const batches = [];
  for (let i = 0; i < raws.length; i += cfg.batchSize) batches.push(raws.slice(i, i + cfg.batchSize));
  let accepted = 0, rejected = 0; const errors = new Map();
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      const batch = batches[next++];
      try {
        const res = await rpcBatch(batch.map((r) => ["eth_sendRawTransaction", [r]]), cfg);
        for (const r of res) {
          if (r.error) { rejected++; errors.set(r.error.message, (errors.get(r.error.message) ?? 0) + 1); } else accepted++;
        }
      } catch (e) { rejected += batch.length; errors.set(e.message, (errors.get(e.message) ?? 0) + batch.length); }
    }
  }
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency, batches.length) }, worker));
  return { accepted, rejected, errors };
}

export function parseStep(step, defaultSeconds) {
  const [rate, seconds] = String(step).split(":").map(Number);
  if (!(rate > 0) || (seconds !== undefined && !(seconds > 0))) throw new Error(`Bad step "${step}": use rate or rate:seconds`);
  return [rate, seconds ?? defaultSeconds];
}

// ---------- commands ----------
async function init(cfg) {
  mkdirSync(cfg.dataDir, { recursive: true });
  const file = join(cfg.dataDir, "funding.key");
  if (!existsSync(file)) { writeFileSync(file, Wallet.createRandom().privateKey + "\n", { mode: 0o600 }); chmodSync(file, 0o600); }
  console.log(`Funding address: ${loadFunding(cfg).address}`);
  console.log("Send test coins to this address (faucet), then run: node loadtest.mjs fund");
}

async function fund(cfg) {
  const funding = loadFunding(cfg);
  const list = senders(cfg);
  const amount = parseEther(cfg.fundEach);
  const bal = BigInt(await rpc("eth_getBalance", [funding.address, "latest"], cfg));
  console.log(`Funding ${funding.address} has ${formatEther(bal)}; topping up ${list.length} senders to ${cfg.fundEach} each.`);
  const balances = (await rpcBatch(list.map((s) => ["eth_getBalance", [s.address, "latest"]]), cfg)).map((r) => BigInt(r.result ?? "0x0"));
  const todo = list.filter((_, i) => balances[i] < amount / 2n);
  // Nodes hold at most a couple of hundred queued transactions per sender, so fund in chunks and wait for each.
  const CHUNK = 100;
  for (let i = 0; i < todo.length; i += CHUNK) {
    const chunk = todo.slice(i, i + CHUNK);
    let nonce = Number(BigInt(await rpc("eth_getTransactionCount", [funding.address, "pending"], cfg)));
    const f = await fees(cfg);
    const raws = [];
    for (const s of chunk) raws.push(await funding.signTransaction({ type: 2, chainId: cfg.chainId, nonce: nonce++, to: s.address, value: amount, gasLimit: TRANSFER_GAS, ...f }));
    const r = await sendRaw(raws, cfg);
    console.log(`  funding ${i + 1}–${i + chunk.length}: accepted ${r.accepted}, rejected ${r.rejected}`, r.rejected ? Object.fromEntries(r.errors) : "");
    for (let k = 0; ; k++) {
      if (Number(BigInt(await rpc("eth_getTransactionCount", [funding.address, "latest"], cfg))) >= nonce) break;
      if (k > 60) throw new Error("Funding did not confirm within 2 minutes.");
      await sleep(2000);
    }
  }
  console.log("Senders funded.");
}

// Sum of transactions per block between two block numbers, with timestamps.
export async function blockRange(from, to, cfg = CONFIG) {
  const out = [];
  for (let n = from; n <= to; n += cfg.batchSize) {
    const calls = []; for (let k = n; k <= Math.min(to, n + cfg.batchSize - 1); k++) calls.push(["eth_getBlockByNumber", ["0x" + k.toString(16), false]]);
    const res = await rpcBatch(calls, cfg);
    for (const r of res) out.push({ number: Number(r.result.number), time: Number(r.result.timestamp), txs: r.result.transactions.length, gasUsed: Number(r.result.gasUsed), gasLimit: Number(r.result.gasLimit), extraDataBytes: (r.result.extraData.length - 2) / 2 });
  }
  return out;
}

// Throughput over the blocks of one step. Each block with transactions is credited with the time since its
// parent, capped at the block period: after an idle stretch (empty blocks every 30 s on testnet) the first busy
// block would otherwise count the idle time too. Blocks are read from the chain, so anyone can recompute this.
export function summarize(blocks, blockPeriod = Number(process.env.BLOCK_PERIOD ?? "2")) {
  let txs = 0, seconds = 0, busy = 0, maxPerBlock = 0, maxGasUsedPct = 0;
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i]; if (b.txs === 0) continue;
    const gap = Math.min(b.time - blocks[i - 1].time, blockPeriod);
    txs += b.txs; seconds += gap; busy++;
    maxPerBlock = Math.max(maxPerBlock, b.txs); maxGasUsedPct = Math.max(maxGasUsedPct, (b.gasUsed / b.gasLimit) * 100);
  }
  return { tps: seconds > 0 ? txs / seconds : 0, txs, seconds, blocks: busy, maxPerBlock, avgBlockTime: busy ? seconds / busy : 0, maxGasUsedPct };
}

async function run(cfg) {
  const list = senders(cfg);
  const nonces = (await rpcBatch(list.map((s) => ["eth_getTransactionCount", [s.address, "pending"]]), cfg)).map((r) => Number(BigInt(r.result)));
  const results = [];
  for (const step of cfg.rates) {
    const [rate, stepSeconds] = parseStep(step, cfg.stepSeconds);
    const f = await fees(cfg);
    const total = rate * stepSeconds;
    console.log(`\nRate ${rate}/s for ${stepSeconds}s: signing ${total} transfers…`);
    const raws = [];
    for (let i = 0; i < total; i++) {
      const k = i % list.length;
      raws.push(await list[k].signTransaction({ type: 2, chainId: cfg.chainId, nonce: nonces[k]++, to: list[(k + 1) % list.length].address, value: 1n, gasLimit: TRANSFER_GAS, ...f }));
    }
    const startBlock = Number(BigInt(await rpc("eth_blockNumber", [], cfg)));
    const t0 = Date.now(); let accepted = 0, rejected = 0; const errors = new Map();
    for (let s = 0; s < stepSeconds; s++) {
      const slice = raws.slice(s * rate, (s + 1) * rate);
      const r = await sendRaw(slice, cfg);
      accepted += r.accepted; rejected += r.rejected; for (const [m, c] of r.errors) errors.set(m, (errors.get(m) ?? 0) + c);
      const wait = t0 + (s + 1) * 1000 - Date.now(); if (wait > 0) await sleep(wait);
    }
    const sendSeconds = (Date.now() - t0) / 1000;
    // Let the pool drain for up to 20 s, then read the blocks of the step.
    let endBlock = Number(BigInt(await rpc("eth_blockNumber", [], cfg)));
    for (let i = 0; i < 10; i++) {
      await sleep(2000);
      const b = await rpc("eth_getBlockByNumber", ["latest", false], cfg);
      endBlock = Number(BigInt(b.number)); if (b.transactions.length === 0) break;
    }
    const blocks = await blockRange(startBlock, endBlock, cfg);
    const sum = summarize(blocks);
    const included = blocks.reduce((s, b) => s + b.txs, 0);
    const row = { rate, seconds: stepSeconds, sent: total, accepted, rejected, sendRate: accepted / sendSeconds, included, ...sum, startBlock, endBlock,
      errors: Object.fromEntries(errors), extraDataBytes: blocks.at(-1)?.extraDataBytes };
    results.push(row);
    console.log(`  accepted ${accepted}/${total} (sent at ${row.sendRate.toFixed(1)}/s), included ${included}, sustained ${row.tps.toFixed(1)} TPS, ` +
      `max ${row.maxPerBlock} tx/block, avg block ${row.avgBlockTime.toFixed(2)} s, blocks ${startBlock}–${endBlock}`);
    if (rejected) console.log("  rejected:", row.errors);
    writeFileSync(join(cfg.dataDir, "results.json"), JSON.stringify({ rpcUrl: cfg.rpcUrl, chainId: String(cfg.chainId), at: new Date().toISOString(), results }, null, 2));
    if (row.sendRate < rate * 0.8) { console.log("  The sender could not keep up with this rate; stopping. Run closer to the node for higher rates."); break; }
    if (included < accepted * 0.9) { console.log("  The chain fell behind the send rate; stopping at this step."); break; }
  }
  console.log(`\nResults in ${join(cfg.dataDir, "results.json")}`);
  const best = results.reduce((a, b) => (b.tps > (a?.tps ?? 0) ? b : a), null);
  if (best) console.log(`Best sustained: ${best.tps.toFixed(1)} TPS over blocks ${best.startBlock}–${best.endBlock} (${cfg.explorer}/#block/${best.startBlock})`);
}

async function auto(cfg) {
  await init(cfg);
  const funding = loadFunding(cfg);
  const amount = parseEther(cfg.fundEach);
  for (;;) {
    try {
      const list = senders(cfg);
      const bals = (await rpcBatch(list.map((s) => ["eth_getBalance", [s.address, "latest"]]), cfg)).map((r) => BigInt(r.result ?? "0x0"));
      const need = amount * BigInt(bals.filter((b) => b < amount / 2n).length);
      const have = BigInt(await rpc("eth_getBalance", [funding.address, "latest"], cfg));
      if (have >= need) break;
      console.log(`Waiting for ${formatEther(need - have)} more on ${funding.address}…`);
    } catch (e) { console.log(`RPC not reachable yet (${e.message}); retrying.`); }
    await sleep(10000);
  }
  await fund(cfg);
  await run(cfg);
  console.log("Done. Idling; read the results above or in results.json.");
  while (true) await sleep(3600_000);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2];
  const fn = { init, fund, run, auto }[cmd];
  if (!fn) { console.log("Usage: node loadtest.mjs init|fund|run|auto"); process.exit(1); }
  fn(CONFIG).catch((e) => { console.error(e.message); process.exit(1); });
}
