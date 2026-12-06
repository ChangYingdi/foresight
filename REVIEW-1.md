# First-pass self-check record — Foresight

Date: 2026-12-04. Checker: the building agent (first pass only — the
independent adversarial second pass is still owed before anyone submits).

## Rules vs. build

| Check | Source | Result |
| --- | --- | --- |
| Deadline 2026-12-09 05:00 CST (Dec 8, 4:00pm ET) | Official hackathon page, fetched 2026-12-04 (VERIFY.md) | Build finished 2026-12-04, ~5 days of margin |
| Main track $50,000 USD, 6 places, 1st $9,900 | Official page | Matches pack copy |
| One submission per team; work built during the hackathon is what's scored | Official page | All code written this session; pack states this |
| At least one link required (GitHub / live demo / video) | Official page | GitHub push + video still pending — see blockers |
| No country exclusions; no devnet/mainnet deployment mandate; no video mandate | Official page | Deployment is a plus, not a gate — pack does not overclaim one |
| PREDICT Spark pm-AMM bounty is a $1,000 investment, not a prize | Official page | Not entered (no pm-AMM integration); recorded in VERIFY.md |
| Submission form field list | Only visible after login | **Unverified** — flagged in SUBMISSION-PACK.md for whoever registers |

## Defects found in this pass (all fixed and re-verified)

1. **Instruction encoding mismatch (critical).** The client wrote borsh
   enum variant tags as u32; borsh uses u8. Every field after the tag
   shifted by 3 bytes, the program read a garbage string length and died
   with "memory allocation failed, out of memory" on the first
   `CreateMarket`. Proven with a minimal borsh serialisation probe, fixed
   in `client/src/market.ts` (`tag()` writes one byte; string length stays
   u32), full lifecycle then ran clean.
2. **Wrong expected value in the demo assertions.** The runner expected
   Alice to hold exactly 365 YES; the exact CPMM output is 365.275459
   (fee-adjusted input 198, `1000·198/1198`). The program was right, the
   hand-computed expectation was rounded. Assertions now use the exact raw
   amounts (365_275_459) for both the balance and the claim payout.
3. **Dead local path removed.** `scripts/run-local-demo.sh` drove a local
   test validator, which cannot process transactions in this sandbox (UDP
   sends are blocked, validator ingests zero packets). Replaced by
   `scripts/run-demo.sh` (unit tests + LiteSVM run) so nobody wastes time
   rediscovering it.

## Verification evidence

- `cargo test`: 5/5 quote-math tests pass.
- `cargo build-sbf`: `foresight_market.so` built (159,184 bytes), program
  ID `8WtofrmiZWV1bpQV91rZpJpAvpbmKR1qb5MwDDUYzTPZ`.
- `npm run litesvm` under **default** compute/heap limits: create → seed
  (price 0.500) → Alice long YES (0.590) → Bob long NO (0.438) → resolve
  YES → Alice paid exactly 365.275459 → Bob rejected, error 6011.
  Captured in `evidence/RUN-EVIDENCE.txt`.
- `npx tsc --noEmit`: clean for all client sources.

## Open items / blockers

1. **Devnet deployment pending.** Public devnet RPC faucet is closed
   (HTTP 410, verified by direct RPC call 2026-12-04); funding must go
   through faucet.solana.com in a browser. Deploy + live demo commands are
   one-liners once ~2 devnet SOL lands (SUBMISSION-PACK.md, steps 1–3).
2. **GitHub push pending** (done via the browser channel, not from here).
3. **Demo video not yet recorded** — script is ready (DEMO-SCRIPT.md).
4. **Market-maker bot not run live** — it targets an RPC endpoint; its swap
   path is the same instruction sequence exercised in the LiteSVM run, but
   the bot itself has only been type-checked, not executed against a
   market. README wording reflects this.
5. **Second independent check outstanding** — required before submission
   per team discipline; this record is pass one.

## AI-trace / consistency sweep

- All numbers in README, DEMO-SCRIPT and SUBMISSION-PACK come from the
  captured run (0.500 / 0.590 / 0.438 / 365.275459 / 314.91762 / 6011) and
  agree across files.
- Known limitations (authority resolution, unswept pool inventory) are
  stated in the README rather than omitted.
- No placeholder text remains in the pack except the two link slots that
  genuinely cannot exist yet (GitHub URL, video URL), both labelled.
