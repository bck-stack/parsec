//! The three buckets, the prices of what leaves them, and the allowances that could still empty
//! them.

use crate::{events::*, state::*, stop::next_epoch};
use parsec_types::{
    bump_instance_ttl, bump_persistent_ttl, to_stellar_decimals, Asset, Bucket, PriceGuardClient,
    SplitRule, STELLAR_DECIMALS,
};
use soroban_sdk::{auth::Context, token, Address, Env, Map, Symbol, TryFromVal, Vec};

/// The only token function a delegated CAP-71 signer may authorize, and only on a
/// guardian-registered token with the vault as `from` (bounded direct `SAC.transfer`).
pub const SAC_TRANSFER_FN: &str = "transfer";

/// Token functions that spend this vault's own balance on the PQ path, next to `transfer`.
pub const SAC_APPROVE_FN: &str = "approve";

pub const SAC_BURN_FN: &str = "burn";

/// Live guardian-signed allowances one token may have at a time (bounds the reconcile loop).
pub const MAX_PQ_SPENDERS: u32 = 8;

/// Debits a direct delegated `SAC.transfer` from `AgentHot` and `TotalTracked`.
///
/// The token contract moves the funds after `__check_auth` returns, so this is the only place
/// the vault can account for them. Failing with `InsufficientBucketBalance` when `AgentHot` is
/// short keeps `ColdPq` and `TaxReserve` out of reach of any delegated signer.
pub fn debit_agent_hot(env: &Env, token: &Address, amount: i128) -> Result<(), TreasuryError> {
    take_out(env, Bucket::AgentHot, token, amount)?;
    bump_persistent_ttl(env, &DataKey::TokenSymbol(token.clone()));
    Ok(())
}

/// Books `amount` out of one bucket and out of the vault. The token still has to move.
pub fn take_out(
    env: &Env,
    bucket: Bucket,
    token: &Address,
    amount: i128,
) -> Result<(), TreasuryError> {
    credit(env, bucket, token, -amount)?;
    let total_key = DataKey::TotalTracked(token.clone());
    let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
    put_persistent(
        env,
        &total_key,
        &tracked
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    Ok(())
}

/// Prices `amount` of `token` in USD (e7) with the guardian-registered oracle symbol.
///
/// The symbol is bound to the token contract by the guardian, never by the caller: an agent
/// cannot move USDC while having it priced as XLM (or any other feed).
pub fn price_spend_usd_e7(
    env: &Env,
    token: &Address,
    asset_symbol: &Symbol,
    amount: i128,
) -> Result<i128, TreasuryError> {
    if amount <= 0 {
        return Err(TreasuryError::InvalidAmount);
    }
    let registered_symbol: Symbol = env
        .storage()
        .persistent()
        .get(&DataKey::TokenSymbol(token.clone()))
        .ok_or(TreasuryError::TokenNotRegistered)?;
    if &registered_symbol != asset_symbol {
        return Err(TreasuryError::InvalidAssetSymbol);
    }
    let decimals: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::TokenDecimals(token.clone()))
        .unwrap_or(STELLAR_DECIMALS);
    let amount_e7 =
        to_stellar_decimals(amount, decimals).ok_or(TreasuryError::ArithmeticOverflow)?;
    let price_guard: Address = env.storage().instance().get(&DataKey::PriceGuard).unwrap();
    PriceGuardClient::new(env, &price_guard)
        .try_convert_to_usd_e7(&Asset::Other(registered_symbol), &amount_e7)
        .map_err(|_| TreasuryError::OracleCheckFailed)?
        .map_err(|_| TreasuryError::OracleCheckFailed)
}

/// Credits `amount` to the three treasury buckets and to `SubAccountTotal(muxed_id, token)`.
///
/// When `use_default_split_only` is true, any custom `SubAccount(muxed_id)` split rule is
/// ignored and the conservative vault-wide `DefaultSplit` is applied. Entry points that do not
/// carry the depositor's own authorization (e.g. `reconcile_direct_muxed_deposit`) MUST pass
/// `true` so even the registered reconciler can never route untracked funds through a
/// high-`hot_bps` sub-account rule to inflate the agent-accessible `AgentHot` bucket.
pub fn apply_waterfall_credit(
    env: &Env,
    muxed_id: u64,
    token: &Address,
    amount: i128,
    use_default_split_only: bool,
) -> Result<(i128, i128, i128), TreasuryError> {
    let default_split: SplitRule = env
        .storage()
        .instance()
        .get(&DataKey::DefaultSplit)
        .unwrap();
    let split = if use_default_split_only {
        default_split
    } else {
        match env
            .storage()
            .persistent()
            .get::<DataKey, SubAccountConfig>(&DataKey::SubAccount(muxed_id))
        {
            Some(cfg) if cfg.active => cfg.split,
            _ => default_split,
        }
    };

    let (cold, reserve, hot) = split
        .partition(amount)
        .ok_or(TreasuryError::ArithmeticOverflow)?;

    let cold_key = DataKey::BucketBalance(Bucket::ColdPq, token.clone());
    let reserve_key = DataKey::BucketBalance(Bucket::TaxReserve, token.clone());
    let hot_key = DataKey::BucketBalance(Bucket::AgentHot, token.clone());
    let total_key = DataKey::TotalTracked(token.clone());
    let sub_key = DataKey::SubAccountTotal(muxed_id, token.clone());

    let prev_cold: i128 = env.storage().persistent().get(&cold_key).unwrap_or(0);
    let prev_reserve: i128 = env.storage().persistent().get(&reserve_key).unwrap_or(0);
    let prev_hot: i128 = env.storage().persistent().get(&hot_key).unwrap_or(0);
    let prev_total: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
    let prev_sub: i128 = env.storage().persistent().get(&sub_key).unwrap_or(0);

    put_persistent(
        env,
        &cold_key,
        &prev_cold
            .checked_add(cold)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &reserve_key,
        &prev_reserve
            .checked_add(reserve)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &hot_key,
        &prev_hot
            .checked_add(hot)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &total_key,
        &prev_total
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &sub_key,
        &prev_sub
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );

    DepositSplitEvent {
        muxed_id,
        token: token.clone(),
        amount,
        cold,
        reserve,
        hot,
    }
    .publish(env);
    bump_instance_ttl(env);

    Ok((cold, reserve, hot))
}

/// A PQ-authorized token call that spends this vault's balance.
pub struct PqOutflow {
    token: Address,
    amount: i128,
    /// `approve`: `(spender, expiration_ledger)`. The spender pulls the funds later, without this
    /// vault's `__check_auth`.
    allowance: Option<(Address, u32)>,
}

/// Extracts the outflow of one authorized context, or `None` when it does not spend this
/// vault's balance: `transfer(vault, to, amount)`, `burn(vault, amount)` or
/// `approve(vault, spender, amount, expiration_ledger)` with `amount > 0`.
pub fn pq_outflow(env: &Env, ctx: &Context) -> Result<Option<PqOutflow>, TreasuryError> {
    let call = match ctx {
        Context::Contract(call) => call,
        _ => return Ok(None),
    };
    let self_addr = env.current_contract_address();
    if call.contract == self_addr {
        return Ok(None);
    }
    let argc = call.args.len();
    let (amount_idx, is_approve) = if call.fn_name == Symbol::new(env, SAC_TRANSFER_FN) && argc == 3
    {
        (2, false)
    } else if call.fn_name == Symbol::new(env, SAC_BURN_FN) && argc == 2 {
        (1, false)
    } else if call.fn_name == Symbol::new(env, SAC_APPROVE_FN) && argc == 4 {
        (2, true)
    } else {
        return Ok(None);
    };
    let from = call
        .args
        .get(0)
        .and_then(|val| Address::try_from_val(env, &val).ok());
    if from != Some(self_addr) {
        return Ok(None);
    }
    // The vault's own funds with an unreadable amount: fail closed.
    let amount = call
        .args
        .get(amount_idx)
        .and_then(|val| i128::try_from_val(env, &val).ok())
        .ok_or(TreasuryError::InvalidAmount)?;
    if amount <= 0 {
        return Ok(None);
    }
    let allowance = if is_approve {
        let spender = call
            .args
            .get(1)
            .and_then(|val| Address::try_from_val(env, &val).ok())
            .ok_or(TreasuryError::InvalidDestination)?;
        let expiration_ledger = call
            .args
            .get(3)
            .and_then(|val| u32::try_from_val(env, &val).ok())
            .ok_or(TreasuryError::InvalidAmount)?;
        Some((spender, expiration_ledger))
    } else {
        None
    };
    Ok(Some(PqOutflow {
        token: call.contract.clone(),
        amount,
        allowance,
    }))
}

/// Records a guardian-signed allowance so `reconcile_direct_muxed_deposit` never credits funds a
/// live allowance can still pull. Expired entries are dropped first.
pub fn record_pq_spender(
    env: &Env,
    token: &Address,
    spender: Address,
    expiration_ledger: u32,
) -> Result<(), TreasuryError> {
    let key = DataKey::PqSpenders(token.clone());
    let known: Map<Address, u32> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Map::new(env));
    let now = env.ledger().sequence();
    let mut live: Map<Address, u32> = Map::new(env);
    for (addr, expires) in known.iter() {
        if expires >= now {
            live.set(addr, expires);
        }
    }
    live.set(spender, expiration_ledger);
    if live.len() > MAX_PQ_SPENDERS {
        return Err(TreasuryError::TooManyAllowances);
    }
    put_persistent(env, &key, &live);
    Ok(())
}

/// Funds of `token` that live guardian-signed allowances can still pull out of this vault.
pub fn live_pq_allowances(
    env: &Env,
    token: &Address,
    client: &token::Client,
) -> Result<i128, TreasuryError> {
    let spenders: Map<Address, u32> = env
        .storage()
        .persistent()
        .get(&DataKey::PqSpenders(token.clone()))
        .unwrap_or_else(|| Map::new(env));
    let vault = env.current_contract_address();
    let mut total: i128 = 0;
    for spender in spenders.keys().iter() {
        total = total
            .checked_add(client.allowance(&vault, &spender))
            .ok_or(TreasuryError::ArithmeticOverflow)?;
    }
    Ok(total)
}

/// Debits a PQ-signed outflow from `ColdPq` first, then `AgentHot`, then (only once it is
/// unlocked) `TaxReserve`, and lowers `TotalTracked` by the debited sum. A transfer above every
/// tracked bucket comes from untracked balance and has no bucket to debit.
pub fn debit_pq_outflow(
    env: &Env,
    token: &Address,
    amount: i128,
    reserve_locked: bool,
) -> Result<(), TreasuryError> {
    let mut remaining = amount;
    let mut debited: i128 = 0;
    let mut order: Vec<Bucket> = Vec::new(env);
    order.push_back(Bucket::ColdPq);
    order.push_back(Bucket::AgentHot);
    if !reserve_locked {
        order.push_back(Bucket::TaxReserve);
    }
    for bucket in order.iter() {
        if remaining == 0 {
            break;
        }
        let key = DataKey::BucketBalance(bucket, token.clone());
        let balance: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if balance <= 0 {
            continue;
        }
        let take = if balance < remaining {
            balance
        } else {
            remaining
        };
        put_persistent(
            env,
            &key,
            &balance
                .checked_sub(take)
                .ok_or(TreasuryError::ArithmeticOverflow)?,
        );
        remaining -= take;
        debited = debited
            .checked_add(take)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
    }
    if debited > 0 {
        let total_key = DataKey::TotalTracked(token.clone());
        let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
        let next = tracked
            .checked_sub(debited)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        put_persistent(env, &total_key, &next.max(0));
    }
    Ok(())
}

/// Bucket firewall of the PQ guardian path of `__check_auth`.
///
/// Every context that spends this vault's balance (see [`pq_outflow`]) is charged to the buckets
/// here, before the token moves anything:
/// - before `tax_unlock_timestamp`, with `TaxReserve > 0`, the amount must fit in
///   `ColdPq + AgentHot`, otherwise `TaxReserveLocked` (#16), the same rule as `pq_withdraw`;
/// - an `approve` is charged when it is granted, because the spender's later `transfer_from`
///   never reaches this function. It must be fully covered by spendable buckets, otherwise
///   `InsufficientBucketBalance` (#15), so an allowance signed before a deposit cannot reach the
///   reserve that deposit funds. Once an allowance expires or is revoked, its unused part is
///   untracked balance that `reconcile_direct_muxed_deposit` puts back into the buckets.
pub fn enforce_pq_bucket_firewall(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<(), TreasuryError> {
    let unlock_ts: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TaxUnlockTimestamp)
        .unwrap_or(0);
    let before_unlock = env.ledger().timestamp() < unlock_ts;
    for ctx in auth_contexts.iter() {
        let Some(outflow) = pq_outflow(env, &ctx)? else {
            continue;
        };
        let read = |bucket: Bucket| -> i128 {
            env.storage()
                .persistent()
                .get(&DataKey::BucketBalance(bucket, outflow.token.clone()))
                .unwrap_or(0)
        };
        let reserve = read(Bucket::TaxReserve);
        let reserve_locked = before_unlock && reserve > 0;
        let mut spendable = read(Bucket::ColdPq)
            .checked_add(read(Bucket::AgentHot))
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        if !reserve_locked {
            spendable = spendable
                .checked_add(reserve)
                .ok_or(TreasuryError::ArithmeticOverflow)?;
        }
        if outflow.amount > spendable {
            if reserve_locked {
                return Err(TreasuryError::TaxReserveLocked);
            }
            if outflow.allowance.is_some() {
                return Err(TreasuryError::InsufficientBucketBalance);
            }
        }
        if let Some((spender, expiration_ledger)) = outflow.allowance {
            record_pq_spender(env, &outflow.token, spender, expiration_ledger)?;
        }
        debit_pq_outflow(env, &outflow.token, outflow.amount, reserve_locked)?;
    }
    bump_instance_ttl(env);
    Ok(())
}

/// Makes everything void that was open before a stop: payments the guardian approved but the agent
/// has not made, and allowances that somebody could still pull. What an allowance had left goes
/// back to `ColdPq`. A token that does not answer is skipped, because it must not keep the owner
/// from stopping the vault.
pub fn cancel_pending(env: &Env) {
    let storage = env.storage().instance();
    let epoch = next_epoch(env);

    let vault = env.current_contract_address();
    let mut allowances_ended = 0u32;
    let tokens: Vec<Address> = storage.get(&DataKey::Tokens).unwrap_or(Vec::new(env));
    for token in tokens.iter() {
        let key = DataKey::PqSpenders(token.clone());
        let Some(spenders) = env.storage().persistent().get::<_, Map<Address, u32>>(&key) else {
            continue;
        };
        let client = token::Client::new(env, &token);
        let mut left: Map<Address, u32> = Map::new(env);
        let mut returned: i128 = 0;
        for (spender, expires) in spenders.iter() {
            let open = match client.try_allowance(&vault, &spender) {
                Ok(Ok(open)) => open,
                _ => {
                    left.set(spender, expires);
                    continue;
                }
            };
            if open <= 0 {
                continue;
            }
            match client.try_approve(&vault, &spender, &0, &env.ledger().sequence()) {
                Ok(Ok(())) => {
                    returned = returned.saturating_add(open);
                    allowances_ended += 1;
                }
                _ => left.set(spender, expires),
            }
        }
        if left.is_empty() {
            env.storage().persistent().remove(&key);
        } else {
            put_persistent(env, &key, &left);
        }
        if returned > 0 {
            for key in [
                DataKey::BucketBalance(Bucket::ColdPq, token.clone()),
                DataKey::TotalTracked(token.clone()),
            ] {
                let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
                put_persistent(env, &key, &held.saturating_add(returned));
            }
        }
    }
    bump_instance_ttl(env);
    PendingCancelledEvent {
        epoch,
        allowances_ended,
    }
    .publish(env);
}

pub fn bucket_balances(env: &Env, token: &Address) -> BucketBalances {
    let read = |key: DataKey| env.storage().persistent().get(&key).unwrap_or(0);
    BucketBalances {
        cold_pq: read(DataKey::BucketBalance(Bucket::ColdPq, token.clone())),
        tax_reserve: read(DataKey::BucketBalance(Bucket::TaxReserve, token.clone())),
        agent_hot: read(DataKey::BucketBalance(Bucket::AgentHot, token.clone())),
        total_tracked: read(DataKey::TotalTracked(token.clone())),
    }
}

/// Adds `amount` to one bucket, or takes it away when it is negative.
pub fn credit(
    env: &Env,
    bucket: Bucket,
    token: &Address,
    amount: i128,
) -> Result<(), TreasuryError> {
    let key = DataKey::BucketBalance(bucket, token.clone());
    let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
    let next = held
        .checked_add(amount)
        .ok_or(TreasuryError::ArithmeticOverflow)?;
    if next < 0 {
        return Err(TreasuryError::InsufficientBucketBalance);
    }
    put_persistent(env, &key, &next);
    Ok(())
}
