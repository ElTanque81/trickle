extern crate std;

use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, IntoVal,
};

use crate::{Contract, ContractClient, Error};

mod channel {
    soroban_sdk::contractimport!(file = "../../target/wasm32v1-none/release/channel.wasm");
}

struct Setup<'a> {
    env: Env,
    vault: ContractClient<'a>,
    token: TokenClient<'a>,
    owner: Address,
    agent: Address,
    provider: Address,
    key: SigningKey,
    pubkey: BytesN<32>,
}

const DAILY: i128 = 1_000;
const CAP: i128 = 400;

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_765_000_000);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let provider = Address::generate(&env);
    let key = SigningKey::from_bytes(&[9u8; 32]);
    let pubkey = BytesN::from_array(&env, &key.verifying_key().to_bytes());

    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token_addr = sac.address();
    let wasm = env.deployer().upload_contract_wasm(channel::WASM);

    let vault_id = env.register(Contract, (owner.clone(), agent.clone(), token_addr.clone(), wasm, DAILY, CAP, 10u32));
    StellarAssetClient::new(&env, &token_addr).mint(&vault_id, &5_000);

    let vault = ContractClient::new(&env, &vault_id);
    vault.set_provider(&provider, &true);

    Setup {
        token: TokenClient::new(&env, &token_addr),
        vault,
        env,
        owner,
        agent,
        provider,
        key,
        pubkey,
    }
}

/// Only the agent signs `open_channel`; the vault authorizes the channel
/// constructor and the deposit itself as the direct invoker.
fn open_as_agent(s: &Setup, amount: i128) -> Address {
    s.env.mock_auths(&[MockAuth {
        address: &s.agent,
        invoke: &MockAuthInvoke {
            contract: &s.vault.address,
            fn_name: "open_channel",
            args: (s.provider.clone(), s.pubkey.clone(), amount).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    s.vault.open_channel(&s.provider, &s.pubkey, &amount)
}

#[test]
fn agent_opens_funded_channel_with_only_its_own_signature() {
    let s = setup();
    let ch_addr = open_as_agent(&s, 300);

    let ch = channel::Client::new(&s.env, &ch_addr);
    assert_eq!(ch.from(), s.vault.address);
    assert_eq!(ch.to(), s.provider);
    assert_eq!(ch.balance(), 300);
    assert_eq!(s.token.balance(&s.vault.address), 4_700);
    assert_eq!(s.vault.spent_today(), 300);
    assert_eq!(s.vault.remaining_today(), 700);
    assert_eq!(s.vault.channels().len(), 1);
    assert_eq!(s.vault.channel(&ch_addr).unwrap().amount, 300);
}

#[test]
fn provider_gets_paid_and_leftover_returns_to_vault_not_agent() {
    let s = setup();
    let ch_addr = open_as_agent(&s, 300);
    let ch = channel::Client::new(&s.env, &ch_addr);

    // Agent signs a commitment for 120 off-chain; provider closes with it.
    let bytes = ch.prepare_commitment(&120);
    let sig = s.key.sign(bytes.to_buffer::<256>().as_slice());
    s.env.mock_all_auths();
    ch.close(&120, &BytesN::from_array(&s.env, &sig.to_bytes()));

    assert_eq!(s.token.balance(&s.provider), 120);
    assert_eq!(s.token.balance(&s.agent), 0);
    assert_eq!(s.token.balance(&s.vault.address), 4_880);
}

#[test]
fn rejects_provider_not_on_allowlist() {
    let s = setup();
    let other = Address::generate(&s.env);
    assert_eq!(s.vault.try_open_channel(&other, &s.pubkey, &100), Err(Ok(Error::ProviderNotAllowed)));
}

#[test]
fn enforces_channel_cap_and_daily_limit() {
    let s = setup();
    assert_eq!(s.vault.try_open_channel(&s.provider, &s.pubkey, &(CAP + 1)), Err(Ok(Error::AboveChannelCap)));
    s.vault.open_channel(&s.provider, &s.pubkey, &400);
    s.vault.open_channel(&s.provider, &s.pubkey, &400);
    assert_eq!(s.vault.try_open_channel(&s.provider, &s.pubkey, &201), Err(Ok(Error::AboveDailyLimit)));
    s.vault.open_channel(&s.provider, &s.pubkey, &200);
    assert_eq!(s.vault.remaining_today(), 0);

    // A new day resets the limit.
    s.env.ledger().set_timestamp(1_765_000_000 + 86_400);
    assert_eq!(s.vault.remaining_today(), DAILY);
    s.vault.open_channel(&s.provider, &s.pubkey, &100);
    assert_eq!(s.vault.channels().len(), 4);
}

#[test]
fn removed_provider_cannot_be_paid() {
    let s = setup();
    s.vault.set_provider(&s.provider, &false);
    assert_eq!(s.vault.try_open_channel(&s.provider, &s.pubkey, &100), Err(Ok(Error::ProviderNotAllowed)));
}

#[test]
fn agent_can_reclaim_unused_channel_balance() {
    let s = setup();
    let ch_addr = s.vault.open_channel(&s.provider, &s.pubkey, &300);
    s.vault.close_start(&s.agent, &ch_addr);
    s.env.ledger().with_mut(|l| l.sequence_number += 11);
    s.vault.refund(&s.agent, &ch_addr);
    assert_eq!(s.token.balance(&s.vault.address), 5_000);
}

#[test]
fn strangers_cannot_manage_channels() {
    let s = setup();
    let ch_addr = s.vault.open_channel(&s.provider, &s.pubkey, &300);
    let stranger = Address::generate(&s.env);
    assert_eq!(s.vault.try_close_start(&stranger, &ch_addr), Err(Ok(Error::NotOwnerOrAgent)));
    let unknown = Address::generate(&s.env);
    assert_eq!(s.vault.try_close_start(&s.owner, &unknown), Err(Ok(Error::UnknownChannel)));
}

#[test]
fn owner_controls_limits_and_withdrawals() {
    let s = setup();
    assert_eq!(s.vault.try_set_limits(&100, &200), Err(Ok(Error::InvalidLimits)));
    s.vault.set_limits(&2_000, &1_000);
    assert_eq!(s.vault.config().daily_limit, 2_000);
    s.vault.withdraw(&s.owner, &1_000);
    assert_eq!(s.token.balance(&s.owner), 1_000);
    assert_eq!(s.vault.balance(), 4_000);
}
