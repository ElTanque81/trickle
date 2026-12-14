/**
 * Passkey wallet bundle for the Trickle web app.
 *
 * smart-account-kit runs on Stellar SDK 17, while the rest of the app uses
 * SDK 16 for @stellar/mpp. To keep the two apart, this module is bundled on
 * its own (see package.json) and talks to the app only in strings: addresses
 * and base64 XDR.
 */
import { IndexedDBStorage, SmartAccountKit } from 'smart-account-kit'

export type PasskeyConfig = {
  rpcUrl: string
  networkPassphrase: string
  accountWasmHash: string
  webauthnVerifier: string
  relayerUrl: string
}

let kit: SmartAccountKit | null = null
let kitKey = ''

function getKit(cfg: PasskeyConfig): SmartAccountKit {
  const key = JSON.stringify(cfg)
  if (!kit || key !== kitKey) {
    kit = new SmartAccountKit({
      rpcUrl: cfg.rpcUrl,
      networkPassphrase: cfg.networkPassphrase,
      accountWasmHash: cfg.accountWasmHash,
      webauthnVerifierAddress: cfg.webauthnVerifier,
      relayerUrl: cfg.relayerUrl,
      storage: new IndexedDBStorage(),
      rpName: 'Trickle',
      indexerUrl: false,
    })
    kitKey = key
  }
  return kit
}

/** Create a passkey and deploy its smart account; the relayer pays the fee. */
export async function createWallet(cfg: PasskeyConfig, userName: string): Promise<string> {
  const res = await getKit(cfg).createWallet('Trickle', userName, { autoSubmit: true })
  if (res.submitResult && !res.submitResult.success) throw new Error(`Wallet deployment failed: ${res.submitResult.error.message}`)
  return res.contractId
}

/** Restore the stored session without a prompt. */
export async function restoreWallet(cfg: PasskeyConfig): Promise<string | null> {
  try {
    return (await getKit(cfg).connectWallet())?.contractId ?? null
  } catch {
    return null
  }
}

/** Sign in with an existing passkey. */
export async function connectWallet(cfg: PasskeyConfig): Promise<string> {
  const res = await getKit(cfg).connectWallet({ prompt: true })
  if (!res?.contractId) throw new Error('No Trickle wallet found for this passkey.')
  return res.contractId
}

export async function disconnect(cfg: PasskeyConfig): Promise<void> {
  await getKit(cfg).disconnect()
}

/** Sign one base64 SorobanAuthorizationEntry with the passkey (default context rule). */
export async function signAuthEntry(cfg: PasskeyConfig, entryB64: string, contextRuleIds: number[] = [0]): Promise<string> {
  return getKit(cfg).signAuthEntry(entryB64, { contextRuleIds })
}
