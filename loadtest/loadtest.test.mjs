import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, senderKey } from "./loadtest.mjs";

test("throughput counts busy blocks and caps idle gaps at the block period", () => {
  const blocks = [
    { number: 1, time: 0, txs: 0, gasUsed: 0, gasLimit: 30e6 },
    { number: 2, time: 30, txs: 100, gasUsed: 2.1e6, gasLimit: 30e6 }, // after 30 s idle: credited 2 s
    { number: 3, time: 32, txs: 300, gasUsed: 6.3e6, gasLimit: 30e6 },
    { number: 4, time: 62, txs: 0, gasUsed: 0, gasLimit: 30e6 },
  ];
  const s = summarize(blocks, 2);
  assert.equal(s.txs, 400);
  assert.equal(s.seconds, 4);
  assert.equal(s.tps, 100);
  assert.equal(s.maxPerBlock, 300);
  assert.equal(s.blocks, 2);
});

test("sender keys are derived deterministically and differ per index", () => {
  const funding = "0x" + "11".repeat(32);
  assert.equal(senderKey(funding, 0), senderKey(funding, 0));
  assert.notEqual(senderKey(funding, 0), senderKey(funding, 1));
});

test("steps take an optional duration", async () => {
  const { parseStep } = await import("./loadtest.mjs");
  assert.deepEqual(parseStep("350:600", 60), [350, 600]);
  assert.deepEqual(parseStep("700", 60), [700, 60]);
  assert.throws(() => parseStep("fast", 60));
});
