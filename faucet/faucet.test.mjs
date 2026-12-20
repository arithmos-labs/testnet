import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, stat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaimLedger, NonceKeeper, PRIORITY_FEE, faucetFees, loadOrCreateWallet, readConfig, waitText, startFaucet } from "./server.mjs";

test("the faucet key is created once on the volume with owner-only access", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "faucet-"));
  const first = await loadOrCreateWallet(dir);
  const second = await loadOrCreateWallet(dir);
  assert.equal(first.address, second.address);
  assert.equal((await stat(path.join(dir, "key"))).mode & 0o777, 0o600);
});

test("a wallet waits out the window before claiming again", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "faucet-"));
  let now = 1_000;
  const ledger = new ClaimLedger(path.join(dir, "claims.json"), 24 * 3_600_000, () => now);
  assert.equal(ledger.waitMs("a:0xabc"), 0);
  await ledger.record(["a:0xabc", "ip:1.2.3.4"]);
  now += 3_600_000;
  assert.equal(ledger.waitMs("a:0xabc"), 23 * 3_600_000);
  assert.equal(waitText(ledger.waitMs("ip:1.2.3.4")), "23h 0m");
  now += 23 * 3_600_000;
  assert.equal(ledger.waitMs("a:0xabc"), 0);
  const reloaded = new ClaimLedger(path.join(dir, "claims.json"), 24 * 3_600_000, () => now);
  await reloaded.load();
  assert.ok(JSON.parse(await readFile(path.join(dir, "claims.json"), "utf8"))["a:0xabc"]);
});

test("config rejects a bad amount", () => {
  assert.throws(() => readConfig({ FAUCET_AMOUNT: "-1" }), /positive/);
  assert.equal(readConfig({}).amount, "10");
});

test("without an RPC the page loads and claims are refused politely", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "faucet-"));
  const server = await startFaucet({ ...readConfig({}), host: "127.0.0.1", port: 0, dataDir: dir });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(base)).text();
    assert.match(page, /Send 10 tARITHM/);
    assert.doesNotMatch(page, /__AMOUNT__/);
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.chainId, 7777001);
    assert.equal(status.available, false);
    const claim = await fetch(`${base}/api/claim`, { method: "POST", body: JSON.stringify({ address: "0x" + "1".repeat(40) }) });
    assert.equal(claim.status, 503);
  } finally { server.close(); }
});

test("faucet fees clear the validators' minimum gas price even when the base fee is a few wei", () => {
  const fees = faucetFees(7n);
  assert.equal(fees.maxPriorityFeePerGas, PRIORITY_FEE);
  assert.equal(fees.maxFeePerGas, 14n + PRIORITY_FEE);
  assert.ok(fees.maxFeePerGas >= 1000n);
  assert.equal(faucetFees(undefined).maxFeePerGas, PRIORITY_FEE);
});

test("nonces follow mined transactions, so a stuck send is replaced", async () => {
  let mined = 0;
  const keeper = new NonceKeeper(async () => mined);
  assert.equal(await keeper.take(), 0);   // replaces the stuck nonce 0
  assert.equal(await keeper.take(), 1);   // the next claim does not wait for the first to be mined
  mined = 5;
  assert.equal(await keeper.take(), 5);   // catches up with sends made elsewhere
  keeper.reset(); mined = 6;
  assert.equal(await keeper.take(), 6);
});

test("the operator grant is sent once per address and amount", async () => {
  const { sendGrantOnce } = await import("./server.mjs");
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dataDir = await mkdtemp(path.join(tmpdir(), "grant-"));
  const to = "0x00000000000000000000000000000000000000aa";
  let sends = 0;
  const send = async () => { sends += 1; return `0x${String(sends).padStart(64, "0")}`; };
  assert.equal(await sendGrantOnce({ dataDir, to: "", amount: "1", send }), null);
  const first = await sendGrantOnce({ dataDir, to, amount: "1010000", send });
  assert.equal(first.already, false);
  const second = await sendGrantOnce({ dataDir, to, amount: "1010000", send });
  assert.deepEqual([second.already, second.hash, sends], [true, first.hash, 1]);
  await sendGrantOnce({ dataDir, to, amount: "5", send });
  assert.equal(sends, 2);
  await assert.rejects(sendGrantOnce({ dataDir, to: "nope", amount: "1", send }));
});
