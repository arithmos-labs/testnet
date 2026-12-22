// JSON store on the volume: action records and rate-limit marks. Writes go through a temp file.
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";

export class Store {
  constructor(dataDir, tag = "") {
    // One state file per deployment of the contracts, so a redeploy starts with a clean history.
    this.file = path.join(dataDir, tag ? `ledger-bridge-state-${tag}.json` : "ledger-bridge-state.json");
    this.state = { actions: {}, marks: {} };
    this.writing = Promise.resolve();
  }
  async load() {
    try { this.state = { actions: {}, marks: {}, ...JSON.parse(await readFile(this.file, "utf8")) }; } catch (error) { if (error.code !== "ENOENT") throw error; }
    return this;
  }
  save() {
    const data = JSON.stringify(this.state);
    this.writing = this.writing.then(async () => {
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, this.file);
    });
    return this.writing;
  }
  put(record) { this.state.actions[record.id] = record; }
  get(id) { return this.state.actions[id]; }
  all() { return Object.values(this.state.actions); }
  open() { return this.all().filter((r) => !["done", "delivered", "failed"].includes(r.state)).sort((a, b) => a.createdAt - b.createdAt); }
  pendingFor(account, chainId) { return this.open().find((r) => r.account === account && r.chainId === chainId && ["queued", "submitted"].includes(r.state)); }
  /** The latest bridges from every Ledger, newest first, and how many have been delivered in total. */
  bridges(limit = 30) {
    const all = this.all().filter((r) => r.kind === "bridge").sort((x, y) => y.createdAt - x.createdAt);
    return { recent: all.slice(0, limit), total: all.length, delivered: all.filter((r) => ["delivered", "done"].includes(r.state)).length };
  }
  byAccount(account, limit = 25) {
    const a = String(account).toLowerCase();
    return this.all().filter((r) => r.account === a || r.peerAccount === a).sort((x, y) => y.createdAt - x.createdAt).slice(0, limit);
  }
  /** Counts marks under `key` newer than `windowMs`, and records one more when `add` is set. */
  hit(key, windowMs, add = false) {
    const now = Date.now();
    const list = (this.state.marks[key] || []).filter((t) => now - t < windowMs);
    if (add) list.push(now);
    this.state.marks[key] = list;
    return list.length;
  }
}
