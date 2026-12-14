/**
 * TrickleTab: the buyer side of a pay-per-token session.
 *
 * A tab is one MPP one-way payment channel to one provider. Credit is bought
 * in small chunks with MPP `channel` vouchers (signed cumulative commitments,
 * no on-chain transaction), and the chat stream consumes that credit token by
 * token. The tab tops up just ahead of the stream, so the provider is always
 * paid before it serves a chunk and the buyer never prepays more than about
 * one chunk.
 */
import type { Keypair } from '@stellar/stellar-sdk'
import { Mppx, stellar } from '@stellar/mpp/channel/client'
import { HEADER_TAB, type TabState, type TrickleEvent } from './protocol.js'

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

export type ChatEvent =
  | { type: 'token'; text: string }
  | { type: 'meter'; tokens: number; spent: bigint; credited: bigint }
  | { type: 'payment'; credited: bigint; ms: number }
  | { type: 'paused'; needed: bigint }
  | { type: 'resumed' }
  | { type: 'stopped'; reason: string }
  | { type: 'done'; finishReason: string; tokens: number }

/**
 * Where the buyer keeps the last cumulative amount it signed per channel.
 * The MPP client never trusts the server's number, so this baseline must
 * survive for as long as the channel is in use.
 */
export type BaselineStore = {
  get(key: string): Promise<unknown | null>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

const memory = new Map<string, unknown>()
/** Process-wide in-memory baseline store (the default). */
export const memoryStore: BaselineStore = {
  get: async (k) => memory.get(k) ?? null,
  put: async (k, v) => void memory.set(k, v),
  delete: async (k) => void memory.delete(k),
}

/** Browser baseline store that survives page reloads. */
export function localStorageStore(prefix = 'trickle:mpp:'): BaselineStore {
  return {
    get: async (k) => {
      const v = globalThis.localStorage?.getItem(prefix + k)
      return v ? JSON.parse(v) : null
    },
    put: async (k, v) => globalThis.localStorage?.setItem(prefix + k, JSON.stringify(v)),
    delete: async (k) => globalThis.localStorage?.removeItem(prefix + k),
  }
}

export type TabOptions = {
  gatewayUrl: string
  channel: string
  /** Keypair whose ed25519 key is the channel's commitment key. */
  commitmentKey: Keypair
  rpcUrl?: string
  network?: 'stellar:testnet' | 'stellar:pubnet'
  /** When false, the tab stops paying and the gateway's kill switch ends the stream. */
  autoPay?: () => boolean
  fetch?: typeof globalThis.fetch
  /** Baseline store for signed cumulative amounts. Defaults to `memoryStore`. */
  store?: BaselineStore
}

export class TrickleTab {
  readonly channel: string
  private readonly url: string
  private readonly mppx: ReturnType<typeof Mppx.create>
  private readonly rawFetch: typeof globalThis.fetch
  private readonly autoPay: () => boolean
  private buying: Promise<unknown> = Promise.resolve()
  private pendingBuy = false
  state?: TabState

  constructor(private readonly opts: TabOptions) {
    this.channel = opts.channel
    this.url = opts.gatewayUrl.replace(/\/$/, '')
    this.rawFetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
    this.autoPay = opts.autoPay ?? (() => true)
    this.mppx = Mppx.create({
      polyfill: false,
      fetch: this.rawFetch,
      methods: [
        stellar.channel({
          commitmentKey: opts.commitmentKey,
          allowedChannels: [opts.channel],
          network: opts.network ?? 'stellar:testnet',
          rpcUrl: opts.rpcUrl,
          // The MPP store type is structurally the same get/put/delete interface.
          store: (opts.store ?? memoryStore) as never,
        }),
      ],
    })
  }

  /** Register the channel with the gateway (it verifies it on-chain). */
  async open(): Promise<TabState> {
    const res = await this.rawFetch(`${this.url}/v1/tabs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: this.channel }),
    })
    return (this.state = await json<TabState>(res))
  }

  async refresh(): Promise<TabState> {
    return (this.state = await json<TabState>(await this.rawFetch(`${this.url}/v1/tabs/${this.channel}`)))
  }

  get chunkCost(): bigint {
    if (!this.state) throw new Error('Tab not opened')
    return BigInt(this.state.pricePerToken) * BigInt(this.state.chunkTokens)
  }

  get available(): bigint {
    if (!this.state) return 0n
    return BigInt(this.state.credited) - BigInt(this.state.spent)
  }

  /**
   * Buy credit for `tokens` AI tokens with one MPP voucher. The 402 challenge,
   * commitment signing and retry are handled by the MPP client.
   */
  async buy(tokens?: number): Promise<{ state: TabState; ms: number }> {
    const n = tokens ?? this.state?.chunkTokens ?? 16
    const run = async () => {
      const t0 = performance.now()
      const res = await this.mppx.fetch(`${this.url}/v1/tabs/${this.channel}/credit?tokens=${n}`, { method: 'POST' })
      this.state = await json<TabState>(res)
      return { state: this.state, ms: Math.round(performance.now() - t0) }
    }
    const p = this.buying.then(run, run)
    this.buying = p.catch(() => undefined)
    return p
  }

  /**
   * Top up in the background, one chunk at a time, whenever less than two
   * chunks of credit are left. Paying a chunk ahead hides the ~0.3 s it takes
   * to sign a voucher, so the stream rarely has to wait.
   */
  private topUpIfLow(onEvent: (e: ChatEvent) => void) {
    if (this.pendingBuy || !this.autoPay() || !this.state) return
    if (this.available >= this.chunkCost * 2n) return
    this.pendingBuy = true
    this.buy()
      .then(({ state, ms }) => onEvent({ type: 'payment', credited: BigInt(state.credited), ms }))
      .catch(() => undefined)
      .finally(() => (this.pendingBuy = false))
  }

  /**
   * Stream a chat completion, paying as it goes. Calls `onEvent` for every
   * token, meter update and payment; resolves with the full text.
   */
  async chat(
    messages: ChatMessage[],
    onEvent: (e: ChatEvent) => void = () => {},
    opts: { signal?: AbortSignal; extra?: Record<string, unknown> } = {},
  ): Promise<string> {
    if (!this.state) await this.open()
    if (this.available < this.chunkCost * 2n && this.autoPay()) {
      // Start two chunks ahead; topUpIfLow then keeps one chunk in hand.
      const missing = this.chunkCost * 2n - this.available
      const tokens = Number((missing + BigInt(this.state!.pricePerToken) - 1n) / BigInt(this.state!.pricePerToken))
      const { state, ms } = await this.buy(tokens)
      onEvent({ type: 'payment', credited: BigInt(state.credited), ms })
    }

    const res = await this.rawFetch(`${this.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [HEADER_TAB]: this.channel },
      body: JSON.stringify({ model: 'trickle', stream: true, messages, ...opts.extra }),
      signal: opts.signal,
    })
    if (!res.ok || !res.body) throw new Error(await errorText(res))

    let text = ''
    let finishReason = 'stop'
    let tokens = 0
    try {
      for await (const { event, data } of readSse(res.body)) {
        if (data === '[DONE]') break
        const payload = JSON.parse(data)
        if (event === 'trickle') {
          const e = payload as TrickleEvent
          if (e.type === 'meter') {
            tokens = e.tokens
            if (this.state) Object.assign(this.state, { spent: e.spent, credited: e.credited, tokens: e.tokens })
            onEvent({ type: 'meter', tokens: e.tokens, spent: BigInt(e.spent), credited: BigInt(e.credited) })
            this.topUpIfLow(onEvent)
          } else if (e.type === 'payment_required') {
            onEvent({ type: 'paused', needed: BigInt(e.needed) })
            this.topUpIfLow(onEvent)
          } else if (e.type === 'resumed') {
            onEvent({ type: 'resumed' })
          } else if (e.type === 'stopped') {
            onEvent({ type: 'stopped', reason: e.reason })
          }
          continue
        }
        const choice = payload.choices?.[0]
        const delta: string | undefined = choice?.delta?.content
        if (delta) {
          text += delta
          onEvent({ type: 'token', text: delta })
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason
      }
    } catch (e) {
      if (!opts.signal?.aborted) throw e
      finishReason = 'cancelled'
    }
    await this.buying
    onEvent({ type: 'done', finishReason, tokens })
    return text
  }

  /**
   * Ask the provider to close the channel with the latest voucher. The
   * provider is paid what was committed, the rest is refunded to the funder,
   * and a receipt is recorded on-chain.
   */
  async close(): Promise<TabState> {
    await this.buying
    const res = await this.rawFetch(`${this.url}/v1/tabs/${this.channel}/close`, { method: 'POST' })
    return (this.state = await json<TabState>(res))
  }
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) throw new Error(await errorText(res))
  return (await res.json()) as T
}

async function errorText(res: Response): Promise<string> {
  const body = await res.text().catch(() => '')
  try {
    const parsed = JSON.parse(body)
    return parsed.error?.message ?? parsed.detail ?? parsed.title ?? body
  } catch {
    return `${res.status} ${body}`.trim()
  }
}

/** Minimal server-sent events reader. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      let event: string | undefined
      const data: string[] = []
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
      }
      if (data.length) yield { event, data: data.join('\n') }
    }
  }
}
