#!/usr/bin/env bash
# One-shot verification: program unit tests + in-process end-to-end run.
# (A local test validator cannot process transactions in this sandbox --
# UDP sends are blocked -- so the end-to-end path runs through LiteSVM,
# which executes the real compiled program. See README "Running it".)
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$HOME/.local/share/solana/install/active_release/bin:$PATH"
(cd program && cargo test && cargo build-sbf)
(cd client && npm run litesvm)
