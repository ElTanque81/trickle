/**
 * Small Stellar helpers shared by the gateway, the web app and the agent:
 * opening a one-way payment channel, reading its on-chain configuration,
 * and the testnet chores (friendbot, trustlines, balances).
 */
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk'

export const TESTNET = {
  rpcUrl: 'https://soroban-testnet.stellar.org',
  horizonUrl: 'https://horizon-testnet.stellar.org',
  friendbotUrl: 'https://friendbot.stellar.org',
  networkPassphrase: 'Test SDF Network ; September 2015',
  mppNetwork: 'stellar:testnet' as const,
}

/** Something that can sign a transaction envelope: a Keypair or a wallet. */
export type EnvelopeSigner = {
  publicKey: string
  sign(tx: Transaction): Promise<void> | void
}

export function keypairSigner(kp: Keypair): EnvelopeSigner {
  return { publicKey: kp.publicKey(), sign: (tx) => tx.sign(kp) }
}

export function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n)
  crypto.getRandomValues(b)
  return b
}

/** Simulate, assemble, sign, submit and wait for a Soroban transaction. */
export async function submitSoroban(
  server: rpc.Server,
  signer: EnvelopeSigner,
  op: xdr.Operation,
  networkPassphrase: string,
): Promise<{ hash: string; returnValue?: xdr.ScVal }> {
  const account = await server.getAccount(signer.publicKey)
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase }).addOperation(op).setTimeout(60).build()
  const prepared = await server.prepareTransaction(tx)
  await signer.sign(prepared)
  return sendAndWait(server, prepared)
}

export async function sendAndWait(server: rpc.Server, tx: Transaction): Promise<{ hash: string; returnValue?: xdr.ScVal }> {
  const sent = await server.sendTransaction(tx)
  if (sent.status === 'ERROR') {
    throw new Error(`Transaction rejected: ${sent.errorResult?.result().switch().name ?? 'unknown error'}`)
  }
  const res = await server.pollTransaction(sent.hash, { attempts: 30 })
  if (res.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction ${sent.hash} failed with status ${res.status}`)
  }
  return { hash: sent.hash, returnValue: res.returnValue }
}

/** Read-only contract call via simulation. */
export async function simulateRead<T = unknown>(
  server: rpc.Server,
  sourcePublicKey: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  networkPassphrase: string,
): Promise<T> {
  const account = await server.getAccount(sourcePublicKey)
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build()
  const sim = await server.simulateTransaction(tx)
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} simulation failed: ${sim.error}`)
  const retval = sim.result?.retval
  return (retval ? scValToNative(retval) : undefined) as T
}

export type OpenChannelParams = {
  server: rpc.Server
  networkPassphrase: string
  /** Hash of the uploaded one-way-channel wasm. */
  channelWasmHash: string
  /** SEP-41 token contract (C...). */
  token: string
  /** Funder account; it signs the transaction and the deposit. */
  funder: EnvelopeSigner
  /** Raw 32-byte ed25519 public key that will sign commitments. */
  commitmentKey: Uint8Array
  /** Recipient (the provider). */
  provider: string
  /** Initial deposit in token base units. */
  amount: bigint
  /** Ledgers the provider has to settle after the funder starts a close. */
  refundWaitingPeriod: number
}

/** Deploy a one-way-channel contract funded by `funder`. Returns its address. */
export async function openChannel(p: OpenChannelParams): Promise<{ channel: string; hash: string }> {
  const op = Operation.createCustomContract({
    address: Address.fromString(p.funder.publicKey),
    wasmHash: hexToBytes(p.channelWasmHash) as Buffer,
    salt: randomBytes(32) as Buffer,
    constructorArgs: [
      Address.fromString(p.token).toScVal(),
      Address.fromString(p.funder.publicKey).toScVal(),
      xdr.ScVal.scvBytes(p.commitmentKey as Buffer),
      Address.fromString(p.provider).toScVal(),
      nativeToScVal(p.amount, { type: 'i128' }),
      nativeToScVal(p.refundWaitingPeriod, { type: 'u32' }),
    ],
  })
  const { hash, returnValue } = await submitSoroban(p.server, p.funder, op, p.networkPassphrase)
  if (!returnValue) throw new Error('Channel deploy returned no address')
  return { channel: Address.fromScVal(returnValue).toString(), hash }
}

export type ChannelConfig = {
  token: string
  from: string
  to: string
  /** Commitment public key as a Stellar G... string (same ed25519 bytes). */
  commitmentKey: string
  refundWaitingPeriod: number
  withdrawn: bigint
  closeEffectiveAtLedger: number | null
}

/**
 * Read a channel's configuration straight from its contract instance storage.
 * The commitment key has no getter, so this is the only trustworthy way to
 * learn which key the contract will verify signatures against.
 */
export async function readChannelConfig(server: rpc.Server, channel: string): Promise<ChannelConfig> {
  const entry = await server.getContractData(channel, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent)
  const storage = entry.val.contractData().val().instance().storage() ?? []
  const get = (name: string): xdr.ScVal | undefined =>
    storage
      .find((e) => {
        const k = e.key()
        return k.switch().name === 'scvVec' && k.vec()?.[0]?.sym?.().toString() === name
      })
      ?.val()
  const need = (name: string) => {
    const v = get(name)
    if (!v) throw new Error(`Channel ${channel} has no ${name}; is it a one-way-channel contract?`)
    return v
  }
  const close = get('CloseEffectiveAtLedger')
  return {
    token: Address.fromScVal(need('Token')).toString(),
    from: Address.fromScVal(need('From')).toString(),
    to: Address.fromScVal(need('To')).toString(),
    commitmentKey: StrKey.encodeEd25519PublicKey(need('CommitmentKey').bytes()),
    refundWaitingPeriod: Number(scValToNative(need('RefundWaitingPeriod'))),
    withdrawn: BigInt(get('WithdrawnAmount') ? scValToNative(get('WithdrawnAmount')!) : 0),
    closeEffectiveAtLedger: close ? Number(scValToNative(close)) : null,
  }
}

export async function tokenBalance(
  server: rpc.Server,
  sourcePublicKey: string,
  token: string,
  holder: string,
  networkPassphrase: string,
): Promise<bigint> {
  const v = await simulateRead<bigint>(server, sourcePublicKey, token, 'balance', [Address.fromString(holder).toScVal()], networkPassphrase)
  return BigInt(v ?? 0)
}

// ----- Testnet chores -----

/** Fund a testnet account and wait until the RPC node can see it. */
export async function friendbot(publicKey: string, rpcUrl = TESTNET.rpcUrl, friendbotUrl = TESTNET.friendbotUrl): Promise<void> {
  const res = await fetch(`${friendbotUrl}/?addr=${encodeURIComponent(publicKey)}`)
  if (!res.ok && res.status !== 400) throw new Error(`Friendbot failed: ${res.status}`)
  const server = new rpc.Server(rpcUrl)
  for (let i = 0; i < 20; i++) {
    try {
      await server.getAccount(publicKey)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  throw new Error(`Account ${publicKey} not visible after funding`)
}

export async function accountExists(publicKey: string, horizonUrl = TESTNET.horizonUrl): Promise<boolean> {
  const res = await fetch(`${horizonUrl}/accounts/${publicKey}`)
  return res.ok
}

export async function hasTrustline(publicKey: string, code: string, issuer: string, horizonUrl = TESTNET.horizonUrl): Promise<boolean> {
  const res = await fetch(`${horizonUrl}/accounts/${publicKey}`)
  if (!res.ok) return false
  const body = (await res.json()) as { balances: { asset_code?: string; asset_issuer?: string }[] }
  return body.balances.some((b) => b.asset_code === code && b.asset_issuer === issuer)
}

/** Add a trustline for a classic asset (needed before a G account can hold it). */
export async function addTrustline(server: rpc.Server, signer: EnvelopeSigner, code: string, issuer: string, networkPassphrase: string) {
  const account = await server.getAccount(signer.publicKey)
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(60)
    .build()
  await signer.sign(tx)
  return sendAndWait(server, tx)
}

// ----- Encoding -----

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, '')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Raw 32-byte ed25519 public key of a Stellar keypair. */
export function rawPublicKey(kp: Keypair): Uint8Array {
  return new Uint8Array(kp.rawPublicKey())
}

/** Format base units with 7 decimals, e.g. 1234567n -> "0.1234567". */
export function formatUnits(v: bigint, decimals = 7): string {
  const neg = v < 0n
  const abs = neg ? -v : v
  const s = abs.toString().padStart(decimals + 1, '0')
  const out = `${s.slice(0, -decimals)}.${s.slice(-decimals)}`
  return neg ? `-${out}` : out
}

/** Parse a decimal string into base units with 7 decimals. */
export function parseUnits(v: string, decimals = 7): bigint {
  const [whole, frac = ''] = v.trim().split('.')
  return BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0')
}

// ----- Channels for smart accounts (passkey wallets) -----

export type PreparedOpen = {
  /** The channel address the factory will deploy (deterministic for this salt and funder). */
  channel: string
  /** base64 HostFunction for the relayer. */
  func: string
  /** base64 SorobanAuthorizationEntry list; entries for the funder still need signing. */
  auth: string[]
}

/**
 * Prepare `channel_factory.open(...)` for a funder that is a contract (a smart
 * account). Simulation runs from the sponsor's account; the returned auth
 * entries must be signed by the funder's wallet and then relayed.
 */
export async function prepareOpenViaFactory(p: {
  server: rpc.Server
  networkPassphrase: string
  factory: string
  token: string
  funder: string
  commitmentKey: Uint8Array
  provider: string
  amount: bigint
  refundWaitingPeriod: number
  simulationSource: string
}): Promise<PreparedOpen> {
  const op = new Contract(p.factory).call(
    'open',
    xdr.ScVal.scvBytes(randomBytes(32) as Buffer),
    Address.fromString(p.token).toScVal(),
    Address.fromString(p.funder).toScVal(),
    xdr.ScVal.scvBytes(p.commitmentKey as Buffer),
    Address.fromString(p.provider).toScVal(),
    nativeToScVal(p.amount, { type: 'i128' }),
    nativeToScVal(p.refundWaitingPeriod, { type: 'u32' }),
  )
  const account = await p.server.getAccount(p.simulationSource)
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
    .addOperation(op)
    .setTimeout(60)
    .build()
  const sim = await p.server.simulateTransaction(tx)
  if (rpc.Api.isSimulationError(sim)) throw new Error(`Opening the channel would fail: ${sim.error}`)
  const retval = sim.result?.retval
  if (!retval) throw new Error('Factory simulation returned no channel address')
  const func = op.body().invokeHostFunctionOp().hostFunction().toXDR('base64')
  return { channel: Address.fromScVal(retval).toString(), func, auth: (sim.result?.auth ?? []).map((a) => a.toXDR('base64')) }
}

/** The address that must sign an auth entry, or null for source-account credentials. */
export function authEntryAddress(entryB64: string): string | null {
  const creds = xdr.SorobanAuthorizationEntry.fromXDR(entryB64, 'base64').credentials()
  if (creds.switch().name !== 'sorobanCredentialsAddress') return null
  return Address.fromScAddress(creds.address().address()).toString()
}

/** Submit through a smart-account-kit compatible relayer (the gateway's /v1/relay). */
export async function relaySubmit(relayUrl: string, func: string, auth: string[]): Promise<string> {
  const res = await fetch(relayUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ func, auth }),
  })
  const body = (await res.json().catch(() => ({}))) as { success?: boolean; data?: { hash?: string }; error?: string }
  if (!body.success || !body.data?.hash) throw new Error(body.error ?? `Relay failed (${res.status})`)
  return body.data.hash
}

/** Number of contract calls an auth entry authorizes (its root plus all sub-invocations). */
export function authInvocationCount(entryB64: string): number {
  const count = (inv: xdr.SorobanAuthorizedInvocation): number => 1 + inv.subInvocations().reduce((n, s) => n + count(s), 0)
  return count(xdr.SorobanAuthorizationEntry.fromXDR(entryB64, 'base64').rootInvocation())
}
