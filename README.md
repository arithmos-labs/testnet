# Arithmos Testnet

A public test network for Arithmos. It runs the same Hyperledger Besu QBFT setup as mainnet: 2-second blocks, the same consensus settings and the same block reward schedule. It uses its own Chain ID and a test coin with no value.

Arithmos is building toward PQAI-safe consensus and execution layers. User Ledger actions are already signed with ML-DSA-87. For the chain itself, Consensys, which maintains Besu, has [committed to making QBFT post-quantum ready](https://consensys.com/blog/our-post-quantum-commitment-to-enterprise-besu), with post-quantum accounts for QBFT planned for 2027; post-quantum validator signing follows that work.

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
```

## Genesis

The testnet genesis keeps the mainnet's QBFT settings and reward schedule and changes the Chain ID to 7777001. It allocates the faucet's starting balance and lists the four starting validators, which Arithmos Labs runs.

SHA-256 of `genesis/testnet.json`:

```
4561d4333a896d477a6c1ab7c08b0175ea204b13a9ac582d3c24b7ba17cae288
```

Check your copy:

```sh
sha256sum genesis/testnet.json
```

## Nodes

Since block 101,900 the testnet runs on one validator, `0xc26fa8ddbd6a7a6103136ba02de587306a3716db`, run by Arithmos Labs. The other three genesis validators were voted out of the validator set with QBFT votes and are no longer online. The genesis is unchanged, so its checksum above still holds, and nodes that sync from block 0 follow the change on chain.

Testnet does not take outside validators and pays no real rewards. Joining the testnet with your own node is not open yet. To run a node or a validator, see [arithmos-node](https://github.com/arithmos-labs/arithmos-node) for mainnet.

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
