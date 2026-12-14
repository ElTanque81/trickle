/**
 * End-to-end run against Stellar testnet:
 *
 *  1. a fresh buyer account gets XLM (friendbot) and TUSD (gateway faucet)
 *  2. it opens a one-way payment channel to the provider (on-chain)
 *  3. it chats, paying every chunk with an MPP voucher (off-chain)
 *  4. it stops paying mid-answer: the kill switch must end the stream
 *  5. the provider closes the tab (on-chain) and records a receipt (on-chain)
 *
 * Prints every transaction hash so the run can be checked on stellar.expert.
 * Usage: npm run e2e   (the gateway's .env must exist; see npm run setup)
 */
import assert from 'node:assert/strict'
import { serve } from '@hono/node-server'
import { Keypair, authorizeEntry, nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk'
import {
  TESTNET,
  TrickleTab,
  addTrustline,
  formatUnits,
  friendbot,
  keypairSigner,
  openChannel,
  parseUnits,
  rawPublicKey,
  simulateRead,
  tokenBalance,
  authEntryAddress,
  prepareOpenViaFactory,
  relaySubmit,
  type ProviderInfo,
} from '@trickle/client'

process.env.TRICKLE_NO_LISTEN = '1'
process.env.MOCK_TOKEN_DELAY_MS = '5'
process.env.PAYMENT_TIMEOUT_MS = '3000'
const { app } = await import('../src/server.js')

const httpServer = serve({ fetch: app.fetch, port: 0 })
await new Promise((r) => httpServer.once('listening', r))
const port = (httpServer.address() as { port: number }).port
const url = `http://localhost:${port}`
const explorer = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`
const log = (...a: unknown[]) => console.log('  ', ...a)

try {
  const server = new rpc.Server(TESTNET.rpcUrl)
  const info = (await (await fetch(`${url}/v1/provider`)).json()) as ProviderInfo
  console.log(`Provider ${info.provider}, ${info.pricePer1kTokens} ${info.token.code}/1k tokens, chunk ${info.chunkTokens}`)

  // 1. Buyer account
  const buyer = Keypair.random()
  const signer = keypairSigner(buyer)
  await friendbot(buyer.publicKey())
  await addTrustline(server, signer, info.token.code, info.token.issuer, TESTNET.networkPassphrase)
  const faucet = await (await fetch(`${url}/v1/faucet`, { method: 'POST', body: JSON.stringify({ address: buyer.publicKey() }) })).json()
  log(`buyer ${buyer.publicKey()} got ${faucet.amount} ${faucet.token}`, explorer(faucet.tx))

  // 2. Open a channel with a 2 TUSD deposit
  const deposit = parseUnits('2')
  const { channel, hash: openHash } = await openChannel({
    server,
    networkPassphrase: TESTNET.networkPassphrase,
    channelWasmHash: info.channelWasmHash,
    token: info.token.contract,
    funder: signer,
    commitmentKey: rawPublicKey(buyer),
    provider: info.provider,
    amount: deposit,
    refundWaitingPeriod: Math.max(info.minRefundWaitingPeriod, 120),
  })
  log(`channel ${channel} opened with ${formatUnits(deposit)} TUSD`, explorer(openHash))

  // 3. Chat, paying as we go
  let payments = 0
  const tab = new TrickleTab({ gatewayUrl: url, channel, commitmentKey: buyer })
  await tab.open()
  const text = await tab.chat([{ role: 'user', content: 'How does paying per token on Stellar work?' }], (e) => {
    if (e.type === 'payment') payments++
  })
  const s1 = await tab.refresh()
  log(
    `answer: ${s1.tokens} tokens, ${payments} vouchers, spent ${formatUnits(BigInt(s1.spent))}, credited ${formatUnits(BigInt(s1.credited))}`,
  )
  assert.ok(text.length > 50, 'got an answer')
  assert.ok(payments >= 2, 'paid in several chunks')
  assert.ok(BigInt(s1.credited) >= BigInt(s1.spent), 'never served unpaid tokens')
  assert.ok(
    BigInt(s1.credited) - BigInt(s1.spent) <= BigInt(s1.pricePerToken) * BigInt(s1.chunkTokens) * 2n,
    'prepaid at most two chunks ahead',
  )

  // 4. Kill switch: stop paying after the first payment of the next answer
  let paying = true
  const tab2 = new TrickleTab({ gatewayUrl: url, channel, commitmentKey: buyer, autoPay: () => paying })
  await tab2.open()
  let stopped = ''
  let finish = ''
  const t0 = Date.now()
  await tab2.chat([{ role: 'user', content: 'Tell me about agents with budgets.' }], (e) => {
    if (e.type === 'token') paying = false
    if (e.type === 'stopped') stopped = e.reason
    if (e.type === 'done') finish = e.finishReason
  })
  const s2 = await tab2.refresh()
  log(`kill switch: stopped=${stopped} finish=${finish} after ${Date.now() - t0} ms, tokens now ${s2.tokens}`)
  assert.equal(stopped, 'payment_timeout')
  assert.equal(finish, 'payment_required')
  assert.ok(BigInt(s2.credited) >= BigInt(s2.spent), 'still never served unpaid tokens')

  // 5. Close: provider settles the latest voucher, buyer gets the rest back
  const providerBefore = await tokenBalance(server, info.provider, info.token.contract, info.provider, TESTNET.networkPassphrase)
  const buyerBefore = await tokenBalance(server, info.provider, info.token.contract, buyer.publicKey(), TESTNET.networkPassphrase)
  const closed = await tab2.close()
  log(`closed`, explorer(closed.closeTx!))
  log(`receipt #${closed.receiptId}`, closed.receiptTx ? explorer(closed.receiptTx) : '(not recorded)')
  const providerAfter = await tokenBalance(server, info.provider, info.token.contract, info.provider, TESTNET.networkPassphrase)
  const buyerAfter = await tokenBalance(server, info.provider, info.token.contract, buyer.publicKey(), TESTNET.networkPassphrase)
  const paid = providerAfter - providerBefore
  const refunded = buyerAfter - buyerBefore
  log(`provider +${formatUnits(paid)}, buyer refunded ${formatUnits(refunded)}`)
  assert.equal(paid, BigInt(closed.credited), 'provider received exactly the last voucher')
  assert.equal(paid + refunded, deposit, 'deposit fully accounted for')
  assert.ok(closed.receiptId && closed.receiptId > 0, 'receipt recorded')

  const receipt = await simulateRead<{ tokens: bigint; amount: bigint; funder: string }>(
    server,
    info.provider,
    info.receipts,
    'receipt',
    [nativeToScVal(closed.receiptId, { type: 'u64' })],
    TESTNET.networkPassphrase,
  )
  assert.equal(receipt.funder, buyer.publicKey())
  assert.equal(BigInt(receipt.amount), paid)
  log(`on-chain receipt: ${receipt.tokens} tokens, ${formatUnits(BigInt(receipt.amount))} TUSD`)
  // 6. Sponsored open through the channel factory (the passkey-wallet path):
  //    the funder only signs an auth entry, the gateway pays the fee.
  const prepared = await prepareOpenViaFactory({
    server,
    networkPassphrase: TESTNET.networkPassphrase,
    factory: info.channelFactory,
    token: info.token.contract,
    funder: buyer.publicKey(),
    commitmentKey: rawPublicKey(buyer),
    provider: info.provider,
    amount: parseUnits('0.5'),
    refundWaitingPeriod: 120,
    simulationSource: info.sponsor,
  })
  const latest = (await server.getLatestLedger()).sequence
  const signedAuth = await Promise.all(
    prepared.auth.map(async (a) =>
      authEntryAddress(a) === buyer.publicKey()
        ? (await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64'), buyer, latest + 100, TESTNET.networkPassphrase)).toXDR(
            'base64',
          )
        : a,
    ),
  )
  const relayHash = await relaySubmit(`${url}/v1/relay`, prepared.func, signedAuth)
  log(`sponsored factory open ${prepared.channel}`, explorer(relayHash))
  const tab3 = new TrickleTab({ gatewayUrl: url, channel: prepared.channel, commitmentKey: buyer })
  await tab3.open()
  await tab3.buy(16)
  const closed3 = await tab3.close()
  assert.ok(closed3.closeTx, 'factory channel settles')
  log(`factory channel settled`, explorer(closed3.closeTx!))

  // The relay refuses anything else.
  const bad = await fetch(`${url}/v1/relay`, { method: 'POST', body: JSON.stringify({ func: prepared.func.replace(/.$/, 'A'), auth: [] }) })
  assert.equal(bad.ok, false)
  console.log('E2E OK')
} finally {
  httpServer.close()
  process.exit(process.exitCode ?? 0)
}
