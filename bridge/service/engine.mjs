// Executes accepted actions. An ML-DSA-87 action becomes an operation signed by 2 of the 3 attestor keys; an ML-DSA-65
// action on BNB Smart Chain testnet is submitted as signed and verified by the spoke itself, after a one-time link of
// the Ledger's ML-DSA-65 key to its address. The relayer pays gas on
// every chain. A bridge is executed on the source chain (OUT) and, once that block is final, delivered on the
// destination (IN). Between two spokes it passes the hub first (FORWARD), which moves the backing from the source
// spoke to the destination spoke. Every step is idempotent: a contract refuses an operation ID it has seen.
import { Contract, ZeroAddress, ZeroHash, keccak256, parseUnits } from "ethers";
import { HUB, KIND } from "../config.mjs";
import { PQ_SPOKE_ABI, abiFor, feesFor, forwardOpId, gasLimitFor, inOpId, linkOpId, opTuple, receiptOf, signOp } from "../lib.mjs";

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
    return new Contract(side.bridge, abiFor(side.chain), signer ? this.relayer.connect(side.provider) : side.provider);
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
   * Submits a Ledger action that the Ledger signed with ML-DSA-65 (BNB Smart Chain testnet). The spoke
   * verifies the signature itself through the chain's precompile; the relayer only pays the gas.
   */
  async runPq(record) {
    const side = this.sides[record.chainId];
    const bridge = new Contract(side.bridge, PQ_SPOKE_ABI, this.relayer.connect(side.provider));
    if (await bridge.executed(record.id)) return null;
    // First use on this chain: link the Ledger's ML-DSA-65 key to its address (the attestors checked its ML-DSA-87
    // signature over the link when the action was accepted), and wait for it before the action itself.
    if ((await bridge.keyOf(record.account)) === ZeroHash) {
      const keyHash = keccak256(record.pq.publicKey);
      const link = {
        id: linkOpId(record.chainId, record.account, keyHash), kind: KIND.link, account: record.account, asset: keyHash,
        amount: 0n, nonce: 0n, peerChainId: 0, peerAccount: ZeroAddress, recipient: ZeroAddress,
      };
      const sent = await this.run(record.chainId, link);
      if (sent) {
        record.linkTx = sent.hash;
        this.log(`[bridge] link ML-DSA-65 key for ${record.account.slice(0, 10)} on ${record.chainId}: ${sent.hash}`);
        const receipt = await sent.wait();
        if (receipt?.status !== 1) throw new Error("the key link did not go through");
      }
    }
    const action = [
      KIND[record.kind === "bridge" ? "out" : record.kind], record.asset, BigInt(record.amount), BigInt(record.nonce),
      record.peerAccount || ZeroAddress, record.recipient || ZeroAddress, record.kind === "bridge" ? record.peerChainId : 0,
    ];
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
      // Between two spokes, the hub first moves the backing from the source spoke to the destination spoke.
      if (record.chainId !== HUB.chainId && record.peerChainId !== HUB.chainId) {
        const op = {
          id: forwardOpId(record.chainId, record.id), kind: KIND.forward, account: record.account, asset: record.asset, amount: BigInt(record.amount),
          nonce: BigInt(record.peerChainId), peerChainId: record.chainId, peerAccount: record.peerAccount, recipient: ZeroAddress,
        };
        record.forwardId = op.id;
        const sent = await this.run(HUB.chainId, op);
        if (sent) { record.forwardTx = sent.hash; this.log(`[bridge] forward ${record.symbol} ${record.id.slice(0, 10)} through the hub: ${sent.hash}`); }
        record.state = "forwarding";
        await this.store.save();
        return;
      }
      record.state = "forwarded";
    }
    if (record.state === "forwarding") {
      const hub = this.sides[HUB.chainId];
      if (record.forwardTx) {
        const receipt = await receiptOf(hub.provider, record.forwardTx);
        if (!receipt) return;
        if (receipt.status !== 1) { record.state = "confirmed"; record.forwardTx = undefined; return; }
      } else if (!(await this.contract(HUB.chainId).executed(record.forwardId))) {
        record.state = "confirmed";
        return;
      }
      record.state = "forwarded";
    }
    if (record.state === "forwarded") {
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
        if (receipt.status !== 1) { record.state = "forwarded"; record.deliveryTx = undefined; return; }
      } else if (!(await this.contract(record.peerChainId).executed(record.deliveryId))) {
        record.state = "forwarded";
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
