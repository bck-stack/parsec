#![no_std]

//! Limits that nobody can read from the ledger.
//!
//! An agent's list of recipients is the list of its owner's suppliers, and its dollar limits are
//! the owner's budget. On a public ledger every competitor reads both. An owner who wants neither
//! writes one number instead: the root over the list, the limits and a random salt.
//!
//! The agent knows what is behind the root. Before it pays somebody for the first time, it shows
//! here, with a Groth16 proof (`circuits/limits.circom`), that this recipient is on the list and
//! that the real limits are at least so much. A wallet then asks [`ParsecHiddenLimits::limits`] and
//! compares its own numbers with the answer: the recipient and the dollar value come from the
//! payment, never from the agent.
//!
//! What was shown for a recipient holds for every later payment to it, so most payments need no
//! proof and cost what they cost without this contract. Showing the same again changes nothing, and
//! anybody may send a proof, because it says something about the root and not about the sender.
//!
//! The contract has no administrator and no settings, and any wallet can use it.

mod key;

use parsec_types::{bump_instance_ttl, hash_bytes, ShownLimits};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    vec,
    xdr::ToXdr,
    BytesN, Env, MuxedAddress, U256,
};

/// What was shown is kept for 30 days after it was last used. Then the agent shows it again.
const KEEP_LEDGERS: u32 = 30 * 17_280;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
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

/// SHA-256 of the recipient with the first byte set to 0, so that it fits the field of the proof.
/// A sub-account (`M...`, `W...`) is a recipient of its own.
pub fn recipient_hash(env: &Env, to: &MuxedAddress) -> BytesN<32> {
    let mut hash = hash_bytes(env, &to.clone().to_xdr(env)).to_array();
    hash[0] = 0;
    BytesN::from_array(env, &hash)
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
pub struct ParsecHiddenLimits;

#[contractimpl]
impl ParsecHiddenLimits {
    /// Shows that whoever is behind `root` allows `to`, with real limits not below `limits`.
    pub fn show(
        env: Env,
        root: BytesN<32>,
        to: MuxedAddress,
        limits: ShownLimits,
        proof: LimitsProof,
    ) -> Result<ShownLimits, HiddenLimitsError> {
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
        // Both are true about the same root, so the larger one of each is as well. An old proof
        // sent again cannot make anything smaller.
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

    /// What was shown for payments to `to` under `root`, if anything was.
    pub fn limits(env: Env, root: BytesN<32>, to: MuxedAddress) -> Option<ShownLimits> {
        let key = DataKey::Shown(root, recipient_hash(&env, &to));
        let storage = env.storage().temporary();
        let shown = storage.get(&key)?;
        storage.extend_ttl(&key, KEEP_LEDGERS / 2, KEEP_LEDGERS);
        bump_instance_ttl(&env);
        Some(shown)
    }
}
