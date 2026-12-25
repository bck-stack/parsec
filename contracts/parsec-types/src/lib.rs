#![no_std]

use soroban_sdk::{
    contractclient, contracterror, contracttype, xdr::ToXdr, Address, Bytes, BytesN, Env, IntoVal,
    Map, MuxedAddress, Symbol, Val, Vec,
};

/// Contract-internal TTL policy: when an entry has fewer than this many ledgers left
/// (about 1 day at 5 s per ledger), it is extended.
pub const TTL_BUMP_THRESHOLD_LEDGERS: u32 = 17_280;

/// Contract-internal TTL policy: extended entries live for this many ledgers (about 8 days).
pub const TTL_BUMP_TO_LEDGERS: u32 = 138_240;

/// Extends the current contract instance (and its WASM code entry) when its TTL is below
/// [`TTL_BUMP_THRESHOLD_LEDGERS`]. Cheap no-op when the instance is already above the threshold.
pub fn bump_instance_ttl(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_BUMP_THRESHOLD_LEDGERS, TTL_BUMP_TO_LEDGERS);
}

/// Extends a persistent entry that the caller has just written (or read and knows exists).
/// The host panics on a missing key, so only call this for keys that are present.
pub fn bump_persistent_ttl<K>(env: &Env, key: &K)
where
    K: IntoVal<Env, Val>,
{
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_BUMP_THRESHOLD_LEDGERS, TTL_BUMP_TO_LEDGERS);
}

/// Domain separation context for all Parsec ML-DSA signatures (FIPS 204).
pub const PARSEC_MLDSA_CONTEXT: &[u8] = b"parsec/v1";

/// Fixed-point scale for USD values and Stellar SAC stroops (10^7).
pub const USD_E7_SCALE: i128 = 10_000_000;

/// Basis points denominator (100.00% = 10,000 bps).
pub const BPS_DENOMINATOR: u32 = 10_000;

pub const MLDSA44_PK_LEN: u32 = 1312;
pub const MLDSA44_SIG_LEN: u32 = 2420;
pub const MLDSA65_PK_LEN: u32 = 1952;
pub const MLDSA65_SIG_LEN: u32 = 3309;
pub const MLDSA87_PK_LEN: u32 = 2592;
pub const MLDSA87_SIG_LEN: u32 = 4627;

/// NIST FIPS 204 ML-DSA parameter sets supported natively by Stellar Protocol 30 (CAP-87).
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PqParamSet {
    MlDsa44 = 44,
    MlDsa65 = 65,
    MlDsa87 = 87,
}

/// Rent-optimized 32-byte SHA-256 commitment to an ML-DSA public key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqKeyCommitment {
    pub param_set: PqParamSet,
    pub pk_hash: BytesN<32>,
}

/// Post-quantum authorization payload supplied at spend/governance time.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqSignaturePayload {
    pub public_key: Bytes,
    pub signature: Bytes,
}

/// Treasury partition buckets for CAP-84 omnibus waterfall routing.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Bucket {
    ColdPq = 0,
    TaxReserve = 1,
    AgentHot = 2,
}

/// Basis-point partition rule across the three treasury buckets.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SplitRule {
    pub cold_bps: u32,
    pub reserve_bps: u32,
    pub hot_bps: u32,
}

impl SplitRule {
    /// Returns true iff all three basis-point shares sum strictly to 10,000.
    pub fn is_valid(&self) -> bool {
        let sum = (self.cold_bps as u64)
            .saturating_add(self.reserve_bps as u64)
            .saturating_add(self.hot_bps as u64);
        sum == BPS_DENOMINATOR as u64
    }

    /// Partitions `amount` into `(cold, reserve, hot)` with zero rounding dust loss.
    pub fn partition(&self, amount: i128) -> Option<(i128, i128, i128)> {
        if amount <= 0 || !self.is_valid() {
            return None;
        }
        let denom = BPS_DENOMINATOR as i128;
        let cold = amount
            .checked_mul(self.cold_bps as i128)?
            .checked_div(denom)?;
        let reserve = amount
            .checked_mul(self.reserve_bps as i128)?
            .checked_div(denom)?;
        let hot = amount.checked_sub(cold)?.checked_sub(reserve)?;
        Some((cold, reserve, hot))
    }
}

/// Bounded autonomous agent spending policy enforced on-chain before token transfer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentPolicy {
    pub agent: Address,
    pub daily_usd_cap_e7: i128,
    pub per_tx_usd_cap_e7: i128,
    pub min_interval_secs: u64,
    pub allowlist: Vec<Address>,
    pub expires_at: u64,
    pub revoked: bool,
    /// The agent's own Ed25519 key may sign for the vault directly, in the signature format of
    /// every Stellar account. The guardian opts in per agent: the key keeps this right until the
    /// policy changes, also when the `G...` account behind it drops its master key.
    pub key_signs: bool,
    /// With hidden limits the list and both dollar limits above stay empty and 0, and each payment
    /// is measured by what the agent has shown for its recipient.
    pub hidden: HiddenLimits,
}

/// Whether an agent's recipients and dollar limits are off the ledger.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HiddenLimits {
    No,
    /// A `parsec-hidden-limits` contract, and the root over the list and both limits.
    Yes(Address, BytesN<32>),
}

/// What an agent has shown of limits that are not on the ledger: the real ones are not below these.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShownLimits {
    pub per_payment_usd_e7: u64,
    pub per_day_usd_e7: u64,
}

/// Client interface for `parsec-hidden-limits`.
#[contractclient(name = "HiddenLimitsClient")]
pub trait HiddenLimitsTrait {
    fn limits(env: Env, root: BytesN<32>, to: MuxedAddress) -> Option<ShownLimits>;
}

/// One signature in the format Stellar accounts use, so any Stellar signer can produce it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeySignature {
    pub public_key: BytesN<32>,
    pub signature: BytesN<64>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PqVerifyError {
    InvalidPublicKeyLength = 1,
    InvalidSignatureLength = 2,
    KeyCommitmentMismatch = 3,
}

/// Computes the 32-byte SHA-256 commitment of a raw ML-DSA public key.
pub fn compute_pk_hash(env: &Env, public_key: &Bytes) -> BytesN<32> {
    env.crypto().sha256(public_key).into()
}

/// Computes the 32-byte SHA-256 digest of arbitrary bytes.
pub fn hash_bytes(env: &Env, data: &Bytes) -> BytesN<32> {
    env.crypto().sha256(data).into()
}

/// Verifies that `payload.public_key` matches `commitment.pk_hash` and that
/// `payload.signature` is a valid FIPS 204 ML-DSA signature over `message`
/// under context `b"parsec/v1"`.
pub fn verify_pq_commitment_and_sig(
    env: &Env,
    commitment: &PqKeyCommitment,
    message: &Bytes,
    payload: &PqSignaturePayload,
) -> Result<(), PqVerifyError> {
    let ctx = Bytes::from_slice(env, PARSEC_MLDSA_CONTEXT);

    match commitment.param_set {
        PqParamSet::MlDsa44 => {
            if payload.public_key.len() != MLDSA44_PK_LEN {
                return Err(PqVerifyError::InvalidPublicKeyLength);
            }
            if payload.signature.len() != MLDSA44_SIG_LEN {
                return Err(PqVerifyError::InvalidSignatureLength);
            }
            if compute_pk_hash(env, &payload.public_key) != commitment.pk_hash {
                return Err(PqVerifyError::KeyCommitmentMismatch);
            }
            let mut pk_buf = [0u8; MLDSA44_PK_LEN as usize];
            let mut sig_buf = [0u8; MLDSA44_SIG_LEN as usize];
            payload.public_key.copy_into_slice(&mut pk_buf);
            payload.signature.copy_into_slice(&mut sig_buf);
            let pk = BytesN::<{ MLDSA44_PK_LEN as usize }>::from_array(env, &pk_buf);
            let sig = BytesN::<{ MLDSA44_SIG_LEN as usize }>::from_array(env, &sig_buf);
            env.crypto().ml_dsa_44_verify(&pk, message, &sig, &ctx);
        }
        PqParamSet::MlDsa65 => {
            if payload.public_key.len() != MLDSA65_PK_LEN {
                return Err(PqVerifyError::InvalidPublicKeyLength);
            }
            if payload.signature.len() != MLDSA65_SIG_LEN {
                return Err(PqVerifyError::InvalidSignatureLength);
            }
            if compute_pk_hash(env, &payload.public_key) != commitment.pk_hash {
                return Err(PqVerifyError::KeyCommitmentMismatch);
            }
            let mut pk_buf = [0u8; MLDSA65_PK_LEN as usize];
            let mut sig_buf = [0u8; MLDSA65_SIG_LEN as usize];
            payload.public_key.copy_into_slice(&mut pk_buf);
            payload.signature.copy_into_slice(&mut sig_buf);
            let pk = BytesN::<{ MLDSA65_PK_LEN as usize }>::from_array(env, &pk_buf);
            let sig = BytesN::<{ MLDSA65_SIG_LEN as usize }>::from_array(env, &sig_buf);
            env.crypto().ml_dsa_65_verify(&pk, message, &sig, &ctx);
        }
        PqParamSet::MlDsa87 => {
            if payload.public_key.len() != MLDSA87_PK_LEN {
                return Err(PqVerifyError::InvalidPublicKeyLength);
            }
            if payload.signature.len() != MLDSA87_SIG_LEN {
                return Err(PqVerifyError::InvalidSignatureLength);
            }
            if compute_pk_hash(env, &payload.public_key) != commitment.pk_hash {
                return Err(PqVerifyError::KeyCommitmentMismatch);
            }
            let mut pk_buf = [0u8; MLDSA87_PK_LEN as usize];
            let mut sig_buf = [0u8; MLDSA87_SIG_LEN as usize];
            payload.public_key.copy_into_slice(&mut pk_buf);
            payload.signature.copy_into_slice(&mut sig_buf);
            let pk = BytesN::<{ MLDSA87_PK_LEN as usize }>::from_array(env, &pk_buf);
            let sig = BytesN::<{ MLDSA87_SIG_LEN as usize }>::from_array(env, &sig_buf);
            env.crypto().ml_dsa_87_verify(&pk, message, &sig, &ctx);
        }
    }

    Ok(())
}

/// Builds a domain-separated message binding network ID, contract address,
/// action tag, monotonic nonce, and 32-byte payload hash.
pub fn build_pq_action_message(
    env: &Env,
    contract_id: &Address,
    action_tag: &Bytes,
    nonce: u64,
    payload_hash: &BytesN<32>,
) -> Bytes {
    let mut msg = Bytes::from_slice(env, PARSEC_MLDSA_CONTEXT);
    let net_id: BytesN<32> = env.ledger().network_id();
    msg.append(&Bytes::from_array(env, &net_id.to_array()));
    msg.append(&contract_id.to_xdr(env));
    msg.append(action_tag);
    msg.append(&Bytes::from_array(env, &nonce.to_be_bytes()));
    msg.append(&Bytes::from_array(env, &payload_hash.to_array()));
    msg
}

/// Decimals of every classic Stellar asset, and of the amounts the price guard takes.
pub const STELLAR_DECIMALS: u32 = 7;
/// Tokens with more decimals than this cannot be registered: `10^n` has to fit in an `i128`.
pub const MAX_TOKEN_DECIMALS: u32 = 30;

/// `amount` of a token with `decimals` decimals, counted in the 7 decimals the price guard takes.
/// Rounds up, so a spend is never worth less in the budget than it is. `None` when it does not fit.
pub fn to_stellar_decimals(amount: i128, decimals: u32) -> Option<i128> {
    if decimals <= STELLAR_DECIMALS {
        return amount.checked_mul(10i128.checked_pow(STELLAR_DECIMALS - decimals)?);
    }
    let divisor = 10i128.checked_pow(decimals - STELLAR_DECIMALS)?;
    amount.checked_add(divisor - 1).map(|sum| sum / divisor)
}

/// SEP-40 asset identifier compatible with Reflector oracles.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record returned by `lastprice`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// Client interface for SEP-40 compatible price oracles (e.g., Reflector).
#[contractclient(name = "Sep40OracleClient")]
pub trait Sep40Oracle {
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

/// Medianized, staleness-checked, and spread-checked USD price returned by `parsec-price-guard`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardedPrice {
    pub price_e7: i128,
    pub timestamp_median: u64,
    pub sources_used: u32,
    pub spread_bps: u32,
}

/// Client interface for `parsec-price-guard`.
#[contractclient(name = "PriceGuardClient")]
pub trait PriceGuardTrait {
    fn get_guarded_price_e7(env: Env, asset: Asset) -> GuardedPrice;
    fn convert_to_usd_e7(env: Env, asset: Asset, token_amount_e7: i128) -> i128;
}

/// First bytes of what a leaked agent key signs to report itself.
pub const LEAK_REPORT_CONTEXT: &[u8] = b"parsec/leaked-key/v1";

/// What a leaked agent key signs: this network, this vault, and who gets the reward. The recipient
/// is inside, so nobody can copy a report out of the mempool and send it for themselves.
pub fn build_leak_report_message(env: &Env, vault: &Address, finder: &Address) -> Bytes {
    let mut msg = Bytes::from_slice(env, LEAK_REPORT_CONTEXT);
    let net_id: BytesN<32> = env.ledger().network_id();
    msg.append(&Bytes::from_array(env, &net_id.to_array()));
    msg.append(&vault.to_xdr(env));
    msg.append(&finder.to_xdr(env));
    msg
}

/// What a vault asks the switch it follows: `parsec-kill-switch` or `parsec-fleet-manager`.
#[contractclient(name = "FleetFreezeClient")]
pub trait FleetFreezeTrait {
    /// Asked before every payment of an agent.
    fn is_lockdown_active(env: Env) -> bool;
    /// How often the switch was opened again after a stop. What the owner had allowed before a stop
    /// carries the old number, so it is void afterwards.
    fn stop_epoch(env: Env) -> u64;
}

/// The part of `parsec-kill-switch` a vault tells about a spend when its owner gave all of their
/// wallets one dollar cap. An error means the payment does not fit, or was not counted.
#[contractclient(name = "SharedBudgetClient")]
pub trait SharedBudgetTrait {
    fn charge(env: Env, wallet: Address, usd_e7: i128);
}

/// `parsec-stop-card`: one contract that keeps a stop card for any other contract.
#[contractclient(name = "StopCardClient")]
pub trait StopCardTrait {
    fn register(env: Env, owner: Address, card_hash: BytesN<32>);
    fn reopen(env: Env, owner: Address, new_card_hash: BytesN<32>);
    fn is_stopped(env: Env, owner: Address) -> bool;
    /// The ledger in which somebody showed that a signature method is broken.
    fn alarm_raised_at(env: Env) -> Option<u32>;
}

/// The two public keys of the alarm come out of this sentence, so nobody chose them and nobody has
/// their private keys. Count `i` up from 0 and hash `"<sentence>:<method>:<i>"` with SHA-256 until
/// the hash is a point of the curve: for `ed25519` the encoded point, then multiplied by 8; for
/// `p256` the x coordinate, with the even y.
pub const ALARM_SENTENCE: &str =
    "Parsec signature alarm: nobody knows the private key of this point";

/// The Ed25519 key of [`ALARM_SENTENCE`].
pub const NOBODYS_ED25519: [u8; 32] = [
    0x34, 0x5c, 0xc8, 0xec, 0xc0, 0xde, 0xd5, 0x57, 0x3f, 0x42, 0x70, 0x6b, 0x56, 0x0f, 0xcd, 0x63,
    0xb2, 0x75, 0xf8, 0xc6, 0x2e, 0x60, 0x99, 0x2b, 0x37, 0xfb, 0xbb, 0xa4, 0x43, 0x53, 0x5c, 0x9b,
];

/// The P-256 key of [`ALARM_SENTENCE`], uncompressed.
pub const NOBODYS_P256: [u8; 65] = [
    0x04, 0x62, 0xb2, 0x5b, 0xd0, 0x3f, 0x96, 0xe7, 0xcd, 0xba, 0x99, 0x82, 0x85, 0x9f, 0x69, 0x14,
    0xf4, 0x02, 0xd0, 0x19, 0xc1, 0x45, 0x14, 0x2e, 0x06, 0xf8, 0x25, 0xbc, 0x36, 0x3c, 0x24, 0x74,
    0xa9, 0x32, 0x0a, 0xdf, 0x3e, 0x83, 0x0e, 0x45, 0xf2, 0xd7, 0xb0, 0x9f, 0xa2, 0x58, 0xfa, 0x3b,
    0x6b, 0xcf, 0xae, 0xe2, 0x4b, 0x1a, 0xaf, 0xfb, 0x03, 0x86, 0x06, 0xaf, 0x15, 0x4a, 0x5a, 0xab,
    0xcc,
];

/// First bytes of what a key that nobody can have signs to raise the alarm.
pub const ALARM_CONTEXT: &[u8] = b"parsec/broken-signature/v1";

/// What the alarm wants signed: this network, this contract, and who gets the reward. The recipient
/// is inside, so nobody can copy the proof and send it for themselves.
pub fn build_alarm_message(env: &Env, alarm: &Address, finder: &Address) -> Bytes {
    let mut msg = Bytes::from_slice(env, ALARM_CONTEXT);
    msg.append(&Bytes::from(env.ledger().network_id()));
    msg.append(&alarm.to_xdr(env));
    msg.append(&finder.to_xdr(env));
    msg
}

const SECONDS_PER_HOUR: u64 = 3_600;

/// Hours an agent's spend stays on its budget, next to the hour it was made in.
pub const SPEND_WINDOW_HOURS: u64 = 24;

/// One agent's recent spends in USD (e7), summed per clock hour (`timestamp / 3600`).
///
/// The hour of a spend and the 24 hours after it count against the cap, so the total of any
/// 24 hours stays within it, whenever they start. The price of whole hours is that a budget comes
/// back up to 59 minutes later than 24 hours. At most 25 entries, in one ledger entry per agent.
pub type SpendWindow = Map<u64, i128>;

/// What `window` still counts at `now`. Saturates, so an overflow can only refuse a spend.
pub fn spent_in_window(window: &SpendWindow, now: u64) -> i128 {
    let oldest = (now / SECONDS_PER_HOUR).saturating_sub(SPEND_WINDOW_HOURS);
    window
        .iter()
        .filter(|(hour, _)| *hour >= oldest)
        .fold(0i128, |sum, (_, usd_e7)| sum.saturating_add(usd_e7))
}

/// `window` with `usd_e7` added at `now` and the hours that no longer count dropped.
pub fn add_to_window(env: &Env, window: &SpendWindow, now: u64, usd_e7: i128) -> SpendWindow {
    let hour = now / SECONDS_PER_HOUR;
    let oldest = hour.saturating_sub(SPEND_WINDOW_HOURS);
    let mut next: SpendWindow = Map::new(env);
    for (h, spent) in window.iter().filter(|(h, _)| *h >= oldest) {
        next.set(h, spent);
    }
    let this_hour = next.get(hour).unwrap_or(0);
    next.set(hour, this_hour.saturating_add(usd_e7));
    next
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_dsa::{ExpandedSigningKey, MlDsa44, MlDsa65, MlDsa87};
    use soroban_sdk::{testutils::Address as _, Env};

    fn make_payload_44(
        env: &Env,
        seed: [u8; 32],
        msg: &[u8],
    ) -> (PqKeyCommitment, PqSignaturePayload) {
        let sk = ExpandedSigningKey::<MlDsa44>::from_seed(&seed.into());
        let sig_raw = sk.sign_deterministic(msg, PARSEC_MLDSA_CONTEXT).unwrap();
        let pk_bytes = Bytes::from_array(env, &sk.verifying_key().encode().into());
        let sig_bytes = Bytes::from_array(env, &sig_raw.encode().into());
        let commitment = PqKeyCommitment {
            param_set: PqParamSet::MlDsa44,
            pk_hash: compute_pk_hash(env, &pk_bytes),
        };
        (
            commitment,
            PqSignaturePayload {
                public_key: pk_bytes,
                signature: sig_bytes,
            },
        )
    }

    fn make_payload_65(
        env: &Env,
        seed: [u8; 32],
        msg: &[u8],
    ) -> (PqKeyCommitment, PqSignaturePayload) {
        let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
        let sig_raw = sk.sign_deterministic(msg, PARSEC_MLDSA_CONTEXT).unwrap();
        let pk_bytes = Bytes::from_array(env, &sk.verifying_key().encode().into());
        let sig_bytes = Bytes::from_array(env, &sig_raw.encode().into());
        let commitment = PqKeyCommitment {
            param_set: PqParamSet::MlDsa65,
            pk_hash: compute_pk_hash(env, &pk_bytes),
        };
        (
            commitment,
            PqSignaturePayload {
                public_key: pk_bytes,
                signature: sig_bytes,
            },
        )
    }

    fn make_payload_87(
        env: &Env,
        seed: [u8; 32],
        msg: &[u8],
    ) -> (PqKeyCommitment, PqSignaturePayload) {
        let sk = ExpandedSigningKey::<MlDsa87>::from_seed(&seed.into());
        let sig_raw = sk.sign_deterministic(msg, PARSEC_MLDSA_CONTEXT).unwrap();
        let pk_bytes = Bytes::from_array(env, &sk.verifying_key().encode().into());
        let sig_bytes = Bytes::from_array(env, &sig_raw.encode().into());
        let commitment = PqKeyCommitment {
            param_set: PqParamSet::MlDsa87,
            pk_hash: compute_pk_hash(env, &pk_bytes),
        };
        (
            commitment,
            PqSignaturePayload {
                public_key: pk_bytes,
                signature: sig_bytes,
            },
        )
    }

    #[test]
    fn test_mldsa44_valid_verification() {
        let env = Env::default();
        let msg = b"parsec-test-44";
        let (commitment, payload) = make_payload_44(&env, [1u8; 32], msg);
        let msg_bytes = Bytes::from_slice(&env, msg);
        assert_eq!(
            verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload),
            Ok(())
        );
    }

    #[test]
    fn test_mldsa65_valid_verification() {
        let env = Env::default();
        let msg = b"parsec-test-65";
        let (commitment, payload) = make_payload_65(&env, [7u8; 32], msg);
        let msg_bytes = Bytes::from_slice(&env, msg);
        assert_eq!(
            verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload),
            Ok(())
        );
    }

    #[test]
    fn test_mldsa87_valid_verification() {
        let env = Env::default();
        let msg = b"parsec-test-87";
        let (commitment, payload) = make_payload_87(&env, [9u8; 32], msg);
        let msg_bytes = Bytes::from_slice(&env, msg);
        assert_eq!(
            verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload),
            Ok(())
        );
    }

    #[test]
    #[should_panic]
    fn test_mldsa65_flipped_bit_panics_host() {
        let env = Env::default();
        let msg = b"parsec-test-flip";
        let (commitment, mut payload) = make_payload_65(&env, [7u8; 32], msg);
        let first = payload.signature.get(0).unwrap();
        payload.signature.set(0, first ^ 0x01);
        let msg_bytes = Bytes::from_slice(&env, msg);
        let _ = verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload);
    }

    #[test]
    #[should_panic]
    fn test_mldsa65_wrong_context_panics_host() {
        let env = Env::default();
        let msg = b"parsec-test-ctx";
        let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&[7u8; 32].into());
        let sig_raw = sk.sign_deterministic(msg, b"wrong/ctx").unwrap();
        let pk_bytes = Bytes::from_array(&env, &sk.verifying_key().encode().into());
        let sig_bytes = Bytes::from_array(&env, &sig_raw.encode().into());
        let commitment = PqKeyCommitment {
            param_set: PqParamSet::MlDsa65,
            pk_hash: compute_pk_hash(&env, &pk_bytes),
        };
        let payload = PqSignaturePayload {
            public_key: pk_bytes,
            signature: sig_bytes,
        };
        let msg_bytes = Bytes::from_slice(&env, msg);
        let _ = verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload);
    }

    #[test]
    fn test_wrong_pk_length_rejected() {
        let env = Env::default();
        let msg = b"parsec-len";
        let (commitment, mut payload) = make_payload_65(&env, [3u8; 32], msg);
        payload.public_key = Bytes::from_slice(&env, &[0u8; 10]);
        let msg_bytes = Bytes::from_slice(&env, msg);
        assert_eq!(
            verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload),
            Err(PqVerifyError::InvalidPublicKeyLength)
        );
    }

    #[test]
    fn test_wrong_sig_length_rejected() {
        let env = Env::default();
        let msg = b"parsec-sig-len";
        let (commitment, mut payload) = make_payload_65(&env, [3u8; 32], msg);
        payload.signature = Bytes::from_slice(&env, &[0u8; 10]);
        let msg_bytes = Bytes::from_slice(&env, msg);
        assert_eq!(
            verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &payload),
            Err(PqVerifyError::InvalidSignatureLength)
        );
    }

    #[test]
    fn test_key_commitment_mismatch_rejected() {
        let env = Env::default();
        let msg = b"parsec-mismatch";
        let (commitment, _) = make_payload_65(&env, [3u8; 32], msg);
        let (_, other_payload) = make_payload_65(&env, [4u8; 32], msg);
        let msg_bytes = Bytes::from_slice(&env, msg);
        assert_eq!(
            verify_pq_commitment_and_sig(&env, &commitment, &msg_bytes, &other_payload),
            Err(PqVerifyError::KeyCommitmentMismatch)
        );
    }

    fn sentence_hash(method: &str, i: u32) -> [u8; 32] {
        extern crate std;
        use sha2::{Digest, Sha256};
        Sha256::digest(std::format!("{ALARM_SENTENCE}:{method}:{i}")).into()
    }

    #[test]
    fn the_keys_of_the_alarm_come_out_of_the_sentence() {
        let ed = (0u32..)
            .find_map(|i| {
                curve25519_dalek::edwards::CompressedEdwardsY(sentence_hash("ed25519", i))
                    .decompress()
                    .map(|p| p.mul_by_cofactor())
            })
            .unwrap();
        assert!(ed.is_torsion_free() && !ed.is_small_order());
        assert_eq!(ed.compress().to_bytes(), NOBODYS_ED25519);

        use p256::elliptic_curve::sec1::{FromEncodedPoint, ToEncodedPoint};
        let p = (0u32..)
            .find_map(|i| {
                let encoded = p256::EncodedPoint::from_bytes(
                    [&[2u8][..], &sentence_hash("p256", i)].concat(),
                )
                .unwrap();
                Option::<p256::PublicKey>::from(p256::PublicKey::from_encoded_point(&encoded))
            })
            .unwrap();
        assert_eq!(p.to_encoded_point(false).as_bytes(), NOBODYS_P256);
    }

    #[test]
    fn token_amounts_are_counted_in_seven_decimals_and_rounded_up() {
        assert_eq!(to_stellar_decimals(5, 7), Some(5));
        assert_eq!(to_stellar_decimals(1_500_000, 6), Some(15_000_000));
        assert_eq!(to_stellar_decimals(1, 18), Some(1));
        assert_eq!(to_stellar_decimals(100_000_000_001, 18), Some(2));
        assert_eq!(to_stellar_decimals(i128::MAX, 6), None);
        assert_eq!(to_stellar_decimals(i128::MAX, 18), None);
    }

    #[test]
    fn test_split_rule_validation_and_zero_dust() {
        let rule = SplitRule {
            cold_bps: 7000,
            reserve_bps: 2000,
            hot_bps: 1000,
        };
        assert!(rule.is_valid());
        let (c, r, h) = rule.partition(12_345_679).unwrap();
        assert_eq!(c + r + h, 12_345_679);

        let bad = SplitRule {
            cold_bps: 7000,
            reserve_bps: 2000,
            hot_bps: 999,
        };
        assert!(!bad.is_valid());
        assert_eq!(bad.partition(1000), None);
        assert_eq!(rule.partition(0), None);
        assert_eq!(rule.partition(-5), None);
    }

    #[test]
    fn test_domain_separated_message_binds_contract_and_nonce() {
        let env = Env::default();
        let c1 = Address::generate(&env);
        let c2 = Address::generate(&env);
        let tag = Bytes::from_slice(&env, b"withdraw");
        let h = BytesN::from_array(&env, &[0xAA; 32]);
        let m1 = build_pq_action_message(&env, &c1, &tag, 1, &h);
        let m2 = build_pq_action_message(&env, &c1, &tag, 2, &h);
        let m3 = build_pq_action_message(&env, &c2, &tag, 1, &h);
        assert_ne!(m1, m2);
        assert_ne!(m1, m3);
    }
}
