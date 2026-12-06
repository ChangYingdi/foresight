#!/usr/bin/env bash
# Generate the throwaway keypairs used by the demo (devnet / localnet only).
# These keys control test funds only. Never use them on mainnet.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p keys
chmod 700 keys
for name in authority alice bob mm; do
  if [ ! -f "keys/$name.json" ]; then
    solana-keygen new --no-bip39-passphrase --silent --outfile "keys/$name.json"
    chmod 600 "keys/$name.json"
    echo "created keys/$name.json -> $(solana-keygen pubkey "keys/$name.json")"
  else
    echo "exists  keys/$name.json -> $(solana-keygen pubkey "keys/$name.json")"
  fi
done
