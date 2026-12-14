/**
 * Passkey wallet: an OpenZeppelin smart account controlled by a WebAuthn
 * passkey (Face ID, Touch ID, Windows Hello, a security key).
 *
 * - No seed phrase: the passkey never leaves the device.
 * - No XLM: the gateway sponsors fees through its /v1/relay endpoint.
 * - The passkey signs the deposit; a separate session key, kept in this
 *   browser, signs the small per-chunk commitments. That key can only spend
 *   what is already in the channel, never the wallet balance.
 */
import { Keypair, rpc } from '@stellar/stellar-sdk'
import { authEntryAddress, authInvocationCount, prepareOpenViaFactory, rawPublicKey, relaySubmit, type ProviderInfo } from '@trickle/client'

const SESSION_KEY = 'trickle:session:v1'

type PasskeyConfig = { rpcUrl: string; networkPassphrase: string; accountWasmHash: string; webauthnVerifier: string; relayerUrl: string }
type PasskeyModule = {
  createWallet(cfg: PasskeyConfig, userName: string): Promise<string>
  restoreWallet(cfg: PasskeyConfig): Promise<string | null>
  connectWallet(cfg: PasskeyConfig): Promise<string>
  disconnect(cfg: PasskeyConfig): Promise<void>
  signAuthEntry(cfg: PasskeyConfig, entryB64: string, contextRuleIds?: number[]): Promise<string>
}

/** smart-account-kit uses Stellar SDK 17, so it lives in its own bundle (../passkey-wallet). */
let mod: Promise<PasskeyModule> | null = null
const load = () => (mod ??= import(/* @vite-ignore */ `${import.meta.env.BASE_URL}vendor/passkey-wallet.js`) as Promise<PasskeyModule>)

const cfgOf = (info: ProviderInfo, gatewayUrl: string): PasskeyConfig => ({
  rpcUrl: info.rpcUrl,
  networkPassphrase: info.networkPassphrase,
  accountWasmHash: info.smartAccount.accountWasmHash,
  webauthnVerifier: info.smartAccount.webauthnVerifier,
  relayerUrl: `${gatewayUrl}/v1/relay`,
})

/** The browser session key that signs per-chunk commitments. */
export function sessionKey(): Keypair {
  const saved = localStorage.getItem(SESSION_KEY)
  if (saved) {
    try {
      return Keypair.fromSecret(saved)
    } catch {
      // fall through and replace it
    }
  }
  const kp = Keypair.random()
  localStorage.setItem(SESSION_KEY, kp.secret())
  return kp
}

export function forgetSession() {
  localStorage.removeItem(SESSION_KEY)
}

/** Create a passkey and deploy its smart account (fees sponsored). Returns the C... address. */
export async function createPasskeyWallet(info: ProviderInfo, gatewayUrl: string): Promise<string> {
  return (await load()).createWallet(cfgOf(info, gatewayUrl), `Trickle ${new Date().toISOString().slice(0, 10)}`)
}

/** Silently restore a passkey wallet from the stored session, if any. */
export async function restorePasskeyWallet(info: ProviderInfo, gatewayUrl: string): Promise<string | null> {
  return (await load()).restoreWallet(cfgOf(info, gatewayUrl)).catch(() => null)
}

/** Sign in on a device that already has the passkey. */
export async function connectPasskeyWallet(info: ProviderInfo, gatewayUrl: string): Promise<string> {
  return (await load()).connectWallet(cfgOf(info, gatewayUrl))
}

export async function disconnectPasskey(info: ProviderInfo, gatewayUrl: string) {
  await (await load()).disconnect(cfgOf(info, gatewayUrl))
}

/**
 * Open a payment channel funded by the smart account: one passkey prompt for
 * the deposit, the fee is paid by the gateway.
 */
export async function openTabWithPasskey(
  info: ProviderInfo,
  gatewayUrl: string,
  wallet: string,
  amount: bigint,
): Promise<{ channel: string; hash: string }> {
  const k = await load()
  const cfg = cfgOf(info, gatewayUrl)
  const prepared = await prepareOpenViaFactory({
    server: new rpc.Server(info.rpcUrl),
    networkPassphrase: info.networkPassphrase,
    factory: info.channelFactory,
    token: info.token.contract,
    funder: wallet,
    commitmentKey: rawPublicKey(sessionKey()),
    provider: info.provider,
    amount,
    refundWaitingPeriod: Math.max(info.minRefundWaitingPeriod, 120),
    simulationSource: info.sponsor,
  })
  const auth: string[] = []
  for (const entry of prepared.auth) {
    auth.push(
      authEntryAddress(entry) === wallet // One context rule id per authorized call; the default rule (0) covers all of them.
        ? await k.signAuthEntry(cfg, entry, Array(authInvocationCount(entry)).fill(0))
        : entry,
    )
  }
  const hash = await relaySubmit(`${gatewayUrl}/v1/relay`, prepared.func, auth)
  return { channel: prepared.channel, hash }
}
