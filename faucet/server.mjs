// Arithmos Testnet faucet. Sends FAUCET_AMOUNT tARITHM to a wallet at most once per window,
// with a second limit per client IP. The signing key is created on the service's own volume
// on first start and never leaves it; only the public address is logged.
import { createServer } from "node:http";
import { readFile, writeFile, rename, mkdir, chmod } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, getAddress, isAddress, parseEther, parseUnits, formatEther } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
export const TESTNET_CHAIN_ID = 7777001;

export function readConfig(env = process.env) {
  const amount = env.FAUCET_AMOUNT?.trim() || "10";
  if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) throw new Error("FAUCET_AMOUNT must be a positive number.");
  const hours = Number(env.FAUCET_WINDOW_HOURS || 24);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error("FAUCET_WINDOW_HOURS must be positive.");
  return {
    host: env.HOST || "0.0.0.0",
    port: Number(env.PORT || 8080),
    rpcUrl: env.FAUCET_RPC_URL?.trim() || "",
    dataDir: env.FAUCET_DATA_DIR || "/var/lib/faucet",
    amount,
    windowMs: hours * 3_600_000,
    explorerUrl: (env.FAUCET_EXPLORER_URL || "https://testnet-explorer.arithmos.fun").replace(/\/+$/, ""),
    publicRpcUrl: env.FAUCET_PUBLIC_RPC_URL || "https://testnet-rpc.arithmos.fun",
    turnstileSiteKey: env.TURNSTILE_SITE_KEY?.trim() || "",
    turnstileSecret: env.TURNSTILE_SECRET_KEY?.trim() || "",
    grantTo: env.FAUCET_GRANT_TO?.trim() || "",
    grantAmount: env.FAUCET_GRANT_AMOUNT?.trim() || "",
  };
}

/** Loads the faucet key from the volume, creating it on first start. */
export async function loadOrCreateWallet(dataDir) {
  await mkdir(dataDir, { recursive: true });
  const keyFile = path.join(dataDir, "key");
  if (!existsSync(keyFile)) {
    const fresh = Wallet.createRandom();
    const tmp = `${keyFile}.${process.pid}.tmp`;
    await writeFile(tmp, `${fresh.privateKey}\n`, { mode: 0o600 });
    await rename(tmp, keyFile);
  }
  await chmod(keyFile, 0o600);
  return new Wallet((await readFile(keyFile, "utf8")).trim());
}

/** Per-address and per-IP limits, kept in a small JSON file on the volume. */
export class ClaimLedger {
  constructor(file, windowMs, now = () => Date.now()) { this.file = file; this.windowMs = windowMs; this.now = now; this.entries = {}; }
  async load() { try { this.entries = JSON.parse(await readFile(this.file, "utf8")); } catch { this.entries = {}; } }
  waitMs(key) { const last = this.entries[key]; return last ? Math.max(0, last + this.windowMs - this.now()) : 0; }
  async record(keys) {
    const t = this.now();
    for (const [k, v] of Object.entries(this.entries)) if (v + this.windowMs < t) delete this.entries[k];
    for (const k of keys) this.entries[k] = t;
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.entries));
    await rename(tmp, this.file);
  }
}

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return forwarded || req.socket.remoteAddress || "unknown";
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 4096) throw new Error("Request too large."); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function verifyTurnstile(secret, token, ip) {
  if (!secret) return true;
  if (!token) return false;
  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret, response: token, remoteip: ip }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await response.json().catch(() => ({}));
  return data.success === true;
}

export function waitText(ms) {
  const hours = Math.floor(ms / 3_600_000), minutes = Math.ceil((ms % 3_600_000) / 60_000);
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
}

// Besu validators skip transactions priced under their minimum gas price (1,000 wei unless set),
// and the testnet base fee is only a few wei, so wallet-style fee estimates (base x 2, tip 0) never get mined.
// The faucet pays a fixed 1 gwei tip on top of twice the current base fee.
export const PRIORITY_FEE = parseUnits("1", "gwei");
export function faucetFees(baseFeePerGas) {
  const base = typeof baseFeePerGas === "bigint" ? baseFeePerGas : 0n;
  return { maxPriorityFeePerGas: PRIORITY_FEE, maxFeePerGas: base * 2n + PRIORITY_FEE };
}

// Nonces come from mined transactions, not the pending pool, so a send that was stuck below the minimum
// gas price is replaced by the next claim instead of blocking every claim after it.
export class NonceKeeper {
  constructor(readMinedCount) { this.read = readMinedCount; this.next = null; }
  async take() {
    const mined = await this.read();
    this.next = this.next === null ? mined : Math.max(this.next, mined);
    return this.next++;
  }
  reset() { this.next = null; }
}

// A one-time operator grant (for example, tARITHM for the testnet bridge pool), set with FAUCET_GRANT_TO and
// FAUCET_GRANT_AMOUNT. Each address and amount pair is sent once; the hash is kept in grants.json on the volume,
// so restarts and redeploys do not send it again.
export async function sendGrantOnce({ dataDir, to, amount, send }) {
  if (!to || !amount) return null;
  if (!isAddress(to)) throw new Error("FAUCET_GRANT_TO must be a 0x address.");
  if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) throw new Error("FAUCET_GRANT_AMOUNT must be a positive number.");
  const file = path.join(dataDir, "grants.json");
  let grants = {};
  try { grants = JSON.parse(await readFile(file, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const key = `${getAddress(to)}:${amount}`;
  if (grants[key]) return { hash: grants[key], already: true };
  const hash = await send(getAddress(to), parseEther(amount));
  grants[key] = hash;
  await writeFile(file, JSON.stringify(grants, null, 2), { mode: 0o600 });
  return { hash, already: false };
}

export async function startFaucet(config = readConfig()) {
  const wallet = await loadOrCreateWallet(config.dataDir);
  console.log(`Faucet address: ${wallet.address}`);
  const ledger = new ClaimLedger(path.join(config.dataDir, "claims.json"), config.windowMs);
  await ledger.load();
  const provider = config.rpcUrl ? new JsonRpcProvider(config.rpcUrl, TESTNET_CHAIN_ID, { staticNetwork: true }) : null;
  const signer = provider ? wallet.connect(provider) : null;
  const page = await readFile(path.join(here, "public", "index.html"), "utf8");
  let queue = Promise.resolve();
  const nonces = signer ? new NonceKeeper(() => provider.getTransactionCount(wallet.address, "latest")) : null;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://faucet");
    try {
      if (req.method === "GET" && url.pathname === "/") {
        return send(res, 200, page
          .replaceAll("__AMOUNT__", config.amount)
          .replaceAll("__TURNSTILE_SITE_KEY__", config.turnstileSiteKey)
          .replaceAll("__RPC_URL__", config.publicRpcUrl)
          .replaceAll("__EXPLORER_URL__", config.explorerUrl), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { status: "ok" });
      if (req.method === "GET" && url.pathname === "/api/status") {
        let balance = null;
        if (provider) balance = await provider.getBalance(wallet.address).then(formatEther).catch(() => null);
        return send(res, 200, { chainId: TESTNET_CHAIN_ID, faucet: wallet.address, amount: config.amount, windowHours: config.windowMs / 3_600_000, balance, available: Boolean(signer) });
      }
      if (req.method === "POST" && url.pathname === "/api/claim") {
        if (!signer) return send(res, 503, { error: "The faucet is not connected to the testnet yet." });
        const body = await readBody(req);
        const ip = clientIp(req);
        if (!isAddress(String(body.address || ""))) return send(res, 400, { error: "Enter a valid 0x wallet address." });
        const to = getAddress(body.address);
        if (to === wallet.address || /^0x0{40}$/i.test(to)) return send(res, 400, { error: "This address cannot receive from the faucet." });
        if (!(await verifyTurnstile(config.turnstileSecret, body.turnstileToken, ip))) return send(res, 403, { error: "The security check failed. Try again." });
        const wait = Math.max(ledger.waitMs(`a:${to.toLowerCase()}`), ledger.waitMs(`ip:${ip}`));
        if (wait > 0) return send(res, 429, { error: `This wallet or network already claimed. Try again in ${waitText(wait)}.` });
        // One send at a time keeps nonces in order and stops a wallet claiming twice in parallel.
        const run = queue.then(async () => {
          const again = Math.max(ledger.waitMs(`a:${to.toLowerCase()}`), ledger.waitMs(`ip:${ip}`));
          if (again > 0) return { wait: again };
          const block = await provider.getBlock("latest");
          const nonce = await nonces.take();
          let tx;
          try {
            tx = await signer.sendTransaction({ to, value: parseEther(config.amount), nonce, gasLimit: 21_000n, type: 2, ...faucetFees(block?.baseFeePerGas) });
          } catch (error) {
            nonces.reset();
            throw error;
          }
          await ledger.record([`a:${to.toLowerCase()}`, `ip:${ip}`]);
          return { tx };
        });
        queue = run.catch(() => {});
        const result = await run;
        if (result.wait) return send(res, 429, { error: `This wallet or network already claimed. Try again in ${waitText(result.wait)}.` });
        return send(res, 200, { hash: result.tx.hash, amount: config.amount, explorer: `${config.explorerUrl}/tx/${result.tx.hash}` });
      }
      return send(res, 404, { error: "Not found." });
    } catch (error) {
      console.warn("[faucet]", error instanceof Error ? error.message : error);
      return send(res, 500, { error: "The faucet could not send right now. Try again shortly." });
    }
  });
  await new Promise((resolve) => server.listen(config.port, config.host, resolve));
  console.log(`Faucet listening on ${config.host}:${config.port}`);
  if (signer && config.grantTo && config.grantAmount) {
    const run = queue.then(() => sendGrantOnce({
      dataDir: config.dataDir, to: config.grantTo, amount: config.grantAmount,
      send: async (to, value) => {
        const block = await provider.getBlock("latest");
        try {
          const tx = await signer.sendTransaction({ to, value, nonce: await nonces.take(), gasLimit: 21_000n, type: 2, ...faucetFees(block?.baseFeePerGas) });
          return tx.hash;
        } catch (error) { nonces.reset(); throw error; }
      },
    }));
    queue = run.catch(() => {});
    run.then((r) => console.log(r.already ? `Grant already sent: ${r.hash}` : `Grant of ${config.grantAmount} sent to ${config.grantTo}: ${r.hash}`))
      .catch((error) => console.warn("[faucet] grant failed:", error instanceof Error ? error.message : error));
  }
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startFaucet().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
}
