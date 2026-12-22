# Results: 22 December 2026

Arithmos Testnet (Chain ID 7777001), run with [`loadtest.mjs`](loadtest.mjs) at commit `689c0b4`.

| | Sustained | Peak |
|---|---|---|
| Rate sent | 340 transfers/s for 10 minutes | 700 transfers/s for 2 minutes |
| Transfers sent / included | 204,000 / 204,000 | 84,000 / 84,000 |
| Throughput | **338.9 TPS** | **700.0 TPS** |
| Blocks | 296,833 – 297,134 (302 blocks) | 297,136 – 297,196 (61 blocks) |
| Most transfers in a block | 796 | 1,400 |
| Gas used per busy block | 47.4% on average, 55.7% at most | 98.0% |
| Base fee | 7 to 56 wei | 42 to 30,421 wei |
| Block time | 2 s | 2 s |

Every block in both ranges was made by one of the two validators, in turn (151 and 151 blocks in the
sustained run, 30 and 31 in the peak run), and carries a 10,228-byte extra data field: the ECDSA commit
seals of both validators, the ML-DSA-65 proposer seal and the ML-DSA-65 commit seals of both validators.
Post-quantum seals are `required` on the testnet since block 296,700, so none of these blocks would have
been accepted without them.

## Setup

- Two validators and one full node, Arithmos Besu (`ghcr.io/arithmos-labs/besu:sha-6f932eb`), in one region.
- Same chain settings as mainnet: 2-second blocks and a 30,000,000 gas limit (at most 1,428 plain
  transfers per block, so about 714 TPS for plain transfers).
- The sender ran on the same private network as the full node and sent every transaction to it; the full
  node passed them on to the validators. 400 sender accounts, plain ARITHM transfers of 21,000 gas each.

## What the numbers mean

- **Sustained** keeps blocks around the EIP-1559 gas target (half the gas limit). The base fee then moves
  only a little, so this rate can run for as long as there is demand. Over the 10 minutes it stayed between
  7 and 56 wei, about 0.0000000000012 tARITHM for a transfer.
- **Peak** fills blocks to the gas limit. It cannot last: the base fee rises by up to 12.5% per block while
  blocks are full. After 2 minutes it had reached 30,421 wei, still about 0.00000000064 tARITHM for a
  transfer, and it falls back once blocks are less than half full.
- Throughput is bounded by the gas limit, not by the post-quantum seals: the seals are a fixed size per
  block, whatever the number of transactions in it.

## Check it yourself

Read any block in the ranges above from `https://testnet-rpc.arithmos.fun` or the explorer at
`https://testnet-explorer.arithmos.fun`. For each block, count `transactions` and compare `timestamp` with
the block before it; the extra data holds the seals described in
[PQ-SEALS.md](https://github.com/arithmos-labs/besu/blob/pq-seals-v1/docs/arithmos/PQ-SEALS.md).
