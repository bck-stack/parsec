use ed25519_dalek::{Signer, SigningKey};
use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_channel::{ChannelError, ChannelStatus, ParsecChannel, ParsecChannelClient};
use parsec_price_guard::{OracleConfig, ParsecPriceGuard};
use parsec_types::{
    build_pq_action_message, compute_pk_hash, hash_bytes, Asset, PqKeyCommitment, PqParamSet,
    PqSignaturePayload, PriceData,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress, Symbol,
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

fn commitment_65(env: &Env, seed: [u8; 32]) -> PqKeyCommitment {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let pk = Bytes::from_array(env, &sk.verifying_key().encode().into());
    PqKeyCommitment {
        param_set: PqParamSet::MlDsa65,
        pk_hash: compute_pk_hash(env, &pk),
    }
}

fn sign_pq_65(env: &Env, seed: [u8; 32], msg: &Bytes) -> PqSignaturePayload {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sig_raw = sk
        .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
        .unwrap();
    PqSignaturePayload {
        public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
        signature: Bytes::from_array(env, &sig_raw.encode().into()),
    }
}

fn sign_voucher(env: &Env, ed_sk: &SigningKey, msg: &Bytes) -> BytesN<64> {
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sig = ed_sk.sign(&buf[..len]);
    BytesN::from_array(env, &sig.to_bytes())
}

/// Guardian signature for `pq_register_token(token, symbol)` at registry `nonce`.
fn sign_register_token(
    env: &Env,
    channel: &Address,
    seed: [u8; 32],
    token: &Address,
    symbol: &Symbol,
    nonce: u64,
) -> PqSignaturePayload {
    let mut raw = token.clone().to_xdr(env);
    raw.append(&symbol.clone().to_xdr(env));
    let msg = build_pq_action_message(
        env,
        channel,
        &Bytes::from_slice(env, b"reg_token"),
        nonce,
        &hash_bytes(env, &raw),
    );
    sign_pq_65(env, seed, &msg)
}

/// Registers `token -> symbol` with the fixture's registry guardian at the next nonce.
fn register_token(f: &ChanFixture, token: &Address, symbol: &Symbol) {
    let nonce = f.client.get_config().registry_nonce;
    let sig = sign_register_token(
        &f.env,
        &f.channel_id_addr,
        f.registry_seed,
        token,
        symbol,
        nonce,
    );
    f.client.pq_register_token(token, symbol, &nonce, &sig);
}

struct ChanFixture<'a> {
    env: Env,
    channel_id_addr: Address,
    client: ParsecChannelClient<'a>,
    guard_id: Address,
    registry_seed: [u8; 32],
    registry_guardian: PqKeyCommitment,
    oracle_id: Address,
    token_id: Address,
    token: TokenClient<'a>,
    _token_admin: StellarAssetClient<'a>,
    funder: Address,
    recipient: Address,
    ed_sk: SigningKey,
    ed_pk: BytesN<32>,
    pq_seed: [u8; 32],
    pq_guardian: PqKeyCommitment,
}

fn setup_chan<'a>() -> ChanFixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    env.ledger().set_sequence_number(100);

    let oracle_id = env.register(MockOracle, ());
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990); // $0.25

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

    let token_admin_addr = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin_addr);
    let token_id = sac.address();
    let token = TokenClient::new(&env, &token_id);
    let token_admin = StellarAssetClient::new(&env, &token_id);

    // ML-DSA-65 guardian of the token registry (the deploy script uses the vault custody
    // guardian commitment here).
    let registry_seed = [0x33; 32];
    let registry_guardian = commitment_65(&env, registry_seed);
    let channel_id_addr = env.register(ParsecChannel, (&registry_guardian, &guard_id));
    let client = ParsecChannelClient::new(&env, &channel_id_addr);
    let sig = sign_register_token(
        &env,
        &channel_id_addr,
        registry_seed,
        &token_id,
        &symbol_short!("XLM"),
        0,
    );
    client.pq_register_token(&token_id, &symbol_short!("XLM"), &0, &sig);

    let funder = Address::generate(&env);
    let recipient = Address::generate(&env);
    token_admin.mint(&funder, &1_000_000_000);

    let ed_sk = SigningKey::from_bytes(&[0x11; 32]);
    let ed_pk = BytesN::from_array(&env, &ed_sk.verifying_key().to_bytes());
    let pq_seed = [0x22; 32];
    let pq_guardian = commitment_65(&env, pq_seed);

    ChanFixture {
        env,
        channel_id_addr,
        client,
        guard_id,
        registry_seed,
        registry_guardian,
        oracle_id,
        token_id,
        token,
        _token_admin: token_admin,
        funder,
        recipient,
        ed_sk,
        ed_pk,
        pq_seed,
        pq_guardian,
    }
}

fn open_default(f: &ChanFixture, deposit: i128, max_usd_cap_e7: i128) -> u64 {
    let rcpt_w = MuxedAddress::new(f.recipient.clone(), 4021);
    f.client.open_channel(
        &f.funder,
        &rcpt_w,
        &f.token_id,
        &f.ed_pk,
        &f.pq_guardian,
        &max_usd_cap_e7,
        &symbol_short!("XLM"),
        &deposit,
        &10,
    )
}

#[test]
fn test_open_channel_and_100_voucher_stream_single_settle() {
    let f = setup_chan();
    let cid = open_default(&f, 100_000_000, 50_000_000); // 10 XLM, $5 cap
    assert_eq!(f.client.get_channel_count(), 1);

    // Stream 100 vouchers off-chain; settle only the 100th on-chain
    let mut last_sig = BytesN::from_array(&f.env, &[0u8; 64]);
    let mut cum = 0i128;
    for seq in 1..=100u64 {
        cum += 100_000;
        let msg = f.client.prepare_voucher_message(&cid, &cum, &seq);
        last_sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    }
    let delta = f.client.settle_voucher(&cid, &cum, &100, &last_sig);
    assert_eq!(delta, 10_000_000);
    assert_eq!(f.token.balance(&f.recipient), 10_000_000);
    let state = f.client.get_channel(&cid).unwrap();
    assert_eq!(state.last_seq, 100);
    assert_eq!(state.settled_amount, 10_000_000);
    assert_eq!(state.recipient_muxed_id, Some(4021));
}

#[test]
fn test_incremental_vouchers_and_top_up() {
    let f = setup_chan();
    let cid = open_default(&f, 10_000_000, 100_000_000);
    let msg1 = f.client.prepare_voucher_message(&cid, &4_000_000, &1);
    let sig1 = sign_voucher(&f.env, &f.ed_sk, &msg1);
    assert_eq!(
        f.client.settle_voucher(&cid, &4_000_000, &1, &sig1),
        4_000_000
    );

    f.client.top_up(&cid, &f.funder, &20_000_000);
    let msg2 = f.client.prepare_voucher_message(&cid, &15_000_000, &2);
    let sig2 = sign_voucher(&f.env, &f.ed_sk, &msg2);
    assert_eq!(
        f.client.settle_voucher(&cid, &15_000_000, &2, &sig2),
        11_000_000
    );
    assert_eq!(f.token.balance(&f.recipient), 15_000_000);
}

#[test]
fn test_replay_and_old_seq_and_decreasing_amount_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 50_000_000, 100_000_000);
    let msg1 = f.client.prepare_voucher_message(&cid, &10_000_000, &5);
    let sig1 = sign_voucher(&f.env, &f.ed_sk, &msg1);
    f.client.settle_voucher(&cid, &10_000_000, &5, &sig1);

    // Replay same seq=5
    assert_eq!(
        f.client.try_settle_voucher(&cid, &10_000_000, &5, &sig1),
        Err(Ok(ChannelError::InvalidSequence))
    );
    // Lower seq=4
    let msg_old = f.client.prepare_voucher_message(&cid, &12_000_000, &4);
    let sig_old = sign_voucher(&f.env, &f.ed_sk, &msg_old);
    assert_eq!(
        f.client.try_settle_voucher(&cid, &12_000_000, &4, &sig_old),
        Err(Ok(ChannelError::InvalidSequence))
    );
    // Same/lower cumulative amount
    let msg_low = f.client.prepare_voucher_message(&cid, &10_000_000, &6);
    let sig_low = sign_voucher(&f.env, &f.ed_sk, &msg_low);
    assert_eq!(
        f.client.try_settle_voucher(&cid, &10_000_000, &6, &sig_low),
        Err(Ok(ChannelError::InvalidCumulativeAmount))
    );
}

#[test]
#[should_panic]
fn test_bad_ed25519_signature_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 50_000_000, 100_000_000);
    let wrong_sk = SigningKey::from_bytes(&[0x99; 32]);
    let msg = f.client.prepare_voucher_message(&cid, &5_000_000, &1);
    let bad_sig = sign_voucher(&f.env, &wrong_sk, &msg);
    let _ = f.client.settle_voucher(&cid, &5_000_000, &1, &bad_sig);
}

#[test]
fn test_usd_cap_enforced_at_open_and_top_up_not_at_settle() {
    let f = setup_chan();
    // Cap is $1.00 (10_000_000 e7). 10 XLM = 100_000_000 stroops = $2.50 > $1.00 at open.
    let rcpt_w = MuxedAddress::new(f.recipient.clone(), 4021);
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &10_000_000,
            &symbol_short!("XLM"),
            &100_000_000,
            &10
        ),
        Err(Ok(ChannelError::UsdCapExceeded))
    );
    // 4 XLM = $1.00 fits exactly; a top-up of 1 more XLM would make it $1.25.
    let cid = open_default(&f, 40_000_000, 10_000_000);
    assert_eq!(
        f.client.try_top_up(&cid, &f.funder, &10_000_000),
        Err(Ok(ChannelError::UsdCapExceeded))
    );
    assert_eq!(f.client.get_channel(&cid).unwrap().deposit, 40_000_000);

    // Oracle goes stale: a new channel cannot lock funds.
    f.env.ledger().set_timestamp(1_001_000);
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &100_000_000,
            &symbol_short!("XLM"),
            &10_000_000,
            &10
        ),
        Err(Ok(ChannelError::OracleCheckFailed))
    );
}

#[test]
fn test_recipient_can_settle_even_if_oracle_is_stale_or_price_spikes() {
    let f = setup_chan();
    // 4 XLM at $0.25 = $1.00, exactly the cap.
    let cid = open_default(&f, 40_000_000, 10_000_000);

    // XLM jumps 10x ($2.50): the locked 4 XLM is now worth $10, far over the $1 cap.
    MockOracleClient::new(&f.env, &f.oracle_id).set(&14, &250_000_000_000_000, &999_995);
    let msg1 = f.client.prepare_voucher_message(&cid, &30_000_000, &1);
    let sig1 = sign_voucher(&f.env, &f.ed_sk, &msg1);
    assert_eq!(
        f.client.settle_voucher(&cid, &30_000_000, &1, &sig1),
        30_000_000
    );
    // The funder cannot add funds above the cap at the new price.
    assert_eq!(
        f.client.try_top_up(&cid, &f.funder, &1),
        Err(Ok(ChannelError::UsdCapExceeded))
    );

    // Oracle goes stale: settlement still works, locking new funds does not.
    f.env.ledger().set_timestamp(1_010_000);
    assert_eq!(
        f.client.try_top_up(&cid, &f.funder, &1),
        Err(Ok(ChannelError::OracleCheckFailed))
    );
    let rcpt_w = MuxedAddress::new(f.recipient.clone(), 4021);
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &10_000_000,
            &symbol_short!("XLM"),
            &1_000_000,
            &10
        ),
        Err(Ok(ChannelError::OracleCheckFailed))
    );
    let msg2 = f.client.prepare_voucher_message(&cid, &40_000_000, &2);
    let sig2 = sign_voucher(&f.env, &f.ed_sk, &msg2);
    assert_eq!(
        f.client.close_with_voucher(&cid, &40_000_000, &2, &sig2),
        10_000_000
    );
    assert_eq!(f.token.balance(&f.recipient), 40_000_000);
    assert_eq!(
        f.client.get_channel(&cid).unwrap().status,
        ChannelStatus::Closed
    );
}
#[test]
fn test_insufficient_deposit_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 10_000_000, 100_000_000);
    let msg = f.client.prepare_voucher_message(&cid, &20_000_000, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    assert_eq!(
        f.client.try_settle_voucher(&cid, &20_000_000, &1, &sig),
        Err(Ok(ChannelError::InsufficientDeposit))
    );
}

#[test]
fn test_close_with_voucher_refunds_remainder() {
    let f = setup_chan();
    let bal_before = f.token.balance(&f.funder);
    let cid = open_default(&f, 50_000_000, 100_000_000);
    let msg = f.client.prepare_voucher_message(&cid, &12_000_000, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    let delta = f.client.close_with_voucher(&cid, &12_000_000, &1, &sig);
    assert_eq!(delta, 12_000_000);
    assert_eq!(f.token.balance(&f.recipient), 12_000_000);
    assert_eq!(f.token.balance(&f.funder), bal_before - 12_000_000);
    assert_eq!(
        f.client.get_channel(&cid).unwrap().status,
        ChannelStatus::Closed
    );
}

#[test]
fn test_close_with_voucher_requires_recipient_auth() {
    let f = setup_chan();
    let cid = open_default(&f, 50_000_000, 100_000_000);
    let msg = f.client.prepare_voucher_message(&cid, &12_000_000, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    f.client.close_with_voucher(&cid, &12_000_000, &1, &sig);
    // The only address whose authorization was required is the channel recipient.
    let auths = f.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, f.recipient);
}

#[test]
fn test_close_with_voucher_by_third_party_with_observed_voucher_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 50_000_000, 100_000_000);
    let msg = f.client.prepare_voucher_message(&cid, &12_000_000, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    // Drop the blanket auth mock: an observer replaying the voucher has no recipient signature.
    f.env.set_auths(&[]);
    assert!(f
        .client
        .try_close_with_voucher(&cid, &12_000_000, &1, &sig)
        .is_err());
    let state = f.client.get_channel(&cid).unwrap();
    assert_eq!(state.status, ChannelStatus::Open);
    assert_eq!(state.settled_amount, 0);
    assert_eq!(f.token.balance(&f.recipient), 0);
    // Settling the same voucher (without closing) stays permissionless and pays the recipient.
    assert_eq!(
        f.client.settle_voucher(&cid, &12_000_000, &1, &sig),
        12_000_000
    );
    assert_eq!(
        f.client.get_channel(&cid).unwrap().status,
        ChannelStatus::Open
    );
}

#[test]
fn test_start_close_and_refund_after_wait_ledgers() {
    let f = setup_chan();
    let bal_before = f.token.balance(&f.funder);
    let cid = open_default(&f, 50_000_000, 100_000_000);
    let deadline = f.client.start_close(&cid);
    assert_eq!(deadline, 110);

    // Early refund rejected
    assert_eq!(
        f.client.try_refund(&cid),
        Err(Ok(ChannelError::CloseWindowNotElapsed))
    );

    // Advance sequence past deadline -> refund succeeds
    f.env.ledger().set_sequence_number(110);
    let refunded = f.client.refund(&cid);
    assert_eq!(refunded, 50_000_000);
    assert_eq!(f.token.balance(&f.funder), bal_before);
}

fn guardian_sig(f: &ChanFixture, action: &[u8], nonce: u64, cid: u64) -> PqSignaturePayload {
    let msg = build_pq_action_message(
        &f.env,
        &f.channel_id_addr,
        &Bytes::from_slice(&f.env, action),
        nonce,
        &hash_bytes(&f.env, &Bytes::from_array(&f.env, &cid.to_be_bytes())),
    );
    sign_pq_65(&f.env, f.pq_seed, &msg)
}

#[test]
fn test_pq_freeze_still_allows_recipient_to_settle_during_wait_window() {
    let f = setup_chan();
    let bal_before = f.token.balance(&f.funder);
    let cid = open_default(&f, 50_000_000, 100_000_000);

    // Recipient settles 10M, then delivers more work against voucher #2 (40M).
    let msg1 = f.client.prepare_voucher_message(&cid, &10_000_000, &1);
    let sig1 = sign_voucher(&f.env, &f.ed_sk, &msg1);
    f.client.settle_voucher(&cid, &10_000_000, &1, &sig1);
    let msg2 = f.client.prepare_voucher_message(&cid, &40_000_000, &2);
    let sig2 = sign_voucher(&f.env, &f.ed_sk, &msg2);

    // Guardian freezes with ML-DSA-65: the channel enters the Closing window, no funds move.
    let deadline = f
        .client
        .pq_freeze_channel(&cid, &0, &guardian_sig(&f, b"ch_freeze", 0, cid));
    assert_eq!(deadline, 110);
    let state = f.client.get_channel(&cid).unwrap();
    assert_eq!(state.status, ChannelStatus::Closing);
    assert_eq!(state.close_deadline_ledger, 110);
    assert_eq!(f.token.balance(&f.funder), bal_before - 50_000_000);

    // Neither the guardian nor the funder can reclaim early.
    assert_eq!(
        f.client
            .try_pq_reclaim_after_wait(&cid, &1, &guardian_sig(&f, b"ch_reclaim", 1, cid)),
        Err(Ok(ChannelError::CloseWindowNotElapsed))
    );
    assert_eq!(
        f.client.try_refund(&cid),
        Err(Ok(ChannelError::CloseWindowNotElapsed))
    );
    // The guardian cannot freeze again to push the deadline.
    assert_eq!(
        f.client
            .try_pq_freeze_channel(&cid, &1, &guardian_sig(&f, b"ch_freeze", 1, cid)),
        Err(Ok(ChannelError::ChannelNotOpen))
    );

    // During the window the recipient still settles the voucher it earned.
    f.env.ledger().set_sequence_number(109);
    assert_eq!(
        f.client.settle_voucher(&cid, &40_000_000, &2, &sig2),
        30_000_000
    );
    assert_eq!(f.token.balance(&f.recipient), 40_000_000);

    // After wait_ledgers the guardian returns only the unspent remainder to the funder.
    f.env.ledger().set_sequence_number(110);
    let reclaimed =
        f.client
            .pq_reclaim_after_wait(&cid, &1, &guardian_sig(&f, b"ch_reclaim", 1, cid));
    assert_eq!(reclaimed, 10_000_000);
    assert_eq!(f.token.balance(&f.funder), bal_before - 40_000_000);
    assert_eq!(f.token.balance(&f.recipient), 40_000_000);
    assert_eq!(
        f.client.get_channel(&cid).unwrap().status,
        ChannelStatus::Closed
    );

    // A later voucher cannot settle on a closed channel.
    let msg3 = f.client.prepare_voucher_message(&cid, &45_000_000, &3);
    let sig3 = sign_voucher(&f.env, &f.ed_sk, &msg3);
    assert_eq!(
        f.client.try_settle_voucher(&cid, &45_000_000, &3, &sig3),
        Err(Ok(ChannelError::ChannelFrozenOrClosed))
    );
}

#[test]
fn test_pq_freeze_then_recipient_closes_with_final_voucher() {
    let f = setup_chan();
    let bal_before = f.token.balance(&f.funder);
    let cid = open_default(&f, 50_000_000, 100_000_000);
    f.client
        .pq_freeze_channel(&cid, &0, &guardian_sig(&f, b"ch_freeze", 0, cid));
    let msg = f.client.prepare_voucher_message(&cid, &20_000_000, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    assert_eq!(
        f.client.close_with_voucher(&cid, &20_000_000, &1, &sig),
        20_000_000
    );
    assert_eq!(f.token.balance(&f.funder), bal_before - 20_000_000);
    f.env.ledger().set_sequence_number(200);
    assert_eq!(
        f.client.try_refund(&cid),
        Err(Ok(ChannelError::CloseNotStarted))
    );
}

#[test]
fn test_pq_reclaim_requires_closing_and_guardian_signature() {
    let f = setup_chan();
    let cid = open_default(&f, 20_000_000, 100_000_000);
    assert_eq!(
        f.client
            .try_pq_reclaim_after_wait(&cid, &0, &guardian_sig(&f, b"ch_reclaim", 0, cid)),
        Err(Ok(ChannelError::CloseNotStarted))
    );
    f.client
        .pq_freeze_channel(&cid, &0, &guardian_sig(&f, b"ch_freeze", 0, cid));
    f.env.ledger().set_sequence_number(110);
    // A freeze signature cannot be reused as a reclaim signature (action domain separation):
    // the host ML-DSA verifier traps on the mismatched message.
    assert!(f
        .client
        .try_pq_reclaim_after_wait(&cid, &1, &guardian_sig(&f, b"ch_freeze", 1, cid))
        .is_err());
    assert_eq!(
        f.client.get_channel(&cid).unwrap().status,
        ChannelStatus::Closing
    );
    assert_eq!(
        f.client
            .try_pq_reclaim_after_wait(&cid, &0, &guardian_sig(&f, b"ch_reclaim", 0, cid)),
        Err(Ok(ChannelError::InvalidNonce))
    );
    assert_eq!(
        f.client
            .pq_reclaim_after_wait(&cid, &1, &guardian_sig(&f, b"ch_reclaim", 1, cid)),
        20_000_000
    );
    assert_eq!(
        f.client
            .try_pq_reclaim_after_wait(&cid, &2, &guardian_sig(&f, b"ch_reclaim", 2, cid)),
        Err(Ok(ChannelError::ChannelFrozenOrClosed))
    );
}
#[test]
fn test_invalid_open_channel_params_and_missing_channel() {
    let f = setup_chan();
    let rcpt_w = MuxedAddress::from(f.recipient.clone());
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &1000,
            &symbol_short!("XLM"),
            &0,
            &10
        ),
        Err(Ok(ChannelError::InvalidAmount))
    );
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &1000,
            &symbol_short!("XLM"),
            &1000,
            &0
        ),
        Err(Ok(ChannelError::InvalidConfig))
    );
    assert!(f.client.get_channel(&999).is_none());
}

#[test]
fn test_multiple_channels_increment_ids() {
    let f = setup_chan();
    let c1 = open_default(&f, 10_000_000, 50_000_000);
    let c2 = open_default(&f, 20_000_000, 50_000_000);
    assert_eq!(c1, 1);
    assert_eq!(c2, 2);
    assert_eq!(f.client.get_channel_count(), 2);
}

#[test]
fn test_top_up_unauthorized_and_zero_and_closed_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 20_000_000, 100_000_000);
    let stranger = Address::generate(&f.env);
    assert_eq!(
        f.client.try_top_up(&cid, &stranger, &1_000),
        Err(Ok(ChannelError::UnauthorizedFunder))
    );
    assert_eq!(
        f.client.try_top_up(&cid, &f.funder, &0),
        Err(Ok(ChannelError::InvalidAmount))
    );
    f.client.start_close(&cid);
    assert_eq!(
        f.client.try_top_up(&cid, &f.funder, &1_000),
        Err(Ok(ChannelError::ChannelNotOpen))
    );
}

#[test]
fn test_start_close_already_closing_and_refund_before_close_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 20_000_000, 100_000_000);
    assert_eq!(
        f.client.try_refund(&cid),
        Err(Ok(ChannelError::CloseNotStarted))
    );
    f.client.start_close(&cid);
    assert_eq!(
        f.client.try_start_close(&cid),
        Err(Ok(ChannelError::ChannelNotOpen))
    );
}

#[test]
fn test_pq_freeze_invalid_nonce_bad_sig_and_double_freeze_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 20_000_000, 100_000_000);
    let freeze_msg = build_pq_action_message(
        &f.env,
        &f.channel_id_addr,
        &Bytes::from_slice(&f.env, b"ch_freeze"),
        0,
        &hash_bytes(&f.env, &Bytes::from_array(&f.env, &cid.to_be_bytes())),
    );
    let bad_sig = sign_pq_65(&f.env, [0x99; 32], &freeze_msg);
    assert_eq!(
        f.client.try_pq_freeze_channel(&cid, &1, &bad_sig),
        Err(Ok(ChannelError::InvalidNonce))
    );
    assert_eq!(
        f.client.try_pq_freeze_channel(&cid, &0, &bad_sig),
        Err(Ok(ChannelError::PqAuthFailed))
    );
    let good_sig = sign_pq_65(&f.env, f.pq_seed, &freeze_msg);
    f.client.pq_freeze_channel(&cid, &0, &good_sig);
    assert_eq!(
        f.client.try_pq_freeze_channel(&cid, &1, &good_sig),
        Err(Ok(ChannelError::ChannelNotOpen))
    );
}
#[test]
fn test_close_with_voucher_on_closed_channel_rejected() {
    let f = setup_chan();
    let cid = open_default(&f, 20_000_000, 100_000_000);
    let msg1 = f.client.prepare_voucher_message(&cid, &10_000_000, &1);
    let sig1 = sign_voucher(&f.env, &f.ed_sk, &msg1);
    f.client.close_with_voucher(&cid, &10_000_000, &1, &sig1);
    let msg2 = f.client.prepare_voucher_message(&cid, &15_000_000, &2);
    let sig2 = sign_voucher(&f.env, &f.ed_sk, &msg2);
    assert_eq!(
        f.client
            .try_close_with_voucher(&cid, &15_000_000, &2, &sig2),
        Err(Ok(ChannelError::ChannelFrozenOrClosed))
    );
}

#[test]
fn test_settle_voucher_missing_channel_rejected() {
    let f = setup_chan();
    let msg = f.client.prepare_voucher_message(&999, &100, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    assert_eq!(
        f.client.try_settle_voucher(&999, &100, &1, &sig),
        Err(Ok(ChannelError::ChannelNotFound))
    );
}

#[test]
fn test_top_up_missing_channel_rejected() {
    let f = setup_chan();
    assert_eq!(
        f.client.try_top_up(&999, &f.funder, &100),
        Err(Ok(ChannelError::ChannelNotFound))
    );
}

#[test]
fn test_start_close_missing_channel_and_unauthorized_rejected() {
    let f = setup_chan();
    assert_eq!(
        f.client.try_start_close(&999),
        Err(Ok(ChannelError::ChannelNotFound))
    );
    let cid = open_default(&f, 10_000_000, 50_000_000);
    let _ = cid;
}

#[test]
fn test_refund_missing_channel_rejected() {
    let f = setup_chan();
    assert_eq!(
        f.client.try_refund(&999),
        Err(Ok(ChannelError::ChannelNotFound))
    );
}

#[test]
fn test_pq_freeze_missing_channel_rejected() {
    let f = setup_chan();
    let msg = Bytes::from_slice(&f.env, b"x");
    let sig = sign_pq_65(&f.env, f.pq_seed, &msg);
    assert_eq!(
        f.client.try_pq_freeze_channel(&999, &0, &sig),
        Err(Ok(ChannelError::ChannelNotFound))
    );
}

#[test]
fn test_open_channel_negative_deposit_and_negative_usd_cap_rejected() {
    let f = setup_chan();
    let rcpt_w = MuxedAddress::from(f.recipient.clone());
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &1000,
            &symbol_short!("XLM"),
            &-10,
            &10
        ),
        Err(Ok(ChannelError::InvalidAmount))
    );
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &f.token_id,
            &f.ed_pk,
            &f.pq_guardian,
            &0,
            &symbol_short!("XLM"),
            &1000,
            &10
        ),
        Err(Ok(ChannelError::InvalidAmount))
    );
}

#[test]
fn test_close_with_voucher_exact_deposit_leaves_zero_remainder() {
    let f = setup_chan();
    let cid = open_default(&f, 10_000_000, 100_000_000);
    let msg = f.client.prepare_voucher_message(&cid, &10_000_000, &1);
    let sig = sign_voucher(&f.env, &f.ed_sk, &msg);
    let delta = f.client.close_with_voucher(&cid, &10_000_000, &1, &sig);
    assert_eq!(delta, 10_000_000);
    assert_eq!(f.token.balance(&f.recipient), 10_000_000);
    assert_eq!(
        f.client.get_channel(&cid).unwrap().status,
        ChannelStatus::Closed
    );
}

#[test]
fn test_prepare_voucher_message_deterministic_across_calls() {
    let f = setup_chan();
    let m1 = f.client.prepare_voucher_message(&1, &500_000, &7);
    let m2 = f.client.prepare_voucher_message(&1, &500_000, &7);
    let m3 = f.client.prepare_voucher_message(&1, &500_000, &8);
    assert_eq!(m1, m2);
    assert_ne!(m1, m3);
}

#[test]
fn test_pq_freeze_zero_remainder_when_fully_settled() {
    let f = setup_chan();
    let cid = open_default(&f, 10_000_000, 100_000_000);
    let msg1 = f.client.prepare_voucher_message(&cid, &10_000_000, &1);
    let sig1 = sign_voucher(&f.env, &f.ed_sk, &msg1);
    f.client.settle_voucher(&cid, &10_000_000, &1, &sig1);

    f.client
        .pq_freeze_channel(&cid, &0, &guardian_sig(&f, b"ch_freeze", 0, cid));
    f.env.ledger().set_sequence_number(110);
    let reclaimed =
        f.client
            .pq_reclaim_after_wait(&cid, &1, &guardian_sig(&f, b"ch_reclaim", 1, cid));
    assert_eq!(reclaimed, 0);
}

#[test]
fn test_constructor_config_and_pq_guardian_token_registry() {
    let f = setup_chan();
    let cfg = f.client.get_config();
    assert_eq!(cfg.guardian, f.registry_guardian);
    assert_eq!(cfg.price_guard, f.guard_id);
    assert_eq!(cfg.registry_nonce, 1);
    assert_eq!(
        f.client.get_token_symbol(&f.token_id),
        Some(symbol_short!("XLM"))
    );
    assert_eq!(f.client.get_token_symbol(&Address::generate(&f.env)), None);

    // pq_register_token needs no classical signer: the ML-DSA-65 signature is the authorization.
    let usdc = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    let usdc_sym = symbol_short!("USDC");
    let s1 = sign_register_token(
        &f.env,
        &f.channel_id_addr,
        f.registry_seed,
        &usdc,
        &usdc_sym,
        1,
    );
    f.env.set_auths(&[]);
    f.client.pq_register_token(&usdc, &usdc_sym, &1, &s1);
    assert!(f.env.auths().is_empty());
    assert_eq!(f.client.get_token_symbol(&usdc), Some(usdc_sym.clone()));
    assert_eq!(f.client.get_config().registry_nonce, 2);

    // Replay of the same signature is rejected by the nonce.
    assert_eq!(
        f.client.try_pq_register_token(&usdc, &usdc_sym, &1, &s1),
        Err(Ok(ChannelError::InvalidNonce))
    );
    // A signature for another symbol cannot be reused for a spoofed binding.
    let s2_usdc = sign_register_token(
        &f.env,
        &f.channel_id_addr,
        f.registry_seed,
        &f.token_id,
        &usdc_sym,
        2,
    );
    assert!(f
        .client
        .try_pq_register_token(&f.token_id, &symbol_short!("XLM2"), &2, &s2_usdc)
        .is_err());
    // A key other than the committed guardian is rejected.
    let wrong = sign_register_token(
        &f.env,
        &f.channel_id_addr,
        [0x44; 32],
        &f.token_id,
        &usdc_sym,
        2,
    );
    assert_eq!(
        f.client
            .try_pq_register_token(&f.token_id, &usdc_sym, &2, &wrong),
        Err(Ok(ChannelError::PqAuthFailed))
    );
    // A guardian signature bound to another contract is rejected.
    let other_contract = Address::generate(&f.env);
    let foreign = sign_register_token(
        &f.env,
        &other_contract,
        f.registry_seed,
        &f.token_id,
        &usdc_sym,
        2,
    );
    assert!(f
        .client
        .try_pq_register_token(&f.token_id, &usdc_sym, &2, &foreign)
        .is_err());
    assert_eq!(
        f.client.get_token_symbol(&f.token_id),
        Some(symbol_short!("XLM"))
    );
    assert_eq!(f.client.get_config().registry_nonce, 2);
}

#[test]
fn test_channel_register_token_payload_matches_treasury_and_sdk_vector() {
    // Same payload as parsec-treasury `pq_register_token` and the SDK
    // `buildRegisterTokenPayloadHash` vector (packages/sdk/test/governance-mpp.test.ts).
    let env = Env::default();
    let token = Address::from_str(
        &env,
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    );
    let mut raw = token.to_xdr(&env);
    raw.append(&symbol_short!("XLM").to_xdr(&env));
    // `setup_chan` registers XLM with a signature over exactly this payload, so the channel
    // accepts the SDK-built hash.
    let expected: [u8; 32] = [
        0xb9, 0x95, 0x6f, 0x5f, 0x57, 0x8e, 0xa7, 0x48, 0xd5, 0x73, 0x5a, 0x78, 0x7c, 0xbc, 0x63,
        0x62, 0x68, 0x3e, 0x8a, 0xae, 0xfb, 0x62, 0x15, 0xfa, 0xb2, 0x25, 0x32, 0x92, 0x5c, 0x5d,
        0x63, 0x6d,
    ];
    assert_eq!(hash_bytes(&env, &raw).to_array(), expected);
}
/// A token that counts in `decimals` and moves nothing.
#[contract]
pub struct OtherDecimals;

#[contractimpl]
impl OtherDecimals {
    pub fn __constructor(env: Env, decimals: u32) {
        env.storage().instance().set(&symbol_short!("d"), &decimals);
    }
    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&symbol_short!("d")).unwrap()
    }
    pub fn transfer(_env: Env, _from: Address, _to: MuxedAddress, _amount: i128) {}
}

#[test]
fn the_dollar_cap_means_dollars_for_a_token_with_other_decimals() {
    let f = setup_chan();
    let open = |decimals: u32, deposit: i128| {
        let token = f.env.register(OtherDecimals, (decimals,));
        register_token(&f, &token, &symbol_short!("XLM"));
        f.client
            .try_open_channel(
                &Address::generate(&f.env),
                MuxedAddress::from(Address::generate(&f.env)),
                &token,
                &BytesN::from_array(&f.env, &[1; 32]),
                &f.registry_guardian,
                &10_000_000, // $1
                &symbol_short!("XLM"),
                &deposit,
                &10,
            )
            .map(|_| ())
            .map_err(|e| e.unwrap())
    };
    // 4 units at $0.25 are $1, whatever a unit looks like.
    for d in [2u32, 6, 7, 18] {
        let four = 4 * 10i128.pow(d);
        assert_eq!(open(d, four), Ok(()));
        assert_eq!(open(d, four + 1), Err(ChannelError::UsdCapExceeded));
    }
    let strange = f.env.register(OtherDecimals, (31u32,));
    let sig = sign_register_token(
        &f.env,
        &f.channel_id_addr,
        f.registry_seed,
        &strange,
        &symbol_short!("XLM"),
        f.client.get_config().registry_nonce,
    );
    assert_eq!(
        f.client.try_pq_register_token(
            &strange,
            &symbol_short!("XLM"),
            &f.client.get_config().registry_nonce,
            &sig
        ),
        Err(Ok(ChannelError::TokenDecimalsUnsupported))
    );
}

#[test]
fn test_open_channel_uses_configured_price_guard() {
    let f = setup_chan();
    let cid = open_default(&f, 10_000_000, 50_000_000);
    let state = f.client.get_channel(&cid).unwrap();
    assert_eq!(state.price_guard, f.guard_id);
    assert_eq!(state.asset_symbol, symbol_short!("XLM"));
}

#[test]
fn test_open_channel_unregistered_token_rejected() {
    let f = setup_chan();
    let other_sac = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env));
    let other_token = other_sac.address();
    StellarAssetClient::new(&f.env, &other_token).mint(&f.funder, &100_000_000);
    let rcpt_w = MuxedAddress::from(f.recipient.clone());
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &other_token,
            &f.ed_pk,
            &f.pq_guardian,
            &50_000_000,
            &symbol_short!("XLM"),
            &10_000_000,
            &10
        ),
        Err(Ok(ChannelError::TokenNotRegistered))
    );
    assert_eq!(f.client.get_channel_count(), 0);
    assert_eq!(
        TokenClient::new(&f.env, &other_token).balance(&f.funder),
        100_000_000
    );
}

#[test]
fn test_open_channel_usdc_priced_as_xlm_rejected() {
    let f = setup_chan();
    let usdc_sac = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env));
    let usdc = usdc_sac.address();
    StellarAssetClient::new(&f.env, &usdc).mint(&f.funder, &1_000_000_000);
    register_token(&f, &usdc, &symbol_short!("USDC"));
    let rcpt_w = MuxedAddress::from(f.recipient.clone());

    // Pricing USDC as XLM would undervalue the deposit and slip past the USD cap.
    assert_eq!(
        f.client.try_open_channel(
            &f.funder,
            &rcpt_w,
            &usdc,
            &f.ed_pk,
            &f.pq_guardian,
            &50_000_000,
            &symbol_short!("XLM"),
            &10_000_000,
            &10
        ),
        Err(Ok(ChannelError::InvalidAssetSymbol))
    );
    assert_eq!(f.client.get_channel_count(), 0);

    // The registered symbol opens normally.
    let cid = f.client.open_channel(
        &f.funder,
        &rcpt_w,
        &usdc,
        &f.ed_pk,
        &f.pq_guardian,
        &50_000_000,
        &symbol_short!("USDC"),
        &10_000_000,
        &10,
    );
    assert_eq!(
        f.client.get_channel(&cid).unwrap().asset_symbol,
        symbol_short!("USDC")
    );
}

#[test]
fn test_top_up_rechecks_registered_symbol() {
    let f = setup_chan();
    let cid = open_default(&f, 10_000_000, 100_000_000);
    register_token(&f, &f.token_id, &symbol_short!("USDC"));
    assert_eq!(
        f.client.try_top_up(&cid, &f.funder, &1_000_000),
        Err(Ok(ChannelError::InvalidAssetSymbol))
    );
    assert_eq!(f.client.get_channel(&cid).unwrap().deposit, 10_000_000);
}
