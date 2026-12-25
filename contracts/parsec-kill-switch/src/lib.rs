#![no_std]

//! One switch for every agent an owner runs, turned by one ML-DSA signature.
//!
//! Accounts follow the switch in two ways:
//! - a Parsec vault names it with `pq_set_fleet` (or in its constructor) and asks
//!   `is_lockdown_active` before each agent payment;
//! - a smart account built on OpenZeppelin's `stellar-accounts` attaches it as a policy to the
//!   rule its agent signs under, and the account then calls `enforce` on every use of that rule.
//!
//! The switch can have a stop card (`parsec-stop-card`): a printed secret that stops everything
//! without the owner's key, and cannot start anything again.
//!
//! It can also hold one dollar cap for the last 24 hours that all wallets of the owner share. Each
//! wallet still has its own limits; the shared cap bounds what they lose together.
//!
//! The switch can only say no. It holds no funds, it cannot make an account pay, and an account
//! leaves it with its own owner's signature.

use parsec_policy::{enough_signers, reaches_past_a_stop, signer_terms};
use parsec_types::{
    add_to_window, build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes,
    spent_in_window, verify_pq_commitment_and_sig, PqKeyCommitment, PqSignaturePayload,
    SpendWindow, StopCardClient,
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
    /// How often the owner opened again after a stop.
    StopEpoch,
    /// The policy is attached to rule `u32` of this smart account. Holds how many of the rule's
    /// signers have to sign; 0 means all of them.
    Attached(Address, u32),
    /// The `parsec-stop-card` contract that keeps this switch's card.
    CardContract,
    /// USD (e7) that all wallets of the owner may spend together in 24 hours.
    SharedCap,
    /// What they spent. One entry for all of them.
    SharedWindow,
    /// This wallet may count its spends here.
    Wallet(Address),
}

/// A stop card: the contract that keeps it, and the SHA-256 of the secret on it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CardOrder {
    pub contract: Address,
    pub hash: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SharedBudget {
    pub cap_usd_e7: i128,
    pub spent_usd_e7: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwitchState {
    pub guardian: PqKeyCommitment,
    pub pq_nonce: u64,
    /// By the owner's signature or by the card.
    pub frozen: bool,
    /// The card was used. The owner's next `pq_resume_all` has to bring a new one.
    pub stopped_by_card: bool,
    pub card_contract: Option<Address>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SharedCapSetEvent {
    pub cap_usd_e7: Option<i128>,
    pub nonce: u64,
}

/// These wallets no longer count here, and pay no more until the owner takes them out of the
/// shared budget on their own side too.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WalletsRemovedEvent {
    pub wallets: Vec<Address>,
    pub nonce: u64,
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
    /// Not every signer of the rule has signed.
    SignerMissing = 5,
    AlreadyAttached = 6,
    NotAttached = 7,
    /// The old card was used, so opening again takes a new one.
    CardNeeded = 8,
    /// A new card was given, but this switch has no stop card contract.
    NoCardContract = 9,
    /// The payment does not fit in what all wallets of the owner may still spend together.
    SharedCapExceeded = 10,
    /// The owner did not add this wallet to the shared cap.
    NotAWallet = 11,
    InvalidAmount = 12,
    /// A signer under a guarded rule may not give an allowance, change the account's own rules or
    /// touch the switch.
    NotUnderSwitch = 13,
    /// A rule cannot ask for more signers than it has.
    TooManySigners = 14,
}

#[contract]
pub struct ParsecKillSwitch;

/// An answer the card contract does not give counts as stopped.
fn stopped_by_card(env: &Env) -> bool {
    let card: Option<Address> = env.storage().instance().get(&DataKey::CardContract);
    card.is_some_and(|contract| {
        !matches!(
            StopCardClient::new(env, &contract).try_is_stopped(&env.current_contract_address()),
            Ok(Ok(false))
        )
    })
}

fn is_frozen(env: &Env) -> bool {
    let turned = env
        .storage()
        .instance()
        .get(&DataKey::Frozen)
        .unwrap_or(false);
    turned || stopped_by_card(env)
}

fn set_card(env: &Env, card: &CardOrder) {
    StopCardClient::new(env, &card.contract).register(&env.current_contract_address(), &card.hash);
    env.storage()
        .instance()
        .set(&DataKey::CardContract, &card.contract);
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
    pub fn __constructor(env: Env, guardian: PqKeyCommitment, card: Option<CardOrder>) {
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::PqNonce, &0u64);
        env.storage().instance().set(&DataKey::Frozen, &false);
        if let Some(card) = card {
            set_card(&env, &card);
        }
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

    /// Lets them pay again, within the limits they had. After a stop by card it takes the SHA-256
    /// of a new card's secret, because the old secret is on the ledger for everybody to read.
    pub fn pq_resume_all(
        env: Env,
        new_card: Option<BytesN<32>>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let mut payload = Bytes::from_slice(&env, b"RESUME_ALL");
        payload.append(&new_card.clone().to_xdr(&env));
        verify_and_advance_nonce(&env, b"resume_all", nonce, &payload, &pq_sig)?;
        let used = stopped_by_card(&env);
        if is_frozen(&env) {
            let storage = env.storage().instance();
            let epoch: u64 = storage.get(&DataKey::StopEpoch).unwrap_or(0);
            storage.set(&DataKey::StopEpoch, &epoch.saturating_add(1));
        }
        if let Some(hash) = new_card {
            let contract: Address = env
                .storage()
                .instance()
                .get(&DataKey::CardContract)
                .ok_or(SwitchError::NoCardContract)?;
            let cards = StopCardClient::new(&env, &contract);
            let me = env.current_contract_address();
            if used {
                cards.reopen(&me, &hash);
            } else {
                cards.register(&me, &hash);
            }
        } else if used {
            return Err(SwitchError::CardNeeded);
        }
        turn(&env, false, nonce);
        Ok(())
    }

    /// Gives the switch a card, or a new one for a card that was lost. Refused after a stop by
    /// card: opening again is `pq_resume_all`.
    pub fn pq_set_card(
        env: Env,
        card: CardOrder,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let payload = card.clone().to_xdr(&env);
        verify_and_advance_nonce(&env, b"set_card", nonce, &payload, &pq_sig)?;
        if stopped_by_card(&env) {
            return Err(SwitchError::Frozen);
        }
        set_card(&env, &card);
        Ok(())
    }

    /// One cap in USD (e7) for what all wallets of the owner spend together in 24 hours, and the
    /// wallets that count here from now on. `None` takes the cap away.
    pub fn pq_set_shared_cap(
        env: Env,
        cap_usd_e7: Option<i128>,
        wallets: Vec<Address>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let mut payload = cap_usd_e7.to_xdr(&env);
        payload.append(&wallets.clone().to_xdr(&env));
        verify_and_advance_nonce(&env, b"shared_cap", nonce, &payload, &pq_sig)?;
        let storage = env.storage();
        match cap_usd_e7 {
            Some(cap) if cap < 0 => return Err(SwitchError::InvalidAmount),
            Some(cap) => storage.instance().set(&DataKey::SharedCap, &cap),
            None => storage.instance().remove(&DataKey::SharedCap),
        }
        for wallet in wallets.iter() {
            let key = DataKey::Wallet(wallet);
            storage.persistent().set(&key, &true);
            bump_persistent_ttl(&env, &key);
        }
        if !storage.persistent().has(&DataKey::SharedWindow) {
            storage
                .persistent()
                .set(&DataKey::SharedWindow, &SpendWindow::new(&env));
            bump_persistent_ttl(&env, &DataKey::SharedWindow);
        }
        SharedCapSetEvent { cap_usd_e7, nonce }.publish(&env);
        Ok(())
    }

    /// Takes wallets out of the shared cap: one that was sold, lost or replaced must not use up
    /// what the others may spend. What it spent in the last 24 hours still counts.
    pub fn pq_remove_wallets(
        env: Env,
        wallets: Vec<Address>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), SwitchError> {
        let payload = wallets.clone().to_xdr(&env);
        verify_and_advance_nonce(&env, b"rm_wallets", nonce, &payload, &pq_sig)?;
        for wallet in wallets.iter() {
            env.storage().persistent().remove(&DataKey::Wallet(wallet));
        }
        WalletsRemovedEvent { wallets, nonce }.publish(&env);
        Ok(())
    }

    /// A wallet of the owner counts a payment before it makes it. The payment is refused when it
    /// does not fit in the shared cap, and during a stop. Without a cap there is nothing to count.
    pub fn charge(env: Env, wallet: Address, usd_e7: i128) -> Result<(), SwitchError> {
        wallet.require_auth();
        if usd_e7 < 0 {
            return Err(SwitchError::InvalidAmount);
        }
        if is_frozen(&env) {
            return Err(SwitchError::Frozen);
        }
        let Some(cap) = env.storage().instance().get::<_, i128>(&DataKey::SharedCap) else {
            return Ok(());
        };
        let storage = env.storage().persistent();
        let member = DataKey::Wallet(wallet);
        if !storage.has(&member) {
            return Err(SwitchError::NotAWallet);
        }
        bump_persistent_ttl(&env, &member);
        let now = env.ledger().timestamp();
        let window: SpendWindow = storage
            .get(&DataKey::SharedWindow)
            .unwrap_or_else(|| SpendWindow::new(&env));
        if spent_in_window(&window, now).saturating_add(usd_e7) > cap {
            return Err(SwitchError::SharedCapExceeded);
        }
        storage.set(
            &DataKey::SharedWindow,
            &add_to_window(&env, &window, now, usd_e7),
        );
        bump_persistent_ttl(&env, &DataKey::SharedWindow);
        Ok(())
    }

    /// The shared cap and what counts against it now; `None` without a cap.
    pub fn get_shared_budget(env: Env) -> Option<SharedBudget> {
        let cap_usd_e7: i128 = env.storage().instance().get(&DataKey::SharedCap)?;
        let window: SpendWindow = env
            .storage()
            .persistent()
            .get(&DataKey::SharedWindow)
            .unwrap_or_else(|| SpendWindow::new(&env));
        Some(SharedBudget {
            cap_usd_e7,
            spent_usd_e7: spent_in_window(&window, env.ledger().timestamp()),
        })
    }

    pub fn is_wallet(env: Env, wallet: Address) -> bool {
        env.storage().persistent().has(&DataKey::Wallet(wallet))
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

    /// How often the owner opened again after a stop. A vault notes this number next to everything
    /// its owner allows, so a stop ends all of it, also when nobody cancels anything.
    pub fn stop_epoch(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::StopEpoch)
            .unwrap_or(0)
    }

    pub fn get_state(env: Env) -> SwitchState {
        let storage = env.storage().instance();
        SwitchState {
            guardian: storage.get(&DataKey::Guardian).unwrap(),
            pq_nonce: storage.get(&DataKey::PqNonce).unwrap_or(0),
            frozen: is_frozen(&env),
            stopped_by_card: stopped_by_card(&env),
            card_contract: storage.get(&DataKey::CardContract),
        }
    }
}

/// The switch as a policy of an OpenZeppelin smart account. A rule without policies needs all of its
/// signers, but once a rule has a policy, only its policies decide. So the switch counts the signers
/// itself: all of them, or as many as the owner says when attaching it to an M-of-N rule.
#[contractimpl]
impl Policy for ParsecKillSwitch {
    /// How many of the rule's signers have to sign, for a rule that another policy makes M-of-N.
    /// `None` asks for all of them.
    type AccountParams = Option<u32>;

    fn enforce(
        env: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if is_frozen(env) {
            panic_with_error!(env, SwitchError::Frozen);
        }
        if reaches_past_a_stop(env, &context, &smart_account) {
            panic_with_error!(env, SwitchError::NotUnderSwitch);
        }
        let key = DataKey::Attached(smart_account, context_rule.id);
        let Some(terms) = env.storage().persistent().get::<_, u32>(&key) else {
            panic_with_error!(env, SwitchError::NotAttached);
        };
        if !enough_signers(&authenticated_signers, &context_rule, terms) {
            panic_with_error!(env, SwitchError::SignerMissing);
        }
        bump_persistent_ttl(env, &key);
        bump_instance_ttl(env);
    }

    fn install(
        env: &Env,
        min_signers: Option<u32>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        let key = DataKey::Attached(smart_account.clone(), context_rule.id);
        if env.storage().persistent().has(&key) {
            panic_with_error!(env, SwitchError::AlreadyAttached);
        }
        let Some(terms) = signer_terms(&context_rule, min_signers) else {
            panic_with_error!(env, SwitchError::TooManySigners);
        };
        env.storage().persistent().set(&key, &terms);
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
