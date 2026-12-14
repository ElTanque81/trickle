/** Offline unit tests: no network needed. Run with `npm test`. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatUnits, parseUnits } from '@trickle/client'
import { MockModel, mockReply, tokenize } from '../src/model.js'
import { Tab } from '../src/tabs.js'

const fakeTab = (price = 500n, chunk = 4) =>
  new Tab(
    'CTEST',
    {
      token: 'CTOKEN',
      from: 'GFROM',
      to: 'GTO',
      commitmentKey: 'GKEY',
      refundWaitingPeriod: 120,
      withdrawn: 0n,
      closeEffectiveAtLedger: null,
    },
    1_000_000n,
    {} as never,
    price,
    chunk,
  )

test('units round-trip with 7 decimals', () => {
  assert.equal(parseUnits('0.05'), 500_000n)
  assert.equal(parseUnits('2'), 20_000_000n)
  assert.equal(parseUnits('1.23456789'), 12_345_678n)
  assert.equal(formatUnits(500_000n), '0.0500000')
  assert.equal(formatUnits(-7n), '-0.0000007')
  assert.equal(formatUnits(parseUnits('123.4567')), '123.4567000')
})

test('tokenize keeps every character', () => {
  const text = 'Pay AI by the token, not the month. Stellar-based!'
  const tokens = tokenize(text)
  assert.equal(tokens.join(''), text)
  assert.ok(tokens.length > 10)
})

test('mock model answers by topic and streams tokens', async () => {
  assert.match(mockReply([{ role: 'user', content: 'what about agents?' }]), /vault/)
  assert.match(mockReply([{ role: 'user', content: 'is it cheap?' }]), /per token/)
  const out: string[] = []
  for await (const t of new MockModel('m', 0).stream([{ role: 'user', content: 'hi' }], new AbortController().signal)) out.push(t)
  assert.ok(out.length > 20)
})

test('tab charges per served token and tracks available credit', () => {
  const tab = fakeTab()
  assert.equal(tab.chunkCost(), 2_000n)
  tab.onVoucher({ amount: 2_000n, signature: new Uint8Array(64) })
  assert.equal(tab.available, 2_000n)
  tab.serve('a', 1)
  tab.serve('b', 1)
  assert.equal(tab.tokens, 2)
  assert.equal(tab.spent, 1_000n)
  assert.equal(tab.available, 1_000n)
})

test('waitForCredit resolves when a voucher arrives', async () => {
  const tab = fakeTab()
  const waiting = tab.waitForCredit(2_000n, 1_000)
  setTimeout(() => tab.onVoucher({ amount: 2_000n, signature: new Uint8Array(64) }), 20)
  assert.equal(await waiting, true)
})

test('waitForCredit gives up after the timeout (kill switch)', async () => {
  const tab = fakeTab()
  const t0 = Date.now()
  assert.equal(await tab.waitForCredit(2_000n, 50), false)
  assert.ok(Date.now() - t0 >= 45)
})

test('waitForCredit stops waiting when the tab closes', async () => {
  const tab = fakeTab()
  const waiting = tab.waitForCredit(2_000n, 5_000)
  tab.status = 'closing'
  tab.wakeAll()
  assert.equal(await waiting, false)
})

test('session digests change with content', () => {
  const tab = fakeTab()
  const a = tab.digests().output.toString('hex')
  tab.serve('hello', 1)
  assert.notEqual(tab.digests().output.toString('hex'), a)
})

test('relay sponsors only factory opens to this provider and smart-account deploys', async () => {
  const { Address, Contract, Keypair, StrKey, nativeToScVal, xdr } = await import('@stellar/stellar-sdk')
  const { rejectReason } = await import('../src/relay.js')
  const factory = StrKey.encodeContract(Buffer.alloc(32, 1))
  const provider = Keypair.random().publicKey()
  const cfg = { channelFactory: factory, accountWasmHash: 'ab'.repeat(32), provider }
  const open = (to: string, target = factory, fn = 'open') =>
    new Contract(target)
      .call(
        fn,
        xdr.ScVal.scvBytes(Buffer.alloc(32)),
        Address.fromString(factory).toScVal(),
        Address.fromString(provider).toScVal(),
        xdr.ScVal.scvBytes(Buffer.alloc(32)),
        Address.fromString(to).toScVal(),
        nativeToScVal(1n, { type: 'i128' }),
        nativeToScVal(120, { type: 'u32' }),
      )
      .body()
      .invokeHostFunctionOp()
      .hostFunction()
  assert.equal(rejectReason(open(provider), cfg), null)
  assert.match(rejectReason(open(Keypair.random().publicKey()), cfg)!, /pay this provider/)
  assert.match(rejectReason(open(provider, StrKey.encodeContract(Buffer.alloc(32, 2))), cfg)!, /open\(\)/)
  assert.match(rejectReason(open(provider, factory, 'close'), cfg)!, /open\(\)/)
})
