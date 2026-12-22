#![no_std]

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes,
    verify_pq_commitment_and_sig, AgentPolicy, Bucket, PqKeyCommitment, PqSignaturePayload,
};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    token,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress, Symbol, Vec,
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
    AgentDailySpend(Address, u64),
    AgentLastTx(Address),
    DelegateSigner(Address),
    ReconciledTx(BytesN<32>),
    TokenSymbol(Address),
    Reconciler,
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
}

#[contract]
pub struct ParsecLockdownVault;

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

const SECONDS_PER_DAY: u64 = 86_400;

#[contractimpl]
impl ParsecLockdownVault {
    pub fn is_lockdown_image(_env: Env) -> bool {
        true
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

    pub fn pq_set_agent_policy(
        _env: Env,
        _policy: AgentPolicy,
        _nonce: u64,
        _pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        Err(LockdownError::FleetEmergencyLockdown)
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
    // checks and judges keep reading policies, sub-account totals and token bindings while the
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
        let day_index = env.ledger().timestamp() / SECONDS_PER_DAY;
        env.storage()
            .persistent()
            .get(&DataKey::AgentDailySpend(agent, day_index))
            .unwrap_or(0)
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
    type Signature = Option<PqSignaturePayload>;
    type Error = LockdownError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Option<PqSignaturePayload>,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), LockdownError> {
        let pq_sig = signatures.ok_or(LockdownError::FleetEmergencyLockdown)?;
        let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
        let msg = Bytes::from_array(&env, &signature_payload.to_array());
        verify_pq_commitment_and_sig(&env, &guardian, &msg, &pq_sig)
            .map_err(|_| LockdownError::PqAuthFailed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{ExpandedSigningKey, MlDsa65};
    use parsec_types::{compute_pk_hash, PqParamSet, SplitRule};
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
            env.storage()
                .persistent()
                .set(&DataKey::AgentDailySpend(agent.clone(), 12), &7_000i128);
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
}
