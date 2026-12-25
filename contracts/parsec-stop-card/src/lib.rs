#![no_std]

//! A piece of paper that stops a contract.
//!
//! The owner prints a card with a secret on it. The ledger holds only the SHA-256 of that secret.
//! Whoever holds the card can stop the one contract it was made for, and nothing else: the card
//! cannot pay, cannot change a setting and cannot start anything again. Showing the secret uses the
//! card up, so after a stop the owner opens again with a new card.
//!
//! Any contract can use the same deployment:
//! - it registers a card for its own address and asks `is_stopped(own address)` before it acts;
//! - a smart account built on OpenZeppelin's `stellar-accounts` attaches this contract as a policy
//!   to the rule its agent signs under.
//!
//! # The alarm
//!
//! Agents sign with Ed25519 or P-256, and a quantum computer breaks both. The first person to
//! manage that will not announce it, unless announcing it pays. This contract names two public keys
//! whose private key nobody has: their coordinates come from the hash of a public sentence. A valid
//! signature under one of them can only mean that the method is broken. Whoever brings one stops
//! everything that asks this contract, in that transaction, and gets the money that people sent
//! here as a reward. An owner whose own key is ML-DSA then makes a new card and goes on.
//!
//! There is no administrator, nobody holds a key that stops everybody, and the code cannot be
//! replaced.

use parsec_policy::{enough_signers, reaches_past_a_stop, signer_terms};
use parsec_types::{build_alarm_message, bump_instance_ttl, bump_persistent_ttl};
use soroban_sdk::{
    auth::Context, contract, contracterror, contractevent, contractimpl, contracttype,
    panic_with_error, token, Address, Bytes, BytesN, Env, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Card(Address),
    /// The policy is attached to rule `u32` of this smart account. Holds how many of the rule's
    /// signers have to sign; 0 means all of them.
    Attached(Address, u32),
    Alarm,
    /// Ledger of the last alarm.
    RaisedAt,
}

/// The two keys nobody has, and whether this is a drill.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AlarmTerms {
    pub ed25519: BytesN<32>,
    /// Uncompressed point.
    pub p256: BytesN<65>,
    /// A drill uses keys that everybody has, and falls quiet after this many ledgers. `None` in
    /// earnest: such an alarm stays.
    pub drill_ledgers: Option<u32>,
}

/// A signature over [`parsec_types::build_alarm_message`] that nobody should be able to make.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AlarmProof {
    Ed25519(BytesN<64>),
    P256(BytesN<64>),
}

/// The card as a policy: its hash, and how many of the rule's signers have to sign (`None`: all).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CardTerms {
    pub card_hash: BytesN<32>,
    pub min_signers: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Card {
    /// SHA-256 of the secret on the paper.
    pub hash: BytesN<32>,
    /// The ledger in which somebody used the card, if it was used.
    pub stopped_at: Option<u32>,
    /// An alarm stops every card that was there before it.
    pub made_at: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CardMadeEvent {
    #[topic]
    pub owner: Address,
    pub hash: BytesN<32>,
    /// The new card opens again what the old one stopped.
    pub reopened: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoppedEvent {
    #[topic]
    pub owner: Address,
}

/// Somebody signed with a key that nobody has.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AlarmRaisedEvent {
    #[topic]
    pub finder: Address,
    pub proof: AlarmProof,
    pub drill: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum CardError {
    /// No card was made for this address.
    NoCard = 1,
    WrongSecret = 2,
    /// Somebody used the card. Only the owner opens again, with a new card.
    Stopped = 3,
    NotStopped = 4,
    /// This secret has already been shown on the ledger.
    CardUsed = 5,
    /// Not every signer of the rule has signed.
    SignerMissing = 6,
    /// A signer under a guarded rule may not change the card, the account's rules or an allowance.
    NotUnderCard = 7,
    AlreadyAttached = 8,
    NotAttached = 9,
    AlarmAlreadyRaised = 10,
    /// A rule cannot ask for more signers than it has.
    TooManySigners = 11,
}

#[contract]
pub struct ParsecStopCard;

fn read(env: &Env, owner: &Address) -> Result<Card, CardError> {
    let key = DataKey::Card(owner.clone());
    let card = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(CardError::NoCard)?;
    bump_persistent_ttl(env, &key);
    bump_instance_ttl(env);
    Ok(card)
}

fn write(env: &Env, owner: &Address, card: &Card) {
    let key = DataKey::Card(owner.clone());
    env.storage().persistent().set(&key, card);
    bump_persistent_ttl(env, &key);
    bump_instance_ttl(env);
}

fn make(env: &Env, owner: Address, hash: BytesN<32>, reopened: bool) {
    write(
        env,
        &owner,
        &Card {
            hash: hash.clone(),
            stopped_at: None,
            made_at: env.ledger().sequence(),
        },
    );
    CardMadeEvent {
        owner,
        hash,
        reopened,
    }
    .publish(env);
}

fn alarm_raised_at(env: &Env) -> Option<u32> {
    let storage = env.storage().instance();
    let at: u32 = storage.get(&DataKey::RaisedAt)?;
    let terms: AlarmTerms = storage.get(&DataKey::Alarm).unwrap();
    let over = terms
        .drill_ledgers
        .is_some_and(|n| env.ledger().sequence() > at.saturating_add(n));
    (!over).then_some(at)
}

fn stopped(env: &Env, card: &Card) -> bool {
    card.stopped_at.is_some() || alarm_raised_at(env).is_some_and(|at| at >= card.made_at)
}

fn register(env: &Env, owner: Address, hash: BytesN<32>) -> Result<(), CardError> {
    match read(env, &owner) {
        Ok(card) if stopped(env, &card) => Err(CardError::Stopped),
        Ok(card) if card.hash == hash => Ok(()),
        _ => {
            make(env, owner, hash, false);
            Ok(())
        }
    }
}

#[contractimpl]
impl ParsecStopCard {
    pub fn __constructor(env: Env, alarm: AlarmTerms) {
        env.storage().instance().set(&DataKey::Alarm, &alarm);
        bump_instance_ttl(&env);
    }

    /// Shows that Ed25519 or P-256 is broken. Everybody who asks this contract is stopped from now
    /// on, and `finder` gets what this contract holds of `rewards`.
    pub fn raise_alarm(
        env: Env,
        proof: AlarmProof,
        finder: Address,
        rewards: Vec<Address>,
    ) -> Result<(), CardError> {
        if alarm_raised_at(&env).is_some() {
            return Err(CardError::AlarmAlreadyRaised);
        }
        let storage = env.storage().instance();
        let terms: AlarmTerms = storage.get(&DataKey::Alarm).unwrap();
        let me = env.current_contract_address();
        let msg = build_alarm_message(&env, &me, &finder);
        match &proof {
            AlarmProof::Ed25519(sig) => env.crypto().ed25519_verify(&terms.ed25519, &msg, sig),
            AlarmProof::P256(sig) => {
                env.crypto()
                    .secp256r1_verify(&terms.p256, &env.crypto().sha256(&msg), sig)
            }
        }
        storage.set(&DataKey::RaisedAt, &env.ledger().sequence());
        bump_instance_ttl(&env);
        AlarmRaisedEvent {
            finder: finder.clone(),
            proof,
            drill: terms.drill_ledgers.is_some(),
        }
        .publish(&env);
        for token in rewards.iter() {
            let client = token::Client::new(&env, &token);
            let held = client.balance(&me);
            if held > 0 {
                client.transfer(&me, &finder, &held);
            }
        }
        Ok(())
    }

    /// The ledger of the alarm that is on, if one is.
    pub fn alarm_raised_at(env: Env) -> Option<u32> {
        bump_instance_ttl(&env);
        alarm_raised_at(&env)
    }

    pub fn get_alarm_terms(env: Env) -> AlarmTerms {
        env.storage().instance().get(&DataKey::Alarm).unwrap()
    }

    /// Makes a card for `owner`, or replaces one that was lost: the old paper stops working.
    pub fn register(env: Env, owner: Address, card_hash: BytesN<32>) -> Result<(), CardError> {
        owner.require_auth();
        register(&env, owner, card_hash)
    }

    /// Stops `owner`. Anybody who knows the secret can call this, from any account.
    pub fn stop(env: Env, owner: Address, secret: BytesN<32>) -> Result<(), CardError> {
        let mut card = read(&env, &owner)?;
        if card.stopped_at.is_some() {
            return Err(CardError::Stopped);
        }
        let shown: BytesN<32> = env.crypto().sha256(&Bytes::from(secret)).into();
        if shown != card.hash {
            return Err(CardError::WrongSecret);
        }
        card.stopped_at = Some(env.ledger().sequence());
        write(&env, &owner, &card);
        StoppedEvent { owner }.publish(&env);
        Ok(())
    }

    /// Opens again after a stop or an alarm. Takes the owner and a new card, because everybody has
    /// seen the old secret. After an alarm this is the owner's own decision to go on: an owner whose
    /// key is of the broken kind should not rely on it.
    pub fn reopen(env: Env, owner: Address, new_card_hash: BytesN<32>) -> Result<(), CardError> {
        owner.require_auth();
        let card = read(&env, &owner)?;
        if !stopped(&env, &card) {
            return Err(CardError::NotStopped);
        }
        if card.hash == new_card_hash {
            return Err(CardError::CardUsed);
        }
        make(&env, owner, new_card_hash, true);
        Ok(())
    }

    /// The one question to ask before acting. An address without a card gets an error instead of an
    /// answer, so a contract that forgot to make its card finds out at once.
    pub fn is_stopped(env: Env, owner: Address) -> Result<bool, CardError> {
        let card = read(&env, &owner)?;
        Ok(stopped(&env, &card))
    }

    pub fn get_card(env: Env, owner: Address) -> Option<Card> {
        read(&env, &owner).ok()
    }
}

/// The card as a policy of an OpenZeppelin smart account, for the rule its agent signs under. The
/// owner keeps another rule without this policy, and opens the account again under that one.
#[contractimpl]
impl Policy for ParsecStopCard {
    type AccountParams = CardTerms;

    fn enforce(
        env: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        match read(env, &smart_account) {
            Ok(card) if !stopped(env, &card) => {}
            Ok(_) => panic_with_error!(env, CardError::Stopped),
            Err(e) => panic_with_error!(env, e),
        }
        if reaches_past_a_stop(env, &context, &smart_account) {
            panic_with_error!(env, CardError::NotUnderCard);
        }
        let key = DataKey::Attached(smart_account, context_rule.id);
        let Some(terms) = env.storage().persistent().get::<_, u32>(&key) else {
            panic_with_error!(env, CardError::NotAttached);
        };
        if !enough_signers(&authenticated_signers, &context_rule, terms) {
            panic_with_error!(env, CardError::SignerMissing);
        }
        bump_persistent_ttl(env, &key);
    }

    fn install(env: &Env, terms: CardTerms, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Attached(smart_account.clone(), context_rule.id);
        if env.storage().persistent().has(&key) {
            panic_with_error!(env, CardError::AlreadyAttached);
        }
        let Some(signers) = signer_terms(&context_rule, terms.min_signers) else {
            panic_with_error!(env, CardError::TooManySigners);
        };
        if let Err(e) = register(env, smart_account, terms.card_hash) {
            panic_with_error!(env, e);
        }
        env.storage().persistent().set(&key, &signers);
        bump_persistent_ttl(env, &key);
    }

    fn uninstall(env: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Attached(smart_account, context_rule.id);
        if !env.storage().persistent().has(&key) {
            panic_with_error!(env, CardError::NotAttached);
        }
        env.storage().persistent().remove(&key);
    }
}
