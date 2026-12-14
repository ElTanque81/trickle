import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keypair } from '@stellar/stellar-sdk'
import { parseUnits } from '@trickle/client'

const here = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(here, '../..')

const envFile = resolve(here, '../.env')
if (existsSync(envFile)) process.loadEnvFile(envFile)

type Deployment = {
  network: string
  rpcUrl: string
  networkPassphrase: string
  provider: string
  token: { code: string; issuer: string; contract: string; decimals: number }
  receipts: string
  channelWasmHash: string
  vaultWasmHash: string
  channelFactory: string
  smartAccount: { accountWasmHash: string; webauthnVerifier: string }
}

export const deployment: Deployment = JSON.parse(readFileSync(resolve(ROOT, 'deployments/testnet.json'), 'utf8'))

function env(name: string, fallback?: string): string {
  const v = process.env[name]
  if (v !== undefined && v !== '') return v
  if (fallback !== undefined) return fallback
  throw new Error(`Missing ${name}. Run "npm run setup" to create gateway/.env.`)
}

const providerSecret = env('PROVIDER_SECRET')
const pricePer1k = env('PRICE_PER_1K_TOKENS', '0.05')

export const config = {
  port: Number(env('PORT', '8787')),
  name: env('PROVIDER_NAME', 'Trickle demo provider'),
  provider: Keypair.fromSecret(providerSecret),
  issuerSecret: process.env.ISSUER_SECRET || undefined,
  token: {
    code: env('TOKEN_CODE', deployment.token.code),
    issuer: env('TOKEN_ISSUER', deployment.token.issuer),
    contract: env('TOKEN_CONTRACT', deployment.token.contract),
    decimals: 7,
  },
  rpcUrl: env('RPC_URL', deployment.rpcUrl),
  networkPassphrase: deployment.networkPassphrase,
  mppNetwork: 'stellar:testnet' as const,
  receipts: env('RECEIPTS_CONTRACT', deployment.receipts),
  channelWasmHash: deployment.channelWasmHash,
  vaultWasmHash: deployment.vaultWasmHash,
  channelFactory: env('CHANNEL_FACTORY', deployment.channelFactory),
  smartAccount: deployment.smartAccount,
  /** Pays fees for passkey wallets. Defaults to the provider account. */
  sponsor: Keypair.fromSecret(env('SPONSOR_SECRET', providerSecret)),
  maxSponsoredFeeStroops: Number(env('MAX_SPONSORED_FEE_STROOPS', '5000000')),
  pricePer1k,
  /** Base units per AI token, rounded up so 1k tokens never cost less than the list price. */
  pricePerToken: (parseUnits(pricePer1k) + 999n) / 1000n,
  chunkTokens: Number(env('CHUNK_TOKENS', '16')),
  paymentTimeoutMs: Number(env('PAYMENT_TIMEOUT_MS', '5000')),
  minRefundWaitingPeriod: Number(env('MIN_REFUND_WAITING_PERIOD', '60')),
  /** Close a tab automatically after this long without activity. */
  idleCloseMs: Number(env('IDLE_CLOSE_MS', String(10 * 60_000))),
  model: {
    upstream: process.env.MODEL_UPSTREAM || undefined,
    name: env('MODEL_NAME', process.env.MODEL_UPSTREAM ? 'llama3.2' : 'trickle-mock-1'),
    apiKey: process.env.MODEL_API_KEY || undefined,
    mockDelayMs: Number(env('MOCK_TOKEN_DELAY_MS', '35')),
  },
  corsOrigin: env('CORS_ORIGIN', '*'),
}

export type Config = typeof config
