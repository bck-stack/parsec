#![no_std]

//! Stop-card-aware hidden limits verifier (`parsec-hidden-limits-v2`).
//!
//! Groth16 proofs on BN254 rely on elliptic-curve pairing assumptions that a
//! quantum attacker capable of breaking Ed25519 or P-256 can also break.
//! Unlike `parsec-hidden-limits` (v1), which does not read the signature alarm,
//! this contract pins a `parsec-stop-card` address in its constructor and
//! queries `alarm_raised_at()` before accepting `show` or returning `limits`.
//!
//! Once a real (non-drill) signature alarm has fired, both `show` and `limits`
//! fail closed permanently (`SignatureAlarmRaised` / `None`), even after an
//! owner reopens their kill switch with a new stop card. Existing vaults
//! compatible with `HiddenLimitsTrait` can adopt this contract on the next
//! deployment without changing `parsec-vault`.

mod key;

use parsec_types::{bump_instance_ttl, hash_bytes, ShownLimits};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    vec,
    xdr::ToXdr,
    Address, BytesN, Env, MuxedAddress, U256,
};

/// What was shown is kept for 30 days after it was last used.
const KEEP_LEDGERS: u32 = 30 * 17_280;

#[contractclient(name = "StopCardAlarmClient")]
pub trait StopCardAlarm {
    fn alarm_raised_at(env: Env) -> Option<u32>;
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Address of the `parsec-stop-card` contract checked on every call.
    StopCard,
    /// Root and recipient.
    Shown(BytesN<32>, BytesN<32>),
}

/// Groth16 proof on BN254, points uncompressed, imaginary part first.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitsProof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LimitsShownEvent {
    #[topic]
    pub root: BytesN<32>,
    pub recipient: BytesN<32>,
    pub per_payment_usd_e7: u64,
    pub per_day_usd_e7: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum HiddenLimitsError {
    InvalidProof = 1,
    SignatureAlarmRaised = 2,
    AlreadyInitialized = 3,
}

const fn hex<const N: usize>(text: &[u8]) -> [u8; N] {
    const fn digit(c: u8) -> u8 {
        if c <= b'9' {
            c - b'0'
        } else {
            c - b'a' + 10
        }
    }
    assert!(text.len() == 2 * N);
    let mut out = [0; N];
    let mut i = 0;
    while i < N {
        out[i] = digit(text[2 * i]) * 16 + digit(text[2 * i + 1]);
        i += 1;
    }
    out
}

/// SHA-256 of the recipient with the first byte set to 0 so it fits the BN254 scalar field.
pub fn recipient_hash(env: &Env, to: &MuxedAddress) -> BytesN<32> {
    let mut hash = hash_bytes(env, &to.clone().to_xdr(env)).to_array();
    hash[0] = 0;
    BytesN::from_array(env, &hash)
}

/// Fails closed (`true`) if the stop-card address is missing, unreachable, or
/// reports an active signature alarm (`Some(ledger)`).
fn alarm_active(env: &Env) -> bool {
    let Some(stop_card): Option<Address> = env.storage().instance().get(&DataKey::StopCard) else {
        return true;
    };
    !matches!(
        StopCardAlarmClient::new(env, &stop_card).try_alarm_raised_at(),
        Ok(Ok(None))
    )
}

fn verify(env: &Env, inputs: [Bn254Fr; 4], proof: LimitsProof) -> bool {
    let g1 = |b: &[u8; 64]| Bn254G1Affine::from_bytes(BytesN::from_array(env, b));
    let g2 = |b: &[u8; 128]| Bn254G2Affine::from_bytes(BytesN::from_array(env, b));
    let mut statement = g1(&key::IC[0]);
    for (input, point) in inputs.into_iter().zip(key::IC[1..].iter()) {
        statement = statement + g1(point) * input;
    }
    env.crypto().bn254().pairing_check(
        vec![
            env,
            -Bn254G1Affine::from_bytes(proof.a),
            g1(&key::ALPHA),
            statement,
            Bn254G1Affine::from_bytes(proof.c),
        ],
        vec![
            env,
            Bn254G2Affine::from_bytes(proof.b),
            g2(&key::BETA),
            g2(&key::GAMMA),
            g2(&key::DELTA),
        ],
    )
}

#[contract]
pub struct ParsecHiddenLimitsV2;

#[contractimpl]
impl ParsecHiddenLimitsV2 {
    /// Pins the `parsec-stop-card` contract whose signature alarm disables BN254 verification.
    pub fn __constructor(env: Env, stop_card: Address) -> Result<(), HiddenLimitsError> {
        if env.storage().instance().has(&DataKey::StopCard) {
            return Err(HiddenLimitsError::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::StopCard, &stop_card);
        bump_instance_ttl(&env);
        Ok(())
    }

    pub fn stop_card(env: Env) -> Option<Address> {
        bump_instance_ttl(&env);
        env.storage().instance().get(&DataKey::StopCard)
    }

    /// Shows that whoever is behind `root` allows `to`, with real limits not below `limits`.
    /// Refuses permanently once the pinned stop card reports an active signature alarm.
    pub fn show(
        env: Env,
        root: BytesN<32>,
        to: MuxedAddress,
        limits: ShownLimits,
        proof: LimitsProof,
    ) -> Result<ShownLimits, HiddenLimitsError> {
        if alarm_active(&env) {
            return Err(HiddenLimitsError::SignatureAlarmRaised);
        }
        let recipient = recipient_hash(&env, &to);
        let dollars = |v: u64| Bn254Fr::from_u256(U256::from_u128(&env, v as u128));
        let inputs = [
            Bn254Fr::from_bytes(root.clone()),
            Bn254Fr::from_bytes(recipient.clone()),
            dollars(limits.per_payment_usd_e7),
            dollars(limits.per_day_usd_e7),
        ];
        if !verify(&env, inputs, proof) {
            return Err(HiddenLimitsError::InvalidProof);
        }
        let key = DataKey::Shown(root.clone(), recipient.clone());
        let storage = env.storage().temporary();
        let known = storage.get(&key).unwrap_or(limits.clone());
        let now = ShownLimits {
            per_payment_usd_e7: limits.per_payment_usd_e7.max(known.per_payment_usd_e7),
            per_day_usd_e7: limits.per_day_usd_e7.max(known.per_day_usd_e7),
        };
        storage.set(&key, &now);
        storage.extend_ttl(&key, KEEP_LEDGERS, KEEP_LEDGERS);
        bump_instance_ttl(&env);
        LimitsShownEvent {
            root,
            recipient,
            per_payment_usd_e7: now.per_payment_usd_e7,
            per_day_usd_e7: now.per_day_usd_e7,
        }
        .publish(&env);
        Ok(now)
    }

    /// What was shown for payments to `to` under `root`, or `None` whenever
    /// the signature alarm is active.
    pub fn limits(env: Env, root: BytesN<32>, to: MuxedAddress) -> Option<ShownLimits> {
        if alarm_active(&env) {
            return None;
        }
        let key = DataKey::Shown(root, recipient_hash(&env, &to));
        let storage = env.storage().temporary();
        let shown = storage.get(&key)?;
        storage.extend_ttl(&key, KEEP_LEDGERS / 2, KEEP_LEDGERS);
        bump_instance_ttl(&env);
        Some(shown)
    }
}
