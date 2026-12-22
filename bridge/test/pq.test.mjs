// PqLedgerSpoke on a local chain with chain ID 97. Ganache has no BEP-736 precompile, so 0x71 holds a stand-in
// that answers 1 only for inputs the test has checked with a real ML-DSA-65 verifier (noble, FIPS 204) in the
// exact layout BNB Smart Chain testnet accepts: public key | 32-byte message | signature. The contract logic,
// encoding and every rule are tested; the real precompile was probed separately on BSC testnet.
import test from "node:test";
import assert from "node:assert/strict";
import ganache from "ganache";
import solc from "solc";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { Contract, JsonRpcProvider, Wallet, ZeroAddress, keccak256, parseEther, hexlify, randomBytes } from "ethers";
import { ASSETS, ARITHMOS, BSC_TESTNET, HEGOTA, KIND } from "../config.mjs";
import { deployContract, inOpId, linkOpId, opTuple, pqSpokeArgs, signOp, sortAttestors, userOpId } from "../lib.mjs";
import { mlDsa65FromMlDsa87, precompileInput, verifyActionHash65 } from "../lib-ml-dsa-65.mjs";

const KEYS = Array.from({ length: 6 }, (_, i) => `0x${(i + 21).toString(16).padStart(64, "0")}`);
const TARITHM = ASSETS.find((a) => a.symbol === "tARITHM").id;
const VERIFIER = BSC_TESTNET.mlDsa65Verifier;
const toHex = (bytes) => hexlify(bytes);

function standIn() {
  const source = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract StandIn {
  mapping(bytes32 => bool) private valid;
  function allow(bytes32 inputHash) external { valid[inputHash] = true; }
  fallback(bytes calldata input) external returns (bytes memory) { return abi.encode(valid[keccak256(input)] ? uint256(1) : uint256(0)); }
}`;
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources: { "s.sol": { content: source } }, settings: { evmVersion: "london", outputSelection: { "*": { "*": ["evm.deployedBytecode.object"] } } } })));
  return `0x${out.contracts["s.sol"].StandIn.evm.deployedBytecode.object}`;
}

test("ML-DSA-65 Ledger spoke on BSC: one Ledger address, a key linked once, actions verified on-chain, arrivals need 2 of 3 attestors", async (t) => {
  const server = ganache.server({ logging: { quiet: true }, chain: { chainId: BSC_TESTNET.chainId, hardfork: "london" }, wallet: { accounts: KEYS.map((secretKey) => ({ secretKey, balance: `0x${parseEther("1000").toString(16)}` })) } });
  await server.listen(18745);
  t.after(() => server.close());
  const provider = new JsonRpcProvider("http://127.0.0.1:18745", BSC_TESTNET.chainId, { staticNetwork: true, cacheTimeout: -1 });
  const deployer = new Wallet(KEYS[0], provider);
  const submitter = new Wallet(KEYS[1], provider); // anyone may submit a signed action
  const attestorWallets = KEYS.slice(3, 6).map((key) => new Wallet(key));
  const attestors = sortAttestors(attestorWallets.map((w) => w.address));

  await provider.send("evm_setAccountCode", [VERIFIER, standIn()]);
  const verifierStandIn = new Contract(VERIFIER, ["function allow(bytes32)"], deployer);
  const bridgeDeploy = await deployContract("PqLedgerSpoke", deployer, pqSpokeArgs(attestors));
  const bridge = bridgeDeploy.connect(submitter);
  assert.deepEqual([...(await bridge.listedAssets())], ASSETS.map((a) => a.id));
  const token = new Contract(await bridge.tokenOf(TARITHM), ["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)"], provider);
  assert.equal(await token.symbol(), "tARITHM");
  const address = await bridge.getAddress();

  // A Ledger's ML-DSA-65 key comes from its ML-DSA-87 key.
  const ledger = mlDsa65FromMlDsa87(randomBytes(4896));
  const stranger = mlDsa65FromMlDsa87(randomBytes(4896));
  const pk = toHex(ledger.publicKey);
  // The Ledger's address is its ML-DSA-87 address, the same on every chain (any address stands in for it here).
  const account = Wallet.createRandom().address;
  assert.equal(await bridge.ledgerOf(pk), ZeroAddress);
  assert.deepEqual(mlDsa65FromMlDsa87(Uint8Array.from(Buffer.alloc(4896, 7))).publicKey, mlDsa65FromMlDsa87(Uint8Array.from(Buffer.alloc(4896, 7))).publicKey, "derivation is deterministic");

  // Signs like the browser does, and lets the stand-in accept the input only if a real ML-DSA-65 verifier does.
  async function signed(key, action, { nonce, peer = 0 } = {}) {
    const message = await bridge.actionHash(account, nonce, action.kind, TARITHM, action.amount, peer, action.peerAccount ?? ZeroAddress, action.recipient ?? ZeroAddress);
    const signature = toHex(ml_dsa65.sign(Uint8Array.from(Buffer.from(message.slice(2), "hex")), key.secretKey));
    if (verifyActionHash65(pk, signature, message)) await (await verifierStandIn.allow(keccak256(precompileInput(pk, message, signature)))).wait();
    return { tuple: [action.kind, TARITHM, action.amount, nonce, action.peerAccount ?? ZeroAddress, action.recipient ?? ZeroAddress, peer], signature, message };
  }
  const reverts = (promise, name) => assert.rejects(promise, (error) => {
    const raw = error.data ?? error.info?.error?.data;
    const data = typeof raw === "string" ? raw : raw?.result;
    assert.equal(error.revert?.name ?? bridge.interface.parseError(data)?.name, name);
    return true;
  });

  // Arrival through the hub: two attestor signatures required.
  const outId = userOpId(ARITHMOS.chainId, account, 0);
  const arrival = { id: inOpId(ARITHMOS.chainId, outId), kind: KIND.in, account, asset: TARITHM, amount: parseEther("10"), nonce: 0n, peerChainId: ARITHMOS.chainId, peerAccount: account, recipient: ZeroAddress };
  const sigs = await Promise.all(attestorWallets.map((w) => signOp(w, BSC_TESTNET.chainId, address, arrival)));
  await reverts(bridge.execute(opTuple(arrival), sigs.slice(0, 1)), "NotEnoughSignatures");
  await reverts(bridge.execute(opTuple(arrival), [sigs[0], sigs[0]]), "NotEnoughSignatures");
  const unknownAsset = { ...arrival, id: inOpId(HEGOTA.chainId, outId), asset: keccak256("0x01") };
  await reverts(bridge.execute(opTuple(unknownAsset), await Promise.all(attestorWallets.slice(0, 2).map((w) => signOp(w, BSC_TESTNET.chainId, address, unknownAsset)))), "UnknownAsset");
  await (await bridge.execute(opTuple(arrival), sigs.slice(1))).wait();
  assert.equal(await token.balanceOf(account), parseEther("10"));
  await reverts(bridge.execute(opTuple(arrival), sigs), "AlreadyExecuted");

  // Before its key is linked, a Ledger cannot act here.
  const early = await signed(ledger, { kind: KIND.transfer, amount: parseEther("1"), peerAccount: Wallet.createRandom().address }, { nonce: 0 });
  await reverts(bridge.act(early.tuple, pk, early.signature), "NotLinked");

  // Link: 2 of 3 attestors, once, and never to a second key or a second Ledger.
  const keyHash = keccak256(pk);
  const linkOp = { id: linkOpId(BSC_TESTNET.chainId, account, keyHash), kind: KIND.link, account, asset: keyHash, amount: 0n, nonce: 0n, peerChainId: 0, peerAccount: ZeroAddress, recipient: ZeroAddress };
  const linkSigs = await Promise.all(attestorWallets.map((w) => signOp(w, BSC_TESTNET.chainId, address, linkOp)));
  await reverts(bridge.execute(opTuple(linkOp), linkSigs.slice(0, 1)), "NotEnoughSignatures");
  await (await bridge.execute(opTuple(linkOp), linkSigs.slice(0, 2))).wait();
  assert.equal(await bridge.ledgerOf(pk), account);
  assert.equal(await bridge.keyOf(account), keyHash);
  const otherKey = keccak256(toHex(stranger.publicKey));
  const relink = { ...linkOp, id: linkOpId(BSC_TESTNET.chainId, account, otherKey), asset: otherKey };
  await reverts(bridge.execute(opTuple(relink), await Promise.all(attestorWallets.slice(0, 2).map((w) => signOp(w, BSC_TESTNET.chainId, address, relink)))), "BadKey");
  const intruder = Wallet.createRandom().address;
  const steal = { ...linkOp, id: linkOpId(BSC_TESTNET.chainId, intruder, keyHash), account: intruder };
  await reverts(bridge.execute(opTuple(steal), await Promise.all(attestorWallets.slice(0, 2).map((w) => signOp(w, BSC_TESTNET.chainId, address, steal)))), "BadKey");

  // Send to another Ledger, verified on-chain.
  const friend = Wallet.createRandom().address;
  const send = await signed(ledger, { kind: KIND.transfer, amount: parseEther("3"), peerAccount: friend }, { nonce: 0 });
  const tx = await bridge.act(send.tuple, pk, send.signature);
  const receipt = await tx.wait();
  const verified = receipt.logs.map((log) => { try { return bridge.interface.parseLog(log); } catch { return null; } }).find((e) => e?.name === "PostQuantumVerified");
  assert.equal(verified.args.actionHash, send.message);
  assert.equal(await token.balanceOf(friend), parseEther("3"));
  assert.equal(await bridge.accountNonce(account), 1n);
  await reverts(bridge.act(send.tuple, pk, send.signature), "WrongNonce"); // replay

  // A signature from another key, a changed amount, a corrupted signature or the wrong key length are refused.
  const forged = await signed(stranger, { kind: KIND.transfer, amount: parseEther("1"), peerAccount: friend }, { nonce: 1 });
  await reverts(bridge.act(forged.tuple, pk, forged.signature), "BadSignature");
  const honest = await signed(ledger, { kind: KIND.transfer, amount: parseEther("1"), peerAccount: friend }, { nonce: 1 });
  await reverts(bridge.act([honest.tuple[0], honest.tuple[1], parseEther("7"), ...honest.tuple.slice(3)], pk, honest.signature), "BadSignature");
  const corrupted = `${honest.signature.slice(0, 200)}${honest.signature[200] === "0" ? "1" : "0"}${honest.signature.slice(201)}`;
  await reverts(bridge.act(honest.tuple, pk, corrupted), "BadSignature");
  await reverts(bridge.act(honest.tuple, pk.slice(0, -2), honest.signature), "BadKey");
  await reverts(bridge.act(honest.tuple, pk, honest.signature.slice(0, -2)), "BadSignature");

  // Withdraw the ERC-20 to a wallet.
  const wallet = Wallet.createRandom().address;
  const withdraw = await signed(ledger, { kind: KIND.withdraw, amount: parseEther("2"), recipient: wallet }, { nonce: 1 });
  await (await bridge.act(withdraw.tuple, pk, withdraw.signature)).wait();
  assert.equal(await token.balanceOf(wallet), parseEther("2"));

  // Bridge to Arithmos: burned here, the opId is the one the service delivers on the hub.
  const back = await signed(ledger, { kind: KIND.out, amount: parseEther("4"), peerAccount: "0x00000000000000000000000000000000000000aa" }, { nonce: 2, peer: ARITHMOS.chainId });
  const backReceipt = await (await bridge.act(back.tuple, pk, back.signature)).wait();
  const sentOut = backReceipt.logs.map((log) => { try { return bridge.interface.parseLog(log); } catch { return null; } }).find((e) => e?.name === "SentOut");
  assert.equal(sentOut.args.opId, userOpId(BSC_TESTNET.chainId, account, 2));
  assert.equal(sentOut.args.peerChainId, BigInt(ARITHMOS.chainId));
  assert.equal(await token.balanceOf(account), parseEther("1"));
  assert.equal(await bridge.executed(sentOut.args.opId), true);
  const toSelf = await signed(ledger, { kind: KIND.out, amount: parseEther("1"), peerAccount: account }, { nonce: 3, peer: BSC_TESTNET.chainId });
  await reverts(bridge.act(toSelf.tuple, pk, toSelf.signature), "WrongPeer");
  const tooMuch = await signed(ledger, { kind: KIND.out, amount: parseEther("5"), peerAccount: account }, { nonce: 3, peer: ARITHMOS.chainId });
  await reverts(bridge.act(tooMuch.tuple, pk, tooMuch.signature), "InsufficientBalance");

  // On a chain without the precompile, 0x71 is empty and nothing is ever accepted.
  const empty = "0x0000000000000000000000000000000000000072";
  const noPrecompile = (await deployContract("PqLedgerSpoke", deployer, pqSpokeArgs(attestors, empty))).connect(submitter);
  assert.equal(await noPrecompile.verify(pk, back.message, back.signature), false);
});
