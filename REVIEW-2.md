# Second-pass adversarial review — Foresight

Date: 2026-12-04. Checker: independent second-pass reviewer (did not
build the project; did not rely on REVIEW-1.md except to avoid repeating
its checks). Method: full source read of `program/src/lib.rs` and
`client/src/market.ts`, line-by-line cross-check against README,
SUBMISSION-PACK and `evidence/RUN-EVIDENCE.txt`, plus an independent
re-run of `cargo test` (5/5 pass) and artifact size check
(`foresight_market.so` = 159,184 bytes, matches the evidence file).

## Verdict: FAIL — one medium defect must be fixed before submission

Everything that touches money is sound (details below). The failure is a
boundary defect in market creation: the advertised maximum question
length cannot actually be stored in the allocated account.

## Findings

### M1 (medium) — MARKET_SPACE is too small for the maximum question

`program/src/lib.rs`: `MAX_QUESTION_LEN = 160` (line 43),
`MARKET_SPACE = 400` (line 44).

The borsh-serialised `Market` layout is:

| Field | Bytes | Cumulative |
| --- | --- | --- |
| authority | 32 | 32 |
| market_id | 8 | 40 |
| collateral_mint | 32 | 72 |
| yes_mint | 32 | 104 |
| no_mint | 32 | 136 |
| vault | 32 | 168 |
| pool_yes | 32 | 200 |
| pool_no | 32 | 232 |
| end_time | 8 | 240 |
| state | 1 | 241 |
| outcome | 1 | 242 |
| fee_bps | 2 | 244 |
| bump | 1 | 245 |
| question length prefix | 4 | 249 |
| question bytes | up to 160 | **up to 409** |

The struct has **seven** pubkeys (224 bytes), not six — the comment above
`MARKET_SPACE` ("6 pubkeys (192) … = 377") undercounts by one pubkey, so
the true worst case is 409 bytes in a 400-byte account.

Reproduction: `CreateMarket` with a question of 152–160 bytes passes the
`question.len() > MAX_QUESTION_LEN` check, creates all the PDA accounts,
then `save_market` executes `data[..bytes.len()]` with
`bytes.len() = 401..=409 > 400` and panics; the transaction aborts.
No funds are at risk (creation is atomic and no user collateral has
moved), but the documented limit is wrong and a judge probing the
boundary hits a crash instead of a clean error.

Fix (either): raise `MARKET_SPACE` to 416 (and fix the comment), or
lower `MAX_QUESTION_LEN` to 151. The client demo uses a 36-byte
question, so the reference run is unaffected.

### L1 (low, cosmetic) — early Resolve reuses error 6000

`resolve()` returns `MarketError::MarketClosed` (6000) when called
before `end_time`. Behaviour is correct (resolution is refused); only
the error name is misleading for client developers. Not a blocker.

### L2 (low, informational) — display-side precision in the client

`impliedYesPrice` in `client/src/market.ts` converts `bigint` reserves
to `Number`, losing exactness above 2^53 base units. Display only; no
on-chain effect. Fine at any realistic demo scale.

## Areas attacked and cleared

### 1. Fund safety / full collateralisation

Invariant verified by reading every instruction: vault balance always
equals total minted complete sets, and every payout path burns first.

- `SeedLiquidity` / `MintSet`: collateral transfer-in and the YES+NO
  mint are in the same instruction; a failed transfer aborts both.
  Seeding is authority-only and repeatable, but every call is balanced.
- `RedeemSet`: burns `amount` of both legs before the vault pays out;
  insufficient balance on either leg aborts the whole transaction.
- `Swap`: moves shares between user and pool only; share supply and
  vault are untouched, so swaps cannot affect collateralisation.
- `Claim`: burns the caller's entire winning balance, then pays the
  same amount from the vault. A second claim finds balance 0 and fails
  with 6011 (`NothingToClaim`) — no double-claim path. Passing the
  pool's token account as the winning account fails the owner check in
  `check_token_account` (pool accounts are owned by the market PDA, not
  the caller); passing the vault as the collateral destination fails
  the same check.
- After resolution the pool's own winning shares are never claimed, so
  the vault ends with a surplus, never a deficit: user claims can never
  exceed the vault. The README discloses that this residual is locked.
- Authority abuse surface: the authority can only (a) seed balanced
  liquidity with its own collateral, (b) resolve after the deadline.
  There is no withdraw instruction, no fee-update path (`fee_bps` is
  written once from the `FEE_BPS` constant at creation), and no way to
  mint shares without an equal collateral transfer in the same
  instruction. Arbitrary resolution by the authority is the documented
  hackathon-scope limitation and is disclosed in the README.

### 2. Quote math boundaries

`quote_out` (u128 internally):

- Zero reserve or zero input returns `None` → `PoolTooSmall`; a dust
  input whose fee-adjusted value rounds to 0 (`amount_in = 1` at 1%
  fee) also returns `None`, so a swap can never take input and pay 0.
- Rounding always favours the pool: the fee-adjusted input is floored,
  and the post-trade output reserve uses ceiling division, so the pool
  never pays a fractional extra unit. The pool also receives the full
  `amount_in` while the quote only credits the fee-adjusted part —
  `k` strictly grows on every swap.
- Output is rejected if `out == 0` or `out >= reserve_out`: the pool
  can never be drained, at any input size (the shipped test with
  10,000,000 into a 1,000 pool re-verified in source).
- `reserve_in * reserve_out` in u128 cannot overflow for u64 reserves.
- Mint/redeem/claim are exact 1:1 with no rounding anywhere.

### 3. State machine

- `require_open_trading` gates seed/mint/redeem/swap on
  `state == OPEN && now < end_time`; `Resolve` requires
  `state == OPEN && now >= end_time`. The two windows meet exactly at
  the deadline — no gap where both are possible, no overlap.
- Double resolution is refused (`AlreadyResolved`, 6002). Claim before
  resolution is refused (`MarketNotResolved`, 6001). Trading after the
  deadline but before resolution is refused.
- `CreateMarket` rejects `end_time <= now` and questions over the byte
  limit (see M1 for the storage side of that limit). A duplicate
  (authority, market_id) market fails at PDA account creation.
- Bad swap side (anything but 0/1) → `BadSide`; bad outcome (anything
  but 1/2) → `BadOutcome`; zero amounts → `ZeroAmount` everywhere.

### 4. Client ↔ program encoding

Checked field-by-field, not sampled:

- Enum tags: client writes a single u8 per variant, order
  Create/Seed/Mint/Redeem/Swap/Resolve/Claim = 0–6, matching the Rust
  enum order. (This is the bug class the first pass caught; it stays
  fixed.)
- `CreateMarket` payload: u64 id, u32 byte-length + UTF-8 bytes
  (client uses the Buffer's byte length, not the JS string length),
  i64 end time — matches borsh.
- `Swap` payload: u8 side, u64 amount_in, u64 min_out — matches.
- Account lists for all seven instructions match the program's
  `next_account_info` order exactly, including the easy-to-swap
  RedeemSet/Claim ordering (yes, no, yes_mint, no_mint, vault,
  collateral).
- `parseMarket` offsets (authority 0, market_id 32, end_time 232,
  state 240, outcome 241, fee_bps 242, question length 245, question
  249) match the borsh layout computed in M1 exactly.
- PDA seed derivations in the client match the program's
  `find_program_address` calls.

### 5. Numbers in README / pack vs. evidence

Recomputed the whole reference run from the CPMM formula by hand:

- Alice: eff. input 198 of 200 → out = 165.275459 ✓ (evidence log
  `out=165275459`); her total 365.275459 ✓; post-trade price
  1200 / 2034.724541 = 0.590 ✓.
- Bob: out = 314.917620 ✓ (evidence `out=314917620`); price
  885.08238 / 2019.806921 = 0.438 ✓.
- Claim pays exactly 365.275459; collateral 9,800 → 10,165.275459 ✓.
- Error 6011 = 0x177b as shown in the evidence log ✓; the full custom
  error range 6000–6012 in the README matches the enum's declaration
  order (6011 = `NothingToClaim`) ✓.
- Program size 159,184 bytes, program ID
  `8WtofrmiZWV1bpQV91rZpJpAvpbmKR1qb5MwDDUYzTPZ`, 5 unit tests, 1% fee
  — consistent across README, pack, evidence, and source; the test run
  was independently reproduced (5/5 pass).
- The demo script's narration ("Will SOL close above $250 this week?",
  prices, 6011) matches the actual demo code and output. The pack and
  README both state plainly that devnet deployment is still pending —
  no overclaim found. The market-maker bot's README description (mint
  sets, alternate swaps, redeem pairs at the end) matches
  `client/scripts/market-maker.ts`. No template boilerplate or
  placeholder claims remain beyond the two labelled link slots (GitHub
  URL, video URL).

## Bottom line

Fix M1 (one constant, or the length cap), rebuild, re-run the LiteSVM
lifecycle once, and this is submittable. The money paths, the math, the
state machine, and the client encoding all survived adversarial review.

## Fix verification — M1 repaired (2026-12-04)

Change (only this, no logic touched): in `program/src/lib.rs`,
`MARKET_SPACE` raised from 400 to 416, and the comment above it
corrected — the struct has 7 pubkeys (224 bytes), not 6, so the borsh
worst case is 224 + 16 + 5 + 4 + 160 = 409 bytes, which 416 covers.

Re-verification after the fix:

- `cargo build-sbf`: rebuilt clean; `foresight_market.so` is still
  159,184 bytes (a constant change does not alter code size).
- `cargo test`: 5/5 pass, unchanged.
- LiteSVM end-to-end (`npm run litesvm`): ALL CHECKS PASSED with the
  reference numbers unchanged — Alice ends with 365.275459 YES,
  implied YES price 0.590 after her trade and 0.438 after Bob's, Bob's
  claim rejected with custom error 6011. `evidence/RUN-EVIDENCE.txt`
  therefore needed no update.
- New boundary probe (`client/scripts/probe-max-question.ts`): a
  market created with a question of exactly 160 bytes — the case that
  panicked before the fix — now succeeds; the market account is 416
  bytes, the question round-trips byte-for-byte via `parseMarket`,
  state is OPEN, and seeding 10 sets on it works.

M1 is closed. L1/L2 remain as noted (cosmetic/informational only).
