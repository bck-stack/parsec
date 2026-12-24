#![no_std]

//! One switch for every agent an owner runs, turned by one ML-DSA signature.
//!
//! Accounts follow the switch in two ways:
//! - a Parsec vault names it with `pq_set_fleet` (or in its constructor) and asks
//!   `is_lockdown_active` before each agent payment;
//! - a smart account built on OpenZeppelin's `stellar-accounts` attaches it as a policy to the
//!   rule its agent signs under, and the account then calls `enforce` on every use of that rule.
//!
//! The switch can only say no. It holds no funds, it cannot make an account pay, and an account
//! leaves it with its own owner's signature.

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes,
    verify_pq_commitment_and_sig, PqKeyCommitment, PqSignaturePayload,
};
use soroban_sdk::{
    auth::Context, contract, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, xdr::ToXdr, Address, Bytes, BytesN, Env, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Guardian,
    PqNonce,
    Frozen,
    /// The policy is attached to rule `u32` of this smart account.
    Attached(Address, u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwitchState {
    pub guardian: PqKeyCommitment,
    pub pq_nonce: u64,
    pub frozen: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwitchTurnedEvent {
    pub frozen: bool,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwitchKeyRotatedEvent {
    pub new_pk_hash: BytesN<32>,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyAttachedEvent {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyDetachedEvent {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub context_rule_id: u32,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum SwitchError {
    InvalidNonce = 1,
    PqAuthFailed = 2,
    ArithmeticOverflow = 3,
    /// The owner has frozen every account that follows this switch.
    Frozen = 4,
    /// This is the rule's only policy, and not every signer of the rule has signed.
    SignerMissing = 5,
    AlreadyAttached = 6,
    NotAttached = 7,
}

#[contract]
pub struct ParsecKillSwitch;

fn is_frozen(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Frozen)
        .unwrap_or(false)
}

fn verify_and_advance_nonce(
    env: &Env,
    action_tag: &[u8],
    nonce: u64,
    payload: &Bytes,
    pq_sig: &PqSignaturePayload,
) -> Result<(), SwitchError> {
    let storage = env.storage().instance();
    let current: u64 = storage.get(&DataKey::PqNonce).unwrap_or(0);
    if nonce != current {
        return Err(SwitchError::InvalidNonce);
    }
    let guardian: PqKeyCommitment = storage.get(&DataKey::Guardian).unwrap();
    let msg = build_pq_action_message(
        env,
        &env.current_contract_address(),
        &Bytes::from_slice(env, action_tag),
        nonce,
        &hash_bytes(env, payload),
    );
    verify_pq_commitment_and_sig(env, &guardian, &msg, pq_sig)
        .map_err(|_| SwitchError::PqAuthFailed)?;
    let next = current
        .checked_add(1)
        .ok_or(SwitchError::ArithmeticOverflow)?;
    storage.set(&DataKey::PqNonce, &next);
    bump_instance_ttl(env);
    Ok(())
}

fn turn(env: &Env, frozen: bool, nonce: u64) {
    env.storage().instance().set(&DataKey::Frozen, &frozen);
    SwitchTurnedEvent { frozen, nonce }.publish(env);
}

#[contractimpl]
impl ParsecKillSwitch {
    pub fn __constructor(env: Env, guardian: PqKeyCommitment) {
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::PqNonce, &0u64);
        env.storage().instance().set(&DataKey::Frozen, &false);
        bump_instance_ttl(&env);
    }

    /// Stops the agents of every account that follows this switch, in this ledger.
    pub fn pq_freeze_all(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let payload = Bytes::from_slice(&env, b"FREEZE_ALL");
        verify_and_advance_nonce(&env, b"freeze_all", nonce, &payload, &pq_sig)?;
        turn(&env, true, nonce);
        Ok(())
    }

    /// Lets them pay again, within the limits they had.
    pub fn pq_resume_all(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let payload = Bytes::from_slice(&env, b"RESUME_ALL");
        verify_and_advance_nonce(&env, b"resume_all", nonce, &payload, &pq_sig)?;
        turn(&env, false, nonce);
        Ok(())
    }

    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let payload = new_guardian.clone().to_xdr(&env);
        verify_and_advance_nonce(&env, b"rot_guard", nonce, &payload, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Guardian, &new_guardian);
        SwitchKeyRotatedEvent {
            new_pk_hash: new_guardian.pk_hash,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// What a Parsec vault asks before an agent pays. Keeps the switch itself alive while it is in
    /// use, because a vault that gets no answer stops.
    pub fn is_lockdown_active(env: Env) -> bool {
        bump_instance_ttl(&env);
        is_frozen(&env)
    }

    pub fn get_state(env: Env) -> SwitchState {
        let storage = env.storage().instance();
        SwitchState {
            guardian: storage.get(&DataKey::Guardian).unwrap(),
            pq_nonce: storage.get(&DataKey::PqNonce).unwrap_or(0),
            frozen: is_frozen(&env),
        }
    }
}

/// The switch as a policy of an OpenZeppelin smart account. Attaching it never changes who has to
/// sign. A rule without policies needs all of its signers, but once a rule has a policy, only its
/// policies decide. So as the only policy the switch asks for every signer itself, and next to
/// other policies (a threshold, a spending limit) it leaves that to them.
#[contractimpl]
impl Policy for ParsecKillSwitch {
    /// The switch needs no settings: pass void.
    type AccountParams = ();

    fn enforce(
        env: &Env,
        _context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if is_frozen(env) {
            panic_with_error!(env, SwitchError::Frozen);
        }
        if context_rule.policies.len() <= 1
            && (authenticated_signers.is_empty()
                || authenticated_signers.len() < context_rule.signers.len())
        {
            panic_with_error!(env, SwitchError::SignerMissing);
        }
        bump_instance_ttl(env);
    }

    fn install(env: &Env, _install_params: (), context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Attached(smart_account.clone(), context_rule.id);
        if env.storage().persistent().has(&key) {
            panic_with_error!(env, SwitchError::AlreadyAttached);
        }
        env.storage().persistent().set(&key, &true);
        bump_persistent_ttl(env, &key);
        PolicyAttachedEvent {
            smart_account,
            context_rule_id: context_rule.id,
        }
        .publish(env);
    }

    fn uninstall(env: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Attached(smart_account.clone(), context_rule.id);
        if !env.storage().persistent().has(&key) {
            panic_with_error!(env, SwitchError::NotAttached);
        }
        env.storage().persistent().remove(&key);
        PolicyDetachedEvent {
            smart_account,
            context_rule_id: context_rule.id,
        }
        .publish(env);
    }
}
