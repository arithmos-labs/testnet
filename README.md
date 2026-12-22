# Arithmos Testnet

A public test network for Arithmos. It runs the same QBFT setup as mainnet, with the same block reward schedule, on its own Chain ID and with a test coin that has no value. Since 22 December 2026 it runs [Arithmos Besu](https://github.com/arithmos-labs/besu), our fork of Hyperledger Besu with post-quantum QBFT consensus.

**Testnet consensus is post-quantum.** Since block 296,700 every block needs a valid ML-DSA-65 (NIST FIPS 204) signature from its proposer and from a quorum of validators, and every QBFT consensus message carries one too. ECDSA signatures stay alongside, so forging a block means breaking both. Mainnet moves the same way next; until then mainnet consensus is QBFT with ECDSA. User Ledger actions are signed with ML-DSA-87 on both networks. How the seals work: [PQ-SEALS.md](https://github.com/arithmos-labs/besu/blob/pq-seals-v1/docs/arithmos/PQ-SEALS.md).

Use it to try wallets, contracts and apps before you go to [mainnet](https://github.com/arithmos-labs/arithmos-node).

| | |
| --- | --- |
| Network | Arithmos Testnet |
| Chain ID | `7777001` (`0x76aae9`) |
| Native coin | `tARITHM`, 18 decimals, no value |
| Consensus | QBFT, 2-second blocks, one validator |
| Public RPC | https://testnet-rpc.arithmos.fun |
| Explorer | https://testnet-explorer.arithmos.fun |
| Faucet | https://faucet.arithmos.fun |

## Get test coins

Open the [faucet](https://faucet.arithmos.fun), paste your wallet address and claim. Each wallet gets 10 tARITHM once every 24 hours. The faucet page can also add the testnet to a browser wallet.

## Add the network to a wallet

Use the values in the table above, or the ones in [`genesis/chain-info.json`](genesis/chain-info.json).

## Repository layout

```
genesis/testnet.json      Testnet genesis
genesis/chain-info.json   Chain metadata for wallets and chain lists
faucet/                   Faucet page and sender (Node.js)
loadtest/                 Throughput test (Node.js)
bridge/                   Testnet bridge: contracts, relay service, pages and tests (Node.js)
```

## Genesis

The testnet genesis keeps the mainnet's QBFT settings and reward schedule and changes the Chain ID to 7777001. It allocates the faucet's starting balance and lists the four starting validators, which Arithmos Labs runs. Its QBFT transitions also switch on post-quantum seals: `dual` (seals added and checked, blocks without them still accepted) from block 296,000 and `required` from block 296,700, with the validators' ML-DSA-65 public keys under `pqvalidatorkeys` (the second validator's key from block 296,786). From block 296,700 an empty block is made every 30 seconds (`emptyblockperiodseconds`); blocks with transactions still come every 2 seconds. Rewards stay per block, so issuance follows activity. These additions are config only: the genesis block hash is unchanged.

SHA-256 of `genesis/testnet.json`:

```
72d16fff543e8f99ed6fc387e00f3e448c9d6d75d77d0255936fb3283f585d3f
```

Check your copy:

```sh
sha256sum genesis/testnet.json
```

## Nodes

Since block 296,790 the testnet runs on two validators, `0xc26fa8ddbd6a7a6103136ba02de587306a3716db` and `0xfc397cdedd6e8911f0a86c616d3195d00e6da71d`, both run by Arithmos Labs, and every block carries post-quantum seals from both. The second one was voted back in at block 296,789 after its ML-DSA-65 key was added to the genesis at block 296,786. From block 101,900 to 296,789 the testnet ran on the first validator alone; the other two genesis validators stay voted out. With two validators, both must be online for blocks to be made. Validator changes happen on chain, so nodes that sync from block 0 follow them.

To sync the testnet, run the Arithmos Besu image, `ghcr.io/arithmos-labs/besu`, with the genesis above. Blocks from 296,000 carry post-quantum seals in their extra data, and this client checks them.

Testnet does not take outside validators and pays no real rewards. Joining the testnet with your own node is not open yet. To run a node or a validator, see [arithmos-node](https://github.com/arithmos-labs/arithmos-node) for mainnet.

## Load test

[`loadtest/`](loadtest) measures sustained transfer throughput on the testnet with post-quantum seals on. It reads every result back from blocks on the chain, so the numbers can be checked on the explorer.

First run, on two validators with post-quantum seals required: **338.9 TPS sustained for 10 minutes** and **700 TPS peak for 2 minutes**, every transfer included. Blocks, setup and how to check them: [loadtest/RESULTS.md](loadtest/RESULTS.md).

## Faucet

The faucet sends a fixed amount of tARITHM to each wallet and each client IP once per window. On first start it creates its signing key in its data directory with owner-only access and logs only the public address.

```sh
cd faucet
npm ci
npm test
FAUCET_RPC_URL=https://testnet-rpc.arithmos.fun FAUCET_DATA_DIR=./data node server.mjs
```

| Variable | Default | |
| --- | --- | --- |
| `FAUCET_RPC_URL` | none | Testnet RPC. Without it the faucet stays closed. |
| `FAUCET_AMOUNT` | `10` | tARITHM per claim |
| `FAUCET_WINDOW_HOURS` | `24` | Wait between claims per wallet and per IP |
| `FAUCET_DATA_DIR` | `/var/lib/faucet` | Signing key and claim records |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | none | Optional Cloudflare check before each claim |
| `FAUCET_GRANT_TO`, `FAUCET_GRANT_AMOUNT` | none | One-time tARITHM grant to an address (for example the testnet bridge deployer). Sent once per address and amount; recorded on the volume. |

The faucet pays a 1 gwei priority fee on top of twice the base fee, and takes nonces from mined transactions, so a send that never got mined is replaced by the next claim.

## Gas price

The testnet validator and full node accept any gas price, so transactions priced from the testnet's few-wei base fee are mined. From scripts, a 1 gwei priority fee always clears:

```sh
cast send --priority-gas-price 1gwei --rpc-url https://testnet-rpc.arithmos.fun ...
```

## Testnet bridge

`bridge/` lets anyone claim test coins on Arithmos Testnet (7777001) and move them between Arithmos Testnet, Hegotá devnet-0 (705632405) and BNB Smart Chain Testnet (Chapel, 97) without a wallet and without paying gas. The page is at https://testnet-bridge.arithmos.fun; every bridge from every Ledger is listed at `/bridges`.

**Hub and spokes.** Arithmos Testnet is the hub: one contract (`contracts/TestnetLedgerHub.sol`) holds every coin's reserve and pays the claims. Hegotá devnet-0 (`contracts/TestnetLedgerSpoke.sol`) and BNB Smart Chain Testnet (`contracts/PqLedgerSpoke.sol`) are spokes, where each coin is an ERC-20 under its own name (`contracts/BridgedToken.sol`) that the spoke alone mints, burns and moves, backed 1:1 by what the hub holds locked for that spoke (`lockedFor[spoke][asset]`). A bridge from the hub locks coins for the destination spoke; a bridge back burns them on the spoke and releases them. A bridge between two spokes passes the hub: the source spoke burns, the hub moves the backing from the source spoke to the destination spoke (`FORWARD`), and the destination spoke mints, all for one signature. A new testnet joins as another spoke with an `ADD_PEER` operation signed by 2 of 3 attestors, without redeploying the hub.

| Coin | Name | Claim per 24 h | Reserve on the hub |
|---|---|---|---|
| tARITHM | Test ARITHM | 100 | 10,000,000 native tARITHM, paid in with `fundPool` |
| tArithmETH | Arithmos Test ETH | 1 | 10,000,000, a fixed-supply `ReserveToken` minted to the hub |
| tArithmBNB | Arithmos Test BNB | 1 | 10,000,000, `ReserveToken` |
| tArithmUSDC | Arithmos Test USDC | 1,000 | 10,000,000, `ReserveToken` |

Claims are once per Ledger and coin per 24 hours, on the hub only. A send moves a balance to another Ledger on the same chain. `deposit(ledger, asset, amount)` credits a Ledger from any wallet. The contracts have no owner, pause or upgrade.

**Ledger.** Each user has a testnet Arithmos Ledger: an ML-DSA-87 key made in the browser with `lib-ml-dsa-credential.mjs`, copied unchanged from Arithmos Markets: encrypted with a password (scrypt and AES-GCM), backed up as a `.arithm` file, restored from that file and password. The Ledger address is the last 20 bytes of the keccak256 hash of the public key, derived like an Ethereum address, and it is the same on all three chains. Keys are stored under the testnet-bridge.arithmos.fun origin, apart from the mainnet Ledger.

**What is verified where.**

| Step | Signature | Checked by |
|---|---|---|
| Claim, send or bridge on Arithmos Testnet or Hegotá devnet-0 | ML-DSA-87 | the bridge attestors, off-chain (neither chain verifies ML-DSA) |
| Send or bridge on BNB Smart Chain Testnet | ML-DSA-65 | `PqLedgerSpoke` on-chain, through the precompile at `0x71` |
| Linking a Ledger's ML-DSA-65 key on BNB Smart Chain Testnet (once) | ML-DSA-87 | the bridge attestors, then 2 of 3 sign the `LINK` operation |
| Coins arriving on any chain, forwards through the hub | EIP-712 | 2 of 3 attestors, because a chain cannot read another chain's state |

**BNB Smart Chain Testnet.** Since BNB Chain's Hooke hard fork the chain verifies ML-DSA-65 (NIST FIPS 204) natively (BEP-736). The Ledger's ML-DSA-65 key is derived from its ML-DSA-87 secret key (SHAKE256 with the label `Arithmos ML-DSA-65 key from ML-DSA-87 v1`, then ML-DSA-65 key generation; `lib-ml-dsa-65.mjs`), so the same backup and password open both. The first time a Ledger acts on BNB Smart Chain Testnet, it also signs with ML-DSA-87 a link of that key (by its keccak256 hash) to its Ledger address; the attestors check it and the spoke records it for good (`keyOf`, `ledgerOfKey`; it can never be changed or reused for another Ledger). From then on `act(action, publicKey, signature)` accepts only a valid ML-DSA-65 signature over `actionHash(...)` by the linked key, with the Ledger's next nonce: no attestor, relayer or other key can authorize a Ledger's action there. Each accepted action emits `PostQuantumVerified(opId, account, actionHash)`. Coins can arrive at a Ledger before its key is linked.

**Precompile format.** Probed on BNB Smart Chain Testnet on 2026-12-22 with throwaway keys: the input is `public key (1952 bytes) | message (32 bytes) | signature (3309 bytes)`, signed with the FIPS 204 empty context; it returns a 32-byte word, 1 for a valid signature and 0 otherwise. A corrupted signature, another message, another key, a signing context, a 64-byte message or a short input all return 0. A chain without the precompile returns an empty answer, which `verify()` treats as invalid. `scripts/deploy-hub.mjs` repeats this check before deploying.

**Service.** `service/` keeps the three attestor keys and the relayer key on its volume (created on first start). `POST /api/action` checks the signatures (ML-DSA-87 off-chain; on BNB Smart Chain Testnet also the ML-DSA-65 signature and the link, so a bad request costs no gas), the nonce, the balance or claim window, the reserve, a Cloudflare Turnstile token for claims, and rate limits per network and Ledger. The engine signs operations with the attestors and the relayer submits them and pays the gas on every chain: tARITHM on Arithmos, ETH on Hegotá, tBNB on BNB Smart Chain. Users pay no gas. A bridge is delivered after 1 confirmation on Arithmos, 2 on Hegotá or 3 on BNB Smart Chain. Other endpoints: `/api/config`, `/api/status` (attestors, relayer gas per chain, reserves, `lockedForSpokes`), `/api/account?id=` (balances and nonces on every chain), `/api/ledger?id=` (whether an address has been used as a Ledger), `/api/actions?id=` or `?account=`, `/api/bridges` (the latest bridges from every Ledger). `/bsc` redirects to `/`.

On testnet one service holds all three attestor keys, so the 2-of-3 rule protects against mistakes, not against that service. The contracts still refuse anything the rules above do not allow, and on BNB Smart Chain Testnet a Ledger's own actions need its ML-DSA-65 signature.

```sh
cd bridge
npm ci
npm test               # contracts and the service against three local chains
npm run build          # recompile artifacts/contracts.json and web/ml-dsa-65.js after a change
node scripts/try.mjs   # check the live bridge from a terminal: the page files, every route both ways (3 bridges each), a send on each chain
```

Deployment, in order:

1. Start the service (`npm start`, with `BRIDGE_DATA_DIR` on persistent storage). It creates its keys and shows its attestors and relayer at `/api/status`, with or without contract addresses.
2. Fund the deployer: 10,000,000 tARITHM plus gas on Arithmos with a one-time faucet grant (`FAUCET_GRANT_TO`, `FAUCET_GRANT_AMOUNT`, see Faucet), devnet ETH from the Hegotá faucet and tBNB from the BNB Smart Chain Testnet faucet.
3. On the machine with the deployer key: `node scripts/deploy-hub.mjs plan`, then `node scripts/deploy-hub.mjs deploy`. It checks the precompile, deploys the hub with the three reserve tokens, pays the tARITHM reserve in, deploys both spokes, gives the relayer 1,000 tARITHM, 1 ETH and 0.1 tBNB for gas, and prints the variables for step 4. Amounts can be changed with `BRIDGE_RESERVE_TARITHM`, `BRIDGE_RELAYER_TARITHM`, `BRIDGE_RELAYER_ETH` and `BRIDGE_RELAYER_TBNB` (0 skips a relayer top-up). Progress is kept in `deployment-hub.json`.
4. Set `BRIDGE_HUB_ADDRESS`, `BRIDGE_HEGOTA_ADDRESS` and `BRIDGE_BSC_ADDRESS` on the service, and `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` for claims. `BRIDGE_BSC_RPC_URL`, `BRIDGE_HEGOTA_RPC_URL` and `BRIDGE_ARITHMOS_RPC_URL` override the public RPCs.

Live deployment (testnet, 2026-12-22), checked end to end with `scripts/try.mjs` (18 bridges over every route, a send on each chain):

| Contract | Chain | Address |
| --- | --- | --- |
| Hub (`TestnetLedgerHub`) | Arithmos Testnet | `0xB23dc6C7b0c80870EB342505b6Aa92fe7b1082Ab` |
| tArithmETH reserve token | Arithmos Testnet | `0x5234011632cd292Ed2cBdD957F752Af82534BE51` |
| tArithmBNB reserve token | Arithmos Testnet | `0x3980293710f2d0AdE0F82f6fc9D66627C17473eA` |
| tArithmUSDC reserve token | Arithmos Testnet | `0x8b6930d0E970B4153f7369442504ecBa5FF9F764` |
| Spoke (`TestnetLedgerSpoke`) | Hegotá devnet-0 | `0x87BB2107505B919e741d8C76AE49D65AC8df3A26` |
| Spoke (`PqLedgerSpoke`) | BNB Smart Chain Testnet | `0x951a888113a324e43BB7466369ba4C84ef8f568D` |

Each spoke's ERC-20 for a coin is `tokenOf(asset)` on that spoke. The hub holds 10,000,000 of each coin in reserve.

Retired (no owner, so their balances stay where they are): the Arithmos–Hegotá lane of 2026-12-20 (bridges `0xa1b96770ff265Fc98D8ecee71C865aA73F60CA76` on Arithmos and `0xBa2F638d2614E3BC26253605E3C43994458cD33D` on Hegotá, with tETH and tUSD), the first deployment of that day (`0xFBCcF62354B083f63B6eEBf737C8d4e996922C2E` on Arithmos, `0xa1b96770ff265Fc98D8ecee71C865aA73F60CA76` on Hegotá), and the BNB Smart Chain lane of 2026-12-22 (`0x86792Cf584086139973E5c906197Ba247626E908` on Arithmos, `PqLedgerBridge` `0xFBCcF62354B083f63B6eEBf737C8d4e996922C2E` on BNB Smart Chain Testnet).

Tests: `test/hub.test.mjs` runs the hub, both spokes and the service on three local chains (claims, every route, the hub forward, the key link, refusals, `ADD_PEER`); `test/pq.test.mjs` covers `PqLedgerSpoke` alone. Local chains have no BEP-736 precompile, so `0x71` holds a stand-in that accepts only inputs a real ML-DSA-65 verifier (`@noble/post-quantum`) accepted.

Hegotá devnets are temporary: when devnet-0 shuts down, a spoke is deployed on the next devnet and added to the hub with `ADD_PEER`. The page self-hosts Inter, Inter Tight and JetBrains Mono (SIL Open Font License 1.1).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
