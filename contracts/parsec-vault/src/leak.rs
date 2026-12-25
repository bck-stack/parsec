//! A reward for whoever finds an agent's key and says so instead of using it.

use crate::{agents::revoke_agent, events::*, money::*, state::*};
use parsec_types::{
    build_leak_report_message, bump_instance_ttl, spent_in_window, AgentPolicy, Bucket, SpendWindow,
};
use soroban_sdk::{address_payload::AddressPayload, token, Address, BytesN, Env};

const DAY_SECS: u64 = 86_400;

/// Puts a reward back into `ColdPq`, if there is one.
pub fn release_reward(env: &Env, agent: &Address) -> Result<(), TreasuryError> {
    let key = DataKey::LeakRewardFor(agent.clone());
    if let Some(old) = env.storage().persistent().get::<_, LeakReward>(&key) {
        env.storage().persistent().remove(&key);
        credit(env, Bucket::ColdPq, &old.token, old.amount)?;
    }
    Ok(())
}

/// Sets `amount` of `ColdPq` aside. It stays in `TotalTracked`, so nobody can count it as a new
/// deposit. Only a key that signs for the vault itself can be reported.
pub fn set_reward(
    env: &Env,
    agent: &Address,
    token: &Address,
    amount: i128,
) -> Result<(), TreasuryError> {
    if amount < 0 {
        return Err(TreasuryError::InvalidAmount);
    }
    release_reward(env, agent)?;
    if amount == 0 {
        return Ok(());
    }
    let policy: Option<AgentPolicy> = env
        .storage()
        .persistent()
        .get(&DataKey::AgentPolicyKey(agent.clone()));
    if !policy.is_some_and(|p| p.key_signs && !p.revoked) {
        return Err(TreasuryError::NoKeyToReport);
    }
    credit(env, Bucket::ColdPq, token, -amount)?;
    put_persistent(
        env,
        &DataKey::LeakRewardFor(agent.clone()),
        &LeakReward {
            token: token.clone(),
            amount,
        },
    );
    Ok(())
}

/// The part of the reward a report earns now. Whoever spends with the key first and reports it
/// afterwards loses the same share of the reward as of the daily cap. In its last 24 hours the
/// reward runs out together with the key, so nobody is paid for a key that was about to end. When
/// the daily cap is hidden, a report earns nothing after a payment of the last 24 hours.
pub fn earned(env: &Env, policy: &AgentPolicy, amount: i128) -> Result<i128, TreasuryError> {
    let now = env.ledger().timestamp();
    let spent = env
        .storage()
        .persistent()
        .get::<_, SpendWindow>(&DataKey::AgentSpendWindow(policy.agent.clone()))
        .map_or(0, |window| spent_in_window(&window, now));
    let cap = policy.daily_usd_cap_e7;
    let unspent = cap.saturating_sub(spent).max(0);
    if spent > 0 && unspent == 0 {
        return Ok(0);
    }
    let secs = policy.expires_at.saturating_sub(now).min(DAY_SECS) as i128;
    let share = |amount: i128, part: i128, whole: i128| {
        if part >= whole {
            return Ok(amount);
        }
        amount
            .checked_mul(part)
            .map(|v| v / whole)
            .ok_or(TreasuryError::ArithmeticOverflow)
    };
    share(share(amount, unspent, cap)?, secs, DAY_SECS as i128)
}

/// Whoever holds an agent's key signs "this key leaked" with it
/// ([`parsec_types::build_leak_report_message`]). The agent can never pay again, and the reward goes
/// to the address inside the signature. Works during a stop too: the owner has to know which key
/// leaked before opening again.
pub fn report(
    env: &Env,
    agent_key: BytesN<32>,
    finder: Address,
    signature: BytesN<64>,
) -> Result<Option<LeakReward>, TreasuryError> {
    let vault = env.current_contract_address();
    if finder == vault {
        return Err(TreasuryError::InvalidDestination);
    }
    let agent = Address::from_payload(
        env,
        AddressPayload::AccountIdPublicKeyEd25519(agent_key.clone()),
    );
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&DataKey::AgentPolicyKey(agent.clone()))
        .ok_or(TreasuryError::AgentNotFound)?;
    if !policy.key_signs {
        return Err(TreasuryError::DelegateNotAuthorized);
    }
    if policy.revoked || env.ledger().timestamp() > policy.expires_at {
        return Err(TreasuryError::AgentRevokedOrExpired);
    }
    env.crypto().ed25519_verify(
        &agent_key,
        &build_leak_report_message(env, &vault, &finder),
        &signature,
    );

    let reward: Option<LeakReward> = env
        .storage()
        .persistent()
        .get(&DataKey::LeakRewardFor(agent.clone()));
    let paid = match reward {
        None => None,
        Some(LeakReward { token, amount }) => Some(LeakReward {
            amount: earned(env, &policy, amount)?,
            token,
        }),
    };
    // Puts the whole reward back first; what was earned then leaves `ColdPq` like any payment.
    revoke_agent(env, &agent)?;
    if let Some(LeakReward { token, amount }) = paid.as_ref().filter(|r| r.amount > 0) {
        take_out(env, Bucket::ColdPq, token, *amount)?;
        token::Client::new(env, token).transfer(&vault, &finder, amount);
    }
    bump_instance_ttl(env);
    KeyLeakReportedEvent {
        agent,
        finder,
        reward: paid.clone(),
    }
    .publish(env);
    Ok(paid)
}
