use ml_dsa::{ExpandedSigningKey, MlDsa44, MlDsa65, MlDsa87};
use parsec_hidden_limits::{LimitsProof, ParsecHiddenLimits, ParsecHiddenLimitsClient};
use parsec_price_guard::{GuardError, OracleConfig, ParsecPriceGuard, ParsecPriceGuardClient};
use parsec_treasury::{
    authorize_delegated_contexts, DataKey, ParsecTreasury, ParsecTreasuryClient, PaymentApproval,
    TreasuryError,
};
use parsec_types::ShownLimits;
use parsec_types::{
    build_leak_report_message, build_pq_action_message, compute_pk_hash, hash_bytes, AgentPolicy,
    Asset, Bucket, HiddenLimits, KeySignature, PqKeyCommitment, PqParamSet, PqSignaturePayload,
    PriceData, SplitRule,
};
use soroban_sdk::{
    address_payload::AddressPayload,
    auth::{
        Context, ContractContext, ContractExecutable, CreateContractHostFnContext,
        CustomAccountInterface,
    },
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    symbol_short,
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::{
        InvokeContractArgs, ScAddress, ScVal, SorobanAddressCredentials,
        SorobanAddressCredentialsWithDelegates, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials,
        SorobanDelegateSignature, StringM, ToXdr, VecM,
    },
    Address, Bytes, BytesN, Env, IntoVal, MuxedAddress, Symbol, TryFromVal, Val, Vec,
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

/// ML-DSA-65 seed of the price guard guardian in the fixture (the offline vault custody key on Testnet).
const PRICE_GUARD_SEED: [u8; 32] = [0x31; 32];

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
    reconciler: Address,
}

fn setup_fixture<'a>() -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let oracle_id = env.register(MockOracle, ());
    // XLM = $0.25 (14 decimals)
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990);

    let guard_id = env.register(
        ParsecPriceGuard,
        (
            &commitment_65(&env, PRICE_GUARD_SEED),
            &vec![
                &env,
                OracleConfig {
                    oracle: oracle_id.clone(),
                    max_staleness_secs: 300,
                },
            ],
            1u32,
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
    // Test-only shortcut equivalent to a guardian-signed `pq_register_token(token, "XLM")`. It
    // stays outside the PQ nonce sequence so the governance tests keep their nonces;
    // `pq_register_token` itself is covered by `test_pq_register_token_and_usdc_priced_as_xlm_rejected`.
    // Same shortcut for a guardian-signed `pq_set_reconciler(reconciler)`; `pq_set_reconciler`
    // itself is covered by `test_reconcile_requires_guardian_registered_reconciler`.
    let reconciler = Address::generate(&env);
    env.as_contract(&treasury_id, || {
        env.storage().persistent().set(
            &DataKey::TokenSymbol(token_id.clone()),
            &symbol_short!("XLM"),
        );
        env.storage()
            .instance()
            .set(&DataKey::Reconciler, &reconciler);
    });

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
        reconciler,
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
fn test_agent_spend_happy_path_and_rolling_24_hour_cap() {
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
        key_signs: false,
        hidden: HiddenLimits::No,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);

    // 4 XLM = 40_000_000 stroops * $0.25 = $1.00 (10_000_000 e7)
    let to_w = MuxedAddress::from(recipient.clone());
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

    // Midnight is no fresh start: 1_036_800 begins a new UTC day, 10 hours after the first spend.
    let at = |now: u64| {
        f.env.ledger().set_timestamp(now);
        MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &now);
    };
    at(1_036_800 + 60);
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
    assert_eq!(f.treasury.get_agent_daily_spend(&agent), 10_000_000);

    // The first spend stops counting once its clock hour is more than 24 hours old.
    at(1_000_000 + 90_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&agent), 0);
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
        key_signs: false,
        hidden: HiddenLimits::No,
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
        key_signs: false,
        hidden: HiddenLimits::No,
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
        key_signs: false,
        hidden: HiddenLimits::No,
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

/// Stand-in for an agent's own signing account (a G... key or smart wallet). It approves every
/// payload the vault delegates to it, so the tests below isolate the vault's own scope checks.
#[contract]
pub struct AgentKeyAccount;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum AgentKeyError {
    Rejected = 1,
}

#[contractimpl]
impl CustomAccountInterface for AgentKeyAccount {
    type Signature = ();
    type Error = AgentKeyError;

    fn __check_auth(
        _env: Env,
        _signature_payload: Hash<32>,
        _signatures: (),
        _auth_contexts: Vec<Context>,
    ) -> Result<(), AgentKeyError> {
        Ok(())
    }
}

/// A `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES` entry: `account` (the vault) authorizes
/// `contract.fn_name(args)` with no PQ signature, delegating authentication to `delegate`.
fn delegated_entry(
    env: &Env,
    account: &Address,
    delegate: &Address,
    contract: &Address,
    fn_name: &str,
    args: Vec<Val>,
    nonce: i64,
) -> SorobanAuthorizationEntry {
    let account_addr: ScAddress = account.clone().into();
    let sc_args: std::vec::Vec<ScVal> = args
        .iter()
        .map(|v| ScVal::try_from_val(env, &v).unwrap())
        .collect();
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(
            SorobanAddressCredentialsWithDelegates {
                address_credentials: SorobanAddressCredentials {
                    address: account_addr,
                    nonce,
                    signature_expiration_ledger: 1_000,
                    signature: ScVal::Void,
                },
                delegates: std::vec![SorobanDelegateSignature {
                    address: delegate.clone().into(),
                    signature: ScVal::Void,
                    nested_delegates: VecM::default(),
                }]
                .try_into()
                .unwrap(),
            },
        ),
        root_invocation: SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: contract.clone().into(),
                function_name: StringM::try_from(fn_name).unwrap().into(),
                args: sc_args.try_into().unwrap(),
            }),
            sub_invocations: VecM::default(),
        },
    }
}

fn agent_policy(env: &Env, agent: &Address, rcpt: &Address, expires_at: u64) -> AgentPolicy {
    AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 100_000_000,
        per_tx_usd_cap_e7: 100_000_000,
        min_interval_secs: 0,
        allowlist: vec![env, rcpt.clone()],
        expires_at,
        revoked: false,
        key_signs: false,
        hidden: HiddenLimits::No,
    }
}

/// Deposits 100 XLM (10 XLM AgentHot), registers `delegate` as an agent (nonce 0) and the
/// vault-level delegated-spend policy for `agent = vault` (nonce 1). Returns (delegate, rcpt).
fn setup_delegated(f: &Fixture, delegate_expires_at: u64) -> (Address, Address) {
    deposit_for_agent(f, 1_000_000_000, 4021);
    let delegate = f.env.register(AgentKeyAccount, ());
    let rcpt = Address::generate(&f.env);
    let p_delegate = agent_policy(&f.env, &delegate, &rcpt, delegate_expires_at);
    let s0 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p_delegate, 0);
    f.treasury.pq_set_agent_policy(&p_delegate, &0, &s0);
    let p_vault = agent_policy(&f.env, &f.treasury_id, &rcpt, 2_000_000);
    let s1 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p_vault, 1);
    f.treasury.pq_set_agent_policy(&p_vault, &1, &s1);
    (delegate, rcpt)
}

fn spend_args(f: &Fixture, rcpt: &Address, amount: i128) -> Vec<Val> {
    (
        f.treasury_id.clone(),
        f.token_id.clone(),
        MuxedAddress::from(rcpt.clone()),
        amount,
        symbol_short!("XLM"),
    )
        .into_val(&f.env)
}

fn check_auth_with(
    f: &Fixture,
    contexts: Vec<Context>,
) -> Result<(), Result<TreasuryError, soroban_sdk::InvokeError>> {
    let none_sig: Option<PqSignaturePayload> = None;
    f.env.try_invoke_contract_check_auth::<TreasuryError>(
        &f.treasury_id,
        &BytesN::from_array(&f.env, &[0x55; 32]),
        none_sig.into_val(&f.env),
        &contexts,
    )
}

#[test]
fn test_cap71_delegated_agent_spend_accepted_via_address_with_delegates() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);

    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &rcpt, 4_000_000),
        1,
    )]);
    // 0.4 XLM at $0.25 = $0.10 (1_000_000 e7), bounded by the vault-level delegated policy.
    let usd = f.treasury.agent_spend(
        &f.treasury_id,
        &f.token_id,
        MuxedAddress::from(rcpt.clone()),
        &4_000_000,
        &symbol_short!("XLM"),
    );
    assert_eq!(usd, 1_000_000);
    assert_eq!(f.token.balance(&rcpt), 4_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&f.treasury_id), 1_000_000);
    assert_eq!(
        f.treasury.get_bucket_balances(&f.token_id).agent_hot,
        100_000_000 - 4_000_000
    );
}

#[test]
fn test_cap71_delegated_sac_transfer_drain_of_vault_rejected_end_to_end() {
    let f = setup_fixture();
    let (delegate, _rcpt) = setup_delegated(&f, 2_000_000);
    let attacker = Address::generate(&f.env);
    let all_funds = f.token.balance(&f.treasury_id);
    assert_eq!(all_funds, 1_000_000_000);

    // A compromised agent signs SAC.transfer(vault, attacker, ALL_FUNDS) as a vault delegate.
    let args: Vec<Val> = (f.treasury_id.clone(), attacker.clone(), all_funds).into_val(&f.env);
    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.token_id,
        "transfer",
        args,
        2,
    )]);
    assert!(f
        .token
        .try_transfer(&f.treasury_id, &attacker, &all_funds)
        .is_err());
    assert_eq!(f.token.balance(&attacker), 0);
    assert_eq!(f.token.balance(&f.treasury_id), all_funds);
    let bals = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(bals.cold_pq, 700_000_000);
    assert_eq!(bals.tax_reserve, 200_000_000);
}

#[test]
fn test_cap71_delegated_approve_rejected_end_to_end() {
    let f = setup_fixture();
    let (delegate, _rcpt) = setup_delegated(&f, 2_000_000);
    let attacker = Address::generate(&f.env);
    let args: Vec<Val> = (
        f.treasury_id.clone(),
        attacker.clone(),
        1_000_000_000i128,
        500u32,
    )
        .into_val(&f.env);
    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.token_id,
        "approve",
        args,
        3,
    )]);
    assert!(f
        .token
        .try_approve(&f.treasury_id, &attacker, &1_000_000_000, &500)
        .is_err());
    assert_eq!(f.token.allowance(&f.treasury_id, &attacker), 0);
}

#[test]
fn test_cap71_delegated_spend_to_recipient_outside_delegate_allowlist_rejected() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let other = Address::generate(&f.env);
    // Widen only the vault-level policy; the delegate's own allowlist still holds just `rcpt`.
    let mut p_vault = agent_policy(&f.env, &f.treasury_id, &rcpt, 2_000_000);
    p_vault.allowlist.push_back(other.clone());
    let s2 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p_vault, 2);
    f.treasury.pq_set_agent_policy(&p_vault, &2, &s2);

    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &other, 1_000_000),
        4,
    )]);
    assert!(f
        .treasury
        .try_agent_spend(
            &f.treasury_id,
            &f.token_id,
            MuxedAddress::from(other.clone()),
            &1_000_000,
            &symbol_short!("XLM"),
        )
        .is_err());
    assert_eq!(f.token.balance(&other), 0);
}

#[test]
fn test_cap71_check_auth_rejects_every_context_outside_the_delegated_scope() {
    let f = setup_fixture();
    let (_delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let attacker = Address::generate(&f.env);
    let other_contract = Address::generate(&f.env);
    let unregistered_token = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    let ctx = |contract: &Address, fn_name: &str, args: Vec<Val>| {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&f.env, fn_name),
            args,
        })
    };
    let withdraw_args: Vec<Val> = (
        MuxedAddress::from(attacker.clone()),
        f.token_id.clone(),
        Bucket::ColdPq,
        700_000_000i128,
        2u64,
    )
        .into_val(&f.env);
    let transfer_args: Vec<Val> =
        (f.treasury_id.clone(), rcpt.clone(), 1_000_000i128).into_val(&f.env);
    let approve_args: Vec<Val> = (
        f.treasury_id.clone(),
        attacker.clone(),
        1_000_000_000i128,
        500u32,
    )
        .into_val(&f.env);
    let transfer_from_other: Vec<Val> =
        (attacker.clone(), rcpt.clone(), 1_000_000i128).into_val(&f.env);
    let transfer_four_args: Vec<Val> =
        (f.treasury_id.clone(), rcpt.clone(), 1_000_000i128, 1u32).into_val(&f.env);
    let transfer_from_args: Vec<Val> = (
        rcpt.clone(),
        f.treasury_id.clone(),
        rcpt.clone(),
        1_000_000i128,
    )
        .into_val(&f.env);
    let burn_args: Vec<Val> = (f.treasury_id.clone(), 1_000_000i128).into_val(&f.env);
    let spend_for_other_agent: Vec<Val> = (
        rcpt.clone(),
        f.token_id.clone(),
        MuxedAddress::from(rcpt.clone()),
        1_000_000i128,
        symbol_short!("XLM"),
    )
        .into_val(&f.env);

    let rejected: std::vec::Vec<Vec<Context>> = std::vec![
        Vec::new(&f.env),
        // Only `transfer` is allowed on a token, and only on a guardian-registered one.
        vec![&f.env, ctx(&f.token_id, "approve", approve_args)],
        vec![
            &f.env,
            ctx(&f.token_id, "transfer_from", transfer_from_args)
        ],
        vec![&f.env, ctx(&f.token_id, "burn", burn_args)],
        vec![
            &f.env,
            ctx(&unregistered_token, "transfer", transfer_args.clone())
        ],
        vec![
            &f.env,
            ctx(&other_contract, "transfer", transfer_args.clone())
        ],
        // `from` must be the vault, with exactly (from, to, amount).
        vec![&f.env, ctx(&f.token_id, "transfer", transfer_from_other)],
        vec![&f.env, ctx(&f.token_id, "transfer", transfer_four_args)],
        vec![&f.env, ctx(&f.token_id, "transfer", Vec::new(&f.env))],
        // A `transfer` addressed to the vault itself is not a token transfer.
        vec![
            &f.env,
            ctx(&f.treasury_id, "transfer", transfer_args.clone())
        ],
        vec![&f.env, ctx(&f.treasury_id, "pq_withdraw", withdraw_args)],
        vec![
            &f.env,
            ctx(&f.treasury_id, "pq_set_agent_policy", Vec::new(&f.env))
        ],
        vec![
            &f.env,
            ctx(&f.treasury_id, "pq_detach_from_fleet", Vec::new(&f.env))
        ],
        vec![
            &f.env,
            ctx(&f.treasury_id, "pq_register_token", Vec::new(&f.env))
        ],
        vec![
            &f.env,
            ctx(&other_contract, "agent_spend", spend_args(&f, &rcpt, 1))
        ],
        vec![
            &f.env,
            ctx(&f.treasury_id, "agent_spend", spend_for_other_agent)
        ],
        vec![&f.env, ctx(&f.treasury_id, "agent_spend", Vec::new(&f.env))],
        // One out-of-scope context rejects the whole request.
        vec![
            &f.env,
            ctx(&f.treasury_id, "agent_spend", spend_args(&f, &rcpt, 1)),
            ctx(&f.token_id, "approve", transfer_args),
        ],
        vec![
            &f.env,
            Context::CreateContractHostFn(CreateContractHostFnContext {
                executable: ContractExecutable::Wasm(BytesN::from_array(&f.env, &[1; 32])),
                salt: BytesN::from_array(&f.env, &[2; 32]),
            }),
        ],
    ];
    for contexts in rejected {
        assert_eq!(
            check_auth_with(&f, contexts),
            Err(Ok(TreasuryError::DelegateNotAuthorized))
        );
    }
    // A zero or negative direct transfer is rejected as an invalid amount.
    for amount in [0i128, -1] {
        let args: Vec<Val> = (f.treasury_id.clone(), rcpt.clone(), amount).into_val(&f.env);
        assert_eq!(
            check_auth_with(&f, vec![&f.env, ctx(&f.token_id, "transfer", args)]),
            Err(Ok(TreasuryError::InvalidAmount))
        );
    }
}

#[test]
fn test_cap71_delegated_scope_checked_before_lockdown_and_lockdown_blocks_spend_context() {
    let f = setup_fixture();
    let (_delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let lock_hash = hash_bytes(&f.env, &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"));
    let lock_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"lockdown"),
        2,
        &lock_hash,
    );
    f.treasury
        .pq_activate_lockdown(&2, &sign_65(&f.env, f.guardian_seed, &lock_msg));
    let spend_ctx = Context::Contract(ContractContext {
        contract: f.treasury_id.clone(),
        fn_name: Symbol::new(&f.env, "agent_spend"),
        args: spend_args(&f, &rcpt, 1_000_000),
    });
    assert_eq!(
        check_auth_with(&f, vec![&f.env, spend_ctx]),
        Err(Ok(TreasuryError::VaultLockedDown))
    );
}

#[test]
fn test_cap71_revoked_delegate_rejected_end_to_end() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let rev_hash = hash_bytes(&f.env, &delegate.clone().to_xdr(&f.env));
    let rev_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"rev_agent"),
        2,
        &rev_hash,
    );
    f.treasury
        .pq_revoke_agent(&delegate, &2, &sign_65(&f.env, f.guardian_seed, &rev_msg));

    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &rcpt, 4_000_000),
        5,
    )]);
    assert!(f
        .treasury
        .try_agent_spend(
            &f.treasury_id,
            &f.token_id,
            MuxedAddress::from(rcpt.clone()),
            &4_000_000,
            &symbol_short!("XLM"),
        )
        .is_err());
    assert_eq!(f.token.balance(&rcpt), 0);
}

#[test]
fn test_cap71_expired_delegate_rejected_end_to_end() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 1_000_100);
    f.env.ledger().set_timestamp(1_000_200);
    MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &1_000_200);

    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &rcpt, 4_000_000),
        6,
    )]);
    assert!(f
        .treasury
        .try_agent_spend(
            &f.treasury_id,
            &f.token_id,
            MuxedAddress::from(rcpt.clone()),
            &4_000_000,
            &symbol_short!("XLM"),
        )
        .is_err());
    assert_eq!(f.token.balance(&rcpt), 0);
}

#[test]
fn test_cap71_unregistered_delegate_rejected_end_to_end() {
    let f = setup_fixture();
    let (_delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let stranger = f.env.register(AgentKeyAccount, ());
    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &stranger,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &rcpt, 4_000_000),
        7,
    )]);
    assert!(f
        .treasury
        .try_agent_spend(
            &f.treasury_id,
            &f.token_id,
            MuxedAddress::from(rcpt.clone()),
            &4_000_000,
            &symbol_short!("XLM"),
        )
        .is_err());
    assert_eq!(f.token.balance(&rcpt), 0);
}

#[test]
fn test_cap71_each_delegate_has_independent_per_tx_and_daily_limits() {
    let f = setup_fixture();
    let (delegate_a, rcpt) = setup_delegated(&f, 2_000_000);
    // Delegate B: $0.05 per tx, $0.12 per day, same recipient allowlist.
    let delegate_b = f.env.register(AgentKeyAccount, ());
    let mut p_b = agent_policy(&f.env, &delegate_b, &rcpt, 2_000_000);
    p_b.per_tx_usd_cap_e7 = 500_000;
    p_b.daily_usd_cap_e7 = 1_200_000;
    let s2 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p_b, 2);
    f.treasury.pq_set_agent_policy(&p_b, &2, &s2);

    let spend_as = |delegate: &Address, amount: i128, auth_nonce: i64| {
        f.env.set_auths(&[delegated_entry(
            &f.env,
            &f.treasury_id,
            delegate,
            &f.treasury_id,
            "agent_spend",
            spend_args(&f, &rcpt, amount),
            auth_nonce,
        )]);
        f.treasury.try_agent_spend(
            &f.treasury_id,
            &f.token_id,
            MuxedAddress::from(rcpt.clone()),
            &amount,
            &symbol_short!("XLM"),
        )
    };

    // 0.4 XLM = $0.10 is inside the vault-level $10 cap but over B's own $0.05 per-tx cap.
    assert!(spend_as(&delegate_b, 4_000_000, 20).is_err());
    assert_eq!(f.token.balance(&rcpt), 0);
    // 0.2 XLM = $0.05 twice fits B's $0.12 daily cap; a third would make $0.15.
    assert_eq!(spend_as(&delegate_b, 2_000_000, 21), Ok(Ok(500_000)));
    assert_eq!(spend_as(&delegate_b, 2_000_000, 22), Ok(Ok(500_000)));
    assert!(spend_as(&delegate_b, 2_000_000, 23).is_err());
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate_b), 1_000_000);

    // Delegate A keeps its own independent budget.
    assert_eq!(spend_as(&delegate_a, 4_000_000, 24), Ok(Ok(1_000_000)));
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate_a), 1_000_000);
    // The vault-level delegated policy still sees the total of both delegates.
    assert_eq!(f.treasury.get_agent_daily_spend(&f.treasury_id), 2_000_000);
    assert_eq!(f.token.balance(&rcpt), 8_000_000);
}

#[test]
fn test_cap71_delegate_daily_cap_rejected_even_when_vault_policy_allows() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    // Tighten only the delegate: $0.08/day. Vault-level policy stays at $10/day.
    let mut p = agent_policy(&f.env, &delegate, &rcpt, 2_000_000);
    p.daily_usd_cap_e7 = 800_000;
    let s2 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, 2);
    f.treasury.pq_set_agent_policy(&p, &2, &s2);
    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &rcpt, 4_000_000),
        30,
    )]);
    assert!(f
        .treasury
        .try_agent_spend(
            &f.treasury_id,
            &f.token_id,
            MuxedAddress::from(rcpt.clone()),
            &4_000_000,
            &symbol_short!("XLM"),
        )
        .is_err());
    assert_eq!(f.token.balance(&rcpt), 0);
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate), 0);
    assert_eq!(f.treasury.get_agent_daily_spend(&f.treasury_id), 0);
}

// ---------------------------------------------------------------------------------------------
// Bounded direct SAC.transfer through the CAP-71 delegated path (x402 smart-account spend)
// ---------------------------------------------------------------------------------------------

/// `SAC.transfer(vault, to, amount)` authorization context on `token`.
fn transfer_ctx(f: &Fixture, token: &Address, to: &MuxedAddress, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: token.clone(),
        fn_name: symbol_short!("transfer"),
        args: (f.treasury_id.clone(), to.clone(), amount).into_val(&f.env),
    })
}

/// Runs the vault's delegated CAP-71 policy inside its own contract frame with `delegates` as the
/// signing delegates and returns the exact `TreasuryError`. Run it after the end-to-end checks of
/// a test: unlike a failed `require_auth`, an `Err` here does not roll back earlier writes.
fn authorize_as_vault(
    f: &Fixture,
    contexts: Vec<Context>,
    delegates: &[&Address],
) -> Result<(), TreasuryError> {
    let mut signers: Vec<Address> = Vec::new(&f.env);
    for d in delegates {
        signers.push_back((*d).clone());
    }
    f.env.as_contract(&f.treasury_id, || {
        authorize_delegated_contexts(&f.env, &contexts, &signers)
    })
}

/// End to end: `delegate` signs a real `AddressWithDelegates` entry for
/// `token.transfer(vault, to, amount)` and the transfer is invoked on the SAC.
fn direct_transfer_as(
    f: &Fixture,
    token: &Address,
    delegate: &Address,
    to: &MuxedAddress,
    amount: i128,
    auth_nonce: i64,
) -> bool {
    let args: Vec<Val> = (f.treasury_id.clone(), to.clone(), amount).into_val(&f.env);
    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        delegate,
        token,
        "transfer",
        args,
        auth_nonce,
    )]);
    let ok = TokenClient::new(&f.env, token)
        .try_transfer(&f.treasury_id, to, &amount)
        .is_ok();
    f.env.mock_all_auths();
    ok
}

fn assert_tracked(f: &Fixture, cold: i128, reserve: i128, hot: i128) {
    let b = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(
        (b.cold_pq, b.tax_reserve, b.agent_hot, b.total_tracked),
        (cold, reserve, hot, cold + reserve + hot)
    );
}

fn assert_buckets(f: &Fixture, cold: i128, reserve: i128, hot: i128) {
    assert_tracked(f, cold, reserve, hot);
    assert_eq!(f.token.balance(&f.treasury_id), cold + reserve + hot);
}

#[test]
fn test_cap71_delegated_direct_sac_transfer_debits_only_agent_hot() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);

    // 0.5 XLM at $0.25 = $0.125, inside the delegate's $10 per-tx and daily caps.
    let to = MuxedAddress::from(rcpt.clone());
    assert!(direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        5_000_000,
        40
    ));
    assert_eq!(f.token.balance(&rcpt), 5_000_000);
    // AgentHot drops by exactly the amount; ColdPq and TaxReserve are untouched.
    assert_buckets(&f, 700_000_000, 200_000_000, 95_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate), 1_250_000);
    // The vault-level policy (agent = vault) belongs to agent_spend and is not charged here.
    assert_eq!(f.treasury.get_agent_daily_spend(&f.treasury_id), 0);
}

#[test]
fn test_cap71_delegated_direct_sac_transfer_to_muxed_recipient() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    // A muxed `to` (MuxedAddress ScVal) is paid once the guardian listed that sub-account.
    let to = MuxedAddress::new(rcpt.clone(), 4242);
    assert!(!direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        2_000_000,
        40
    ));
    set_payee_ids(&f, &delegate, &rcpt, &[4242], 2);
    assert!(direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        2_000_000,
        41
    ));
    assert_eq!(f.token.balance(&rcpt), 2_000_000);
    assert_buckets(&f, 700_000_000, 200_000_000, 98_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate), 500_000);
}

/// Two agents of one vault draw on the same `AgentHot` money: what one spends, the other cannot.
#[test]
fn test_agents_of_one_vault_share_one_budget() {
    let f = setup_fixture();
    let (first, rcpt) = setup_delegated(&f, 2_000_000);
    let second = f.env.register(AgentKeyAccount, ());
    for (nonce, agent) in [(2u64, &first), (3, &second)] {
        let mut p = agent_policy(&f.env, agent, &rcpt, 2_000_000);
        p.per_tx_usd_cap_e7 = 100_000_000;
        p.daily_usd_cap_e7 = 100_000_000;
        let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, nonce);
        f.treasury.pq_set_agent_policy(&p, &nonce, &sig);
    }
    let to = MuxedAddress::from(rcpt.clone());
    let pay = |agent: &Address, amount: i128, nonce: i64| {
        direct_transfer_as(&f, &f.token_id, agent, &to, amount, nonce)
    };

    // 10 XLM ($2.50) are spendable in this vault; each agent alone may spend $10.
    assert!(pay(&first, 60_000_000, 50));
    assert!(!pay(&second, 60_000_000, 51));
    assert!(pay(&second, 40_000_000, 52));
    assert!(!pay(&first, 1, 53));
    assert!(!pay(&second, 1, 54));
    assert_eq!(f.token.balance(&rcpt), 100_000_000);
    assert_buckets(&f, 700_000_000, 200_000_000, 0);
    assert_eq!(f.treasury.get_agent_daily_spend(&first), 15_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&second), 10_000_000);
}

#[test]
fn test_cap71_delegated_direct_sac_transfer_beyond_agent_hot_cannot_reach_cold_or_reserve() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    // Give the delegate an effectively unlimited USD policy: only AgentHot bounds it now.
    let mut p = agent_policy(&f.env, &delegate, &rcpt, 2_000_000);
    p.per_tx_usd_cap_e7 = i128::MAX / 4;
    p.daily_usd_cap_e7 = i128::MAX / 4;
    let s2 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, 2);
    f.treasury.pq_set_agent_policy(&p, &2, &s2);
    let to = MuxedAddress::from(rcpt.clone());

    // 11 XLM > 10 XLM AgentHot, and the whole 100 XLM vault: both fail, nothing moves.
    for (amount, nonce) in [(110_000_000i128, 42i64), (1_000_000_000, 43)] {
        assert!(!direct_transfer_as(
            &f,
            &f.token_id,
            &delegate,
            &to,
            amount,
            nonce
        ));
    }
    assert_eq!(f.token.balance(&rcpt), 0);
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate), 0);

    // Exactly the whole AgentHot bucket still works, and then AgentHot is empty.
    assert!(direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        100_000_000,
        44
    ));
    assert_buckets(&f, 700_000_000, 200_000_000, 0);
    assert!(!direct_transfer_as(&f, &f.token_id, &delegate, &to, 1, 45));
    assert_buckets(&f, 700_000_000, 200_000_000, 0);

    // Exact error: InsufficientBucketBalance (#15).
    assert_eq!(
        authorize_as_vault(
            &f,
            vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 1_000_000)],
            &[&delegate]
        ),
        Err(TreasuryError::InsufficientBucketBalance)
    );
}

#[test]
fn test_cap71_delegated_direct_sac_transfer_over_per_tx_cap_rejected() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let to = MuxedAddress::from(rcpt.clone());
    // 50 XLM at $0.25 = $12.50 > the delegate's $10 per-tx cap.
    assert!(!direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        500_000_000,
        46
    ));
    assert_eq!(f.token.balance(&rcpt), 0);
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);
    assert_eq!(
        authorize_as_vault(
            &f,
            vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 500_000_000)],
            &[&delegate]
        ),
        Err(TreasuryError::PerTxCapExceeded)
    );
}

#[test]
fn test_cap71_delegated_direct_sac_transfer_to_unlisted_recipient_rejected() {
    let f = setup_fixture();
    let (delegate, _rcpt) = setup_delegated(&f, 2_000_000);
    let attacker = MuxedAddress::from(Address::generate(&f.env));
    assert!(!direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &attacker,
        1_000_000,
        47
    ));
    assert_eq!(f.token.balance(&attacker.address()), 0);
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);
    assert_eq!(
        authorize_as_vault(
            &f,
            vec![&f.env, transfer_ctx(&f, &f.token_id, &attacker, 1_000_000)],
            &[&delegate]
        ),
        Err(TreasuryError::RecipientNotAllowlisted)
    );
}

#[test]
fn test_cap71_delegated_transfer_on_unregistered_token_rejected() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    // A second SAC the vault holds but the guardian never registered.
    let other = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    StellarAssetClient::new(&f.env, &other).mint(&f.treasury_id, &50_000_000);
    let to = MuxedAddress::from(rcpt.clone());
    assert!(!direct_transfer_as(
        &f, &other, &delegate, &to, 1_000_000, 48
    ));
    assert_eq!(TokenClient::new(&f.env, &other).balance(&rcpt), 0);
    assert_eq!(
        TokenClient::new(&f.env, &other).balance(&f.treasury_id),
        50_000_000
    );
    assert_eq!(
        authorize_as_vault(
            &f,
            vec![&f.env, transfer_ctx(&f, &other, &to, 1_000_000)],
            &[&delegate]
        ),
        Err(TreasuryError::DelegateNotAuthorized)
    );
    // Approve on the registered token is out of scope too.
    let approve = Context::Contract(ContractContext {
        contract: f.token_id.clone(),
        fn_name: symbol_short!("approve"),
        args: (f.treasury_id.clone(), rcpt.clone(), 1_000_000i128, 500u32).into_val(&f.env),
    });
    assert_eq!(
        authorize_as_vault(&f, vec![&f.env, approve], &[&delegate]),
        Err(TreasuryError::DelegateNotAuthorized)
    );
}

#[test]
fn test_cap71_delegated_direct_sac_transfer_blocked_by_lockdown_and_velocity() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    // 60 s cooldown for the delegate.
    let mut p = agent_policy(&f.env, &delegate, &rcpt, 2_000_000);
    p.min_interval_secs = 60;
    let s2 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, 2);
    f.treasury.pq_set_agent_policy(&p, &2, &s2);
    let to = MuxedAddress::from(rcpt.clone());

    assert!(direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        1_000_000,
        49
    ));
    // Second transfer in the same second: VelocityLimitExceeded (#11).
    assert!(!direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        1_000_000,
        50
    ));
    assert_buckets(&f, 700_000_000, 200_000_000, 99_000_000);
    assert_eq!(
        authorize_as_vault(
            &f,
            vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 1_000_000)],
            &[&delegate]
        ),
        Err(TreasuryError::VelocityLimitExceeded)
    );

    // Lockdown blocks a direct transfer even after the cooldown (#6).
    f.env.ledger().set_timestamp(1_000_100);
    MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &1_000_090);
    let lock_hash = hash_bytes(&f.env, &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"));
    let lock_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"lockdown"),
        3,
        &lock_hash,
    );
    f.treasury
        .pq_activate_lockdown(&3, &sign_65(&f.env, f.guardian_seed, &lock_msg));
    assert!(!direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        1_000_000,
        51
    ));
    assert_buckets(&f, 700_000_000, 200_000_000, 99_000_000);
    assert_eq!(
        authorize_as_vault(
            &f,
            vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 1_000_000)],
            &[&delegate]
        ),
        Err(TreasuryError::VaultLockedDown)
    );
}

#[test]
fn test_cap71_delegated_agent_spend_and_direct_transfer_debit_agent_hot_once_each() {
    let f = setup_fixture();
    let (delegate, rcpt) = setup_delegated(&f, 2_000_000);
    let to = MuxedAddress::from(rcpt.clone());
    // Delegated agent_spend (debited inside agent_spend only) ...
    f.env.set_auths(&[delegated_entry(
        &f.env,
        &f.treasury_id,
        &delegate,
        &f.treasury_id,
        "agent_spend",
        spend_args(&f, &rcpt, 4_000_000),
        52,
    )]);
    f.treasury.agent_spend(
        &f.treasury_id,
        &f.token_id,
        to.clone(),
        &4_000_000,
        &symbol_short!("XLM"),
    );
    f.env.mock_all_auths();
    assert_buckets(&f, 700_000_000, 200_000_000, 96_000_000);
    // ... then a direct transfer (debited inside __check_auth only).
    assert!(direct_transfer_as(
        &f,
        &f.token_id,
        &delegate,
        &to,
        6_000_000,
        53
    ));
    assert_buckets(&f, 700_000_000, 200_000_000, 90_000_000);
    assert_eq!(f.token.balance(&rcpt), 10_000_000);
    // The delegate's own daily budget sees both: $0.10 + $0.15.
    assert_eq!(f.treasury.get_agent_daily_spend(&delegate), 2_500_000);
}

#[test]
fn test_reconcile_requires_guardian_registered_reconciler() {
    let f = setup_fixture();
    let sender = Address::generate(&f.env);
    f.token_admin.mint(&sender, &10_000_000);
    f.token.transfer(
        &sender,
        MuxedAddress::new(f.treasury_id.clone(), 7777),
        &10_000_000,
    );
    assert_eq!(f.treasury.get_reconciler(), Some(f.reconciler.clone()));

    // A third party without the reconciler's signature cannot attribute the balance.
    f.env.set_auths(&[]);
    let tx_ref = BytesN::from_array(&f.env, &[0x31; 32]);
    assert!(f
        .treasury
        .try_reconcile_direct_muxed_deposit(&7777, &f.token_id, &10_000_000, &tx_ref)
        .is_err());
    assert_eq!(f.treasury.get_subaccount_total(&7777, &f.token_id), 0);

    // Guardian rotates the reconciler with ML-DSA-65 (`set_recon`).
    f.env.mock_all_auths();
    let new_reconciler = Address::generate(&f.env);
    let msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"set_recon"),
        0,
        &hash_bytes(&f.env, &new_reconciler.clone().to_xdr(&f.env)),
    );
    f.treasury
        .pq_set_reconciler(&new_reconciler, &0, &sign_65(&f.env, f.guardian_seed, &msg));
    assert_eq!(f.treasury.get_reconciler(), Some(new_reconciler.clone()));
    assert_eq!(f.treasury.get_nonce(), 1);

    f.treasury
        .reconcile_direct_muxed_deposit(&7777, &f.token_id, &10_000_000, &tx_ref);
    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, new_reconciler);
    assert_eq!(
        f.treasury.get_subaccount_total(&7777, &f.token_id),
        10_000_000
    );

    // A wrong guardian key cannot hand the role to an attacker.
    let attacker = Address::generate(&f.env);
    let bad_msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"set_recon"),
        1,
        &hash_bytes(&f.env, &attacker.clone().to_xdr(&f.env)),
    );
    assert_eq!(
        f.treasury
            .try_pq_set_reconciler(&attacker, &1, &sign_65(&f.env, [0x44; 32], &bad_msg)),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
    assert_eq!(f.treasury.get_reconciler(), Some(new_reconciler));
}

#[test]
fn test_reconcile_without_registered_reconciler_rejected() {
    let f = setup_fixture();
    f.env.as_contract(&f.treasury_id, || {
        f.env.storage().instance().remove(&DataKey::Reconciler);
    });
    assert_eq!(f.treasury.get_reconciler(), None);
    assert_eq!(
        f.treasury.try_reconcile_direct_muxed_deposit(
            &1,
            &f.token_id,
            &1,
            &BytesN::from_array(&f.env, &[0x01; 32])
        ),
        Err(Ok(TreasuryError::ReconcilerNotSet))
    );
}

fn sign_register_token(
    f: &Fixture,
    token: &Address,
    symbol: &Symbol,
    nonce: u64,
    seed: [u8; 32],
) -> PqSignaturePayload {
    let mut raw = token.clone().to_xdr(&f.env);
    raw.append(&symbol.clone().to_xdr(&f.env));
    let msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"reg_token"),
        nonce,
        &hash_bytes(&f.env, &raw),
    );
    sign_65(&f.env, seed, &msg)
}

#[test]
fn test_pq_register_token_and_usdc_priced_as_xlm_rejected() {
    let f = setup_fixture();
    let usdc_id = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    let xlm = symbol_short!("XLM");
    let usdc = symbol_short!("USDC");

    // Guardian binds XLM_SAC -> "XLM" and USDC_SAC -> "USDC".
    let s0 = sign_register_token(&f, &f.token_id, &xlm, 0, f.guardian_seed);
    f.treasury.pq_register_token(&f.token_id, &xlm, &0, &s0);
    let s1 = sign_register_token(&f, &usdc_id, &usdc, 1, f.guardian_seed);
    f.treasury.pq_register_token(&usdc_id, &usdc, &1, &s1);
    assert_eq!(f.treasury.get_token_symbol(&f.token_id), Some(xlm.clone()));
    assert_eq!(f.treasury.get_token_symbol(&usdc_id), Some(usdc.clone()));

    // Replay and wrong-key registrations are rejected.
    assert_eq!(
        f.treasury.try_pq_register_token(&usdc_id, &xlm, &1, &s1),
        Err(Ok(TreasuryError::InvalidNonce))
    );
    let bad = sign_register_token(&f, &usdc_id, &xlm, 2, [0x99; 32]);
    assert_eq!(
        f.treasury.try_pq_register_token(&usdc_id, &xlm, &2, &bad),
        Err(Ok(TreasuryError::PqAuthFailed))
    );

    // Fund USDC AgentHot and authorize an agent.
    let depositor = Address::generate(&f.env);
    StellarAssetClient::new(&f.env, &usdc_id).mint(&depositor, &1_000_000_000);
    f.treasury.deposit_muxed(
        &depositor,
        MuxedAddress::new(f.treasury_id.clone(), 4021),
        &usdc_id,
        &1_000_000_000,
    );
    let agent = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);
    let policy = agent_policy(&f.env, &agent, &rcpt, 2_000_000);
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 2);
    f.treasury.pq_set_agent_policy(&policy, &2, &sig);

    // USDC priced as XLM is rejected before the price guard is consulted.
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &usdc_id,
            MuxedAddress::from(rcpt.clone()),
            &10_000_000,
            &xlm
        ),
        Err(Ok(TreasuryError::InvalidAssetSymbol))
    );
    // An unregistered token is rejected outright.
    let rogue = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &rogue,
            MuxedAddress::from(rcpt.clone()),
            &10_000_000,
            &xlm
        ),
        Err(Ok(TreasuryError::TokenNotRegistered))
    );
    assert_eq!(f.treasury.get_token_symbol(&rogue), None);
    // The registered pairing still works and nothing moved on the rejected attempts.
    f.treasury.agent_spend(
        &agent,
        &usdc_id,
        MuxedAddress::from(rcpt.clone()),
        &10_000_000,
        &usdc,
    );
    assert_eq!(
        TokenClient::new(&f.env, &usdc_id).balance(&rcpt),
        10_000_000
    );
}
#[test]
fn test_register_token_payload_matches_sdk_vector() {
    // Same inputs as packages/sdk/test (buildRegisterTokenPayloadHash parity vector).
    let env = Env::default();
    let token = Address::from_str(
        &env,
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    );
    let mut raw = token.to_xdr(&env);
    raw.append(&symbol_short!("XLM").to_xdr(&env));
    let expected: [u8; 32] = [
        0xb9, 0x95, 0x6f, 0x5f, 0x57, 0x8e, 0xa7, 0x48, 0xd5, 0x73, 0x5a, 0x78, 0x7c, 0xbc, 0x63,
        0x62, 0x68, 0x3e, 0x8a, 0xae, 0xfb, 0x62, 0x15, 0xfa, 0xb2, 0x25, 0x32, 0x92, 0x5c, 0x5d,
        0x63, 0x6d,
    ];
    assert_eq!(hash_bytes(&env, &raw).to_array(), expected);
}

#[test]
fn test_owner_orders_match_sdk_vectors() {
    // Same inputs as packages/sdk/test/vault-actions.test.ts.
    let env = Env::default();
    let agent = Address::from_str(
        &env,
        "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
    );
    let xlm = Address::from_str(
        &env,
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    );
    let hex = |raw: &Bytes| -> std::string::String {
        hash_bytes(&env, raw)
            .to_array()
            .iter()
            .map(|b| std::format!("{b:02x}"))
            .collect()
    };

    let approval = PaymentApproval {
        agent: agent.clone(),
        token: xlm.clone(),
        to: MuxedAddress::from_str(
            &env,
            "MBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OAAAAAAAAAAAJUMAU",
        ),
        amount: 10_000_000,
        valid_until: 1_800_000_000,
    };
    assert_eq!(
        hex(&approval.to_xdr(&env)),
        "1424449e400719f879c9036eb92fd2b706854666a493dd667196676be5b85c32"
    );

    let mut ids = agent.to_xdr(&env);
    ids.append(&xlm.to_xdr(&env));
    ids.append(&vec![&env, 1u64, 77].to_xdr(&env));
    assert_eq!(
        hex(&ids),
        "a3dc0bcbe756b7dac6c2bb78c3ccff54f6036252f00363b6f9f29944405ec5de"
    );
    assert_eq!(
        hex(&None::<Address>.to_xdr(&env)),
        "b40711a88c7039756fb8a73827eabe2c0fe5a0346ca7e0a104adc0fc764f528d"
    );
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
        key_signs: false,
        hidden: HiddenLimits::No,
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
        key_signs: false,
        hidden: HiddenLimits::No,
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
        key_signs: false,
        hidden: HiddenLimits::No,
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
        key_signs: false,
        hidden: HiddenLimits::No,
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
        key_signs: false,
        hidden: HiddenLimits::No,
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

// ---------------------------------------------------------------------------------------------
// PQ guardian path of `__check_auth`: time-locked TaxReserve + bucket accounting.
// ---------------------------------------------------------------------------------------------

fn pq_sig_over(f: &Fixture, payload: &BytesN<32>) -> Option<PqSignaturePayload> {
    Some(sign_65(
        &f.env,
        f.guardian_seed,
        &Bytes::from_array(&f.env, &payload.to_array()),
    ))
}

/// Runs the vault's `__check_auth` with a valid guardian ML-DSA-65 signature over `contexts`.
fn pq_check_auth(
    f: &Fixture,
    contexts: Vec<Context>,
) -> Result<(), Result<TreasuryError, soroban_sdk::InvokeError>> {
    let payload = BytesN::from_array(&f.env, &[0x42; 32]);
    f.env.try_invoke_contract_check_auth::<TreasuryError>(
        &f.treasury_id,
        &payload,
        pq_sig_over(f, &payload).into_val(&f.env),
        &contexts,
    )
}

fn approve_ctx(f: &Fixture, spender: &Address, amount: i128) -> Context {
    Context::Contract(ContractContext {
        contract: f.token_id.clone(),
        fn_name: symbol_short!("approve"),
        args: (f.treasury_id.clone(), spender.clone(), amount, 10_000u32).into_val(&f.env),
    })
}

/// End to end: the guardian signs a real `SorobanAuthorizationEntry` for
/// `SAC.transfer(vault, to, amount)` and the transfer is invoked on the SAC.
fn pq_signed_transfer(f: &Fixture, to: &Address, amount: i128, auth_nonce: i64) -> bool {
    use soroban_sdk::xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, Limits, WriteXdr,
    };
    let args: Vec<Val> = (
        f.treasury_id.clone(),
        MuxedAddress::from(to.clone()),
        amount,
    )
        .into_val(&f.env);
    let sc_args: std::vec::Vec<ScVal> = args
        .iter()
        .map(|v| ScVal::try_from_val(&f.env, &v).unwrap())
        .collect();
    let invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: f.token_id.clone().into(),
            function_name: StringM::try_from("transfer").unwrap().into(),
            args: sc_args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    };
    let expiration = f.env.ledger().sequence() + 100;
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: XdrHash(f.env.ledger().network_id().to_array()),
        nonce: auth_nonce,
        signature_expiration_ledger: expiration,
        invocation: invocation.clone(),
    });
    let preimage_bytes = WriteXdr::to_xdr(&preimage, Limits::none()).unwrap();
    let digest: BytesN<32> = f
        .env
        .crypto()
        .sha256(&Bytes::from_slice(&f.env, &preimage_bytes))
        .into();
    let sig_val: Val = pq_sig_over(f, &digest).into_val(&f.env);
    let account: ScAddress = f.treasury_id.clone().into();
    f.env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account,
            nonce: auth_nonce,
            signature_expiration_ledger: expiration,
            signature: ScVal::try_from_val(&f.env, &sig_val).unwrap(),
        }),
        root_invocation: invocation,
    }]);
    let ok = f
        .token
        .try_transfer(&f.treasury_id, MuxedAddress::from(to.clone()), &amount)
        .is_ok();
    f.env.mock_all_auths();
    ok
}

#[test]
fn test_pq_check_auth_cannot_drain_tax_reserve_before_unlock_and_succeeds_after() {
    let f = setup_fixture();
    // 100 XLM -> ColdPq 70, TaxReserve 20, AgentHot 10; TaxReserve unlocks at 1_001_000.
    deposit_for_agent(&f, 1_000_000_000, 4021);
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);
    let to = Address::generate(&f.env);
    let spender = Address::generate(&f.env);

    // Before unlock: the full vault balance can be neither transferred nor approved.
    assert_eq!(
        pq_check_auth(
            &f,
            vec![
                &f.env,
                transfer_ctx(
                    &f,
                    &f.token_id,
                    &MuxedAddress::from(to.clone()),
                    1_000_000_000
                )
            ]
        ),
        Err(Ok(TreasuryError::TaxReserveLocked))
    );
    assert_eq!(
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 1_000_000_000)]),
        Err(Ok(TreasuryError::TaxReserveLocked))
    );
    // End to end the real SAC.transfer of the full balance fails, and nothing moves.
    assert!(!pq_signed_transfer(&f, &to, 1_000_000_000, 11));
    assert_eq!(f.token.balance(&to), 0);
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);

    // An approve plus a transfer in one authorization cannot add up past the unlocked buckets.
    assert_eq!(
        pq_check_auth(
            &f,
            vec![
                &f.env,
                approve_ctx(&f, &spender, 400_000_000),
                transfer_ctx(
                    &f,
                    &f.token_id,
                    &MuxedAddress::from(to.clone()),
                    500_000_000
                )
            ]
        ),
        Err(Ok(TreasuryError::TaxReserveLocked))
    );

    // A real PQ-signed SAC.transfer of 75 XLM succeeds and is debited ColdPq first, then AgentHot.
    assert!(pq_signed_transfer(&f, &to, 750_000_000, 12));
    assert_eq!(f.token.balance(&to), 750_000_000);
    assert_buckets(&f, 0, 200_000_000, 50_000_000);
    // 6 XLM > the 5 XLM still unlocked: rejected, TaxReserve stays locked.
    assert!(!pq_signed_transfer(&f, &to, 60_000_000, 13));
    assert_buckets(&f, 0, 200_000_000, 50_000_000);

    // At tax_unlock_timestamp the same guardian can move the remaining 25 XLM, TaxReserve included.
    f.env.ledger().set_timestamp(1_001_000);
    assert!(pq_signed_transfer(&f, &to, 250_000_000, 14));
    assert_eq!(f.token.balance(&to), 1_000_000_000);
    assert_buckets(&f, 0, 0, 0);
}

#[test]
fn test_pq_check_auth_after_unlock_approve_and_transfer_can_use_full_balance() {
    let f = setup_fixture();
    deposit_for_agent(&f, 1_000_000_000, 4021);
    f.env.ledger().set_timestamp(1_001_000);
    let spender = Address::generate(&f.env);
    assert_eq!(
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 400_000_000)]),
        Ok(())
    );
    let to = MuxedAddress::from(Address::generate(&f.env));
    assert_eq!(
        pq_check_auth(
            &f,
            vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 600_000_000)]
        ),
        Ok(())
    );
    // Debited ColdPq, then AgentHot, then the unlocked TaxReserve.
    let b = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(
        (b.cold_pq, b.tax_reserve, b.agent_hot, b.total_tracked),
        (0, 0, 0, 0)
    );
}

#[test]
fn test_pq_check_auth_untracked_tokens_and_foreign_transfers_unaffected() {
    let f = setup_fixture();
    deposit_for_agent(&f, 1_000_000_000, 4021);
    // A token the vault does not track, and a transfer whose `from` is another account.
    let other_token = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    let stranger = Address::generate(&f.env);
    let untracked = Context::Contract(ContractContext {
        contract: other_token,
        fn_name: symbol_short!("transfer"),
        args: (f.treasury_id.clone(), stranger.clone(), 5_000_000_000i128).into_val(&f.env),
    });
    let foreign = Context::Contract(ContractContext {
        contract: f.token_id.clone(),
        fn_name: symbol_short!("transfer"),
        args: (stranger.clone(), f.treasury_id.clone(), 5_000_000_000i128).into_val(&f.env),
    });
    assert_eq!(pq_check_auth(&f, vec![&f.env, untracked, foreign]), Ok(()));
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);
}

#[test]
fn test_compromised_agent_cannot_swap_price_guard_oracle_to_bypass_usd_cap() {
    let f = setup_fixture();
    deposit_for_agent(&f, 10_000_000_000, 4021); // 1,000 XLM -> AgentHot 100 XLM
    let agent = Address::generate(&f.env);
    let rcpt = Address::generate(&f.env);
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 50_000_000,  // $5.00
        per_tx_usd_cap_e7: 10_000_000, // $1.00
        min_interval_secs: 0,
        allowlist: vec![&f.env, rcpt.clone()],
        expires_at: 2_000_000,
        revoked: false,
        key_signs: false,
        hidden: HiddenLimits::No,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);
    let to = MuxedAddress::from(rcpt.clone());
    let xlm = symbol_short!("XLM");

    // 20 XLM at $0.25 = $5.00 > $1.00 per-tx cap.
    assert_eq!(
        f.treasury
            .try_agent_spend(&agent, &f.token_id, &to, &200_000_000, &xlm),
        Err(Ok(TreasuryError::PerTxCapExceeded))
    );

    // The attacker holds the agent and sponsor keys (every classical require_auth passes under
    // mock_all_auths) and deploys an oracle that prices XLM at $0.00001. The price guard has no
    // Address admin; its own ML-DSA key fails the guardian commitment.
    let rigged = f.env.register(MockOracle, ());
    MockOracleClient::new(&f.env, &rigged).set(&14, &1_000_000_000, &999_990);
    let guard = ParsecPriceGuardClient::new(&f.env, &f._guard_id);
    let swap = vec![
        &f.env,
        OracleConfig {
            oracle: rigged,
            max_staleness_secs: 300,
        },
    ];
    let msg = build_pq_action_message(
        &f.env,
        &f._guard_id,
        &Bytes::from_slice(&f.env, b"set_oracles"),
        0,
        &hash_bytes(&f.env, &swap.clone().to_xdr(&f.env)),
    );
    let forged = sign_65(&f.env, [0x66; 32], &msg);
    assert_eq!(
        guard.try_pq_set_oracles(&swap, &0, &forged),
        Err(Ok(GuardError::PqAuthFailed))
    );
    // Even the vault custody guardian cannot: the guard trusts only its own guardian commitment.
    let vault_signed = sign_65(&f.env, f.guardian_seed, &msg);
    assert_eq!(
        guard.try_pq_set_oracles(&swap, &0, &vault_signed),
        Err(Ok(GuardError::PqAuthFailed))
    );
    assert_eq!(guard.get_oracles().get(0).unwrap().oracle, f.oracle_id);

    // The $1 cap still holds: 20 XLM is still blocked, 2 XLM ($0.50) still passes.
    assert_eq!(
        f.treasury
            .try_agent_spend(&agent, &f.token_id, &to, &200_000_000, &xlm),
        Err(Ok(TreasuryError::PerTxCapExceeded))
    );
    assert_eq!(
        f.treasury
            .agent_spend(&agent, &f.token_id, &to, &20_000_000, &xlm),
        5_000_000
    );
}

#[test]
fn test_pq_allowance_is_debited_so_separate_signatures_cannot_reach_tax_reserve() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);
    let spender = Address::generate(&f.env);
    let to = MuxedAddress::from(Address::generate(&f.env));

    // First signature: an allowance over all of ColdPq + AgentHot uses those buckets up.
    assert_eq!(
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 80_000)]),
        Ok(())
    );
    assert_tracked(&f, 0, 20_000, 0);
    // Second signature: nothing but the locked reserve is left to transfer, approve or burn.
    let burn = |amount: i128| {
        Context::Contract(ContractContext {
            contract: f.token_id.clone(),
            fn_name: symbol_short!("burn"),
            args: (f.treasury_id.clone(), amount).into_val(&f.env),
        })
    };
    for ctx in [
        transfer_ctx(&f, &f.token_id, &to, 1),
        approve_ctx(&f, &spender, 1),
        burn(1),
    ] {
        assert_eq!(
            pq_check_auth(&f, vec![&f.env, ctx]),
            Err(Ok(TreasuryError::TaxReserveLocked))
        );
    }
    // Revoking an allowance is always possible.
    assert_eq!(
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 0)]),
        Ok(())
    );
    assert_tracked(&f, 0, 20_000, 0);
}

#[test]
fn test_pq_allowance_before_first_deposit_is_rejected() {
    let f = setup_fixture();
    let spender = Address::generate(&f.env);
    assert_eq!(
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 1)]),
        Err(Ok(TreasuryError::InsufficientBucketBalance))
    );
    // Covered by the buckets once a deposit has funded them.
    deposit_for_agent(&f, 100_000, 1);
    assert_eq!(
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 1)]),
        Ok(())
    );
    assert_tracked(&f, 69_999, 20_000, 10_000);
}

#[test]
fn test_reconcile_never_credits_funds_a_live_allowance_can_still_pull() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);
    let spender = Address::generate(&f.env);
    let expires = f.env.ledger().sequence() + 50;
    let ctx = Context::Contract(ContractContext {
        contract: f.token_id.clone(),
        fn_name: symbol_short!("approve"),
        args: (f.treasury_id.clone(), spender.clone(), 80_000i128, expires).into_val(&f.env),
    });
    assert_eq!(pq_check_auth(&f, vec![&f.env, ctx]), Ok(()));
    f.token.approve(&f.treasury_id, &spender, &80_000, &expires);
    assert_tracked(&f, 0, 20_000, 0);

    let recon = Address::generate(&f.env);
    f.env.as_contract(&f.treasury_id, || {
        f.env
            .storage()
            .instance()
            .set(&parsec_treasury::DataKey::Reconciler, &recon);
    });
    let reconcile = |amount: i128, tag: u8| {
        f.treasury.try_reconcile_direct_muxed_deposit(
            &1,
            &f.token_id,
            &amount,
            &BytesN::from_array(&f.env, &[tag; 32]),
        )
    };
    // The 80,000 stroops are out of the buckets, yet the spender can still pull them.
    assert_eq!(
        reconcile(1, 1),
        Err(Ok(TreasuryError::InsufficientUntrackedBalance))
    );
    f.token
        .transfer_from(&spender, &f.treasury_id, &spender, &30_000);
    assert_eq!(
        reconcile(1, 2),
        Err(Ok(TreasuryError::InsufficientUntrackedBalance))
    );
    // Once the allowance expires, exactly its unused part goes back into the buckets.
    f.env.ledger().set_sequence_number(expires + 1);
    assert_eq!(
        reconcile(50_001, 3),
        Err(Ok(TreasuryError::InsufficientUntrackedBalance))
    );
    assert_eq!(reconcile(50_000, 4), Ok(Ok(())));
    assert_buckets(&f, 35_000, 30_000, 5_000);
}

#[test]
fn test_pq_live_allowances_per_token_are_bounded() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000, 1);
    let approve = || {
        let spender = Address::generate(&f.env);
        pq_check_auth(&f, vec![&f.env, approve_ctx(&f, &spender, 1)])
    };
    for _ in 0..8 {
        assert_eq!(approve(), Ok(()));
    }
    assert_eq!(approve(), Err(Ok(TreasuryError::TooManyAllowances)));
    // Expired allowances (ledger 10,000) free their slots.
    f.env.ledger().set_sequence_number(10_001);
    let spender = Address::generate(&f.env);
    let ctx = Context::Contract(ContractContext {
        contract: f.token_id.clone(),
        fn_name: symbol_short!("approve"),
        args: (f.treasury_id.clone(), spender, 1i128, 20_000u32).into_val(&f.env),
    });
    assert_eq!(pq_check_auth(&f, vec![&f.env, ctx]), Ok(()));
}

#[test]
fn test_no_24_hours_ever_exceed_the_cap_whatever_the_agent_tries() {
    let f = setup_fixture();
    deposit_for_agent(&f, 100_000_000_000, 4021); // 10,000 XLM -> 1,000 XLM in AgentHot
    let agent = Address::generate(&f.env);
    let recipient = Address::generate(&f.env);
    let cap = 50_000_000i128; // $5
    let policy = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: cap,
        per_tx_usd_cap_e7: 20_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, recipient.clone()],
        expires_at: 9_999_999,
        revoked: false,
        key_signs: false,
        hidden: HiddenLimits::No,
    };
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &policy, 0);
    f.treasury.pq_set_agent_policy(&policy, &0, &sig);
    let to = MuxedAddress::from(recipient);

    // An agent that tries to pay a pseudo-random amount every 0 to 83 minutes for a week.
    let mut seed = 0x2545_F491u64;
    let mut next = |n: u64| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed % n
    };
    let mut now = 1_000_000u64;
    let mut paid: std::vec::Vec<(u64, i128)> = std::vec::Vec::new();
    let mut refused = 0;
    while now < 1_000_000 + 7 * 86_400 {
        now += next(5_000);
        f.env.ledger().set_timestamp(now);
        MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &now);
        let amount = 4_000_000 + next(60_000_000) as i128;
        match f
            .treasury
            .try_agent_spend(&agent, &f.token_id, &to, &amount, &symbol_short!("XLM"))
        {
            Ok(Ok(usd)) => paid.push((now, usd)),
            Err(Ok(TreasuryError::DailyCapExceeded)) => refused += 1,
            other => panic!("unexpected answer {other:?}"),
        }
    }
    assert!(
        paid.len() > 20 && refused > 20,
        "{} paid, {refused} refused",
        paid.len()
    );
    for (start, _) in &paid {
        let total: i128 = paid
            .iter()
            .filter(|(t, _)| t >= start && *t < start + 86_400)
            .map(|(_, usd)| usd)
            .sum();
        assert!(total <= cap, "{total} within 24 hours of {start}");
    }
    // One ledger entry holds the window, however long the agent works.
    f.env.as_contract(&f.treasury_id, || {
        let window: parsec_types::SpendWindow = f
            .env
            .storage()
            .persistent()
            .get(&DataKey::AgentSpendWindow(agent.clone()))
            .unwrap();
        assert!(window.len() <= 25);
    });
}

// ---------------------------------------------------------------------------
// An agent's own Ed25519 key, in the signature format of an ordinary Stellar account
// ---------------------------------------------------------------------------

struct AgentKey {
    key: ed25519_dalek::SigningKey,
    address: Address,
}

fn agent_key(env: &Env, seed: u8) -> AgentKey {
    let key = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]);
    let public = BytesN::from_array(env, &key.verifying_key().to_bytes());
    AgentKey {
        address: Address::from_payload(env, AddressPayload::AccountIdPublicKeyEd25519(public)),
        key,
    }
}

const KEY_PAYLOAD: [u8; 32] = [0x77; 32];

fn key_signature(env: &Env, k: &AgentKey, payload: &[u8; 32]) -> KeySignature {
    use ed25519_dalek::Signer as _;
    KeySignature {
        public_key: BytesN::from_array(env, &k.key.verifying_key().to_bytes()),
        signature: BytesN::from_array(env, &k.key.sign(payload).to_bytes()),
    }
}

/// Runs the deployed `__check_auth` for `KEY_PAYLOAD` with a list of key signatures.
fn check_keys(
    f: &Fixture,
    signatures: &[KeySignature],
    contexts: Vec<Context>,
) -> Result<(), Result<TreasuryError, soroban_sdk::InvokeError>> {
    let mut list: Vec<KeySignature> = Vec::new(&f.env);
    for s in signatures {
        list.push_back(s.clone());
    }
    f.env.try_invoke_contract_check_auth::<TreasuryError>(
        &f.treasury_id,
        &BytesN::from_array(&f.env, &KEY_PAYLOAD),
        list.into_val(&f.env),
        &contexts,
    )
}

/// 10 XLM in AgentHot and one agent whose policy (nonce 0) lets its key sign or not.
fn setup_agent_key(f: &Fixture, key_signs: bool) -> (AgentKey, MuxedAddress) {
    deposit_for_agent(f, 1_000_000_000, 4021);
    let k = agent_key(&f.env, 9);
    let rcpt = Address::generate(&f.env);
    let mut p = agent_policy(&f.env, &k.address, &rcpt, 2_000_000);
    p.key_signs = key_signs;
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, 0);
    f.treasury.pq_set_agent_policy(&p, &0, &sig);
    (k, MuxedAddress::from(rcpt))
}

#[test]
fn test_agent_key_signature_pays_within_the_same_limits() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, true);
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    let pay = |to: &MuxedAddress, amount: i128| {
        check_keys(
            &f,
            std::slice::from_ref(&sig),
            vec![&f.env, transfer_ctx(&f, &f.token_id, to, amount)],
        )
    };

    // 0.5 XLM at $0.25 = $0.125: debited from AgentHot only and charged to this agent.
    assert_eq!(pay(&to, 5_000_000), Ok(()));
    assert_tracked(&f, 700_000_000, 200_000_000, 95_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&k.address), 1_250_000);

    // $10 per payment, one approved payee, and never more than AgentHot holds.
    assert_eq!(
        pay(&to, 400_000_100),
        Err(Ok(TreasuryError::PerTxCapExceeded))
    );
    let stranger = MuxedAddress::from(Address::generate(&f.env));
    assert_eq!(
        pay(&stranger, 5_000_000),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );
    assert_eq!(
        pay(&to, 95_000_001),
        Err(Ok(TreasuryError::InsufficientBucketBalance))
    );
    assert_tracked(&f, 700_000_000, 200_000_000, 95_000_000);
}

#[test]
fn test_agent_key_signature_cannot_leave_the_delegated_scope() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, true);
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    let approve = vec![&f.env, approve_ctx(&f, &to.address(), 1)];
    assert_eq!(
        check_keys(&f, std::slice::from_ref(&sig), approve),
        Err(Ok(TreasuryError::DelegateNotAuthorized))
    );
    assert!(check_keys(&f, &[sig], Vec::new(&f.env)).is_err());
}

#[test]
fn test_agent_key_signature_needs_the_guardians_opt_in() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, false);
    let ctx = vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 5_000_000)];
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    assert_eq!(
        check_keys(&f, &[sig], ctx.clone()),
        Err(Ok(TreasuryError::DelegateNotAuthorized))
    );
    // A key no policy names gets nothing either.
    let unknown = key_signature(&f.env, &agent_key(&f.env, 10), &KEY_PAYLOAD);
    assert_eq!(
        check_keys(&f, &[unknown], ctx),
        Err(Ok(TreasuryError::DelegateNotAuthorized))
    );
    assert_tracked(&f, 700_000_000, 200_000_000, 100_000_000);
}

#[test]
fn test_agent_key_signature_must_match_payload_and_stand_alone() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, true);
    let ctx = vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 5_000_000)];
    let good = key_signature(&f.env, &k, &KEY_PAYLOAD);

    // Signed over another payload, or another key's signature under this agent's name.
    let other_payload = key_signature(&f.env, &k, &[0x78; 32]);
    assert!(check_keys(&f, &[other_payload], ctx.clone()).is_err());
    let mut forged = key_signature(&f.env, &agent_key(&f.env, 10), &KEY_PAYLOAD);
    forged.public_key = good.public_key.clone();
    assert!(check_keys(&f, &[forged], ctx.clone()).is_err());

    for bad in [&[][..], &[good.clone(), good.clone()][..]] {
        assert_eq!(
            check_keys(&f, bad, ctx.clone()),
            Err(Ok(TreasuryError::DelegateNotAuthorized))
        );
    }
    assert_tracked(&f, 700_000_000, 200_000_000, 100_000_000);
}

#[test]
fn test_agent_key_signature_stops_with_revocation_and_expiry() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, true);
    let ctx = vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 5_000_000)];
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    assert_eq!(
        check_keys(&f, std::slice::from_ref(&sig), ctx.clone()),
        Ok(())
    );

    f.env.ledger().with_mut(|l| l.timestamp = 2_000_001);
    assert_eq!(
        check_keys(&f, std::slice::from_ref(&sig), ctx.clone()),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
    let mut p = f.treasury.get_agent_policy(&k.address).unwrap();
    p.revoked = true;
    p.expires_at = 9_000_000;
    let s = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, 1);
    f.treasury.pq_set_agent_policy(&p, &1, &s);
    assert_eq!(
        check_keys(&f, &[sig], ctx),
        Err(Ok(TreasuryError::DelegateNotAuthorized))
    );
}

fn sign_action(f: &Fixture, tag: &[u8], payload: &Bytes, nonce: u64) -> PqSignaturePayload {
    let msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, tag),
        nonce,
        &hash_bytes(&f.env, payload),
    );
    sign_65(&f.env, f.guardian_seed, &msg)
}

fn set_payee_ids(f: &Fixture, agent: &Address, payee: &Address, ids: &[u64], nonce: u64) {
    let ids = Vec::from_slice(&f.env, ids);
    let mut raw = agent.clone().to_xdr(&f.env);
    raw.append(&payee.clone().to_xdr(&f.env));
    raw.append(&ids.clone().to_xdr(&f.env));
    let sig = sign_action(f, b"payee_ids", &raw, nonce);
    f.treasury
        .pq_set_payee_ids(agent, payee, &ids, &nonce, &sig);
}

fn approval(
    f: &Fixture,
    agent: &Address,
    to: &MuxedAddress,
    amount: i128,
    valid_until: u64,
) -> PaymentApproval {
    PaymentApproval {
        agent: agent.clone(),
        token: f.token_id.clone(),
        to: to.clone(),
        amount,
        valid_until,
    }
}

fn try_approve(f: &Fixture, approval: &PaymentApproval, nonce: u64) -> Result<(), TreasuryError> {
    let sig = sign_action(f, b"approve_pay", &approval.clone().to_xdr(&f.env), nonce);
    f.treasury
        .try_pq_approve_payment(approval, &nonce, &sig)
        .map(|_| ())
        .map_err(|e| e.unwrap())
}

fn approve_payment(
    f: &Fixture,
    agent: &Address,
    to: &MuxedAddress,
    amount: i128,
    valid_until: u64,
    nonce: u64,
) {
    try_approve(f, &approval(f, agent, to, amount, valid_until), nonce).unwrap();
}

/// The part of a token contract the vault uses, with any number of decimals.
#[contract]
pub struct TokenWithDecimals;

#[contracttype]
pub enum TokenKey {
    Decimals,
    Balance(Address),
}

#[contractimpl]
impl TokenWithDecimals {
    pub fn __constructor(env: Env, decimals: u32) {
        env.storage().instance().set(&TokenKey::Decimals, &decimals);
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&TokenKey::Decimals).unwrap()
    }

    pub fn mint(env: Env, to: Address, amount: i128) {
        let key = TokenKey::Balance(to);
        let had: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(had + amount));
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&TokenKey::Balance(id))
            .unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: MuxedAddress, amount: i128) {
        from.require_auth();
        let had = Self::balance(env.clone(), from.clone());
        env.storage()
            .persistent()
            .set(&TokenKey::Balance(from), &(had - amount));
        Self::mint(env, to.address(), amount);
    }
}

/// Answers `transfer` and `balance`, but not `decimals`.
#[contract]
pub struct NotAToken;

#[contractimpl]
impl NotAToken {
    pub fn balance(_env: Env, _id: Address) -> i128 {
        0
    }
}

#[test]
fn test_dollar_limits_hold_for_tokens_with_other_than_seven_decimals() {
    // The oracle says $0.25 a token. The agent may spend $10 a payment, so 40 tokens.
    for decimals in [2u32, 6, 7, 8, 18] {
        let f = setup_fixture();
        let one = 10i128.pow(decimals);
        let token = f.env.register(TokenWithDecimals, (decimals,));
        let xlm = symbol_short!("XLM");
        let s0 = sign_register_token(&f, &token, &xlm, 0, f.guardian_seed);
        f.treasury.pq_register_token(&token, &xlm, &0, &s0);
        assert_eq!(f.treasury.get_token_decimals(&token), Some(decimals));

        let payer = Address::generate(&f.env);
        TokenWithDecimalsClient::new(&f.env, &token).mint(&payer, &(10_000 * one));
        let vault = MuxedAddress::from(f.treasury_id.clone());
        f.treasury
            .deposit_muxed(&payer, &vault, &token, &(10_000 * one));

        let agent = Address::generate(&f.env);
        let rcpt = Address::generate(&f.env);
        let mut p = agent_policy(&f.env, &agent, &rcpt, 2_000_000);
        p.daily_usd_cap_e7 = 150_000_000;
        let s1 = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &p, 1);
        f.treasury.pq_set_agent_policy(&p, &1, &s1);

        let to = MuxedAddress::from(rcpt.clone());
        assert_eq!(
            f.treasury
                .try_agent_spend(&agent, &token, &to, &(41 * one), &xlm),
            Err(Ok(TreasuryError::PerTxCapExceeded)),
            "{decimals} decimals"
        );
        assert_eq!(
            f.treasury
                .agent_spend(&agent, &token, &to, &(40 * one), &xlm),
            100_000_000
        );
        // $10 of $15 is gone: 21 tokens ($5.25) no longer fit, 20 do.
        assert_eq!(
            f.treasury
                .try_agent_spend(&agent, &token, &to, &(21 * one), &xlm),
            Err(Ok(TreasuryError::DailyCapExceeded))
        );
        f.treasury
            .agent_spend(&agent, &token, &to, &(20 * one), &xlm);
        assert_eq!(
            TokenWithDecimalsClient::new(&f.env, &token).balance(&rcpt),
            60 * one
        );
    }
}

#[test]
fn test_a_token_that_hides_its_decimals_cannot_be_registered() {
    let f = setup_fixture();
    let xlm = symbol_short!("XLM");
    for token in [
        f.env.register(NotAToken, ()),
        f.env.register(TokenWithDecimals, (31u32,)),
    ] {
        let sig = sign_register_token(&f, &token, &xlm, 0, f.guardian_seed);
        assert_eq!(
            f.treasury.try_pq_register_token(&token, &xlm, &0, &sig),
            Err(Ok(TreasuryError::TokenDecimalsUnsupported))
        );
        assert_eq!(f.treasury.get_token_symbol(&token), None);
        assert_eq!(f.treasury.get_token_decimals(&token), None);
    }
    // A refused registration does not use up the guardian's nonce.
    assert_eq!(f.treasury.get_nonce(), 0);
}

#[test]
fn test_an_allowed_recipient_does_not_open_its_sub_accounts() {
    let f = setup_fixture();
    let (k, plain) = setup_agent_key(&f, true);
    let exchange = plain.address();
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    let pay = |to: &MuxedAddress| {
        check_keys(
            &f,
            std::slice::from_ref(&sig),
            vec![&f.env, transfer_ctx(&f, &f.token_id, to, 1_000_000)],
        )
    };
    let spend = |to: &MuxedAddress| {
        f.treasury
            .try_agent_spend(
                &k.address,
                &f.token_id,
                to,
                &1_000_000,
                &symbol_short!("XLM"),
            )
            .map(|_| ())
            .map_err(|e| e.unwrap())
    };
    let ours = MuxedAddress::new(exchange.clone(), 7);
    let somebody_elses = MuxedAddress::new(exchange.clone(), 8);
    let refused = TreasuryError::PayeeIdNotAllowed;

    // Listed as a plain address: neither path pays any sub-account behind it.
    assert_eq!(pay(&plain), Ok(()));
    assert_eq!(spend(&plain), Ok(()));
    assert_eq!(pay(&somebody_elses), Err(Ok(refused)));
    assert_eq!(spend(&somebody_elses), Err(refused));

    // One sub-account named: that one, and no longer the exchange's own address.
    set_payee_ids(&f, &k.address, &exchange, &[7], 1);
    assert_eq!(
        f.treasury.get_payee_ids(&k.address, &exchange),
        vec![&f.env, 7u64]
    );
    assert_eq!(pay(&ours), Ok(()));
    assert_eq!(spend(&ours), Ok(()));
    for other in [&somebody_elses, &plain] {
        assert_eq!(pay(other), Err(Ok(refused)));
        assert_eq!(spend(other), Err(refused));
    }

    // The list belongs to this agent, and an empty one takes it away again.
    let stranger = Address::generate(&f.env);
    assert!(f.treasury.get_payee_ids(&stranger, &exchange).is_empty());
    set_payee_ids(&f, &k.address, &exchange, &[], 2);
    assert_eq!(pay(&plain), Ok(()));
    assert_eq!(pay(&ours), Err(Ok(refused)));
}

#[test]
fn test_payee_ids_need_the_guardian_and_are_bounded() {
    let f = setup_fixture();
    let agent = Address::generate(&f.env);
    let payee = Address::generate(&f.env);
    let ids = vec![&f.env, 7u64];
    let wrong = sign_65(&f.env, [0x99; 32], &Bytes::new(&f.env));
    assert_eq!(
        f.treasury
            .try_pq_set_payee_ids(&agent, &payee, &ids, &0, &wrong),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
    let many = Vec::from_iter(&f.env, 0u64..33);
    assert_eq!(
        f.treasury
            .try_pq_set_payee_ids(&agent, &payee, &many, &0, &wrong),
        Err(Ok(TreasuryError::TooManyPayeeIds))
    );
}

#[test]
fn test_guardian_approves_one_payment_beyond_the_limits() {
    let f = setup_fixture();
    let (k, _) = setup_agent_key(&f, true);
    // Room for a payment above the agent's $10 limit: 60 XLM at $0.25 is $15.
    deposit_for_agent(&f, 9_000_000_000, 4021);
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    let pay = |to: &MuxedAddress, amount: i128| {
        check_keys(
            &f,
            std::slice::from_ref(&sig),
            vec![&f.env, transfer_ctx(&f, &f.token_id, to, amount)],
        )
    };
    let shop = MuxedAddress::new(Address::generate(&f.env), 12);
    let amount = 600_000_000;
    let not_listed = Err(Ok(TreasuryError::RecipientNotAllowlisted));
    assert_eq!(pay(&shop, amount), not_listed);

    approve_payment(&f, &k.address, &shop, amount, 1_003_600, 1);
    let open = |f: &Fixture| {
        f.treasury
            .get_payment_approval(&k.address, &f.token_id, &shop, &amount)
    };
    assert_eq!(open(&f), Some(1_003_600));

    // Anything but the approved payment is refused: one stroop more, or another sub-account.
    assert_eq!(pay(&shop, amount + 1), not_listed);
    let next_door = MuxedAddress::new(shop.address(), 13);
    assert_eq!(pay(&next_door, amount), not_listed);

    // The approved one goes through once, and leaves the agent's budget alone.
    assert_eq!(pay(&shop, amount), Ok(()));
    assert_tracked(&f, 7_000_000_000, 2_000_000_000, 400_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&k.address), 0);
    assert_eq!(open(&f), None);
    assert_eq!(pay(&shop, amount), not_listed);

    // The same with `agent_spend`.
    approve_payment(&f, &k.address, &shop, 300_000_000, 1_003_600, 2);
    let xlm = symbol_short!("XLM");
    let spend = || {
        f.treasury
            .try_agent_spend(&k.address, &f.token_id, &shop, &300_000_000, &xlm)
            .map_err(|e| e.unwrap())
    };
    assert!(spend().is_ok());
    assert_eq!(f.token.balance(&shop.address()), 300_000_000);
    assert_eq!(f.treasury.get_agent_daily_spend(&k.address), 0);
    assert_eq!(spend(), Err(TreasuryError::RecipientNotAllowlisted));
}

#[test]
fn test_an_approval_pays_one_of_two_equal_payments_in_a_transaction() {
    let f = setup_fixture();
    let (k, _) = setup_agent_key(&f, true);
    let shop = MuxedAddress::from(Address::generate(&f.env));
    approve_payment(&f, &k.address, &shop, 1_000_000, 1_003_600, 1);
    let twice = transfer_ctx(&f, &f.token_id, &shop, 1_000_000);
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    assert_eq!(
        check_keys(&f, &[sig], vec![&f.env, twice.clone(), twice]),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );
}

#[test]
fn test_an_approval_does_not_outlive_its_time_a_revocation_or_a_freeze() {
    let f = setup_fixture();
    let (k, _) = setup_agent_key(&f, true);
    let shop = MuxedAddress::from(Address::generate(&f.env));
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    let pay = |amount: i128| {
        check_keys(
            &f,
            std::slice::from_ref(&sig),
            vec![&f.env, transfer_ctx(&f, &f.token_id, &shop, amount)],
        )
    };

    // Open for at most 7 days, and never into the past.
    for until in [1_000_000u64, 999_999, 1_000_000 + 604_801] {
        assert_eq!(
            try_approve(&f, &approval(&f, &k.address, &shop, 1_000_000, until), 1),
            Err(TreasuryError::InvalidValidity)
        );
    }

    // More than AgentHot holds: the owner's yes does not reach the other buckets.
    approve_payment(&f, &k.address, &shop, 100_000_001, 1_000_060, 1);
    assert_eq!(
        pay(100_000_001),
        Err(Ok(TreasuryError::InsufficientBucketBalance))
    );

    approve_payment(&f, &k.address, &shop, 1_000_000, 1_000_060, 2);
    f.env.ledger().set_timestamp(1_000_061);
    assert_eq!(
        pay(1_000_000),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );

    approve_payment(&f, &k.address, &shop, 1_000_000, 1_003_600, 3);
    let on = sign_action(
        &f,
        b"lockdown",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"),
        4,
    );
    f.treasury.pq_activate_lockdown(&4, &on);
    assert_eq!(pay(1_000_000), Err(Ok(TreasuryError::VaultLockedDown)));
    let off = sign_action(
        &f,
        b"unlock",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_OFF"),
        5,
    );
    f.treasury.pq_lift_lockdown(&5, &off);
    assert_eq!(
        pay(1_000_000),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );

    approve_payment(&f, &k.address, &shop, 1_000_000, 1_003_600, 6);
    let revoke = sign_action(&f, b"rev_agent", &k.address.clone().to_xdr(&f.env), 7);
    f.treasury.pq_revoke_agent(&k.address, &7, &revoke);
    assert!(pay(1_000_000).is_err());
}

/// A switch that says whatever the test told it.
#[contract]
pub struct SaysFrozen;

#[contractimpl]
impl SaysFrozen {
    pub fn set(env: Env, frozen: bool) {
        env.storage()
            .instance()
            .set(&symbol_short!("frozen"), &frozen);
    }
    pub fn is_lockdown_active(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&symbol_short!("frozen"))
            .unwrap_or(false)
    }
    pub fn reopen(env: Env) {
        let next = Self::stop_epoch(env.clone()) + 1;
        env.storage().instance().set(&symbol_short!("epoch"), &next);
        Self::set(env, false);
    }
    pub fn stop_epoch(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&symbol_short!("epoch"))
            .unwrap_or(0)
    }
}

fn register_token(f: &Fixture, nonce: u64) {
    let xlm = symbol_short!("XLM");
    let mut raw = f.token_id.clone().to_xdr(&f.env);
    raw.append(&xlm.clone().to_xdr(&f.env));
    let sig = sign_action(f, b"reg_token", &raw, nonce);
    f.treasury
        .pq_register_token(&f.token_id, &xlm, &nonce, &sig);
}

/// The guardian's own allowance, as it happens on the network: auth check, then the token call.
fn allow(f: &Fixture, spender: &Address, amount: i128) {
    assert_eq!(
        pq_check_auth(f, vec![&f.env, approve_ctx(f, spender, amount)]),
        Ok(())
    );
    f.token.approve(&f.treasury_id, spender, &amount, &10_000);
}

#[test]
fn test_the_vaults_own_freeze_ends_every_open_allowance() {
    let f = setup_fixture();
    register_token(&f, 0);
    deposit_for_agent(&f, 100_000, 1);
    let (one, two) = (Address::generate(&f.env), Address::generate(&f.env));
    allow(&f, &one, 30_000);
    allow(&f, &two, 10_000);
    f.token.transfer_from(&one, &f.treasury_id, &one, &12_000);
    assert_tracked(&f, 30_000, 20_000, 10_000);

    let on = sign_action(
        &f,
        b"lockdown",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"),
        1,
    );
    f.treasury.pq_activate_lockdown(&1, &on);

    // Neither can pull another stroop, and what was left is back in the savings.
    for spender in [&one, &two] {
        assert_eq!(f.token.allowance(&f.treasury_id, spender), 0);
        assert!(f
            .token
            .try_transfer_from(spender, &f.treasury_id, spender, &1)
            .is_err());
    }
    assert_buckets(&f, 58_000, 20_000, 10_000);
    assert_eq!(f.token.balance(&f.treasury_id), 88_000);
}

#[test]
fn test_after_a_stop_by_a_switch_anybody_may_cancel_what_is_pending() {
    let f = setup_fixture();
    let (k, _) = setup_agent_key(&f, true);
    register_token(&f, 1);
    let switch = f.env.register(SaysFrozen, ());
    let fleet = Some(switch.clone());
    let sig = sign_action(&f, b"set_fleet", &fleet.clone().to_xdr(&f.env), 2);
    f.treasury.pq_set_fleet(&fleet, &2, &sig);
    let shop = MuxedAddress::from(Address::generate(&f.env));
    approve_payment(&f, &k.address, &shop, 1_000_000, 1_003_600, 3);
    let spender = Address::generate(&f.env);
    allow(&f, &spender, 5_000);

    // While the vault works, nobody but its owner touches what is open.
    f.env.set_auths(&[]);
    assert_eq!(
        f.treasury.try_cancel_pending(),
        Err(Ok(TreasuryError::NotFrozen))
    );
    let open = || {
        f.treasury
            .get_payment_approval(&k.address, &f.token_id, &shop, &1_000_000)
    };
    assert_eq!(open(), Some(1_003_600));

    SaysFrozenClient::new(&f.env, &switch).set(&true);
    f.treasury.cancel_pending();
    SaysFrozenClient::new(&f.env, &switch).set(&false);
    assert_eq!(open(), None);
    assert_eq!(f.token.allowance(&f.treasury_id, &spender), 0);
    f.env.mock_all_auths();
    let sig = key_signature(&f.env, &k, &KEY_PAYLOAD);
    assert_eq!(
        check_keys(
            &f,
            &[sig],
            vec![&f.env, transfer_ctx(&f, &f.token_id, &shop, 1_000_000)]
        ),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );
    assert_buckets(&f, 700_000_000, 200_000_000, 100_000_000);
}

fn set_reward(f: &Fixture, agent: &Address, amount: i128, nonce: u64) -> Result<(), TreasuryError> {
    let mut raw = agent.clone().to_xdr(&f.env);
    raw.append(&f.token_id.clone().to_xdr(&f.env));
    raw.append(&Bytes::from_array(&f.env, &amount.to_be_bytes()));
    let sig = sign_action(f, b"leak_reward", &raw, nonce);
    f.treasury
        .try_pq_set_leak_reward(agent, &f.token_id, &amount, &nonce, &sig)
        .map(|_| ())
        .map_err(|e| e.unwrap())
}

fn leak_signature(f: &Fixture, k: &AgentKey, finder: &Address) -> BytesN<64> {
    use ed25519_dalek::Signer as _;
    let msg = build_leak_report_message(&f.env, &f.treasury_id, finder);
    let bytes: std::vec::Vec<u8> = msg.iter().collect();
    BytesN::from_array(&f.env, &k.key.sign(&bytes).to_bytes())
}

fn public_key(f: &Fixture, k: &AgentKey) -> BytesN<32> {
    BytesN::from_array(&f.env, &k.key.verifying_key().to_bytes())
}

#[test]
fn test_a_leaked_key_can_be_reported_once_and_never_pays_again() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, true);
    assert_eq!(
        set_reward(&f, &k.address, 700_000_001, 1),
        Err(TreasuryError::InsufficientBucketBalance)
    );
    set_reward(&f, &k.address, 50_000_000, 1).unwrap();
    let held = f.treasury.get_bucket_balances(&f.token_id);
    assert_eq!(
        (held.cold_pq, held.total_tracked),
        (650_000_000, 1_000_000_000)
    );
    // The reward is not a deposit that somebody forgot to count.
    assert_eq!(
        f.treasury.try_reconcile_direct_muxed_deposit(
            &1,
            &f.token_id,
            &1,
            &BytesN::from_array(&f.env, &[1; 32])
        ),
        Err(Ok(TreasuryError::InsufficientUntrackedBalance))
    );

    let finder = Address::generate(&f.env);
    let copycat = Address::generate(&f.env);
    let sig = leak_signature(&f, &k, &finder);
    f.env.set_auths(&[]);
    // The signature names its recipient: a copy of it pays nobody else.
    assert!(f
        .treasury
        .try_report_leaked_key(&public_key(&f, &k), &copycat, &sig)
        .is_err());
    let paid = f
        .treasury
        .report_leaked_key(&public_key(&f, &k), &finder, &sig);
    assert_eq!(paid.unwrap().amount, 50_000_000);
    assert_eq!(f.token.balance(&finder), 50_000_000);
    assert_eq!(f.token.balance(&f.treasury_id), 950_000_000);
    assert_eq!(f.treasury.get_leak_reward(&k.address), None);
    assert_eq!(
        f.treasury
            .try_report_leaked_key(&public_key(&f, &k), &finder, &sig),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );

    let mine = key_signature(&f.env, &k, &KEY_PAYLOAD);
    assert!(check_keys(
        &f,
        &[mine],
        vec![&f.env, transfer_ctx(&f, &f.token_id, &to, 1)]
    )
    .is_err());
}

#[test]
fn test_only_a_registered_key_can_report_itself_and_a_stop_does_not_silence_it() {
    let f = setup_fixture();
    let (k, _) = setup_agent_key(&f, true);
    set_reward(&f, &k.address, 1_000, 1).unwrap();
    let finder = Address::generate(&f.env);
    let stranger = agent_key(&f.env, 77);
    assert_eq!(
        f.treasury.try_report_leaked_key(
            &public_key(&f, &stranger),
            &finder,
            &leak_signature(&f, &stranger, &finder)
        ),
        Err(Ok(TreasuryError::AgentNotFound))
    );
    let mine = leak_signature(&f, &k, &f.treasury_id);
    assert_eq!(
        f.treasury
            .try_report_leaked_key(&public_key(&f, &k), &f.treasury_id, &mine),
        Err(Ok(TreasuryError::InvalidDestination))
    );

    // During a stop the owner has to learn which key it was before opening again.
    let on = sign_action(
        &f,
        b"lockdown",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"),
        2,
    );
    f.treasury.pq_activate_lockdown(&2, &on);
    let sig = leak_signature(&f, &k, &finder);
    let paid = f
        .treasury
        .report_leaked_key(&public_key(&f, &k), &finder, &sig);
    assert_eq!(paid.unwrap().amount, 1_000);
    assert!(f.treasury.get_agent_policy(&k.address).unwrap().revoked);
    assert_buckets(&f, 699_999_000, 200_000_000, 100_000_000);
}

#[test]
fn a_reward_is_only_for_a_key_that_can_report_itself() {
    let f = setup_fixture();
    let (k, to) = setup_agent_key(&f, true);
    // An agent that signs through its account, and one that nobody knows.
    let delegate = Address::generate(&f.env);
    let set = |mut p: AgentPolicy, key_signs: bool, nonce: u64| {
        p.key_signs = key_signs;
        let sig = sign_action(&f, b"set_agent", &p.clone().to_xdr(&f.env), nonce);
        f.treasury.pq_set_agent_policy(&p, &nonce, &sig);
    };
    let policy = |who: &Address| agent_policy(&f.env, who, &to.address(), 2_000_000);
    set(policy(&delegate), false, 1);
    for who in [&delegate, &Address::generate(&f.env)] {
        assert_eq!(
            set_reward(&f, who, 1_000, 2),
            Err(TreasuryError::NoKeyToReport)
        );
    }

    // The money comes back when the key no longer signs, when the agent goes, or on request.
    let cold = || f.treasury.get_bucket_balances(&f.token_id).cold_pq;
    set_reward(&f, &k.address, 1_000, 2).unwrap();
    assert_eq!(cold(), 699_999_000);
    set(policy(&k.address), false, 3);
    assert_eq!(cold(), 700_000_000);
    set(policy(&k.address), true, 4);
    set_reward(&f, &k.address, 1_000, 5).unwrap();
    set_reward(&f, &k.address, 0, 6).unwrap();
    assert_eq!(cold(), 700_000_000);
    set_reward(&f, &k.address, 1_000, 7).unwrap();
    let sig = sign_action(&f, b"rev_agent", &k.address.clone().to_xdr(&f.env), 8);
    f.treasury.pq_revoke_agent(&k.address, &8, &sig);
    assert_eq!(cold(), 700_000_000);
    assert_eq!(f.treasury.get_leak_reward(&k.address), None);
}

/// Spending with the key first and reporting it afterwards must not pay twice, and neither must
/// reporting a key that ends tomorrow anyway.
#[test]
fn a_report_earns_less_after_spending_and_near_the_end() {
    let reported = |spent: i128, now: u64| {
        let f = setup_fixture();
        let (k, to) = setup_agent_key(&f, true);
        set_reward(&f, &k.address, 9_000_000, 1).unwrap();
        if spent > 0 {
            check_keys(
                &f,
                &[key_signature(&f.env, &k, &KEY_PAYLOAD)],
                vec![&f.env, transfer_ctx(&f, &f.token_id, &to, spent)],
            )
            .unwrap();
        }
        let policy = f.treasury.get_agent_policy(&k.address).unwrap();
        f.env.ledger().set_timestamp(policy.expires_at - now);
        let finder = Address::generate(&f.env);
        let sig = leak_signature(&f, &k, &finder);
        let paid = f
            .treasury
            .report_leaked_key(&public_key(&f, &k), &finder, &sig)
            .unwrap()
            .amount;
        let held = f.treasury.get_bucket_balances(&f.token_id);
        assert_eq!(f.token.balance(&finder), paid);
        // What was not earned is back in the savings, and the books still match.
        assert_eq!(held.cold_pq, 700_000_000 - paid);
        (paid, policy.daily_usd_cap_e7)
    };
    let day = 86_400;
    let (full, daily_cap) = reported(0, 5 * day);
    assert_eq!(full, 9_000_000);
    assert_eq!(reported(0, day / 2).0, 4_500_000);
    assert_eq!(reported(0, 0).0, 0);
    // 4 XLM at $0.25 are $1. The clock in the last case is the one of the payment.
    let f = setup_fixture();
    let now = f.env.ledger().timestamp();
    let expires = {
        let (k, _) = setup_agent_key(&f, true);
        f.treasury.get_agent_policy(&k.address).unwrap().expires_at
    };
    let (after_spending, _) = reported(40_000_000, expires - now);
    let unspent = daily_cap - 10_000_000;
    let left = ((expires - now) as i128).min(day as i128);
    assert_eq!(
        after_spending,
        9_000_000 * unspent / daily_cap * left / day as i128
    );
}

/// Nobody cancelled anything while the switch was off. It is void all the same.
#[test]
fn a_stop_by_the_switch_voids_approvals_and_helpers_by_itself() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let switch = SaysFrozenClient::new(&f.env, &f.env.register(SaysFrozen, ()));
    let fleet = Some(switch.address.clone());
    let sig = sign_action(&f, b"set_fleet", &fleet.clone().to_xdr(&f.env), 1);
    f.treasury.pq_set_fleet(&fleet, &1, &sig);
    let helper = agent_key(&f.env, 21);
    f.treasury
        .set_helper(&boss.address, &helper_policy(&f, &helper.address, &shop));
    let elsewhere = MuxedAddress::from(Address::generate(&f.env));
    approve_payment(&f, &boss.address, &elsewhere, 1_000_000, 1_003_600, 2);
    let open = || {
        f.treasury
            .get_payment_approval(&boss.address, &f.token_id, &elsewhere, &1_000_000)
    };
    assert!(open().is_some());
    assert_eq!(key_pays(&f, &helper, &shop, 1_000_000), Ok(()));

    switch.set(&true);
    switch.reopen();
    assert_eq!(open(), None);
    assert_eq!(
        key_pays(&f, &helper, &shop, 1_000_000),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
    assert_eq!(
        key_pays(&f, &boss, &elsewhere, 1_000_000),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );
    // The agent itself goes on, and may hire again.
    assert_eq!(key_pays(&f, &boss, &shop, 1_000_000), Ok(()));
    f.treasury
        .set_helper(&boss.address, &helper_policy(&f, &helper.address, &shop));
    assert_eq!(key_pays(&f, &helper, &shop, 1_000_000), Ok(()));
}

// ---------------------------------------------------------------------------
// An agent shares its budget with a helper
// ---------------------------------------------------------------------------

/// A helper of `boss` with $5 per payment and $8 a day, half and less of what `agent_policy` allows.
fn helper_policy(f: &Fixture, helper: &Address, shop: &MuxedAddress) -> AgentPolicy {
    let mut p = agent_policy(&f.env, helper, &shop.address(), 1_900_000);
    p.per_tx_usd_cap_e7 = 50_000_000;
    p.daily_usd_cap_e7 = 80_000_000;
    p.key_signs = true;
    p
}

fn key_pays(
    f: &Fixture,
    k: &AgentKey,
    to: &MuxedAddress,
    amount: i128,
) -> Result<(), Result<TreasuryError, soroban_sdk::InvokeError>> {
    check_keys(
        f,
        &[key_signature(&f.env, k, &KEY_PAYLOAD)],
        vec![&f.env, transfer_ctx(f, &f.token_id, to, amount)],
    )
}

#[test]
fn test_a_helper_pays_inside_its_own_limits_and_from_the_budget_of_its_agent() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let helper = agent_key(&f.env, 21);
    f.treasury
        .set_helper(&boss.address, &helper_policy(&f, &helper.address, &shop));
    assert_eq!(
        f.treasury.get_employer(&helper.address),
        Some(boss.address.clone())
    );

    // 0.5 XLM at $0.25 = $0.125, counted for both.
    assert_eq!(key_pays(&f, &helper, &shop, 5_000_000), Ok(()));
    for who in [&helper, &boss] {
        assert_eq!(f.treasury.get_agent_daily_spend(&who.address), 1_250_000);
    }
    // $5.01 fits the agent's limit and not the helper's.
    assert_eq!(
        key_pays(&f, &helper, &shop, 200_400_000),
        Err(Ok(TreasuryError::PerTxCapExceeded))
    );
    assert_eq!(
        key_pays(
            &f,
            &helper,
            &MuxedAddress::from(Address::generate(&f.env)),
            1
        ),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );

    // The guardian narrows the agent: the helper is narrowed with it.
    let mut less = agent_policy(&f.env, &boss.address, &shop.address(), 2_000_000);
    less.key_signs = true;
    less.daily_usd_cap_e7 = 2_000_000;
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &less, 1);
    f.treasury.pq_set_agent_policy(&less, &1, &sig);
    assert_eq!(
        key_pays(&f, &helper, &shop, 5_000_000),
        Err(Ok(TreasuryError::DailyCapExceeded))
    );
    less.allowlist = vec![&f.env, Address::generate(&f.env)];
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &less, 2);
    f.treasury.pq_set_agent_policy(&less, &2, &sig);
    assert_eq!(
        key_pays(&f, &helper, &shop, 1_000),
        Err(Ok(TreasuryError::RecipientNotAllowlisted))
    );
}

#[test]
fn test_nobody_gives_away_more_than_it_has() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let helper = agent_key(&f.env, 21);
    let good = helper_policy(&f, &helper.address, &shop);
    let own = f.treasury.get_agent_policy(&boss.address).unwrap();
    let refused = |change: &dyn Fn(&mut AgentPolicy)| {
        let mut p = good.clone();
        change(&mut p);
        f.treasury
            .try_set_helper(&boss.address, &p)
            .unwrap_err()
            .unwrap()
    };
    let beyond = TreasuryError::BeyondOwnBudget;
    assert_eq!(
        refused(&|p| p.per_tx_usd_cap_e7 = own.per_tx_usd_cap_e7 + 1),
        beyond
    );
    assert_eq!(
        refused(&|p| p.daily_usd_cap_e7 = own.daily_usd_cap_e7 + 1),
        beyond
    );
    assert_eq!(refused(&|p| p.expires_at = own.expires_at + 1), beyond);
    let stranger = Address::generate(&f.env);
    assert_eq!(
        refused(&|p| p.allowlist.push_back(stranger.clone())),
        beyond
    );
    assert_eq!(
        refused(&|p| p.daily_usd_cap_e7 = -1),
        TreasuryError::InvalidAmount
    );
    assert_eq!(
        refused(&|p| p.agent = f.treasury_id.clone()),
        TreasuryError::DelegateNotAuthorized
    );
    // Its own policy is the guardian's to change.
    assert_eq!(
        refused(&|p| p.agent = boss.address.clone()),
        TreasuryError::NotYourHelper
    );

    f.treasury.set_helper(&boss.address, &good);
    // A helper hires nobody, and a second agent cannot take it over.
    let third = agent_key(&f.env, 22);
    assert_eq!(
        f.treasury
            .try_set_helper(&helper.address, &helper_policy(&f, &third.address, &shop)),
        Err(Ok(TreasuryError::DelegateNotAuthorized))
    );
    let mut second = agent_policy(&f.env, &third.address, &shop.address(), 2_000_000);
    second.key_signs = true;
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &second, 1);
    f.treasury.pq_set_agent_policy(&second, &1, &sig);
    assert_eq!(
        f.treasury.try_set_helper(&third.address, &good),
        Err(Ok(TreasuryError::NotYourHelper))
    );
    // Only the agent itself can call this.
    f.env.set_auths(&[]);
    assert!(f.treasury.try_set_helper(&boss.address, &good).is_err());
}

#[test]
fn test_many_helpers_share_one_budget() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let own = f.treasury.get_agent_policy(&boss.address).unwrap();
    // Each helper may spend the whole day of its agent, and all of them together no more than that.
    let amount = own.per_tx_usd_cap_e7 * 4; // XLM stroops at $0.25
    deposit_for_agent(&f, amount * 60, 4_100);
    let mut paid = 0;
    for seed in 30..60u8 {
        let k = agent_key(&f.env, seed);
        let mut p = own.clone();
        p.agent = k.address.clone();
        f.treasury.set_helper(&boss.address, &p);
        if key_pays(&f, &k, &shop, amount).is_ok() {
            paid += own.per_tx_usd_cap_e7;
        }
    }
    assert!(paid > 0 && paid <= own.daily_usd_cap_e7);
    assert_eq!(f.treasury.get_agent_daily_spend(&boss.address), paid);
}

#[test]
fn test_a_helper_stops_with_its_agent_and_never_comes_back_without_the_guardian() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let helper = agent_key(&f.env, 21);
    let policy = helper_policy(&f, &helper.address, &shop);
    let stopped = Err(Ok(TreasuryError::AgentRevokedOrExpired));

    // The agent takes the budget back and gives it again.
    f.treasury.set_helper(&boss.address, &policy);
    let mut off = policy.clone();
    off.revoked = true;
    f.treasury.set_helper(&boss.address, &off);
    assert!(key_pays(&f, &helper, &shop, 1_000).is_err());
    f.treasury.set_helper(&boss.address, &policy);
    assert_eq!(key_pays(&f, &helper, &shop, 1_000), Ok(()));

    // A helper whose key was reported stays out, whatever its agent wants.
    let finder = Address::generate(&f.env);
    f.treasury.report_leaked_key(
        &public_key(&f, &helper),
        &finder,
        &leak_signature(&f, &helper, &finder),
    );
    assert_eq!(
        f.treasury.try_set_helper(&boss.address, &policy),
        Err(Ok(TreasuryError::NotYourHelper))
    );

    // The key of the agent itself is reported: the next helper stops in the same moment.
    let next = agent_key(&f.env, 23);
    let mut p = policy.clone();
    p.agent = next.address.clone();
    f.treasury.set_helper(&boss.address, &p);
    assert_eq!(key_pays(&f, &next, &shop, 1_000), Ok(()));
    f.treasury.report_leaked_key(
        &public_key(&f, &boss),
        &finder,
        &leak_signature(&f, &boss, &finder),
    );
    assert_eq!(key_pays(&f, &next, &shop, 1_000), stopped);
}

#[test]
fn test_a_helper_keeps_to_the_customer_numbers_of_its_agent() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let helper = agent_key(&f.env, 21);
    f.treasury
        .set_helper(&boss.address, &helper_policy(&f, &helper.address, &shop));
    let ids = vec![&f.env, 77u64];
    let mut raw = boss.address.clone().to_xdr(&f.env);
    raw.append(&shop.address().to_xdr(&f.env));
    raw.append(&ids.clone().to_xdr(&f.env));
    let sig = sign_action(&f, b"payee_ids", &raw, 1);
    f.treasury
        .pq_set_payee_ids(&boss.address, &shop.address(), &ids, &1, &sig);
    let customer = |id: u64| MuxedAddress::new(shop.address(), id);
    assert_eq!(key_pays(&f, &helper, &customer(77), 1_000), Ok(()));
    for wrong in [shop.clone(), customer(78)] {
        assert_eq!(
            key_pays(&f, &helper, &wrong, 1_000),
            Err(Ok(TreasuryError::PayeeIdNotAllowed))
        );
    }
}

/// A fooled agent may have hired a thief. What the guardian does against the agent has to hold
/// against that helper too, also after the agent is let in again.
#[test]
fn test_a_stop_or_a_revocation_ends_every_helper_for_good() {
    let f = setup_fixture();
    let (boss, shop) = setup_agent_key(&f, true);
    let own = f.treasury.get_agent_policy(&boss.address).unwrap();
    let helper = agent_key(&f.env, 21);
    let policy = helper_policy(&f, &helper.address, &shop);
    let gone = Err(Ok(TreasuryError::AgentRevokedOrExpired));
    f.treasury.set_helper(&boss.address, &policy);
    assert_eq!(key_pays(&f, &helper, &shop, 1_000), Ok(()));

    let sig = sign_action(&f, b"rev_agent", &boss.address.clone().to_xdr(&f.env), 1);
    f.treasury.pq_revoke_agent(&boss.address, &1, &sig);
    let sig = sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, &own, 2);
    f.treasury.pq_set_agent_policy(&own, &2, &sig);
    assert_eq!(key_pays(&f, &boss, &shop, 1_000), Ok(()));
    assert_eq!(key_pays(&f, &helper, &shop, 1_000), gone);
    assert_eq!(f.treasury.get_employer(&helper.address), None);

    // The agent can hire again, and a stop ends that as well.
    f.treasury.set_helper(&boss.address, &policy);
    assert_eq!(key_pays(&f, &helper, &shop, 1_000), Ok(()));
    let sig = sign_action(
        &f,
        b"lockdown",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"),
        3,
    );
    f.treasury.pq_activate_lockdown(&3, &sig);
    let sig = sign_action(
        &f,
        b"unlock",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_OFF"),
        4,
    );
    f.treasury.pq_lift_lockdown(&4, &sig);
    assert_eq!(key_pays(&f, &boss, &shop, 1_000), Ok(()));
    assert_eq!(key_pays(&f, &helper, &shop, 1_000), gone);
}

// ---------------------------------------------------------------------------
// Limits that are not on the ledger
// ---------------------------------------------------------------------------

#[path = "../../parsec-hidden-limits/tests/fixture.rs"]
mod shown;

fn from_hex<const N: usize>(env: &Env, hex: &str) -> BytesN<N> {
    let mut out = [0u8; N];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    BytesN::from_array(env, &out)
}

/// An agent whose policy says nothing in public, and the contract it shows its limits to.
fn hidden_agent<'a>(f: &Fixture<'a>) -> (AgentKey, ParsecHiddenLimitsClient<'a>, BytesN<32>) {
    deposit_for_agent(f, 10_000_000_000, 4021);
    let limits = ParsecHiddenLimitsClient::new(&f.env, &f.env.register(ParsecHiddenLimits, ()));
    let root = from_hex(&f.env, shown::ROOT);
    let k = agent_key(&f.env, 9);
    let mut p = agent_policy(&f.env, &k.address, &k.address, 2_000_000);
    p.key_signs = true;
    p.hidden = HiddenLimits::Yes(limits.address.clone(), root.clone());
    let sign = |p: &AgentPolicy| sign_set_agent(&f.env, &f.treasury_id, f.guardian_seed, p, 0);
    // A public list or limit next to a hidden one would say what the owner wants to keep quiet.
    assert_eq!(
        f.treasury.try_pq_set_agent_policy(&p, &0, &sign(&p)),
        Err(Ok(TreasuryError::HiddenAndPublic))
    );
    p.allowlist = vec![&f.env];
    p.daily_usd_cap_e7 = 0;
    p.per_tx_usd_cap_e7 = 0;
    f.treasury.pq_set_agent_policy(&p, &0, &sign(&p));
    (k, limits, root)
}

/// The proof in `fixture.rs`: this shop, up to $6 a payment and $20 a day. The real limits are $10
/// and $25, and four other recipients are on the list. Nothing here can tell.
#[test]
fn an_agent_with_hidden_limits_pays_what_it_has_shown() {
    let f = setup_fixture();
    let (k, limits, root) = hidden_agent(&f);
    let shop = MuxedAddress::from(Address::from_str(&f.env, shown::SHOP));
    let xlm = 10_000_000;
    assert_eq!(
        key_pays(&f, &k, &shop, xlm),
        Err(Ok(TreasuryError::LimitsNotShown))
    );

    let amounts = ShownLimits {
        per_payment_usd_e7: 60_000_000,
        per_day_usd_e7: 200_000_000,
    };
    let proof = LimitsProof {
        a: from_hex(&f.env, shown::A),
        b: from_hex(&f.env, shown::B),
        c: from_hex(&f.env, shown::C),
    };
    limits.show(&root, &shop, &amounts, &proof);

    // One proof, many payments: 24 XLM are $6. The dollars are the vault's own count.
    for _ in 0..3 {
        assert_eq!(key_pays(&f, &k, &shop, 24 * xlm), Ok(()));
    }
    assert_eq!(f.treasury.get_agent_daily_spend(&k.address), 180_000_000);
    assert_eq!(
        key_pays(&f, &k, &shop, 24 * xlm + 1),
        Err(Ok(TreasuryError::PerTxCapExceeded))
    );
    assert_eq!(
        key_pays(&f, &k, &shop, 9 * xlm),
        Err(Ok(TreasuryError::DailyCapExceeded))
    );
    assert_eq!(key_pays(&f, &k, &shop, 8 * xlm), Ok(()));
    // Nobody else, and not a sub-account of the shop either.
    let sub = MuxedAddress::new(shop.address(), 9);
    for other in [sub, MuxedAddress::from(Address::generate(&f.env))] {
        assert_eq!(
            key_pays(&f, &k, &other, 1),
            Err(Ok(TreasuryError::LimitsNotShown))
        );
    }

    // The owner stops it like every other agent.
    let sig = sign_action(&f, b"rev_agent", &k.address.clone().to_xdr(&f.env), 1);
    f.treasury.pq_revoke_agent(&k.address, &1, &sig);
    assert!(key_pays(&f, &k, &shop, 1).is_err());
}

#[test]
fn hidden_limits_pass_nothing_on_to_a_helper() {
    let f = setup_fixture();
    let (k, _, _) = hidden_agent(&f);
    let own = f.treasury.get_agent_policy(&k.address).unwrap();
    let helper = agent_key(&f.env, 21);
    let mut offer = own.clone();
    offer.agent = helper.address.clone();
    assert_eq!(
        f.treasury.try_set_helper(&k.address, &offer),
        Err(Ok(TreasuryError::BeyondOwnBudget))
    );
    offer.hidden = HiddenLimits::No;
    offer.allowlist = vec![&f.env, Address::from_str(&f.env, shown::SHOP)];
    assert_eq!(
        f.treasury.try_set_helper(&k.address, &offer),
        Err(Ok(TreasuryError::BeyondOwnBudget))
    );
}

/// Whoever stole an agent key would like the owner's next order to fail. The number of that order
/// moves only with a valid ML-DSA signature, so nothing sent by others can use it up.
#[test]
fn nobody_else_can_use_up_the_number_of_the_owners_next_order() {
    let f = setup_fixture();
    let (k, _) = setup_agent_key(&f, true);
    let nonce = f.treasury.get_nonce();
    let raw = k.address.clone().to_xdr(&f.env);
    // Signed before the attack, as an owner does who has the order ready.
    let ready = sign_action(&f, b"rev_agent", &raw, nonce);

    let msg = build_pq_action_message(
        &f.env,
        &f.treasury_id,
        &Bytes::from_slice(&f.env, b"rev_agent"),
        nonce,
        &hash_bytes(&f.env, &raw),
    );
    let strangers = sign_65(&f.env, [0x77; 32], &msg);
    let other_order = sign_action(&f, b"set_recon", &raw, nonce);
    for wrong in [strangers, other_order] {
        assert!(f
            .treasury
            .try_pq_revoke_agent(&k.address, &nonce, &wrong)
            .is_err());
    }
    for number in [nonce + 1, u64::MAX] {
        assert!(f
            .treasury
            .try_pq_revoke_agent(&k.address, &number, &ready)
            .is_err());
    }
    assert_eq!(f.treasury.get_nonce(), nonce);

    f.treasury.pq_revoke_agent(&k.address, &nonce, &ready);
    assert_eq!(f.treasury.get_nonce(), nonce + 1);
    assert!(f
        .treasury
        .try_pq_revoke_agent(&k.address, &nonce, &ready)
        .is_err());
}

/// After the owner sets a leak reward aside from `ColdPq`, `report_leaked_key` can never reduce
/// `ColdPq` below its post-allocation value: full claim leaves `ColdPq` equal, partial spend,
/// last-24h expiry decay, and hidden-limits spend all return the unearned share to `ColdPq`, and a
/// second report fails without moving funds.
#[test]
fn test_report_leaked_key_never_reduces_cold_pq_below_post_allocation_value() {
    let reward = 20_000_000i128;

    // 1. Full reward claim + 5. second report rejected.
    {
        let f = setup_fixture();
        let (k, _) = setup_agent_key(&f, true);
        set_reward(&f, &k.address, reward, 1).unwrap();
        let cold_after_set = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        let finder = Address::generate(&f.env);
        let sig = leak_signature(&f, &k, &finder);
        let paid = f
            .treasury
            .report_leaked_key(&public_key(&f, &k), &finder, &sig)
            .unwrap();
        assert_eq!(paid.amount, reward);
        let cold_after_report = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        assert_eq!(cold_after_report, cold_after_set);
        // Second report must fail and leave ColdPq untouched.
        assert_eq!(
            f.treasury
                .try_report_leaked_key(&public_key(&f, &k), &finder, &sig),
            Err(Ok(TreasuryError::AgentRevokedOrExpired))
        );
        assert_eq!(
            f.treasury.get_bucket_balances(&f.token_id).cold_pq,
            cold_after_set
        );
    }

    // 2. Partial spend before report returns the lost share to ColdPq.
    {
        let f = setup_fixture();
        let (k, shop) = setup_agent_key(&f, true);
        set_reward(&f, &k.address, reward, 1).unwrap();
        let cold_after_set = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        assert_eq!(key_pays(&f, &k, &shop, 40_000_000), Ok(()));
        let finder = Address::generate(&f.env);
        let paid = f
            .treasury
            .report_leaked_key(
                &public_key(&f, &k),
                &finder,
                &leak_signature(&f, &k, &finder),
            )
            .unwrap();
        assert!(paid.amount < reward);
        let cold_after_report = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        assert!(cold_after_report >= cold_after_set);
        assert_eq!(cold_after_report, cold_after_set + (reward - paid.amount));
    }

    // 3. Last 24 hours before expiry decays the reward and returns the rest to ColdPq.
    {
        let f = setup_fixture();
        let (k, _) = setup_agent_key(&f, true);
        let exp = f.treasury.get_agent_policy(&k.address).unwrap().expires_at;
        set_reward(&f, &k.address, reward, 1).unwrap();
        let cold_after_set = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        f.env.ledger().set_timestamp(exp - 21_600); // 6 hours left (25% of 24h)
        let finder = Address::generate(&f.env);
        let paid = f
            .treasury
            .report_leaked_key(
                &public_key(&f, &k),
                &finder,
                &leak_signature(&f, &k, &finder),
            )
            .unwrap();
        assert_eq!(paid.amount, reward / 4);
        let cold_after_report = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        assert!(cold_after_report >= cold_after_set);
        assert_eq!(cold_after_report, cold_after_set + (reward - paid.amount));
    }

    // 4. Hidden limits after a payment in the last 24h earns 0 and returns all of the reward to ColdPq.
    {
        let f = setup_fixture();
        let (k, limits, root) = hidden_agent(&f);
        let shop = MuxedAddress::from(Address::from_str(&f.env, shown::SHOP));
        set_reward(&f, &k.address, reward, 1).unwrap();
        let cold_after_set = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        let amounts = ShownLimits {
            per_payment_usd_e7: 60_000_000,
            per_day_usd_e7: 200_000_000,
        };
        let proof = LimitsProof {
            a: from_hex(&f.env, shown::A),
            b: from_hex(&f.env, shown::B),
            c: from_hex(&f.env, shown::C),
        };
        limits.show(&root, &shop, &amounts, &proof);
        assert_eq!(key_pays(&f, &k, &shop, 10_000_000), Ok(()));
        let finder = Address::generate(&f.env);
        let paid = f
            .treasury
            .report_leaked_key(
                &public_key(&f, &k),
                &finder,
                &leak_signature(&f, &k, &finder),
            )
            .unwrap();
        assert_eq!(paid.amount, 0);
        let cold_after_report = f.treasury.get_bucket_balances(&f.token_id).cold_pq;
        assert!(cold_after_report >= cold_after_set);
        assert_eq!(cold_after_report, cold_after_set + reward);
    }
}

/// When the signature alarm on `parsec-stop-card` fires, a vault following a kill switch
/// blocks BN254 hidden-limits payments while stopped (`FleetLockedDown`). Once the owner reopens
/// the switch with an ML-DSA signature and a new stop card, `parsec-hidden-limits` still serves
/// BN254 proofs so payments pass again (recorded as R2b for a stop-card-aware successor contract).
#[test]
fn test_signature_alarm_blocks_hidden_limits_until_owner_reopens() {
    use ed25519_dalek::Signer as _;
    use parsec_kill_switch::{CardOrder, ParsecKillSwitch, ParsecKillSwitchClient};
    use parsec_stop_card::{AlarmProof, AlarmTerms, ParsecStopCard, ParsecStopCardClient};
    use parsec_types::{build_alarm_message, NOBODYS_P256};

    let f = setup_fixture();
    f.env.ledger().set_sequence_number(100);
    let (k, limits, root) = hidden_agent(&f);
    let shop = MuxedAddress::from(Address::from_str(&f.env, shown::SHOP));
    let amounts = ShownLimits {
        per_payment_usd_e7: 60_000_000,
        per_day_usd_e7: 200_000_000,
    };
    let proof = LimitsProof {
        a: from_hex(&f.env, shown::A),
        b: from_hex(&f.env, shown::B),
        c: from_hex(&f.env, shown::C),
    };
    limits.show(&root, &shop, &amounts, &proof);

    // Register a stop card contract with a test alarm Ed25519 key (non-drill) and wire the vault
    // to a kill switch carrying a card on that contract.
    let alarm_sk = ed25519_dalek::SigningKey::from_bytes(&[0x33; 32]);
    let stop_card_id = f.env.register(
        ParsecStopCard,
        (AlarmTerms {
            ed25519: BytesN::from_array(&f.env, alarm_sk.verifying_key().as_bytes()),
            p256: BytesN::from_array(&f.env, &NOBODYS_P256),
            drill_ledgers: None,
        },),
    );
    let stop_card = ParsecStopCardClient::new(&f.env, &stop_card_id);
    let card1 = BytesN::from_array(&f.env, &[0x11; 32]);
    let card2 = BytesN::from_array(&f.env, &[0x22; 32]);
    let switch_id = f.env.register(
        ParsecKillSwitch,
        (
            &commitment_65(&f.env, f.guardian_seed),
            &Some(CardOrder {
                contract: stop_card_id.clone(),
                hash: card1,
            }),
        ),
    );
    let switch = ParsecKillSwitchClient::new(&f.env, &switch_id);
    let fleet_payload = Some(switch_id.clone()).to_xdr(&f.env);
    let fleet_sig = sign_action(&f, b"set_fleet", &fleet_payload, 1);
    f.treasury
        .pq_set_fleet(&Some(switch_id.clone()), &1, &fleet_sig);

    // Before the alarm, BN254 hidden-limits payment succeeds.
    assert_eq!(key_pays(&f, &k, &shop, 10_000_000), Ok(()));

    // Raise the signature alarm.
    let finder = Address::generate(&f.env);
    let alarm_msg = build_alarm_message(&f.env, &stop_card_id, &finder);
    let mut alarm_buf = [0u8; 256];
    let alarm_len = alarm_msg.len() as usize;
    alarm_msg.copy_into_slice(&mut alarm_buf[..alarm_len]);
    let alarm_sig = alarm_sk.sign(&alarm_buf[..alarm_len]);
    stop_card.raise_alarm(
        &AlarmProof::Ed25519(BytesN::from_array(&f.env, &alarm_sig.to_bytes())),
        &finder,
        &vec![&f.env],
    );
    assert_eq!(stop_card.alarm_raised_at(), Some(100));

    // While the alarm stops the switch, BN254 hidden-limits payment is blocked.
    assert_eq!(
        key_pays(&f, &k, &shop, 10_000_000),
        Err(Ok(TreasuryError::FleetLockedDown))
    );

    // Owner reopens the switch with ML-DSA and a new stop card at a later ledger.
    f.env.ledger().set_sequence_number(101);
    let mut resume_raw = Bytes::from_slice(&f.env, b"RESUME_ALL");
    resume_raw.append(&Some(card2.clone()).to_xdr(&f.env));
    let resume_msg = build_pq_action_message(
        &f.env,
        &switch_id,
        &Bytes::from_slice(&f.env, b"resume_all"),
        0,
        &hash_bytes(&f.env, &resume_raw),
    );
    let resume_sig = sign_65(&f.env, f.guardian_seed, &resume_msg);
    switch.pq_resume_all(&Some(card2), &0, &resume_sig);

    // After reopen, the current parsec-hidden-limits still accepts BN254 limits and payment passes.
    assert_eq!(key_pays(&f, &k, &shop, 10_000_000), Ok(()));
}

#[test]
fn test_mutation_expiry_boundaries_direct_and_delegated() {
    let f = setup_fixture();
    let depositor = Address::generate(&f.env);
    f.token_admin.mint(&depositor, &100_000_000);
    f.treasury.deposit_muxed(
        &depositor,
        MuxedAddress::new(f.treasury_id.clone(), 1),
        &f.token_id,
        &100_000_000,
    );

    let agent = Address::generate(&f.env);
    let delegate = Address::generate(&f.env);
    let shop = Address::generate(&f.env);
    let expiry = 1_000_500u64;

    // Vault policy (for delegated spends) + direct agent policy + delegate policy, all expiring at `expiry`.
    let set_pol = |who: Address, nonce: u64| {
        let pol = AgentPolicy {
            agent: who,
            daily_usd_cap_e7: 100_000_000,
            per_tx_usd_cap_e7: 50_000_000,
            min_interval_secs: 0,
            allowlist: vec![&f.env, shop.clone()],
            expires_at: expiry,
            revoked: false,
            key_signs: false,
            hidden: HiddenLimits::No,
        };
        let sig = sign_action(&f, b"set_agent", &pol.clone().to_xdr(&f.env), nonce);
        f.treasury.pq_set_agent_policy(&pol, &nonce, &sig);
    };
    set_pol(agent.clone(), 0);
    set_pol(delegate.clone(), 1);
    set_pol(f.treasury_id.clone(), 2);
    f.env.as_contract(&f.treasury_id, || {
        f.env
            .storage()
            .persistent()
            .set(&DataKey::DelegateSigner(delegate.clone()), &true);
    });

    // At the exact expiry second (`now == expires_at`), both direct and delegated spends succeed.
    f.env.ledger().set_timestamp(expiry);
    MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &expiry);
    assert!(f
        .treasury
        .try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(shop.clone()),
            &1_000_000,
            &symbol_short!("XLM"),
        )
        .is_ok());

    let ctx = Context::Contract(ContractContext {
        contract: f.token_id.clone(),
        fn_name: symbol_short!("transfer"),
        args: vec![
            &f.env,
            f.treasury_id.clone().into_val(&f.env),
            shop.clone().into_val(&f.env),
            1_000_000i128.into_val(&f.env),
        ],
    });
    let del_ok = f.env.as_contract(&f.treasury_id, || {
        authorize_delegated_contexts(
            &f.env,
            &vec![&f.env, ctx.clone()],
            &vec![&f.env, delegate.clone()],
        )
    });
    assert_eq!(del_ok, Ok(()));

    // One second later (`now == expires_at + 1`), both direct and delegated spends are rejected.
    f.env.ledger().set_timestamp(expiry + 1);
    MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &25_000_000_000_000, &(expiry + 1));
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(shop.clone()),
            &1_000_000,
            &symbol_short!("XLM"),
        ),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
    let del_err = f.env.as_contract(&f.treasury_id, || {
        authorize_delegated_contexts(&f.env, &vec![&f.env, ctx], &vec![&f.env, delegate])
    });
    assert_eq!(del_err, Err(TreasuryError::AgentRevokedOrExpired));
}

#[test]
fn test_mutation_unspent_hidden_limits_key_earns_full_reward_and_zero_skips_transfer() {
    use soroban_sdk::testutils::Events as _;

    // Case 1: unspent hidden-limits key (daily_usd_cap_e7 == 0, spent == 0) earns full reward.
    let f = setup_fixture();
    let (k, _, _) = hidden_agent(&f);
    assert_eq!(set_reward(&f, &k.address, 25_000_000, 1), Ok(()));
    let finder = Address::generate(&f.env);
    let paid = f.treasury.report_leaked_key(
        &public_key(&f, &k),
        &finder,
        &leak_signature(&f, &k, &finder),
    );
    assert_eq!(paid.as_ref().map(|r| r.amount), Some(25_000_000));
    assert_eq!(f.token.balance(&finder), 25_000_000);

    // Case 2: spent hidden-limits key earns 0 reward and does NOT emit a token transfer event.
    let f2 = setup_fixture();
    let (k2, limits, root) = hidden_agent(&f2);
    let shop = MuxedAddress::from(Address::from_str(&f2.env, shown::SHOP));
    let amounts = ShownLimits {
        per_payment_usd_e7: 60_000_000,
        per_day_usd_e7: 200_000_000,
    };
    let proof = LimitsProof {
        a: from_hex(&f2.env, shown::A),
        b: from_hex(&f2.env, shown::B),
        c: from_hex(&f2.env, shown::C),
    };
    limits.show(&root, &shop, &amounts, &proof);
    assert_eq!(set_reward(&f2, &k2.address, 25_000_000, 1), Ok(()));
    assert_eq!(key_pays(&f2, &k2, &shop, 4_000_000), Ok(()));

    let finder2 = Address::generate(&f2.env);
    let paid2 = f2.treasury.report_leaked_key(
        &public_key(&f2, &k2),
        &finder2,
        &leak_signature(&f2, &k2, &finder2),
    );
    assert_eq!(paid2.as_ref().map(|r| r.amount), Some(0));
    assert_eq!(f2.token.balance(&finder2), 0);
    let transfer_events = f2
        .env
        .events()
        .all()
        .filter_by_contract(&f2.token_id)
        .events()
        .len();
    assert_eq!(
        transfer_events, 0,
        "zero reward must not invoke token.transfer"
    );
}

#[test]
fn test_mutation_pq_outflow_ignores_non_token_fns_and_cancel_pending_emits_count() {
    use soroban_sdk::testutils::Events as _;

    let f = setup_fixture();
    let depositor = Address::generate(&f.env);
    f.token_admin.mint(&depositor, &100_000);
    f.treasury.deposit_muxed(
        &depositor,
        MuxedAddress::new(f.treasury_id.clone(), 1),
        &f.token_id,
        &100_000,
    );
    let other = Address::generate(&f.env);
    // Non-transfer 3-arg, non-burn 2-arg, and non-approve 4-arg calls on an external contract
    // must NOT be treated as token outflows or debit ColdPq.
    let contexts = vec![
        &f.env,
        Context::Contract(ContractContext {
            contract: f.token_id.clone(),
            fn_name: symbol_short!("ping3"),
            args: vec![
                &f.env,
                f.treasury_id.clone().into_val(&f.env),
                other.clone().into_val(&f.env),
                10_000i128.into_val(&f.env),
            ],
        }),
        Context::Contract(ContractContext {
            contract: f.token_id.clone(),
            fn_name: symbol_short!("ping2"),
            args: vec![
                &f.env,
                f.treasury_id.clone().into_val(&f.env),
                10_000i128.into_val(&f.env),
            ],
        }),
        Context::Contract(ContractContext {
            contract: f.token_id.clone(),
            fn_name: symbol_short!("ping4"),
            args: vec![
                &f.env,
                f.treasury_id.clone().into_val(&f.env),
                other.clone().into_val(&f.env),
                10_000i128.into_val(&f.env),
                9_999u32.into_val(&f.env),
            ],
        }),
    ];
    assert_eq!(pq_check_auth(&f, contexts), Ok(()));
    assert_buckets(&f, 70_000, 20_000, 10_000);

    // Open one allowance, lock down, and verify PendingCancelledEvent reports allowances_ended == 1.
    register_token(&f, 0);
    let spender = Address::generate(&f.env);
    allow(&f, &spender, 5_000);
    let sig = sign_action(
        &f,
        b"lockdown",
        &Bytes::from_slice(&f.env, b"LOCKDOWN_ON"),
        1,
    );
    f.treasury.pq_activate_lockdown(&1, &sig);
    let events = f.env.events().all().filter_by_contract(&f.treasury_id);
    let debug = std::format!("{:?}", events.events());
    assert!(
        debug.contains("pending_cancelled")
            && debug.contains("allowances_ended")
            && debug.contains("U32(1)"),
        "expected PendingCancelledEvent with allowances_ended == 1, got: {}",
        debug
    );
}

#[test]
fn test_mutation_shared_budget_cap_allows_within_cap_and_blocks_over_cap() {
    use parsec_kill_switch::{ParsecKillSwitch, ParsecKillSwitchClient};

    let f = setup_fixture();
    let depositor = Address::generate(&f.env);
    f.token_admin.mint(&depositor, &1_000_000_000);
    f.treasury.deposit_muxed(
        &depositor,
        MuxedAddress::new(f.treasury_id.clone(), 1),
        &f.token_id,
        &1_000_000_000,
    );

    let switch_id = f.env.register(
        ParsecKillSwitch,
        (
            &commitment_65(&f.env, f.guardian_seed),
            &None::<parsec_kill_switch::CardOrder>,
        ),
    );
    let switch = ParsecKillSwitchClient::new(&f.env, &switch_id);

    // Set shared cap of $1.00 (10_000_000 e7) on the switch for this vault.
    let cap: Option<i128> = Some(10_000_000);
    let wallets = vec![&f.env, f.treasury_id.clone()];
    let mut cap_raw = cap.to_xdr(&f.env);
    cap_raw.append(&wallets.clone().to_xdr(&f.env));
    let cap_msg = build_pq_action_message(
        &f.env,
        &switch_id,
        &Bytes::from_slice(&f.env, b"shared_cap"),
        0,
        &hash_bytes(&f.env, &cap_raw),
    );
    let cap_sig = sign_65(&f.env, f.guardian_seed, &cap_msg);
    switch.pq_set_shared_cap(&cap, &wallets, &0, &cap_sig);

    // Wire vault to switch and enable shared budget.
    let fleet = Some(switch_id.clone());
    let fleet_sig = sign_action(&f, b"set_fleet", &fleet.clone().to_xdr(&f.env), 0);
    f.treasury.pq_set_fleet(&fleet, &0, &fleet_sig);
    let share_sig = sign_action(&f, b"share_cap", &true.to_xdr(&f.env), 1);
    f.treasury.pq_share_budget(&true, &1, &share_sig);

    // Register an agent with a larger local cap ($5.00) so only the shared cap ($1.00) binds.
    let agent = Address::generate(&f.env);
    let shop = Address::generate(&f.env);
    let pol = AgentPolicy {
        agent: agent.clone(),
        daily_usd_cap_e7: 50_000_000,
        per_tx_usd_cap_e7: 50_000_000,
        min_interval_secs: 0,
        allowlist: vec![&f.env, shop.clone()],
        expires_at: 2_000_000,
        revoked: false,
        key_signs: false,
        hidden: HiddenLimits::No,
    };
    let pol_sig = sign_action(&f, b"set_agent", &pol.clone().to_xdr(&f.env), 2);
    f.treasury.pq_set_agent_policy(&pol, &2, &pol_sig);

    // At $0.25/XLM: 2 XLM = $0.50 (within $1.00 shared cap -> passes).
    assert!(f
        .treasury
        .try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(shop.clone()),
            &20_000_000,
            &symbol_short!("XLM"),
        )
        .is_ok());

    // Next 3 XLM = $0.75 (total $1.25 > $1.00 shared cap -> SharedCapExceeded).
    assert_eq!(
        f.treasury.try_agent_spend(
            &agent,
            &f.token_id,
            MuxedAddress::from(shop),
            &30_000_000,
            &symbol_short!("XLM"),
        ),
        Err(Ok(TreasuryError::SharedCapExceeded))
    );
}
