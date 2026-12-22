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

[testnet-bridge.arithmos.fun](https://testnet-bridge.arithmos.fun) is served from `bridge/`. It lets anyone claim tETH, tUSD and tARITHM and move them between Arithmos Testnet (7777001) and Hegotá devnet-0 (705632405) without a wallet.

**Ledger.** Each user has a testnet Arithmos Ledger: an ML-DSA-87 key made in the browser with `lib-ml-dsa-credential.mjs`, copied unchanged from Arithmos Markets: encrypted with a password (scrypt and AES-GCM), backed up as a `.arithm` file, restored from that file and password. The Ledger address is the last 20 bytes of the keccak256 hash of the public key, derived like an Ethereum address, and is the same on both chains. Users share it to receive coins. Keys are stored under the testnet-bridge.arithmos.fun origin, apart from the mainnet Ledger. Every action (claim, send to another Ledger, send to a wallet, bridge) is an ML-DSA-87 signature over `actionHash(...)`: chain, bridge, Ledger, Ledger nonce, kind, asset, amount, destination chain and Ledger, recipient wallet.

**Contracts.** `contracts/TestnetLedgerBridge.sol` runs on both chains and keeps a balance per Ledger address and asset. On its home chain a coin is held by the bridge. Away from home it is an ERC-20 that the bridge deploys and alone mints, burns and moves for Ledgers (`contracts/BridgedToken.sol`): tARITHM on Hegotá, tETH and tUSD on Arithmos. Bridged coins therefore show on each explorer under their own name; sent to a wallet they are ordinary ERC-20 tokens, and transferring them to a Ledger address credits that Ledger. It executes an operation only with signatures from 2 of its 3 attestors (EIP-712), the Ledger's next nonce, enough balance, and, for coins arriving from the other chain, coins locked for that chain. Claims are once per Ledger and asset per 24 hours. A transfer moves a balance to another Ledger on the same chain.

| Asset | Home chain | Claim | Paid from |
|---|---|---|---|
| tETH | Hegotá devnet-0 | 0.05 | pool of devnet ETH in the Hegotá bridge |
| tUSD | Hegotá devnet-0 | 1,000 | minted by the Hegotá bridge (`TestUSD`, minter = bridge) |
| tARITHM | Arithmos Testnet | 100 | pool of native tARITHM in the Arithmos bridge |

A coin bridged away from its home chain is locked there and minted as its ERC-20 on the other chain; bridging it back burns the token and releases the coin. Sending to a wallet works on both chains: the coin itself on its home chain, its ERC-20 elsewhere. `deposit(ledger, asset, amount)` adds native coins or tUSD from a wallet. The contracts have no owner, pause or upgrade.

**Service.** `service/` keeps the three attestor keys and the relayer key on its volume (created on first start). `POST /api/action` checks the ML-DSA-87 signature (no EVM chain verifies ML-DSA-87 yet, so this check is off-chain), the nonce, the balance or claim window, the pool, a Cloudflare Turnstile token for claims, and rate limits per network and Ledger. The engine then signs the operation with the attestors and the relayer submits it and pays the gas: ETH on Hegotá, tARITHM on Arithmos. A bridge is delivered after 1 confirmation on Arithmos or 2 on Hegotá. Other endpoints: `/api/config`, `/api/status` (attestors, relayer gas, pools), `/api/account?id=` (balances and nonces), `/api/ledger?id=` (whether an address has been used as a Ledger, so the page warns before sending to a wallet address), `/api/actions?id=` or `?account=` (sent and received), `/api/bridges` (the latest 30 bridges from every Ledger and how many were delivered, shown on the public `/bridges` page and the Everyone tab).

On testnet one service holds all three attestor keys, so the 2-of-3 rule protects against mistakes, not against that service. The contracts still refuse anything the rules above do not allow.

```sh
cd bridge
npm ci
npm test               # contracts and the service against two local chains
npm run build          # recompile artifacts/contracts.json, web/ml-dsa.js and web/ml-dsa-65.js after a change
node scripts/try.mjs   # check the live bridge from a terminal: throwaway Ledger, claims, bridges both ways
```

Deployment, in order:

1. Start the service (`npm start`, with `BRIDGE_DATA_DIR` on persistent storage). Without contract addresses it only creates its keys and shows the addresses at `/api/status`.
2. Fund the deployer: devnet ETH from the Hegotá faucet, and tARITHM with a one-time faucet grant (`FAUCET_GRANT_TO`, `FAUCET_GRANT_AMOUNT`, see Faucet).
3. On the machine with the deployer key: `node scripts/deploy.mjs plan`, then `node scripts/deploy.mjs deploy`. It deploys tUSD and the bridge on Hegotá, the bridge on Arithmos, fills the tETH pool (8) and tARITHM pool (1,000,000), gives the relayer 1 ETH and 1,000 tARITHM for gas (0 skips it, for example on a redeploy that keeps the relayer), and prints the variables for step 4. Amounts can be changed with `BRIDGE_POOL_TETH`, `BRIDGE_POOL_TARITHM`, `BRIDGE_RELAYER_ETH` and `BRIDGE_RELAYER_TARITHM`. Progress is kept in `deployment.json`.
4. Set `BRIDGE_HEGOTA_ADDRESS`, `BRIDGE_ARITHMOS_ADDRESS` and `BRIDGE_TUSD_ADDRESS` on the service, and `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` for claims.

Live deployment (testnet, 2026-12-20):

| Contract | Chain | Address |
| --- | --- | --- |
| Bridge | Arithmos Testnet | `0xa1b96770ff265Fc98D8ecee71C865aA73F60CA76` |
| Bridge | Hegotá devnet-0 | `0xBa2F638d2614E3BC26253605E3C43994458cD33D` |
| tUSD | Hegotá devnet-0 | `0xB23dc6C7b0c80870EB342505b6Aa92fe7b1082Ab` |
| tARITHM (BridgedToken) | Hegotá devnet-0 | `0xD0A2a57b8c7F30B90922aB5956bD013E7130c88B` |
| tETH (BridgedToken) | Arithmos Testnet | `0x2dE00BD78f1b9c3E8B501FafEAbF44FD86f2b716` |
| tUSD (BridgedToken) | Arithmos Testnet | `0x189745bA4a89496c6D17aC61033ce9c2fe4cF111` |

The first deployment of the same day (bridges `0xFBCcF62354B083f63B6eEBf737C8d4e996922C2E` on Arithmos and `0xa1b96770ff265Fc98D8ecee71C865aA73F60CA76` on Hegotá) is retired; its pools cannot be withdrawn because the contracts have no owner. The deployer reached the same nonce on both chains, so the live Arithmos bridge and the retired Hegotá bridge share the address `0xa1b9…CA76`; on Arithmos Testnet that address is the live bridge (it created tETH and tUSD there).

### Post-quantum lane: BNB Smart Chain Testnet

Status: the code and tests are here; the contracts are not deployed yet. Their addresses will be listed in this section once they are live.

`/bsc` moves tARITHM between Arithmos Testnet (7777001) and BNB Smart Chain Testnet (Chapel, 97). A Ledger can claim 20 tARITHM on Arithmos once every 24 hours on this lane (the Hegotá lane's claim stays 100). Since BNB Chain's Hooke hard fork, BNB Smart Chain Testnet verifies ML-DSA-65 (NIST FIPS 204) signatures natively (BEP-736), so on that chain a Ledger's actions are checked by the contract itself.

**What is verified where.**

| Step | Signature | Checked by |
|---|---|---|
| Send, withdraw or bridge from BNB Smart Chain Testnet | ML-DSA-65 | `PqLedgerBridge` on-chain, through the precompile at `0x71` |
| Claim, send, withdraw or bridge from Arithmos Testnet | ML-DSA-87 | the bridge attestors, off-chain (Arithmos has no ML-DSA precompile) |
| Coins arriving on either chain | EIP-712 | 2 of 3 attestors, because a chain cannot read another chain's state |

No attestor, relayer or other key can authorize a Ledger's action on BNB Smart Chain Testnet: `act(action, publicKey, signature)` accepts only a valid ML-DSA-65 signature over `actionHash(...)` by the key whose hash is the Ledger address, with the Ledger's next nonce. Anyone may submit it; the relayer only pays the tBNB gas. Each accepted action emits `PostQuantumVerified(opId, account, actionHash)`.

**Precompile format.** Probed on BNB Smart Chain Testnet on 2026-12-22 with throwaway keys: the input is `public key (1952 bytes) | message (32 bytes) | signature (3309 bytes)`, signed with the FIPS 204 empty context; it returns a 32-byte word, 1 for a valid signature and 0 otherwise. A corrupted signature, another message, another key, a signing context, a 64-byte message or a short input all return 0. A chain without the precompile returns an empty answer, which `verify()` treats as invalid. `scripts/deploy-pq.mjs` repeats this check before deploying.

**Keys.** The ML-DSA-65 key is derived from the Ledger's ML-DSA-87 secret key (SHAKE256 with the label `Arithmos ML-DSA-65 key from ML-DSA-87 v1`, then ML-DSA-65 key generation; `lib-ml-dsa-65.mjs`), so the same `.arithm` backup and password open both. Its Ledger address is the last 20 bytes of the keccak256 hash of the ML-DSA-65 public key, so it differs from the Arithmos Ledger address; a bridge names the receiving Ledger on the other chain.

**Contracts.** `contracts/PqLedgerBridge.sol` on BNB Smart Chain Testnet holds tARITHM as a `BridgedToken` it alone mints, burns and moves. On Arithmos the lane has its own `TestnetLedgerBridge` whose peer is chain 97, with tARITHM only and its own claim pool, so the Hegotá contracts stay as they are. Arithmos releases tARITHM only up to the amount it locked for BNB Smart Chain Testnet. Neither contract has an owner, pause or upgrade.

**Service.** Set `BRIDGE_PQ_ARITHMOS_ADDRESS` and `BRIDGE_PQ_BSC_ADDRESS` to turn the lane on (`BRIDGE_BSC_RPC_URL` overrides the public RPC). It runs its own engine and state file next to the Hegotá lane. Endpoints: `POST /api/pq/action` (ML-DSA-87 for Arithmos, ML-DSA-65 for BNB Smart Chain Testnet, checked off-chain first so a bad request costs no gas), `/api/pq/config`, `/api/pq/account?arithmos=&bsc=`, `/api/pq/actions?id=` or `?account=`; `/api/status` reports the lane under `pq`. BNB Smart Chain Testnet bridges are delivered after 3 confirmations.

Deployment, in order:

1. Fund the deployer with tBNB from the BNB Smart Chain Testnet faucet; it also needs tARITHM for the claim pool.
2. `node scripts/deploy-pq.mjs plan`, then `node scripts/deploy-pq.mjs deploy`. It checks the precompile, deploys `PqLedgerBridge` on BNB Smart Chain Testnet and the lane bridge on Arithmos, fills the tARITHM pool (5,000, `BRIDGE_PQ_POOL_TARITHM`; refill it any time with `fundPool`), gives the relayer 0.1 tBNB (`BRIDGE_RELAYER_TBNB`) and prints the variables for the service. Progress is kept in `deployment-pq.json`.
3. Set the two variables on the service.

Tests: `test/pq.test.mjs` (contract) and `test/pq-service.test.mjs` (end to end). Local chains have no BEP-736 precompile, so `0x71` holds a stand-in that accepts only inputs a real ML-DSA-65 verifier (`@noble/post-quantum`) accepted.

Refill a pool with `fundPool(asset, amount)` from any wallet; while a pool is empty its claims show as paused. Hegotá devnets are temporary: when devnet-0 shuts down, the bridge is deployed again on the next devnet. The page self-hosts Inter, Inter Tight and JetBrains Mono (SIL Open Font License 1.1).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
