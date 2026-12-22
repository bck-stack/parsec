use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_fleet_manager::{FleetError, ParsecFleetManager, ParsecFleetManagerClient};
use parsec_lockdown_wasm::ParsecLockdownVaultClient;
use parsec_price_guard::ParsecPriceGuard;
use parsec_treasury::{ParsecTreasuryClient, TreasuryError};
use parsec_types::{
    build_pq_action_message, compute_pk_hash, hash_bytes, AgentPolicy, Asset, Bucket,
    PqKeyCommitment, PqParamSet, PqSignaturePayload, PriceData, SplitRule,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress, String as SorobanString,
};
use std::path::PathBuf;

#[contract]
pub struct MockOracle;

#[contracttype]
#[derive(Clone)]
pub enum MockKey {
    Decimals,
    Price,
    Timestamp,
}

#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, decimals: u32, price: i128, timestamp: u64) {
        env.storage().instance().set(&MockKey::Decimals, &decimals);
        env.storage().instance().set(&MockKey::Price, &price);
        env.storage()
            .instance()
            .set(&MockKey::Timestamp, &timestamp);
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&MockKey::Decimals)
            .unwrap_or(14)
    }

    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        Some(PriceData {
            price: env.storage().instance().get(&MockKey::Price).unwrap_or(0),
            timestamp: env
                .storage()
                .instance()
                .get(&MockKey::Timestamp)
                .unwrap_or(0),
        })
    }
}

fn commitment_65(env: &Env, seed: [u8; 32]) -> PqKeyCommitment {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let pk = Bytes::from_array(env, &sk.verifying_key().encode().into());
    PqKeyCommitment {
        param_set: PqParamSet::MlDsa65,
        pk_hash: compute_pk_hash(env, &pk),
    }
}

fn sign_pq_65(env: &Env, seed: [u8; 32], msg: &Bytes) -> PqSignaturePayload {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sig_raw = sk
        .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
        .unwrap();
    PqSignaturePayload {
        public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
        signature: Bytes::from_array(env, &sig_raw.encode().into()),
    }
}

fn load_wasm(env: &Env, filename: &str) -> BytesN<32> {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("../../target/wasm32v1-none/release");
    path.push(filename);
    let bytes = std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "Missing compiled WASM at {}: {e}. Run `stellar contract build` first.",
            path.display()
        )
    });
    env.deployer().upload_contract_wasm(bytes.as_slice())
}

#[test]
fn test_real_wasm_cap85_three_vault_fleet_lockdown_and_restore() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_wasm = load_wasm(&env, "parsec_lockdown_wasm.wasm");

    let oracle_id = env.register(MockOracle, ());
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990);
    let guard_admin = Address::generate(&env);
    let guard_id = env.register(
        ParsecPriceGuard,
        (&guard_admin, &vec![&env, oracle_id], 1u32, 300u64, 500u32),
    );

    let token_admin_addr = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin_addr);
    let token_id = sac.address();
    let token = TokenClient::new(&env, &token_id);
    let token_admin = StellarAssetClient::new(&env, &token_id);

    let fleet_seed = [0x44; 32];
    let fleet_guardian = commitment_65(&env, fleet_seed);
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &fleet_guardian,
            &tag,
            &treasury_wasm,
            &lockdown_wasm,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    // Deploy 3 fleet vaults sharing the CAP-85 ExternalRef
    let vault_seed = [0x55; 32];
    let vault_guardian = commitment_65(&env, vault_seed);
    let split = SplitRule {
        cold_bps: 7000,
        reserve_bps: 2000,
        hot_bps: 1000,
    };
    let v1 = fleet.deploy_fleet_vault(
        &BytesN::from_array(&env, &[1; 32]),
        &vault_guardian,
        &guard_id,
        &split,
        &1_005_000u64,
    );
    let v2 = fleet.deploy_fleet_vault(
        &BytesN::from_array(&env, &[2; 32]),
        &vault_guardian,
        &guard_id,
        &split,
        &1_005_000u64,
    );
    let v3 = fleet.deploy_fleet_vault(
        &BytesN::from_array(&env, &[3; 32]),
        &vault_guardian,
        &guard_id,
        &split,
        &1_005_000u64,
    );
    assert_eq!(fleet.list_fleet_vaults().len(), 3);

    // Fund all 3 vaults and authorize an agent on each
    let agent = Address::generate(&env);
    let rcpt = Address::generate(&env);
    let depositor = Address::generate(&env);
    token_admin.mint(&depositor, &300_000_000);

    for v in [&v1, &v2, &v3] {
        let tc = ParsecTreasuryClient::new(&env, v);
        tc.deposit_muxed(
            &depositor,
            MuxedAddress::new(v.clone(), 4021),
            &token_id,
            &100_000_000,
        );
        let policy = AgentPolicy {
            agent: agent.clone(),
            daily_usd_cap_e7: 50_000_000,
            per_tx_usd_cap_e7: 50_000_000,
            min_interval_secs: 0,
            allowlist: vec![&env, rcpt.clone()],
            expires_at: 2_000_000,
            revoked: false,
        };
        let p_hash = hash_bytes(&env, &policy.clone().to_xdr(&env));
        let p_msg =
            build_pq_action_message(&env, v, &Bytes::from_slice(&env, b"set_agent"), 0, &p_hash);
        tc.pq_set_agent_policy(&policy, &0, &sign_pq_65(&env, vault_seed, &p_msg));

        // Agent spend succeeds on all 3 vaults!
        tc.agent_spend(
            &agent,
            &token_id,
            MuxedAddress::from(rcpt.clone()),
            &1_000_000,
            &symbol_short!("XLM"),
        );
    }

    // 1-block O(1) Q-Day Fleet Lockdown with ML-DSA-65!
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&0, &sign_pq_65(&env, fleet_seed, &lock_msg));
    let status = fleet.get_fleet_status();
    assert!(status.lockdown_active);
    assert_eq!(status.active_wasm_hash, lockdown_wasm);

    // Immediately ALL 3 vaults reject agent_spend while allowing sovereign pq_withdraw!
    for v in [&v1, &v2, &v3] {
        let lc = ParsecLockdownVaultClient::new(&env, v);
        assert!(lc.is_lockdown_image());
        assert!(lc
            .try_agent_spend(
                &agent,
                &token_id,
                MuxedAddress::from(rcpt.clone()),
                &1_000_000,
                &symbol_short!("XLM")
            )
            .is_err());

        // Sovereign pq_withdraw (nonce = 1 because set_agent used nonce 0) succeeds!
        let to_w = MuxedAddress::from(rcpt.clone());
        let mut raw = to_w.clone().to_xdr(&env);
        raw.append(&token_id.clone().to_xdr(&env));
        raw.append(&Bucket::ColdPq.to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &5_000_000i128.to_be_bytes()));
        let w_msg = build_pq_action_message(
            &env,
            v,
            &Bytes::from_slice(&env, b"withdraw"),
            1,
            &hash_bytes(&env, &raw),
        );
        lc.pq_withdraw(
            &to_w,
            &token_id,
            &Bucket::ColdPq,
            &5_000_000,
            &1,
            &sign_pq_65(&env, vault_seed, &w_msg),
        );
    }
    assert_eq!(token.balance(&rcpt), 18_000_000); // 3 * 1M agent + 3 * 5M pq_withdraw

    // Restore normal fleet with ML-DSA-65 at fleet nonce 1
    let rest_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_rest"),
        1,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE")),
    );
    fleet.restore_fleet_normal(&1, &sign_pq_65(&env, fleet_seed, &rest_msg));
    assert!(!fleet.get_fleet_status().lockdown_active);

    // Agent spend works again on all 3 vaults!
    for v in [&v1, &v2, &v3] {
        let tc = ParsecTreasuryClient::new(&env, v);
        assert!(!tc.is_lockdown_image());
        tc.agent_spend(
            &agent,
            &token_id,
            MuxedAddress::from(rcpt.clone()),
            &1_000_000,
            &symbol_short!("XLM"),
        );
    }
}

#[test]
fn test_timelocked_upgrade_propose_wait_execute_and_cancel() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_guardian = commitment_65(&env, fleet_seed);
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (&fleet_guardian, &tag, &w1, &w_lock, 3_600u64),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    // Propose upgrade to w2
    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &prop_msg));

    // Cannot execute before timelock elapses
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::TimelockNotElapsed))
    );

    // Advance past 3600s -> permissionless execute succeeds
    env.ledger().set_timestamp(1_003_600);
    fleet.execute_fleet_upgrade();
    let status = fleet.get_fleet_status();
    assert_eq!(status.normal_wasm_hash, w2);
    assert_eq!(status.active_wasm_hash, w2);
    assert!(!status.has_pending_upgrade);

    // Propose another upgrade and cancel it
    let prop_msg2 = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        1,
        &hash_bytes(&env, &Bytes::from_array(&env, &w1.to_array())),
    );
    fleet.propose_fleet_upgrade(&w1, &1, &sign_pq_65(&env, fleet_seed, &prop_msg2));
    let canc_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"canc_upg"),
        2,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"CANCEL_UPG")),
    );
    fleet.cancel_fleet_upgrade(&2, &sign_pq_65(&env, fleet_seed, &canc_msg));
    assert!(!fleet.get_fleet_status().has_pending_upgrade);
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::NoPendingUpgrade))
    );
}

#[test]
fn test_fleet_invalid_nonce_and_bad_pq_sig_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let wrong_seed = [0x99; 32];
    let fleet_guardian = commitment_65(&env, fleet_seed);
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (&fleet_guardian, &tag, &w1, &w_lock, 3_600u64),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    assert_eq!(
        fleet.try_activate_fleet_lockdown(&1, &sign_pq_65(&env, fleet_seed, &lock_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(
        fleet.try_activate_fleet_lockdown(&0, &sign_pq_65(&env, wrong_seed, &lock_msg)),
        Err(Ok(FleetError::PqAuthFailed))
    );
}

#[test]
fn test_sovereign_detach_from_fleet_compiles_and_executes_with_real_wasm() {
    let env = Env::default();
    env.mock_all_auths();
    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_wasm = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let oracle_id = env.register(MockOracle, ());
    let guard_admin = Address::generate(&env);
    let guard_id = env.register(
        ParsecPriceGuard,
        (&guard_admin, &vec![&env, oracle_id], 1u32, 300u64, 500u32),
    );
    let fleet_seed = [0x44; 32];
    let vault_seed = [0x55; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &treasury_wasm,
            &lockdown_wasm,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let v1 = fleet.deploy_fleet_vault(
        &BytesN::from_array(&env, &[9; 32]),
        &commitment_65(&env, vault_seed),
        &guard_id,
        &SplitRule {
            cold_bps: 7000,
            reserve_bps: 2000,
            hot_bps: 1000,
        },
        &1_005_000u64,
    );
    let tc = ParsecTreasuryClient::new(&env, &v1);
    let detach_msg = build_pq_action_message(
        &env,
        &v1,
        &Bytes::from_slice(&env, b"detach"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &treasury_wasm.to_array())),
    );
    tc.pq_detach_from_fleet(
        &treasury_wasm,
        &0,
        &sign_pq_65(&env, vault_seed, &detach_msg),
    );
    assert_eq!(tc.get_nonce(), 1);
    assert!(!tc.is_lockdown_image());
    let _ = TreasuryError::InvalidNonce;
}

#[test]
fn test_fleet_deploy_invalid_split_and_upgrade_auth_errors() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let wrong_seed = [0x99; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    assert!(fleet.get_pending_upgrade().is_none());

    let bad_split = SplitRule {
        cold_bps: 7000,
        reserve_bps: 2000,
        hot_bps: 500,
    };
    assert_eq!(
        fleet.try_deploy_fleet_vault(
            &BytesN::from_array(&env, &[1; 32]),
            &commitment_65(&env, [0x55; 32]),
            &Address::generate(&env),
            &bad_split,
            &1_000_000u64
        ),
        Err(Ok(FleetError::InvalidSplitRule))
    );

    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w1.to_array())),
    );
    assert_eq!(
        fleet.try_propose_fleet_upgrade(&w1, &1, &sign_pq_65(&env, fleet_seed, &prop_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(
        fleet.try_propose_fleet_upgrade(&w1, &0, &sign_pq_65(&env, wrong_seed, &prop_msg)),
        Err(Ok(FleetError::PqAuthFailed))
    );
    assert_eq!(
        fleet.try_restore_fleet_normal(&1, &sign_pq_65(&env, fleet_seed, &prop_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(
        fleet.try_cancel_fleet_upgrade(&1, &sign_pq_65(&env, fleet_seed, &prop_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
}

#[test]
fn test_fleet_cancel_and_restore_wrong_sig_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let wrong_seed = [0x99; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let dummy = sign_pq_65(&env, wrong_seed, &Bytes::from_slice(&env, b"bad"));
    assert_eq!(
        fleet.try_cancel_fleet_upgrade(&0, &dummy),
        Err(Ok(FleetError::PqAuthFailed))
    );
    assert_eq!(
        fleet.try_restore_fleet_normal(&0, &dummy),
        Err(Ok(FleetError::PqAuthFailed))
    );
}

#[test]
fn test_fleet_execute_upgrade_without_proposal_rejected() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::NoPendingUpgrade))
    );
}

#[test]
fn test_fleet_status_initial_fields() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (&commitment_65(&env, [0x44; 32]), &tag, &w1, &w_lock, 120u64),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let st = fleet.get_fleet_status();
    assert!(!st.lockdown_active);
    assert_eq!(st.fleet_size, 0);
    assert_eq!(st.timelock_secs, 120);
    assert_eq!(st.normal_wasm_hash, w1);
    assert_eq!(st.lockdown_wasm_hash, w_lock);
    assert_eq!(st.active_wasm_hash, w1);
    assert_eq!(fleet.list_fleet_vaults().len(), 0);
}

#[test]
fn test_fleet_lockdown_and_restore_idempotent_nonce_increments() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&0, &sign_pq_65(&env, fleet_seed, &lock_msg));
    assert!(fleet.get_fleet_status().lockdown_active);
    assert_eq!(fleet.get_fleet_status().pq_nonce, 1);

    let rest_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_rest"),
        1,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE")),
    );
    fleet.restore_fleet_normal(&1, &sign_pq_65(&env, fleet_seed, &rest_msg));
    assert!(!fleet.get_fleet_status().lockdown_active);
    assert_eq!(fleet.get_fleet_status().pq_nonce, 2);
}

#[test]
fn test_fleet_deploy_vault_updates_list_and_active_wasm() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let v1 = fleet.deploy_fleet_vault(
        &BytesN::from_array(&env, &[11; 32]),
        &commitment_65(&env, [0x55; 32]),
        &Address::generate(&env),
        &SplitRule {
            cold_bps: 7000,
            reserve_bps: 2000,
            hot_bps: 1000,
        },
        &1_000_000u64,
    );
    assert_eq!(fleet.list_fleet_vaults().len(), 1);
    assert_eq!(fleet.list_fleet_vaults().get(0).unwrap(), v1);
    assert_eq!(fleet.get_fleet_status().fleet_size, 1);
}

#[test]
fn test_fleet_deploy_vault_split_100_percent_cold_allowed() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let v1 = fleet.deploy_fleet_vault(
        &BytesN::from_array(&env, &[12; 32]),
        &commitment_65(&env, [0x55; 32]),
        &Address::generate(&env),
        &SplitRule {
            cold_bps: 10_000,
            reserve_bps: 0,
            hot_bps: 0,
        },
        &1_000_000u64,
    );
    assert!(!ParsecTreasuryClient::new(&env, &v1).is_lockdown_image());
}

#[test]
fn test_fleet_propose_upgrade_sets_pending_upgrade_and_flag() {
    let env = Env::default();
    env.ledger().set_timestamp(5_000);
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &msg));
    assert!(fleet.get_fleet_status().has_pending_upgrade);
    let pending = fleet.get_pending_upgrade().unwrap();
    assert_eq!(pending.wasm_hash, w2);
    assert_eq!(pending.activate_after, 5_600);
}

#[test]
fn test_fleet_execute_upgrade_clears_lockdown_flag() {
    let env = Env::default();
    env.ledger().set_timestamp(1_000);
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            100u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&0, &sign_pq_65(&env, fleet_seed, &lock_msg));
    assert!(fleet.get_fleet_status().lockdown_active);

    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        1,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &1, &sign_pq_65(&env, fleet_seed, &prop_msg));
    env.ledger().set_timestamp(1_100);
    fleet.execute_fleet_upgrade();
    assert!(!fleet.get_fleet_status().lockdown_active);
    assert_eq!(fleet.get_fleet_status().active_wasm_hash, w2);
}

#[test]
fn test_fleet_zero_timelock_allows_immediate_upgrade() {
    let env = Env::default();
    env.ledger().set_timestamp(2_000);
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            0u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &prop_msg));
    fleet.execute_fleet_upgrade();
    assert_eq!(fleet.get_fleet_status().normal_wasm_hash, w2);
}

#[test]
fn test_fleet_lockdown_replay_same_nonce_rejected() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    let sig = sign_pq_65(&env, fleet_seed, &lock_msg);
    fleet.activate_fleet_lockdown(&0, &sig);
    assert_eq!(
        fleet.try_activate_fleet_lockdown(&0, &sig),
        Err(Ok(FleetError::InvalidNonce))
    );
}

#[test]
fn test_fleet_tag_preserved_in_status() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let tag = SorobanString::from_str(&env, "custom-tag-v2");
    let fleet_id = env.register(
        ParsecFleetManager,
        (&commitment_65(&env, [0x44; 32]), &tag, &w1, &w_lock, 10u64),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    assert_eq!(fleet.get_fleet_status().tag, tag);
}
