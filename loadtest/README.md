# Load test

Measures how many transfers per second Arithmos Testnet includes in blocks, with post-quantum QBFT seals on.
Every number it reports comes from blocks on the chain, so anyone can check it with any RPC or the explorer.

## What it does

1. `init` creates a funding key in `data/` (ignored by git) and prints only its address.
2. `fund` splits the funding balance across `SENDERS` accounts derived from that key.
3. `run` sends plain ARITHM transfers (21,000 gas each) at each rate in `RATES` for `STEP_SECONDS`,
   then reads the blocks of that step and reports:
   - **sustained TPS**: transactions in busy blocks over the time those blocks took (each block is
     credited with the time since its parent, capped at the 2-second block period, so idle stretches
     before a step are not counted);
   - the most transactions in one block and how full its gas limit was;
   - the block range, to look up on the explorer.

It stops when the sender cannot keep up with the rate, or when the chain falls behind what was sent.
Results are written to `data/results.json`.

`auto` does all of it in one go for a one-off service: it creates the key, waits until the funding
address holds `SENDERS × FUND_EACH`, funds the senders, runs the steps and then idles.

## Run it

```sh
npm install
node loadtest.mjs init                 # send test coins to the printed address
node loadtest.mjs fund
RATES=100,200,400,700 node loadtest.mjs run
```

| Variable | Default | |
|---|---|---|
| `RPC_URL` | `https://testnet-rpc.arithmos.fun` | JSON-RPC endpoint |
| `RPC_ORIGIN` | empty | `Origin` header to send |
| `SENDERS` | `200` | sender accounts |
| `FUND_EACH` | `0.05` | test coins per sender |
| `RATES` | `50,100,200,400,700` | transfers per second, one step each; `rate:seconds` sets a step's own length, e.g. `350:600,700:120` |
| `STEP_SECONDS` | `60` | length of each step |
| `BATCH_SIZE` / `CONCURRENCY` | `20` / `16` | JSON-RPC batch size and parallel requests |
| `BLOCK_PERIOD` | `2` | block period used to credit busy blocks |
| `TIP_WEI` / `MAX_FEE_WEI` | `1` / `1000000000` | priority fee, and the fee ceiling that keeps transactions valid while full blocks raise the base fee |

## Sustained and peak

Under EIP-1559 the base fee rises by up to 12.5% per block while blocks are more than half full, and
falls when they are less. A rate that keeps blocks at or below half full can run for as long as you like
at a flat fee: that is the **sustained** rate. A rate that fills blocks completely is a **peak**: it can
only last minutes before the fee climbs. Report both, and say which is which.

## Limits to keep in mind

- A block holds at most `gasLimit / 21000` transfers. With the testnet's 30,000,000 gas limit and
  2-second blocks that is 1,428 transfers per block, so about 714 TPS for plain transfers.
- The sender signs and sends from one process. Far from the node, it can become the bottleneck before
  the chain does; the run says so when it happens.

## Results

Testnet results, with the blocks to check them: [RESULTS.md](RESULTS.md).

## Local check

On a local network of four validators running Arithmos Besu with seals `required`, 2-second blocks and a
30,000,000 gas limit, a 700/s step filled blocks to 1,428 transfers (100% of the gas limit), about
600 TPS sustained over that step. Every block carried the proposer seal and three ML-DSA-65 commit seals.
