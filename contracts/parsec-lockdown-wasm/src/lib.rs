#![no_std]

//! The code every vault of a fleet runs while the fleet is stopped (CAP-85): the fleet manager
//! points its tag here and each vault changes with it, in one transaction.
//!
//! It reads the entries `parsec-treasury` wrote and changes them with the same functions
//! (`parsec-vault`). Agents get one answer, no. The owner keeps every order that takes something
//! away: withdraw, revoke, rotate, detach.

use parsec_types::{
    spent_in_window, AgentPolicy, Bucket, PqKeyCommitment, PqSignaturePayload, SpendWindow,
};
use parsec_vault::{leak, money, owner, LeakReward};
pub use parsec_vault::{BucketBalances, DataKey, TreasuryError as LockdownError};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    Address, BytesN, Env, MuxedAddress, Symbol, Val, Vec,
};

#[contract]
pub struct ParsecLockdownVault;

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
        money::cancel_pending(&env);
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

    /// The same order as in the vault. The agent and every helper it hired are out before the fleet
    /// opens again.
    pub fn pq_revoke_agent(
        env: Env,
        agent: Address,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        owner::revoke_agent(&env, &agent, nonce, &pq_sig)
    }

    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        owner::rotate_guardian(&env, new_guardian, nonce, &pq_sig)
    }

    /// A leaked key can report itself during the stop as well, which is when its owner is asking
    /// which key it was.
    pub fn report_leaked_key(
        env: Env,
        agent_key: BytesN<32>,
        finder: Address,
        signature: BytesN<64>,
    ) -> Result<Option<LeakReward>, LockdownError> {
        leak::report(&env, agent_key, finder, signature)
    }

    pub fn get_leak_reward(env: Env, agent: Address) -> Option<LeakReward> {
        env.storage()
            .persistent()
            .get(&DataKey::LeakRewardFor(agent))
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
        owner::withdraw(&env, to, token, bucket, amount, nonce, &pq_sig)
    }

    pub fn pq_detach_from_fleet(
        env: Env,
        pinned_wasm_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), LockdownError> {
        owner::detach_from_fleet(&env, pinned_wasm_hash, nonce, &pq_sig)
    }

    pub fn get_guardian(env: Env) -> PqKeyCommitment {
        env.storage().instance().get(&DataKey::Guardian).unwrap()
    }

    pub fn get_nonce(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0)
    }

    pub fn get_bucket_balances(env: Env, token: Address) -> BucketBalances {
        money::bucket_balances(&env, &token)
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
        owner::check_owner_auth(&env, &signature_payload, &signatures, &auth_contexts)
            .unwrap_or(Err(LockdownError::FleetEmergencyLockdown))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{ExpandedSigningKey, MlDsa65};
    use parsec_types::{add_to_window, compute_pk_hash, HiddenLimits, PqParamSet, SplitRule};
    use parsec_types::{build_pq_action_message, hash_bytes};
    use soroban_sdk::{
        symbol_short,
        testutils::{Address as _, Ledger as _},
        token::{Client as TokenClient, StellarAssetClient},
        IntoVal,
    };
    use soroban_sdk::{xdr::ToXdr, Bytes, Map};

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
            hidden: HiddenLimits::No,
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
            hidden: HiddenLimits::No,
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
            hidden: HiddenLimits::No,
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
