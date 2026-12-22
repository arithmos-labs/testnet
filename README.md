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

[testnet-bridge.arithmos.fun](https://testnet-bridge.arithmos.fun) connects Arithmos Testnet to Ethereum's Hegotá devnet-0 (Chain ID `705632405`). It is a testnet Ledger with no wallet needed: anyone can claim tETH, tUSD and tARITHM once a day, send them between Ledgers, bridge them both ways and send them to a wallet. Every action is signed with an ML-DSA-87 key made in the browser. A coin away from its home chain is an ERC-20 under its own name, minted only by the bridge.

| Contract | Chain | Address |
| --- | --- | --- |
| Bridge | Arithmos Testnet | `0xa1b96770ff265Fc98D8ecee71C865aA73F60CA76` |
| Bridge | Hegotá devnet-0 | `0xBa2F638d2614E3BC26253605E3C43994458cD33D` |
| tUSD | Hegotá devnet-0 | `0xB23dc6C7b0c80870EB342505b6Aa92fe7b1082Ab` |
| tARITHM (ERC-20) | Hegotá devnet-0 | `0xD0A2a57b8c7F30B90922aB5956bD013E7130c88B` |
| tETH (ERC-20) | Arithmos Testnet | `0x2dE00BD78f1b9c3E8B501FafEAbF44FD86f2b716` |
| tUSD (ERC-20) | Arithmos Testnet | `0x189745bA4a89496c6D17aC61033ce9c2fe4cF111` |

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
