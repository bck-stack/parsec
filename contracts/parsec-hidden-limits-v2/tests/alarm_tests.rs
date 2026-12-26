mod fixture;

use ed25519_dalek::{Signer as _, SigningKey};
use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_hidden_limits_v2::{
    HiddenLimitsError, LimitsProof, ParsecHiddenLimitsV2, ParsecHiddenLimitsV2Client,
};
use parsec_kill_switch::{CardOrder, ParsecKillSwitch, ParsecKillSwitchClient};
use parsec_stop_card::{AlarmProof, AlarmTerms, ParsecStopCard, ParsecStopCardClient};
use parsec_types::{
    build_alarm_message, build_pq_action_message, compute_pk_hash, hash_bytes, PqKeyCommitment,
    PqParamSet, PqSignaturePayload, ShownLimits, NOBODYS_P256, PARSEC_MLDSA_CONTEXT,
};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress,
};

fn test_env() -> Env {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().with_mut(|l| {
        l.sequence_number = 1_000;
        l.timestamp = 1_800_000_000;
    });
    env
}

fn hex_bytes<const N: usize>(env: &Env, hex: &str) -> BytesN<N> {
    let mut out = [0u8; N];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    BytesN::from_array(env, &out)
}

fn proof(env: &Env) -> LimitsProof {
    LimitsProof {
        a: hex_bytes(env, fixture::A),
        b: hex_bytes(env, fixture::B),
        c: hex_bytes(env, fixture::C),
    }
}

fn proved() -> ShownLimits {
    ShownLimits {
        per_payment_usd_e7: 60_000_000,
        per_day_usd_e7: 200_000_000,
    }
}

fn sign_pq(
    env: &Env,
    sk: &ExpandedSigningKey<MlDsa65>,
    contract: &Address,
    tag: &[u8],
    nonce: u64,
    payload: &Bytes,
) -> PqSignaturePayload {
    let payload_hash = hash_bytes(env, payload);
    let msg = build_pq_action_message(
        env,
        contract,
        &Bytes::from_slice(env, tag),
        nonce,
        &payload_hash,
    );
    let mut msg_buf = std::vec![0u8; msg.len() as usize];
    msg.copy_into_slice(&mut msg_buf);
    let sig_raw = sk
        .sign_deterministic(&msg_buf, PARSEC_MLDSA_CONTEXT)
        .unwrap();
    PqSignaturePayload {
        public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
        signature: Bytes::from_array(env, &sig_raw.encode().into()),
    }
}

fn raise_ed25519_alarm(
    env: &Env,
    card_client: &ParsecStopCardClient<'_>,
    alarm_sk: &SigningKey,
    finder: &Address,
) {
    let msg = build_alarm_message(env, &card_client.address, finder);
    let mut msg_buf = std::vec![0u8; msg.len() as usize];
    msg.copy_into_slice(&mut msg_buf);
    let sig = alarm_sk.sign(&msg_buf);
    card_client.raise_alarm(
        &AlarmProof::Ed25519(BytesN::from_array(env, &sig.to_bytes())),
        finder,
        &vec![env],
    );
}

#[test]
fn real_alarm_permanently_disables_bn254_even_after_owner_reopens_kill_switch() {
    let env = test_env();
    let alarm_sk = SigningKey::from_bytes(&[0x55u8; 32]);
    let alarm_terms = AlarmTerms {
        ed25519: BytesN::from_array(&env, &alarm_sk.verifying_key().to_bytes()),
        p256: BytesN::from_array(&env, &NOBODYS_P256),
        // Real (permanent) alarm, not a drill.
        drill_ledgers: None,
    };
    let stop_card_addr = env.register(ParsecStopCard, (alarm_terms,));
    let stop_card = ParsecStopCardClient::new(&env, &stop_card_addr);

    let guardian_sk = ExpandedSigningKey::<MlDsa65>::from_seed(&[0x22u8; 32].into());
    let guardian_pk = Bytes::from_array(&env, &guardian_sk.verifying_key().encode().into());
    let guardian = PqKeyCommitment {
        param_set: PqParamSet::MlDsa65,
        pk_hash: compute_pk_hash(&env, &guardian_pk),
    };
    let initial_card_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"card-secret-1"));
    let ks_addr = env.register(
        ParsecKillSwitch,
        (
            guardian,
            Some(CardOrder {
                contract: stop_card_addr.clone(),
                hash: initial_card_hash,
            }),
        ),
    );
    let ks = ParsecKillSwitchClient::new(&env, &ks_addr);

    let hidden_addr = env.register(ParsecHiddenLimitsV2, (stop_card_addr.clone(),));
    let hidden = ParsecHiddenLimitsV2Client::new(&env, &hidden_addr);
    assert_eq!(hidden.stop_card(), Some(stop_card_addr.clone()));

    let root: BytesN<32> = hex_bytes(&env, fixture::ROOT);
    let to = MuxedAddress::from(Address::from_str(&env, fixture::SHOP));

    // 1. Before the signature alarm: BN254 proof verifies and limits() returns Some.
    assert_eq!(hidden.show(&root, &to, &proved(), &proof(&env)), proved());
    assert_eq!(hidden.limits(&root, &to), Some(proved()));
    assert!(!ks.get_state().frozen);

    // 2. Signature alarm fires (non-drill): kill switch freezes AND hidden-limits-v2 fails closed.
    let finder = Address::generate(&env);
    raise_ed25519_alarm(&env, &stop_card, &alarm_sk, &finder);
    assert!(ks.get_state().frozen);
    assert_eq!(hidden.limits(&root, &to), None);
    assert_eq!(
        hidden.try_show(&root, &to, &proved(), &proof(&env)),
        Err(Ok(HiddenLimitsError::SignatureAlarmRaised))
    );

    // 3. Owner reopens the kill switch with ML-DSA-65 and a brand-new stop card.
    env.ledger().with_mut(|l| l.sequence_number += 10);
    let next_card_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"card-secret-2"));
    let next_opt = Some(next_card_hash.clone());
    let mut resume_payload = Bytes::from_slice(&env, b"RESUME_ALL");
    resume_payload.append(&next_opt.clone().to_xdr(&env));
    let resume_sig = sign_pq(
        &env,
        &guardian_sk,
        &ks_addr,
        b"resume_all",
        0,
        &resume_payload,
    );
    ks.pq_resume_all(&next_opt, &0, &resume_sig);
    assert!(!ks.get_state().frozen, "owner reopened kill switch");

    // 4. Even after reopening the kill switch, BN254 hidden limits remain disabled permanently.
    assert_eq!(hidden.limits(&root, &to), None);
    assert_eq!(
        hidden.try_show(&root, &to, &proved(), &proof(&env)),
        Err(Ok(HiddenLimitsError::SignatureAlarmRaised))
    );
}

#[test]
fn drill_alarm_blocks_during_drill_and_clears_after_drill_window() {
    let env = test_env();
    let alarm_sk = SigningKey::from_bytes(&[0x66u8; 32]);
    let alarm_terms = AlarmTerms {
        ed25519: BytesN::from_array(&env, &alarm_sk.verifying_key().to_bytes()),
        p256: BytesN::from_array(&env, &NOBODYS_P256),
        drill_ledgers: Some(50),
    };
    let stop_card_addr = env.register(ParsecStopCard, (alarm_terms,));
    let stop_card = ParsecStopCardClient::new(&env, &stop_card_addr);
    let hidden = ParsecHiddenLimitsV2Client::new(
        &env,
        &env.register(ParsecHiddenLimitsV2, (stop_card_addr,)),
    );

    let root: BytesN<32> = hex_bytes(&env, fixture::ROOT);
    let to = MuxedAddress::from(Address::from_str(&env, fixture::SHOP));
    hidden.show(&root, &to, &proved(), &proof(&env));

    let finder = Address::generate(&env);
    raise_ed25519_alarm(&env, &stop_card, &alarm_sk, &finder);
    assert_eq!(hidden.limits(&root, &to), None);
    assert_eq!(
        hidden.try_show(&root, &to, &proved(), &proof(&env)),
        Err(Ok(HiddenLimitsError::SignatureAlarmRaised))
    );

    // After the 50-ledger drill window passes, the drill alarm clears and limits work again.
    env.ledger().with_mut(|l| l.sequence_number += 51);
    assert_eq!(hidden.limits(&root, &to), Some(proved()));
}

#[test]
fn invalid_bn254_proof_is_rejected_before_alarm() {
    let env = test_env();
    let alarm_sk = SigningKey::from_bytes(&[0x77u8; 32]);
    let stop_card_addr = env.register(
        ParsecStopCard,
        (AlarmTerms {
            ed25519: BytesN::from_array(&env, &alarm_sk.verifying_key().to_bytes()),
            p256: BytesN::from_array(&env, &NOBODYS_P256),
            drill_ledgers: None,
        },),
    );
    let hidden = ParsecHiddenLimitsV2Client::new(
        &env,
        &env.register(ParsecHiddenLimitsV2, (stop_card_addr,)),
    );
    let root: BytesN<32> = hex_bytes(&env, fixture::ROOT);
    let to = MuxedAddress::from(Address::from_str(&env, fixture::SHOP));
    let forged = ShownLimits {
        per_payment_usd_e7: 60_000_001,
        per_day_usd_e7: 200_000_000,
    };
    assert_eq!(
        hidden.try_show(&root, &to, &forged, &proof(&env)),
        Err(Ok(HiddenLimitsError::InvalidProof))
    );
}
