/**
 * OpenAI-compatible chat completions, metered per token.
 *
 * Before each chunk of `chunkTokens` tokens the stream checks that the tab
 * has credit for the whole chunk. If not, it tells the client
 * (`event: trickle`, `payment_required`) and waits up to the payment timeout
 * for a new voucher. No voucher, no more tokens: the stream ends with
 * `finish_reason: "payment_required"`. That is the kill switch.
 */
import { randomUUID } from 'node:crypto'
import type { ChatMessage, TrickleEvent } from '@trickle/client'
import type { Config } from './config.js'
import type { Model } from './model.js'
import { HttpError, type Tab, type TabManager } from './tabs.js'

type ChatRequest = { messages?: ChatMessage[]; stream?: boolean; model?: string }

type Emit = {
  token(text: string): void
  trickle(e: TrickleEvent): void
}

/** Runs the metered generation loop. Returns why it finished. */
async function generate(
  tab: Tab,
  manager: TabManager,
  model: Model,
  config: Config,
  messages: ChatMessage[],
  emit: Emit,
  signal: AbortSignal,
) {
  const chunkCost = tab.chunkCost()
  const price = tab.chunkCost(1)
  const ac = new AbortController()
  signal.addEventListener('abort', () => ac.abort(), { once: true })

  let inChunk = 0
  let finish: 'stop' | 'payment_required' | 'length' = 'stop'
  const meter = () => emit.trickle({ type: 'meter', tokens: tab.tokens, spent: tab.spent.toString(), credited: tab.credited.toString() })

  try {
    for await (const token of model.stream(messages, ac.signal)) {
      if (inChunk === 0) {
        if (tab.available < chunkCost) {
          emit.trickle({
            type: 'payment_required',
            needed: (chunkCost - tab.available).toString(),
            chunkTokens: config.chunkTokens,
            waitMs: config.paymentTimeoutMs,
          })
          const ok = await tab.waitForCredit(chunkCost, config.paymentTimeoutMs)
          if (!ok) {
            const reason =
              tab.status !== 'open' ? 'tab_closed' : tab.credited + chunkCost > tab.channelBalance ? 'channel_empty' : 'payment_timeout'
            emit.trickle({ type: 'stopped', reason })
            finish = 'payment_required'
            ac.abort()
            break
          }
          emit.trickle({ type: 'resumed' })
        }
      }
      tab.serve(token, 1)
      manager.logSpend(1, price)
      emit.token(token)
      inChunk = (inChunk + 1) % config.chunkTokens
      if (inChunk === 0) meter()
      if (signal.aborted) break
    }
  } catch (e) {
    if (!ac.signal.aborted) throw e
  }
  meter()
  return finish
}

export async function handleChat(request: Request, manager: TabManager, model: Model, config: Config): Promise<Response> {
  const channel = request.headers.get('x-trickle-tab')
  if (!channel) throw new HttpError(402, 'tab_required', 'Send the X-Trickle-Tab header with an open channel. See POST /v1/tabs.')
  const tab = manager.get(channel)
  if (tab.status !== 'open') throw new HttpError(409, 'tab_closed', 'This tab is closed.')

  const body = (await request.json().catch(() => ({}))) as ChatRequest
  const messages = Array.isArray(body.messages) ? body.messages.filter((m) => typeof m?.content === 'string') : []
  if (!messages.length) throw new HttpError(400, 'invalid_request', 'messages must be a non-empty array.')
  tab.addPrompt(JSON.stringify(messages))

  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta: Record<string, string>, finish: string | null, extra: object = {}) =>
    JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: model.name,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    })

  // One stream at a time per tab.
  let release!: () => void
  const prev = tab.streamLock
  tab.streamLock = new Promise((r) => (release = r))
  await prev

  if (body.stream === false) {
    let text = ''
    const startTokens = tab.tokens
    try {
      const finish = await generate(tab, manager, model, config, messages, { token: (t) => (text += t), trickle: () => {} }, request.signal)
      const used = tab.tokens - startTokens
      return Response.json({
        id,
        object: 'chat.completion',
        created,
        model: model.name,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finish }],
        usage: { prompt_tokens: 0, completion_tokens: used, total_tokens: used },
        trickle: tab.view(manager.provider, config.token.contract),
      })
    } finally {
      release()
    }
  }

  const enc = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => {
        try {
          controller.enqueue(enc.encode(s))
        } catch {
          // client went away
        }
      }
      const startTokens = tab.tokens
      try {
        send(`data: ${chunk({ role: 'assistant', content: '' }, null)}\n\n`)
        const finish = await generate(
          tab,
          manager,
          model,
          config,
          messages,
          {
            token: (t) => send(`data: ${chunk({ content: t }, null)}\n\n`),
            trickle: (e) => send(`event: trickle\ndata: ${JSON.stringify(e)}\n\n`),
          },
          request.signal,
        )
        const used = tab.tokens - startTokens
        send(`data: ${chunk({}, finish, { usage: { prompt_tokens: 0, completion_tokens: used, total_tokens: used } })}\n\n`)
      } catch (e) {
        send(`data: ${JSON.stringify({ error: { message: (e as Error).message, type: 'upstream_error' } })}\n\n`)
      } finally {
        send('data: [DONE]\n\n')
        release()
        try {
          controller.close()
        } catch {
          // already closed
        }
      }
    },
  })
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' },
  })
}
