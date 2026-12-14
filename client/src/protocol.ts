/**
 * Wire types shared by the gateway and its clients.
 *
 * Amounts are token base units (7 decimals) encoded as decimal strings, so
 * they survive JSON without losing precision.
 */

export type TabStatus = 'open' | 'closing' | 'closed'

export type TabState = {
  channel: string
  funder: string
  provider: string
  token: string
  /** Price of one AI token, in base units. */
  pricePerToken: string
  /** Tokens served per paid chunk. */
  chunkTokens: number
  /** Total credit bought with signed commitments (the cumulative voucher). */
  credited: string
  /** Credit consumed by tokens served so far. */
  spent: string
  /** AI tokens served on this tab. */
  tokens: number
  /** Deposit still held by the channel contract on-chain. */
  channelBalance: string
  status: TabStatus
  closeTx?: string
  receiptId?: number
  receiptTx?: string
}

/** Sent as `event: trickle` inside the chat completion SSE stream. */
export type TrickleEvent =
  | { type: 'meter'; tokens: number; spent: string; credited: string }
  | { type: 'payment_required'; needed: string; chunkTokens: number; waitMs: number }
  | { type: 'resumed' }
  | { type: 'stopped'; reason: 'payment_timeout' | 'channel_empty' | 'tab_closed' }

export type ProviderInfo = {
  name: string
  provider: string
  token: { code: string; issuer: string; contract: string; decimals: number }
  model: string
  pricePer1kTokens: string
  pricePerToken: string
  chunkTokens: number
  paymentTimeoutMs: number
  minRefundWaitingPeriod: number
  channelWasmHash: string
  receipts: string
  vaultWasmHash: string
  channelFactory: string
  smartAccount: { accountWasmHash: string; webauthnVerifier: string }
  /** Account that pays fees for passkey wallets (and the simulation source). */
  sponsor: string
  network: string
  rpcUrl: string
  networkPassphrase: string
}

export type ProviderStats = {
  live: {
    openTabs: number
    tokensServed: number
    earned: string
    /** Base units per second over the last minute. */
    earningRate: string
    tokensPerSecond: number
  }
  onChain: { sessions: number; tokens: number; amount: string }
  tabs: TabState[]
  receipts: ReceiptView[]
}

export type ReceiptView = {
  id: number
  channel: string
  funder: string
  tokens: number
  amount: string
  model: string
  timestamp: number
  tx?: string
}

export const HEADER_TAB = 'x-trickle-tab'
