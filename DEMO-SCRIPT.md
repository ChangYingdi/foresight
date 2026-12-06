# Foresight — demo video script (target: under 3 minutes)

Screen recording, terminal only. One take is fine; the run is deterministic.
Before recording: `cd client && npm install` done, program built
(`program/target/deploy/foresight_market.so` exists), terminal font large
enough to read at 1080p.

| Time | On screen | Narration |
| --- | --- | --- |
| 0:00–0:15 | README top section | "This is Foresight — a prediction market that runs entirely on Solana. No order book and no custodian: every YES and NO share is backed one-to-one by collateral locked in a program vault, and an on-chain AMM is the counterparty for every trade." |
| 0:15–0:35 | `program/src/lib.rs`, scroll the instruction enum and the quote function | "It's a single native Rust program — no framework. Seven instructions: create a market, seed liquidity, mint and redeem complete sets, swap against the pool, resolve, and claim. Pricing is constant-product with a one percent fee that stays in the pool." |
| 0:35–0:50 | `cd program && cargo test` | "The quote math has unit tests — balanced pool, fee handling, and the guarantee that a swap can never drain the pool. Five tests, all passing." |
| 0:50–2:20 | `cd ../client && npm run litesvm`, let the output scroll, pause on each numbered step | Step 1: "We create a test stablecoin and fund three wallets." Step 2: "The market asks: will SOL close above 250 dollars this week?" Step 3: "Seeding a thousand complete sets puts the YES price at exactly fifty cents." Step 4: "Alice goes long YES — she mints sets and sells the NO leg into the pool. The price moves to fifty-nine cents." Step 5: "Bob takes the other side, price drops to forty-three point eight." Step 6: "Deadline passes, the market resolves YES." Step 7: "Alice claims and is paid exactly what her winning shares are worth — and Bob's claim is rejected on-chain, error 6011, because he holds no winning shares." |
| 2:20–2:45 | The final `ALL CHECKS PASSED` line, then the README "Running it" section | "That whole run executes the real compiled program in-process. The same scripts deploy to devnet unchanged — the deploy commands are in the README. The one piece still pending is funding the deploy account through the web faucet, because the public RPC faucet was shut down; that's stated openly in the README rather than papered over." |
| 2:45–3:00 | Architecture table in README | "Complete sets keep the vault fully collateralised at all times, arbitrage keeps the price honest, and nobody has to trust an operator to get paid. That's Foresight." |

## Fallback if a take goes wrong

- The LiteSVM run takes ~5 seconds; if a recording glitches, just re-run —
  output is identical every time except account addresses.
- If asked why this is not a devnet explorer link: the answer is in the
  README's deployment-status paragraph. Do not claim a devnet deployment
  that has not happened yet.
