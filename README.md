<p align="center"><img src="assets/logo.png" width="96" alt="Trickle logo"></p>

<h1 align="center">Trickle</h1>
<p align="center"><b>Pay AI by the token, not the month.</b><br>
A pay-per-token AI gateway on Stellar: every streamed token is paid live over an MPP payment channel, and the stream stops the moment payment stops.</p>

<p align="center">Built for <a href="https://dorahacks.io/hackathon/stellar-hacks-full-orbit/detail">Stellar Hacks: Full Orbit</a> · runs on Stellar testnet (Protocol 30)</p>

<p align="center"><img src="assets/cover.png" alt="Trickle: chat on the left, the rolling payment meter on the right"></p>

---

## What it does

AI is sold by the month but used by the token. Trickle lets people and AI agents pay for inference **token by token, in dollars, on Stellar**:

1. **Sign in with a passkey and open a tab.** The buyer's wallet is a smart account unlocked with Face ID, Touch ID or Windows Hello: no seed phrase, no XLM, the gateway sponsors the fees. One passkey prompt deposits, say, 2 TUSD into a one-way payment channel with the provider.
2. **Chat and watch the meter.** Before each chunk of 16 tokens, the buyer signs a slightly larger *cumulative commitment* (an MPP `channel` voucher). No transaction, about 0.3 s, a fraction of a cent.
3. **Kill switch.** The gateway only streams a chunk it has already been paid for. Stop paying and the stream ends within one chunk.
4. **Close and settle.** The provider cashes the latest voucher on-chain, the rest of the deposit returns to the buyer automatically, and a **receipt** is written to the `trickle-receipts` contract, which verifies it against the channel's own payout.

**Agents get a vault, not a wallet.** `trickle-vault` holds an agent's budget. The owner sets an allowlist of providers, a daily limit and a cap per channel; the agent can open channels on its own, but only within those rules, and unused money flows back to the vault, never to the agent.

| | |
|---|---|
| **Who it is for** | Occasional AI users who don't want a subscription · AI agents that can't hold a card · independent model hosts and GPU resellers who want to be paid as they serve · app developers who want metered AI without building billing |
| **Drop-in** | OpenAI-compatible `/v1/chat/completions`; a built-in mock model needs no API key, and any OpenAI-compatible model (Ollama, LM Studio, vLLM, OpenRouter) plugs in with one env var |
| **Two languages** | The web app is available in English and German |

## Screenshots

| Chat with the live meter | Kill switch: payments off, stream stopped |
|---|---|
| ![Chat with the meter](assets/screenshots/chat-meter.png) | ![Kill switch](assets/screenshots/kill-switch.png) |
| **Settled on-chain, rest refunded** | **Provider dashboard with on-chain receipts** |
| ![Settlement](assets/screenshots/settled.png) | ![Provider dashboard](assets/screenshots/provider-dashboard.png) |

## How it works

```mermaid
sequenceDiagram
    participant B as Buyer (browser or agent)
    participant G as Trickle gateway
    participant S as Stellar testnet
    B->>S: open channel (deposit 2 TUSD)
    B->>G: POST /v1/tabs {channel}
    G->>S: read channel: recipient, token, commitment key
    loop every 16 tokens
        B->>G: POST /credit  (402 challenge)
        B->>G: MPP voucher: signed cumulative amount
        G-->>B: 16 tokens (SSE)
    end
    Note over B,G: no voucher within 5 s → stream stops
    B->>G: POST /close
    G->>S: channel.close(latest voucher) → provider paid, rest refunded
    G->>S: trickle-receipts.record(...) → checked against channel payout
```

Only two transactions per session touch the chain: open and close. Everything in between is off-chain ed25519 signatures that the gateway verifies before it sends the next chunk.

## How to run

Requirements: **Node.js 22.12+**. (Rust is only needed if you want to rebuild or redeploy the contracts.)

```bash
git clone https://github.com/ElTanque81/trickle
cd trickle
npm install
npm run setup   # creates a testnet provider + a TUSD test dollar, writes gateway/.env (~30 s)
npm run demo    # gateway on http://localhost:8787, web app on http://localhost:5173
```

Open **http://localhost:5173**, then: *Create passkey wallet → Get 20 TUSD → Deposit 2 TUSD*, ask a question and watch the meter. (No passkey on this machine? Choose *Use a browser key instead*.) Turn off **Pay as tokens arrive** mid-answer to see the kill switch; **Close tab and settle** to see the on-chain settlement and receipt. The **Provider** page shows live earnings and on-chain receipts.

More ways to try it:

```bash
npm run agent -- "How do agents stay within a budget?"   # agent with an on-chain budget (gateway must be running)
npm run e2e        # full testnet run: open, pay per chunk, kill switch, close, receipt (prints tx links)
npm test           # offline unit tests (gateway)
cargo test         # 42 contract tests (needs Rust)
```

`npm run setup` reuses the shared contracts already deployed on testnet (see below), so nothing needs compiling. Every run of `setup` creates its own provider and its own TUSD issuer, which also powers the local faucet.

### Use a real model

Set these in `gateway/.env` (no secrets are committed):

```bash
MODEL_UPSTREAM=http://localhost:11434/v1   # Ollama; any OpenAI-compatible base URL works
MODEL_NAME=llama3.2
MODEL_API_KEY=                              # only if the upstream needs one
```

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PRICE_PER_1K_TOKENS` | `0.05` | Price in TUSD per 1,000 tokens |
| `CHUNK_TOKENS` | `16` | Tokens paid per voucher |
| `PAYMENT_TIMEOUT_MS` | `5000` | How long the stream waits for a voucher before stopping |
| `MIN_REFUND_WAITING_PERIOD` | `60` | Minimum ledgers a channel must give the provider to settle |
| `IDLE_CLOSE_MS` | `600000` | Idle tabs are closed (and the provider paid) after this |
| `VITE_GATEWAY_URL` | `http://localhost:8787` | Gateway URL for the web app |

## On-chain (Stellar testnet)

| Item | Address / hash |
|---|---|
| `trickle-receipts` contract | [`CDMWAW4XXLWHAY74TLWRIC6XPKPNOC2RJUCDPN3BIWOH2LOJPOEJ4YCP`](https://stellar.expert/explorer/testnet/contract/CDMWAW4XXLWHAY74TLWRIC6XPKPNOC2RJUCDPN3BIWOH2LOJPOEJ4YCP) |
| one-way-channel wasm hash | `fa20901bbf72ffb32f8ffbf366b0b713191708ba93fac2e3127c18e6f7277bc4` |
| `trickle-vault` wasm hash | `3ccbe20cf40cec817baeeb726d8f199f0ffca88aebd33635d309ebec24202e10` |
| Channel factory (sponsored passkey deposits) | [`CBB6OPVX6IW3UCSS63FCN4YFRKHRNWUIUFQ7QMUILMZBOY2ZF3E3F4PL`](https://stellar.expert/explorer/testnet/contract/CBB6OPVX6IW3UCSS63FCN4YFRKHRNWUIUFQ7QMUILMZBOY2ZF3E3F4PL) |
| Passkey smart account (OpenZeppelin stellar-accounts v0.8.0) | wasm `c514d35e…`, WebAuthn verifier `CC7EKIHQ…OM3F` |
| Demo TUSD token (SAC) | [`CCRSLZWOG7A2UEXMTV6WDKATRGTPUXC5C2BWK3RBMP7E7IS2R4PPHXDO`](https://stellar.expert/explorer/testnet/contract/CCRSLZWOG7A2UEXMTV6WDKATRGTPUXC5C2BWK3RBMP7E7IS2R4PPHXDO) |

Example transactions from test runs:

| Step | Transaction |
|---|---|
| Buyer opens a channel (2 TUSD) | [`557d976c…`](https://stellar.expert/explorer/testnet/tx/557d976cfbdf53e64c1dd2205e768fcfda278b29881cda951a60eecc08ef79ba) |
| Provider closes it with the last voucher | [`30dc7156…`](https://stellar.expert/explorer/testnet/tx/30dc7156767ab8ffb61a33e53d527f50c4102782c8b32eab05760991a2e24d20) |
| Receipt #1 recorded and verified | [`8868eb5d…`](https://stellar.expert/explorer/testnet/tx/8868eb5d8532a57f9fd81ab7168f448b991cf0601beb1df07b3201391ed50f65) |
| Owner deploys an agent vault | [`3223a3ad…`](https://stellar.expert/explorer/testnet/tx/3223a3ad6ce27cbe7f61b955139fbc48bba3a178282cf7f73ae6dd0dc4716fb5) |
| Agent opens a channel through its vault | [`0393f312…`](https://stellar.expert/explorer/testnet/tx/0393f312be758f14d53a67e4daaa730badfe153b84dccfff9a898014f5c6c642) |
| Agent's tab settled, leftover back in the vault | [`be12afc8…`](https://stellar.expert/explorer/testnet/tx/be12afc863381d14adf085cbcc44acfcbfce42a3c3523ed6d425a1854f7154e9) |
| Fee-sponsored channel open through the factory | [`08abf33d…`](https://stellar.expert/explorer/testnet/tx/08abf33d35e9cc7d9b2fae9a67ef9a3bb61f1769435cc77a9c2cca6b09e3bd54) |

`npm run e2e` and `npm run agent` print fresh links for every step.

## Project structure

```
contracts/
  channel/            one-way payment channel (vendored, unmodified, Apache-2.0): the MPP channel intent
  channel-factory/    its factory (vendored, unmodified): opens channels for smart-account funders
  trickle-receipts/   receipts verified against the channel's payout; per-provider and per-funder stats
  trickle-vault/      agent budget: provider allowlist, daily limit, channel cap, refunds to the vault
client/               shared TypeScript: open channels, read channel state, TrickleTab (pay-as-you-stream)
gateway/              Hono server: tabs, MPP voucher verification, metered OpenAI-compatible chat, close + receipt
web/                  React app: passkey wallet, rolling meter, kill switch, provider dashboard (EN/DE)
passkey-wallet/       smart-account-kit bundled on its own (SDK 17) → web/public/vendor/passkey-wallet.js
agent/                CLI agent that spends through a vault
scripts/deploy-testnet.sh   rebuilds and redeploys the shared contracts (Rust + stellar CLI)
deployments/testnet.json    addresses used by setup, gateway, web and agent
```

## Design notes

- **Why vouchers per chunk, not per token?** Signing a voucher costs about 0.3 s (the client simulates `prepare_commitment` before signing). Chunks of 16 tokens keep the stream smooth; the client pays one chunk ahead, so the stream rarely waits.
- **Who carries the risk?** The provider never serves a chunk it has not been paid for. The buyer prepays at most two chunks (0.0016 TUSD at the default price); that small prepaid amount is part of the closing voucher.
- **Receipts can't be inflated.** `trickle-receipts.record` reads the channel contract: the caller must be its recipient, and the total receipted per channel can never exceed what the channel actually paid out.
- **The vault funds channels itself.** It deploys the unmodified channel contract with itself as funder and pre-authorizes exactly that constructor call, so the agent's single signature is enough and the agent never holds the money.
- **Passkey + session key.** The passkey (smart account) approves the deposit once; a session key kept in the browser signs the per-chunk commitments. That key can only spend what is already in the channel, never the wallet balance. Refunds go back to the smart account.
- **Sponsored fees with a narrow relay.** `POST /v1/relay` speaks smart-account-kit's relayer protocol but only pays for two things: deploying a smart account with the approved wasm, and `channel_factory.open` calls that pay this provider.
- **The buyer's baseline is local.** The MPP client never trusts the server's cumulative amount; the web app keeps the signed baseline in `localStorage`.

## Honest status and limitations

- **Testnet only.** The one-way-channel contract and the Stellar smart-account kits have not been audited. Don't use real funds.
- **Passkeys were tested in Chrome with a virtual WebAuthn authenticator** (the full flow: create, fund, deposit, chat, settle). The passkey bundle is committed as `web/public/vendor/passkey-wallet.js`; rebuild it with `npm run build:passkey`.
- **TUSD is a test dollar** issued by the setup script so judges can get funds instantly. The gateway accepts any SEP-41 token (`TOKEN_CONTRACT`), including testnet USDC.
- **The browser-key fallback is a keypair in `localStorage`.** Fine for a testnet demo, not for real money; the default passkey wallet keeps no secret but the per-channel session key.
- **Token counts come from the gateway.** The buyer sees every token it pays for, and receipts make each session auditable, but the count itself is the provider's meter.
- **The mock model** returns canned answers; it exists so the payment flow can be judged without an API key. Point `MODEL_UPSTREAM` at a real model for real answers.
- **Gateway state is in memory.** A gateway restart forgets open tabs (the channels and vouchers on-chain are unaffected); production needs a persistent store with atomic updates, as the MPP SDK notes.
- **JS SDK version.** The hackathon resources suggest JS SDK 17.x; Trickle pins `@stellar/stellar-sdk` 16.4.1 because `@stellar/mpp` 0.7.1 is built on the classic XDR API that 17.x replaced. 16.4.1 reads Protocol 30 ledgers correctly.

## Built with

Stellar testnet (Protocol 30) · Soroban Rust SDK 30 · Stellar CLI 30.0.1 · `@stellar/mpp` (MPP channel intent) · `mppx` · `@stellar/stellar-sdk` · `smart-account-kit` (OpenZeppelin smart accounts, passkeys) · Hono · React + Vite

## License

MIT for Trickle's code. `contracts/channel` is Apache-2.0 (see its `VENDORED.md`).
