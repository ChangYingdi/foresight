# Foresight

A binary prediction market that lives entirely on Solana: anyone can open a
yes/no market on a future event, trade the two outcome shares against an
on-chain automated market maker, and get paid out automatically once the
market resolves. No order book, no off-chain matching, no custodian holding
the pot — the collateral sits in a program-owned vault and every share in
circulation is backed 1:1.

Built for the Solana Perps & Prediction Markets Hackathon (December 2026).

## The problem

Prediction markets only work if people trust the payout. Centralised
versions ask users to trust an operator to hold funds, quote fair prices and
honour redemptions. On-chain versions often bolt a thin front-end onto an
order book that is empty most of the time, so early markets have no prices
at all. Foresight takes the other route: a market that is liquid from the
first trade because the pricing rule itself is the counterparty.

## How it works

Each market is built on **complete sets**. One unit of collateral (any SPL
token — the demo uses a test stablecoin with 6 decimals) always backs
exactly one YES share plus one NO share:

- **Mint set** — deposit 1 collateral, receive 1 YES + 1 NO.
- **Redeem set** — return 1 YES + 1 NO, get 1 collateral back.
- **Swap** — the pool holds YES and NO inventory and quotes a
  constant-product price (`x · y = k`) with a 1% fee that stays in the pool.
  Selling NO into the pool is how you go long YES, and vice versa. The
  implied YES price is `reserve_no / (reserve_yes + reserve_no)`.
- **Resolve** — after the deadline the market authority records the outcome.
- **Claim** — winning shares burn 1:1 for collateral. Losing shares are
  worthless, and the program rejects claims from anyone holding none of the
  winning side.

Because minting and redeeming complete sets is always open, arbitrage keeps
the pool price honest: if YES trades below what a complete set implies,
anyone can mint sets, sell the expensive leg and pocket the difference.

A small market-maker script (`client/scripts/market-maker.ts`) is included
as a starting point for keeping a live market quoted: it seeds itself with
complete sets, alternates swaps on both sides so the price keeps moving
through the pool, and unwinds pairs at the end.

## Architecture

```
program/                 Native Rust Solana program (no framework)
  src/lib.rs             All seven instructions + quote-math unit tests
client/
  src/market.ts          PDA derivation, instruction builders, account parser
  scripts/demo.ts        Full lifecycle against any RPC endpoint
  scripts/litesvm-demo.ts  Same lifecycle executed in-process with LiteSVM
  scripts/market-maker.ts  Alternating-swap quoting bot for a live market
scripts/
  setup-keys.sh          Generates the throwaway demo keypairs in keys/
evidence/
  RUN-EVIDENCE.txt       Captured output of the unit tests and the
                         end-to-end LiteSVM run
```

The program is a single native Rust binary (159 KB) using borsh for
serialisation and direct SPL Token CPIs. Accounts per market, all PDAs:

| Account | Seeds | Holds |
| --- | --- | --- |
| Market | `["market", authority, market_id]` | question, deadline, state, outcome, fee |
| YES mint | `["yes", market]` | outcome share mint, authority = market PDA |
| NO mint | `["no", market]` | outcome share mint, authority = market PDA |
| Vault | `["vault", market]` | collateral backing every outstanding set |
| Pool YES / Pool NO | `["pool_yes"/"pool_no", market]` | AMM inventory |

Instructions: `CreateMarket`, `SeedLiquidity`, `MintSet`, `RedeemSet`,
`Swap`, `Resolve`, `Claim`. Custom errors run from 6000 (`MarketClosed`) to
6012 (`AccountMismatch`); a claim with no winning shares fails with 6011
(`NothingToClaim`).

## Running it

Prerequisites: Rust with the Solana SBF toolchain (`cargo build-sbf`),
Node 20+.

```bash
# 1. Build the program and run its unit tests
cd program
cargo test            # 5 quote-math tests
cargo build-sbf       # produces target/deploy/foresight_market.so

# 2. End-to-end run, no cluster needed (LiteSVM, in-process)
cd ../client
npm install
npm run litesvm
```

The LiteSVM run executes the real compiled program against the real SPL
Token program and asserts every step. Captured output from the reference
run (2026-12-04, in `evidence/RUN-EVIDENCE.txt`):

- pool seeded with 1,000 sets → implied YES price **0.500**
- Alice mints 200 sets, sells 200 NO → receives 165.275459 YES, price moves
  to **0.590**
- Bob mints 300 sets, sells 300 YES → receives 314.91762 NO, price moves
  to **0.438**
- market resolves YES; Alice claims and is paid exactly **365.275459**
  collateral for her 365.275459 YES shares
- Bob's claim is rejected with error **6011** — he holds no winning shares

### Against a live cluster

```bash
scripts/setup-keys.sh                 # one-time: demo keypairs in keys/
solana program deploy program/target/deploy/foresight_market.so \
  --program-id program/target/deploy/foresight_market-keypair.json \
  --keypair keys/authority.json --url https://api.devnet.solana.com
cd client
RPC_URL=https://api.devnet.solana.com npm run demo
```

Program ID: `8WtofrmiZWV1bpQV91rZpJpAvpbmKR1qb5MwDDUYzTPZ`

Deployment status, stated plainly: the program is built and fully exercised
in-process, but the devnet deployment itself is still pending. The public
devnet RPC faucet was shut down (the endpoint now returns HTTP 410 and
points at the web faucet), so the deploy account has to be funded through
faucet.solana.com first; after that the two commands above are all that is
left. The demo and market-maker scripts are cluster-agnostic and were run
against the identical instruction set in the LiteSVM environment.

## Design choices and honest limitations

- **The market authority resolves.** For a hackathon scope this keeps
  resolution simple and auditable on-chain; a production version would plug
  in an oracle or optimistic dispute flow instead. Nothing about the
  trading or payout path depends on who resolves.
- **Pool inventory is not swept after resolution.** Winning shares the pool
  itself holds stay in the pool; the collateral behind them remains in the
  vault rather than being paid out to a liquidity provider. Traders are
  always paid in full — the vault is never undercollateralised — but an LP
  cannot withdraw that residual. Documented here rather than hidden.
- **One collateral token per market, fixed 1% fee, binary outcomes only.**
  Multi-outcome markets and per-market fees are natural next steps; the
  complete-set accounting generalises directly.

## License

MIT
