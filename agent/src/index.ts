/**
 * A command-line agent that buys inference with a budget it cannot exceed.
 *
 *   npm run agent -- "your question"
 *
 * First run (testnet): creates an owner and an agent account, deploys a
 * trickle-vault owned by the owner, allowlists the gateway's provider, sets a
 * daily limit and a per-channel cap, and funds the vault.
 *
 * Every run: the agent opens a channel through the vault (only the agent
 * signs), streams the answer while paying per chunk, closes the tab, and
 * prints where the money went. It also shows the vault refusing a payment to
 * a provider that is not on the allowlist.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Address, Contract, Keypair, Operation, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk'
import {
  TrickleTab,
  addTrustline,
  formatUnits,
  friendbot,
  hexToBytes,
  keypairSigner,
  parseUnits,
  randomBytes,
  rawPublicKey,
  simulateRead,
  submitSoroban,
  type ProviderInfo,
} from '@trickle/client'

const GATEWAY = process.env.TRICKLE_GATEWAY ?? 'http://localhost:8787'
const STATE = resolve(import.meta.dirname, '../.agent.json')
const DAILY_LIMIT = parseUnits(process.env.AGENT_DAILY_LIMIT ?? '1')
const CHANNEL_CAP = parseUnits(process.env.AGENT_CHANNEL_CAP ?? '0.25')
const PER_TASK = parseUnits(process.env.AGENT_TASK_BUDGET ?? '0.05')

type State = { owner: string; agent: string; vault: string; vaultTx: string }

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`
const green = (s: string) => `\x1b[32m${s}\x1b[0m`
const red = (s: string) => `\x1b[31m${s}\x1b[0m`
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`
const tx = (h: string) => dim(`https://stellar.expert/explorer/testnet/tx/${h}`)
const say = (s = '') => process.stdout.write(`${s}\n`)

const prompt = process.argv.slice(2).join(' ').trim() || 'Explain in two sentences why per-token billing suits AI agents.'

const info = (await (await fetch(`${GATEWAY}/v1/provider`)).json()) as ProviderInfo
const server = new rpc.Server(info.rpcUrl)
const pass = info.networkPassphrase

async function call(signer: Keypair, contract: string, method: string, ...args: xdr.ScVal[]) {
  return submitSoroban(server, keypairSigner(signer), new Contract(contract).call(method, ...args), pass)
}
const read = <T>(contract: string, method: string, ...args: xdr.ScVal[]) =>
  simulateRead<T>(server, info.provider, contract, method, args, pass)
const addr = (a: string) => Address.fromString(a).toScVal()
const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' })

async function setup(): Promise<{ state: State; owner: Keypair; agent: Keypair }> {
  if (existsSync(STATE)) {
    const s = JSON.parse(readFileSync(STATE, 'utf8')) as State & { ownerSecret: string; agentSecret: string }
    return { state: s, owner: Keypair.fromSecret(s.ownerSecret), agent: Keypair.fromSecret(s.agentSecret) }
  }
  say(bold('First run: setting up an owner, an agent and a vault on testnet'))
  const owner = Keypair.random()
  const agent = Keypair.random()
  await Promise.all([friendbot(owner.publicKey(), info.rpcUrl), friendbot(agent.publicKey(), info.rpcUrl)])
  say(`  owner ${owner.publicKey()}\n  agent ${agent.publicKey()}`)

  // Owner gets test dollars from the gateway faucet.
  await addTrustline(server, keypairSigner(owner), info.token.code, info.token.issuer, pass)
  const f = await fetch(`${GATEWAY}/v1/faucet`, { method: 'POST', body: JSON.stringify({ address: owner.publicKey() }) })
  if (!f.ok) throw new Error(`Faucet: ${(await f.json()).error?.message}`)

  // Deploy the vault: owner decides, agent spends.
  const deploy = Operation.createCustomContract({
    address: Address.fromString(owner.publicKey()),
    wasmHash: hexToBytes(info.vaultWasmHash) as Buffer,
    salt: randomBytes(32) as Buffer,
    constructorArgs: [
      addr(owner.publicKey()),
      addr(agent.publicKey()),
      addr(info.token.contract),
      xdr.ScVal.scvBytes(hexToBytes(info.channelWasmHash) as Buffer),
      i128(DAILY_LIMIT),
      i128(CHANNEL_CAP),
      nativeToScVal(Math.max(info.minRefundWaitingPeriod, 120), { type: 'u32' }),
    ],
  })
  const d = await submitSoroban(server, keypairSigner(owner), deploy, pass)
  const vault = Address.fromScVal(d.returnValue!).toString()
  say(`  vault ${vault}  daily limit ${formatUnits(DAILY_LIMIT)}, cap ${formatUnits(CHANNEL_CAP)} per channel`)
  say(`  ${tx(d.hash)}`)

  const allow = await call(owner, vault, 'set_provider', addr(info.provider), xdr.ScVal.scvBool(true))
  say(`  allowlisted provider ${info.provider}  ${tx(allow.hash)}`)
  const fund = await call(owner, info.token.contract, 'transfer', addr(owner.publicKey()), addr(vault), i128(parseUnits('10')))
  say(`  owner funded the vault with 10 ${info.token.code}  ${tx(fund.hash)}`)

  const state = { owner: owner.publicKey(), agent: agent.publicKey(), vault, vaultTx: d.hash }
  writeFileSync(STATE, JSON.stringify({ ...state, ownerSecret: owner.secret(), agentSecret: agent.secret() }, null, 2))
  return { state, owner, agent }
}

const { state, agent } = await setup()
const before = await read<bigint>(state.vault, 'balance')
say()
say(`${bold('Vault')} ${state.vault}`)
say(
  `  balance ${formatUnits(BigInt(before))} ${info.token.code}, left today ${formatUnits(BigInt(await read<bigint>(state.vault, 'remaining_today')))}`,
)

// The policy in action: a provider the owner never approved.
const stranger = Keypair.random().publicKey()
try {
  await call(agent, state.vault, 'open_channel', addr(stranger), xdr.ScVal.scvBytes(Buffer.from(rawPublicKey(agent))), i128(PER_TASK))
  say(red('  ! the vault paid an unapproved provider; this should not happen'))
} catch {
  say(green('  ✓ vault refused to pay a provider that is not on the allowlist'))
}

// Open a channel for this task; only the agent signs.
const open = await call(
  agent,
  state.vault,
  'open_channel',
  addr(info.provider),
  xdr.ScVal.scvBytes(Buffer.from(rawPublicKey(agent))),
  i128(PER_TASK),
)
const channel = scValToNative(open.returnValue!) as string
say(`  agent opened channel ${channel} with ${formatUnits(PER_TASK)} ${info.token.code}  ${tx(open.hash)}`)

say()
say(`${bold('Task')} ${prompt}`)
say()
const tab = new TrickleTab({ gatewayUrl: GATEWAY, channel, commitmentKey: agent, rpcUrl: info.rpcUrl })
let payments = 0
await tab.chat([{ role: 'user', content: prompt }], (e) => {
  if (e.type === 'token') process.stdout.write(e.text)
  if (e.type === 'payment') payments++
  if (e.type === 'stopped') process.stdout.write(red(`\n[stopped: ${e.reason}]`))
})
say('\n')
const closed = await tab.close()
const paid = closed.closeTx ? BigInt(closed.credited) : 0n
say(bold('Settled'))
say(
  `  ${closed.tokens} tokens, ${payments} vouchers, provider paid ${formatUnits(paid)} ${info.token.code}  ${closed.closeTx ? tx(closed.closeTx) : ''}`,
)
if (closed.receiptId) say(`  receipt #${closed.receiptId}  ${tx(closed.receiptTx!)}`)
const after = BigInt(await read<bigint>(state.vault, 'balance'))
say(`  unused ${formatUnits(PER_TASK - paid)} went back to the vault; vault balance now ${formatUnits(after)}`)
// The agent account does not even have a trustline for the token: it cannot hold the budget.
const agentHolds = await read<bigint>(info.token.contract, 'balance', addr(agent.publicKey())).catch(() => 0n)
say(`  agent wallet holds ${formatUnits(BigInt(agentHolds))} ${info.token.code}: the budget never leaves the vault's control`)
