//! Stateful property tests for `parsec-treasury` (`parsec-vault`).
//!
//! Runs >= 10,000 randomized contract operations from a fixed deterministic seed
//! across muxed deposits, direct transfers + reconciles, multi-agent spends
//! (allowed and disallowed recipients, varied amounts, over-hot attempts), and
//! time advances across 24-hour sliding windows. Verifies after every step:
//! 1. `cold_pq + tax_reserve + agent_hot == total_tracked <= real_token_balance`.
//! 2. No agent ever exceeds its rolling 24-hour `daily_usd_cap_e7` across any
//!    sequence of calls (checked against both contract state and an independent
//!    shadow sliding-window log).
//! 3. `cold_pq` never decreases via any agent call.

use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_price_guard::{OracleConfig, ParsecPriceGuard};
use parsec_treasury::{DataKey, ParsecTreasury, ParsecTreasuryClient};
use parsec_types::{
    build_pq_action_message, compute_pk_hash, hash_bytes, AgentPolicy, Asset, HiddenLimits,
    PqKeyCommitment, PqParamSet, PqSignaturePayload, PriceData, SplitRule,
};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestRunner};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger as _, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress,
};

const START_TS: u64 = 1_000_000;
const DAY_SECS: u64 = 86_400;
const CASES: u32 = 10;
const STEPS_PER_CASE: usize = 1_000; // 10 * 1,000 = 10,000 steps (>= 10,000)

#[contract]
pub struct PropMockOracle;

#[contracttype]
#[derive(Clone)]
enum PropOracleKey {
    Price,
    Timestamp,
}

#[contractimpl]
impl PropMockOracle {
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage().instance().set(&PropOracleKey::Price, &price);
        env.storage()
            .instance()
            .set(&PropOracleKey::Timestamp, &timestamp);
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        Some(PriceData {
            price: env
                .storage()
                .instance()
                .get(&PropOracleKey::Price)
                .unwrap_or(0),
            timestamp: env
                .storage()
                .instance()
                .get(&PropOracleKey::Timestamp)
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

#[derive(Clone, Debug)]
enum Op {
    DepositMuxed {
        muxed_id: u64,
        amount: i128,
    },
    DirectTransferOnly {
        amount: i128,
    },
    Reconcile {
        muxed_id: u64,
        tx_seed: u64,
    },
    AgentSpend {
        agent_idx: usize,
        amount: i128,
        use_allowed_recipient: bool,
    },
    AgentTryDrainCold {
        agent_idx: usize,
    },
    AdvanceTime {
        secs: u64,
    },
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (1u64..=5u64, 100_000i128..=80_000_000i128).prop_map(|(muxed_id, amount)| {
            Op::DepositMuxed { muxed_id, amount }
        }),
        2 => (100_000i128..=40_000_000i128).prop_map(|amount| Op::DirectTransferOnly { amount }),
        2 => (1u64..=5u64, 1u64..=100_000u64).prop_map(|(muxed_id, tx_seed)| Op::Reconcile {
            muxed_id,
            tx_seed,
        }),
        6 => (0usize..2usize, 10_000i128..=30_000_000i128, any::<bool>()).prop_map(
            |(agent_idx, amount, use_allowed_recipient)| Op::AgentSpend {
                agent_idx,
                amount,
                use_allowed_recipient,
            }
        ),
        1 => (0usize..2usize).prop_map(|agent_idx| Op::AgentTryDrainCold { agent_idx }),
        3 => (1u64..=36_000u64).prop_map(|secs| Op::AdvanceTime { secs }),
    ]
}

#[test]
fn stateful_treasury_buckets_daily_cap_and_cold_pq_invariants() {
    let config = Config {
        cases: CASES,
        rng_seed: RngSeed::Fixed(0x5041_5253_4543_0002),
        failure_persistence: None,
        ..Config::default()
    };
    let mut runner = TestRunner::new(config);
    let strategy = proptest::collection::vec(op_strategy(), STEPS_PER_CASE);
    let total_steps = std::sync::atomic::AtomicUsize::new(0);

    runner
        .run(&strategy, |ops| {
            let env = Env::new_with_config(EnvTestConfig {
                capture_snapshot_at_drop: false,
            });
            env.mock_all_auths();
            let mut now = START_TS;
            env.ledger().set_timestamp(now);

            let oracle_id = env.register(PropMockOracle, ());
            let oracle = PropMockOracleClient::new(&env, &oracle_id);
            // XLM = $0.25 (14 decimals => 25_000_000_000_000)
            let xlm_price_14: i128 = 25_000_000_000_000;
            oracle.set(&xlm_price_14, &now);

            let guard_id = env.register(
                ParsecPriceGuard,
                (
                    &commitment_65(&env, [0x31; 32]),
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

            let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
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
                    &(START_TS + 30 * DAY_SECS),
                    &None::<Address>,
                ),
            );
            let treasury = ParsecTreasuryClient::new(&env, &treasury_id);

            let reconciler = Address::generate(&env);
            let depositor = Address::generate(&env);
            token_admin.mint(&depositor, &100_000_000_000_000i128);

            let supplier = Address::generate(&env);
            let stranger = Address::generate(&env);
            let agents = [Address::generate(&env), Address::generate(&env)];
            let daily_caps_e7: [i128; 2] = [50_000_000, 120_000_000]; // $5.00 and $12.00
            let per_tx_caps_e7: [i128; 2] = [20_000_000, 40_000_000]; // $2.00 and $4.00

            env.as_contract(&treasury_id, || {
                env.storage().persistent().set(
                    &DataKey::TokenSymbol(token_id.clone()),
                    &symbol_short!("XLM"),
                );
                env.storage()
                    .instance()
                    .set(&DataKey::Reconciler, &reconciler);
            });

            // Register both agents via real guardian-signed `pq_set_agent_policy`
            for (i, agent) in agents.iter().enumerate() {
                let policy = AgentPolicy {
                    agent: agent.clone(),
                    per_tx_usd_cap_e7: per_tx_caps_e7[i],
                    daily_usd_cap_e7: daily_caps_e7[i],
                    min_interval_secs: 60,
                    allowlist: vec![&env, supplier.clone()],
                    expires_at: 0,
                    revoked: false,
                    key_signs: false,
                    hidden: HiddenLimits::No,
                };
                let payload_hash = hash_bytes(&env, &policy.clone().to_xdr(&env));
                let nonce = i as u64;
                let msg = build_pq_action_message(
                    &env,
                    &treasury_id,
                    &Bytes::from_slice(&env, b"set_agent"),
                    nonce,
                    &payload_hash,
                );
                let sig = sign_65(&env, guardian_seed, &msg);
                treasury.pq_set_agent_policy(&policy, &nonce, &sig);
            }

            let mut shadow_spends: [std::vec::Vec<(u64, i128)>; 2] =
                [std::vec::Vec::new(), std::vec::Vec::new()];
            let mut tx_counter: u64 = 1;
            let mut cold_before = treasury.get_bucket_balances(&token_id).cold_pq;

            for op in ops {
                total_steps.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut agent_called: Option<usize> = None;

                match op {
                    Op::DepositMuxed { muxed_id, amount } => {
                        let to = MuxedAddress::new(treasury_id.clone(), muxed_id);
                        let _ = treasury.try_deposit_muxed(&depositor, &to, &token_id, &amount);
                    }
                    Op::DirectTransferOnly { amount } => {
                        let to = MuxedAddress::new(treasury_id.clone(), 1);
                        token.transfer(&depositor, &to, &amount);
                    }
                    Op::Reconcile { muxed_id, tx_seed } => {
                        let b = treasury.get_bucket_balances(&token_id);
                        let untracked = token.balance(&treasury_id) - b.total_tracked;
                        if untracked > 0 {
                            let mut raw = [0u8; 32];
                            raw[..8].copy_from_slice(&tx_counter.to_be_bytes());
                            raw[8..16].copy_from_slice(&tx_seed.to_be_bytes());
                            tx_counter += 1;
                            let tx_ref = BytesN::from_array(&env, &raw);
                            let _ = treasury.try_reconcile_direct_muxed_deposit(
                                &muxed_id,
                                &token_id,
                                &untracked,
                                &tx_ref,
                            );
                        }
                    }
                    Op::AgentSpend {
                        agent_idx,
                        amount,
                        use_allowed_recipient,
                    } => {
                        agent_called = Some(agent_idx);
                        let agent = &agents[agent_idx];
                        let dest = if use_allowed_recipient {
                            MuxedAddress::from(supplier.clone())
                        } else {
                            MuxedAddress::from(stranger.clone())
                        };
                        let res = treasury.try_agent_spend(
                            agent,
                            &token_id,
                            &dest,
                            &amount,
                            &symbol_short!("XLM"),
                        );
                        if let Ok(Ok(_)) = res {
                            // Exact USD e7 at $0.25/XLM
                            let usd_e7 = (amount * xlm_price_14) / 100_000_000_000_000;
                            shadow_spends[agent_idx].push((now, usd_e7));
                        }
                    }
                    Op::AgentTryDrainCold { agent_idx } => {
                        agent_called = Some(agent_idx);
                        let b = treasury.get_bucket_balances(&token_id);
                        let attempt = b.agent_hot + 1;
                        let dest = MuxedAddress::from(supplier.clone());
                        let res = treasury.try_agent_spend(
                            &agents[agent_idx],
                            &token_id,
                            &dest,
                            &attempt,
                            &symbol_short!("XLM"),
                        );
                        prop_assert!(
                            res.is_err(),
                            "agent spent {} when AgentHot was only {}",
                            attempt,
                            b.agent_hot
                        );
                    }
                    Op::AdvanceTime { secs } => {
                        now += secs;
                        env.ledger().set_timestamp(now);
                        oracle.set(&xlm_price_14, &now);
                    }
                }

                // Invariant 1: cold + reserve + hot == total_tracked <= real token balance
                let b = treasury.get_bucket_balances(&token_id);
                let real_balance = token.balance(&treasury_id);
                prop_assert!(b.cold_pq >= 0 && b.tax_reserve >= 0 && b.agent_hot >= 0);
                prop_assert_eq!(
                    b.cold_pq + b.tax_reserve + b.agent_hot,
                    b.total_tracked,
                    "bucket sum != total_tracked"
                );
                prop_assert!(
                    b.total_tracked <= real_balance,
                    "total_tracked {} > real_balance {}",
                    b.total_tracked,
                    real_balance
                );
                // Invariant 3: ColdPq never decreases via any agent call (or overall without guardian withdraw)
                if agent_called.is_some() {
                    prop_assert_eq!(
                        b.cold_pq,
                        cold_before,
                        "ColdPq changed during agent call: {} -> {}",
                        cold_before,
                        b.cold_pq
                    );
                } else {
                    prop_assert!(
                        b.cold_pq >= cold_before,
                        "ColdPq shrank from {} to {}",
                        cold_before,
                        b.cold_pq
                    );
                }
                cold_before = b.cold_pq;

                // Invariant 2: no agent ever exceeds its rolling 24h daily USD cap
                if let Some(i) = agent_called {
                    let on_chain_daily = treasury.get_agent_daily_spend(&agents[i]);
                    prop_assert!(
                        on_chain_daily <= daily_caps_e7[i],
                        "agent {} on-chain daily spend {} > cap {}",
                        i,
                        on_chain_daily,
                        daily_caps_e7[i]
                    );
                    let shadow_24h: i128 = shadow_spends[i]
                        .iter()
                        .filter(|(ts, _)| now.saturating_sub(*ts) < DAY_SECS)
                        .map(|(_, usd)| *usd)
                        .sum();
                    prop_assert!(
                        shadow_24h <= daily_caps_e7[i],
                        "agent {} shadow 24h spend {} > cap {}",
                        i,
                        shadow_24h,
                        daily_caps_e7[i]
                    );
                }
            }
            for (i, agent) in agents.iter().enumerate() {
                prop_assert!(treasury.get_agent_daily_spend(agent) <= daily_caps_e7[i]);
            }
            Ok(())
        })
        .expect("stateful treasury proptest failed");

    let executed = total_steps.load(std::sync::atomic::Ordering::Relaxed);
    assert!(
        executed >= 10_000,
        "expected >= 10,000 steps, ran {}",
        executed
    );
}
