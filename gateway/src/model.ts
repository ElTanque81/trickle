/**
 * Model backends. Each yields the reply one token at a time.
 *
 * - The mock model needs no API key, so anyone can run the full payment flow.
 * - Any OpenAI-compatible endpoint (Ollama, LM Studio, vLLM, OpenRouter, ...)
 *   can be plugged in with MODEL_UPSTREAM; each streamed delta counts as one
 *   token, which matches how these servers stream.
 */
import type { ChatMessage } from '@trickle/client'
import { readSse } from '@trickle/client'

export interface Model {
  readonly name: string
  stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string>
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true })
  })

/** Splits text into word-piece "tokens": words keep their leading space, punctuation stands alone. */
export function tokenize(text: string): string[] {
  return text.match(/\s*[\p{L}\p{N}'’-]{1,6}|\s*[^\s\p{L}\p{N}]|\s+/gu) ?? []
}

const TOPICS: [RegExp, string][] = [
  [
    /stellar|soroban|xlm|lumen/i,
    'Stellar is a payments network with fast, cheap finality, and Soroban adds smart contracts to it. This reply is being paid for over a one-way payment channel on Stellar: the deposit sits in a contract, and every few tokens your browser signs a slightly larger commitment that the provider can cash in at any time.',
  ],
  [
    /price|cost|pay|cheap|money|subscription/i,
    'With Trickle you pay per token instead of per month. Each chunk of this answer was paid for before it was sent, with a signed commitment rather than an on-chain transaction, so even fractions of a cent are practical. When you close the tab, the provider settles once and the rest of your deposit comes back.',
  ],
  [
    /agent|bot|autonomous|budget/i,
    'An agent can use Trickle with its own vault: the owner sets a daily budget and a list of approved providers on-chain, and the agent opens channels within those limits. If the agent misbehaves, the most it can lose is one day of budget, and only to providers the owner trusts.',
  ],
]

const GENERIC =
  'Here is a short answer from the mock model. It streams word by word so you can watch the meter move: every chunk of tokens is paid for with a fresh signed commitment before the gateway sends it. Stop paying and the stream stops within one chunk; keep paying and it carries on. Plug in a real model with MODEL_UPSTREAM to get real answers with the same payment flow.'

export function mockReply(messages: ChatMessage[]): string {
  const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
  const topic = TOPICS.find(([re]) => re.test(last))?.[1] ?? GENERIC
  const q = last.trim().replace(/\s+/g, ' ').slice(0, 80)
  const opener = q ? `You asked: "${q}${last.length > 80 ? '…' : ''}". ` : ''
  return `${opener}${topic} ${GENERIC.split('. ').slice(1, 3).join('. ')}.`
}

export class MockModel implements Model {
  constructor(
    readonly name: string,
    private readonly delayMs: number,
  ) {}

  async *stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string> {
    for (const t of tokenize(mockReply(messages))) {
      if (signal.aborted) return
      await sleep(this.delayMs, signal)
      yield t
    }
  }
}

export class OpenAICompatibleModel implements Model {
  constructor(
    readonly name: string,
    private readonly baseUrl: string,
    private readonly apiKey?: string,
  ) {}

  async *stream(messages: ChatMessage[], signal: AbortSignal): AsyncIterable<string> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.name, messages, stream: true }),
    })
    if (!res.ok || !res.body) throw new Error(`Upstream model error ${res.status}: ${await res.text()}`)
    for await (const { data } of readSse(res.body)) {
      if (data === '[DONE]') return
      const delta: string | undefined = JSON.parse(data).choices?.[0]?.delta?.content
      if (delta) yield delta
    }
  }
}

export function createModel(cfg: { upstream?: string; name: string; apiKey?: string; mockDelayMs: number }): Model {
  return cfg.upstream ? new OpenAICompatibleModel(cfg.name, cfg.upstream, cfg.apiKey) : new MockModel(cfg.name, cfg.mockDelayMs)
}
