#![no_std]

//! Dollar limits for an agent on any smart account built on OpenZeppelin's `stellar-accounts`.
//!
//! The owner attaches this policy to the rule its agent signs under. From then on the agent can
//! - pay in the listed tokens, to the listed recipients, up to a number of dollars per payment and
//!   per 24 hours over all tokens together, at the price several oracles agree on;
//! - swap one listed token for another, if the owner names a router, when the least it accepts is
//!   worth almost what it gives;
//! - do nothing else under that rule.
//!
//! Recipients and limits can stay off the ledger: see `parsec-hidden-limits`.
//!
//! One deployment serves every account. It has no administrator and its code cannot be replaced.

use parsec_policy::{enough_signers, signer_terms};
use parsec_types::{
    add_to_window, bump_instance_ttl, bump_persistent_ttl, spent_in_window, to_stellar_decimals,
    Asset, HiddenLimitsClient, PriceGuardClient, SpendWindow,
};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, Map, MuxedAddress, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

const BPS: i128 = 10_000;
/// Tokens and recipients are read on every payment, so there is an end to both lists.
const MAX_LIST: u32 = 32;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenLimits {
    /// An entry matches exactly: a sub-account (`M...`, `W...`) needs one of its own.
    pub recipients: Vec<MuxedAddress>,
    pub per_payment_usd_e7: i128,
    pub per_day_usd_e7: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Limits {
    Open(OpenLimits),
    /// A `parsec-hidden-limits` contract and the root of the limits.
    Hidden(Address, BytesN<32>),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsdTerms {
    /// A `parsec-price-guard`.
    pub price_guard: Address,
    /// What the agent may pay with, and the symbol the price guard knows each token by.
    pub tokens: Map<Address, Symbol>,
    pub limits: Limits,
    /// A router with the interface of Soroswap, if the agent may swap.
    pub swap_router: Option<Address>,
    /// How much less than the oracle price the agent may accept in a swap.
    pub max_swap_loss_bps: u32,
    /// How many of the rule's signers have to sign; `None` for all of them.
    pub min_signers: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// Terms, decimals of the tokens and number of signers for rule `u32` of an account.
    Installed(Address, u32),
    Window(Address, u32),
    /// Ledger, token and amount of a swap whose own transfer comes next.
    Swapping(Address, u32),
}

type Installed = (UsdTerms, Map<Address, u32>, u32);

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TermsSetEvent {
    #[topic]
    pub account: Address,
    pub rule: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UsdSpendEvent {
    #[topic]
    pub account: Address,
    pub rule: u32,
    pub usd_e7: i128,
    pub swap: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum UsdPolicyError {
    AlreadyAttached = 1,
    NotAttached = 2,
    /// Empty or too long lists, a limit below 0, or a swap that may lose everything.
    InvalidTerms = 3,
    /// A rule cannot ask for more signers than it has.
    TooManySigners = 4,
    SignerMissing = 5,
    /// Not a transfer of a listed token out of this account, and not an allowed swap.
    NotAPayment = 6,
    RecipientNotAllowed = 7,
    PerPaymentCapExceeded = 8,
    DailyCapExceeded = 9,
    /// The oracles do not agree on a price, or have none.
    NoPrice = 10,
    /// The swap could return less than it is worth.
    BadSwapPrice = 11,
}

use UsdPolicyError as E;

fn arg<T: TryFromVal<Env, Val>>(env: &Env, call: &ContractContext, i: u32) -> Result<T, E> {
    let val = call.args.get(i).ok_or(E::NotAPayment)?;
    T::try_from_val(env, &val).map_err(|_| E::NotAPayment)
}

/// What one rule of one account agreed to, while it decides about one call.
struct Rule<'a> {
    env: &'a Env,
    account: Address,
    id: u32,
    terms: UsdTerms,
    decimals: Map<Address, u32>,
}

impl Rule<'_> {
    fn usd(&self, token: &Address, amount: i128) -> Result<i128, E> {
        let symbol = self.terms.tokens.get(token.clone()).ok_or(E::NotAPayment)?;
        let decimals = self.decimals.get(token.clone()).ok_or(E::NotAPayment)?;
        let amount = to_stellar_decimals(amount, decimals).ok_or(E::NoPrice)?;
        match PriceGuardClient::new(self.env, &self.terms.price_guard)
            .try_convert_to_usd_e7(&Asset::Other(symbol), &amount)
        {
            Ok(Ok(usd)) => Ok(usd),
            _ => Err(E::NoPrice),
        }
    }

    /// Per payment and per day for this recipient. The router of a swap needs no place on an open
    /// list, because the money comes back.
    fn limits_for(&self, to: &MuxedAddress, swap: bool) -> Result<(i128, i128), E> {
        match &self.terms.limits {
            Limits::Open(open) if swap || open.recipients.contains(to) => {
                Ok((open.per_payment_usd_e7, open.per_day_usd_e7))
            }
            Limits::Open(_) => Err(E::RecipientNotAllowed),
            Limits::Hidden(contract, root) => {
                let shown = HiddenLimitsClient::new(self.env, contract)
                    .limits(root, to)
                    .ok_or(E::RecipientNotAllowed)?;
                Ok((shown.per_payment_usd_e7.into(), shown.per_day_usd_e7.into()))
            }
        }
    }

    fn charge(&self, to: &MuxedAddress, usd_e7: i128, swap: bool) -> Result<(), E> {
        let (per_payment, per_day) = self.limits_for(to, swap)?;
        if usd_e7 > per_payment {
            return Err(E::PerPaymentCapExceeded);
        }
        let storage = self.env.storage().persistent();
        let key = DataKey::Window(self.account.clone(), self.id);
        let now = self.env.ledger().timestamp();
        let window: SpendWindow = storage.get(&key).unwrap_or(Map::new(self.env));
        if spent_in_window(&window, now).saturating_add(usd_e7) > per_day {
            return Err(E::DailyCapExceeded);
        }
        storage.set(&key, &add_to_window(self.env, &window, now, usd_e7));
        bump_persistent_ttl(self.env, &key);
        UsdSpendEvent {
            account: self.account.clone(),
            rule: self.id,
            usd_e7,
            swap,
        }
        .publish(self.env);
        Ok(())
    }

    fn check(&self, call: &ContractContext) -> Result<(), E> {
        let is = |name: &str| call.fn_name == Symbol::new(self.env, name);
        if self.terms.tokens.contains_key(call.contract.clone()) && is("transfer") {
            self.transfer(call)
        } else if self.terms.swap_router.as_ref() == Some(&call.contract)
            && is("swap_exact_tokens_for_tokens")
        {
            self.swap(call)
        } else {
            Err(E::NotAPayment)
        }
    }

    fn transfer(&self, call: &ContractContext) -> Result<(), E> {
        let from: Address = arg(self.env, call, 0)?;
        let to: MuxedAddress = arg(self.env, call, 1)?;
        let amount: i128 = arg(self.env, call, 2)?;
        if from != self.account || amount <= 0 || call.args.len() != 3 {
            return Err(E::NotAPayment);
        }
        // The transfer that a swap makes itself. The swap has already been counted.
        let storage = self.env.storage().temporary();
        let key = DataKey::Swapping(self.account.clone(), self.id);
        let own = (self.env.ledger().sequence(), call.contract.clone(), amount);
        if storage.get(&key) == Some(own) {
            storage.remove(&key);
            return Ok(());
        }
        self.charge(&to, self.usd(&call.contract, amount)?, false)
    }

    fn swap(&self, call: &ContractContext) -> Result<(), E> {
        let amount_in: i128 = arg(self.env, call, 0)?;
        let min_out: i128 = arg(self.env, call, 1)?;
        let path: Vec<Address> = arg(self.env, call, 2)?;
        let to: Address = arg(self.env, call, 3)?;
        // Every token on the way is a listed one, so no code of a stranger runs in between.
        if to != self.account
            || amount_in <= 0
            || min_out <= 0
            || path.len() < 2
            || path
                .iter()
                .any(|token| !self.terms.tokens.contains_key(token))
        {
            return Err(E::NotAPayment);
        }
        let token_in = path.first_unchecked();
        let gives = self.usd(&token_in, amount_in)?;
        let gets = self.usd(&path.last_unchecked(), min_out)?;
        let kept = BPS - self.terms.max_swap_loss_bps as i128;
        let least = gives.checked_mul(kept).ok_or(E::NoPrice)?;
        if gets.checked_mul(BPS).ok_or(E::NoPrice)? < least {
            return Err(E::BadSwapPrice);
        }
        self.charge(&MuxedAddress::from(call.contract.clone()), gives, true)?;
        self.env.storage().temporary().set(
            &DataKey::Swapping(self.account.clone(), self.id),
            &(self.env.ledger().sequence(), token_in, amount_in),
        );
        Ok(())
    }
}

fn read(env: &Env, account: &Address, rule: u32) -> Result<Installed, E> {
    let key = DataKey::Installed(account.clone(), rule);
    let installed = env.storage().persistent().get(&key).ok_or(E::NotAttached)?;
    bump_persistent_ttl(env, &key);
    bump_instance_ttl(env);
    Ok(installed)
}

fn write(env: &Env, terms: UsdTerms, rule: &ContextRule, account: Address) -> Result<(), E> {
    let listed = |n: u32| (1..=MAX_LIST).contains(&n);
    let valid = match &terms.limits {
        Limits::Open(open) => {
            listed(open.recipients.len())
                && open.per_payment_usd_e7 >= 0
                && open.per_day_usd_e7 >= 0
        }
        Limits::Hidden(..) => true,
    };
    if !valid || !listed(terms.tokens.len()) || terms.max_swap_loss_bps as i128 >= BPS {
        return Err(E::InvalidTerms);
    }
    let signers = signer_terms(rule, terms.min_signers).ok_or(E::TooManySigners)?;
    let mut decimals = Map::new(env);
    for token in terms.tokens.keys() {
        let n = token::Client::new(env, &token).decimals();
        decimals.set(token, n);
    }
    let key = DataKey::Installed(account.clone(), rule.id);
    env.storage()
        .persistent()
        .set(&key, &(terms, decimals, signers));
    bump_persistent_ttl(env, &key);
    bump_instance_ttl(env);
    TermsSetEvent {
        account,
        rule: rule.id,
    }
    .publish(env);
    Ok(())
}

fn decide(
    env: &Env,
    context: &Context,
    signed: &Vec<Signer>,
    rule: &ContextRule,
    account: Address,
) -> Result<(), E> {
    let (terms, decimals, signers) = read(env, &account, rule.id)?;
    if !enough_signers(signed, rule, signers) {
        return Err(E::SignerMissing);
    }
    let Context::Contract(call) = context else {
        return Err(E::NotAPayment);
    };
    Rule {
        env,
        account,
        id: rule.id,
        terms,
        decimals,
    }
    .check(call)
}

#[contract]
pub struct ParsecUsdPolicy;

#[contractimpl]
impl ParsecUsdPolicy {
    /// Replaces the terms of a rule. What was spent in the last 24 hours still counts. The account
    /// signs under a rule of its owner, because the agent's own rule only lets payments through.
    pub fn set_terms(
        env: Env,
        terms: UsdTerms,
        context_rule: ContextRule,
        smart_account: Address,
    ) -> Result<(), UsdPolicyError> {
        smart_account.require_auth();
        read(&env, &smart_account, context_rule.id)?;
        write(&env, terms, &context_rule, smart_account)
    }

    pub fn get_terms(env: Env, smart_account: Address, rule: u32) -> Option<UsdTerms> {
        read(&env, &smart_account, rule).ok().map(|(t, _, _)| t)
    }

    /// Dollars (7 decimals) that still count against the daily limit of a rule.
    pub fn get_spent(env: Env, smart_account: Address, rule: u32) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Window(smart_account, rule))
            .map_or(0, |w| spent_in_window(&w, env.ledger().timestamp()))
    }
}

#[contractimpl]
impl Policy for ParsecUsdPolicy {
    type AccountParams = UsdTerms;

    fn enforce(
        env: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();
        if let Err(e) = decide(
            env,
            &context,
            &authenticated_signers,
            &context_rule,
            smart_account,
        ) {
            panic_with_error!(env, e);
        }
    }

    fn install(env: &Env, terms: UsdTerms, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = DataKey::Installed(smart_account.clone(), context_rule.id);
        if env.storage().persistent().has(&key) {
            panic_with_error!(env, E::AlreadyAttached);
        }
        if let Err(e) = write(env, terms, &context_rule, smart_account) {
            panic_with_error!(env, e);
        }
    }

    fn uninstall(env: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let storage = env.storage().persistent();
        let key = DataKey::Installed(smart_account.clone(), context_rule.id);
        if !storage.has(&key) {
            panic_with_error!(env, E::NotAttached);
        }
        storage.remove(&key);
        storage.remove(&DataKey::Window(smart_account, context_rule.id));
    }
}
