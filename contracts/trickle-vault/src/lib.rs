#![no_std]
//! # trickle-vault
//!
//! A budget for an AI agent that buys inference over MPP payment channels.
//!
//! The owner funds the vault and sets the rules: which providers the agent
//! may pay, a daily spending limit and a cap per channel. The agent can then
//! open one-way payment channels on its own, but only within those rules,
//! because the vault itself is the channel's funder:
//!
//! 1. The vault deploys an unmodified one-way-channel contract with itself as
//!    `from`, the agent's ed25519 key as `commitment_key` and an allowlisted
//!    provider as `to`.
//! 2. The vault transfers the deposit into the channel.
//! 3. The agent signs off-chain commitments with its key while it uses the
//!    provider; the provider settles or closes the channel.
//! 4. Whatever the provider does not claim is refunded to the vault, never to
//!    the agent.
//!
//! The agent never holds the funds, so a compromised or misbehaving agent can
//! lose at most one day's limit, and only to providers the owner approved.

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    token::TokenClient,
    vec,
    xdr::ToXdr,
    Address, BytesN, Env, IntoVal, Symbol, Val, Vec,
};

/// The subset of the one-way-channel interface the vault calls.
#[allow(dead_code)]
#[contractclient(name = "ChannelClient")]
pub trait ChannelInterface {
    fn close_start(env: Env);
    fn refund(env: Env);
    fn balance(env: Env) -> i128;
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The provider is not on the owner's allowlist.
    ProviderNotAllowed = 1,
    /// The deposit is above the per-channel cap.
    AboveChannelCap = 2,
    /// The deposit would exceed today's limit.
    AboveDailyLimit = 3,
    /// Amount must be positive.
    InvalidAmount = 4,
    /// The caller is neither the owner nor the agent.
    NotOwnerOrAgent = 5,
    /// The channel was not opened by this vault.
    UnknownChannel = 6,
    /// Limits must be positive and the channel cap cannot exceed the daily limit.
    InvalidLimits = 7,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub channel_wasm: BytesN<32>,
    pub daily_limit: i128,
    pub channel_cap: i128,
    pub refund_waiting_period: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelInfo {
    pub channel: Address,
    pub provider: Address,
    pub amount: i128,
    pub opened_at: u64,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Nonce,
    Allowed(Address),
    Spent(u64),
    Channel(Address),
    Channels,
}

#[contractevent(topics = ["channel_opened"], data_format = "map")]
pub struct ChannelOpened {
    #[topic]
    pub provider: Address,
    pub channel: Address,
    pub amount: i128,
    pub spent_today: i128,
}

#[contractevent(topics = ["provider"], data_format = "single-value")]
pub struct ProviderSet {
    #[topic]
    pub provider: Address,
    pub allowed: bool,
}

#[contractevent(topics = ["limits"], data_format = "map")]
pub struct LimitsSet {
    pub daily_limit: i128,
    pub channel_cap: i128,
}

const DAY_SECONDS: u64 = 86_400;
const DAY_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_LEDGERS;
const TTL_EXTEND: u32 = 120 * DAY_LEDGERS;
/// Only the most recent channels are listed by `channels()`.
const MAX_LISTED: u32 = 50;

#[contract]
pub struct Contract;

#[contractimpl]
impl Contract {
    /// Create a vault. Funds are added by transferring `token` to the vault's address.
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        channel_wasm: BytesN<32>,
        daily_limit: i128,
        channel_cap: i128,
        refund_waiting_period: u32,
    ) -> Result<(), Error> {
        Self::check_limits(daily_limit, channel_cap)?;
        let cfg = Config {
            owner,
            agent,
            token,
            channel_wasm,
            daily_limit,
            channel_cap,
            refund_waiting_period,
        };
        env.storage().instance().set(&DataKey::Config, &cfg);
        Ok(())
    }

    // ----- Owner -----

    /// Add or remove a provider from the allowlist.
    pub fn set_provider(env: Env, provider: Address, allowed: bool) {
        let cfg = Self::config(env.clone());
        cfg.owner.require_auth();
        let key = DataKey::Allowed(provider.clone());
        if allowed {
            env.storage().persistent().set(&key, &true);
            env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);
        } else {
            env.storage().persistent().remove(&key);
        }
        Self::bump(&env);
        ProviderSet { provider, allowed }.publish(&env);
    }

    pub fn set_limits(env: Env, daily_limit: i128, channel_cap: i128) -> Result<(), Error> {
        let mut cfg = Self::config(env.clone());
        cfg.owner.require_auth();
        Self::check_limits(daily_limit, channel_cap)?;
        cfg.daily_limit = daily_limit;
        cfg.channel_cap = channel_cap;
        env.storage().instance().set(&DataKey::Config, &cfg);
        Self::bump(&env);
        LimitsSet {
            daily_limit,
            channel_cap,
        }
        .publish(&env);
        Ok(())
    }

    pub fn set_agent(env: Env, agent: Address) {
        let mut cfg = Self::config(env.clone());
        cfg.owner.require_auth();
        cfg.agent = agent;
        env.storage().instance().set(&DataKey::Config, &cfg);
        Self::bump(&env);
    }

    /// Move funds out of the vault.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let cfg = Self::config(env.clone());
        cfg.owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        TokenClient::new(&env, &cfg.token).transfer(&env.current_contract_address(), &to, &amount);
        Ok(())
    }

    // ----- Agent -----

    /// Open a one-way payment channel to `provider`, funded by the vault.
    ///
    /// `commitment_key` is the ed25519 public key the agent will sign
    /// commitments with. Returns the new channel's address.
    ///
    /// # Auth
    /// - the agent: required.
    pub fn open_channel(env: Env, provider: Address, commitment_key: BytesN<32>, amount: i128) -> Result<Address, Error> {
        let cfg = Self::config(env.clone());
        cfg.agent.require_auth();

        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !Self::is_allowed(env.clone(), provider.clone()) {
            return Err(Error::ProviderNotAllowed);
        }
        if amount > cfg.channel_cap {
            return Err(Error::AboveChannelCap);
        }
        let day = env.ledger().timestamp() / DAY_SECONDS;
        let spent: i128 = env.storage().temporary().get(&DataKey::Spent(day)).unwrap_or(0);
        let spent_today = spent + amount;
        if spent_today > cfg.daily_limit {
            return Err(Error::AboveDailyLimit);
        }
        env.storage().temporary().set(&DataKey::Spent(day), &spent_today);
        env.storage().temporary().extend_ttl(&DataKey::Spent(day), DAY_LEDGERS * 2, DAY_LEDGERS * 2);

        // Deploy the channel with the vault as funder and an empty deposit, so
        // the constructor only needs the vault's own (direct invoker) auth.
        let nonce: u64 = env.storage().instance().get(&DataKey::Nonce).unwrap_or(0);
        env.storage().instance().set(&DataKey::Nonce, &(nonce + 1));
        let salt: BytesN<32> = env.crypto().sha256(&nonce.to_xdr(&env)).into();
        let vault = env.current_contract_address();
        let ctor_args: Vec<Val> =
            (cfg.token.clone(), vault.clone(), commitment_key, provider.clone(), 0i128, cfg.refund_waiting_period).into_val(&env);
        let deployer = env.deployer().with_current_contract(salt);
        let expected = deployer.deployed_address();
        // The channel constructor calls `from.require_auth()`. The vault is the
        // funder, so it pre-authorizes exactly that constructor call.
        env.authorize_as_current_contract(vec![
            &env,
            InvokerContractAuthEntry::Contract(SubContractInvocation {
                context: ContractContext {
                    contract: expected.clone(),
                    fn_name: Symbol::new(&env, "__constructor"),
                    args: ctor_args.clone(),
                },
                sub_invocations: vec![&env],
            }),
        ]);
        let channel = deploy_channel(&deployer, cfg.channel_wasm.clone(), ctor_args);

        // Fund the channel. The channel reads its balance from the token, so a
        // direct transfer is a valid deposit.
        TokenClient::new(&env, &cfg.token).transfer(&vault, &channel, &amount);

        let info = ChannelInfo {
            channel: channel.clone(),
            provider: provider.clone(),
            amount,
            opened_at: env.ledger().timestamp(),
        };
        let key = DataKey::Channel(channel.clone());
        env.storage().persistent().set(&key, &info);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND);

        let mut list: Vec<Address> = env.storage().persistent().get(&DataKey::Channels).unwrap_or(Vec::new(&env));
        list.push_back(channel.clone());
        while list.len() > MAX_LISTED {
            list.pop_front();
        }
        env.storage().persistent().set(&DataKey::Channels, &list);
        env.storage().persistent().extend_ttl(&DataKey::Channels, TTL_THRESHOLD, TTL_EXTEND);
        Self::bump(&env);

        ChannelOpened {
            provider,
            channel: channel.clone(),
            amount,
            spent_today,
        }
        .publish(&env);
        Ok(channel)
    }

    /// Start closing a channel opened by this vault (owner or agent).
    pub fn close_start(env: Env, caller: Address, channel: Address) -> Result<(), Error> {
        Self::owner_or_agent(&env, &caller)?;
        Self::known(&env, &channel)?;
        ChannelClient::new(&env, &channel).close_start();
        Ok(())
    }

    /// Return a channel's remaining balance to the vault once its close is
    /// effective (owner or agent).
    pub fn refund(env: Env, caller: Address, channel: Address) -> Result<(), Error> {
        Self::owner_or_agent(&env, &caller)?;
        Self::known(&env, &channel)?;
        ChannelClient::new(&env, &channel).refund();
        Ok(())
    }

    // ----- Views -----

    pub fn config(env: Env) -> Config {
        env.storage().instance().get(&DataKey::Config).unwrap()
    }

    pub fn is_allowed(env: Env, provider: Address) -> bool {
        env.storage().persistent().get(&DataKey::Allowed(provider)).unwrap_or(false)
    }

    /// Amount committed to channels today (UTC day of the ledger timestamp).
    pub fn spent_today(env: Env) -> i128 {
        let day = env.ledger().timestamp() / DAY_SECONDS;
        env.storage().temporary().get(&DataKey::Spent(day)).unwrap_or(0)
    }

    pub fn remaining_today(env: Env) -> i128 {
        let cfg = Self::config(env.clone());
        (cfg.daily_limit - Self::spent_today(env)).max(0)
    }

    /// Funds currently held by the vault.
    pub fn balance(env: Env) -> i128 {
        let cfg = Self::config(env.clone());
        TokenClient::new(&env, &cfg.token).balance(&env.current_contract_address())
    }

    pub fn channel(env: Env, channel: Address) -> Option<ChannelInfo> {
        env.storage().persistent().get(&DataKey::Channel(channel))
    }

    /// The most recently opened channels, oldest first.
    pub fn channels(env: Env) -> Vec<Address> {
        env.storage().persistent().get(&DataKey::Channels).unwrap_or(Vec::new(&env))
    }

    // ----- Internal -----

    fn check_limits(daily_limit: i128, channel_cap: i128) -> Result<(), Error> {
        if daily_limit <= 0 || channel_cap <= 0 || channel_cap > daily_limit {
            return Err(Error::InvalidLimits);
        }
        Ok(())
    }

    fn owner_or_agent(env: &Env, caller: &Address) -> Result<(), Error> {
        let cfg = Self::config(env.clone());
        if *caller != cfg.owner && *caller != cfg.agent {
            return Err(Error::NotOwnerOrAgent);
        }
        caller.require_auth();
        Ok(())
    }

    fn known(env: &Env, channel: &Address) -> Result<(), Error> {
        if !env.storage().persistent().has(&DataKey::Channel(channel.clone())) {
            return Err(Error::UnknownChannel);
        }
        Ok(())
    }

    fn bump(env: &Env) {
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND);
    }
}

#[cfg(test)]
mod test;

/// `deploy_v2` is marked deprecated in favour of `deploy_contract`, whose
/// executable type is not public in this SDK version.
#[allow(deprecated)]
fn deploy_channel(deployer: &soroban_sdk::deploy::DeployerWithAddress, wasm: BytesN<32>, args: Vec<Val>) -> Address {
    deployer.deploy_v2(wasm, args)
}
