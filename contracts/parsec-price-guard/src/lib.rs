#![no_std]

//! `parsec-price-guard`: medianized, staleness-checked and divergence-checked SEP-40 USD prices.
//!
//! Every configuration change is authorized by an ML-DSA guardian commitment (FIPS 204, context
//! `b"parsec/v1"`) with a monotonic nonce. There is no classical `admin: Address`: a leaked
//! sponsor, fee payer or agent Ed25519 key cannot swap an oracle, lower the quorum or relax the
//! staleness window, so it cannot move the USD price that every vault cap is enforced against.

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, hash_bytes, verify_pq_commitment_and_sig, Asset,
    GuardedPrice, PqKeyCommitment, PqSignaturePayload, Sep40OracleClient, USD_E7_SCALE,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, xdr::ToXdr, Address, Bytes,
    BytesN, Env, Vec,
};

const MAX_FUTURE_SKEW_SECS: u64 = 60;
const MAX_ALLOWED_DEVIATION_BPS: u32 = 5_000;
/// Upper bound on configured oracles (bounded cost per price read).
pub const MAX_ORACLES: u32 = 8;
/// Upper bound on a single oracle's staleness window (7 days).
pub const MAX_STALENESS_LIMIT_SECS: u64 = 604_800;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Guardian,
    PqNonce,
    Oracles,
    MinQuorum,
    MaxDeviationBps,
}

/// One SEP-40 oracle and the oldest price (in seconds) the guard accepts from it. Feeds update
/// at different cadences (Reflector every few minutes, RedStone's Testnet adapter up to a day in
/// quiet markets), so each source has its own window.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleConfig {
    pub oracle: Address,
    pub max_staleness_secs: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceGuardConfig {
    pub guardian: PqKeyCommitment,
    pub pq_nonce: u64,
    pub min_quorum: u32,
    pub max_deviation_bps: u32,
    pub oracle_count: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OraclesSetEvent {
    pub oracle_count: u32,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuorumSetEvent {
    pub min_quorum: u32,
    pub max_deviation_bps: u32,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleStalenessSetEvent {
    #[topic]
    pub oracle: Address,
    pub max_staleness_secs: u64,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardGuardianRotatedEvent {
    pub new_pk_hash: BytesN<32>,
    pub nonce: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardError {
    InvalidConfig = 1,
    OracleAlreadyExists = 2,
    OracleNotFound = 3,
    InsufficientQuorum = 4,
    OracleDivergence = 5,
    InvalidAmount = 6,
    ArithmeticOverflow = 7,
    InvalidNonce = 8,
    PqAuthFailed = 9,
}

#[contract]
pub struct ParsecPriceGuard;

fn normalize_to_e7(price: i128, decimals: u32) -> Option<i128> {
    if price <= 0 {
        return None;
    }
    if decimals == 7 {
        Some(price)
    } else if decimals > 7 {
        let diff = decimals - 7;
        let factor = 10_i128.checked_pow(diff)?;
        let normalized = price.checked_div(factor)?;
        if normalized <= 0 {
            None
        } else {
            Some(normalized)
        }
    } else {
        let diff = 7 - decimals;
        let factor = 10_i128.checked_pow(diff)?;
        price.checked_mul(factor)
    }
}

fn sort_i128(vals: &mut Vec<i128>) {
    let n = vals.len();
    for i in 1..n {
        let key = vals.get(i).unwrap();
        let mut j = i;
        while j > 0 {
            let prev = vals.get(j - 1).unwrap();
            if prev > key {
                vals.set(j, prev);
                j -= 1;
            } else {
                break;
            }
        }
        vals.set(j, key);
    }
}

fn sort_u64(vals: &mut Vec<u64>) {
    let n = vals.len();
    for i in 1..n {
        let key = vals.get(i).unwrap();
        let mut j = i;
        while j > 0 {
            let prev = vals.get(j - 1).unwrap();
            if prev > key {
                vals.set(j, prev);
                j -= 1;
            } else {
                break;
            }
        }
        vals.set(j, key);
    }
}

/// Checks a full oracle set: 1..=MAX_ORACLES entries, no duplicates, every staleness window in
/// `1..=MAX_STALENESS_LIMIT_SECS`, and enough sources for `min_quorum`.
fn validate_oracles(oracles: &Vec<OracleConfig>, min_quorum: u32) -> Result<(), GuardError> {
    if oracles.is_empty() || oracles.len() > MAX_ORACLES {
        return Err(GuardError::InvalidConfig);
    }
    for (i, cfg) in oracles.iter().enumerate() {
        if cfg.max_staleness_secs == 0 || cfg.max_staleness_secs > MAX_STALENESS_LIMIT_SECS {
            return Err(GuardError::InvalidConfig);
        }
        for other in oracles.iter().skip(i + 1) {
            if other.oracle == cfg.oracle {
                return Err(GuardError::OracleAlreadyExists);
            }
        }
    }
    validate_quorum(oracles.len(), min_quorum)
}

fn validate_quorum(oracle_count: u32, min_quorum: u32) -> Result<(), GuardError> {
    if min_quorum < 1 || oracle_count < min_quorum {
        return Err(GuardError::InvalidConfig);
    }
    Ok(())
}

fn validate_deviation(max_deviation_bps: u32) -> Result<(), GuardError> {
    if max_deviation_bps > MAX_ALLOWED_DEVIATION_BPS {
        return Err(GuardError::InvalidConfig);
    }
    Ok(())
}

fn read_oracles(env: &Env) -> Vec<OracleConfig> {
    env.storage().instance().get(&DataKey::Oracles).unwrap()
}

/// Verifies a guardian ML-DSA signature over `build_pq_action_message(guard, tag, nonce, hash)`
/// and advances the nonce. Every configuration entry point goes through here.
fn verify_and_advance_pq_nonce(
    env: &Env,
    action_tag: &[u8],
    nonce: u64,
    payload_hash: &BytesN<32>,
    pq_sig: &PqSignaturePayload,
) -> Result<(), GuardError> {
    let current: u64 = env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0);
    if nonce != current {
        return Err(GuardError::InvalidNonce);
    }
    let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
    let msg = build_pq_action_message(
        env,
        &env.current_contract_address(),
        &Bytes::from_slice(env, action_tag),
        nonce,
        payload_hash,
    );
    verify_pq_commitment_and_sig(env, &guardian, &msg, pq_sig)
        .map_err(|_| GuardError::PqAuthFailed)?;
    let next = current
        .checked_add(1)
        .ok_or(GuardError::ArithmeticOverflow)?;
    env.storage().instance().set(&DataKey::PqNonce, &next);
    bump_instance_ttl(env);
    Ok(())
}

/// Payload hashed for `pq_set_quorum` (tag `set_quorum`): `min_quorum (u32 BE) || max_deviation_bps (u32 BE)`.
pub fn quorum_payload(env: &Env, min_quorum: u32, max_deviation_bps: u32) -> Bytes {
    let mut raw = Bytes::from_array(env, &min_quorum.to_be_bytes());
    raw.append(&Bytes::from_array(env, &max_deviation_bps.to_be_bytes()));
    raw
}

/// Payload hashed for `pq_set_oracle_staleness` (tag `set_stale`): `oracle XDR || max_staleness_secs (u64 BE)`.
pub fn staleness_payload(env: &Env, oracle: &Address, max_staleness_secs: u64) -> Bytes {
    let mut raw = oracle.clone().to_xdr(env);
    raw.append(&Bytes::from_array(env, &max_staleness_secs.to_be_bytes()));
    raw
}

#[contractimpl]
impl ParsecPriceGuard {
    pub fn __constructor(
        env: Env,
        guardian: PqKeyCommitment,
        oracles: Vec<OracleConfig>,
        min_quorum: u32,
        max_deviation_bps: u32,
    ) -> Result<(), GuardError> {
        validate_oracles(&oracles, min_quorum)?;
        validate_deviation(max_deviation_bps)?;
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::PqNonce, &0u64);
        env.storage().instance().set(&DataKey::Oracles, &oracles);
        env.storage()
            .instance()
            .set(&DataKey::MinQuorum, &min_quorum);
        env.storage()
            .instance()
            .set(&DataKey::MaxDeviationBps, &max_deviation_bps);
        bump_instance_ttl(&env);
        Ok(())
    }

    /// Guardian-signed (tag `set_oracles`, payload `sha256(oracles XDR)`) replacement of the whole
    /// oracle set. The new set must still satisfy the current `min_quorum`.
    pub fn pq_set_oracles(
        env: Env,
        oracles: Vec<OracleConfig>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), GuardError> {
        let min_quorum: u32 = env.storage().instance().get(&DataKey::MinQuorum).unwrap();
        validate_oracles(&oracles, min_quorum)?;
        let payload_hash = hash_bytes(&env, &oracles.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"set_oracles", nonce, &payload_hash, &pq_sig)?;
        env.storage().instance().set(&DataKey::Oracles, &oracles);
        OraclesSetEvent {
            oracle_count: oracles.len(),
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed (tag `set_quorum`, payload [`quorum_payload`]) quorum and divergence bound.
    pub fn pq_set_quorum(
        env: Env,
        min_quorum: u32,
        max_deviation_bps: u32,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), GuardError> {
        validate_quorum(read_oracles(&env).len(), min_quorum)?;
        validate_deviation(max_deviation_bps)?;
        let payload_hash = hash_bytes(&env, &quorum_payload(&env, min_quorum, max_deviation_bps));
        verify_and_advance_pq_nonce(&env, b"set_quorum", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::MinQuorum, &min_quorum);
        env.storage()
            .instance()
            .set(&DataKey::MaxDeviationBps, &max_deviation_bps);
        QuorumSetEvent {
            min_quorum,
            max_deviation_bps,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed (tag `set_stale`, payload [`staleness_payload`]) staleness window of one
    /// configured oracle.
    pub fn pq_set_oracle_staleness(
        env: Env,
        oracle: Address,
        max_staleness_secs: u64,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), GuardError> {
        if max_staleness_secs == 0 || max_staleness_secs > MAX_STALENESS_LIMIT_SECS {
            return Err(GuardError::InvalidConfig);
        }
        let mut oracles = read_oracles(&env);
        let index = oracles
            .iter()
            .position(|c| c.oracle == oracle)
            .ok_or(GuardError::OracleNotFound)? as u32;
        let payload_hash = hash_bytes(&env, &staleness_payload(&env, &oracle, max_staleness_secs));
        verify_and_advance_pq_nonce(&env, b"set_stale", nonce, &payload_hash, &pq_sig)?;
        oracles.set(
            index,
            OracleConfig {
                oracle: oracle.clone(),
                max_staleness_secs,
            },
        );
        env.storage().instance().set(&DataKey::Oracles, &oracles);
        OracleStalenessSetEvent {
            oracle,
            max_staleness_secs,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed (tag `rot_guard`, payload `sha256(new_guardian XDR)`) guardian rotation.
    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), GuardError> {
        let payload_hash = hash_bytes(&env, &new_guardian.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"rot_guard", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Guardian, &new_guardian);
        GuardGuardianRotatedEvent {
            new_pk_hash: new_guardian.pk_hash,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_guarded_price_e7(env: Env, asset: Asset) -> Result<GuardedPrice, GuardError> {
        let oracles = read_oracles(&env);
        let min_quorum: u32 = env.storage().instance().get(&DataKey::MinQuorum).unwrap();
        let max_deviation_bps: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxDeviationBps)
            .unwrap();

        let now = env.ledger().timestamp();
        let mut prices = Vec::new(&env);
        let mut timestamps = Vec::new(&env);

        for cfg in oracles.iter() {
            let client = Sep40OracleClient::new(&env, &cfg.oracle);
            let decimals = match client.try_decimals() {
                Ok(Ok(d)) => d,
                _ => continue,
            };
            let price_data = match client.try_lastprice(&asset) {
                Ok(Ok(Some(p))) => p,
                _ => continue,
            };
            if price_data.price <= 0 {
                continue;
            }
            if price_data.timestamp > now.saturating_add(MAX_FUTURE_SKEW_SECS) {
                continue;
            }
            if now.saturating_sub(price_data.timestamp) > cfg.max_staleness_secs {
                continue;
            }
            if let Some(norm) = normalize_to_e7(price_data.price, decimals) {
                prices.push_back(norm);
                timestamps.push_back(price_data.timestamp);
            }
        }

        let count = prices.len();
        if count < min_quorum {
            return Err(GuardError::InsufficientQuorum);
        }

        sort_i128(&mut prices);
        sort_u64(&mut timestamps);

        let mid = count / 2;
        let median_price = if count % 2 == 1 {
            prices.get(mid).unwrap()
        } else {
            let a = prices.get(mid - 1).unwrap();
            let b = prices.get(mid).unwrap();
            a.checked_add(b)
                .ok_or(GuardError::ArithmeticOverflow)?
                .checked_div(2)
                .ok_or(GuardError::ArithmeticOverflow)?
        };

        let timestamp_median = if count % 2 == 1 {
            timestamps.get(mid).unwrap()
        } else {
            let a = timestamps.get(mid - 1).unwrap();
            let b = timestamps.get(mid).unwrap();
            a.saturating_add(b) / 2
        };

        let min_price = prices.get(0).unwrap();
        let max_price = prices.get(count - 1).unwrap();
        let spread = max_price
            .checked_sub(min_price)
            .ok_or(GuardError::ArithmeticOverflow)?;
        let spread_bps_i128 = spread
            .checked_mul(10_000)
            .ok_or(GuardError::ArithmeticOverflow)?
            .checked_div(median_price)
            .ok_or(GuardError::ArithmeticOverflow)?;

        if spread_bps_i128 > max_deviation_bps as i128 {
            return Err(GuardError::OracleDivergence);
        }

        Ok(GuardedPrice {
            price_e7: median_price,
            timestamp_median,
            sources_used: count,
            spread_bps: spread_bps_i128 as u32,
        })
    }

    pub fn convert_to_usd_e7(
        env: Env,
        asset: Asset,
        token_amount_e7: i128,
    ) -> Result<i128, GuardError> {
        if token_amount_e7 < 0 {
            return Err(GuardError::InvalidAmount);
        }
        // Called inside every agent_spend / settle_voucher write, which keeps the guard alive.
        bump_instance_ttl(&env);
        let guarded = Self::get_guarded_price_e7(env, asset)?;
        if token_amount_e7 == 0 {
            return Ok(0);
        }
        token_amount_e7
            .checked_mul(guarded.price_e7)
            .ok_or(GuardError::ArithmeticOverflow)?
            .checked_div(USD_E7_SCALE)
            .ok_or(GuardError::ArithmeticOverflow)
    }

    pub fn get_config(env: Env) -> PriceGuardConfig {
        PriceGuardConfig {
            guardian: env.storage().instance().get(&DataKey::Guardian).unwrap(),
            pq_nonce: env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0),
            min_quorum: env.storage().instance().get(&DataKey::MinQuorum).unwrap(),
            max_deviation_bps: env
                .storage()
                .instance()
                .get(&DataKey::MaxDeviationBps)
                .unwrap(),
            oracle_count: read_oracles(&env).len(),
        }
    }

    pub fn get_oracles(env: Env) -> Vec<OracleConfig> {
        read_oracles(&env)
    }

    pub fn get_nonce(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{ExpandedSigningKey, MlDsa65};
    use parsec_types::{compute_pk_hash, PqParamSet, PriceData};
    use soroban_sdk::{
        symbol_short,
        testutils::{Address as _, Ledger as _},
    };

    const GUARDIAN_SEED: [u8; 32] = [0x21; 32];

    #[contract]
    pub struct MockOracle;

    #[contracttype]
    #[derive(Clone)]
    pub enum MockKey {
        Decimals,
        Price,
        Timestamp,
        ReturnNone,
    }

    #[contractimpl]
    impl MockOracle {
        pub fn set(env: Env, decimals: u32, price: i128, timestamp: u64, return_none: bool) {
            env.storage().instance().set(&MockKey::Decimals, &decimals);
            env.storage().instance().set(&MockKey::Price, &price);
            env.storage()
                .instance()
                .set(&MockKey::Timestamp, &timestamp);
            env.storage()
                .instance()
                .set(&MockKey::ReturnNone, &return_none);
        }

        pub fn decimals(env: Env) -> u32 {
            env.storage()
                .instance()
                .get(&MockKey::Decimals)
                .unwrap_or(14)
        }

        pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
            let none: bool = env
                .storage()
                .instance()
                .get(&MockKey::ReturnNone)
                .unwrap_or(false);
            if none {
                return None;
            }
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

    fn signing_key(seed: [u8; 32]) -> ExpandedSigningKey<MlDsa65> {
        ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into())
    }

    fn commitment(env: &Env, seed: [u8; 32]) -> PqKeyCommitment {
        let pk = Bytes::from_array(env, &signing_key(seed).verifying_key().encode().into());
        PqKeyCommitment {
            param_set: PqParamSet::MlDsa65,
            pk_hash: compute_pk_hash(env, &pk),
        }
    }

    fn sign(
        env: &Env,
        seed: [u8; 32],
        guard: &Address,
        tag: &[u8],
        nonce: u64,
        raw: &Bytes,
    ) -> PqSignaturePayload {
        let msg = build_pq_action_message(
            env,
            guard,
            &Bytes::from_slice(env, tag),
            nonce,
            &hash_bytes(env, raw),
        );
        let mut buf = [0u8; 512];
        let len = msg.len() as usize;
        msg.copy_into_slice(&mut buf[..len]);
        let sk = signing_key(seed);
        let sig = sk
            .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
            .unwrap();
        PqSignaturePayload {
            public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
            signature: Bytes::from_array(env, &sig.encode().into()),
        }
    }

    fn cfgs(env: &Env, oracles: &[Address], staleness: u64) -> Vec<OracleConfig> {
        let mut out = Vec::new(env);
        for o in oracles {
            out.push_back(OracleConfig {
                oracle: o.clone(),
                max_staleness_secs: staleness,
            });
        }
        out
    }

    fn setup_guard<'a>(
        env: &'a Env,
        oracles: Vec<OracleConfig>,
        min_quorum: u32,
        max_deviation_bps: u32,
    ) -> (Address, ParsecPriceGuardClient<'a>) {
        let id = env.register(
            ParsecPriceGuard,
            (
                &commitment(env, GUARDIAN_SEED),
                &oracles,
                min_quorum,
                max_deviation_bps,
            ),
        );
        (id.clone(), ParsecPriceGuardClient::new(env, &id))
    }

    fn deploy_mock(env: &Env, decimals: u32, price: i128, ts: u64) -> Address {
        let id = env.register(MockOracle, ());
        MockOracleClient::new(env, &id).set(&decimals, &price, &ts, &false);
        id
    }

    fn xlm() -> Asset {
        Asset::Other(symbol_short!("XLM"))
    }

    #[test]
    fn test_single_reflector_14_decimals_median() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        // $0.25 at 14 decimals = 25_000_000_000_000
        let o1 = deploy_mock(&env, 14, 25_000_000_000_000, 999_900);
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1], 300), 1, 500);
        let res = guard.get_guarded_price_e7(&xlm());
        assert_eq!(res.price_e7, 2_500_000); // $0.25 in e7
        assert_eq!(res.sources_used, 1);
        assert_eq!(res.spread_bps, 0);
    }

    #[test]
    fn test_two_oracles_even_median_mixed_decimals() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        // o1: 7 decimals -> $0.24 = 2_400_000; o2: 8 decimals -> $0.26 = 26_000_000
        let o1 = deploy_mock(&env, 7, 2_400_000, 999_950);
        let o2 = deploy_mock(&env, 8, 26_000_000, 999_990);
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1, o2], 300), 2, 1_000);
        let res = guard.get_guarded_price_e7(&xlm());
        assert_eq!(res.price_e7, 2_500_000);
        assert_eq!(res.sources_used, 2);
        assert_eq!(res.timestamp_median, 999_970);
    }

    #[test]
    fn test_reflector_plus_redstone_dual_quorum_with_per_oracle_staleness() {
        let env = Env::default();
        env.ledger().set_timestamp(2_000_000);
        // Reflector-like: 14 decimals, 10 minutes old, 3600 s window.
        let reflector = deploy_mock(&env, 14, 11_381_033_414_328, 2_000_000 - 600);
        // RedStone-adapter-like: 8 decimals, 20 hours old, 86400 s window.
        let redstone = deploy_mock(&env, 8, 11_367_627, 2_000_000 - 72_000);
        let mut oracles = Vec::new(&env);
        oracles.push_back(OracleConfig {
            oracle: reflector.clone(),
            max_staleness_secs: 3_600,
        });
        oracles.push_back(OracleConfig {
            oracle: redstone.clone(),
            max_staleness_secs: 86_400,
        });
        let (_, guard) = setup_guard(&env, oracles, 2, 500);
        let res = guard.get_guarded_price_e7(&xlm());
        assert_eq!(res.sources_used, 2);
        assert_eq!(res.price_e7, (1_138_103 + 1_136_762) / 2);
        assert!(res.spread_bps < 20);

        // The same 20-hour-old RedStone price would be stale under Reflector's 1 h window:
        // when Reflector itself goes stale, quorum 2 is lost and the guard refuses to quote.
        MockOracleClient::new(&env, &reflector).set(
            &14,
            &11_381_033_414_328,
            &(2_000_000 - 3_601),
            &false,
        );
        assert_eq!(
            guard.try_get_guarded_price_e7(&xlm()),
            Err(Ok(GuardError::InsufficientQuorum))
        );
    }

    #[test]
    fn test_three_oracles_odd_median() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 14, 24_500_000_000_000, 999_900);
        let o2 = deploy_mock(&env, 8, 25_000_000, 999_910);
        let o3 = deploy_mock(&env, 7, 2_550_000, 999_920);
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1, o2, o3], 300), 2, 500);
        let res = guard.get_guarded_price_e7(&xlm());
        assert_eq!(res.price_e7, 2_500_000);
        assert_eq!(res.sources_used, 3);
    }

    #[test]
    fn test_five_oracles_median() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_480_000, 999_900);
        let o2 = deploy_mock(&env, 7, 2_520_000, 999_900);
        let o3 = deploy_mock(&env, 7, 2_500_000, 999_900);
        let o4 = deploy_mock(&env, 7, 2_510_000, 999_900);
        let o5 = deploy_mock(&env, 7, 2_490_000, 999_900);
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1, o2, o3, o4, o5], 300), 3, 300);
        let res = guard.get_guarded_price_e7(&xlm());
        assert_eq!(res.price_e7, 2_500_000);
        assert_eq!(res.sources_used, 5);
    }

    #[test]
    fn test_stale_oracle_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_000); // 1000s old > 300s
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1], 300), 1, 500);
        let err = guard.try_get_guarded_price_e7(&xlm());
        assert_eq!(err, Err(Ok(GuardError::InsufficientQuorum)));
    }

    #[test]
    fn test_future_timestamp_beyond_skew_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 1_000_120); // +120s > 60s skew
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1], 300), 1, 500);
        let err = guard.try_get_guarded_price_e7(&xlm());
        assert_eq!(err, Err(Ok(GuardError::InsufficientQuorum)));
    }

    #[test]
    fn test_zero_and_negative_price_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 0, 999_990);
        let o2 = deploy_mock(&env, 7, -100, 999_990);
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1, o2], 300), 1, 500);
        let err = guard.try_get_guarded_price_e7(&xlm());
        assert_eq!(err, Err(Ok(GuardError::InsufficientQuorum)));
    }

    #[test]
    fn test_none_price_ignored_when_quorum_met() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = env.register(MockOracle, ());
        MockOracleClient::new(&env, &o1).set(&7, &0, &0, &true);
        let o2 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1, o2], 300), 1, 500);
        let res = guard.get_guarded_price_e7(&xlm());
        assert_eq!(res.price_e7, 2_500_000);
        assert_eq!(res.sources_used, 1);
    }

    #[test]
    fn test_divergence_attack_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let o2 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let o3 = deploy_mock(&env, 7, 2_900_000, 999_990); // +16% spike > 5% max_deviation_bps
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1, o2, o3], 300), 2, 500);
        let err = guard.try_get_guarded_price_e7(&xlm());
        assert_eq!(err, Err(Ok(GuardError::OracleDivergence)));
    }

    #[test]
    fn test_convert_to_usd_e7_and_negative_amount() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 14, 25_000_000_000_000, 999_990); // $0.25
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1], 300), 1, 500);
        // 40 XLM (400_000_000 stroops) * $0.25 = $10.00 (100_000_000 e7)
        assert_eq!(guard.convert_to_usd_e7(&xlm(), &400_000_000), 100_000_000);
        assert_eq!(
            guard.try_convert_to_usd_e7(&xlm(), &-1),
            Err(Ok(GuardError::InvalidAmount))
        );
    }

    #[test]
    fn test_convert_overflow_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 10_000_000, 999_990); // $1.00
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1], 300), 1, 500);
        assert_eq!(
            guard.try_convert_to_usd_e7(&xlm(), &i128::MAX),
            Err(Ok(GuardError::ArithmeticOverflow))
        );
    }

    #[test]
    fn test_usdc_depeg_caught_via_oracle() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 14, 85_000_000_000_000, 999_990); // USDC at $0.85
        let (_, guard) = setup_guard(&env, cfgs(&env, &[o1], 300), 1, 500);
        let usd = guard.convert_to_usd_e7(&Asset::Other(symbol_short!("USDC")), &10_000_000);
        assert_eq!(usd, 8_500_000); // $0.85, NOT hardcoded $1.00
    }

    fn register_guard(env: &Env, oracles: Vec<OracleConfig>, min_quorum: u32, dev: u32) {
        let g = commitment(env, GUARDIAN_SEED);
        let _ = env.register(ParsecPriceGuard, (&g, &oracles, min_quorum, dev));
    }

    #[test]
    #[should_panic]
    fn test_constructor_quorum_above_oracle_count_rejected() {
        let env = Env::default();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        register_guard(&env, cfgs(&env, &[o1], 300), 2, 500);
    }

    #[test]
    #[should_panic]
    fn test_constructor_zero_staleness_rejected() {
        let env = Env::default();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        register_guard(&env, cfgs(&env, &[o1], 0), 1, 500);
    }

    #[test]
    #[should_panic]
    fn test_constructor_duplicate_oracle_rejected() {
        let env = Env::default();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        register_guard(&env, cfgs(&env, &[o1.clone(), o1], 300), 1, 500);
    }

    #[test]
    #[should_panic]
    fn test_constructor_deviation_above_limit_rejected() {
        let env = Env::default();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        register_guard(&env, cfgs(&env, &[o1], 300), 1, 6_000);
    }

    #[test]
    fn test_pq_set_oracles_quorum_staleness_and_rotation_with_nonces() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let o2 = deploy_mock(&env, 7, 2_510_000, 999_990);
        let (id, guard) = setup_guard(&env, cfgs(&env, core::slice::from_ref(&o1), 300), 1, 500);

        let next = cfgs(&env, &[o1.clone(), o2.clone()], 600);
        let sig0 = sign(
            &env,
            GUARDIAN_SEED,
            &id,
            b"set_oracles",
            0,
            &next.clone().to_xdr(&env),
        );
        guard.pq_set_oracles(&next, &0, &sig0);
        assert_eq!(guard.get_oracles(), next);
        // Replaying the same signed payload fails on the nonce.
        assert_eq!(
            guard.try_pq_set_oracles(&next, &0, &sig0),
            Err(Ok(GuardError::InvalidNonce))
        );

        let sig1 = sign(
            &env,
            GUARDIAN_SEED,
            &id,
            b"set_quorum",
            1,
            &quorum_payload(&env, 2, 300),
        );
        guard.pq_set_quorum(&2, &300, &1, &sig1);
        let cfg = guard.get_config();
        assert_eq!(
            (cfg.min_quorum, cfg.max_deviation_bps, cfg.pq_nonce),
            (2, 300, 2)
        );
        assert_eq!(guard.get_guarded_price_e7(&xlm()).sources_used, 2);

        let sig2 = sign(
            &env,
            GUARDIAN_SEED,
            &id,
            b"set_stale",
            2,
            &staleness_payload(&env, &o2, 86_400),
        );
        guard.pq_set_oracle_staleness(&o2, &86_400, &2, &sig2);
        assert_eq!(
            guard.get_oracles().get(1).unwrap().max_staleness_secs,
            86_400
        );
        assert_eq!(guard.get_oracles().get(0).unwrap().max_staleness_secs, 600);

        // Shrinking the set below the quorum is rejected before any signature check.
        let solo = cfgs(&env, core::slice::from_ref(&o1), 600);
        assert_eq!(
            guard.try_pq_set_oracles(&solo, &3, &sig2),
            Err(Ok(GuardError::InvalidConfig))
        );

        let new_seed = [0x22; 32];
        let new_guardian = commitment(&env, new_seed);
        let sig3 = sign(
            &env,
            GUARDIAN_SEED,
            &id,
            b"rot_guard",
            3,
            &new_guardian.clone().to_xdr(&env),
        );
        guard.pq_rotate_guardian(&new_guardian, &3, &sig3);
        assert_eq!(guard.get_config().guardian, new_guardian);
        // The old guardian no longer controls the guard.
        let stale_sig = sign(
            &env,
            GUARDIAN_SEED,
            &id,
            b"set_quorum",
            4,
            &quorum_payload(&env, 1, 300),
        );
        assert_eq!(
            guard.try_pq_set_quorum(&1, &300, &4, &stale_sig),
            Err(Ok(GuardError::PqAuthFailed))
        );
        let fresh = sign(
            &env,
            new_seed,
            &id,
            b"set_quorum",
            4,
            &quorum_payload(&env, 1, 300),
        );
        guard.pq_set_quorum(&1, &300, &4, &fresh);
        assert_eq!(guard.get_config().min_quorum, 1);
    }

    #[test]
    fn test_classical_admin_cannot_swap_oracles_or_change_bounds() {
        // Every classical `require_auth` would pass here: the attacker controls the sponsor and
        // agent G... keys. The guard has no Address-based admin, so only the ML-DSA guardian can
        // change it, and an attacker-chosen ML-DSA key fails the commitment check.
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000_000);
        let honest = deploy_mock(&env, 14, 25_000_000_000_000, 999_990); // $0.25
        let rigged = deploy_mock(&env, 14, 1_000_000_000, 999_990); // $0.00001
        let (id, guard) = setup_guard(
            &env,
            cfgs(&env, core::slice::from_ref(&honest), 300),
            1,
            500,
        );

        let attacker_seed = [0x66; 32];
        let swap = cfgs(&env, core::slice::from_ref(&rigged), 300);
        let forged = sign(
            &env,
            attacker_seed,
            &id,
            b"set_oracles",
            0,
            &swap.clone().to_xdr(&env),
        );
        assert_eq!(
            guard.try_pq_set_oracles(&swap, &0, &forged),
            Err(Ok(GuardError::PqAuthFailed))
        );
        let forged_stale = sign(
            &env,
            attacker_seed,
            &id,
            b"set_stale",
            0,
            &staleness_payload(&env, &honest, 604_800),
        );
        assert_eq!(
            guard.try_pq_set_oracle_staleness(&honest, &604_800, &0, &forged_stale),
            Err(Ok(GuardError::PqAuthFailed))
        );
        let attacker_guardian = commitment(&env, attacker_seed);
        let forged_rot = sign(
            &env,
            attacker_seed,
            &id,
            b"rot_guard",
            0,
            &attacker_guardian.clone().to_xdr(&env),
        );
        assert_eq!(
            guard.try_pq_rotate_guardian(&attacker_guardian, &0, &forged_rot),
            Err(Ok(GuardError::PqAuthFailed))
        );

        // Nothing changed: same oracle, same nonce, same $0.25 price.
        assert_eq!(guard.get_oracles(), cfgs(&env, &[honest], 300));
        assert_eq!(guard.get_nonce(), 0);
        assert_eq!(guard.get_guarded_price_e7(&xlm()).price_e7, 2_500_000);
    }

    #[test]
    fn test_staleness_update_unknown_oracle_and_invalid_window_rejected() {
        let env = Env::default();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let (id, guard) = setup_guard(&env, cfgs(&env, core::slice::from_ref(&o1), 300), 1, 500);
        let stranger = Address::generate(&env);
        let sig = sign(
            &env,
            GUARDIAN_SEED,
            &id,
            b"set_stale",
            0,
            &staleness_payload(&env, &stranger, 60),
        );
        assert_eq!(
            guard.try_pq_set_oracle_staleness(&stranger, &60, &0, &sig),
            Err(Ok(GuardError::OracleNotFound))
        );
        assert_eq!(
            guard.try_pq_set_oracle_staleness(&o1, &0, &0, &sig),
            Err(Ok(GuardError::InvalidConfig))
        );
        assert_eq!(
            guard.try_pq_set_quorum(&2, &500, &0, &sig),
            Err(Ok(GuardError::InvalidConfig))
        );
        assert_eq!(
            guard.try_pq_set_quorum(&1, &6_000, &0, &sig),
            Err(Ok(GuardError::InvalidConfig))
        );
        let dup = cfgs(&env, &[o1.clone(), o1], 300);
        assert_eq!(
            guard.try_pq_set_oracles(&dup, &0, &sig),
            Err(Ok(GuardError::OracleAlreadyExists))
        );
    }
}
