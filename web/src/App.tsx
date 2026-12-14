import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { rpc, type Keypair } from '@stellar/stellar-sdk'
import {
  TrickleTab,
  formatUnits,
  keypairSigner,
  localStorageStore,
  openChannel,
  parseUnits,
  rawPublicKey,
  tokenBalance,
  type ChatMessage,
  type ProviderInfo,
  type ProviderStats,
} from '@trickle/client'
import { LangContext, initialLang, strings, useT, type Lang } from './i18n'
import { Odometer } from './Odometer'
import { createWallet, forgetWallet, fundWallet, getBalances, loadTabs, loadWallet, saveTab, type Balances, type SavedTab } from './wallet'
import {
  connectPasskeyWallet,
  createPasskeyWallet,
  disconnectPasskey,
  forgetSession,
  openTabWithPasskey,
  restorePasskeyWallet,
  sessionKey,
} from './passkey'

const GATEWAY = (import.meta.env.VITE_GATEWAY_URL as string | undefined) ?? 'http://localhost:8787'
const DEPOSIT = '2'
const explorerTx = (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`
const explorerContract = (c: string) => `https://stellar.expert/explorer/testnet/contract/${c}`
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`
const trimUnits = (v: bigint, keep = 7) => formatUnits(v).replace(new RegExp(`(\\.\\d{${keep}})\\d*$`), '$1')

type Route = 'chat' | 'provider' | 'agents'
const routeFromHash = (): Route => (location.hash === '#/provider' ? 'provider' : location.hash === '#/agents' ? 'agents' : 'chat')

export function App() {
  const [lang, setLang] = useState<Lang>(initialLang)
  const [route, setRoute] = useState<Route>(routeFromHash)
  const [info, setInfo] = useState<ProviderInfo | null>(null)
  const [down, setDown] = useState(false)
  const t = strings[lang]

  useEffect(() => {
    const onHash = () => setRoute(routeFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  useEffect(() => {
    localStorage.setItem('trickle:lang', lang)
    document.documentElement.lang = lang
  }, [lang])
  useEffect(() => {
    fetch(`${GATEWAY}/v1/provider`)
      .then((r) => r.json())
      .then(setInfo)
      .catch(() => setDown(true))
  }, [])

  return (
    <LangContext.Provider value={t}>
      <header className="top">
        <a className="brand" href="#/">
          <img src="/logo.svg" alt="" width={34} height={34} />
          <span>Trickle</span>
        </a>
        <nav aria-label="Main">
          <a href="#/" aria-current={route === 'chat' ? 'page' : undefined}>
            {t.navChat}
          </a>
          <a href="#/provider" aria-current={route === 'provider' ? 'page' : undefined}>
            {t.navProvider}
          </a>
          <a href="#/agents" aria-current={route === 'agents' ? 'page' : undefined}>
            {t.navAgents}
          </a>
        </nav>
        <div className="top-right">
          <span className="net">{t.testnet}</span>
          <div className="lang" role="group" aria-label="Language">
            {(['en', 'de'] as const).map((l) => (
              <button key={l} aria-pressed={lang === l} onClick={() => setLang(l)}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
      </header>
      <main>
        <ErrorBoundary message={t.errorPrefix}>
          {down && <p className="banner error">{t.gatewayDown}</p>}
          {info && route === 'chat' && <ChatView info={info} />}
          {info && route === 'provider' && <ProviderView info={info} />}
          {route === 'agents' && <AgentsView info={info} />}
        </ErrorBoundary>
      </main>
    </LangContext.Provider>
  )
}

/** Shows what went wrong instead of a blank page, with a way out. */
class ErrorBoundary extends Component<{ message: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="banner error" role="alert">
        <p>
          {this.props.message}: {this.state.error.message}
        </p>
        <button className="link" onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    )
  }
}

// ---------------------------------------------------------------- Chat

type Msg = { role: 'user' | 'assistant'; content: string; note?: 'paused' | 'payment_timeout' | 'channel_empty' }

/** A passkey smart account (default) or a plain browser key (fallback). */
type Wallet = { kind: 'passkey'; address: string; session: Keypair } | { kind: 'key'; address: string; keypair: Keypair; session: Keypair }

function keyWallet(kp: Keypair): Wallet {
  return { kind: 'key', address: kp.publicKey(), keypair: kp, session: kp }
}

function ChatView({ info }: { info: ProviderInfo }) {
  const t = useT()
  const [wallet, setWallet] = useState<Wallet | null>(() => {
    const kp = loadWallet()
    return kp ? keyWallet(kp) : null
  })
  const [restoring, setRestoring] = useState(!wallet)
  const [bal, setBal] = useState<Balances | null>(null)
  const [saved, setSaved] = useState<SavedTab | null>(() => loadTabs().findLast((x) => !x.settlement) ?? null)
  const [lastSettled, setLastSettled] = useState<SavedTab | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Restore a passkey wallet silently from its stored session.
  useEffect(() => {
    if (wallet) return
    restorePasskeyWallet(info, GATEWAY)
      .then((address) => address && setWallet({ kind: 'passkey', address, session: sessionKey() }))
      .finally(() => setRestoring(false))
  }, [info]) // eslint-disable-line react-hooks/exhaustive-deps

  const refreshBalances = useCallback(async () => {
    if (!wallet) return
    if (wallet.kind === 'key') return setBal(await getBalances(wallet.address, info).catch(() => null))
    const tusd = await tokenBalance(
      new rpc.Server(info.rpcUrl),
      info.sponsor,
      info.token.contract,
      wallet.address,
      info.networkPassphrase,
    ).catch(() => 0n)
    setBal({ exists: true, xlm: '0', tusd: formatUnits(tusd) })
  }, [wallet, info])
  useEffect(() => void refreshBalances(), [refreshBalances])

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label)
    setError(null)
    try {
      await fn()
    } catch (e) {
      console.error(e)
      setError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const funded = !!bal?.tusd && Number(bal.tusd) > 0
  const steps = { wallet: !!wallet, fund: funded || !!saved, tab: !!saved }

  const doCreatePasskey = () =>
    run('wallet', async () => {
      const address = await createPasskeyWallet(info, GATEWAY)
      setWallet({ kind: 'passkey', address, session: sessionKey() })
    })
  const doSignIn = () =>
    run('wallet', async () => {
      const address = await connectPasskeyWallet(info, GATEWAY)
      setWallet({ kind: 'passkey', address, session: sessionKey() })
    })
  const doCreateKey = () => run('wallet', async () => setWallet(keyWallet(createWallet())))
  const doFund = () =>
    run('fund', async () => {
      if (wallet!.kind === 'key') await fundWallet(wallet!.keypair, info, GATEWAY)
      else await faucet(wallet!.address)
      await refreshBalances()
    })
  const doOpen = () =>
    run('tab', async () => {
      const amount = parseUnits(DEPOSIT)
      const w = wallet!
      const { channel, hash } =
        w.kind === 'passkey'
          ? await openTabWithPasskey(info, GATEWAY, w.address, amount)
          : await openChannel({
              server: new rpc.Server(info.rpcUrl),
              networkPassphrase: info.networkPassphrase,
              channelWasmHash: info.channelWasmHash,
              token: info.token.contract,
              funder: keypairSigner(w.keypair),
              commitmentKey: rawPublicKey(w.keypair),
              provider: info.provider,
              amount,
              refundWaitingPeriod: Math.max(info.minRefundWaitingPeriod, 120),
            })
      const tab: SavedTab = { channel, deposit: amount.toString(), openedAt: Date.now(), openTx: hash }
      saveTab(tab)
      setLastSettled(null)
      setSaved(tab)
      await refreshBalances()
    })
  const doForget = async () => {
    if (wallet?.kind === 'passkey') await disconnectPasskey(info, GATEWAY).catch(() => undefined)
    forgetWallet()
    forgetSession()
    setWallet(null)
    setSaved(null)
    setBal(null)
  }

  const onSettled = (tab: SavedTab) => {
    saveTab(tab)
    setLastSettled(tab)
    setSaved(null)
    void refreshBalances()
  }

  if (!steps.tab) {
    return (
      <section className="setup">
        <div className="setup-intro">
          <h1>{t.tagline}</h1>
          <p className="lead">{t.setupLead}</p>
          {lastSettled?.settlement && <Settlement tab={lastSettled} />}
        </div>
        <ol className="steps">
          <Step
            n={1}
            title={t.stepWallet}
            body={wallet?.kind === 'key' ? t.keyWalletBody : t.stepWalletBody}
            done={steps.wallet}
            active={!steps.wallet}
          >
            <div className="step-actions">
              <button className="primary" onClick={doCreatePasskey} disabled={!!busy || restoring}>
                {busy === 'wallet' ? t.working : t.stepWalletAction}
              </button>
              <button className="link" onClick={doSignIn} disabled={!!busy || restoring}>
                {t.signInPasskey}
              </button>
              <button className="link" onClick={doCreateKey} disabled={!!busy || restoring}>
                {t.useBrowserKey}
              </button>
            </div>
          </Step>
          <Step
            n={2}
            title={t.stepFund}
            body={wallet?.kind === 'key' ? t.stepFundBodyKey : t.stepFundBody}
            done={steps.fund}
            active={steps.wallet && !steps.fund}
          >
            <button className="primary" onClick={doFund} disabled={!!busy || !steps.wallet}>
              {busy === 'fund' ? t.working : t.stepFundAction}
            </button>
          </Step>
          <Step n={3} title={t.stepTab} body={t.stepTabBody} done={false} active={steps.fund}>
            <button className="primary" onClick={doOpen} disabled={!!busy || !steps.fund}>
              {busy === 'tab' ? t.working : t.stepTabAction(DEPOSIT)}
            </button>
          </Step>
        </ol>
        {error && <p className="banner error">{error}</p>}
        {wallet && <WalletLine wallet={wallet} bal={bal} onForget={doForget} />}
      </section>
    )
  }

  // A passkey wallet is restored asynchronously after a reload; wait for it.
  if (!wallet) {
    if (restoring) return <p className="loading">{t.working}</p>
    return (
      <section className="setup">
        <div className="setup-intro">
          <h1>{t.tagline}</h1>
          <p className="lead">{t.reconnect}</p>
          <div className="step-actions">
            <button className="primary" onClick={doSignIn} disabled={!!busy}>
              {busy === 'wallet' ? t.working : t.signInPasskey}
            </button>
            <button className="link" onClick={doForget}>
              {t.resetWallet}
            </button>
          </div>
          {error && <p className="banner error">{error}</p>}
        </div>
      </section>
    )
  }

  return <TabView key={saved!.channel} info={info} wallet={wallet} saved={saved!} onSettled={onSettled} />
}

async function faucet(address: string) {
  const res = await fetch(`${GATEWAY}/v1/faucet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address }),
  })
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error?.message ?? `Faucet failed (${res.status})`)
}

function Step(props: { n: number; title: string; body: string; done: boolean; active: boolean; children: React.ReactNode }) {
  const t = useT()
  return (
    <li className={`step${props.done ? ' is-done' : ''}${props.active ? ' is-active' : ''}`}>
      <span className="step-n" aria-hidden="true">
        {props.done ? '✓' : props.n}
      </span>
      <div>
        <h2>{props.title}</h2>
        <p>{props.body}</p>
        {props.done ? <span className="step-done">{t.done}</span> : props.children}
      </div>
    </li>
  )
}

function WalletLine({ wallet, bal, onForget }: { wallet: Wallet; bal: Balances | null; onForget: () => void }) {
  const t = useT()
  const href =
    wallet.kind === 'key'
      ? `https://stellar.expert/explorer/testnet/account/${wallet.address}`
      : `https://stellar.expert/explorer/testnet/contract/${wallet.address}`
  return (
    <p className="wallet-line">
      {wallet.kind === 'passkey' ? t.passkeyWallet : t.wallet}{' '}
      <a href={href} target="_blank" rel="noreferrer">
        {short(wallet.address)}
      </a>
      {bal?.exists && (
        <>
          {' '}
          ({Number(bal.tusd ?? 0).toFixed(2)} TUSD{wallet.kind === 'key' ? `, ${Number(bal.xlm).toFixed(1)} XLM` : ''})
        </>
      )}{' '}
      <button className="link" onClick={onForget}>
        {wallet.kind === 'passkey' ? t.signOut : t.resetWallet}
      </button>
    </p>
  )
}

function Settlement({ tab }: { tab: SavedTab }) {
  const t = useT()
  const s = tab.settlement!
  return (
    <div className="settlement" role="status">
      <h2>{t.settled}</h2>
      <dl>
        <div>
          <dt>{t.paidToProvider}</dt>
          <dd>{trimUnits(BigInt(s.paid))} TUSD</dd>
        </div>
        <div>
          <dt>{t.refunded}</dt>
          <dd>{trimUnits(BigInt(s.refunded))} TUSD</dd>
        </div>
      </dl>
      <p className="links">
        {s.closeTx && (
          <a href={explorerTx(s.closeTx)} target="_blank" rel="noreferrer">
            {t.channel} {short(tab.channel)}
          </a>
        )}
        {s.receiptTx && s.receiptId !== undefined && (
          <a href={explorerTx(s.receiptTx)} target="_blank" rel="noreferrer">
            {t.receipt(s.receiptId)}
          </a>
        )}
      </p>
    </div>
  )
}

function TabView(props: { info: ProviderInfo; wallet: Wallet; saved: SavedTab; onSettled: (t: SavedTab) => void }) {
  const { info, wallet, saved } = props
  const t = useT()
  const autoPay = useRef(true)
  const [autoPayOn, setAutoPayOn] = useState(true)
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [meter, setMeter] = useState({ spent: 0n, credited: 0n, tokens: 0, vouchers: 0, lastMs: 0 })
  const [closing, setClosing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const tab = useMemo(
    () =>
      new TrickleTab({
        gatewayUrl: GATEWAY,
        channel: saved.channel,
        commitmentKey: wallet.session,
        rpcUrl: info.rpcUrl,
        store: localStorageStore(),
        autoPay: () => autoPay.current,
      }),
    [saved.channel, wallet.session, info.rpcUrl],
  )

  useEffect(() => {
    tab
      .open()
      .then((s) => setMeter((m) => ({ ...m, spent: BigInt(s.spent), credited: BigInt(s.credited), tokens: s.tokens })))
      .catch((e) => setError(e.message))
  }, [tab])

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [msgs])

  const setAuto = (on: boolean) => {
    autoPay.current = on
    setAutoPayOn(on)
  }

  const send = async (text: string) => {
    if (!text.trim() || streaming) return
    setError(null)
    const history: ChatMessage[] = [...msgs.map(({ role, content }) => ({ role, content })), { role: 'user', content: text }]
    setMsgs([...history.map((m) => m as Msg), { role: 'assistant', content: '' }])
    setInput('')
    setStreaming(true)
    const ac = new AbortController()
    abort.current = ac
    const patchLast = (fn: (m: Msg) => Msg) => setMsgs((all) => [...all.slice(0, -1), fn(all[all.length - 1])])
    try {
      await tab.chat(
        history,
        (e) => {
          if (e.type === 'token') patchLast((m) => ({ ...m, content: m.content + e.text, note: m.note === 'paused' ? undefined : m.note }))
          else if (e.type === 'meter') setMeter((m) => ({ ...m, spent: e.spent, credited: e.credited, tokens: e.tokens }))
          else if (e.type === 'payment') setMeter((m) => ({ ...m, credited: e.credited, vouchers: m.vouchers + 1, lastMs: e.ms }))
          else if (e.type === 'paused') patchLast((m) => ({ ...m, note: 'paused' }))
          else if (e.type === 'resumed') patchLast((m) => ({ ...m, note: undefined }))
          else if (e.type === 'stopped')
            patchLast((m) => ({ ...m, note: e.reason === 'channel_empty' ? 'channel_empty' : 'payment_timeout' }))
        },
        { signal: ac.signal },
      )
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setStreaming(false)
      abort.current = null
    }
  }

  const close = async () => {
    setClosing(true)
    setError(null)
    try {
      abort.current?.abort()
      const s = await tab.close()
      const paid = s.closeTx ? BigInt(s.credited) : 0n
      props.onSettled({
        ...saved,
        settlement: {
          paid: paid.toString(),
          refunded: (BigInt(saved.deposit) - paid).toString(),
          closeTx: s.closeTx,
          receiptId: s.receiptId,
          receiptTx: s.receiptTx,
        },
      })
    } catch (e) {
      setError((e as Error).message)
      setClosing(false)
    }
  }

  const prepaid = meter.credited - meter.spent
  const chunk = BigInt(tab.state?.pricePerToken ?? info.pricePerToken) * BigInt(info.chunkTokens)
  const left = BigInt(saved.deposit) - meter.credited

  return (
    <section className="workspace">
      <div className="chat">
        <div className="messages" ref={listRef} aria-live="polite">
          {msgs.length === 0 && (
            <div className="empty">
              <p>{t.emptyChat}</p>
              <ul className="suggestions">
                {t.suggestions.map((s) => (
                  <li key={s}>
                    <button onClick={() => void send(s)}>{s}</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {msgs.map((m, i) => (
            <div key={i} className={`msg msg-${m.role}`}>
              <p>{m.content || (m.role === 'assistant' && streaming ? '…' : '')}</p>
              {m.note === 'paused' && <p className="note">{t.pausedForPayment}</p>}
              {m.note === 'payment_timeout' && <p className="note stop">{t.stoppedNoPay}</p>}
              {m.note === 'channel_empty' && <p className="note stop">{t.stoppedEmpty}</p>}
            </div>
          ))}
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send(input)
          }}
        >
          <label className="sr-only" htmlFor="prompt">
            {t.chatPlaceholder}
          </label>
          <textarea
            id="prompt"
            rows={2}
            value={input}
            placeholder={t.chatPlaceholder}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send(input)
              }
            }}
          />
          {streaming ? (
            <button type="button" className="secondary" onClick={() => abort.current?.abort()}>
              {t.stop}
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!input.trim() || closing}>
              {t.send}
            </button>
          )}
        </form>
        {error && <p className="banner error">{error}</p>}
      </div>

      <aside className="meter" aria-label={t.meterTitle}>
        <h2>{t.meterTitle}</h2>
        <Odometer value={formatUnits(meter.spent)} unit="TUSD" label={t.meterTitle} />
        <p className="price">{t.price(info.pricePer1kTokens)}</p>

        <dl className="figures">
          <div>
            <dt>{t.tokens}</dt>
            <dd>{meter.tokens.toLocaleString()}</dd>
          </div>
          <div>
            <dt>{t.vouchers}</dt>
            <dd>{meter.vouchers}</dd>
          </div>
        </dl>
        {meter.lastMs > 0 && <p className="fine">{t.lastPayment(meter.lastMs)}</p>}

        <div className="credit" aria-label={t.credit}>
          <div className="credit-bar">
            <span className="credit-prepaid" style={{ width: `${Math.min(100, Number((prepaid * 100n) / (chunk || 1n)))}%` }} />
          </div>
          <p className="fine">
            {t.creditPaid}: {trimUnits(prepaid)} TUSD
          </p>
        </div>

        <label className={`switch${autoPayOn ? ' on' : ''}`}>
          <input type="checkbox" role="switch" checked={autoPayOn} onChange={(e) => setAuto(e.target.checked)} />
          <span className="switch-track" aria-hidden="true">
            <span />
          </span>
          {t.autoPay}
        </label>
        {!autoPayOn && <p className="fine warn">{t.autoPayOff}</p>}

        <dl className="tab-facts">
          <div>
            <dt>{t.deposit}</dt>
            <dd>
              {trimUnits(left, 4)} / {trimUnits(BigInt(saved.deposit), 2)} TUSD
            </dd>
          </div>
          <div>
            <dt>{t.channel}</dt>
            <dd>
              <a href={explorerContract(saved.channel)} target="_blank" rel="noreferrer">
                {short(saved.channel)}
              </a>
            </dd>
          </div>
        </dl>

        <button className="close-tab" onClick={close} disabled={closing || streaming}>
          {closing ? t.closing : t.closeTab}
        </button>
      </aside>
    </section>
  )
}

// ---------------------------------------------------------------- Provider

function ProviderView({ info }: { info: ProviderInfo }) {
  const t = useT()
  const [stats, setStats] = useState<ProviderStats | null>(null)

  useEffect(() => {
    let live = true
    const tick = () =>
      fetch(`${GATEWAY}/v1/provider/stats`)
        .then((r) => r.json())
        .then((s) => live && setStats(s))
        .catch(() => undefined)
    void tick()
    const id = setInterval(tick, 1500)
    return () => {
      live = false
      clearInterval(id)
    }
  }, [])

  return (
    <section className="provider">
      <h1>{t.provTitle}</h1>
      <p className="lead">
        {t.provLead} {info.name}, {info.model}, {t.price(info.pricePer1kTokens)}.
      </p>
      {stats && (
        <>
          <div className="prov-grid">
            <div className="prov-live">
              <h2>{t.earningNow}</h2>
              <Odometer value={formatUnits(BigInt(stats.live.earningRate))} unit={t.perSecond} label={t.earningNow} />
              <dl className="figures">
                <div>
                  <dt>{t.tokensPerSecond}</dt>
                  <dd>{stats.live.tokensPerSecond}</dd>
                </div>
                <div>
                  <dt>{t.openTabs}</dt>
                  <dd>{stats.live.openTabs}</dd>
                </div>
                <div>
                  <dt>{t.servedLive}</dt>
                  <dd>{stats.live.tokensServed.toLocaleString()}</dd>
                </div>
              </dl>
            </div>
            <div className="prov-chain">
              <h2>{t.onChainTitle}</h2>
              <p>{t.onChainBody}</p>
              <dl className="figures">
                <div>
                  <dt>{t.sessions}</dt>
                  <dd>{stats.onChain.sessions}</dd>
                </div>
                <div>
                  <dt>{t.tokens}</dt>
                  <dd>{stats.onChain.tokens.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>{t.earned}</dt>
                  <dd>{trimUnits(BigInt(stats.onChain.amount), 4)}</dd>
                </div>
              </dl>
              <p className="fine">
                <a href={explorerContract(info.receipts)} target="_blank" rel="noreferrer">
                  trickle-receipts {short(info.receipts)}
                </a>
              </p>
            </div>
          </div>

          <h2>{t.tabsTitle}</h2>
          {stats.tabs.length === 0 ? (
            <p className="empty-line">{t.noTabs}</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">{t.colChannel}</th>
                  <th scope="col">{t.colFunder}</th>
                  <th scope="col" className="num">
                    {t.colTokens}
                  </th>
                  <th scope="col" className="num">
                    {t.colSpent}
                  </th>
                  <th scope="col">{t.colStatus}</th>
                </tr>
              </thead>
              <tbody>
                {stats.tabs.map((tab) => (
                  <tr key={tab.channel}>
                    <td>
                      <a href={explorerContract(tab.channel)} target="_blank" rel="noreferrer">
                        {short(tab.channel)}
                      </a>
                    </td>
                    <td>{short(tab.funder)}</td>
                    <td className="num">{tab.tokens.toLocaleString()}</td>
                    <td className="num">{trimUnits(BigInt(tab.spent))}</td>
                    <td>
                      <span className={`status status-${tab.status}`}>{t.status[tab.status]}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h2>{t.receiptsTitle}</h2>
          {stats.receipts.length === 0 ? (
            <p className="empty-line">{t.noReceipts}</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">{t.colFunder}</th>
                  <th scope="col" className="num">
                    {t.colTokens}
                  </th>
                  <th scope="col" className="num">
                    {t.colAmount}
                  </th>
                  <th scope="col">{t.colTx}</th>
                </tr>
              </thead>
              <tbody>
                {stats.receipts.map((r) => (
                  <tr key={`${r.id}-${r.channel}`}>
                    <td>{r.id}</td>
                    <td>{short(r.funder)}</td>
                    <td className="num">{r.tokens.toLocaleString()}</td>
                    <td className="num">{trimUnits(BigInt(r.amount))}</td>
                    <td>
                      {r.tx && (
                        <a href={explorerTx(r.tx)} target="_blank" rel="noreferrer">
                          {short(r.tx)}
                        </a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  )
}

// ---------------------------------------------------------------- Agents

function AgentsView({ info }: { info: ProviderInfo | null }) {
  const t = useT()
  return (
    <section className="agents">
      <h1>{t.agentsTitle}</h1>
      <p className="lead">{t.agentsLead}</p>
      <ul className="rules">
        <li>{t.agentsRule1}</li>
        <li>{t.agentsRule2}</li>
        <li>{t.agentsRule3}</li>
      </ul>
      <p>{t.agentsRun}</p>
      <pre>
        <code>npm run agent -- "Summarise why per-token billing suits agents"</code>
      </pre>
      {info && (
        <p className="fine">
          trickle-vault wasm <code>{info.vaultWasmHash.slice(0, 16)}…</code>
        </p>
      )}
    </section>
  )
}
