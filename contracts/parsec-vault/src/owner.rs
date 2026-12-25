//! Orders of the owner, each signed with ML-DSA and numbered.

use crate::{agents, events::*, money::*, state::*};
use parsec_types::{
    build_pq_action_message, bump_instance_ttl, hash_bytes, verify_pq_commitment_and_sig, Bucket,
    PqKeyCommitment, PqSignaturePayload,
};
use soroban_sdk::{
    auth::Context, crypto::Hash, token, xdr::ToXdr, Address, Bytes, BytesN, ContractExecutable,
    Env, MuxedAddress, TryFromVal, Val, Vec,
};

pub fn verify_and_advance_pq_nonce(
    env: &Env,
    action_tag: &[u8],
    nonce: u64,
    payload_hash: &BytesN<32>,
    pq_sig: &PqSignaturePayload,
) -> Result<(), TreasuryError> {
    let current_nonce: u64 = env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0);
    if nonce != current_nonce {
        return Err(TreasuryError::InvalidNonce);
    }

    let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
    let tag_bytes = Bytes::from_slice(env, action_tag);
    let msg = build_pq_action_message(
        env,
        &env.current_contract_address(),
        &tag_bytes,
        nonce,
        payload_hash,
    );
    verify_pq_commitment_and_sig(env, &guardian, &msg, pq_sig)
        .map_err(|_| TreasuryError::PqAuthFailed)?;

    let next_nonce = current_nonce
        .checked_add(1)
        .ok_or(TreasuryError::ArithmeticOverflow)?;
    env.storage().instance().set(&DataKey::PqNonce, &next_nonce);
    bump_instance_ttl(env);
    Ok(())
}

/// Takes `amount` out of one bucket. The tax reserve opens at its own time.
pub fn withdraw(
    env: &Env,
    to: MuxedAddress,
    token: Address,
    bucket: Bucket,
    amount: i128,
    nonce: u64,
    pq_sig: &PqSignaturePayload,
) -> Result<(), TreasuryError> {
    if amount <= 0 {
        return Err(TreasuryError::InvalidAmount);
    }
    if bucket == Bucket::TaxReserve {
        let unlock_ts: u64 = env
            .storage()
            .instance()
            .get(&DataKey::TaxUnlockTimestamp)
            .unwrap_or(0);
        if env.ledger().timestamp() < unlock_ts {
            return Err(TreasuryError::TaxReserveLocked);
        }
    }

    let mut raw = to.clone().to_xdr(env);
    raw.append(&token.clone().to_xdr(env));
    raw.append(&bucket.to_xdr(env));
    raw.append(&Bytes::from_array(env, &amount.to_be_bytes()));
    verify_and_advance_pq_nonce(env, b"withdraw", nonce, &hash_bytes(env, &raw), pq_sig)?;

    take_out(env, bucket, &token, amount)?;
    token::Client::new(env, &token).transfer(&env.current_contract_address(), &to, &amount);
    Ok(())
}

pub fn revoke_agent(
    env: &Env,
    agent: &Address,
    nonce: u64,
    pq_sig: &PqSignaturePayload,
) -> Result<(), TreasuryError> {
    let payload_hash = hash_bytes(env, &agent.clone().to_xdr(env));
    verify_and_advance_pq_nonce(env, b"rev_agent", nonce, &payload_hash, pq_sig)?;
    agents::revoke_agent(env, agent)?;
    AgentRevokedEvent {
        agent: agent.clone(),
        nonce,
    }
    .publish(env);
    Ok(())
}

pub fn rotate_guardian(
    env: &Env,
    new_guardian: PqKeyCommitment,
    nonce: u64,
    pq_sig: &PqSignaturePayload,
) -> Result<(), TreasuryError> {
    let payload_hash = hash_bytes(env, &new_guardian.clone().to_xdr(env));
    verify_and_advance_pq_nonce(env, b"rot_guard", nonce, &payload_hash, pq_sig)?;
    env.storage()
        .instance()
        .set(&DataKey::Guardian, &new_guardian);
    GuardianRotatedEvent {
        new_pk_hash: new_guardian.pk_hash,
        nonce,
    }
    .publish(env);
    Ok(())
}

/// From here on the vault runs `pinned_wasm_hash` and no longer what its fleet points at.
pub fn detach_from_fleet(
    env: &Env,
    pinned_wasm_hash: BytesN<32>,
    nonce: u64,
    pq_sig: &PqSignaturePayload,
) -> Result<(), TreasuryError> {
    let payload_hash = hash_bytes(env, &Bytes::from_array(env, &pinned_wasm_hash.to_array()));
    verify_and_advance_pq_nonce(env, b"detach", nonce, &payload_hash, pq_sig)?;
    env.deployer()
        .update_current_contract(ContractExecutable::Wasm(pinned_wasm_hash));
    Ok(())
}

/// The ML-DSA path of `__check_auth`. It works during every kind of stop, and is still bound by the
/// bucket firewall ([`enforce_pq_bucket_firewall`]): before `tax_unlock_timestamp` it cannot
/// transfer or approve more than the unlocked buckets, and direct transfers are debited.
///
/// `None` when `signatures` is not an ML-DSA signature (a map) at all.
pub fn check_owner_auth(
    env: &Env,
    signature_payload: &Hash<32>,
    signatures: &Val,
    auth_contexts: &Vec<Context>,
) -> Option<Result<(), TreasuryError>> {
    soroban_sdk::Map::<Val, Val>::try_from_val(env, signatures).ok()?;
    let check = || {
        let pq_sig = PqSignaturePayload::try_from_val(env, signatures)
            .map_err(|_| TreasuryError::PqAuthFailed)?;
        let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
        let msg = Bytes::from_array(env, &signature_payload.to_array());
        verify_pq_commitment_and_sig(env, &guardian, &msg, &pq_sig)
            .map_err(|_| TreasuryError::PqAuthFailed)?;
        enforce_pq_bucket_firewall(env, auth_contexts)
    };
    Some(check())
}
