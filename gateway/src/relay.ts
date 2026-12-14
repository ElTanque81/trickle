/**
 * Fee sponsoring for passkey wallets.
 *
 * Smart accounts (contract wallets) cannot pay network fees themselves, so the
 * gateway acts as a small relayer: it takes a host function plus signed
 * authorization entries, wraps them in a transaction from its own account,
 * and submits it. The request/response shape matches what smart-account-kit's
 * RelayerClient sends ({ func, auth } → { success, data: { hash } }).
 *
 * Only two kinds of calls are sponsored, so the sponsor can't be drained:
 *  - deploying a smart account with the approved account wasm
 *  - opening a payment channel to this provider through the channel factory
 */
import { Address, BASE_FEE, Operation, TransactionBuilder, rpc, scValToNative, xdr, type Keypair } from '@stellar/stellar-sdk'
import { sendAndWait } from '@trickle/client'

export type RelayConfig = {
  server: rpc.Server
  sponsor: Keypair
  networkPassphrase: string
  channelFactory: string
  accountWasmHash: string
  provider: string
  maxFeeStroops: number
}

type RelayResult = { success: true; data: { hash: string; status: string } } | { success: false; error: string; errorCode: string }

const fail = (errorCode: string, error: string): RelayResult => ({ success: false, errorCode, error })

/** Why a host function is not sponsored, or null if it is allowed. */
export function rejectReason(
  fn: xdr.HostFunction,
  cfg: Pick<RelayConfig, 'channelFactory' | 'accountWasmHash' | 'provider'>,
): string | null {
  switch (fn.switch().name) {
    case 'hostFunctionTypeCreateContractV2': {
      const exec = fn.createContractV2().executable()
      if (exec.switch().name !== 'contractExecutableWasm') return 'Only wasm deployments are sponsored.'
      if (exec.wasmHash().toString('hex') !== cfg.accountWasmHash) return 'Only smart-account deployments are sponsored.'
      return null
    }
    case 'hostFunctionTypeInvokeContract': {
      const call = fn.invokeContract()
      const target = Address.fromScAddress(call.contractAddress()).toString()
      if (target !== cfg.channelFactory || call.functionName().toString() !== 'open') return 'Only channel-factory open() is sponsored.'
      // open(salt, token, from, commitment_key, to, amount, refund_waiting_period)
      const to = scValToNative(call.args()[4]) as string
      if (to !== cfg.provider) return 'Only channels that pay this provider are sponsored.'
      return null
    }
    default:
      return 'This host function is not sponsored.'
  }
}

export async function relay(body: unknown, cfg: RelayConfig): Promise<RelayResult> {
  const { func, auth } = (body ?? {}) as { func?: unknown; auth?: unknown }
  if (typeof func !== 'string' || !Array.isArray(auth) || !auth.every((a) => typeof a === 'string')) {
    return fail('INVALID_PARAMS', 'Body must be { func: base64 HostFunction, auth: base64 SorobanAuthorizationEntry[] }.')
  }
  let fn: xdr.HostFunction
  let entries: xdr.SorobanAuthorizationEntry[]
  try {
    fn = xdr.HostFunction.fromXDR(func, 'base64')
    entries = (auth as string[]).map((a) => xdr.SorobanAuthorizationEntry.fromXDR(a, 'base64'))
  } catch {
    return fail('INVALID_XDR', 'Could not decode func or auth.')
  }
  const reason = rejectReason(fn, cfg)
  if (reason) return fail('UNAUTHORIZED', reason)

  try {
    const account = await cfg.server.getAccount(cfg.sponsor.publicKey())
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: cfg.networkPassphrase })
      .addOperation(Operation.invokeHostFunction({ func: fn, auth: entries }))
      .setTimeout(60)
      .build()
    const sim = await cfg.server.simulateTransaction(tx)
    if (rpc.Api.isSimulationError(sim)) return fail('SIMULATION_FAILED', sim.error)
    const prepared = rpc.assembleTransaction(tx, sim).build()
    if (Number(prepared.fee) > cfg.maxFeeStroops) return fail('FEE_LIMIT_EXCEEDED', `Fee ${prepared.fee} is above the sponsor limit.`)
    prepared.sign(cfg.sponsor)
    const { hash } = await sendAndWait(cfg.server, prepared)
    return { success: true, data: { hash, status: 'SUCCESS' } }
  } catch (e) {
    return fail('ONCHAIN_FAILED', (e as Error).message)
  }
}
