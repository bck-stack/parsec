mod fixture;

use parsec_hidden_limits::{
    recipient_hash, HiddenLimitsError, LimitsProof, ParsecHiddenLimits, ParsecHiddenLimitsClient,
};
use parsec_types::ShownLimits;
use soroban_sdk::{
    testutils::{Ledger as _, MuxedAddress as _},
    Address, BytesN, Env, MuxedAddress,
};

fn bytes<const N: usize>(env: &Env, hex: &str) -> BytesN<N> {
    let mut out = [0u8; N];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    BytesN::from_array(env, &out)
}

fn proof(env: &Env) -> LimitsProof {
    LimitsProof {
        a: bytes(env, fixture::A),
        b: bytes(env, fixture::B),
        c: bytes(env, fixture::C),
    }
}

/// What the proof in `fixture.rs` is about: $6 a payment, $20 a day.
fn proved() -> ShownLimits {
    ShownLimits {
        per_payment_usd_e7: 60_000_000,
        per_day_usd_e7: 200_000_000,
    }
}

#[test]
fn a_proof_shows_one_recipient_and_nothing_else() {
    let env = Env::default();
    let c = ParsecHiddenLimitsClient::new(&env, &env.register(ParsecHiddenLimits, ()));
    let root: BytesN<32> = bytes(&env, fixture::ROOT);
    let shop = Address::from_str(&env, fixture::SHOP);
    let to = MuxedAddress::from(shop.clone());
    assert_eq!(recipient_hash(&env, &to).to_array()[0], 0);
    assert_eq!(c.limits(&root, &to), None);
    assert_eq!(c.show(&root, &to, &proved(), &proof(&env)), proved());
    assert_eq!(c.limits(&root, &to), Some(proved()));

    // A sub-account of the same shop, another shop and another root are not shown by it.
    let sub = MuxedAddress::new(shop, 9);
    let other = MuxedAddress::from(c.address.clone());
    let other_root = BytesN::from_array(&env, &[1; 32]);
    for (r, t) in [(&root, &sub), (&root, &other), (&other_root, &to)] {
        assert_eq!(c.limits(r, t), None);
        assert_eq!(
            c.try_show(r, t, &proved(), &proof(&env)),
            Err(Ok(HiddenLimitsError::InvalidProof))
        );
    }
    // Neither are larger amounts, nor smaller ones: the proof is for these two numbers.
    for (payment, day) in [(60_000_001, 200_000_000), (60_000_000, 200_000_001), (1, 1)] {
        let claim = ShownLimits {
            per_payment_usd_e7: payment,
            per_day_usd_e7: day,
        };
        assert_eq!(
            c.try_show(&root, &to, &claim, &proof(&env)),
            Err(Ok(HiddenLimitsError::InvalidProof))
        );
    }
}

/// Everybody can read the proofs on the ledger. Sending an old one again must not take away what
/// the agent has shown since.
#[test]
fn an_old_proof_sent_again_makes_nothing_smaller() {
    let env = Env::default();
    let c = ParsecHiddenLimitsClient::new(&env, &env.register(ParsecHiddenLimits, ()));
    let root: BytesN<32> = bytes(&env, fixture::ROOT);
    let to = MuxedAddress::from(Address::from_str(&env, fixture::SHOP));
    let more = ShownLimits {
        per_payment_usd_e7: 50_000_000,
        per_day_usd_e7: 240_000_000,
    };
    env.as_contract(&c.address, || {
        let key = parsec_hidden_limits::DataKey::Shown(root.clone(), recipient_hash(&env, &to));
        env.storage().temporary().set(&key, &more);
    });
    assert_eq!(
        c.show(&root, &to, &proved(), &proof(&env)),
        ShownLimits {
            per_payment_usd_e7: 60_000_000,
            per_day_usd_e7: 240_000_000,
        }
    );
}

#[test]
fn being_used_keeps_it_and_30_quiet_days_end_it() {
    let env = Env::default();
    let c = ParsecHiddenLimitsClient::new(&env, &env.register(ParsecHiddenLimits, ()));
    let root: BytesN<32> = bytes(&env, fixture::ROOT);
    let to = MuxedAddress::from(Address::from_str(&env, fixture::SHOP));
    env.ledger().with_mut(|l| l.max_entry_ttl = 3_110_400);
    c.show(&root, &to, &proved(), &proof(&env));
    let wait = |ledgers: u32| {
        env.ledger().with_mut(|l| l.sequence_number += ledgers);
        env.as_contract(&c.address, || {
            env.storage().instance().extend_ttl(600_000, 600_000)
        });
    };
    env.as_contract(&c.address, || {
        env.storage().instance().extend_ttl(600_000, 600_000)
    });
    for _ in 0..4 {
        wait(20 * 17_280);
        assert_eq!(c.limits(&root, &to), Some(proved()));
    }
    wait(30 * 17_280 + 1);
    assert_eq!(c.limits(&root, &to), None);
}
