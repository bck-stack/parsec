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
//! There is no administrator, no key that stops everybody, and no way to replace this code.

use parsec_types::{bump_instance_ttl, bump_persistent_ttl};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Bytes, BytesN, Env, Symbol, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Card(Address),
    /// The policy is attached to rule `u32` of this smart account.
    Attached(Address, u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Card {
    /// SHA-256 of the secret on the paper.
    pub hash: BytesN<32>,
    /// The ledger in which somebody used the card, if it was used.
    pub stopped_at: Option<u32>,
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
    /// This is the rule's only policy, and not every signer of the rule has signed.
    SignerMissing = 6,
    /// A signer under a guarded rule may not change the card, the account's rules or an allowance.
    NotUnderCard = 7,
    AlreadyAttached = 8,
    NotAttached = 9,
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
        },
    );
    CardMadeEvent {
        owner,
        hash,
        reopened,
    }
    .publish(env);
}

fn register(env: &Env, owner: Address, hash: BytesN<32>) -> Result<(), CardError> {
    match read(env, &owner) {
        Ok(card) if card.stopped_at.is_some() => Err(CardError::Stopped),
        Ok(card) if card.hash == hash => Ok(()),
        _ => {
            make(env, owner, hash, false);
            Ok(())
        }
    }
}

#[contractimpl]
impl ParsecStopCard {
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

    /// Opens again after a stop. Takes the owner and a new card, because everybody has seen the old
    /// secret.
    pub fn reopen(env: Env, owner: Address, new_card_hash: BytesN<32>) -> Result<(), CardError> {
        owner.require_auth();
        let card = read(&env, &owner)?;
        if card.stopped_at.is_none() {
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
        Ok(read(&env, &owner)?.stopped_at.is_some())
    }

    pub fn get_card(env: Env, owner: Address) -> Option<Card> {
        read(&env, &owner).ok()
    }
}

/// The card as a policy of an OpenZeppelin smart account, for the rule its agent signs under. The
/// owner keeps another rule without this policy, and opens the account again under that one.
#[contractimpl]
impl Policy for ParsecStopCard {
    /// SHA-256 of the secret on the card.
    type AccountParams = BytesN<32>;

    fn enforce(
        env: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        match read(env, &smart_account) {
            Ok(card) if card.stopped_at.is_none() => {}
            Ok(_) => panic_with_error!(env, CardError::Stopped),
            Err(e) => panic_with_error!(env, e),
        }
        // An allowance would outlive a stop, and the account's own functions could take the card off.
        if let Context::Contract(ContractContext {
            contract, fn_name, ..
        }) = context
        {
            if contract == smart_account
                || contract == env.current_contract_address()
                || fn_name == Symbol::new(env, "approve")
            {
                panic_with_error!(env, CardError::NotUnderCard);
            }
        }
        // A rule without policies needs all of its signers. Once it has a policy, only its policies
        // decide, so as the only one this asks for every signer itself.
        if context_rule.policies.len() <= 1
            && (authenticated_signers.is_empty()
                || authenticated_signers.len() < context_rule.signers.len())
        {
            panic_with_error!(env, CardError::SignerMissing);
        }
    }

    fn install(
        env: &Env,
        card_hash: BytesN<32>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        let key = DataKey::Attached(smart_account.clone(), context_rule.id);
        if env.storage().persistent().has(&key) {
            panic_with_error!(env, CardError::AlreadyAttached);
        }
        if let Err(e) = register(env, smart_account, card_hash) {
            panic_with_error!(env, e);
        }
        env.storage().persistent().set(&key, &true);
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
