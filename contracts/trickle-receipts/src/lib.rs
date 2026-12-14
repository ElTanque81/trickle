#![no_std]
//! # trickle-receipts
//!
//! On-chain usage receipts for pay-per-token AI sessions.
//!
//! A provider (the recipient of an MPP one-way payment channel) records one
//! receipt per session after it has settled or closed the channel. The
//! contract does not take the provider's word for it: it reads the channel
//! contract and only accepts a receipt when
//!
//! - the provider is the channel's recipient (`to`), and
//! - the total amount receipted for that channel never exceeds what the
//!   channel has actually paid out on-chain (`withdrawn`).
//!
//! So every receipted amount is backed by a real token transfer, and anyone
//! can audit a provider's sessions, tokens served and earnings.

use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    BytesN, Env, String,
};

/// The subset of the one-way-channel interface this contract reads.
#[allow(dead_code)]
#[contractclient(name = "ChannelClient")]
pub trait ChannelInterface {
    fn token(env: Env) -> Address;
    fn from(env: Env) -> Address;
    fn to(env: Env) -> Address;
    fn withdrawn(env: Env) -> i128;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The caller is not the channel's recipient.
    NotChannelRecipient = 1,
    /// The receipt would exceed what the channel has paid out on-chain.
    ExceedsWithdrawn = 2,
    /// Amount must be positive.
    InvalidAmount = 3,
    /// Token count must be positive.
    InvalidTokens = 4,
    /// The session id was already receipted.
    DuplicateSession = 5,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub id: u64,
    pub session: BytesN<32>,
    pub provider: Address,
    pub funder: Address,
    pub channel: Address,
    pub token: Address,
    /// Number of AI tokens served in the session.
    pub tokens: u64,
    /// Amount paid, in the token's base units.
    pub amount: i128,
    pub model: String,
    /// sha256 of the prompt and of the generated output, so a session can be
    /// matched to its content without putting the content on-chain.
    pub prompt_hash: BytesN<32>,
    pub output_hash: BytesN<32>,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Stats {
    pub sessions: u64,
    pub tokens: u64,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Count,
    Receipt(u64),
    Session(BytesN<32>),
    ChannelRecorded(Address),
    Provider(Address),
    Funder(Address),
}

#[contractevent(topics = ["receipt"], data_format = "map")]
pub struct ReceiptRecorded {
    #[topic]
    pub provider: Address,
    #[topic]
    pub funder: Address,
    pub id: u64,
    pub channel: Address,
    pub tokens: u64,
    pub amount: i128,
}

const DAY_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_LEDGERS;
const TTL_EXTEND: u32 = 120 * DAY_LEDGERS;

#[contract]
pub struct Contract;

#[contractimpl]
impl Contract {
    /// Record a receipt for a settled session.
    ///
    /// # Auth
    /// - `provider`: required, and must be the channel's recipient.
    #[allow(clippy::too_many_arguments)]
    pub fn record(
        env: Env,
        provider: Address,
        channel: Address,
        session: BytesN<32>,
        tokens: u64,
        amount: i128,
        model: String,
        prompt_hash: BytesN<32>,
        output_hash: BytesN<32>,
    ) -> Result<u64, Error> {
        provider.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if tokens == 0 {
            return Err(Error::InvalidTokens);
        }
        let store = env.storage().persistent();
        if store.has(&DataKey::Session(session.clone())) {
            return Err(Error::DuplicateSession);
        }

        // Verify against the channel's own on-chain state.
        let ch = ChannelClient::new(&env, &channel);
        if ch.to() != provider {
            return Err(Error::NotChannelRecipient);
        }
        let recorded: i128 = store.get(&DataKey::ChannelRecorded(channel.clone())).unwrap_or(0);
        let new_recorded = recorded + amount;
        if new_recorded > ch.withdrawn() {
            return Err(Error::ExceedsWithdrawn);
        }
        let funder = ch.from();
        let token = ch.token();

        let id: u64 = env.storage().instance().get(&DataKey::Count).unwrap_or(0) + 1;
        let receipt = Receipt {
            id,
            session: session.clone(),
            provider: provider.clone(),
            funder: funder.clone(),
            channel: channel.clone(),
            token,
            tokens,
            amount,
            model,
            prompt_hash,
            output_hash,
            timestamp: env.ledger().timestamp(),
        };

        env.storage().instance().set(&DataKey::Count, &id);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
        Self::put(&env, &DataKey::Receipt(id), &receipt);
        Self::put(&env, &DataKey::Session(session), &id);
        Self::put(&env, &DataKey::ChannelRecorded(channel.clone()), &new_recorded);
        Self::add_stats(&env, DataKey::Provider(provider.clone()), tokens, amount);
        Self::add_stats(&env, DataKey::Funder(funder.clone()), tokens, amount);

        ReceiptRecorded {
            provider,
            funder,
            id,
            channel,
            tokens,
            amount,
        }
        .publish(&env);
        Ok(id)
    }

    /// Number of receipts recorded so far (ids run from 1 to `count`).
    pub fn count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    pub fn receipt(env: Env, id: u64) -> Option<Receipt> {
        env.storage().persistent().get(&DataKey::Receipt(id))
    }

    /// Receipt id for a session, if it was recorded.
    pub fn session(env: Env, session: BytesN<32>) -> Option<u64> {
        env.storage().persistent().get(&DataKey::Session(session))
    }

    /// Total amount receipted for a channel.
    pub fn channel_recorded(env: Env, channel: Address) -> i128 {
        env.storage().persistent().get(&DataKey::ChannelRecorded(channel)).unwrap_or(0)
    }

    pub fn provider_stats(env: Env, provider: Address) -> Stats {
        env.storage().persistent().get(&DataKey::Provider(provider)).unwrap_or_default()
    }

    pub fn funder_stats(env: Env, funder: Address) -> Stats {
        env.storage().persistent().get(&DataKey::Funder(funder)).unwrap_or_default()
    }

    fn put<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey, value: &V) {
        env.storage().persistent().set(key, value);
        env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND);
    }

    fn add_stats(env: &Env, key: DataKey, tokens: u64, amount: i128) {
        let mut s: Stats = env.storage().persistent().get(&key).unwrap_or_default();
        s.sessions += 1;
        s.tokens += tokens;
        s.amount += amount;
        Self::put(env, &key, &s);
    }
}

#[cfg(test)]
mod test;
