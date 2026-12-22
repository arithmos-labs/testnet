// Arithmos Testnet Ledger Bridge service: attestor and relayer keys on the volume, the action API that
// checks ML-DSA-87 signatures, the engine that executes operations on both chains, and the bridge page
// at testnet-bridge.arithmos.fun. It also runs the post-quantum lane to BNB Smart Chain Testnet (/api/pq/*).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Contract, JsonRpcProvider, ZeroAddress, formatEther, getAddress, isAddress, isHexString, parseEther } from "ethers";
import { ARITHMOS, HEGOTA, ASSETS, BSC_TESTNET, CHAINS, KIND, PQ_LANE, chainById, peerOf } from "../config.mjs";
import { BRIDGE_ABI, PQ_BRIDGE_ABI, accountOf, actionHash, sortAttestors, userOpId } from "../lib.mjs";
import { verifyActionHashSignature } from "../lib-ml-dsa-credential.mjs";
import { account65Of, verifyActionHash65 } from "../lib-ml-dsa-65.mjs";
import { loadOrCreateKeys } from "./keys.mjs";
import { Store } from "./store.mjs";
import { Engine } from "./engine.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..", "web");
const require = createRequire(import.meta.url);
const ethersEntry = require.resolve("ethers");
const ethersBundle = path.join(ethersEntry.slice(0, ethersEntry.lastIndexOf(`${path.sep}node_modules${path.sep}ethers${path.sep}`) + `${path.sep}node_modules${path.sep}ethers`.length), "dist", "ethers.umd.min.js");

const DAY = 24 * 60 * 60 * 1000;
const LIMITS = { actionsPerMinutePerIp: 20, actionsPerMinutePerAccount: 10, claimsPerDayPerIp: 6 };
const PUBLIC_KEY_HEX = 2 + 2592 * 2;
const SIGNATURE_HEX = 2 + 4627 * 2;
const PUBLIC_KEY_65_HEX = 2 + 1952 * 2;
const SIGNATURE_65_HEX = 2 + 3309 * 2;
const PQ_CHAINS = [PQ_LANE.home, PQ_LANE.remote];
const PQ_ASSETS = ASSETS.filter((a) => PQ_LANE.symbols.includes(a.symbol));

export function readConfig(env = process.env) {
  const address = (name) => (env[name] && isAddress(env[name]) ? getAddress(env[name]) : null);
  return {
    port: Number(env.PORT || 8080),
    host: env.HOST || "0.0.0.0",
    dataDir: env.BRIDGE_DATA_DIR || "/var/lib/bridge",
    bridges: { [ARITHMOS.chainId]: address("BRIDGE_ARITHMOS_ADDRESS"), [HEGOTA.chainId]: address("BRIDGE_HEGOTA_ADDRESS") },
    tusd: address("BRIDGE_TUSD_ADDRESS"),
    // Post-quantum lane (tARITHM between Arithmos Testnet and BNB Smart Chain testnet), optional.
    pqBridges: { [PQ_LANE.home.chainId]: address("BRIDGE_PQ_ARITHMOS_ADDRESS"), [PQ_LANE.remote.chainId]: address("BRIDGE_PQ_BSC_ADDRESS") },
    turnstileSiteKey: env.TURNSTILE_SITE_KEY || "",
    turnstileSecret: env.TURNSTILE_SECRET_KEY || "",
    engineEnabled: env.BRIDGE_ENGINE_ENABLED !== "false",
  };
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" };
function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": type.startsWith("application/json") ? "no-store" : "public, max-age=300", "x-content-type-options": "nosniff" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function clientIp(req) {
  return String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
}
async function readJson(req, limit = 40_000) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw Object.assign(new Error("Request too large."), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw Object.assign(new Error("Send JSON."), { status: 400 }); }
}
async function verifyTurnstile(secret, token, ip) {
  if (!secret) return true;
  if (!token || typeof token !== "string" || token.length > 2048) return false;
  try {
    const form = new URLSearchParams({ secret, response: token, remoteip: ip });
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form, signal: AbortSignal.timeout(10_000) });
    return Boolean((await response.json())?.success);
  } catch { return false; }
}
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

export async function startService(config = readConfig()) {
  config = { ...config, pqBridges: config.pqBridges || {} };
  const keys = await loadOrCreateKeys(config.dataDir);
  const attestors = sortAttestors(keys.attestors.map((w) => w.address));
  console.log(`[bridge] attestors ${attestors.join(", ")}`);
  console.log(`[bridge] relayer ${keys.relayer.address}`);
  const tag = config.bridges[HEGOTA.chainId] ? `${config.bridges[HEGOTA.chainId].slice(2, 10)}-${(config.bridges[ARITHMOS.chainId] || "").slice(2, 10)}`.toLowerCase() : "";
  const store = await new Store(config.dataDir, tag).load();
  const providers = Object.fromEntries(CHAINS.map((chain) => [chain.chainId, new JsonRpcProvider(chain.rpcUrl, chain.chainId, { staticNetwork: true, cacheTimeout: -1 })]));
  const configured = Boolean(config.bridges[ARITHMOS.chainId] && config.bridges[HEGOTA.chainId] && config.tusd);
  const bridge = (chainId) => new Contract(config.bridges[chainId], BRIDGE_ABI, providers[chainId]);

  let engine = null;
  if (configured && config.engineEnabled !== false) {
    const sides = Object.fromEntries(CHAINS.map((chain) => [chain.chainId, { chain, provider: providers[chain.chainId], bridge: config.bridges[chain.chainId] }]));
    engine = new Engine({ sides, attestors: keys.attestors, relayer: keys.relayer, store });
    engine.start();
  } else {
    console.log("[bridge] setup mode: set BRIDGE_ARITHMOS_ADDRESS, BRIDGE_HEGOTA_ADDRESS and BRIDGE_TUSD_ADDRESS to start");
  }

  // The ERC-20 of each coin on the chain that is not its home, read once from the bridges.
  const tokens = {};
  if (configured) {
    for (const chain of CHAINS) {
      tokens[chain.chainId] = {};
      for (const a of ASSETS.filter((x) => x.home !== chain.chainId)) {
        tokens[chain.chainId][a.symbol] = await bridge(chain.chainId).tokenOf(a.id).catch(() => null);
      }
    }
  }
  const publicChain = (c) => ({ chainId: c.chainId, name: c.name, rpcUrl: c.publicRpcUrl, explorer: c.explorer, native: c.native, confirmations: c.confirmations });
  const publicAsset = (a) => ({ id: a.id, symbol: a.symbol, name: a.name, home: a.home, claim: parseEther(a.claim).toString() });
  const publicRecord = (r) => ({ ...r, ip: undefined, pq: undefined });

  async function accountView(account) {
    const chains = {};
    await Promise.all(CHAINS.map(async (chain) => {
      const b = bridge(chain.chainId);
      const [nonce, ...rest] = await Promise.all([b.accountNonce(account), ...ASSETS.flatMap((a) => [b.balanceOf(account, a.id), b.lastClaim(account, a.id)])]);
      const assets = {};
      ASSETS.forEach((a, i) => {
        const last = Number(rest[i * 2 + 1]);
        assets[a.symbol] = { balance: rest[i * 2].toString(), nextClaimAt: a.home === chain.chainId ? (last ? (last + 86_400) * 1000 : 0) : null };
      });
      chains[chain.chainId] = { nonce: nonce.toString(), assets, pending: Boolean(store.pendingFor(account, chain.chainId)) };
    }));
    return { account, chains };
  }

  async function acceptAction(body, ip) {
    if (!configured) throw new HttpError(503, "The bridge is being set up.");
    const { publicKey, signature, action = {}, turnstileToken } = body || {};
    if (typeof publicKey !== "string" || !isHexString(publicKey) || publicKey.length !== PUBLIC_KEY_HEX) throw new HttpError(400, "Send the ML-DSA-87 public key as hex.");
    if (typeof signature !== "string" || !isHexString(signature) || signature.length !== SIGNATURE_HEX) throw new HttpError(400, "Send the ML-DSA-87 signature as hex.");
    const account = accountOf(publicKey).toLowerCase();
    const chain = chainById(action.chainId);
    if (!chain) throw new HttpError(400, "Unknown chain.");
    const asset = ASSETS.find((a) => a.symbol === action.asset);
    if (!asset) throw new HttpError(400, "Unknown asset.");
    const kind = action.kind;
    if (!["claim", "bridge", "transfer", "withdraw"].includes(kind)) throw new HttpError(400, "Unknown action.");
    let amount;
    try { amount = BigInt(action.amount); } catch { throw new HttpError(400, "Amount must be an integer in wei."); }
    if (amount <= 0n) throw new HttpError(400, "Amount must be more than zero.");
    if (!/^\d+$/.test(String(action.nonce))) throw new HttpError(400, "Nonce is missing.");
    const nonce = BigInt(action.nonce);
    let peerChainId = 0, peerAccount = ZeroAddress, recipient = ZeroAddress;
    if (kind === "claim") {
      if (asset.home !== chain.chainId) throw new HttpError(400, `${asset.symbol} is claimed on ${chainById(asset.home).name}.`);
      if (amount !== parseEther(asset.claim)) throw new HttpError(400, `A claim is ${asset.claim} ${asset.symbol}.`);
    } else if (kind === "bridge") {
      peerChainId = peerOf(chain).chainId;
      peerAccount = action.peerAccount ? String(action.peerAccount).toLowerCase() : account;
      if (!isAddress(peerAccount) || peerAccount === ZeroAddress) throw new HttpError(400, "The receiving Ledger must be a 0x address.");
    } else if (kind === "transfer") {
      peerAccount = String(action.peerAccount || "").toLowerCase();
      if (!isAddress(peerAccount) || peerAccount === ZeroAddress) throw new HttpError(400, "Enter the 0x address of the Ledger to send to.");
      if (peerAccount === account) throw new HttpError(400, "That is your own Ledger.");
    } else {
      // On its home chain the coin itself is sent; elsewhere its ERC-20 (BridgedToken) is.
      if (!isAddress(action.recipient || "")) throw new HttpError(400, "Enter the 0x wallet address to send to.");
      recipient = getAddress(action.recipient);
    }

    const kindCode = kind === "bridge" ? KIND.out : KIND[kind];
    const hash = actionHash({ chainId: chain.chainId, bridge: config.bridges[chain.chainId], account, nonce, kind: kindCode, asset: asset.id, amount, peerChainId, peerAccount, recipient });
    if (!verifyActionHashSignature(Uint8Array.from(Buffer.from(publicKey.slice(2), "hex")), signature, hash)) throw new HttpError(401, "The ML-DSA-87 signature does not match this action.");

    if (store.hit(`ip:${ip}`, 60_000) >= LIMITS.actionsPerMinutePerIp || store.hit(`acct:${account}`, 60_000) >= LIMITS.actionsPerMinutePerAccount) throw new HttpError(429, "Too many actions. Wait a minute and try again.");
    if (store.pendingFor(account, chain.chainId)) throw new HttpError(409, `Your previous action on ${chain.name} is still being processed. Try again in a few seconds.`);
    const b = bridge(chain.chainId);
    const onChainNonce = await b.accountNonce(account);
    if (onChainNonce !== nonce) throw new HttpError(409, "This action was signed for an older account state. Try again.");
    if (kind === "claim") {
      if (store.hit(`claim-ip:${ip}:${asset.symbol}`, DAY) >= LIMITS.claimsPerDayPerIp) throw new HttpError(429, `This network already claimed ${asset.symbol} several times today.`);
      const last = Number(await b.lastClaim(account, asset.id));
      if (last && Date.now() / 1000 < last + 86_400) throw new HttpError(429, `You already claimed ${asset.symbol} in the last 24 hours.`);
      if (asset.homeToken !== "tUSD" && (await b.pool(asset.id)) < amount) throw new HttpError(503, `${asset.symbol} claims are paused while the pool is refilled.`);
      if (!(await verifyTurnstile(config.turnstileSecret, turnstileToken, ip))) throw new HttpError(403, "The security check failed. Try again.");
      store.hit(`claim-ip:${ip}:${asset.symbol}`, DAY, true);
    } else if ((await b.balanceOf(account, asset.id)) < amount) {
      throw new HttpError(400, `Not enough ${asset.symbol} on ${chain.name}.`);
    }
    store.hit(`ip:${ip}`, 60_000, true);
    store.hit(`acct:${account}`, 60_000, true);

    const record = {
      id: userOpId(chain.chainId, account, nonce), kind, account, asset: asset.id, symbol: asset.symbol, amount: amount.toString(),
      nonce: nonce.toString(), chainId: chain.chainId, peerChainId: kind === "bridge" ? peerChainId : 0,
      peerAccount: kind === "bridge" || kind === "transfer" ? peerAccount : undefined, recipient: kind === "withdraw" ? recipient : undefined,
      mldsa: "verified", state: "queued", createdAt: Date.now(),
    };
    if (store.get(record.id)) throw new HttpError(409, "This action was already sent.");
    store.put(record);
    await store.save();
    return record;
  }

  /* ---------- post-quantum lane: tARITHM between Arithmos Testnet and BNB Smart Chain testnet ---------- */
  // On BSC testnet a Ledger's ML-DSA-65 signature is verified by the contract itself (BEP-736 precompile);
  // this service only relays it and pays the gas. Arrivals from Arithmos are confirmed by 2 of 3 attestors.
  const pqConfigured = Boolean(config.pqBridges[PQ_LANE.home.chainId] && config.pqBridges[PQ_LANE.remote.chainId]);
  const pqProviders = {
    [PQ_LANE.home.chainId]: providers[PQ_LANE.home.chainId],
    [PQ_LANE.remote.chainId]: new JsonRpcProvider(PQ_LANE.remote.rpcUrl, PQ_LANE.remote.chainId, { staticNetwork: true, cacheTimeout: -1 }),
  };
  const pqBridge = (chainId) => new Contract(config.pqBridges[chainId], Number(chainId) === PQ_LANE.remote.chainId ? PQ_BRIDGE_ABI : BRIDGE_ABI, pqProviders[chainId]);
  let pqStore = null, pqEngine = null, pqToken = null;
  if (pqConfigured) {
    const pqTag = `pq-${config.pqBridges[PQ_LANE.remote.chainId].slice(2, 10)}-${config.pqBridges[PQ_LANE.home.chainId].slice(2, 10)}`.toLowerCase();
    pqStore = await new Store(config.dataDir, pqTag).load();
    pqToken = await pqBridge(PQ_LANE.remote.chainId).token().catch(() => null);
    if (config.engineEnabled !== false) {
      const sides = Object.fromEntries(PQ_CHAINS.map((chain) => [chain.chainId, { chain, provider: pqProviders[chain.chainId], bridge: config.pqBridges[chain.chainId] }]));
      pqEngine = new Engine({ sides, attestors: keys.attestors, relayer: keys.relayer, store: pqStore, log: (line) => console.log(line.replace("[bridge]", "[bridge:pq]")) });
      pqEngine.start();
    }
  }

  async function pqAccountView(home, remote) {
    const chains = {};
    const a = PQ_ASSETS[0];
    if (home) {
      const b = pqBridge(PQ_LANE.home.chainId);
      const [nonce, bal, last] = await Promise.all([b.accountNonce(home), b.balanceOf(home, a.id), b.lastClaim(home, a.id)]);
      chains[PQ_LANE.home.chainId] = { account: home, nonce: nonce.toString(), assets: { [a.symbol]: { balance: bal.toString(), nextClaimAt: Number(last) ? (Number(last) + 86_400) * 1000 : 0 } }, pending: Boolean(pqStore.pendingFor(home, PQ_LANE.home.chainId)) };
    }
    if (remote) {
      const b = pqBridge(PQ_LANE.remote.chainId);
      const [nonce, bal] = await Promise.all([b.accountNonce(remote), b.balanceOf(remote, a.id)]);
      chains[PQ_LANE.remote.chainId] = { account: remote, nonce: nonce.toString(), assets: { [a.symbol]: { balance: bal.toString(), nextClaimAt: null } }, pending: Boolean(pqStore.pendingFor(remote, PQ_LANE.remote.chainId)) };
    }
    return { chains };
  }

  async function acceptPqAction(body, ip) {
    if (!pqConfigured) throw new HttpError(503, "The BNB Smart Chain testnet lane is being set up.");
    const { publicKey, signature, action = {}, turnstileToken } = body || {};
    const chain = PQ_CHAINS.find((c) => c.chainId === Number(action.chainId));
    if (!chain) throw new HttpError(400, "Unknown chain.");
    const onBsc = chain.chainId === PQ_LANE.remote.chainId;
    const asset = PQ_ASSETS.find((a) => a.symbol === action.asset);
    if (!asset) throw new HttpError(400, `Only ${PQ_LANE.symbols.join(", ")} moves on this lane.`);
    const kind = action.kind;
    if (!(onBsc ? ["bridge", "transfer", "withdraw"] : ["claim", "bridge", "transfer", "withdraw"]).includes(kind)) throw new HttpError(400, "Unknown action.");
    const [pkHex, sigHex, scheme] = onBsc ? [PUBLIC_KEY_65_HEX, SIGNATURE_65_HEX, "ML-DSA-65"] : [PUBLIC_KEY_HEX, SIGNATURE_HEX, "ML-DSA-87"];
    if (typeof publicKey !== "string" || !isHexString(publicKey) || publicKey.length !== pkHex) throw new HttpError(400, `Send the ${scheme} public key as hex.`);
    if (typeof signature !== "string" || !isHexString(signature) || signature.length !== sigHex) throw new HttpError(400, `Send the ${scheme} signature as hex.`);
    const account = (onBsc ? account65Of(publicKey) : accountOf(publicKey)).toLowerCase();
    let amount;
    try { amount = BigInt(action.amount); } catch { throw new HttpError(400, "Amount must be an integer in wei."); }
    if (amount <= 0n) throw new HttpError(400, "Amount must be more than zero.");
    if (!/^\d+$/.test(String(action.nonce))) throw new HttpError(400, "Nonce is missing.");
    const nonce = BigInt(action.nonce);
    let peerChainId = 0, peerAccount = ZeroAddress, recipient = ZeroAddress;
    if (kind === "claim") {
      if (amount !== parseEther(asset.claim)) throw new HttpError(400, `A claim is ${asset.claim} ${asset.symbol}.`);
    } else if (kind === "bridge" || kind === "transfer") {
      // A bridge names the receiving Ledger on the other chain: its ML-DSA-65 Ledger on BSC, or its ML-DSA-87 Ledger on Arithmos.
      peerChainId = kind === "bridge" ? (onBsc ? PQ_LANE.home.chainId : PQ_LANE.remote.chainId) : 0;
      peerAccount = String(action.peerAccount || "").toLowerCase();
      if (!isAddress(peerAccount) || peerAccount === ZeroAddress) throw new HttpError(400, kind === "bridge" ? "Enter the receiving Ledger address on the other chain." : "Enter the 0x address of the Ledger to send to.");
      if (kind === "transfer" && peerAccount === account) throw new HttpError(400, "That is your own Ledger.");
    } else {
      if (!isAddress(action.recipient || "")) throw new HttpError(400, "Enter the 0x wallet address to send to.");
      recipient = getAddress(action.recipient);
    }

    const kindCode = kind === "bridge" ? KIND.out : KIND[kind];
    const hash = actionHash({ chainId: chain.chainId, bridge: config.pqBridges[chain.chainId], account, nonce, kind: kindCode, asset: asset.id, amount, peerChainId, peerAccount, recipient });
    const valid = onBsc
      ? verifyActionHash65(publicKey, signature, hash)
      : verifyActionHashSignature(Uint8Array.from(Buffer.from(publicKey.slice(2), "hex")), signature, hash);
    if (!valid) throw new HttpError(401, `The ${scheme} signature does not match this action.`);

    if (pqStore.hit(`ip:${ip}`, 60_000) >= LIMITS.actionsPerMinutePerIp || pqStore.hit(`acct:${account}`, 60_000) >= LIMITS.actionsPerMinutePerAccount) throw new HttpError(429, "Too many actions. Wait a minute and try again.");
    if (pqStore.pendingFor(account, chain.chainId)) throw new HttpError(409, `Your previous action on ${chain.name} is still being processed. Try again in a few seconds.`);
    const b = pqBridge(chain.chainId);
    if ((await b.accountNonce(account)) !== nonce) throw new HttpError(409, "This action was signed for an older account state. Try again.");
    if (kind === "claim") {
      if (pqStore.hit(`claim-ip:${ip}:${asset.symbol}`, DAY) >= LIMITS.claimsPerDayPerIp) throw new HttpError(429, `This network already claimed ${asset.symbol} several times today.`);
      const last = Number(await b.lastClaim(account, asset.id));
      if (last && Date.now() / 1000 < last + 86_400) throw new HttpError(429, `You already claimed ${asset.symbol} in the last 24 hours.`);
      if ((await b.pool(asset.id)) < amount) throw new HttpError(503, `${asset.symbol} claims are paused while the pool is refilled.`);
      if (!(await verifyTurnstile(config.turnstileSecret, turnstileToken, ip))) throw new HttpError(403, "The security check failed. Try again.");
      pqStore.hit(`claim-ip:${ip}:${asset.symbol}`, DAY, true);
    } else if ((await b.balanceOf(account, asset.id)) < amount) {
      throw new HttpError(400, `Not enough ${asset.symbol} on ${chain.name}.`);
    }
    pqStore.hit(`ip:${ip}`, 60_000, true);
    pqStore.hit(`acct:${account}`, 60_000, true);

    const record = {
      id: userOpId(chain.chainId, account, nonce), kind, account, asset: asset.id, symbol: asset.symbol, amount: amount.toString(),
      nonce: nonce.toString(), chainId: chain.chainId, peerChainId: kind === "bridge" ? peerChainId : 0,
      peerAccount: kind === "bridge" || kind === "transfer" ? peerAccount : undefined, recipient: kind === "withdraw" ? recipient : undefined,
      // On BSC the signature itself goes on-chain; on Arithmos the attestors checked it here.
      mldsa: onBsc ? "ML-DSA-65, verified on-chain by BNB Smart Chain" : "ML-DSA-87, verified by the attestors",
      pq: onBsc ? { publicKey, signature } : undefined,
      state: "queued", createdAt: Date.now(),
    };
    if (pqStore.get(record.id)) throw new HttpError(409, "This action was already sent.");
    pqStore.put(record);
    await pqStore.save();
    return record;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://bridge");
    try {
      if (url.pathname === "/api/action" && req.method === "POST") {
        const record = await acceptAction(await readJson(req), clientIp(req));
        return send(res, 202, { action: publicRecord(record) });
      }
      if (url.pathname === "/api/pq/action" && req.method === "POST") {
        const record = await acceptPqAction(await readJson(req, 40_000), clientIp(req));
        return send(res, 202, { action: publicRecord(record) });
      }
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
      if (url.pathname === "/api/pq/config") {
        return send(res, 200, {
          configured: pqConfigured, chains: PQ_CHAINS.map(publicChain), bridges: config.pqBridges, token: pqToken,
          verifier: PQ_LANE.remote.mlDsa65Verifier, assets: PQ_ASSETS.map(publicAsset), kinds: KIND, turnstileSiteKey: config.turnstileSiteKey,
        });
      }
      if (url.pathname === "/api/pq/account") {
        if (!pqConfigured) return send(res, 503, { error: "The BNB Smart Chain testnet lane is being set up." });
        const home = String(url.searchParams.get("arithmos") || "").toLowerCase(), remote = String(url.searchParams.get("bsc") || "").toLowerCase();
        if ((home && !isAddress(home)) || (remote && !isAddress(remote)) || (!home && !remote)) return send(res, 400, { error: "Pass arithmos=<Ledger address> and/or bsc=<Ledger address>." });
        return send(res, 200, await pqAccountView(home || null, remote || null));
      }
      if (url.pathname === "/api/pq/actions") {
        if (!pqConfigured) return send(res, 503, { error: "The BNB Smart Chain testnet lane is being set up." });
        const id = url.searchParams.get("id"), account = url.searchParams.get("account");
        if (id && isHexString(id, 32)) { const r = pqStore.get(id.toLowerCase()) || pqStore.get(id); return send(res, r ? 200 : 404, r ? { action: publicRecord(r) } : { error: "Not found." }); }
        if (account && isAddress(account)) return send(res, 200, { actions: pqStore.byAccount(account).map(publicRecord) });
        return send(res, 400, { error: "Pass id=<action ID> or account=<Ledger address>." });
      }
      if (url.pathname === "/healthz") return send(res, 200, { status: "ok" });
      if (url.pathname === "/api/config") {
        return send(res, 200, { configured, chains: CHAINS.map(publicChain), bridges: config.bridges, tusd: config.tusd, tokens, assets: ASSETS.map(publicAsset), kinds: KIND, turnstileSiteKey: config.turnstileSiteKey });
      }
      if (url.pathname === "/api/status") {
        const gas = {}, pools = {};
        await Promise.all(CHAINS.map(async (chain) => {
          gas[chain.chainId] = await providers[chain.chainId].getBalance(keys.relayer.address).then(formatEther).catch(() => null);
          if (configured) {
            pools[chain.chainId] = {};
            for (const a of ASSETS.filter((x) => x.home === chain.chainId && x.homeToken !== "tUSD")) {
              pools[chain.chainId][a.symbol] = await bridge(chain.chainId).pool(a.id).then(formatEther).catch(() => null);
            }
          }
        }));
        const pq = pqConfigured ? {
          running: Boolean(pqEngine?.running), open: pqStore.open().length, lastTick: pqEngine?.lastTick ?? null, lastError: pqEngine?.lastError ?? null,
          relayerGas: await pqProviders[PQ_LANE.remote.chainId].getBalance(keys.relayer.address).then(formatEther).catch(() => null),
          pool: await pqBridge(PQ_LANE.home.chainId).pool(PQ_ASSETS[0].id).then(formatEther).catch(() => null),
        } : { configured: false };
        return send(res, 200, { configured, running: Boolean(engine?.running), attestors, relayer: keys.relayer.address, relayerGas: gas, pools, open: store.open().length, lastTick: engine?.lastTick ?? null, lastError: engine?.lastError ?? null, pq });
      }
      if (url.pathname === "/api/account") {
        const id = String(url.searchParams.get("id") || "").toLowerCase();
        if (!isAddress(id)) return send(res, 400, { error: "Pass id=<Ledger address>." });
        if (!configured) return send(res, 503, { error: "The bridge is being set up." });
        return send(res, 200, await accountView(id));
      }
      if (url.pathname === "/api/ledger") {
        // Whether an address has been used as a Ledger here, so the page can warn before sending to a wallet address.
        const id = String(url.searchParams.get("id") || "").toLowerCase();
        if (!isAddress(id)) return send(res, 400, { error: "Pass id=<Ledger address>." });
        if (!configured) return send(res, 503, { error: "The bridge is being set up." });
        if (store.all().some((r) => r.account === id)) return send(res, 200, { address: id, known: true });
        const view = await accountView(id);
        const known = Object.values(view.chains).some((c) => c.nonce !== "0" || Object.values(c.assets).some((x) => x.balance !== "0"));
        return send(res, 200, { address: id, known });
      }
      if (url.pathname === "/api/bridges") {
        // Public feed of recent bridges from every Ledger, so anyone can see the bridge working.
        const { recent, total, delivered } = store.bridges();
        return send(res, 200, { total, delivered, bridges: recent.map(publicRecord) });
      }
      if (url.pathname === "/api/actions") {
        const id = url.searchParams.get("id"), account = url.searchParams.get("account");
        if (id && isHexString(id, 32)) { const r = store.get(id.toLowerCase()) || store.get(id); return send(res, r ? 200 : 404, r ? { action: publicRecord(r) } : { error: "Not found." }); }
        if (account && isAddress(account)) return send(res, 200, { actions: store.byAccount(account).map(publicRecord) });
        return send(res, 400, { error: "Pass id=<action ID> or account=<Ledger address>." });
      }
      if (url.pathname === "/vendor/ethers.umd.min.js") return send(res, 200, await readFile(ethersBundle), TYPES[".js"]);
      const file = url.pathname === "/" ? "index.html" : url.pathname === "/bridges" ? "bridges.html" : url.pathname === "/bsc" ? "bsc.html" : url.pathname.slice(1);
      if (!/^[a-z0-9-]+\.(html|js|css|svg|png|ico|woff2)$/.test(file)) return send(res, 404, "Not found", "text/plain; charset=utf-8");
      return send(res, 200, await readFile(path.join(webDir, file)), TYPES[path.extname(file)]);
    } catch (error) {
      if (error.status) return send(res, error.status, { error: error.message });
      if (error.code === "ENOENT") return send(res, 404, "Not found", "text/plain; charset=utf-8");
      console.warn("[bridge]", error.message);
      return send(res, 500, { error: "Something went wrong. Try again shortly." });
    }
  });
  await new Promise((resolve) => server.listen(config.port, config.host, resolve));
  console.log(`[bridge] listening on ${config.host}:${config.port}`);
  return { server, engine, pqEngine, keys, store, pqStore, close: () => { engine?.stop(); pqEngine?.stop(); server.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startService().catch((error) => { console.error(error); process.exit(1); });
}
