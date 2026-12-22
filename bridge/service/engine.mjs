// Executes accepted actions. Each action becomes an operation signed by 2 of the 3 attestor keys and
// submitted by the relayer, who pays gas on both chains. A bridge action is executed on the source chain
// (OUT) and, once that block is final, delivered on the other chain (IN). Every step is idempotent:
// the contract refuses an operation ID it has seen, so retries are safe.
import { Contract, ZeroAddress, parseUnits } from "ethers";
import { KIND } from "../config.mjs";
import { BRIDGE_ABI, PQ_BRIDGE_ABI, feesFor, gasLimitFor, inOpId, opTuple, receiptOf, signOp } from "../lib.mjs";

export const PRIORITY_FEE = parseUnits("1", "gwei");
export const fees = feesFor;
const EXECUTE_GAS = 600_000n;
const ACT_GAS = 900_000n;
const reverted = (error) => error?.code === "CALL_EXCEPTION" || /revert/i.test(error?.shortMessage || error?.message || "");
const reason = (error) => error?.revert?.name || error?.reason || error?.shortMessage || error?.message || "failed";

export class Engine {
  constructor({ sides, attestors, relayer, store, log = console.log }) {
    this.sides = sides;           // chainId -> { chain, provider, bridge }
    this.attestors = attestors;
    this.relayer = relayer;
    this.store = store;
    this.log = log;
    this.running = false;
    this.lastError = null;
  }

  contract(chainId, signer = false) {
    const side = this.sides[chainId];
    return new Contract(side.bridge, BRIDGE_ABI, signer ? this.relayer.connect(side.provider) : side.provider);
  }

  async run(chainId, op) {
    const side = this.sides[chainId];
    const bridge = this.contract(chainId, true);
    if (await bridge.executed(op.id)) return null;
    const signatures = await Promise.all(this.attestors.map((w) => signOp(w, chainId, side.bridge, op)));
    // Estimate first so a revert is reported with its reason instead of a failed transaction.
    const data = bridge.interface.encodeFunctionData("execute", [opTuple(op), signatures]);
    const from = this.relayer.address;
    // eth_call first, so a revert is reported with its reason instead of as a failed transaction.
    try {
      await side.provider.call({ from, to: side.bridge, data });
    } catch (error) {
      if (error?.data && error.data !== "0x") {
        try { error.revert = bridge.interface.parseError(error.data); } catch { /* unknown error data */ }
      }
      throw error;
    }
    const gasLimit = await gasLimitFor(side.provider, { from, to: side.bridge, data }, EXECUTE_GAS);
    return this.relayer.connect(side.provider).sendTransaction({ to: side.bridge, data, gasLimit, ...(await fees(side.provider)) });
  }

  /**
   * Submits a Ledger action that the Ledger signed with ML-DSA-65 (post-quantum lane, BSC testnet). The contract
   * verifies the signature itself through the chain's precompile; the relayer only pays the gas.
   */
  async runPq(record) {
    const side = this.sides[record.chainId];
    const bridge = new Contract(side.bridge, PQ_BRIDGE_ABI, this.relayer.connect(side.provider));
    if (await bridge.executed(record.id)) return null;
    const action = [KIND[record.kind === "bridge" ? "out" : record.kind], BigInt(record.amount), BigInt(record.nonce), record.peerAccount || ZeroAddress, record.recipient || ZeroAddress];
    const data = bridge.interface.encodeFunctionData("act", [action, record.pq.publicKey, record.pq.signature]);
    const from = this.relayer.address;
    try {
      await side.provider.call({ from, to: side.bridge, data });
    } catch (error) {
      if (error?.data && error.data !== "0x") {
        try { error.revert = bridge.interface.parseError(error.data); } catch { /* unknown error data */ }
      }
      throw error;
    }
    const gasLimit = await gasLimitFor(side.provider, { from, to: side.bridge, data }, ACT_GAS);
    return this.relayer.connect(side.provider).sendTransaction({ to: side.bridge, data, gasLimit, ...(await fees(side.provider)) });
  }

  opFor(record) {
    return {
      id: record.id, kind: KIND[record.kind === "bridge" ? "out" : record.kind], account: record.account, asset: record.asset,
      amount: BigInt(record.amount), nonce: BigInt(record.nonce), peerChainId: record.peerChainId || 0,
      peerAccount: record.peerAccount || ZeroAddress, recipient: record.recipient || ZeroAddress,
    };
  }

  async step(record) {
    const side = this.sides[record.chainId];
    if (record.state === "queued") {
      try {
        const sent = record.pq ? await this.runPq(record) : await this.run(record.chainId, this.opFor(record));
        if (sent) { record.sourceTx = sent.hash; this.log(`[bridge] ${record.kind} ${record.symbol} ${record.id.slice(0, 10)} on ${record.chainId}: ${sent.hash}`); }
        record.state = "submitted";
      } catch (error) {
        if (reverted(error)) { record.state = "failed"; record.error = reason(error); this.log(`[bridge] ${record.id.slice(0, 10)} refused: ${record.error}`); return; }
        throw error;
      }
      await this.store.save();
    }
    if (record.state === "submitted") {
      if (record.sourceTx) {
        const receipt = await receiptOf(side.provider, record.sourceTx);
        if (!receipt) return;
        if (receipt.status !== 1) { record.state = "failed"; record.error = "the transaction reverted"; return; }
        record.sourceBlock = receipt.blockNumber;
      } else if (!(await this.contract(record.chainId).executed(record.id))) {
        record.state = "queued"; // the earlier send was lost before it was mined; send again
        return;
      }
      record.state = record.kind === "bridge" ? "confirmed" : "done";
      record.doneAt = record.kind === "bridge" ? undefined : Date.now();
    }
    if (record.state === "confirmed") {
      const head = await side.provider.getBlockNumber();
      if (record.sourceBlock && head - record.sourceBlock + 1 < side.chain.confirmations) return;
      const inOp = {
        id: inOpId(record.chainId, record.id), kind: KIND.in, account: record.peerAccount, asset: record.asset, amount: BigInt(record.amount),
        nonce: 0n, peerChainId: record.chainId, peerAccount: record.account, recipient: ZeroAddress,
      };
      record.deliveryId = inOp.id;
      const sent = await this.run(record.peerChainId, inOp);
      if (sent) { record.deliveryTx = sent.hash; this.log(`[bridge] deliver ${record.symbol} ${record.id.slice(0, 10)} on ${record.peerChainId}: ${sent.hash}`); }
      record.state = "delivering";
      await this.store.save();
    }
    if (record.state === "delivering") {
      const dest = this.sides[record.peerChainId];
      if (record.deliveryTx) {
        const receipt = await receiptOf(dest.provider, record.deliveryTx);
        if (!receipt) return;
        if (receipt.status !== 1) { record.state = "confirmed"; record.deliveryTx = undefined; return; }
      } else if (!(await this.contract(record.peerChainId).executed(record.deliveryId))) {
        record.state = "confirmed";
        return;
      }
      record.state = "delivered";
      record.doneAt = Date.now();
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try { await this.#tick(); } finally { this.busy = false; }
  }

  async #tick() {
    for (const record of this.store.open()) {
      try {
        await this.step(record);
        record.retryError = undefined;
      } catch (error) {
        record.retryError = reason(error);
        record.attempts = (record.attempts || 0) + 1;
        this.log(`[bridge] ${record.id.slice(0, 10)} will retry: ${record.retryError}`);
      }
      await this.store.save();
    }
  }

  start(intervalMs = 2_000) {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try { await this.tick(); this.lastError = null; this.lastTick = Date.now(); } catch (error) { this.lastError = reason(error); }
      this.timer = setTimeout(loop, intervalMs);
    };
    loop();
  }
  stop() { this.running = false; clearTimeout(this.timer); }
}
