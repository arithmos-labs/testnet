import test from "node:test";
import assert from "node:assert/strict";
import ganache from "ganache";
import { Contract, JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, getCreateAddress, parseEther, hexlify, randomBytes } from "ethers";
import { ASSETS, ARITHMOS, HEGOTA, KIND } from "../config.mjs";
import { bridgeArgs, deployContract, sortAttestors, actionHash, userOpId, inOpId, signOp, opTuple } from "../lib.mjs";

const KEYS = Array.from({ length: 6 }, (_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}`);
const id = (symbol) => ASSETS.find((a) => a.symbol === symbol).id;

async function chain(chainId, port) {
  const server = ganache.server({ logging: { quiet: true }, chain: { chainId, hardfork: "london" }, wallet: { accounts: KEYS.map((secretKey) => ({ secretKey, balance: `0x${parseEther("1000").toString(16)}` })) } });
  await server.listen(port);
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
  return { server, provider, wallet: (i) => new Wallet(KEYS[i], provider) };
}
const reverts = (promise) => assert.rejects(async () => (await promise).wait(), /revert/);

test("walletless accounts claim, move both ways, withdraw, and every rule holds", async (t) => {
  const h = await chain(HEGOTA.chainId, 18545);
  const a = await chain(ARITHMOS.chainId, 18546);
  t.after(async () => { await h.server.close(); await a.server.close(); });
  const attestorWallets = KEYS.slice(3, 6).map((key) => new Wallet(key));
  const attestors = sortAttestors(attestorWallets.map((w) => w.address));
  const deployer = h.wallet(0), relayerH = h.wallet(2), relayerA = a.wallet(2);

  // tUSD's minter is the bridge deployed right after it.
  const nonce = await h.provider.getTransactionCount(deployer.address);
  const predicted = getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
  const tusd = await deployContract("TestUSD", deployer, [predicted]);
  const hb = await deployContract("TestnetLedgerBridge", deployer, bridgeArgs(HEGOTA.chainId, attestors, tusd.target));
  assert.equal(hb.target, predicted);
  const ab = await deployContract("TestnetLedgerBridge", a.wallet(0), bridgeArgs(ARITHMOS.chainId, attestors, tusd.target));

  await (await hb.fundPool(id("tETH"), parseEther("1"), { value: parseEther("1") })).wait();
  await (await ab.connect(a.wallet(0)).fundPool(id("tARITHM"), parseEther("500"), { value: parseEther("500") })).wait();

  const account = Wallet.createRandom().address, other = Wallet.createRandom().address;
  async function run(bridge, chainId, relayer, op, sigs = 2, signers = attestorWallets) {
    const signatures = await Promise.all(signers.slice(0, sigs).map((w) => signOp(w, chainId, bridge.target, op)));
    return bridge.connect(relayer).execute(opTuple(op), signatures);
  }
  const userOp = (chainId, kind, symbol, amount, nonceValue, extra = {}) => ({
    id: userOpId(chainId, account, nonceValue), kind, account, asset: id(symbol), amount, nonce: nonceValue,
    peerChainId: extra.peerChainId ?? 0, peerAccount: extra.peerAccount ?? ZeroAddress, recipient: extra.recipient ?? ZeroAddress,
  });

  // The contract's action hash matches the one the page and the service compute.
  const params = { chainId: HEGOTA.chainId, bridge: hb.target, account, nonce: 0, kind: KIND.claim, asset: id("tETH"), amount: parseEther("0.05") };
  assert.equal(await hb.actionHash(account, 0, KIND.claim, id("tETH"), parseEther("0.05"), 0, ZeroAddress, ZeroAddress), actionHash(params));

  // Claims: tETH from the pool, tUSD minted, once a day, exact amount, quorum required.
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("0.05"), 0), 1));
  const dupSig = await signOp(attestorWallets[0], HEGOTA.chainId, hb.target, userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("0.05"), 0));
  await reverts(hb.connect(relayerH).execute(opTuple(userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("0.05"), 0)), [dupSig, dupSig]));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("0.05"), 0), 2, [new Wallet(KEYS[0]), new Wallet(KEYS[1])]));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("1"), 0)));
  await (await run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("0.05"), 0))).wait();
  assert.equal(await hb.balanceOf(account, id("tETH")), parseEther("0.05"));
  assert.equal(await hb.pool(id("tETH")), parseEther("0.95"));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tETH", parseEther("0.05"), 1)));
  await (await run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tUSD", parseEther("1000"), 1))).wait();
  assert.equal(await hb.balanceOf(account, id("tUSD")), parseEther("1000"));
  assert.equal(await tusd.balanceOf(hb.target), parseEther("1000"));
  // tARITHM is only claimable on Arithmos
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.claim, "tARITHM", parseEther("100"), 2)));

  // Wrong nonce and replays are refused.
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.out, "tUSD", parseEther("1"), 5, { peerChainId: ARITHMOS.chainId, peerAccount: account })));

  // OUT tUSD Hegotá -> IN Arithmos, then part of it back.
  const out = userOp(HEGOTA.chainId, KIND.out, "tUSD", parseEther("400"), 2, { peerChainId: ARITHMOS.chainId, peerAccount: other });
  await (await run(hb, HEGOTA.chainId, relayerH, out)).wait();
  assert.equal(await hb.lockedForPeer(id("tUSD")), parseEther("400"));
  const inOp = { id: inOpId(HEGOTA.chainId, out.id), kind: KIND.in, account: other, asset: id("tUSD"), amount: parseEther("400"), nonce: 0, peerChainId: HEGOTA.chainId, peerAccount: account, recipient: ZeroAddress };
  await (await run(ab, ARITHMOS.chainId, relayerA, inOp)).wait();
  assert.equal(await ab.balanceOf(other, id("tUSD")), parseEther("400"));
  await reverts(run(ab, ARITHMOS.chainId, relayerA, inOp));
  // An IN for an asset whose home is the IN chain needs that much locked there.
  const unbacked = { id: inOpId(ARITHMOS.chainId, hexlify(randomBytes(32))), kind: KIND.in, account, asset: id("tUSD"), amount: parseEther("401"), nonce: 0, peerChainId: ARITHMOS.chainId, peerAccount: other, recipient: ZeroAddress };
  await reverts(run(hb, HEGOTA.chainId, relayerH, unbacked));

  // Arithmos side: claim tARITHM, send it to Hegotá where it is a peer asset.
  const arOp = (kind, symbol, amount, n, extra) => ({ ...userOp(ARITHMOS.chainId, kind, symbol, amount, n, extra) });
  await (await run(ab, ARITHMOS.chainId, relayerA, arOp(KIND.claim, "tARITHM", parseEther("100"), 0))).wait();
  const arOut = arOp(KIND.out, "tARITHM", parseEther("30"), 1, { peerChainId: HEGOTA.chainId, peerAccount: account });
  await (await run(ab, ARITHMOS.chainId, relayerA, arOut)).wait();
  await (await run(hb, HEGOTA.chainId, relayerH, { id: inOpId(ARITHMOS.chainId, arOut.id), kind: KIND.in, account, asset: id("tARITHM"), amount: parseEther("30"), nonce: 0, peerChainId: ARITHMOS.chainId, peerAccount: account, recipient: ZeroAddress })).wait();
  assert.equal(await hb.balanceOf(account, id("tARITHM")), parseEther("30"));
  assert.equal(await ab.lockedForPeer(id("tARITHM")), parseEther("30"));
  // Nobody can overdraw.
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.out, "tETH", parseEther("1"), 3, { peerChainId: ARITHMOS.chainId, peerAccount: account })));

  // Withdraw tETH to a wallet address on its home chain.
  const before = await h.provider.getBalance(h.wallet(4).address);
  await (await run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.withdraw, "tETH", parseEther("0.02"), 3, { recipient: h.wallet(4).address }))).wait();
  assert.equal(await h.provider.getBalance(h.wallet(4).address) - before, parseEther("0.02"));
  assert.equal(await hb.accountNonce(account), 4n);

  // Transfers between Ledgers on one chain: to another account, never to itself, a zero address or a peer chain.
  await (await run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.transfer, "tUSD", parseEther("50"), 4, { peerAccount: other }))).wait();
  assert.equal(await hb.balanceOf(other, id("tUSD")), parseEther("50"));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.transfer, "tUSD", parseEther("1"), 5, { peerAccount: account })));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.transfer, "tUSD", parseEther("1"), 5, { peerAccount: ZeroAddress })));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.transfer, "tUSD", parseEther("1"), 5, { peerAccount: other, peerChainId: ARITHMOS.chainId })));
  await reverts(run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.transfer, "tUSD", parseEther("100000"), 5, { peerAccount: other })));
  assert.equal(await hb.accountNonce(account), 5n);

  // Away from home, tARITHM is an ERC-20 named after the coin, minted only by the bridge.
  const erc20 = ["function name() view returns (string)", "function symbol() view returns (string)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function mint(address,uint256)"];
  const tArithm = new Contract(await hb.tokenOf(id("tARITHM")), erc20, h.provider);
  assert.deepEqual([await tArithm.name(), await tArithm.symbol()], ["Test ARITHM", "tARITHM"]);
  assert.equal(await tArithm.balanceOf(account), parseEther("30"));
  await reverts(tArithm.connect(h.wallet(4)).mint(h.wallet(4).address, 1n));
  // Sent to a wallet it stays an ERC-20; transferred to a Ledger address it is that Ledger's balance again.
  await (await run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.withdraw, "tARITHM", parseEther("5"), 5, { recipient: h.wallet(4).address }))).wait();
  assert.equal(await tArithm.balanceOf(h.wallet(4).address), parseEther("5"));
  await (await tArithm.connect(h.wallet(4)).transfer(account, parseEther("2"))).wait();
  assert.equal(await hb.balanceOf(account, id("tARITHM")), parseEther("27"));
  // Bridging it home burns it here.
  await (await run(hb, HEGOTA.chainId, relayerH, userOp(HEGOTA.chainId, KIND.out, "tARITHM", parseEther("7"), 6, { peerChainId: ARITHMOS.chainId, peerAccount: account }))).wait();
  assert.equal(await tArithm.totalSupply(), parseEther("23"));
  // On Arithmos, tETH and tUSD are ERC-20s too.
  const tEthA = new Contract(await ab.tokenOf(id("tETH")), erc20, a.provider);
  const tUsdA = new Contract(await ab.tokenOf(id("tUSD")), erc20, a.provider);
  assert.deepEqual([await tEthA.symbol(), await tUsdA.symbol()], ["tETH", "tUSD"]);
  assert.equal(await tUsdA.balanceOf(other), parseEther("400"));

  // Deposits from a wallet: home assets only, exact value.
  await (await hb.connect(h.wallet(1)).deposit(account, id("tETH"), parseEther("2"), { value: parseEther("2") })).wait();
  assert.equal(await hb.balanceOf(account, id("tETH")), parseEther("2.03"));
  await reverts(hb.connect(h.wallet(1)).deposit(account, id("tARITHM"), 1n, { value: 1n }));
  await reverts(hb.connect(h.wallet(1)).deposit(account, id("tETH"), parseEther("1"), { value: parseEther("0.5") }));
});
