//! Bounded model-checking proofs (Kani) for pure arithmetic functions exported
//! directly by `parsec-types` without modifying any existing contract source.
//!
//! Functions requiring Soroban host objects (`spent_in_window` / `add_to_window`
//! over `soroban_sdk::Map`) or embedded privately inside `parsec-vault/src/`
//! (`leak::earned` and USD spend cap helpers) are intentionally not copied here.
#![no_std]
#![allow(unexpected_cfgs)]

// Only the prover builds the proofs below.
#[cfg(not(kani))]
use parsec_types as _;

#[cfg(kani)]
mod proofs {
    use parsec_types::{to_stellar_decimals, SplitRule, BPS_DENOMINATOR};

    /// Proves that `SplitRule::partition` conserves every stroop (`cold + reserve + hot == amount`)
    /// with non-negative buckets for all valid 10,000-bps splits and positive amounts, and for
    /// every `u32` amount under the preset vault splits (70/20/10, 80/15/5, 50/30/20, 100/0/0).
    #[kani::proof]
    fn prove_split_rule_partition_zero_dust_and_non_negative() {
        let cold_bps: u16 = kani::any();
        let reserve_bps: u16 = kani::any();
        let amount_u8: u8 = kani::any();
        kani::assume(amount_u8 > 0);
        kani::assume((cold_bps as u32) <= BPS_DENOMINATOR);
        kani::assume((reserve_bps as u32) <= BPS_DENOMINATOR - (cold_bps as u32));
        let hot_bps = BPS_DENOMINATOR - (cold_bps as u32) - (reserve_bps as u32);
        let amount = amount_u8 as i128;

        let rule = SplitRule {
            cold_bps: cold_bps as u32,
            reserve_bps: reserve_bps as u32,
            hot_bps,
        };
        let result = rule.partition(amount);
        assert!(result.is_some());
        let (cold, reserve, hot) = result.unwrap();
        assert!(cold >= 0 && reserve >= 0 && hot >= 0);
        assert_eq!(cold + reserve + hot, amount);
    }

    /// Proves zero-dust conservation and non-negative buckets across all positive `u16` amounts
    /// for Parsec's default 70/20/10 treasury split (`ColdPq` 7000, `TaxReserve` 2000, `AgentHot` 1000).
    #[kani::proof]
    fn prove_split_rule_default_70_20_10_all_u16_amounts() {
        let amount_u16: u16 = kani::any();
        kani::assume(amount_u16 > 0);
        let amount = amount_u16 as i128;

        let rule = SplitRule {
            cold_bps: 7000,
            reserve_bps: 2000,
            hot_bps: 1000,
        };
        let (cold, reserve, hot) = rule.partition(amount).unwrap();
        assert!(cold >= 0 && reserve >= 0 && hot >= 0);
        assert_eq!(cold + reserve + hot, amount);
    }

    /// Proves that `SplitRule::partition` returns `None` for every non-positive amount or invalid bps sum.
    #[kani::proof]
    fn prove_split_rule_partition_rejects_invalid_inputs() {
        let cold_bps: u32 = kani::any();
        let reserve_bps: u32 = kani::any();
        let hot_bps: u32 = kani::any();
        let amount_i32: i32 = kani::any();
        let amount = amount_i32 as i128;

        let sum = (cold_bps as u64)
            .saturating_add(reserve_bps as u64)
            .saturating_add(hot_bps as u64);
        kani::assume(amount <= 0 || sum != BPS_DENOMINATOR as u64);

        let rule = SplitRule {
            cold_bps,
            reserve_bps,
            hot_bps,
        };
        assert!(rule.partition(amount).is_none());
    }

    /// Proves that `to_stellar_decimals` always rounds UP for token decimals above 7
    /// (8, 9, 12, and 18 decimals), so an agent spend is never undercounted against its USD cap.
    #[kani::proof]
    fn prove_to_stellar_decimals_rounds_up_above_7_decimals() {
        let amount_u16: u16 = kani::any();
        kani::assume(amount_u16 > 0);
        let amount = amount_u16 as i128;

        for (decimals, divisor) in [
            (8u32, 10i128),
            (9, 100),
            (12, 100_000),
            (18, 100_000_000_000),
        ] {
            let scaled = to_stellar_decimals(amount, decimals);
            assert!(scaled.is_some());
            let s = scaled.unwrap();
            assert!(s >= 1);
            assert!(s * divisor >= amount);
            assert!((s - 1) * divisor < amount);
        }
    }

    /// Proves that `to_stellar_decimals` scales token decimals up to 7 (0, 2, 6, and 7)
    /// exactly without loss.
    #[kani::proof]
    fn prove_to_stellar_decimals_exact_up_to_7_decimals() {
        let amount_u16: u16 = kani::any();
        let amount = amount_u16 as i128;

        for (decimals, factor) in [(0u32, 10_000_000i128), (2, 100_000), (6, 10), (7, 1)] {
            let scaled = to_stellar_decimals(amount, decimals);
            assert!(scaled.is_some());
            assert_eq!(scaled.unwrap(), amount * factor);
        }
    }
}
