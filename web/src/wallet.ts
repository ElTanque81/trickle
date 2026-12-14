/**
 * Browser wallet for the demo: a Stellar keypair kept in localStorage.
 * Testnet only. The same key funds the channel and signs commitments.
 */
import { Keypair, rpc } from '@stellar/stellar-sdk'
import { TESTNET, addTrustline, friendbot, keypairSigner, type ProviderInfo } from '@trickle/client'

const WALLET_KEY = 'trickle:wallet:v1'
const TABS_KEY = 'trickle:tabs:v1'

export function loadWallet(): Keypair | null {
  const secret = localStorage.getItem(WALLET_KEY)
  try {
    return secret ? Keypair.fromSecret(secret) : null
  } catch {
    return null
  }
}

export function createWallet(): Keypair {
  const kp = Keypair.random()
  localStorage.setItem(WALLET_KEY, kp.secret())
  return kp
}

export function forgetWallet() {
  localStorage.removeItem(WALLET_KEY)
  localStorage.removeItem(TABS_KEY)
}

export type Balances = { exists: boolean; xlm: string; tusd: string | null }

export async function getBalances(publicKey: string, info: ProviderInfo): Promise<Balances> {
  const res = await fetch(`${TESTNET.horizonUrl}/accounts/${publicKey}`)
  if (!res.ok) return { exists: false, xlm: '0', tusd: null }
  const body = (await res.json()) as { balances: { asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }[] }
  const xlm = body.balances.find((b) => b.asset_type === 'native')?.balance ?? '0'
  const t = body.balances.find((b) => b.asset_code === info.token.code && b.asset_issuer === info.token.issuer)
  return { exists: true, xlm, tusd: t ? t.balance : null }
}

/** Friendbot XLM, a TUSD trustline, then 20 TUSD from the gateway faucet. */
export async function fundWallet(kp: Keypair, info: ProviderInfo, gatewayUrl: string): Promise<void> {
  const server = new rpc.Server(info.rpcUrl)
  let bal = await getBalances(kp.publicKey(), info)
  if (!bal.exists) {
    await friendbot(kp.publicKey(), info.rpcUrl)
    bal = await getBalances(kp.publicKey(), info)
  }
  if (bal.tusd === null) await addTrustline(server, keypairSigner(kp), info.token.code, info.token.issuer, info.networkPassphrase)
  const res = await fetch(`${gatewayUrl}/v1/faucet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: kp.publicKey() }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error?.message ?? `Faucet failed (${res.status})`)
  }
}

export type SavedTab = {
  channel: string
  deposit: string
  openedAt: number
  openTx: string
  settlement?: { paid: string; refunded: string; closeTx?: string; receiptId?: number; receiptTx?: string }
}

export function loadTabs(): SavedTab[] {
  try {
    return JSON.parse(localStorage.getItem(TABS_KEY) ?? '[]') as SavedTab[]
  } catch {
    return []
  }
}

export function saveTab(tab: SavedTab) {
  const tabs = loadTabs().filter((t) => t.channel !== tab.channel)
  tabs.push(tab)
  localStorage.setItem(TABS_KEY, JSON.stringify(tabs.slice(-20)))
}
