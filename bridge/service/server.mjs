// Arithmos Testnet Ledger service: attestor and relayer keys on the volume, the action API that checks every Ledger
// signature (ML-DSA-87; on BNB Smart Chain testnet also the ML-DSA-65 signature the chain verifies itself), the engine that executes operations on the hub and
// every spoke, and the page at testnet-bridge.arithmos.fun.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Contract, JsonRpcProvider, ZeroAddress, ZeroHash, formatEther, getAddress, isAddress, isHexString, keccak256, parseEther } from "ethers";
import { ASSETS, BSC_TESTNET, CHAINS, HEGOTA, HUB, KIND, chainById } from "../config.mjs";
import { abiFor, accountOf, actionHash, linkHash, sortAttestors, userOpId } from "../lib.mjs";
import { verifyActionHashSignature } from "../lib-ml-dsa-credential.mjs";
import { verifyActionHash65 } from "../lib-ml-dsa-65.mjs";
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

export function readConfig(env = process.env) {
  const address = (name) => (env[name] && isAddress(env[name]) ? getAddress(env[name]) : null);
  return {
    port: Number(env.PORT || 8080),
    host: env.HOST || "0.0.0.0",
    dataDir: env.BRIDGE_DATA_DIR || "/var/lib/bridge",
    // The hub on Arithmos Testnet and one spoke per other chain. A spoke without an address is not offered.
    bridges: { [HUB.chainId]: address("BRIDGE_HUB_ADDRESS"), [HEGOTA.chainId]: address("BRIDGE_HEGOTA_ADDRESS"), [BSC_TESTNET.chainId]: address("BRIDGE_BSC_ADDRESS") },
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
  const keys = await loadOrCreateKeys(config.dataDir);
  const attestors = sortAttestors(keys.attestors.map((w) => w.address));
  console.log(`[bridge] attestors ${attestors.join(", ")}`);
  console.log(`[bridge] relayer ${keys.relayer.address}`);
  const configured = Boolean(config.bridges[HUB.chainId]);
  // The chains offered: the hub and every spoke that has an address.
  const live = CHAINS.filter((c) => config.bridges[c.chainId]);
  const store = await new Store(config.dataDir, configured ? `hub-${config.bridges[HUB.chainId].slice(2, 10).toLowerCase()}` : "").load();
  const providers = Object.fromEntries(CHAINS.map((chain) => [chain.chainId, new JsonRpcProvider(chain.rpcUrl, chain.chainId, { staticNetwork: true, cacheTimeout: -1 })]));
  const bridge = (chainId) => new Contract(config.bridges[chainId], abiFor(chainById(chainId)), providers[chainId]);

  let engine = null;
  if (configured && config.engineEnabled !== false) {
    const sides = Object.fromEntries(live.map((chain) => [chain.chainId, { chain, provider: providers[chain.chainId], bridge: config.bridges[chain.chainId] }]));
    engine = new Engine({ sides, attestors: keys.attestors, relayer: keys.relayer, store });
    engine.start();
  } else {
    console.log("[bridge] setup mode: set BRIDGE_HUB_ADDRESS (and BRIDGE_HEGOTA_ADDRESS, BRIDGE_BSC_ADDRESS for the spokes) to start");
  }

  // The ERC-20 of each coin on each chain: the reserve tokens on the hub, the bridged tokens on the spokes.
  const tokens = {};
  if (configured) {
    for (const chain of live) {
      tokens[chain.chainId] = {};
      for (const a of ASSETS) tokens[chain.chainId][a.symbol] = a.native && chain.hub ? null : await bridge(chain.chainId).tokenOf(a.id).catch(() => null);
    }
  }
  const publicChain = (c) => ({ chainId: c.chainId, name: c.name, short: c.short, rpcUrl: c.publicRpcUrl, explorer: c.explorer, native: c.native, confirmations: c.confirmations, scheme: c.scheme, hub: Boolean(c.hub), pq: Boolean(c.pq) });
  const publicAsset = (a) => ({ id: a.id, symbol: a.symbol, name: a.name, native: a.native, claim: parseEther(a.claim).toString() });
  const publicRecord = (r) => ({ ...r, ip: undefined, pq: undefined });

  /** Balances and nonces of a Ledger on every chain, all under its one ML-DSA-87 address. */
  async function accountView(account) {
    const chains = {};
    await Promise.all(live.map(async (chain) => {
      const who = account;
      const b = bridge(chain.chainId);
      const reads = [b.accountNonce(who), ...ASSETS.map((a) => b.balanceOf(who, a.id))];
      if (chain.hub) reads.push(...ASSETS.map((a) => b.lastClaim(who, a.id)));
      const [nonce, ...rest] = await Promise.all(reads);
      const assets = {};
      ASSETS.forEach((a, i) => {
        const last = chain.hub ? Number(rest[ASSETS.length + i]) : 0;
        assets[a.symbol] = { balance: rest[i].toString(), nextClaimAt: chain.hub ? (last ? (last + 86_400) * 1000 : 0) : null };
      });
      chains[chain.chainId] = { account: who, nonce: nonce.toString(), assets, pending: Boolean(store.pendingFor(who, chain.chainId)) };
    }));
    return { account, chains };
  }

  async function acceptAction(body, ip) {
    if (!configured) throw new HttpError(503, "The bridge is being set up.");
    const { publicKey, signature, action = {}, turnstileToken } = body || {};
    const chain = live.find((c) => c.chainId === Number(action.chainId));
    if (!chain) throw new HttpError(400, "Unknown chain.");
    const asset = ASSETS.find((a) => a.symbol === action.asset);
    if (!asset) throw new HttpError(400, "Unknown asset.");
    const kind = action.kind;
    if (!(chain.hub ? ["claim", "bridge", "transfer", "withdraw"] : ["bridge", "transfer", "withdraw"]).includes(kind)) throw new HttpError(400, kind === "claim" ? `Coins are claimed on ${HUB.name}.` : "Unknown action.");
    if (typeof publicKey !== "string" || !isHexString(publicKey) || publicKey.length !== PUBLIC_KEY_HEX) throw new HttpError(400, "Send the ML-DSA-87 public key as hex.");
    const sigHex = chain.pq ? SIGNATURE_65_HEX : SIGNATURE_HEX;
    if (typeof signature !== "string" || !isHexString(signature) || signature.length !== sigHex) throw new HttpError(400, `Send the ${chain.scheme} signature as hex.`);
    const account = accountOf(publicKey).toLowerCase();
    // On BNB Smart Chain the Ledger also sends its ML-DSA-65 key and an ML-DSA-87 signature linking that key to its address.
    const { link } = body || {};
    if (chain.pq) {
      if (!link || typeof link.publicKey65 !== "string" || !isHexString(link.publicKey65) || link.publicKey65.length !== PUBLIC_KEY_65_HEX
        || typeof link.signature !== "string" || !isHexString(link.signature) || link.signature.length !== SIGNATURE_HEX) throw new HttpError(400, "Send the ML-DSA-65 key and its link signature.");
      const lh = linkHash({ chainId: chain.chainId, bridge: config.bridges[chain.chainId], account, publicKey65: link.publicKey65 });
      if (!verifyActionHashSignature(Uint8Array.from(Buffer.from(publicKey.slice(2), "hex")), link.signature, lh)) throw new HttpError(401, "The ML-DSA-87 signature does not link this ML-DSA-65 key.");
      const linked = await bridge(chain.chainId).keyOf(account);
      if (linked !== ZeroHash && linked !== keccak256(link.publicKey65)) throw new HttpError(409, "This Ledger has a different ML-DSA-65 key linked on BNB Smart Chain.");
    }
    let amount;
    try { amount = BigInt(action.amount); } catch { throw new HttpError(400, "Amount must be an integer in wei."); }
    if (amount <= 0n) throw new HttpError(400, "Amount must be more than zero.");
    if (!/^\d+$/.test(String(action.nonce))) throw new HttpError(400, "Nonce is missing.");
    const nonce = BigInt(action.nonce);
    let peerChainId = 0, peerAccount = ZeroAddress, recipient = ZeroAddress;
    if (kind === "claim") {
      if (amount !== parseEther(asset.claim)) throw new HttpError(400, `A claim is ${asset.claim} ${asset.symbol}.`);
    } else if (kind === "bridge") {
      const dest = live.find((c) => c.chainId === Number(action.peerChainId));
      if (!dest || dest.chainId === chain.chainId) throw new HttpError(400, "Choose a destination chain.");
      peerChainId = dest.chainId;
      // The receiving Ledger: the same address on every chain, your own unless another Ledger is named.
      peerAccount = action.peerAccount ? String(action.peerAccount).toLowerCase() : account;
      if (!isAddress(peerAccount) || peerAccount === ZeroAddress) throw new HttpError(400, `Enter the receiving Ledger address on ${dest.name}.`);
    } else if (kind === "transfer") {
      peerAccount = String(action.peerAccount || "").toLowerCase();
      if (!isAddress(peerAccount) || peerAccount === ZeroAddress) throw new HttpError(400, "Enter the 0x address of the Ledger to send to.");
      if (peerAccount === account) throw new HttpError(400, "That is your own Ledger.");
    } else {
      if (!isAddress(action.recipient || "")) throw new HttpError(400, "Enter the 0x wallet address to send to.");
      recipient = getAddress(action.recipient);
    }

    const kindCode = kind === "bridge" ? KIND.out : KIND[kind];
    const hash = actionHash({ chainId: chain.chainId, bridge: config.bridges[chain.chainId], account, nonce, kind: kindCode, asset: asset.id, amount, peerChainId, peerAccount, recipient });
    const valid = chain.pq
      ? verifyActionHash65(link.publicKey65, signature, hash)
      : verifyActionHashSignature(Uint8Array.from(Buffer.from(publicKey.slice(2), "hex")), signature, hash);
    if (!valid) throw new HttpError(401, `The ${chain.scheme} signature does not match this action.`);

    if (store.hit(`ip:${ip}`, 60_000) >= LIMITS.actionsPerMinutePerIp || store.hit(`acct:${account}`, 60_000) >= LIMITS.actionsPerMinutePerAccount) throw new HttpError(429, "Too many actions. Wait a minute and try again.");
    if (store.pendingFor(account, chain.chainId)) throw new HttpError(409, `Your previous action on ${chain.name} is still being processed. Try again in a few seconds.`);
    const b = bridge(chain.chainId);
    if ((await b.accountNonce(account)) !== nonce) throw new HttpError(409, "This action was signed for an older account state. Try again.");
    if (kind === "claim") {
      if (store.hit(`claim-ip:${ip}:${asset.symbol}`, DAY) >= LIMITS.claimsPerDayPerIp) throw new HttpError(429, `This network already claimed ${asset.symbol} several times today.`);
      const last = Number(await b.lastClaim(account, asset.id));
      if (last && Date.now() / 1000 < last + 86_400) throw new HttpError(429, `You already claimed ${asset.symbol} in the last 24 hours.`);
      if ((await b.pool(asset.id)) < amount) throw new HttpError(503, `${asset.symbol} claims are paused while the reserve is refilled.`);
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
      via: kind === "bridge" && !chain.hub && !chainById(peerChainId).hub ? HUB.chainId : undefined,
      // On BNB Smart Chain the signature itself goes on-chain; elsewhere the attestors checked it here.
      mldsa: chain.pq ? "ML-DSA-65, verified on-chain by BNB Smart Chain" : "ML-DSA-87, verified by the attestors",
      pq: chain.pq ? { publicKey: link.publicKey65, signature, linkSignature: link.signature } : undefined,
      state: "queued", createdAt: Date.now(),
    };
    if (store.get(record.id)) throw new HttpError(409, "This action was already sent.");
    store.put(record);
    await store.save();
    return record;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://bridge");
    try {
      if (url.pathname === "/api/action" && req.method === "POST") {
        const record = await acceptAction(await readJson(req), clientIp(req));
        return send(res, 202, { action: publicRecord(record) });
      }
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
      if (url.pathname === "/healthz") return send(res, 200, { status: "ok" });
      if (url.pathname === "/api/config") {
        return send(res, 200, {
          configured, hub: HUB.chainId, chains: live.map(publicChain), bridges: config.bridges, tokens, assets: ASSETS.map(publicAsset), kinds: KIND,
          verifier: BSC_TESTNET.mlDsa65Verifier, turnstileSiteKey: config.turnstileSiteKey,
        });
      }
      if (url.pathname === "/api/status") {
        const gas = {}, pools = {}, locked = {};
        await Promise.all(live.map(async (chain) => {
          gas[chain.chainId] = await providers[chain.chainId].getBalance(keys.relayer.address).then(formatEther).catch(() => null);
        }));
        if (configured) {
          const hub = bridge(HUB.chainId);
          for (const a of ASSETS) {
            pools[a.symbol] = await hub.pool(a.id).then(formatEther).catch(() => null);
            for (const c of live.filter((x) => !x.hub)) {
              locked[c.chainId] = locked[c.chainId] || {};
              locked[c.chainId][a.symbol] = await hub.lockedFor(c.chainId, a.id).then(formatEther).catch(() => null);
            }
          }
        }
        return send(res, 200, { configured, running: Boolean(engine?.running), attestors, relayer: keys.relayer.address, relayerGas: gas, reserves: pools, lockedForSpokes: locked, open: store.open().length, lastTick: engine?.lastTick ?? null, lastError: engine?.lastError ?? null });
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
        const view = await accountView(id, id);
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
      if (url.pathname === "/bsc") { res.writeHead(301, { location: "/" }); return res.end(); }
      const file = url.pathname === "/" ? "index.html" : url.pathname === "/bridges" ? "bridges.html" : url.pathname.slice(1);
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
  return { server, engine, keys, store, close: () => { engine?.stop(); server.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startService().catch((error) => { console.error(error); process.exit(1); });
}
