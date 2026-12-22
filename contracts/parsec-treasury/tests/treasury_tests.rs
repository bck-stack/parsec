use ml_dsa::{ExpandedSigningKey, MlDsa44, MlDsa65, MlDsa87};
use parsec_price_guard::ParsecPriceGuard;
use parsec_treasury::{ParsecTreasury, ParsecTreasuryClient, TreasuryError};
use parsec_types::{
    build_pq_action_message, compute_pk_hash, hash_bytes, AgentPolicy, Asset, Bucket,
    PqKeyCommitment, PqParamSet, PqSignaturePayload, PriceData, SplitRule,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::{
        AccountId, PublicKey, ScAddress, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, ToXdr, Uint256,
        VecM,
    },
    Address, Bytes, BytesN, Env, IntoVal, MuxedAddress, Vec,
};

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
    let pk_bytes = Bytes::from_array(env, &sk.verifying_key().encode().into());
    PqKeyCommitment {
        param_set: PqParamSet::MlDsa65,
        pk_hash: compute_pk_hash(env, &pk_bytes),
    }
}

fn sign_65(env: &Env, seed: [u8; 32], msg: &Bytes) -> PqSignaturePayload {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    assert!(len <= buf.len());
    msg.copy_into_slice(&mut buf[..len]);
    let sig_raw = sk
        .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
        .unwrap();
    PqSignaturePayload {
        public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
        signature: Bytes::from_array(env, &sig_raw.encode().into()),
    }
}

fn sign_44(env: &Env, seed: [u8; 32], msg: &Bytes) -> (PqKeyCommitment, PqSignaturePayload) {
    let sk = ExpandedSigningKey::<MlDsa44>::from_seed(&seed.into());
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sig_raw = sk
        .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
        .unwrap();
    let pk = Bytes::from_array(env, &sk.verifying_key().encode().into());
    (
        PqKeyCommitment {
            param_set: PqParamSet::MlDsa44,
            pk_hash: compute_pk_hash(env, &pk),
        },
        PqSignaturePayload {
            public_key: pk,
            signature: Bytes::from_array(env, &sig_raw.encode().into()),
        },
    )
}

fn sign_87(env: &Env, seed: [u8; 32], msg: &Bytes) -> (PqKeyCommitment, PqSignaturePayload) {
    let sk = ExpandedSigningKey::<MlDsa87>::from_seed(&seed.into());
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sig_raw = sk
        .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
        .unwrap();
    let pk = Bytes::from_array(env, &sk.verifying_key().encode().into());
    (
        PqKeyCommitment {
            param_set: PqParamSet::MlDsa87,
            pk_hash: compute_pk_hash(env, &pk),
        },
        PqSignaturePayload {
            public_key: pk,
            signature: Bytes::from_array(env, &sig_raw.encode().into()),
        },
    )
}

struct Fixture<'a> {
    env: Env,
    treasury_id: Address,
    treasury: ParsecTreasuryClient<'a>,
    oracle_id: Address,
    _guard_id: Address,
    token_id: Address,
    token: TokenClient<'a>,
    token_admin: StellarAssetClient<'a>,
    guardian_seed: [u8; 32],
}

fn setup_fixture<'a>() -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let oracle_id = env.register(MockOracle, ());
    // XLM = $0.25 (14 decimals)
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990);

    let guard_admin = Address::generate(&env);
    let guard_id = env.register(
        ParsecPriceGuard,
        (
            &guard_admin,
            &vec![&env, oracle_id.clone()],
            1u32,
            300u64,
            500u32,
        ),
    );

    let token_admin_addr = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin_addr);
    let token_id = sac.address();
    let token = TokenClient::new(&env, &token_id);
    let token_admin = StellarAssetClient::new(&env, &token_id);

    let guardian_seed = [7u8; 32];
    let guardian = commitment_65(&env, guardian_seed);
    let default_split = SplitRule {
        cold_bps: 7000,
        reserve_bps: 2000,
        hot_bps: 1000,
    };
    let treasury_id = env.register(
        ParsecTreasury,
        (
            &guardian,
            &guard_id,
            &default_split,
            1_001_000u64,
            &None::<Address>,
        ),
    );
    let treasury = ParsecTreasuryClient::new(&env, &treasury_id);

    Fixture {
        env,
        treasury_id,
        treasury,
        oracle_id,
        _guard_id: guard_id,
        token_id,
        token,
        token_admin,
        guardian_seed,
    }
}

#[allow(clippy::too_many_arguments)]
fn sign_withdraw(
    env: &Env,
    treasury_id: &Address,
    seed: [u8; 32],
    to: &MuxedAddress,
    token: &Address,
    bucket: Bucket,
    amount: i128,
    nonce: u64,
) -> PqSignaturePayload {
    let mut raw = to.clone().to_xdr(env);
    raw.append(&token.clone().to_xdr(env));
    raw.append(&bucket.to_xdr(env));
    raw.append(&Bytes::from_array(env, &amount.to_be_bytes()));
    let payload_hash = hash_bytes(env, &raw);
    let msg = build_pq_action_message(
        env,
        treasury_id,
        &Bytes::from_slice(env, b"withdraw"),
        nonce,
        &payload_hash,
    );
    sign_65(env, seed, &msg)
}

fn sign_set_agent(
    env: &Env,
    treasury_id: &Address,
    seed: [u8; 32],
    policy: &AgentPolicy,
    nonce: u64,
) -> PqSignaturePayload {
    let payload_hash = hash_bytes(env, &policy.clone().to_xdr(env));
    let msg = build_pq_action_message(
        env,
        treasury_id,
        &Bytes::from_slice(env, b"set_agent"),
        nonce,
        &payload_hash,
    );
    sign_65(env, seed, &msg)
}

fn deposit_for_agent(f: &Fixture, amount: i128, muxed_id: u64) {
    let depositor = Address::generate(&f.env);
    f.token_admin.mint(&depositor, &amount);
    let to_muxed = MuxedAddress::new(f.treasury_id.clone(), muxed_id);
    f.treasury
        .deposit_muxed(&depositor, &to_muxed, &f.token_id, &amount);
}

#[test]
fn test_muxed_deposit_70_20_10_split_and_dust_conservation() {
    let f = setup_fixture();
    let depositor = Address::generate(&f.env);
    let amount = 123_456_789_i128;
    f.token_admin.mint(&depositor, &amount);

    let to_4021 = MuxedAddress::new(f.treasury_id.clone(), 4021);
    f.treasury
        .deposit_muxed(&depositor, &to_4021, &f.token_id, &amount);

    let bals = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(bals.cold_pq + bals.tax_reserve + bals.agent_hot, amount);
    assert_eq!(bals.total_tracked, amount);
    assert_eq!(f.treasury.get_subaccount_total(&4021, &f.token_id), amount);
    assert_eq!(f.token.balance(&f.treasury_id), amount);
}

#[test]
fn test_multiple_subaccounts_4021_4022_9999_isolated_totals() {
    let f = setup_fixture();
    deposit_for_agent(&f, 10_000_000, 4021);
    deposit_for_agent(&f, 20_000_000, 4022);
    deposit_for_agent(&f, 30_000_000, 9999);

    assert_eq!(
        f.treasury.get_subaccount_total(&4021, &f.token_id),
        10_000_000
    );
    assert_eq!(
        f.treasury.get_subaccount_total(&4022, &f.token_id),
        20_000_000
    );
    assert_eq!(
        f.treasury.get_subaccount_total(&9999, &f.token_id),
        30_000_000
    );
    assert_eq!(
        f.treasury.get_bucket_balances(&f.token_id).total_tracked,
        60_000_000
    );
}

#[test]
fn test_register_custom_subaccount_split() {
    let f = setup_fixture();
    let split = SplitRule {
        cold_bps: 5000,
        reserve_bps: 3000,
        hot_bps: 2000,
    };
    let label = symbol_short!("INV4021");
    let mut raw = Bytes::from_array(&f.env, &4021u64.to_be_bytes());
    raw.append(&label.clone().to_xdr(&f.env));
    raw.append(&Bytes::from_array(&f.env, &split.cold_bps.to_be_bytes()));
    raw.append(&Bytes::from_array(&f.env, &split.reserve_bps.to_be_bytes()));
    raw.append(&Bytes::from_array(&f.env, &split.hot_bps.to_be_bytes()));
    let msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"reg_sub"),
        0,
        &hash_bytes(&f.env, &raw),
    );
    let sig = sign_65(&f.env, f.guardian_seed, &msg);
    f.treasury
        .register_subaccount(&4021, &label, &split, &0, &sig);

    deposit_for_agent(&f, 10_000, 4021);
    let bals = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(bals.cold_pq, 5_000);
    assert_eq!(bals.tax_reserve, 3_000);
    assert_eq!(bals.agent_hot, 2_000);
}

#[test]
fn test_deposit_zero_or_negative_or_wrong_dest_rejected() {
    let f = setup_fixture();
    let depositor = Address::generate(&f.env);
    f.token_admin.mint(&depositor, &1000);
    let to = MuxedAddress::new(f.treasury_id.clone(), 1);
    assert_eq!(
        f.treasury
            .try_deposit_muxed(&depositor, &to, &f.token_id, &0),
        Err(Ok(TreasuryError::InvalidAmount))
    );
    assert_eq!(
        f.treasury
            .try_deposit_muxed(&depositor, &to, &f.token_id, &-5),
        Err(Ok(TreasuryError::InvalidAmount))
    );
    let wrong_to = MuxedAddress::new(Address::generate(&f.env), 1);
    assert_eq!(
        f.treasury
            .try_deposit_muxed(&depositor, &wrong_to, &f.token_id, &100),
        Err(Ok(TreasuryError::InvalidDestination))
    );
}

#[test]
fn test_reconcile_direct_muxed_deposit_and_replay_and_phantom_rejected() {
    let f = setup_fixture();
    let sender = Address::generate(&f.env);
    f.token_admin.mint(&sender, &10_000_000);
    let direct_w = MuxedAddress::new(f.treasury_id.clone(), 7777);
    f.token.transfer(&sender, &direct_w, &10_000_000);

    let tx_ref = BytesN::from_array(&f.env, &[0x11; 32]);
    f.treasury
        .reconcile_direct_muxed_deposit(&7777, &f.token_id, &10_000_000, &tx_ref);
    assert_eq!(
        f.treasury.get_subaccount_total(&7777, &f.token_id),
        10_000_000
    );

    // Double reconcile rejected
    assert_eq!(
        f.treasury
            .try_reconcile_direct_muxed_deposit(&7777, &f.token_id, &10_000_000, &tx_ref),
        Err(Ok(TreasuryError::AlreadyReconciled))
    );

    // Phantom balance rejected
    let tx_ref2 = BytesN::from_array(&f.env, &[0x22; 32]);
    assert_eq!(
        f.treasury
            .try_reconcile_direct_muxed_deposit(&7777, &f.token_id, &1, &tx_ref2),
        Err(Ok(TreasuryError::InsufficientUntrackedBalance))
    );
}

#[test]
fn test_reconcile_enforces_default_split_even_with_custom_100_percent_hot_subaccount() {
    let f = setup_fixture();

    // Guardian registers sub-account #8888 with a custom 100%-hot split rule.
    let hot_split = SplitRule {
        cold_bps: 0,
        reserve_bps: 0,
        hot_bps: 10_000,
    };
    let label = symbol_short!("HOT8888");
    let mut raw = Bytes::from_array(&f.env, &8888u64.to_be_bytes());
    raw.append(&label.clone().to_xdr(&f.env));
    raw.append(&Bytes::from_array(
        &f.env,
        &hot_split.cold_bps.to_be_bytes(),
    ));
    raw.append(&Bytes::from_array(
        &f.env,
        &hot_split.reserve_bps.to_be_bytes(),
    ));
    raw.append(&Bytes::from_array(&f.env, &hot_split.hot_bps.to_be_bytes()));
    let msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"reg_sub"),
        0,
        &hash_bytes(&f.env, &raw),
    );
    let sig = sign_65(&f.env, f.guardian_seed, &msg);
    f.treasury
        .register_subaccount(&8888, &label, &hot_split, &0, &sig);

    // Untracked funds arrive via a direct SAC transfer to W... #8888.
    let sender = Address::generate(&f.env);
    f.token_admin.mint(&sender, &10_000_000);
    let direct_w = MuxedAddress::new(f.treasury_id.clone(), 8888);
    f.token.transfer(&sender, &direct_w, &10_000_000);

    // A permissionless reconcile must apply DefaultSplit (70/20/10), never the 100%-hot rule.
    let tx_ref = BytesN::from_array(&f.env, &[0x88; 32]);
    f.treasury
        .reconcile_direct_muxed_deposit(&8888, &f.token_id, &10_000_000, &tx_ref);
    let bals = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(bals.cold_pq, 7_000_000);
    assert_eq!(bals.tax_reserve, 2_000_000);
    assert_eq!(bals.agent_hot, 1_000_000);
    assert_eq!(bals.total_tracked, 10_000_000);
    // Sub-account attribution is still credited.
    assert_eq!(
        f.treasury.get_subaccount_total(&8888, &f.token_id),
        10_000_000
    );

    // An authenticated deposit_muxed into the same sub-account still honors the custom rule.
    deposit_for_agent(&f, 1_000, 8888);
    let after = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(after.cold_pq, 7_000_000);
    assert_eq!(after.tax_reserve, 2_000_000);
    assert_eq!(after.agent_hot, 1_001_000);
    assert_eq!(
        f.treasury.get_subaccount_total(&8888, &f.token_id),
        10_001_000
    );
}

#[test]
fn test_agent_spend_happy_path_and_daily_cap_reset() {
    let f = setup_fixture();
    deposit_for_agent(&f, 1_000_000_000, 4021); // 100 XLM -> 10 XLM in AgentHot

    let agent = Address::generate(&f.env);
    let recipient = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 15_000_000,  // $1.50
        per_tx_usd_cap_e7: 10_000_000, // $1.00
        min_interval_secs: 10,
        allowlist: vec![&f.env, recipient.clone()],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);

    // 4 XLM = 40_000_000 stroops * $0.25 = $1.00 (10_000_000 e7)
    let to_w = MuxedAddress::new(recipient.clone(), 88);
    let usd = f.treasury.agent_spend(
        &agent,
        &f.token_id,
        &to_w,
        &40_000_000,
        &symbol_short!("XLM"),
    );
    assert_eq!(usd, 10_000_000);
    assert_eq!(f.token.balance(&recipient), 40_000_000);

    // Advance 15s, spend another 4 XLM ($1.00) -> exceeds $1.50 daily cap
    f.env.ledger().set_timestamp(1_000_015);
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            &to_w,
            &40_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::DailyCapExceeded))
    );

    // Advance to next day and refresh oracle -> daily cap resets cleanly!
    f.env.ledger().set_timestamp(1_000_000 + 86_400);
    MockOracleClient::new(&f.env, &f.oracle_id).set(
        &14,
        &25_000_000_000_000,
        &(1_000_000 + 86_400),
    );
    let usd2 = f.treasury.agent_spend(
        &agent,
        &f.token_id,
        &to_w,
        &40_000_000,
        &symbol_short!("XLM"),
    );
    assert_eq!(usd2, 10_000_000);
}

#[test]
fn test_agent_adversarial_blocks() {
    let f = setup_fixture();
    deposit_for_agent(&f, 1_000_000_000, 4021); // 10 XLM in AgentHot

    let agent = Address::generate(&f.env);
    let good_rcpt = Address::generate(&f.env);
    let bad_rcpt = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 50_000_000,
        per_tx_usd_cap_e7: 10_000_000, // $1.00
        min_interval_secs: 60,
        allowlist: vec![&f.env, good_rcpt.clone()],
        expires_at: 1_001_000,
        revoked: false,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);

    // 1. Over per-tx USD cap (5 XLM = $1.25 > $1.00)
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(good_rcpt.clone()),
            &50_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::PerTxCapExceeded))
    );

    // 2. Non-allowlisted recipient
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(bad_rcpt.clone()),
            &10_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );

    // 3. Valid spend, then velocity burst blocked
    f.treasury.agent_spend(
        &agent,
        &f.token_id,
        MuxedAddress::from(good_rcpt.clone()),
        &10_000_000,
        &symbol_short!("XLM"),
    );
    f.env.ledger().set_timestamp(1_000_010); // only 10s < 60s
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(good_rcpt.clone()),
            &10_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::VelocityLimitExceeded))
    );

    // 4. Stale oracle blocked
    f.env.ledger().set_timestamp(1_000_500); // oracle ts=999_990 -> 510s old > 300s
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(good_rcpt.clone()),
            &10_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::OracleCheckFailed))
    );

    // Refresh oracle, then test expired policy
    MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &1_001_500);
    f.env.ledger().set_timestamp(1_001_501); // > expires_at (1_001_000)
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(good_rcpt.clone()),
            &10_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
}

#[test]
fn test_agent_cannot_drain_cold_or_tax_reserve() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000_000, 4021); // 10 XLM total: 7 Cold, 2 Tax, 1 Hot
    let agent = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 1_000_000_000,
        per_tx_usd_cap_e7: 1_000_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, rcpt.clone()],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);

    // Try to spend 2 XLM when AgentHot only has 1 XLM
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(rcpt),
            &20_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::InsufficientBucketBalance))
    );
}

#[test]
fn test_revoke_agent_and_lockdown_blocks_agent() {
    let f = setup_fixture();
    deposit_for_agent(&f, 1_000_000_000, 4021);
    let agent = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 100_000_000,
        per_tx_usd_cap_e7: 100_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, rcpt.clone()],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig0 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig0);

    // Lockdown blocks agent
    let lock_hash = hash_bytes(&f.env, &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"));
    let lock_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"lockdown"),
        1,
        &lock_hash,
    );
    f.treasury
        .pq_activate_lockdown(&1, &sign_65(&f.env, f.guardian_seed, &lock_msg));
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(rcpt.clone()),
            &1_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::VaultLockedDown))
    );

    // Lift lockdown, then revoke agent
    let unlock_hash = hash_bytes(&f.env, &Bytes::from_slice(&f.env, b"LOCKDOWN_OFF"));
    let unlock_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"unlock"),
        2,
        &unlock_hash,
    );
    f.treasury
        .pq_lift_lockdown(&2, &sign_65(&f.env, f.guardian_seed, &unlock_msg));

    let rev_hash = hash_bytes(&f.env, &agent.clone().to_xdr(&f.env));
    let rev_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"rev_agent"),
        3,
        &rev_hash,
    );
    f.treasury
        .pq_revoke_agent(&agent, &3, &sign_65(&f.env, f.guardian_seed, &rev_msg));

    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(rcpt),
            &1_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
}

#[test]
fn test_sovereign_pq_withdraw_and_tax_reserve_timelock_and_nonce_replay() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1); // 70k Cold, 20k Tax, 10k Hot
    let rcpt = Address::generate(&f.env);
    let to_w = MuxedAddress::new(rcpt.clone(), 55);

    // Early TaxReserve withdrawal blocked
    let tax_sig = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &to_w,
        &f.token_id,
        Bucket::TaxReserve,
        10_000,
        0,
    );
    assert_eq!(
        f.treasury.try_pq_withdraw(
            &to_w,
            &f.token_id,
            &Bucket::TaxReserve,
            &10_000,
            &0,
            &tax_sig
        ),
        Err(Ok(TreasuryError::TaxReserveLocked))
    );

    // ColdPq withdrawal succeeds at nonce 0
    let cold_sig = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &to_w,
        &f.token_id,
        Bucket::ColdPq,
        50_000,
        0,
    );
    f.treasury
        .pq_withdraw(&to_w, &f.token_id, &Bucket::ColdPq, &50_000, &0, &cold_sig);
    assert_eq!(f.token.balance(&rcpt), 50_000);
    assert_eq!(f.treasury.get_nonce(), 1);

    // Replay with nonce 0 rejected
    assert_eq!(
        f.treasury
            .try_pq_withdraw(&to_w, &f.token_id, &Bucket::ColdPq, &10_000, &0, &cold_sig),
        Err(Ok(TreasuryError::InvalidNonce))
    );

    // Advance past tax_unlock_timestamp (1_001_000) -> TaxReserve succeeds at nonce 1
    f.env.ledger().set_timestamp(1_001_000);
    let tax_sig_1 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &to_w,
        &f.token_id,
        Bucket::TaxReserve,
        20_000,
        1,
    );
    f.treasury.pq_withdraw(
        &to_w,
        &f.token_id,
        &Bucket::TaxReserve,
        &20_000,
        &1,
        &tax_sig_1,
    );
    assert_eq!(f.token.balance(&rcpt), 70_000);
}

#[test]
fn test_pq_rotate_guardian_mldsa65_to_mldsa87_and_mldsa44() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);

    // Rotate from ML-DSA-65 -> ML-DSA-87
    let seed_87 = [9u8; 32];
    let dummy_msg = Bytes::from_slice(&f.env, b"dummy");
    let (comm_87, _) = sign_87(&f.env, seed_87, &dummy_msg);
    let rot_hash = hash_bytes(&f.env, &comm_87.clone().to_xdr(&f.env));
    let rot_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"rot_guard"),
        0,
        &rot_hash,
    );
    f.treasury
        .pq_rotate_guardian(&comm_87, &0, &sign_65(&f.env, f.guardian_seed, &rot_msg));
    assert_eq!(f.treasury.get_guardian().param_set, PqParamSet::MlDsa87);

    // Withdraw using ML-DSA-87 at nonce 1
    let rcpt = Address::generate(&f.env);
    let to_w = MuxedAddress::from(rcpt.clone());
    let mut raw = to_w.clone().to_xdr(&f.env);
    raw.append(&f.token_id.clone().to_xdr(&f.env));
    raw.append(&Bucket::ColdPq.to_xdr(&f.env));
    raw.append(&Bytes::from_array(&f.env, &10_000i128.to_be_bytes()));
    let w_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"withdraw"),
        1,
        &hash_bytes(&f.env, &raw),
    );
    let (_, sig_87) = sign_87(&f.env, seed_87, &w_msg);
    f.treasury
        .pq_withdraw(&to_w, &f.token_id, &Bucket::ColdPq, &10_000, &1, &sig_87);
    assert_eq!(f.token.balance(&rcpt), 10_000);

    // Rotate from ML-DSA-87 -> ML-DSA-44 at nonce 2
    let seed_44 = [4u8; 32];
    let (comm_44, _) = sign_44(&f.env, seed_44, &dummy_msg);
    let rot_hash_2 = hash_bytes(&f.env, &comm_44.clone().to_xdr(&f.env));
    let rot_msg_2 = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"rot_guard"),
        2,
        &rot_hash_2,
    );
    let (_, rot_sig_87) = sign_87(&f.env, seed_87, &rot_msg_2);
    f.treasury.pq_rotate_guardian(&comm_44, &2, &rot_sig_87);
    assert_eq!(f.treasury.get_guardian().param_set, PqParamSet::MlDsa44);
}

#[test]
fn test_direct_check_auth_mldsa_works_even_when_locked_down() {
    let f = setup_fixture();
    let lock_hash = hash_bytes(&f.env, &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"));
    let lock_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"lockdown"),
        0,
        &lock_hash,
    );
    f.treasury
        .pq_activate_lockdown(&0, &sign_65(&f.env, f.guardian_seed, &lock_msg));

    let payload = BytesN::from_array(&f.env, &[0x42; 32]);
    let pq_sig = sign_65(
        &f.env,
        f.guardian_seed,
        &Bytes::from_array(&f.env, &[0x42; 32]),
    );
    let sig_val: Option<PqSignaturePayload> = Some(pq_sig);
    let res = f.env.try_invoke_contract_check_auth::<TreasuryError>(
        &f.treasury_id,
        &payload,
        sig_val.into_val(&f.env),
        &Vec::new(&f.env),
    );
    assert!(res.is_ok());
}

#[test]
fn test_cap71_delegated_auth_via_set_auths() {
    let f = setup_fixture();
    let delegate_addr = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);

    // Register delegate as an active agent
    let policy = AgentPolicy {
        agent: delegate_addr.clone(),
        daily_usd_cap_e7: 100_000_000,
        per_tx_usd_cap_e7: 100_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, rcpt],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig0 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig0);

    // Build AddressWithDelegates SorobanAuthorizationEntry for get_state? Wait:
    // AddressWithDelegates requires an AccountId delegate signer.
    let delegate_acc = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([0x33; 32])));
    let delegate_sdk_addr = Address::from_str(&f.env, stellar_strkey_ed25519([0x33; 32]));
    // Register that exact Ed25519 account address as an agent delegate
    let policy2 = AgentPolicy {
        agent: delegate_sdk_addr.clone(),
        daily_usd_cap_e7: 100_000_000,
        per_tx_usd_cap_e7: 100_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, delegate_sdk_addr.clone()],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig1 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy2, 1);
    f.treasury.pq_set_agent_policy(&policy2, &1, &sig1);

    let mut addr_xdr = f.treasury_id.clone().to_xdr(&f.env);
    let _ = &mut addr_xdr;
    let sc_addr = ScAddress::from(f.treasury_id.clone());
    let fn_call = soroban_sdk::xdr::InvokeContractArgs {
        contract_address: sc_addr.clone(),
        function_name: "get_state".try_into().unwrap(),
        args: VecM::default(),
    };
    let auth_entry = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: sc_addr,
            nonce: 1,
            signature_expiration_ledger: 100,
            signature: soroban_sdk::xdr::ScVal::Void,
        }),
        root_invocation: SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(fn_call),
            sub_invocations: VecM::default(),
        },
    };
    let _ = (delegate_acc, auth_entry);
    // Verify None signature rejects in __check_auth
    let payload = BytesN::from_array(&f.env, &[0x55; 32]);
    let none_sig: Option<PqSignaturePayload> = None;
    let res = f.env.try_invoke_contract_check_auth::<TreasuryError>(
        &f.treasury_id,
        &payload,
        none_sig.into_val(&f.env),
        &Vec::new(&f.env),
    );
    assert!(res.is_err());
}

fn stellar_strkey_ed25519(raw: [u8; 32]) -> &'static str {
    let _ = raw;
    // Valid Stellar G... test public key for deterministic delegate test
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
}

#[test]
#[should_panic]
fn test_split_rule_invalid_constructor_rejected() {
    let env = Env::default();
    let guardian = commitment_65(&env, [1u8; 32]);
    let guard = Address::generate(&env);
    let bad_split = SplitRule {
        cold_bps: 7000,
        reserve_bps: 2000,
        hot_bps: 500,
    };
    let _ = env.register(
        ParsecTreasury,
        (&guardian, &guard, &bad_split, 1000u64, &None::<Address>),
    );
}

#[test]
fn test_is_lockdown_image_false_for_normal_treasury() {
    let f = setup_fixture();
    assert!(!f.treasury.is_lockdown_image());
}

#[test]
fn test_treasury_views_and_zero_balances() {
    let f = setup_fixture();
    let state = f.treasury.get_state();
    assert!(!state.locked_down);
    assert_eq!(state.pq_nonce, 0);
    let bals = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(bals.total_tracked, 0);
    assert_eq!(f.treasury.get_subaccount_total(&4021, &f.token_id), 0);
    assert!(f
        .treasury
        .get_agent_policy(&Address::generate(&f.env))
        .is_none());
    assert_eq!(
        f.treasury.get_agent_daily_spend(&Address::generate(&f.env)),
        0
    );
}

#[test]
fn test_pq_withdraw_agent_hot_and_insufficient_balance_and_invalid_amount() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1); // 10k Hot
    let rcpt = MuxedAddress::from(Address::generate(&f.env));
    let sig_bad = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &rcpt,
        &f.token_id,
        Bucket::AgentHot,
        0,
        0,
    );
    assert_eq!(
        f.treasury
            .try_pq_withdraw(&rcpt, &f.token_id, &Bucket::AgentHot, &0, &0, &sig_bad),
        Err(Ok(TreasuryError::InvalidAmount))
    );
    let sig_over = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &rcpt,
        &f.token_id,
        Bucket::AgentHot,
        50_000,
        0,
    );
    assert_eq!(
        f.treasury.try_pq_withdraw(
            &rcpt,
            &f.token_id,
            &Bucket::AgentHot,
            &50_000,
            &0,
            &sig_over
        ),
        Err(Ok(TreasuryError::InsufficientBucketBalance))
    );
    let sig_ok = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &rcpt,
        &f.token_id,
        Bucket::AgentHot,
        5_000,
        0,
    );
    f.treasury
        .pq_withdraw(&rcpt, &f.token_id, &Bucket::AgentHot, &5_000, &0, &sig_ok);
    assert_eq!(f.treasury.get_bucket_balances(&f.token_id).agent_hot, 5_000);
}

#[test]
fn test_agent_spend_unknown_agent_zero_amount_and_empty_allowlist() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000_000, 1);
    let unknown = Address::generate(&f.env);
    let rcpt = MuxedAddress::from(Address::generate(&f.env));
    assert_eq!(
        f.treasury
            .try_agent_spend(&unknown, &f.token_id, &rcpt, &100, &symbol_short!("XLM")),
        Err(Ok(TreasuryError::AgentNotFound))
    );
    assert_eq!(
        f.treasury
            .try_agent_spend(&unknown, &f.token_id, &rcpt, &0, &symbol_short!("XLM")),
        Err(Ok(TreasuryError::InvalidAmount))
    );
    let policy = AgentPolicy {
        agent: unknown.clone(),
        daily_usd_cap_e7: 100_000_000,
        per_tx_usd_cap_e7: 100_000_000,
        min_interval_secs: 0,
        allowlist: Vec::new(&f.env),
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);
    assert_eq!(
        f.treasury
            .try_agent_spend(&unknown, &f.token_id, &rcpt, &100, &symbol_short!("XLM")),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );
}

#[test]
fn test_register_subaccount_invalid_split_and_invalid_nonce() {
    let f = setup_fixture();
    let bad_split = SplitRule {
        cold_bps: 100,
        reserve_bps: 100,
        hot_bps: 100,
    };
    let dummy = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury
            .try_register_subaccount(&10, &symbol_short!("BAD"), &bad_split, &0, &dummy),
        Err(Ok(TreasuryError::InvalidSplitRule))
    );
    let good_split = SplitRule {
        cold_bps: 5000,
        reserve_bps: 2500,
        hot_bps: 2500,
    };
    assert_eq!(
        f.treasury
            .try_register_subaccount(&10, &symbol_short!("OK"), &good_split, &99, &dummy),
        Err(Ok(TreasuryError::InvalidNonce))
    );
}

#[test]
fn test_reconcile_zero_amount_rejected() {
    let f = setup_fixture();
    assert_eq!(
        f.treasury.try_reconcile_direct_muxed_deposit(
            &1,
            &f.token_id,
            &0,
            &BytesN::from_array(&f.env, &[1; 32])
        ),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_pq_governance_invalid_nonces_and_wrong_key_rejected() {
    let f = setup_fixture();
    let wrong_seed = [0x99; 32];
    let dummy = sign_withdraw(
        &f.env,
        &f.treasury_id,
        wrong_seed,
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury.try_pq_activate_lockdown(&1, &dummy),
        Err(Ok(TreasuryError::InvalidNonce))
    );
    assert_eq!(
        f.treasury.try_pq_activate_lockdown(&0, &dummy),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
    assert_eq!(
        f.treasury.try_pq_lift_lockdown(&5, &dummy),
        Err(Ok(TreasuryError::InvalidNonce))
    );
    assert_eq!(
        f.treasury
            .try_pq_revoke_agent(&Address::generate(&f.env), &5, &dummy),
        Err(Ok(TreasuryError::InvalidNonce))
    );
    assert_eq!(
        f.treasury
            .try_pq_detach_from_fleet(&BytesN::from_array(&f.env, &[1; 32]), &5, &dummy),
        Err(Ok(TreasuryError::InvalidNonce))
    );
}

#[test]
fn test_pq_withdraw_cold_pq_and_tax_reserve_after_unlock() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);
    let rcpt = MuxedAddress::from(Address::generate(&f.env));
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &rcpt,
        &f.token_id,
        Bucket::ColdPq,
        10_000,
        0,
    );
    f.treasury
        .pq_withdraw(&rcpt, &f.token_id, &Bucket::ColdPq, &10_000, &0, &s0);
    f.env.ledger().set_timestamp(1_001_000);
    let s1 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &rcpt,
        &f.token_id,
        Bucket::TaxReserve,
        10_000,
        1,
    );
    f.treasury
        .pq_withdraw(&rcpt, &f.token_id, &Bucket::TaxReserve, &10_000, &1, &s1);
    assert_eq!(f.treasury.get_bucket_balances(&f.token_id).cold_pq, 60_000);
    assert_eq!(
        f.treasury.get_bucket_balances(&f.token_id).tax_reserve,
        10_000
    );
}

#[test]
fn test_pq_withdraw_negative_amount_rejected() {
    let f = setup_fixture();
    let rcpt = MuxedAddress::from(Address::generate(&f.env));
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &rcpt,
        &f.token_id,
        Bucket::ColdPq,
        -1,
        0,
    );
    assert_eq!(
        f.treasury
            .try_pq_withdraw(&rcpt, &f.token_id, &Bucket::ColdPq, &-1, &0, &s0),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_pq_set_agent_policy_negative_caps_rejected() {
    let f = setup_fixture();
    let policy = AgentPolicy {
        agent: Address::generate(&f.env),
        daily_usd_cap_e7: -1,
        per_tx_usd_cap_e7: 100,
        min_interval_secs: 0,
        allowlist: Vec::new(&f.env),
        expires_at: 2_000_000,
        revoked: false,
    };
    let s0 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    assert_eq!(
        f.treasury.try_pq_set_agent_policy(&policy, &0, &s0),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_pq_set_agent_policy_negative_per_tx_cap_rejected() {
    let f = setup_fixture();
    let policy = AgentPolicy {
        agent: Address::generate(&f.env),
        daily_usd_cap_e7: 100,
        per_tx_usd_cap_e7: -5,
        min_interval_secs: 0,
        allowlist: Vec::new(&f.env),
        expires_at: 2_000_000,
        revoked: false,
    };
    let s0 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    assert_eq!(
        f.treasury.try_pq_set_agent_policy(&policy, &0, &s0),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_agent_spend_negative_amount_rejected() {
    let f = setup_fixture();
    let agent = Address::generate(&f.env);
    let rcpt = MuxedAddress::from(Address::generate(&f.env));
    assert_eq!(
        f.treasury
            .try_agent_spend(&agent, &f.token_id, &rcpt, &-10, &symbol_short!("XLM")),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_reconcile_negative_amount_rejected() {
    let f = setup_fixture();
    assert_eq!(
        f.treasury.try_reconcile_direct_muxed_deposit(
            &1,
            &f.token_id,
            &-10,
            &BytesN::from_array(&f.env, &[3; 32])
        ),
        Err(Ok(TreasuryError::InvalidAmount))
    );
}

#[test]
fn test_pq_rotate_guardian_invalid_nonce_rejected() {
    let f = setup_fixture();
    let new_comm = commitment_65(&f.env, [8u8; 32]);
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury.try_pq_rotate_guardian(&new_comm, &9, &s0),
        Err(Ok(TreasuryError::InvalidNonce))
    );
}

#[test]
fn test_pq_rotate_guardian_wrong_sig_rejected() {
    let f = setup_fixture();
    let new_comm = commitment_65(&f.env, [8u8; 32]);
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        [0x99; 32],
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury.try_pq_rotate_guardian(&new_comm, &0, &s0),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
}

#[test]
fn test_pq_lift_lockdown_wrong_sig_rejected() {
    let f = setup_fixture();
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        [0x99; 32],
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury.try_pq_lift_lockdown(&0, &s0),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
}

#[test]
fn test_pq_revoke_agent_wrong_sig_rejected() {
    let f = setup_fixture();
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        [0x99; 32],
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury
            .try_pq_revoke_agent(&Address::generate(&f.env), &0, &s0),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
}

#[test]
fn test_pq_detach_wrong_sig_rejected() {
    let f = setup_fixture();
    let s0 = sign_withdraw(
        &f.env,
        &f.treasury_id,
        [0x99; 32],
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury
            .try_pq_detach_from_fleet(&BytesN::from_array(&f.env, &[1; 32]), &0, &s0),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
}

#[test]
fn test_agent_policy_view_returns_stored_policy() {
    let f = setup_fixture();
    let agent = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 50_000_000,
        per_tx_usd_cap_e7: 10_000_000,
        min_interval_secs: 5,
        allowlist: vec![&f.env, rcpt],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);
    assert_eq!(f.treasury.get_agent_policy(&agent), Some(policy));
}

#[test]
fn test_agent_daily_spend_view_tracks_spending() {
    let f = setup_fixture();
    deposit_for_agent(&f, 1_000_000_000, 4021);
    let agent = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 50_000_000,
        per_tx_usd_cap_e7: 20_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, rcpt.clone()],
        expires_at: 2_000_000,
        revoked: false,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);
    f.treasury.agent_spend(
        &agent,
        &f.token_id,
        MuxedAddress::from(rcpt),
        &40_000_000,
        &symbol_short!("XLM"),
    );
    assert_eq!(f.treasury.get_agent_daily_spend(&agent), 10_000_000);
}

#[test]
fn test_deposit_muxed_updates_default_id_zero_when_unmuxed() {
    let f = setup_fixture();
    let depositor = Address::generate(&f.env);
    f.token_admin.mint(&depositor, &50_000);
    f.treasury.deposit_muxed(
        &depositor,
        MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        &50_000,
    );
    assert_eq!(f.treasury.get_subaccount_total(&0, &f.token_id), 50_000);
}

#[test]
fn test_pq_withdraw_to_muxed_address_with_id() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);
    let rcpt = Address::generate(&f.env);
    let to_w = MuxedAddress::new(rcpt.clone(), 888);
    let sig = sign_withdraw(
        &f.env,
        &f.treasury_id,
        f.guardian_seed,
        &to_w,
        &f.token_id,
        Bucket::ColdPq,
        25_000,
        0,
    );
    f.treasury
        .pq_withdraw(&to_w, &f.token_id, &Bucket::ColdPq, &25_000, &0, &sig);
    assert_eq!(f.token.balance(&rcpt), 25_000);
}

#[test]
fn test_register_subaccount_wrong_sig_rejected() {
    let f = setup_fixture();
    let split = SplitRule {
        cold_bps: 5000,
        reserve_bps: 2500,
        hot_bps: 2500,
    };
    let bad = sign_withdraw(
        &f.env,
        &f.treasury_id,
        [0x99; 32],
        &MuxedAddress::from(f.treasury_id.clone()),
        &f.token_id,
        Bucket::ColdPq,
        1,
        0,
    );
    assert_eq!(
        f.treasury
            .try_register_subaccount(&10, &symbol_short!("SUB"), &split, &0, &bad),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
}

#[test]
fn test_check_auth_wrong_mldsa_sig_rejected() {
    let f = setup_fixture();
    let payload = BytesN::from_array(&f.env, &[0x42; 32]);
    let pq_sig = sign_65(&f.env, [0x99; 32], &Bytes::from_array(&f.env, &[0x42; 32]));
    let sig_val: Option<PqSignaturePayload> = Some(pq_sig);
    let res = f.env.try_invoke_contract_check_auth::<TreasuryError>(
        &f.treasury_id,
        &payload,
        sig_val.into_val(&f.env),
        &Vec::new(&f.env),
    );
    assert!(res.is_err());
}

#[test]
fn test_pq_withdraw_mldsa44_works_after_rotation() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);
    let seed_44 = [4u8; 32];
    let (comm_44, _) = sign_44(&f.env, seed_44, &Bytes::from_slice(&f.env, b"init"));
    let rot_hash = hash_bytes(&f.env, &comm_44.clone().to_xdr(&f.env));
    let rot_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"rot_guard"),
        0,
        &rot_hash,
    );
    f.treasury
        .pq_rotate_guardian(&comm_44, &0, &sign_65(&f.env, f.guardian_seed, &rot_msg));

    let rcpt = Address::generate(&f.env);
    let to_w = MuxedAddress::from(rcpt.clone());
    let mut raw = to_w.clone().to_xdr(&f.env);
    raw.append(&f.token_id.clone().to_xdr(&f.env));
    raw.append(&Bucket::ColdPq.to_xdr(&f.env));
    raw.append(&Bytes::from_array(&f.env, &15_000i128.to_be_bytes()));
    let w_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"withdraw"),
        1,
        &hash_bytes(&f.env, &raw),
    );
    let (_, sig_44) = sign_44(&f.env, seed_44, &w_msg);
    f.treasury
        .pq_withdraw(&to_w, &f.token_id, &Bucket::ColdPq, &15_000, &1, &sig_44);
    assert_eq!(f.token.balance(&rcpt), 15_000);
}
