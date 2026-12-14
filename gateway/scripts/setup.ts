/**
 * One-time testnet setup for a local gateway. Needs only Node, no Rust.
 *
 * Creates (and funds with friendbot):
 *   - a provider account (receives payments, records receipts)
 *   - an issuer account for TUSD, a test dollar, plus its Stellar Asset Contract
 * and writes them to gateway/.env.
 *
 * The shared contracts from deployments/testnet.json (channel wasm,
 * trickle-receipts, vault wasm) are reused, so nothing needs compiling.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Asset, BASE_FEE, Keypair, Operation, TransactionBuilder, rpc } from '@stellar/stellar-sdk'
import { TESTNET, addTrustline, friendbot, keypairSigner, sendAndWait } from '@trickle/client'

const envPath = resolve(import.meta.dirname, '../.env')
if (existsSync(envPath) && !process.argv.includes('--force')) {
  console.log(`gateway/.env already exists. Use "npm run setup -- --force" to create new accounts.`)
  process.exit(0)
}

const server = new rpc.Server(TESTNET.rpcUrl)
const provider = Keypair.random()
const issuer = Keypair.random()
const CODE = 'TUSD'

console.log('Funding provider and issuer with friendbot…')
await Promise.all([friendbot(provider.publicKey()), friendbot(issuer.publicKey())])

console.log('Deploying the TUSD asset contract…')
const asset = new Asset(CODE, issuer.publicKey())
const account = await server.getAccount(issuer.publicKey())
const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: TESTNET.networkPassphrase })
  .addOperation(Operation.createStellarAssetContract({ asset }))
  .setTimeout(60)
  .build()
const prepared = await server.prepareTransaction(tx)
prepared.sign(issuer)
await sendAndWait(server, prepared)
const tokenContract = asset.contractId(TESTNET.networkPassphrase)

console.log('Adding the provider trustline…')
await addTrustline(server, keypairSigner(provider), CODE, issuer.publicKey(), TESTNET.networkPassphrase)

writeFileSync(
  envPath,
  `# Created by npm run setup — testnet only, never reuse these keys on mainnet.
PROVIDER_SECRET=${provider.secret()}
ISSUER_SECRET=${issuer.secret()}
TOKEN_CODE=${CODE}
TOKEN_ISSUER=${issuer.publicKey()}
TOKEN_CONTRACT=${tokenContract}

# Pricing and metering
PRICE_PER_1K_TOKENS=0.05
CHUNK_TOKENS=16
PAYMENT_TIMEOUT_MS=5000

# Optional: any OpenAI-compatible model (Ollama: http://localhost:11434/v1)
MODEL_UPSTREAM=
MODEL_NAME=
MODEL_API_KEY=
`,
)
console.log(`Done. Provider ${provider.publicKey()}, token ${CODE} ${tokenContract}`)
console.log('Wrote gateway/.env')
