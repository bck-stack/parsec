#![no_std]

use parsec_types::{bump_instance_ttl, Asset, GuardedPrice, Sep40OracleClient, USD_E7_SCALE};
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Vec};

const MAX_FUTURE_SKEW_SECS: u64 = 60;
const MAX_ALLOWED_DEVIATION_BPS: u32 = 5_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    Oracles,
    MinQuorum,
    MaxStalenessSecs,
    MaxDeviationBps,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceGuardConfig {
    pub admin: Address,
    pub min_quorum: u32,
    pub max_staleness_secs: u64,
    pub max_deviation_bps: u32,
    pub oracle_count: u32,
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

#[contractimpl]
impl ParsecPriceGuard {
    pub fn __constructor(
        env: Env,
        admin: Address,
        oracles: Vec<Address>,
        min_quorum: u32,
        max_staleness_secs: u64,
        max_deviation_bps: u32,
    ) -> Result<(), GuardError> {
        if min_quorum < 1
            || oracles.len() < min_quorum
            || max_staleness_secs == 0
            || max_deviation_bps > MAX_ALLOWED_DEVIATION_BPS
        {
            return Err(GuardError::InvalidConfig);
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Oracles, &oracles);
        env.storage()
            .instance()
            .set(&DataKey::MinQuorum, &min_quorum);
        env.storage()
            .instance()
            .set(&DataKey::MaxStalenessSecs, &max_staleness_secs);
        env.storage()
            .instance()
            .set(&DataKey::MaxDeviationBps, &max_deviation_bps);
        bump_instance_ttl(&env);
        Ok(())
    }

    pub fn add_oracle(env: Env, oracle: Address) -> Result<(), GuardError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        let mut oracles: Vec<Address> = env.storage().instance().get(&DataKey::Oracles).unwrap();
        for existing in oracles.iter() {
            if existing == oracle {
                return Err(GuardError::OracleAlreadyExists);
            }
        }
        oracles.push_back(oracle);
        env.storage().instance().set(&DataKey::Oracles, &oracles);
        bump_instance_ttl(&env);
        Ok(())
    }

    pub fn remove_oracle(env: Env, oracle: Address) -> Result<(), GuardError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        let oracles: Vec<Address> = env.storage().instance().get(&DataKey::Oracles).unwrap();
        let min_quorum: u32 = env.storage().instance().get(&DataKey::MinQuorum).unwrap();
        let mut next = Vec::new(&env);
        let mut found = false;
        for existing in oracles.iter() {
            if existing == oracle {
                found = true;
            } else {
                next.push_back(existing);
            }
        }
        if !found {
            return Err(GuardError::OracleNotFound);
        }
        if next.len() < min_quorum {
            return Err(GuardError::InvalidConfig);
        }
        env.storage().instance().set(&DataKey::Oracles, &next);
        bump_instance_ttl(&env);
        Ok(())
    }

    pub fn update_bounds(
        env: Env,
        min_quorum: u32,
        max_staleness_secs: u64,
        max_deviation_bps: u32,
    ) -> Result<(), GuardError> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        let oracles: Vec<Address> = env.storage().instance().get(&DataKey::Oracles).unwrap();
        if min_quorum < 1
            || oracles.len() < min_quorum
            || max_staleness_secs == 0
            || max_deviation_bps > MAX_ALLOWED_DEVIATION_BPS
        {
            return Err(GuardError::InvalidConfig);
        }

        env.storage()
            .instance()
            .set(&DataKey::MinQuorum, &min_quorum);
        env.storage()
            .instance()
            .set(&DataKey::MaxStalenessSecs, &max_staleness_secs);
        env.storage()
            .instance()
            .set(&DataKey::MaxDeviationBps, &max_deviation_bps);
        bump_instance_ttl(&env);
        Ok(())
    }

    pub fn get_guarded_price_e7(env: Env, asset: Asset) -> Result<GuardedPrice, GuardError> {
        let oracles: Vec<Address> = env.storage().instance().get(&DataKey::Oracles).unwrap();
        let min_quorum: u32 = env.storage().instance().get(&DataKey::MinQuorum).unwrap();
        let max_staleness: u64 = env
            .storage()
            .instance()
            .get(&DataKey::MaxStalenessSecs)
            .unwrap();
        let max_deviation_bps: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MaxDeviationBps)
            .unwrap();

        let now = env.ledger().timestamp();
        let mut prices = Vec::new(&env);
        let mut timestamps = Vec::new(&env);

        for oracle_addr in oracles.iter() {
            let client = Sep40OracleClient::new(&env, &oracle_addr);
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
            if now.saturating_sub(price_data.timestamp) > max_staleness {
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
        let oracles: Vec<Address> = env.storage().instance().get(&DataKey::Oracles).unwrap();
        PriceGuardConfig {
            admin: env.storage().instance().get(&DataKey::Admin).unwrap(),
            min_quorum: env.storage().instance().get(&DataKey::MinQuorum).unwrap(),
            max_staleness_secs: env
                .storage()
                .instance()
                .get(&DataKey::MaxStalenessSecs)
                .unwrap(),
            max_deviation_bps: env
                .storage()
                .instance()
                .get(&DataKey::MaxDeviationBps)
                .unwrap(),
            oracle_count: oracles.len(),
        }
    }

    pub fn get_oracles(env: Env) -> Vec<Address> {
        env.storage().instance().get(&DataKey::Oracles).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parsec_types::PriceData;
    use soroban_sdk::{
        symbol_short,
        testutils::{Address as _, Ledger as _},
        vec,
    };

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

    fn setup_guard<'a>(
        env: &'a Env,
        oracles: Vec<Address>,
        min_quorum: u32,
        max_staleness_secs: u64,
        max_deviation_bps: u32,
    ) -> (Address, ParsecPriceGuardClient<'a>) {
        let admin = Address::generate(env);
        let id = env.register(
            ParsecPriceGuard,
            (
                &admin,
                &oracles,
                min_quorum,
                max_staleness_secs,
                max_deviation_bps,
            ),
        );
        (admin, ParsecPriceGuardClient::new(env, &id))
    }

    fn deploy_mock(env: &Env, decimals: u32, price: i128, ts: u64) -> Address {
        let id = env.register(MockOracle, ());
        MockOracleClient::new(env, &id).set(&decimals, &price, &ts, &false);
        id
    }

    #[test]
    fn test_single_reflector_14_decimals_median() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        // $0.25 at 14 decimals = 25_000_000_000_000
        let o1 = deploy_mock(&env, 14, 25_000_000_000_000, 999_900);
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        let res = guard.get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(res.price_e7, 2_500_000); // $0.25 in e7
        assert_eq!(res.sources_used, 1);
        assert_eq!(res.spread_bps, 0);
    }

    #[test]
    fn test_two_oracles_even_median_mixed_decimals() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        // o1: 7 decimals -> $0.24 = 2_400_000
        // o2: 8 decimals -> $0.26 = 26_000_000
        let o1 = deploy_mock(&env, 7, 2_400_000, 999_950);
        let o2 = deploy_mock(&env, 8, 26_000_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1, o2], 2, 300, 1_000);
        let res = guard.get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(res.price_e7, 2_500_000);
        assert_eq!(res.sources_used, 2);
        assert_eq!(res.timestamp_median, 999_970);
    }

    #[test]
    fn test_three_oracles_odd_median() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 14, 24_500_000_000_000, 999_900);
        let o2 = deploy_mock(&env, 8, 25_000_000, 999_910);
        let o3 = deploy_mock(&env, 7, 2_550_000, 999_920);
        let (_, guard) = setup_guard(&env, vec![&env, o1, o2, o3], 2, 300, 500);
        let res = guard.get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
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
        let (_, guard) = setup_guard(&env, vec![&env, o1, o2, o3, o4, o5], 3, 300, 300);
        let res = guard.get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(res.price_e7, 2_500_000);
        assert_eq!(res.sources_used, 5);
    }

    #[test]
    fn test_stale_oracle_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_000); // 1000s old > 300s
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        let err = guard.try_get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(err, Err(Ok(GuardError::InsufficientQuorum)));
    }

    #[test]
    fn test_future_timestamp_beyond_skew_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 1_000_120); // +120s > 60s skew
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        let err = guard.try_get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(err, Err(Ok(GuardError::InsufficientQuorum)));
    }

    #[test]
    fn test_zero_and_negative_price_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 0, 999_990);
        let o2 = deploy_mock(&env, 7, -100, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1, o2], 1, 300, 500);
        let err = guard.try_get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(err, Err(Ok(GuardError::InsufficientQuorum)));
    }

    #[test]
    fn test_none_price_ignored_when_quorum_met() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = env.register(MockOracle, ());
        MockOracleClient::new(&env, &o1).set(&7, &0, &0, &true);
        let o2 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1, o2], 1, 300, 500);
        let res = guard.get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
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
        let (_, guard) = setup_guard(&env, vec![&env, o1, o2, o3], 2, 300, 500);
        let err = guard.try_get_guarded_price_e7(&Asset::Other(symbol_short!("XLM")));
        assert_eq!(err, Err(Ok(GuardError::OracleDivergence)));
    }

    #[test]
    fn test_convert_to_usd_e7_and_negative_amount() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 14, 25_000_000_000_000, 999_990); // $0.25
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        // 40 XLM (400_000_000 stroops) * $0.25 = $10.00 (100_000_000 e7)
        let usd = guard.convert_to_usd_e7(&Asset::Other(symbol_short!("XLM")), &400_000_000);
        assert_eq!(usd, 100_000_000);

        let err = guard.try_convert_to_usd_e7(&Asset::Other(symbol_short!("XLM")), &-1);
        assert_eq!(err, Err(Ok(GuardError::InvalidAmount)));
    }

    #[test]
    fn test_convert_overflow_rejected() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 10_000_000, 999_990); // $1.00
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        let err = guard.try_convert_to_usd_e7(&Asset::Other(symbol_short!("XLM")), &i128::MAX);
        assert_eq!(err, Err(Ok(GuardError::ArithmeticOverflow)));
    }

    #[test]
    fn test_admin_add_remove_and_update_bounds() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000_000);
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let o2 = deploy_mock(&env, 7, 2_520_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1.clone()], 1, 300, 500);

        guard.add_oracle(&o2);
        assert_eq!(guard.get_oracles().len(), 2);

        guard.update_bounds(&2, &600, &300);
        let cfg = guard.get_config();
        assert_eq!(cfg.min_quorum, 2);
        assert_eq!(cfg.max_staleness_secs, 600);
        assert_eq!(cfg.max_deviation_bps, 300);

        // Cannot remove below min_quorum
        let err = guard.try_remove_oracle(&o1);
        assert_eq!(err, Err(Ok(GuardError::InvalidConfig)));

        guard.update_bounds(&1, &600, &300);
        guard.remove_oracle(&o1);
        assert_eq!(guard.get_oracles().len(), 1);
    }

    #[test]
    fn test_usdc_depeg_caught_via_oracle() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000_000);
        // Simulate USDC depegged to $0.85
        let o1 = deploy_mock(&env, 14, 85_000_000_000_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        let usd = guard.convert_to_usd_e7(&Asset::Other(symbol_short!("USDC")), &10_000_000);
        assert_eq!(usd, 8_500_000); // $0.85, NOT hardcoded $1.00
    }

    #[test]
    #[should_panic]
    fn test_invalid_constructor_rejected() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let _ = env.register(
            ParsecPriceGuard,
            (&admin, &vec![&env, o1], 2u32, 300u64, 500u32),
        );
    }

    #[test]
    fn test_add_duplicate_oracle_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1.clone()], 1, 300, 500);
        assert_eq!(
            guard.try_add_oracle(&o1),
            Err(Ok(GuardError::OracleAlreadyExists))
        );
    }

    #[test]
    fn test_remove_missing_oracle_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let o2 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        assert_eq!(
            guard.try_remove_oracle(&o2),
            Err(Ok(GuardError::OracleNotFound))
        );
    }

    #[test]
    fn test_update_bounds_invalid_rejected() {
        let env = Env::default();
        env.mock_all_auths();
        let o1 = deploy_mock(&env, 7, 2_500_000, 999_990);
        let (_, guard) = setup_guard(&env, vec![&env, o1], 1, 300, 500);
        assert_eq!(
            guard.try_update_bounds(&0, &300, &500),
            Err(Ok(GuardError::InvalidConfig))
        );
        assert_eq!(
            guard.try_update_bounds(&1, &0, &500),
            Err(Ok(GuardError::InvalidConfig))
        );
        assert_eq!(
            guard.try_update_bounds(&1, &300, &6000),
            Err(Ok(GuardError::InvalidConfig))
        );
    }
}
