/**
 * Tabs: the provider side of pay-per-token sessions.
 *
 * Every tab wraps one MPP one-way payment channel. Credit arrives as MPP
 * `channel` vouchers (verified by @stellar/mpp against the channel contract);
 * the chat stream spends it token by token and waits, then stops, when it
 * runs out. Closing a tab settles the latest voucher on-chain and records a
 * receipt in the trickle-receipts contract.
 */
import { createHash, randomBytes } from 'node:crypto'
import { Address, Contract, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk'
import { Credential } from 'mppx'
import { Mppx, Store, close as closeChannel, getChannelState, stellar } from '@stellar/mpp/channel/server'
import {
  formatUnits,
  keypairSigner,
  readChannelConfig,
  simulateRead,
  submitSoroban,
  type ChannelConfig,
  type ProviderStats,
  type ReceiptView,
  type TabState,
  type TabStatus,
} from '@trickle/client'
import type { Config } from './config.js'

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

type Voucher = { amount: bigint; signature: Uint8Array }

export class Tab {
  credited = 0n
  spent = 0n
  tokens = 0
  status: TabStatus = 'open'
  voucher?: Voucher
  closeTx?: string
  receiptId?: number
  receiptTx?: string
  lastActivity = Date.now()
  readonly session = randomBytes(32)
  private readonly promptHash = createHash('sha256')
  private readonly outputHash = createHash('sha256')
  private waiters = new Set<() => void>()
  /** Serializes chat streams on one tab, so two streams never race for credit. */
  streamLock: Promise<void> = Promise.resolve()

  constructor(
    readonly channel: string,
    readonly cfg: ChannelConfig,
    public channelBalance: bigint,
    readonly mppx: ReturnType<typeof createMppx>,
    private readonly price: bigint,
    private readonly chunkTokens: number,
  ) {}

  get available(): bigint {
    return this.credited - this.spent
  }

  chunkCost(n = this.chunkTokens): bigint {
    return this.price * BigInt(n)
  }

  addPrompt(text: string) {
    this.promptHash.update(text)
  }

  /** Record `text` as served and charge `n` tokens. */
  serve(text: string, n: number) {
    this.outputHash.update(text)
    this.tokens += n
    this.spent += this.price * BigInt(n)
    this.lastActivity = Date.now()
  }

  onVoucher(v: Voucher) {
    this.voucher = v
    this.credited = v.amount
    this.lastActivity = Date.now()
    for (const w of this.waiters) w()
  }

  /** Resolve true once `cost` of credit is available, or false after `timeoutMs`. */
  waitForCredit(cost: bigint, timeoutMs: number): Promise<boolean> {
    if (this.available >= cost) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer)
        this.waiters.delete(check)
        resolve(ok)
      }
      const check = () => {
        if (this.status !== 'open') done(false)
        else if (this.available >= cost) done(true)
      }
      const timer = setTimeout(() => done(false), timeoutMs)
      this.waiters.add(check)
    })
  }

  wakeAll() {
    for (const w of this.waiters) w()
  }

  digests() {
    return { prompt: this.promptHash.copy().digest(), output: this.outputHash.copy().digest() }
  }

  view(provider: string, token: string): TabState {
    return {
      channel: this.channel,
      funder: this.cfg.from,
      provider,
      token,
      pricePerToken: this.price.toString(),
      chunkTokens: this.chunkTokens,
      credited: this.credited.toString(),
      spent: this.spent.toString(),
      tokens: this.tokens,
      channelBalance: this.channelBalance.toString(),
      status: this.status,
      closeTx: this.closeTx,
      receiptId: this.receiptId,
      receiptTx: this.receiptTx,
    }
  }
}

function createMppx(config: Config, channel: string, cfg: ChannelConfig, secretKey: string) {
  return Mppx.create({
    secretKey,
    methods: [
      stellar.channel({
        channel,
        commitmentKey: cfg.commitmentKey,
        store: Store.memory(),
        network: config.mppNetwork,
        rpcUrl: config.rpcUrl,
        recipient: config.provider.publicKey(),
        currency: config.token.contract,
      }),
    ],
  })
}

export class TabManager {
  readonly tabs = new Map<string, Tab>()
  readonly receipts: ReceiptView[] = []
  private readonly server: rpc.Server
  private readonly mppSecret = randomBytes(32).toString('hex')
  private readonly spendLog: { t: number; amount: bigint; tokens: number }[] = []
  private readonly opening = new Map<string, Promise<Tab>>()

  constructor(private readonly config: Config) {
    this.server = new rpc.Server(config.rpcUrl)
  }

  get provider() {
    return this.config.provider.publicKey()
  }

  get(channel: string): Tab {
    const tab = this.tabs.get(channel)
    if (!tab) throw new HttpError(404, 'tab_not_found', `No open tab for channel ${channel}. POST /v1/tabs first.`)
    return tab
  }

  /** Verify a channel on-chain and start a tab for it (idempotent). */
  open(channel: string): Promise<Tab> {
    const existing = this.tabs.get(channel)
    if (existing) return Promise.resolve(existing)
    let p = this.opening.get(channel)
    if (!p) {
      p = this.verifyAndCreate(channel).finally(() => this.opening.delete(channel))
      this.opening.set(channel, p)
    }
    return p
  }

  private async verifyAndCreate(channel: string): Promise<Tab> {
    try {
      Address.fromString(channel)
    } catch {
      throw new HttpError(400, 'invalid_channel', 'Channel must be a contract address (C...).')
    }
    if (!channel.startsWith('C')) throw new HttpError(400, 'invalid_channel', 'Channel must be a contract address (C...).')
    let cfg: ChannelConfig
    try {
      cfg = await readChannelConfig(this.server, channel)
    } catch (e) {
      throw new HttpError(400, 'invalid_channel', `Could not read channel ${channel}: ${(e as Error).message}`)
    }
    if (cfg.to !== this.provider)
      throw new HttpError(400, 'wrong_recipient', `Channel pays ${cfg.to}, not this provider (${this.provider}).`)
    if (cfg.token !== this.config.token.contract)
      throw new HttpError(400, 'wrong_token', `Channel uses token ${cfg.token}; this provider accepts ${this.config.token.contract}.`)
    if (cfg.closeEffectiveAtLedger !== null) throw new HttpError(400, 'channel_closing', 'The funder has started closing this channel.')
    if (cfg.refundWaitingPeriod < this.config.minRefundWaitingPeriod)
      throw new HttpError(
        400,
        'refund_period_too_short',
        `Refund waiting period must be at least ${this.config.minRefundWaitingPeriod} ledgers.`,
      )
    const state = await getChannelState({ channel, network: this.config.mppNetwork, rpcUrl: this.config.rpcUrl })
    const balance = state.balance
    if (balance <= 0n) throw new HttpError(400, 'channel_empty', 'The channel holds no funds.')

    const tab = new Tab(
      channel,
      cfg,
      balance,
      createMppx(this.config, channel, cfg, this.mppSecret),
      this.config.pricePerToken,
      this.config.chunkTokens,
    )
    this.tabs.set(channel, tab)
    return tab
  }

  /**
   * Sell credit for `tokens` AI tokens. Without a voucher this answers with
   * the MPP 402 challenge; with a valid voucher it credits the tab.
   */
  async credit(request: Request, channel: string, tokens: number): Promise<Response> {
    const tab = this.get(channel)
    if (tab.status !== 'open') throw new HttpError(409, 'tab_closed', 'This tab is closed.')
    if (!Number.isInteger(tokens) || tokens < 1 || tokens > 100_000) throw new HttpError(400, 'invalid_tokens', 'tokens must be 1..100000')
    const amount = tab.chunkCost(tokens)
    if (tab.credited + amount > tab.channelBalance) {
      // The deposit may have been topped up on-chain since the tab opened.
      tab.channelBalance = (await getChannelState({ channel, network: this.config.mppNetwork, rpcUrl: this.config.rpcUrl })).balance
      if (tab.credited + amount > tab.channelBalance) {
        throw new HttpError(402, 'channel_empty', 'Not enough funds left in the channel. Top it up or open a new tab.')
      }
    }

    const result = await tab.mppx.channel({
      amount: formatUnits(amount),
      description: `${tokens} tokens of ${this.config.model.name}`,
    })(request)
    if (result.status === 402) return result.challenge

    const cred = Credential.fromRequest<{ action: string; amount: string; signature: string }>(request)
    tab.onVoucher({ amount: BigInt(cred.payload.amount), signature: Buffer.from(cred.payload.signature, 'hex') })
    return result.withReceipt(Response.json(tab.view(this.provider, this.config.token.contract)))
  }

  /** Account for served tokens in the provider's live earnings. */
  logSpend(tokens: number, amount: bigint) {
    const now = Date.now()
    this.spendLog.push({ t: now, amount, tokens })
    while (this.spendLog.length && this.spendLog[0].t < now - 60_000) this.spendLog.shift()
  }

  /**
   * Settle the latest voucher on-chain (paying the provider and refunding
   * the rest to the funder), then record a receipt.
   */
  async close(channel: string): Promise<Tab> {
    const tab = this.get(channel)
    if (tab.status !== 'open') return tab
    tab.status = 'closing'
    tab.wakeAll()
    await tab.streamLock
    try {
      if (tab.voucher && tab.voucher.amount > 0n) {
        tab.closeTx = await closeChannel({
          channel,
          amount: tab.voucher.amount,
          signature: tab.voucher.signature,
          feePayer: { envelopeSigner: this.config.provider },
          network: this.config.mppNetwork,
          rpcUrl: this.config.rpcUrl,
        })
        if (tab.tokens > 0) await this.recordReceipt(tab, tab.voucher.amount)
      }
      tab.status = 'closed'
      return tab
    } catch (e) {
      tab.status = 'open'
      throw new HttpError(502, 'close_failed', `Closing the channel failed: ${(e as Error).message}`)
    }
  }

  private async recordReceipt(tab: Tab, amount: bigint) {
    const { prompt, output } = tab.digests()
    const op = new Contract(this.config.receipts).call(
      'record',
      Address.fromString(this.provider).toScVal(),
      Address.fromString(tab.channel).toScVal(),
      xdr.ScVal.scvBytes(tab.session),
      nativeToScVal(tab.tokens, { type: 'u64' }),
      nativeToScVal(amount, { type: 'i128' }),
      nativeToScVal(this.config.model.name, { type: 'string' }),
      xdr.ScVal.scvBytes(prompt),
      xdr.ScVal.scvBytes(output),
    )
    try {
      const { hash, returnValue } = await submitSoroban(this.server, keypairSigner(this.config.provider), op, this.config.networkPassphrase)
      tab.receiptTx = hash
      // record() returns Result<u64, Error>; on success the value is the id.
      tab.receiptId = returnValue ? Number(scValToNative(returnValue)) : undefined
      this.receipts.unshift({
        id: tab.receiptId ?? 0,
        channel: tab.channel,
        funder: tab.cfg.from,
        tokens: tab.tokens,
        amount: amount.toString(),
        model: this.config.model.name,
        timestamp: Math.floor(Date.now() / 1000),
        tx: hash,
      })
      this.receipts.splice(50)
    } catch (e) {
      // The payment already settled; a missing receipt must not hide that.
      console.error(`[receipts] could not record receipt for ${tab.channel}:`, (e as Error).message)
    }
  }

  /** Close tabs that have been idle for a while, so the provider gets paid. */
  async closeIdle(maxIdleMs: number) {
    const now = Date.now()
    for (const tab of this.tabs.values()) {
      if (tab.status === 'open' && tab.voucher && now - tab.lastActivity > maxIdleMs) {
        await this.close(tab.channel).catch((e) => console.error(`[idle-close] ${tab.channel}: ${e.message}`))
      }
    }
  }

  async stats(): Promise<ProviderStats> {
    const tabs = [...this.tabs.values()]
    const now = Date.now()
    const recent = this.spendLog.filter((s) => s.t >= now - 60_000)
    const window = recent.length ? Math.max(1, (now - recent[0].t) / 1000) : 60
    const earnedRecent = recent.reduce((a, s) => a + s.amount, 0n)
    const tokensRecent = recent.reduce((a, s) => a + s.tokens, 0)
    let onChain = { sessions: 0, tokens: 0, amount: '0' }
    try {
      const s = await simulateRead<{ sessions: bigint; tokens: bigint; amount: bigint }>(
        this.server,
        this.provider,
        this.config.receipts,
        'provider_stats',
        [Address.fromString(this.provider).toScVal()],
        this.config.networkPassphrase,
      )
      onChain = { sessions: Number(s.sessions), tokens: Number(s.tokens), amount: s.amount.toString() }
    } catch {
      // RPC hiccup: show live numbers only.
    }
    return {
      live: {
        openTabs: tabs.filter((t) => t.status === 'open').length,
        tokensServed: tabs.reduce((a, t) => a + t.tokens, 0),
        earned: tabs.reduce((a, t) => a + t.spent, 0n).toString(),
        earningRate: (earnedRecent / BigInt(Math.round(window))).toString(),
        tokensPerSecond: Math.round((tokensRecent / window) * 10) / 10,
      },
      onChain,
      tabs: tabs
        .slice(-30)
        .reverse()
        .map((t) => t.view(this.provider, this.config.token.contract)),
      receipts: this.receipts,
    }
  }
}
