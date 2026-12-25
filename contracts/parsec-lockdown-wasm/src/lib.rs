#![no_std]

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes, spent_in_window,
    verify_pq_commitment_and_sig, AgentPolicy, Bucket, PqKeyCommitment, PqSignaturePayload,
    SpendWindow,
};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    token,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Map, MuxedAddress, Symbol, TryFromVal, Val, Vec,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Guardian,
    PqNonce,
    PriceGuard,
    FleetManager,
    LockedDown,
    TaxUnlockTimestamp,
    DefaultSplit,
    SubAccount(u64),
    SubAccountTotal(u64, Address),
    BucketBalance(Bucket, Address),
    TotalTracked(Address),
    AgentPolicyKey(Address),
    AgentSpendWindow(Address),
    AgentLastTx(Address),
    DelegateSigner(Address),
    ReconciledTx(BytesN<32>),
    TokenSymbol(Address),
    Reconciler,
    /// Spenders the guardian approved on a token, with each allowance's expiration ledger.
    PqSpenders(Address),
    /// Every registered token, so a stop can end what is pending in each of them.
    Tokens,
    /// Counts the times pending payments were cancelled. Part of the hash of an approved payment.
    ApprovalEpoch,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BucketBalances {
    pub cold_pq: i128,
    pub tax_reserve: i128,
    pub agent_hot: i128,
    pub total_tracked: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum LockdownError {
    FleetEmergencyLockdown = 100,
    InvalidAmount = 2,
    InvalidNonce = 4,
    PqAuthFailed = 5,
    InsufficientBucketBalance = 15,
    TaxReserveLocked = 16,
    ArithmeticOverflow = 19,
    TooManyAllowances = 23,
}

/// Same event as `parsec-treasury::GuardianRotatedEvent`, so indexers see one shape.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianRotatedEvent {
    pub new_pk_hash: BytesN<32>,
    pub nonce: u64,
}

/// Emitted when the guardian revokes an agent while the fleet is locked down.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRevokedEvent {
    #[topic]
    pub agent: Address,
    pub nonce: u64,
}

/// Same event as `parsec-treasury`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingCancelledEvent {
    pub epoch: u64,
    /// Allowances that could still have pulled money, now ended.
    pub allowances_ended: u32,
}

#[contract]
pub struct ParsecLockdownVault;

fn put_persistent<V>(env: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    env.storage().persistent().set(key, val);
    bump_persistent_ttl(env, key);
}

fn bucket_balance(env: &Env, bucket: Bucket, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::BucketBalance(bucket, token.clone()))
        .unwrap_or(0)
}

/// Same bound as `parsec-treasury`.
const MAX_PQ_SPENDERS: u32 = 8;

/// Records a guardian-signed allowance so `reconcile_direct_muxed_deposit` never credits funds a
/// live allowance can still pull. Expired entries are dropped first.
fn record_pq_spender(
    env: &Env,
    token: &Address,
    spender: Address,
    expiration_ledger: u32,
) -> Result<(), LockdownError> {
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
        return Err(LockdownError::TooManyAllowances);
    }
    put_persistent(env, &key, &live);
    Ok(())
}

/// Same as in `parsec-treasury`: approved payments and unused allowances of before the freeze end
/// here, and what an allowance had left goes back to `ColdPq`.
fn cancel_pending(env: &Env) {
    let storage = env.storage().instance();
    let epoch: u64 = storage
        .get(&DataKey::ApprovalEpoch)
        .unwrap_or(0u64)
        .saturating_add(1);
    storage.set(&DataKey::ApprovalEpoch, &epoch);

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

/// Mirror of `parsec-treasury`'s PQ bucket firewall, so a vault swapped to the lockdown image
/// keeps the TaxReserve timelock and bucket accounting on its `__check_auth` PQ path: every
/// PQ-signed `transfer`, `burn` or `approve` of this vault's balance is debited `ColdPq` first,
/// then `AgentHot`, then the unlocked `TaxReserve`. Before `tax_unlock_timestamp` it must fit in
/// `ColdPq + AgentHot`, and an `approve` must always be covered by spendable buckets.
fn enforce_pq_bucket_firewall(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<(), LockdownError> {
    let self_addr = env.current_contract_address();
    let unlock_ts: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TaxUnlockTimestamp)
        .unwrap_or(0);
    let before_unlock = env.ledger().timestamp() < unlock_ts;
    let transfer_fn = Symbol::new(env, "transfer");
    let burn_fn = Symbol::new(env, "burn");
    let approve_fn = Symbol::new(env, "approve");
    for ctx in auth_contexts.iter() {
        let call = match ctx {
            Context::Contract(call) => call,
            _ => continue,
        };
        if call.contract == self_addr {
            continue;
        }
        let token = call.contract.clone();
        let argc = call.args.len();
        let (amount_idx, allowance) = if call.fn_name == transfer_fn && argc == 3 {
            (2, false)
        } else if call.fn_name == burn_fn && argc == 2 {
            (1, false)
        } else if call.fn_name == approve_fn && argc == 4 {
            (2, true)
        } else {
            continue;
        };
        let from = call
            .args
            .get(0)
            .and_then(|val| Address::try_from_val(env, &val).ok());
        if from.as_ref() != Some(&self_addr) {
            continue;
        }
        let amount = call
            .args
            .get(amount_idx)
            .and_then(|val| i128::try_from_val(env, &val).ok())
            .ok_or(LockdownError::InvalidAmount)?;
        if amount <= 0 {
            continue;
        }
        let reserve = bucket_balance(env, Bucket::TaxReserve, &token);
        let reserve_locked = before_unlock && reserve > 0;
        let mut spendable = bucket_balance(env, Bucket::ColdPq, &token)
            .checked_add(bucket_balance(env, Bucket::AgentHot, &token))
            .ok_or(LockdownError::ArithmeticOverflow)?;
        if !reserve_locked {
            spendable = spendable
                .checked_add(reserve)
                .ok_or(LockdownError::ArithmeticOverflow)?;
        }
        if amount > spendable {
            if reserve_locked {
                return Err(LockdownError::TaxReserveLocked);
            }
            if allowance {
                return Err(LockdownError::InsufficientBucketBalance);
            }
        }
        if allowance {
            let spender = call
                .args
                .get(1)
                .and_then(|val| Address::try_from_val(env, &val).ok())
                .ok_or(LockdownError::InvalidAmount)?;
            let expiration_ledger = call
                .args
                .get(3)
                .and_then(|val| u32::try_from_val(env, &val).ok())
                .ok_or(LockdownError::InvalidAmount)?;
            record_pq_spender(env, &token, spender, expiration_ledger)?;
        }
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
            let balance = bucket_balance(env, bucket, &token);
            if balance <= 0 {
                continue;
            }
            let take = balance.min(remaining);
            put_persistent(
                env,
                &DataKey::BucketBalance(bucket, token.clone()),
                &(balance - take),
            );
            remaining -= take;
            debited += take;
        }
        if debited > 0 {
            let tracked: i128 = env
                .storage()
                .persistent()
                .get(&DataKey::TotalTracked(token.clone()))
                .unwrap_or(0);
            put_persistent(
                env,
                &DataKey::TotalTracked(token.clone()),
                &tracked.saturating_sub(debited).max(0),
            );
        }
    }
    Ok(())
}

fn verify_and_advance_pq_nonce(
    env: &Env,
    action_tag: &[u8],
    nonce: u64,
    payload_hash: &BytesN<32>,
    pq_sig: &PqSignaturePayload,
) -> Result<(), LockdownError> {
    let current_nonce: u64 = env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0);
    if nonce != current_nonce {
        return Err(LockdownError::InvalidNonce);
    }
    let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
    let tag_bytes = Bytes::from_slice(env, action_tag);
    let msg = build_pq_action_message(
        env,
        &env.current_contract_address(),
        &tag_bytes,
        nonce,
        payload_hash,
    );
    verify_pq_commitment_and_sig(env, &guardian, &msg, pq_sig)
        .map_err(|_| LockdownError::PqAuthFailed)?;
    let next_nonce = current_nonce
        .checked_add(1)
        .ok_or(LockdownError::ArithmeticOverflow)?;
    env.storage().instance().set(&DataKey::PqNonce, &next_nonce);
    bump_instance_ttl(env);
    Ok(())
}

#[contractimpl]
impl ParsecLockdownVault {
    pub fn is_lockdown_image(_env: Env) -> bool {
        true
    }

    pub fn is_frozen(_env: Env) -> bool {
        true
    }

    /// Anybody may ask for it, because it can only take away.
    pub fn cancel_pending(env: Env) {
        cancel_pending(&env);
    }

    pub fn deposit_muxed(
        _env: Env,
        _from: Address,
        _to: MuxedAddress,
        _token: Address,
        _amount: i128,
    ) -> Result<(), LockdownError> {
        Err(LockdownError::FleetEmergencyLockdown)
    }

    pub fn reconcile_direct_muxed_deposit(
        _env: Env,
        _muxed_id: u64,
        _token: Address,
        _amount: i128,
        _tx_ref: BytesN<32>,
    ) -> Result<(), LockdownError> {
        Err(LockdownError::FleetEmergencyLockdown)
    }

    /// Granting or widening an agent policy stays blocked during a fleet lockdown. To revoke a
    /// compromised agent, use [`Self::pq_revoke_agent`], which works while locked down.
    pub fn pq_set_agent_policy(
        _env: Env,
        _policy: AgentPolicy,
        _nonce: u64,
        _pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        Err(LockdownError::FleetEmergencyLockdown)
    }

    /// Emergency revocation during a fleet lockdown. Same tag (`rev_agent`), payload
    /// (`sha256(agent XDR)`) and `PqNonce` as `parsec-treasury::pq_revoke_agent`: sets
    /// `policy.revoked = true` and `DelegateSigner(agent) = false`, so the leaked agent key is
    /// already dead (`AgentRevokedOrExpired`) the moment the fleet is restored.
    pub fn pq_revoke_agent(
        env: Env,
        agent: Address,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        let payload_hash = hash_bytes(&env, &agent.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"rev_agent", nonce, &payload_hash, &pq_sig)?;
        let policy_key = DataKey::AgentPolicyKey(agent.clone());
        if let Some(mut policy) = env
            .storage()
            .persistent()
            .get::<DataKey, AgentPolicy>(&policy_key)
        {
            policy.revoked = true;
            put_persistent(&env, &policy_key, &policy);
        }
        put_persistent(&env, &DataKey::DelegateSigner(agent.clone()), &false);
        AgentRevokedEvent { agent, nonce }.publish(&env);
        Ok(())
    }

    /// Guardian rotation during a fleet lockdown. Same tag (`rot_guard`), payload
    /// (`sha256(new_guardian XDR)`) and `PqNonce` as `parsec-treasury::pq_rotate_guardian`.
    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        let payload_hash = hash_bytes(&env, &new_guardian.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"rot_guard", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Guardian, &new_guardian);
        GuardianRotatedEvent {
            new_pk_hash: new_guardian.pk_hash,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn agent_spend(
        _env: Env,
        _agent: Address,
        _token: Address,
        _to: MuxedAddress,
        _amount: i128,
        _asset_symbol: Symbol,
    ) -> Result<i128, LockdownError> {
        Err(LockdownError::FleetEmergencyLockdown)
    }

    pub fn pq_withdraw(
        env: Env,
        to: MuxedAddress,
        token: Address,
        bucket: Bucket,
        amount: i128,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        if amount <= 0 {
            return Err(LockdownError::InvalidAmount);
        }
        if bucket == Bucket::TaxReserve {
            let unlock_ts: u64 = env
                .storage()
                .instance()
                .get(&DataKey::TaxUnlockTimestamp)
                .unwrap_or(0);
            if env.ledger().timestamp() < unlock_ts {
                return Err(LockdownError::TaxReserveLocked);
            }
        }

        let mut raw = to.clone().to_xdr(&env);
        raw.append(&token.clone().to_xdr(&env));
        raw.append(&bucket.to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &amount.to_be_bytes()));
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_pq_nonce(&env, b"withdraw", nonce, &payload_hash, &pq_sig)?;

        let bucket_key = DataKey::BucketBalance(bucket, token.clone());
        let bucket_bal: i128 = env.storage().persistent().get(&bucket_key).unwrap_or(0);
        if bucket_bal < amount {
            return Err(LockdownError::InsufficientBucketBalance);
        }
        let total_key = DataKey::TotalTracked(token.clone());
        let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);

        env.storage().persistent().set(
            &bucket_key,
            &bucket_bal
                .checked_sub(amount)
                .ok_or(LockdownError::ArithmeticOverflow)?,
        );
        env.storage().persistent().set(
            &total_key,
            &tracked
                .checked_sub(amount)
                .ok_or(LockdownError::ArithmeticOverflow)?,
        );
        bump_persistent_ttl(&env, &bucket_key);
        bump_persistent_ttl(&env, &total_key);

        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Ok(())
    }

    pub fn pq_detach_from_fleet(
        env: Env,
        pinned_wasm_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_array(&env, &pinned_wasm_hash.to_array()));
        verify_and_advance_pq_nonce(&env, b"detach", nonce, &payload_hash, &pq_sig)?;
        env.deployer()
            .update_current_contract(soroban_sdk::ContractExecutable::Wasm(pinned_wasm_hash));
        Ok(())
    }

    pub fn get_guardian(env: Env) -> PqKeyCommitment {
        env.storage().instance().get(&DataKey::Guardian).unwrap()
    }

    pub fn get_nonce(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0)
    }

    pub fn get_bucket_balances(env: Env, token: Address) -> BucketBalances {
        BucketBalances {
            cold_pq: env
                .storage()
                .persistent()
                .get(&DataKey::BucketBalance(Bucket::ColdPq, token.clone()))
                .unwrap_or(0),
            tax_reserve: env
                .storage()
                .persistent()
                .get(&DataKey::BucketBalance(Bucket::TaxReserve, token.clone()))
                .unwrap_or(0),
            agent_hot: env
                .storage()
                .persistent()
                .get(&DataKey::BucketBalance(Bucket::AgentHot, token.clone()))
                .unwrap_or(0),
            total_tracked: env
                .storage()
                .persistent()
                .get(&DataKey::TotalTracked(token))
                .unwrap_or(0),
        }
    }

    // Read-only views with the same signatures as `parsec-treasury`, so dashboards, guard
    // checks and visitors keep reading policies, sub-account totals and token bindings while the
    // fleet is locked down. None of them can move funds.

    pub fn get_subaccount_total(env: Env, muxed_id: u64, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::SubAccountTotal(muxed_id, token))
            .unwrap_or(0)
    }

    pub fn get_agent_policy(env: Env, agent: Address) -> Option<AgentPolicy> {
        env.storage()
            .persistent()
            .get(&DataKey::AgentPolicyKey(agent))
    }

    pub fn get_agent_daily_spend(env: Env, agent: Address) -> i128 {
        env.storage()
            .persistent()
            .get::<DataKey, SpendWindow>(&DataKey::AgentSpendWindow(agent))
            .map_or(0, |window| {
                spent_in_window(&window, env.ledger().timestamp())
            })
    }

    pub fn get_token_symbol(env: Env, token: Address) -> Option<Symbol> {
        env.storage().persistent().get(&DataKey::TokenSymbol(token))
    }

    pub fn get_reconciler(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Reconciler)
    }
}

#[contractimpl]
impl CustomAccountInterface for ParsecLockdownVault {
    /// Same shapes as in the vault; while the fleet is frozen only the ML-DSA guardian map counts.
    type Signature = Val;
    type Error = LockdownError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Val,
        auth_contexts: Vec<Context>,
    ) -> Result<(), LockdownError> {
        if Map::<Val, Val>::try_from_val(&env, &signatures).is_err() {
            return Err(LockdownError::FleetEmergencyLockdown);
        }
        let pq_sig = PqSignaturePayload::try_from_val(&env, &signatures)
            .map_err(|_| LockdownError::PqAuthFailed)?;
        let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
        let msg = Bytes::from_array(&env, &signature_payload.to_array());
        verify_pq_commitment_and_sig(&env, &guardian, &msg, &pq_sig)
            .map_err(|_| LockdownError::PqAuthFailed)?;
        enforce_pq_bucket_firewall(&env, &auth_contexts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{ExpandedSigningKey, MlDsa65};
    use parsec_types::{add_to_window, compute_pk_hash, PqParamSet, SplitRule};
    use soroban_sdk::{
        symbol_short,
        testutils::{Address as _, Ledger as _},
        token::{Client as TokenClient, StellarAssetClient},
        IntoVal,
    };

    fn sign_65(env: &Env, seed: [u8; 32], msg: &Bytes) -> (PqKeyCommitment, PqSignaturePayload) {
        let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
        let mut buf = [0u8; 512];
        let len = msg.len() as usize;
        msg.copy_into_slice(&mut buf[..len]);
        let sig_raw = sk
            .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
            .unwrap();
        let pk = Bytes::from_array(env, &sk.verifying_key().encode().into());
        (
            PqKeyCommitment {
                param_set: PqParamSet::MlDsa65,
                pk_hash: compute_pk_hash(env, &pk),
            },
            PqSignaturePayload {
                public_key: pk,
                signature: Bytes::from_array(env, &sig_raw.encode().into()),
            },
        )
    }

    #[test]
    fn test_lockdown_wasm_blocks_agent_and_deposits_allows_pq_withdraw() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000_000);

        let token_admin_addr = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin_addr);
        let token_id = sac.address();
        let token = TokenClient::new(&env, &token_id);
        let token_admin = StellarAssetClient::new(&env, &token_id);

        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        assert!(client.is_lockdown_image());

        let seed = [7u8; 32];
        let (guardian, _) = sign_65(&env, seed, &Bytes::from_slice(&env, b"init"));

        // Seed storage with the exact DataKey layout as ParsecTreasury
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage().instance().set(&DataKey::PqNonce, &0u64);
            env.storage()
                .instance()
                .set(&DataKey::TaxUnlockTimestamp, &1_005_000u64);
            env.storage().instance().set(
                &DataKey::DefaultSplit,
                &SplitRule {
                    cold_bps: 7000,
                    reserve_bps: 2000,
                    hot_bps: 1000,
                },
            );
            env.storage().persistent().set(
                &DataKey::BucketBalance(Bucket::ColdPq, token_id.clone()),
                &70_000i128,
            );
            env.storage().persistent().set(
                &DataKey::BucketBalance(Bucket::TaxReserve, token_id.clone()),
                &20_000i128,
            );
            env.storage()
                .persistent()
                .set(&DataKey::TotalTracked(token_id.clone()), &90_000i128);
        });
        token_admin.mint(&id, &90_000);

        let agent = Address::generate(&env);
        let rcpt = Address::generate(&env);
        let to_w = MuxedAddress::from(rcpt.clone());

        assert_eq!(
            client.try_agent_spend(&agent, &token_id, &to_w, &1000, &symbol_short!("XLM")),
            Err(Ok(LockdownError::FleetEmergencyLockdown))
        );
        assert_eq!(
            client.try_deposit_muxed(&agent, &to_w, &token_id, &1000),
            Err(Ok(LockdownError::FleetEmergencyLockdown))
        );
        assert_eq!(
            client.try_reconcile_direct_muxed_deposit(
                &1,
                &token_id,
                &1000,
                &BytesN::from_array(&env, &[1; 32])
            ),
            Err(Ok(LockdownError::FleetEmergencyLockdown))
        );

        // __check_auth rejects None (delegated/classical)
        let none_sig: Option<PqSignaturePayload> = None;
        let auth_res = env.try_invoke_contract_check_auth::<LockdownError>(
            &id,
            &BytesN::from_array(&env, &[0x11; 32]),
            none_sig.into_val(&env),
            &Vec::new(&env),
        );
        assert_eq!(auth_res, Err(Ok(LockdownError::FleetEmergencyLockdown)));

        // An agent's own key signature (a list) meets the same answer.
        let key_sig = parsec_types::KeySignature {
            public_key: BytesN::from_array(&env, &[0x22; 32]),
            signature: BytesN::from_array(&env, &[0x33; 64]),
        };
        let auth_res = env.try_invoke_contract_check_auth::<LockdownError>(
            &id,
            &BytesN::from_array(&env, &[0x11; 32]),
            Vec::from_array(&env, [key_sig]).into_val(&env),
            &Vec::new(&env),
        );
        assert_eq!(auth_res, Err(Ok(LockdownError::FleetEmergencyLockdown)));

        // __check_auth accepts ML-DSA-65
        let (_, pq_sig_auth) = sign_65(&env, seed, &Bytes::from_array(&env, &[0x11; 32]));
        let some_sig: Option<PqSignaturePayload> = Some(pq_sig_auth);
        assert!(env
            .try_invoke_contract_check_auth::<LockdownError>(
                &id,
                &BytesN::from_array(&env, &[0x11; 32]),
                some_sig.into_val(&env),
                &Vec::new(&env),
            )
            .is_ok());

        // Sovereign pq_withdraw works!
        let mut raw = to_w.clone().to_xdr(&env);
        raw.append(&token_id.clone().to_xdr(&env));
        raw.append(&Bucket::ColdPq.to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &50_000i128.to_be_bytes()));
        let msg = build_pq_action_message(
            &env,
            &id,
            &Bytes::from_slice(&env, b"withdraw"),
            0,
            &hash_bytes(&env, &raw),
        );
        let (_, pq_sig) = sign_65(&env, seed, &msg);
        client.pq_withdraw(&to_w, &token_id, &Bucket::ColdPq, &50_000, &0, &pq_sig);
        assert_eq!(token.balance(&rcpt), 50_000);
        assert_eq!(client.get_nonce(), 1);
    }

    #[test]
    fn test_lockdown_wasm_read_only_views_match_treasury_layout() {
        let env = Env::default();
        env.ledger().set_timestamp(86_400 * 12 + 5);
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let token = Address::generate(&env);
        let agent = Address::generate(&env);
        let policy = AgentPolicy {
            agent: agent.clone(),
            daily_usd_cap_e7: 50_000_000,
            per_tx_usd_cap_e7: 10_000_000,
            min_interval_secs: 0,
            allowlist: Vec::new(&env),
            expires_at: 9_999_999,
            revoked: false,
            key_signs: false,
        };
        env.as_contract(&id, || {
            env.storage()
                .persistent()
                .set(&DataKey::AgentPolicyKey(agent.clone()), &policy);
            env.storage()
                .persistent()
                .set(&DataKey::SubAccountTotal(4021, token.clone()), &123_456i128);
            env.storage()
                .persistent()
                .set(&DataKey::TokenSymbol(token.clone()), &symbol_short!("XLM"));
            env.storage().persistent().set(
                &DataKey::AgentSpendWindow(agent.clone()),
                &add_to_window(&env, &Map::new(&env), env.ledger().timestamp(), 7_000),
            );
        });
        assert_eq!(client.get_agent_policy(&agent), Some(policy));
        assert_eq!(client.get_agent_policy(&Address::generate(&env)), None);
        assert_eq!(client.get_subaccount_total(&4021, &token), 123_456);
        assert_eq!(client.get_subaccount_total(&1, &token), 0);
        assert_eq!(client.get_token_symbol(&token), Some(symbol_short!("XLM")));
        assert_eq!(client.get_token_symbol(&agent), None);
        assert_eq!(client.get_agent_daily_spend(&agent), 7_000);
    }

    #[test]
    fn test_lockdown_wasm_blocks_set_agent_policy() {
        let env = Env::default();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let (_, sig) = sign_65(&env, [7u8; 32], &Bytes::from_slice(&env, b"x"));
        let policy = AgentPolicy {
            agent: Address::generate(&env),
            daily_usd_cap_e7: 100,
            per_tx_usd_cap_e7: 100,
            min_interval_secs: 0,
            allowlist: Vec::new(&env),
            expires_at: 100,
            revoked: false,
            key_signs: false,
        };
        assert_eq!(
            client.try_pq_set_agent_policy(&policy, &0, &sig),
            Err(Ok(LockdownError::FleetEmergencyLockdown))
        );
    }

    #[test]
    fn test_lockdown_wasm_withdraw_invalid_amount_and_nonce_and_tax_lock() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000_000);
        let token_id = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let seed = [7u8; 32];
        let (guardian, _) = sign_65(&env, seed, &Bytes::from_slice(&env, b"init"));
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage().instance().set(&DataKey::PqNonce, &0u64);
            env.storage()
                .instance()
                .set(&DataKey::TaxUnlockTimestamp, &1_005_000u64);
            env.storage().persistent().set(
                &DataKey::BucketBalance(Bucket::ColdPq, token_id.clone()),
                &10_000i128,
            );
            env.storage().persistent().set(
                &DataKey::BucketBalance(Bucket::TaxReserve, token_id.clone()),
                &10_000i128,
            );
        });
        let to_w = MuxedAddress::from(Address::generate(&env));
        let (_, sig) = sign_65(&env, seed, &Bytes::from_slice(&env, b"x"));
        assert_eq!(
            client.try_pq_withdraw(&to_w, &token_id, &Bucket::ColdPq, &0, &0, &sig),
            Err(Ok(LockdownError::InvalidAmount))
        );
        assert_eq!(
            client.try_pq_withdraw(&to_w, &token_id, &Bucket::TaxReserve, &100, &0, &sig),
            Err(Ok(LockdownError::TaxReserveLocked))
        );
        assert_eq!(
            client.try_pq_withdraw(&to_w, &token_id, &Bucket::ColdPq, &100, &9, &sig),
            Err(Ok(LockdownError::InvalidNonce))
        );
        assert_eq!(client.get_guardian(), guardian);
        assert_eq!(client.get_bucket_balances(&token_id).cold_pq, 10_000);
    }

    #[test]
    fn test_lockdown_wasm_withdraw_negative_amount_rejected() {
        let env = Env::default();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let to_w = MuxedAddress::from(Address::generate(&env));
        let (_, sig) = sign_65(&env, [7u8; 32], &Bytes::from_slice(&env, b"x"));
        assert_eq!(
            client.try_pq_withdraw(
                &to_w,
                &Address::generate(&env),
                &Bucket::ColdPq,
                &-1,
                &0,
                &sig
            ),
            Err(Ok(LockdownError::InvalidAmount))
        );
    }

    #[test]
    fn test_lockdown_wasm_withdraw_insufficient_balance_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let token_id = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let seed = [7u8; 32];
        let (guardian, _) = sign_65(&env, seed, &Bytes::from_slice(&env, b"init"));
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage().instance().set(&DataKey::PqNonce, &0u64);
        });
        let to_w = MuxedAddress::from(Address::generate(&env));
        let mut raw = to_w.clone().to_xdr(&env);
        raw.append(&token_id.clone().to_xdr(&env));
        raw.append(&Bucket::ColdPq.to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &500i128.to_be_bytes()));
        let msg = build_pq_action_message(
            &env,
            &id,
            &Bytes::from_slice(&env, b"withdraw"),
            0,
            &hash_bytes(&env, &raw),
        );
        let (_, sig) = sign_65(&env, seed, &msg);
        assert_eq!(
            client.try_pq_withdraw(&to_w, &token_id, &Bucket::ColdPq, &500, &0, &sig),
            Err(Ok(LockdownError::InsufficientBucketBalance))
        );
    }

    #[test]
    fn test_lockdown_wasm_withdraw_wrong_sig_rejected() {
        let env = Env::default();
        let token_id = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let (guardian, _) = sign_65(&env, [7u8; 32], &Bytes::from_slice(&env, b"init"));
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage().instance().set(&DataKey::PqNonce, &0u64);
        });
        let to_w = MuxedAddress::from(Address::generate(&env));
        let (_, bad_sig) = sign_65(&env, [9u8; 32], &Bytes::from_slice(&env, b"bad"));
        assert_eq!(
            client.try_pq_withdraw(&to_w, &token_id, &Bucket::ColdPq, &100, &0, &bad_sig),
            Err(Ok(LockdownError::PqAuthFailed))
        );
    }

    #[test]
    fn test_lockdown_wasm_detach_invalid_nonce_and_bad_sig_rejected() {
        let env = Env::default();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let (guardian, _) = sign_65(&env, [7u8; 32], &Bytes::from_slice(&env, b"init"));
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage().instance().set(&DataKey::PqNonce, &0u64);
        });
        let (_, bad_sig) = sign_65(&env, [9u8; 32], &Bytes::from_slice(&env, b"bad"));
        let h = BytesN::from_array(&env, &[1; 32]);
        assert_eq!(
            client.try_pq_detach_from_fleet(&h, &5, &bad_sig),
            Err(Ok(LockdownError::InvalidNonce))
        );
        assert_eq!(
            client.try_pq_detach_from_fleet(&h, &0, &bad_sig),
            Err(Ok(LockdownError::PqAuthFailed))
        );
    }

    fn sign_action(
        env: &Env,
        seed: [u8; 32],
        id: &Address,
        tag: &[u8],
        nonce: u64,
        raw: &Bytes,
    ) -> PqSignaturePayload {
        let msg = build_pq_action_message(
            env,
            id,
            &Bytes::from_slice(env, tag),
            nonce,
            &hash_bytes(env, raw),
        );
        sign_65(env, seed, &msg).1
    }

    #[test]
    fn test_lockdown_wasm_revokes_agent_and_rotates_guardian_while_locked() {
        let env = Env::default();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let seed = [7u8; 32];
        let (guardian, _) = sign_65(&env, seed, &Bytes::from_slice(&env, b"init"));
        let agent = Address::generate(&env);
        let policy = AgentPolicy {
            agent: agent.clone(),
            daily_usd_cap_e7: 50_000_000,
            per_tx_usd_cap_e7: 10_000_000,
            min_interval_secs: 0,
            allowlist: Vec::new(&env),
            expires_at: 9_999_999,
            revoked: false,
            key_signs: false,
        };
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage().instance().set(&DataKey::PqNonce, &3u64);
            env.storage()
                .persistent()
                .set(&DataKey::AgentPolicyKey(agent.clone()), &policy);
            env.storage()
                .persistent()
                .set(&DataKey::DelegateSigner(agent.clone()), &true);
        });

        // Wrong nonce and wrong key are rejected.
        let agent_raw = agent.clone().to_xdr(&env);
        let bad = sign_action(&env, [9u8; 32], &id, b"rev_agent", 3, &agent_raw);
        assert_eq!(
            client.try_pq_revoke_agent(&agent, &3, &bad),
            Err(Ok(LockdownError::PqAuthFailed))
        );
        let good = sign_action(&env, seed, &id, b"rev_agent", 3, &agent_raw);
        assert_eq!(
            client.try_pq_revoke_agent(&agent, &2, &good),
            Err(Ok(LockdownError::InvalidNonce))
        );

        client.pq_revoke_agent(&agent, &3, &good);
        assert!(client.get_agent_policy(&agent).unwrap().revoked);
        let delegate: bool = env.as_contract(&id, || {
            env.storage()
                .persistent()
                .get(&DataKey::DelegateSigner(agent.clone()))
                .unwrap()
        });
        assert!(!delegate);
        assert_eq!(client.get_nonce(), 4);

        // Rotate to a fresh ML-DSA-65 guardian; the old key loses control immediately.
        let new_seed = [8u8; 32];
        let (new_guardian, _) = sign_65(&env, new_seed, &Bytes::from_slice(&env, b"init"));
        let rot = sign_action(
            &env,
            seed,
            &id,
            b"rot_guard",
            4,
            &new_guardian.clone().to_xdr(&env),
        );
        client.pq_rotate_guardian(&new_guardian, &4, &rot);
        assert_eq!(client.get_guardian(), new_guardian);
        let other = Address::generate(&env);
        let other_raw = other.clone().to_xdr(&env);
        let old_key = sign_action(&env, seed, &id, b"rev_agent", 5, &other_raw);
        assert_eq!(
            client.try_pq_revoke_agent(&other, &5, &old_key),
            Err(Ok(LockdownError::PqAuthFailed))
        );
        let new_key = sign_action(&env, new_seed, &id, b"rev_agent", 5, &other_raw);
        client.pq_revoke_agent(&other, &5, &new_key);
        assert_eq!(client.get_nonce(), 6);
    }

    #[test]
    fn test_lockdown_wasm_check_auth_keeps_tax_reserve_timelock() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let token_id = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let id = env.register(ParsecLockdownVault, ());
        let client = ParsecLockdownVaultClient::new(&env, &id);
        let seed = [7u8; 32];
        let (guardian, _) = sign_65(&env, seed, &Bytes::from_slice(&env, b"init"));
        env.as_contract(&id, || {
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            env.storage()
                .instance()
                .set(&DataKey::TaxUnlockTimestamp, &1_005_000u64);
            for (bucket, amount) in [
                (Bucket::ColdPq, 70_000i128),
                (Bucket::TaxReserve, 20_000),
                (Bucket::AgentHot, 10_000),
            ] {
                env.storage()
                    .persistent()
                    .set(&DataKey::BucketBalance(bucket, token_id.clone()), &amount);
            }
            env.storage()
                .persistent()
                .set(&DataKey::TotalTracked(token_id.clone()), &100_000i128);
        });
        let payload = BytesN::from_array(&env, &[0x11; 32]);
        let check = |fn_name: &str, amount: i128| {
            let to = Address::generate(&env);
            let ctx = Context::Contract(soroban_sdk::auth::ContractContext {
                contract: token_id.clone(),
                fn_name: Symbol::new(&env, fn_name),
                args: match fn_name {
                    "approve" => (id.clone(), to, amount, 10_000u32).into_val(&env),
                    "burn" => (id.clone(), amount).into_val(&env),
                    _ => (id.clone(), to, amount).into_val(&env),
                },
            });
            let (_, sig) = sign_65(&env, seed, &Bytes::from_array(&env, &[0x11; 32]));
            let sig: Option<PqSignaturePayload> = Some(sig);
            let mut ctxs = Vec::new(&env);
            ctxs.push_back(ctx);
            env.try_invoke_contract_check_auth::<LockdownError>(
                &id,
                &payload,
                sig.into_val(&env),
                &ctxs,
            )
        };
        assert_eq!(
            check("transfer", 100_000),
            Err(Ok(LockdownError::TaxReserveLocked))
        );
        // An allowance uses the buckets up, so a second signature cannot reach the reserve.
        assert!(check("approve", 50_000).is_ok());
        for fn_name in ["transfer", "approve", "burn"] {
            assert_eq!(
                check(fn_name, 30_001),
                Err(Ok(LockdownError::TaxReserveLocked))
            );
        }
        assert!(check("transfer", 30_000).is_ok());
        let b = client.get_bucket_balances(&token_id);
        assert_eq!(
            (b.cold_pq, b.tax_reserve, b.agent_hot, b.total_tracked),
            (0, 20_000, 0, 20_000)
        );
        env.ledger().set_timestamp(1_005_000);
        assert!(check("transfer", 20_000).is_ok());
        assert_eq!(client.get_bucket_balances(&token_id).total_tracked, 0);
    }
}
