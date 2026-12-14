import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { Address, Keypair, nativeToScVal, rpc, Contract } from '@stellar/stellar-sdk'
import { formatUnits, hasTrustline, keypairSigner, parseUnits, submitSoroban, type ProviderInfo } from '@trickle/client'
import { config, deployment } from './config.js'
import { createModel } from './model.js'
import { HttpError, TabManager } from './tabs.js'
import { handleChat } from './chat.js'

const manager = new TabManager(config)
const model = createModel(config.model)
const server = new rpc.Server(config.rpcUrl)

export const app = new Hono()

app.use(
  '*',
  cors({
    origin: config.corsOrigin,
    // allowHeaders is left empty so the requested headers are reflected: the MPP
    // client adds its own payment headers.
    exposeHeaders: ['www-authenticate', 'payment-receipt'],
  }),
)

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: { code: err.code, message: err.message } }, err.status as 400)
  console.error(err)
  return c.json({ error: { code: 'internal_error', message: err.message } }, 500)
})

const info = (): ProviderInfo => ({
  name: config.name,
  provider: config.provider.publicKey(),
  token: config.token,
  model: model.name,
  pricePer1kTokens: config.pricePer1k,
  pricePerToken: config.pricePerToken.toString(),
  chunkTokens: config.chunkTokens,
  paymentTimeoutMs: config.paymentTimeoutMs,
  minRefundWaitingPeriod: config.minRefundWaitingPeriod,
  channelWasmHash: config.channelWasmHash,
  receipts: config.receipts,
  vaultWasmHash: config.vaultWasmHash,
  network: deployment.network,
  rpcUrl: config.rpcUrl,
  networkPassphrase: config.networkPassphrase,
})

app.get('/', (c) => c.json({ service: 'trickle-gateway', docs: 'https://github.com/ElTanque81/trickle', ...info() }))
app.get('/health', (c) => c.json({ ok: true }))
app.get('/v1/provider', (c) => c.json(info()))
app.get('/v1/provider/stats', async (c) => c.json(await manager.stats()))
app.get('/v1/models', (c) =>
  c.json({
    object: 'list',
    data: [{ id: model.name, object: 'model', owned_by: config.name, trickle_price_per_1k_tokens: config.pricePer1k }],
  }),
)

app.post('/v1/tabs', async (c) => {
  const { channel } = await c.req.json<{ channel?: string }>().catch(() => ({ channel: undefined }))
  if (!channel) throw new HttpError(400, 'invalid_request', 'Body must be {"channel": "C..."}')
  const tab = await manager.open(channel)
  return c.json(tab.view(manager.provider, config.token.contract))
})

app.get('/v1/tabs/:channel', (c) => c.json(manager.get(c.req.param('channel')).view(manager.provider, config.token.contract)))

app.post('/v1/tabs/:channel/credit', (c) =>
  manager.credit(c.req.raw, c.req.param('channel'), Number(c.req.query('tokens') ?? config.chunkTokens)),
)

app.post('/v1/tabs/:channel/close', async (c) => {
  const tab = await manager.close(c.req.param('channel'))
  return c.json(tab.view(manager.provider, config.token.contract))
})

app.post('/v1/chat/completions', (c) => handleChat(c.req.raw, manager, model, config))

// ----- Testnet faucet for the demo token -----

const FAUCET_AMOUNT = parseUnits('20')
const faucetLog = new Map<string, number>()

app.post('/v1/faucet', async (c) => {
  if (!config.issuerSecret) throw new HttpError(501, 'faucet_disabled', 'This gateway has no faucet (ISSUER_SECRET not set).')
  const { address } = await c.req.json<{ address?: string }>().catch(() => ({ address: undefined }))
  if (!address) throw new HttpError(400, 'invalid_request', 'Body must be {"address": "G... or C..."}')
  try {
    Address.fromString(address)
  } catch {
    throw new HttpError(400, 'invalid_address', 'Not a Stellar address.')
  }
  const last = faucetLog.get(address) ?? 0
  if (Date.now() - last < 60_000) throw new HttpError(429, 'slow_down', 'One faucet request per minute per address.')
  if (address.startsWith('G') && !(await hasTrustline(address, config.token.code, config.token.issuer))) {
    throw new HttpError(400, 'no_trustline', `Add a trustline to ${config.token.code}:${config.token.issuer} first.`)
  }
  faucetLog.set(address, Date.now())
  const issuer = Keypair.fromSecret(config.issuerSecret)
  const op = new Contract(config.token.contract).call(
    'mint',
    Address.fromString(address).toScVal(),
    nativeToScVal(FAUCET_AMOUNT, { type: 'i128' }),
  )
  const { hash } = await submitSoroban(server, keypairSigner(issuer), op, config.networkPassphrase)
  return c.json({ amount: formatUnits(FAUCET_AMOUNT), token: config.token.code, tx: hash })
})

setInterval(() => void manager.closeIdle(config.idleCloseMs), 30_000).unref()

if (process.env.TRICKLE_NO_LISTEN !== '1') {
  serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
    console.log(`Trickle gateway on http://localhost:${port}`)
    console.log(`  provider  ${config.provider.publicKey()}`)
    console.log(`  model     ${model.name}${config.model.upstream ? ` via ${config.model.upstream}` : ' (mock, no API key needed)'}`)
    console.log(`  price     ${config.pricePer1k} ${config.token.code} per 1k tokens, paid every ${config.chunkTokens} tokens`)
  })
}
