#!/usr/bin/env bash
# Deploys Trickle's on-chain pieces to Stellar testnet and writes the
# addresses to deployments/testnet.json.
#
#   - one-way-channel wasm (uploaded; channels are deployed per session)
#   - channel factory (opens channels for smart-account funders)
#   - trickle-receipts contract
#   - trickle-vault wasm (uploaded; vaults are deployed per agent)
#   - TUSD, a test dollar (classic asset + its Stellar Asset Contract)
#
# Requires: stellar CLI 30.x, Rust with the wasm32v1-none target.
set -euo pipefail
cd "$(dirname "$0")/.."

NET=testnet
ADMIN=${ADMIN:-trickle-admin}
PROVIDER=${PROVIDER:-trickle-provider}

for k in "$ADMIN" "$PROVIDER"; do
  stellar keys address "$k" >/dev/null 2>&1 || stellar keys generate "$k" --network $NET --fund
done
ADMIN_ADDR=$(stellar keys address "$ADMIN")
PROVIDER_ADDR=$(stellar keys address "$PROVIDER")

echo "== Building contracts"
stellar contract build >/dev/null

echo "== Uploading channel and vault wasm"
CHANNEL_WASM=$(stellar contract upload --wasm target/wasm32v1-none/release/channel.wasm --source "$ADMIN" --network $NET)
VAULT_WASM=$(stellar contract upload --wasm target/wasm32v1-none/release/trickle_vault.wasm --source "$ADMIN" --network $NET)

echo "== Deploying the channel factory (vendored, used for sponsored passkey deposits)"
FACTORY=$(stellar contract deploy --wasm target/wasm32v1-none/release/channel_factory.wasm --source "$ADMIN" --network $NET -- --admin "$ADMIN" --wasm_hash "$CHANNEL_WASM")

echo "== Deploying trickle-receipts"
RECEIPTS=$(stellar contract deploy --wasm target/wasm32v1-none/release/trickle_receipts.wasm --source "$ADMIN" --network $NET)

echo "== Creating TUSD test dollar"
ASSET="TUSD:$ADMIN_ADDR"
TUSD=$(stellar contract id asset --asset "$ASSET" --network $NET)
stellar contract asset deploy --asset "$ASSET" --source "$ADMIN" --network $NET >/dev/null 2>&1 || true
# The provider is a classic account, so it needs a trustline to receive TUSD.
stellar tx new change-trust --source "$PROVIDER" --line "$ASSET" --network $NET >/dev/null 2>&1 || true

mkdir -p deployments
cat > deployments/testnet.json <<EOF
{
  "network": "testnet",
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "admin": "$ADMIN_ADDR",
  "provider": "$PROVIDER_ADDR",
  "token": { "code": "TUSD", "issuer": "$ADMIN_ADDR", "contract": "$TUSD", "decimals": 7 },
  "receipts": "$RECEIPTS",
  "channelWasmHash": "$CHANNEL_WASM",
  "vaultWasmHash": "$VAULT_WASM",
  "channelFactory": "$FACTORY",
  "smartAccount": {
    "accountWasmHash": "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
    "webauthnVerifier": "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F"
  }
}
EOF
cat deployments/testnet.json
