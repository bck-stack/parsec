//! What an agent may do: which calls it signs, whom it pays, how much, and through which helpers.

use crate::{leak::release_reward, money::*, state::*, stop::*};
use parsec_types::{
    add_to_window, bump_instance_ttl, bump_persistent_ttl, hash_bytes, spent_in_window,
    AgentPolicy, HiddenLimits, HiddenLimitsClient, SpendWindow,
};
use soroban_sdk::{
    address_payload::AddressPayload, auth::Context, xdr::ToXdr, Address, Bytes, BytesN, Env, Map,
    MuxedAddress, Symbol, TryFromVal, Val, Vec,
};

/// The vault function a delegated (non-PQ) CAP-71 signer may authorize on the vault itself.
pub const AGENT_SPEND_FN: &str = "agent_spend";

/// One spend a delegated CAP-71 signer authorized: `(recipient, token, amount, asset_symbol,
/// direct_transfer)`. `direct_transfer` is true for a direct `SAC.transfer(vault, to, amount)`
/// context, whose `AgentHot` debit `__check_auth` performs itself; `agent_spend` contexts are
/// debited inside `agent_spend`.
pub type DelegatedSpend = (MuxedAddress, Address, i128, Symbol, bool);

/// Reads argument `idx` of an authorized call as `T`, or fails the delegated scope check.
pub fn ctx_arg<T>(env: &Env, args: &Vec<Val>, idx: u32) -> Result<T, TreasuryError>
where
    T: TryFromVal<Env, Val>,
{
    let val = args.get(idx).ok_or(TreasuryError::DelegateNotAuthorized)?;
    T::try_from_val(env, &val).map_err(|_| TreasuryError::DelegateNotAuthorized)
}

/// Validates every authorization context requested from a delegated (non-PQ) signer.
///
/// A delegated agent may authorize exactly two kinds of context:
/// - `agent_spend` on this vault with the vault itself as the `agent` argument;
/// - a direct `transfer(from, to, amount)` on a guardian-registered token (`DataKey::TokenSymbol`)
///   with exactly 3 arguments, `from` equal to this vault and `amount > 0`. This is the bounded
///   smart-account spend that x402 clients produce when they pay straight from the vault.
///
/// `approve`, `transfer_from`, `burn`, transfers from any other address, calls on unregistered
/// contracts, `pq_*` governance calls and contract creation are rejected. Returns one
/// [`DelegatedSpend`] per context so the caller can check each against every delegate's own
/// allowlist and USD limits, and debit `AgentHot` for the direct transfers.
pub fn delegated_spends(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<Vec<DelegatedSpend>, TreasuryError> {
    if auth_contexts.is_empty() {
        return Err(TreasuryError::DelegateNotAuthorized);
    }
    let self_addr = env.current_contract_address();
    let spend_fn = Symbol::new(env, AGENT_SPEND_FN);
    let transfer_fn = Symbol::new(env, SAC_TRANSFER_FN);
    let mut spends: Vec<DelegatedSpend> = Vec::new(env);
    for ctx in auth_contexts.iter() {
        let call = match ctx {
            Context::Contract(call) => call,
            _ => return Err(TreasuryError::DelegateNotAuthorized),
        };
        if call.contract == self_addr && call.fn_name == spend_fn {
            // agent_spend(agent, token, to, amount, asset_symbol)
            let agent: Address = ctx_arg(env, &call.args, 0)?;
            if agent != self_addr {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            let token: Address = ctx_arg(env, &call.args, 1)?;
            let to: MuxedAddress = ctx_arg(env, &call.args, 2)?;
            let amount: i128 = ctx_arg(env, &call.args, 3)?;
            let asset_symbol: Symbol = ctx_arg(env, &call.args, 4)?;
            spends.push_back((to, token, amount, asset_symbol, false));
        } else if call.contract != self_addr && call.fn_name == transfer_fn {
            // Direct token.transfer(from, to, amount): only on a guardian-registered token.
            let registered_symbol: Symbol = env
                .storage()
                .persistent()
                .get(&DataKey::TokenSymbol(call.contract.clone()))
                .ok_or(TreasuryError::DelegateNotAuthorized)?;
            if call.args.len() != 3 {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            let from: Address = ctx_arg(env, &call.args, 0)?;
            if from != self_addr {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            // `to` is an `Address` or a `MuxedAddress` ScVal; both convert to `MuxedAddress`.
            let to: MuxedAddress = ctx_arg(env, &call.args, 1)?;
            let amount: i128 = ctx_arg(env, &call.args, 2)?;
            if amount <= 0 {
                return Err(TreasuryError::InvalidAmount);
            }
            spends.push_back((to, call.contract, amount, registered_symbol, true));
        } else {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
    }
    Ok(spends)
}

/// Hash of one exact payment: who pays, in which token, to which (sub-)account, how much.
pub fn payment_hash(
    env: &Env,
    agent: &Address,
    token: &Address,
    to: &MuxedAddress,
    amount: i128,
) -> BytesN<32> {
    let mut raw = agent.clone().to_xdr(env);
    raw.append(&token.clone().to_xdr(env));
    raw.append(&to.clone().to_xdr(env));
    raw.append(&Bytes::from_array(env, &amount.to_be_bytes()));
    hash_bytes(env, &raw)
}

/// End of the approval behind `key`, if it is still good.
pub fn open_approval(env: &Env, key: &DataKey) -> Option<u64> {
    let (valid_until, given_in): (u64, Epoch) = env.storage().temporary().get(key)?;
    (env.ledger().timestamp() <= valid_until && epoch(env).is_ok_and(|now| now == given_in))
        .then_some(valid_until)
}

/// Uses up the guardian's approval of exactly this payment, if there is one that is still good.
pub fn take_approval(
    env: &Env,
    agent: &Address,
    token: &Address,
    to: &MuxedAddress,
    amount: i128,
) -> bool {
    let key = DataKey::ApprovedPayment(payment_hash(env, agent, token, to, amount));
    let open = open_approval(env, &key).is_some();
    if open {
        env.storage().temporary().remove(&key);
    }
    open
}

/// The policy of an agent that may pay right now.
pub fn live_policy(env: &Env, agent: &Address) -> Result<AgentPolicy, TreasuryError> {
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&DataKey::AgentPolicyKey(agent.clone()))
        .ok_or(TreasuryError::AgentNotFound)?;
    if policy.revoked || env.ledger().timestamp() > policy.expires_at {
        return Err(TreasuryError::AgentRevokedOrExpired);
    }
    Ok(policy)
}

/// The agent whose budget `who` pays from, with its policy, when `who` is a helper. A helper stops
/// together with the agent that hired it.
pub fn employer(env: &Env, who: &Address) -> Result<Option<(Address, AgentPolicy)>, TreasuryError> {
    let hired: Option<Employment> = env
        .storage()
        .persistent()
        .get(&DataKey::HiredBy(who.clone()));
    match hired {
        Some(job) if job == employment(env, &job.agent)? => {
            let policy = live_policy(env, &job.agent)?;
            Ok(Some((job.agent, policy)))
        }
        Some(_) => Err(TreasuryError::AgentRevokedOrExpired),
        None => Ok(None),
    }
}

fn revocations(env: &Env, agent: &Address) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::Revocations(agent.clone()))
        .unwrap_or(0)
}

/// What `agent` can offer a helper at this moment.
pub fn employment(env: &Env, agent: &Address) -> Result<Employment, TreasuryError> {
    Ok(Employment {
        agent: agent.clone(),
        epoch: epoch(env)?,
        revocations: revocations(env, agent),
    })
}

/// The limits that hold for a payment of this agent to `to`, once the recipient is found to be
/// allowed: the public ones of its policy, or what it has shown of the hidden ones. The recipient
/// and the dollars they are compared with come from the payment itself.
pub fn terms_for(
    env: &Env,
    agent: &Address,
    policy: AgentPolicy,
    to: &MuxedAddress,
) -> Result<AgentPolicy, TreasuryError> {
    let HiddenLimits::Yes(contract, root) = &policy.hidden else {
        check_recipient(env, agent, &policy, to)?;
        return Ok(policy);
    };
    let shown = HiddenLimitsClient::new(env, contract)
        .limits(root, to)
        .ok_or(TreasuryError::LimitsNotShown)?;
    Ok(AgentPolicy {
        per_tx_usd_cap_e7: shown.per_payment_usd_e7.into(),
        daily_usd_cap_e7: shown.per_day_usd_e7.into(),
        ..policy
    })
}

/// Is `to` on the agent's list? A sub-account (`M...` or `W...`) of an allowed recipient can belong
/// to somebody else, for example to another customer of the same exchange. So it needs an entry of
/// its own in `PayeeIds`, and once a recipient has such an entry only those sub-accounts are paid.
/// A helper pays only whom the agent that hired it may pay as well, today and not when it was hired.
pub fn check_recipient(
    env: &Env,
    agent: &Address,
    policy: &AgentPolicy,
    to: &MuxedAddress,
) -> Result<(), TreasuryError> {
    let payee = to.address();
    if !policy.allowlist.contains(&payee) {
        return Err(TreasuryError::RecipientNotAllowlisted);
    }
    let ids: Option<Vec<u64>> = env
        .storage()
        .persistent()
        .get(&DataKey::PayeeIds(agent.clone(), payee));
    if let Some((hirer, hirer_policy)) = employer(env, agent)? {
        let mine = ids.is_none_or(|ids| to.id().is_some_and(|id| ids.contains(id)));
        if !mine {
            return Err(TreasuryError::PayeeIdNotAllowed);
        }
        return check_recipient(env, &hirer, &hirer_policy, to);
    }
    match (ids, to.id()) {
        (None, None) => Ok(()),
        (Some(ids), Some(id)) if ids.contains(id) => Ok(()),
        _ => Err(TreasuryError::PayeeIdNotAllowed),
    }
}

pub fn check_velocity(
    env: &Env,
    who: &Address,
    policy: &AgentPolicy,
    now: u64,
) -> Result<(), TreasuryError> {
    if let Some(last_tx) = env
        .storage()
        .persistent()
        .get::<DataKey, u64>(&DataKey::AgentLastTx(who.clone()))
    {
        if now.saturating_sub(last_tx) < policy.min_interval_secs {
            return Err(TreasuryError::VelocityLimitExceeded);
        }
    }
    Ok(())
}

/// Enforces one agent identity's velocity, per-tx and 24-hour USD limits for a spend worth
/// `usd_e7`, then records it in `AgentSpendWindow(who)` and `AgentLastTx(who)`.
///
/// `agent_spend` charges the `agent` argument; the delegated CAP-71 path in `__check_auth`
/// additionally charges every delegate that signed, so each delegate keeps its own independent
/// limits instead of sharing one vault-wide budget. A helper's spend also counts against the agent
/// that hired it, so an agent and all its helpers together never pass that agent's limits.
pub fn charge_agent_limits(
    env: &Env,
    who: &Address,
    policy: &AgentPolicy,
    usd_e7: i128,
    now: u64,
) -> Result<(), TreasuryError> {
    check_velocity(env, who, policy, now)?;
    if usd_e7 > policy.per_tx_usd_cap_e7 {
        return Err(TreasuryError::PerTxCapExceeded);
    }
    let spend_key = DataKey::AgentSpendWindow(who.clone());
    let window: SpendWindow = env
        .storage()
        .persistent()
        .get(&spend_key)
        .unwrap_or_else(|| Map::new(env));
    let spent = spent_in_window(&window, now)
        .checked_add(usd_e7)
        .ok_or(TreasuryError::ArithmeticOverflow)?;
    if spent > policy.daily_usd_cap_e7 {
        return Err(TreasuryError::DailyCapExceeded);
    }
    put_persistent(env, &spend_key, &add_to_window(env, &window, now, usd_e7));
    put_persistent(env, &DataKey::AgentLastTx(who.clone()), &now);
    bump_persistent_ttl(env, &DataKey::AgentPolicyKey(who.clone()));
    if let Some((hirer, hirer_policy)) = employer(env, who)? {
        charge_agent_limits(env, &hirer, &hirer_policy, usd_e7, now)?;
        bump_persistent_ttl(env, &DataKey::HiredBy(who.clone()));
    }
    Ok(())
}

/// Writes an agent's policy and opens its spend records, so the first payment does not carry the
/// rent of new entries.
pub fn put_agent(env: &Env, policy: &AgentPolicy) {
    let agent = policy.agent.clone();
    put_persistent(env, &DataKey::AgentPolicyKey(agent.clone()), policy);
    put_persistent(
        env,
        &DataKey::DelegateSigner(agent.clone()),
        &!policy.revoked,
    );
    let window_key = DataKey::AgentSpendWindow(agent.clone());
    if !env.storage().persistent().has(&window_key) {
        put_persistent(env, &window_key, &SpendWindow::new(env));
        put_persistent(env, &DataKey::AgentLastTx(agent), &0u64);
    }
}

/// From here on only the guardian decides about this agent.
pub fn end_employment(env: &Env, agent: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::HiredBy(agent.clone()));
}

/// Ends every helper this agent hired so far.
pub fn dismiss_helpers(env: &Env, agent: &Address) {
    let next = revocations(env, agent).saturating_add(1);
    put_persistent(env, &DataKey::Revocations(agent.clone()), &next);
}

/// Delegated CAP-71 policy of `__check_auth` (signature `None`): checks every authorization
/// context against the scope rules, the lockdown flag and each signing delegate's registration,
/// expiry, allowlist and USD limits, and debits `AgentHot` for direct `SAC.transfer` contexts.
///
/// `__check_auth` runs the same two phases (reading `env.custom_account().get_delegated_signers()`
/// in between) and then forwards authentication to every delegate with `delegate_auth`. This
/// wrapper is public so tests can run it inside
/// the vault's contract frame and assert the exact `TreasuryError`; an auth failure seen through
/// `require_auth` only surfaces as a generic host auth error. It is not a contract entry point.
pub fn authorize_delegated_contexts(
    env: &Env,
    auth_contexts: &Vec<Context>,
    delegates: &Vec<Address>,
) -> Result<(), TreasuryError> {
    let spends = check_delegated_scope(env, auth_contexts)?;
    enforce_delegate_limits(env, &spends, delegates)
}

/// Policy of `__check_auth` for an agent that signed with its own Ed25519 key. The signature itself
/// is already verified. Public for the same reason as [`authorize_delegated_contexts`].
pub fn authorize_agent_key(
    env: &Env,
    auth_contexts: &Vec<Context>,
    public_key: BytesN<32>,
) -> Result<(), TreasuryError> {
    let agent = Address::from_payload(env, AddressPayload::AccountIdPublicKeyEd25519(public_key));
    let spends = check_delegated_scope(env, auth_contexts)?;
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&DataKey::AgentPolicyKey(agent.clone()))
        .ok_or(TreasuryError::DelegateNotAuthorized)?;
    if !policy.key_signs {
        return Err(TreasuryError::DelegateNotAuthorized);
    }
    enforce_delegate_limits(env, &spends, &Vec::from_array(env, [agent]))
}

/// Phase 1 of the delegated path: scope rules and the lockdown flag. Runs before the delegated
/// signers are read, so an out-of-scope request fails without touching any delegate state.
pub fn check_delegated_scope(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<Vec<DelegatedSpend>, TreasuryError> {
    // A delegated agent may only authorize `agent_spend` on this vault or a bounded direct
    // `transfer(vault, to, amount)` on a guardian-registered token. It can never approve, transfer_from or burn from the vault,
    // call any pq_* entry point, or touch an unregistered contract.
    let spends = delegated_spends(env, auth_contexts)?;
    ensure_not_frozen(env)?;
    Ok(spends)
}

/// Phase 2 of the delegated path: each signing delegate's registration, expiry, allowlist and
/// USD limits, then the `AgentHot` debit of every direct `SAC.transfer`.
pub fn enforce_delegate_limits(
    env: &Env,
    spends: &Vec<DelegatedSpend>,
    delegates: &Vec<Address>,
) -> Result<(), TreasuryError> {
    if delegates.is_empty() {
        return Err(TreasuryError::DelegateNotAuthorized);
    }

    let self_addr = env.current_contract_address();
    let now = env.ledger().timestamp();
    for delegate in delegates.iter() {
        if delegate == self_addr {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let registered: bool = env
            .storage()
            .persistent()
            .get(&DataKey::DelegateSigner(delegate.clone()))
            .unwrap_or(false);
        if !registered {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&DataKey::AgentPolicyKey(delegate.clone()))
            .ok_or(TreasuryError::DelegateNotAuthorized)?;
        if policy.revoked || now > policy.expires_at {
            return Err(TreasuryError::AgentRevokedOrExpired);
        }
    }

    // Recipients come first, for every spend: a payment to a stranger is refused before anything
    // is priced. A payment the guardian approved for this delegate skips the list and the budget,
    // once; what still has to fit a budget is kept as `(spend, terms of the delegate)`.
    let mut to_charge: Vec<(u32, AgentPolicy)> = Vec::new(env);
    for (s, (to, token, amount, _, _)) in (0u32..).zip(spends.iter()) {
        for delegate in delegates.iter() {
            if take_approval(env, &delegate, &token, &to, amount) {
                continue;
            }
            let policy: AgentPolicy = env
                .storage()
                .persistent()
                .get(&DataKey::AgentPolicyKey(delegate.clone()))
                .ok_or(TreasuryError::DelegateNotAuthorized)?;
            to_charge.push_back((s, terms_for(env, &delegate, policy, &to)?));
        }
    }

    // Per-delegate USD limits: every spend is priced once with the guardian-registered
    // symbol, then charged against each signing delegate's own per-tx cap, daily cap and
    // velocity (`AgentSpendWindow(delegate)`, `AgentLastTx(delegate)`). `agent_spend`
    // separately charges the vault-level policy (`agent = vault`), so a delegated
    // `agent_spend` must fit both budgets.
    //
    // Firewall invariant: a direct `SAC.transfer` is debited from `AgentHot` (and
    // `TotalTracked`) right here, before the token contract moves the funds, and fails with
    // `InsufficientBucketBalance` when `AgentHot` is short. `agent_spend` contexts are not
    // debited here because `agent_spend` debits `AgentHot` itself (no double debit).
    for (s, (_, token, amount, asset_symbol, direct_transfer)) in (0u32..).zip(spends.iter()) {
        let usd_e7 = price_spend_usd_e7(env, &token, &asset_symbol, amount)?;
        let mut within_limits = false;
        for (_, terms) in to_charge.iter().filter(|(of, _)| *of == s) {
            within_limits = true;
            charge_agent_limits(env, &terms.agent, &terms, usd_e7, now)?;
        }
        if direct_transfer {
            if within_limits {
                charge_shared_budget(env, usd_e7)?;
            }
            debit_agent_hot(env, &token, amount)?;
        }
    }
    bump_instance_ttl(env);
    Ok(())
}

/// Ends an agent for good, with every helper it hired. Only the owner lets it in again. A reward
/// for its key goes back to `ColdPq`, because a key that opens nothing is not worth a report.
pub fn revoke_agent(env: &Env, agent: &Address) -> Result<(), TreasuryError> {
    let key = DataKey::AgentPolicyKey(agent.clone());
    if let Some(mut policy) = env.storage().persistent().get::<_, AgentPolicy>(&key) {
        policy.revoked = true;
        put_persistent(env, &key, &policy);
    }
    put_persistent(env, &DataKey::DelegateSigner(agent.clone()), &false);
    end_employment(env, agent);
    dismiss_helpers(env, agent);
    release_reward(env, agent)
}
