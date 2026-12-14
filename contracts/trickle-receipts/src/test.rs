extern crate std;

use channel::{Contract as Channel, ContractClient as ChannelTestClient};
use ed25519_dalek::{Signer, SigningKey};
use soroban_sdk::{
    testutils::Address as _,
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, String,
};

use crate::{Contract, ContractClient, Error, Stats};

struct Setup<'a> {
    env: Env,
    receipts: ContractClient<'a>,
    channel: ChannelTestClient<'a>,
    token: TokenClient<'a>,
    key: SigningKey,
    provider: Address,
    funder: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();

    let key = SigningKey::from_bytes(&[7u8; 32]);
    let pubkey = BytesN::from_array(&env, &key.verifying_key().to_bytes());
    let provider = Address::generate(&env);
    let funder = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token_addr = sac.address();
    StellarAssetClient::new(&env, &token_addr).mint(&funder, &10_000);

    let channel_id = env.register(Channel, (token_addr.clone(), funder.clone(), pubkey, provider.clone(), 1_000i128, 100u32));
    let receipts_id = env.register(Contract, ());

    Setup {
        receipts: ContractClient::new(&env, &receipts_id),
        channel: ChannelTestClient::new(&env, &channel_id),
        token: TokenClient::new(&env, &token_addr),
        env,
        key,
        provider,
        funder,
    }
}

fn sign(s: &Setup, amount: i128) -> BytesN<64> {
    let bytes = s.channel.prepare_commitment(&amount);
    let buf = bytes.to_buffer::<256>();
    let sig = s.key.sign(buf.as_slice());
    BytesN::from_array(&s.env, &sig.to_bytes())
}

fn h(env: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(env, &[b; 32])
}

fn record(s: &Setup, session: u8, tokens: u64, amount: i128) -> u64 {
    s.receipts.record(
        &s.provider,
        &s.channel.address,
        &h(&s.env, session),
        &tokens,
        &amount,
        &String::from_str(&s.env, "mock-1"),
        &h(&s.env, 0xAA),
        &h(&s.env, 0xBB),
    )
}

#[test]
fn records_receipt_backed_by_channel_payout() {
    let s = setup();
    s.channel.close(&400, &sign(&s, 400));
    assert_eq!(s.token.balance(&s.provider), 400);

    let id = record(&s, 1, 2_000, 400);
    assert_eq!(id, 1);
    assert_eq!(s.receipts.count(), 1);

    let r = s.receipts.receipt(&1).unwrap();
    assert_eq!(r.provider, s.provider);
    assert_eq!(r.funder, s.funder);
    assert_eq!(r.tokens, 2_000);
    assert_eq!(r.amount, 400);
    assert_eq!(s.receipts.session(&h(&s.env, 1)), Some(1));
    assert_eq!(s.receipts.channel_recorded(&s.channel.address), 400);
    assert_eq!(s.receipts.provider_stats(&s.provider), Stats { sessions: 1, tokens: 2_000, amount: 400 });
    assert_eq!(s.receipts.funder_stats(&s.funder), Stats { sessions: 1, tokens: 2_000, amount: 400 });
}

#[test]
fn several_sessions_on_one_channel_add_up() {
    let s = setup();
    s.channel.settle(&300, &sign(&s, 300));
    record(&s, 1, 1_000, 300);
    s.channel.settle(&500, &sign(&s, 500));
    record(&s, 2, 700, 200);
    assert_eq!(s.receipts.channel_recorded(&s.channel.address), 500);
    assert_eq!(s.receipts.provider_stats(&s.provider), Stats { sessions: 2, tokens: 1_700, amount: 500 });
}

#[test]
fn rejects_receipt_above_what_was_paid_out() {
    let s = setup();
    s.channel.settle(&300, &sign(&s, 300));
    let res = s.receipts.try_record(
        &s.provider,
        &s.channel.address,
        &h(&s.env, 1),
        &10,
        &301,
        &String::from_str(&s.env, "mock-1"),
        &h(&s.env, 0),
        &h(&s.env, 0),
    );
    assert_eq!(res, Err(Ok(Error::ExceedsWithdrawn)));
}

#[test]
fn rejects_receipt_from_someone_who_is_not_the_recipient() {
    let s = setup();
    s.channel.settle(&300, &sign(&s, 300));
    let stranger = Address::generate(&s.env);
    let res = s.receipts.try_record(
        &stranger,
        &s.channel.address,
        &h(&s.env, 1),
        &10,
        &100,
        &String::from_str(&s.env, "mock-1"),
        &h(&s.env, 0),
        &h(&s.env, 0),
    );
    assert_eq!(res, Err(Ok(Error::NotChannelRecipient)));
}

#[test]
fn rejects_duplicate_session() {
    let s = setup();
    s.channel.settle(&300, &sign(&s, 300));
    record(&s, 1, 10, 100);
    let res = s.receipts.try_record(
        &s.provider,
        &s.channel.address,
        &h(&s.env, 1),
        &10,
        &100,
        &String::from_str(&s.env, "mock-1"),
        &h(&s.env, 0),
        &h(&s.env, 0),
    );
    assert_eq!(res, Err(Ok(Error::DuplicateSession)));
}

#[test]
fn rejects_zero_amount_and_zero_tokens() {
    let s = setup();
    s.channel.settle(&300, &sign(&s, 300));
    let m = String::from_str(&s.env, "mock-1");
    let z = h(&s.env, 0);
    assert_eq!(
        s.receipts.try_record(&s.provider, &s.channel.address, &h(&s.env, 1), &10, &0, &m, &z, &z),
        Err(Ok(Error::InvalidAmount))
    );
    assert_eq!(
        s.receipts.try_record(&s.provider, &s.channel.address, &h(&s.env, 1), &0, &10, &m, &z, &z),
        Err(Ok(Error::InvalidTokens))
    );
}
