#![no_std]

use parsec_types::{
    add_to_window, build_leak_report_message, build_pq_action_message, bump_instance_ttl,
    bump_persistent_ttl, hash_bytes, spent_in_window, verify_pq_commitment_and_sig, AgentPolicy,
    Asset, Bucket, FleetFreezeClient, KeySignature, PqKeyCommitment, PqSignaturePayload,
    PriceGuardClient, SharedBudgetClient, SpendWindow, SplitRule,
};
use soroban_sdk::{
    address_payload::AddressPayload,
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    token,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Map, MuxedAddress, Symbol, TryFromVal, Val, Vec,
};

/// The vault function a delegated (non-PQ) CAP-71 signer may authorize on the vault itself.
const AGENT_SPEND_FN: &str = "agent_spend";

/// The only token function a delegated CAP-71 signer may authorize, and only on a
/// guardian-registered token with the vault as `from` (bounded direct `SAC.transfer`).
const SAC_TRANSFER_FN: &str = "transfer";

/// Decimals of every classic Stellar asset, and of the amounts the price guard takes.
const STELLAR_DECIMALS: u32 = 7;
/// Tokens with more decimals than this cannot be registered: `10^n` has to fit in an `i128`.
const MAX_TOKEN_DECIMALS: u32 = 30;

/// Longest time a guardian can keep a [`ParsecTreasury::pq_approve_payment`] open: 7 days.
const MAX_APPROVAL_SECS: u64 = 604_800;
/// Ledgers close every 5 seconds or so; counting 4 keeps an approval stored until it expires.
const MIN_SECS_PER_LEDGER: u64 = 4;
/// Sub-accounts one agent may pay at one recipient (bounds the entry read on every payment).
const MAX_PAYEE_IDS: u32 = 32;

/// One spend a delegated CAP-71 signer authorized: `(recipient, token, amount, asset_symbol,
/// direct_transfer)`. `direct_transfer` is true for a direct `SAC.transfer(vault, to, amount)`
/// context, whose `AgentHot` debit `__check_auth` performs itself; `agent_spend` contexts are
/// debited inside `agent_spend`.
type DelegatedSpend = (MuxedAddress, Address, i128, Symbol, bool);

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Guardian,
    PqNonce,
    PriceGuard,
    FleetManager,
    LockedDown,
    TaxUnlockTimestamp,
    DefaultSplit,
    SubAccount(u64),
    SubAccountTotal(u64, Address),
    BucketBalance(Bucket, Address),
    TotalTracked(Address),
    AgentPolicyKey(Address),
    /// What an agent spent in the last 24 hours ([`SpendWindow`]).
    AgentSpendWindow(Address),
    AgentLastTx(Address),
    DelegateSigner(Address),
    ReconciledTx(BytesN<32>),
    /// Guardian-registered oracle symbol for a token contract (e.g. XLM SAC -> `XLM`).
    TokenSymbol(Address),
    /// Guardian-registered address allowed to call `reconcile_direct_muxed_deposit`.
    Reconciler,
    /// Spenders the guardian approved on a token, with each allowance's expiration ledger.
    PqSpenders(Address),
    /// Decimals of a registered token, stored only when they are not 7.
    TokenDecimals(Address),
    /// Sub-account ids an agent may pay at one recipient: `(agent, recipient)`.
    PayeeIds(Address, Address),
    /// A payment the guardian approved beyond the agent's limits, by its hash. Holds the last
    /// second it is good for and the epoch it was given in, and disappears when the payment is made.
    ApprovedPayment(BytesN<32>),
    /// Every registered token, so a stop can end what is pending in each of them.
    Tokens,
    /// Counts the times pending payments were cancelled. An approval keeps the count it was given
    /// at, so one step voids every earlier one.
    ApprovalEpoch,
    /// The switch this vault follows also counts its payments against the owner's shared cap.
    SharesBudget,
    /// What the vault pays whoever reports this agent's key as leaked.
    LeakRewardFor(Address),
    /// The agent that shares its own budget with this one ([`Employment`]).
    HiredBy(Address),
    /// Counts how often the guardian revoked this agent.
    Revocations(Address),
}

/// Why a helper may pay. A stop of the vault or a revocation of the agent moves one of the two
/// counts, which ends every helper hired before: a fooled agent may have hired a thief, and that
/// key must not come back when the agent does.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Employment {
    pub agent: Address,
    pub approval_epoch: u64,
    pub revocations: u32,
}

/// Money set aside for whoever reports an agent's leaked key.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeakReward {
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SubAccountConfig {
    pub label: Symbol,
    pub split: SplitRule,
    pub active: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TreasuryState {
    pub guardian: PqKeyCommitment,
    pub pq_nonce: u64,
    pub price_guard: Address,
    pub fleet_manager: Option<Address>,
    pub locked_down: bool,
    pub tax_unlock_timestamp: u64,
    pub default_split: SplitRule,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BucketBalances {
    pub cold_pq: i128,
    pub tax_reserve: i128,
    pub agent_hot: i128,
    pub total_tracked: i128,
}

/// One exact payment the guardian says yes to beyond an agent's limits.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentApproval {
    pub agent: Address,
    pub token: Address,
    pub to: MuxedAddress,
    pub amount: i128,
    /// Ledger time in seconds, at most 7 days ahead.
    pub valid_until: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositSplitEvent {
    #[topic]
    pub muxed_id: u64,
    #[topic]
    pub token: Address,
    pub amount: i128,
    pub cold: i128,
    pub reserve: i128,
    pub hot: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentSpendEvent {
    #[topic]
    pub agent: Address,
    #[topic]
    pub token: Address,
    pub to_addr: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
    pub usd_e7: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LockdownChangedEvent {
    pub locked_down: bool,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenRegisteredEvent {
    #[topic]
    pub token: Address,
    pub asset_symbol: Symbol,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReconcilerSetEvent {
    pub reconciler: Address,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianRotatedEvent {
    pub new_pk_hash: BytesN<32>,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayeeIdsSetEvent {
    #[topic]
    pub agent: Address,
    #[topic]
    pub payee: Address,
    pub ids: Vec<u64>,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentApprovedEvent {
    #[topic]
    pub agent: Address,
    #[topic]
    pub token: Address,
    pub to_addr: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
    pub valid_until: u64,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetSetEvent {
    pub fleet_manager: Option<Address>,
    pub nonce: u64,
}

/// Everything that was still open when the vault was stopped is void.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingCancelledEvent {
    pub epoch: u64,
    /// Allowances that could still have pulled money, now ended.
    pub allowances_ended: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BudgetSharedEvent {
    pub shares: bool,
    pub nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeakRewardSetEvent {
    #[topic]
    pub agent: Address,
    pub token: Address,
    pub amount: i128,
    pub nonce: u64,
}

/// The holder of an agent's key said it leaked. The agent is stopped and the reward is paid.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeyLeakReportedEvent {
    #[topic]
    pub agent: Address,
    pub finder: Address,
    pub reward: Option<LeakReward>,
}

/// An agent gave a helper a share of its budget, changed it, or took it back (`revoked`).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HelperSetEvent {
    #[topic]
    pub agent: Address,
    #[topic]
    pub helper: Address,
    pub per_tx_usd_cap_e7: i128,
    pub daily_usd_cap_e7: i128,
    pub expires_at: u64,
    pub revoked: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TreasuryError {
    InvalidSplitRule = 1,
    InvalidAmount = 2,
    InvalidDestination = 3,
    InvalidNonce = 4,
    PqAuthFailed = 5,
    VaultLockedDown = 6,
    DelegateNotAuthorized = 7,
    AgentNotFound = 8,
    AgentRevokedOrExpired = 9,
    RecipientNotAllowlisted = 10,
    VelocityLimitExceeded = 11,
    OracleCheckFailed = 12,
    PerTxCapExceeded = 13,
    DailyCapExceeded = 14,
    InsufficientBucketBalance = 15,
    TaxReserveLocked = 16,
    AlreadyReconciled = 17,
    InsufficientUntrackedBalance = 18,
    ArithmeticOverflow = 19,
    TokenNotRegistered = 20,
    InvalidAssetSymbol = 21,
    ReconcilerNotSet = 22,
    TooManyAllowances = 23,
    /// The fleet this vault follows is frozen by its guardian.
    FleetLockedDown = 24,
    /// The token does not say how many decimals it has, or has more than 30.
    TokenDecimalsUnsupported = 25,
    /// The recipient is allowed, this sub-account of it is not (or a sub-account is required).
    PayeeIdNotAllowed = 26,
    /// An approval that is already over, or open for more than 7 days.
    InvalidValidity = 27,
    /// The address given as the freeze switch does not answer `is_lockdown_active`.
    FleetNotReadable = 28,
    TooManyPayeeIds = 29,
    /// The payment does not fit in what all wallets of the owner may spend together, or the switch
    /// did not count it.
    SharedCapExceeded = 30,
    /// Pending payments are cancelled by anybody, but only while the vault is stopped.
    NotFrozen = 31,
    /// An agent offered a helper more than it may do itself.
    BeyondOwnBudget = 32,
    /// The guardian decides about this agent, or another agent hired it.
    NotYourHelper = 33,
}

#[contract]
pub struct ParsecTreasury;

/// Writes a persistent entry and extends its TTL in the same call.
fn put_persistent<V>(env: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    env.storage().persistent().set(key, val);
    bump_persistent_ttl(env, key);
}

/// Reads argument `idx` of an authorized call as `T`, or fails the delegated scope check.
fn ctx_arg<T>(env: &Env, args: &Vec<Val>, idx: u32) -> Result<T, TreasuryError>
where
    T: TryFromVal<Env, Val>,
{
    let val = args.get(idx).ok_or(TreasuryError::DelegateNotAuthorized)?;
    T::try_from_val(env, &val).map_err(|_| TreasuryError::DelegateNotAuthorized)
}

/// Validates every authorization context requested from a delegated (non-PQ) signer.
///
/// A delegated agent may authorize exactly two kinds of context:
/// - `agent_spend` on this vault with the vault itself as the `agent` argument;
/// - a direct `transfer(from, to, amount)` on a guardian-registered token (`DataKey::TokenSymbol`)
///   with exactly 3 arguments, `from` equal to this vault and `amount > 0`. This is the bounded
///   smart-account spend that x402 clients produce when they pay straight from the vault.
///
/// `approve`, `transfer_from`, `burn`, transfers from any other address, calls on unregistered
/// contracts, `pq_*` governance calls and contract creation are rejected. Returns one
/// [`DelegatedSpend`] per context so the caller can check each against every delegate's own
/// allowlist and USD limits, and debit `AgentHot` for the direct transfers.
fn delegated_spends(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<Vec<DelegatedSpend>, TreasuryError> {
    if auth_contexts.is_empty() {
        return Err(TreasuryError::DelegateNotAuthorized);
    }
    let self_addr = env.current_contract_address();
    let spend_fn = Symbol::new(env, AGENT_SPEND_FN);
    let transfer_fn = Symbol::new(env, SAC_TRANSFER_FN);
    let mut spends: Vec<DelegatedSpend> = Vec::new(env);
    for ctx in auth_contexts.iter() {
        let call = match ctx {
            Context::Contract(call) => call,
            _ => return Err(TreasuryError::DelegateNotAuthorized),
        };
        if call.contract == self_addr && call.fn_name == spend_fn {
            // agent_spend(agent, token, to, amount, asset_symbol)
            let agent: Address = ctx_arg(env, &call.args, 0)?;
            if agent != self_addr {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            let token: Address = ctx_arg(env, &call.args, 1)?;
            let to: MuxedAddress = ctx_arg(env, &call.args, 2)?;
            let amount: i128 = ctx_arg(env, &call.args, 3)?;
            let asset_symbol: Symbol = ctx_arg(env, &call.args, 4)?;
            spends.push_back((to, token, amount, asset_symbol, false));
        } else if call.contract != self_addr && call.fn_name == transfer_fn {
            // Direct token.transfer(from, to, amount): only on a guardian-registered token.
            let registered_symbol: Symbol = env
                .storage()
                .persistent()
                .get(&DataKey::TokenSymbol(call.contract.clone()))
                .ok_or(TreasuryError::DelegateNotAuthorized)?;
            if call.args.len() != 3 {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            let from: Address = ctx_arg(env, &call.args, 0)?;
            if from != self_addr {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            // `to` is an `Address` or a `MuxedAddress` ScVal; both convert to `MuxedAddress`.
            let to: MuxedAddress = ctx_arg(env, &call.args, 1)?;
            let amount: i128 = ctx_arg(env, &call.args, 2)?;
            if amount <= 0 {
                return Err(TreasuryError::InvalidAmount);
            }
            spends.push_back((to, call.contract, amount, registered_symbol, true));
        } else {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
    }
    Ok(spends)
}

/// Debits a direct delegated `SAC.transfer` from `AgentHot` and `TotalTracked`.
///
/// The token contract moves the funds after `__check_auth` returns, so this is the only place
/// the vault can account for them. Failing with `InsufficientBucketBalance` when `AgentHot` is
/// short keeps `ColdPq` and `TaxReserve` out of reach of any delegated signer.
fn debit_agent_hot(env: &Env, token: &Address, amount: i128) -> Result<(), TreasuryError> {
    let hot_key = DataKey::BucketBalance(Bucket::AgentHot, token.clone());
    let hot_balance: i128 = env.storage().persistent().get(&hot_key).unwrap_or(0);
    if hot_balance < amount {
        return Err(TreasuryError::InsufficientBucketBalance);
    }
    let total_key = DataKey::TotalTracked(token.clone());
    let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
    put_persistent(
        env,
        &hot_key,
        &hot_balance
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &total_key,
        &tracked
            .checked_sub(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    bump_persistent_ttl(env, &DataKey::TokenSymbol(token.clone()));
    Ok(())
}

/// `amount` of a token with `decimals` decimals, counted in the 7 decimals the price guard takes.
/// Rounds up, so a spend is never worth less in the budget than it is.
fn to_stellar_decimals(amount: i128, decimals: u32) -> Result<i128, TreasuryError> {
    let unit = |power: u32| {
        10i128
            .checked_pow(power)
            .ok_or(TreasuryError::ArithmeticOverflow)
    };
    if decimals <= STELLAR_DECIMALS {
        return amount
            .checked_mul(unit(STELLAR_DECIMALS - decimals)?)
            .ok_or(TreasuryError::ArithmeticOverflow);
    }
    let divisor = unit(decimals - STELLAR_DECIMALS)?;
    amount
        .checked_add(divisor - 1)
        .map(|sum| sum / divisor)
        .ok_or(TreasuryError::ArithmeticOverflow)
}

/// Prices `amount` of `token` in USD (e7) with the guardian-registered oracle symbol.
///
/// The symbol is bound to the token contract by the guardian, never by the caller: an agent
/// cannot move USDC while having it priced as XLM (or any other feed).
fn price_spend_usd_e7(
    env: &Env,
    token: &Address,
    asset_symbol: &Symbol,
    amount: i128,
) -> Result<i128, TreasuryError> {
    if amount <= 0 {
        return Err(TreasuryError::InvalidAmount);
    }
    let registered_symbol: Symbol = env
        .storage()
        .persistent()
        .get(&DataKey::TokenSymbol(token.clone()))
        .ok_or(TreasuryError::TokenNotRegistered)?;
    if &registered_symbol != asset_symbol {
        return Err(TreasuryError::InvalidAssetSymbol);
    }
    let decimals: u32 = env
        .storage()
        .persistent()
        .get(&DataKey::TokenDecimals(token.clone()))
        .unwrap_or(STELLAR_DECIMALS);
    let amount_e7 = to_stellar_decimals(amount, decimals)?;
    let price_guard: Address = env.storage().instance().get(&DataKey::PriceGuard).unwrap();
    PriceGuardClient::new(env, &price_guard)
        .try_convert_to_usd_e7(&Asset::Other(registered_symbol), &amount_e7)
        .map_err(|_| TreasuryError::OracleCheckFailed)?
        .map_err(|_| TreasuryError::OracleCheckFailed)
}

/// Refuses agent spending while the vault or the fleet it follows is frozen.
///
/// A vault that references the fleet's Wasm never gets here during a freeze, because the freeze
/// replaced its code. A vault with its own copy of the code (`fleet_manager` set in the
/// constructor) asks the fleet, and an answer it cannot read counts as frozen. The guardian's own
/// signature does not depend on either.
fn ensure_not_frozen(env: &Env) -> Result<(), TreasuryError> {
    let storage = env.storage().instance();
    if storage.get(&DataKey::LockedDown).unwrap_or(false) {
        return Err(TreasuryError::VaultLockedDown);
    }
    let fleet: Option<Address> = storage.get(&DataKey::FleetManager).unwrap_or(None);
    if let Some(fleet) = fleet {
        if !matches!(
            FleetFreezeClient::new(env, &fleet).try_is_lockdown_active(),
            Ok(Ok(false))
        ) {
            return Err(TreasuryError::FleetLockedDown);
        }
    }
    Ok(())
}

/// Counts a payment against the cap that all wallets of the owner share, when this vault does.
fn charge_shared_budget(env: &Env, usd_e7: i128) -> Result<(), TreasuryError> {
    let storage = env.storage().instance();
    if !storage.get(&DataKey::SharesBudget).unwrap_or(false) {
        return Ok(());
    }
    let switch: Option<Address> = storage.get(&DataKey::FleetManager).unwrap_or(None);
    // No switch, no other wallet to share a cap with.
    let Some(switch) = switch else {
        return Ok(());
    };
    match SharedBudgetClient::new(env, &switch).try_charge(&env.current_contract_address(), &usd_e7)
    {
        Ok(Ok(())) => Ok(()),
        _ => Err(TreasuryError::SharedCapExceeded),
    }
}

/// Makes everything void that was open before a stop: payments the guardian approved but the agent
/// has not made, and allowances that somebody could still pull. What an allowance had left goes
/// back to `ColdPq`. A token that does not answer is skipped, because it must not keep the owner
/// from stopping the vault.
fn cancel_pending(env: &Env) {
    let storage = env.storage().instance();
    let epoch = approval_epoch(env).saturating_add(1);
    storage.set(&DataKey::ApprovalEpoch, &epoch);

    let vault = env.current_contract_address();
    let mut allowances_ended = 0u32;
    let tokens: Vec<Address> = storage.get(&DataKey::Tokens).unwrap_or(Vec::new(env));
    for token in tokens.iter() {
        let key = DataKey::PqSpenders(token.clone());
        let Some(spenders) = env.storage().persistent().get::<_, Map<Address, u32>>(&key) else {
            continue;
        };
        let client = token::Client::new(env, &token);
        let mut left: Map<Address, u32> = Map::new(env);
        let mut returned: i128 = 0;
        for (spender, expires) in spenders.iter() {
            let open = match client.try_allowance(&vault, &spender) {
                Ok(Ok(open)) => open,
                _ => {
                    left.set(spender, expires);
                    continue;
                }
            };
            if open <= 0 {
                continue;
            }
            match client.try_approve(&vault, &spender, &0, &env.ledger().sequence()) {
                Ok(Ok(())) => {
                    returned = returned.saturating_add(open);
                    allowances_ended += 1;
                }
                _ => left.set(spender, expires),
            }
        }
        if left.is_empty() {
            env.storage().persistent().remove(&key);
        } else {
            put_persistent(env, &key, &left);
        }
        if returned > 0 {
            for key in [
                DataKey::BucketBalance(Bucket::ColdPq, token.clone()),
                DataKey::TotalTracked(token.clone()),
            ] {
                let held: i128 = env.storage().persistent().get(&key).unwrap_or(0);
                put_persistent(env, &key, &held.saturating_add(returned));
            }
        }
    }
    bump_instance_ttl(env);
    PendingCancelledEvent {
        epoch,
        allowances_ended,
    }
    .publish(env);
}

/// Hash of one exact payment: who pays, in which token, to which (sub-)account, how much.
fn payment_hash(
    env: &Env,
    agent: &Address,
    token: &Address,
    to: &MuxedAddress,
    amount: i128,
) -> BytesN<32> {
    let mut raw = agent.clone().to_xdr(env);
    raw.append(&token.clone().to_xdr(env));
    raw.append(&to.clone().to_xdr(env));
    raw.append(&Bytes::from_array(env, &amount.to_be_bytes()));
    hash_bytes(env, &raw)
}

/// How often `cancel_pending` ran. An approval of an earlier epoch is void.
fn approval_epoch(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::ApprovalEpoch)
        .unwrap_or(0)
}

/// End of the approval behind `key`, if it is still good.
fn open_approval(env: &Env, key: &DataKey) -> Option<u64> {
    let (valid_until, epoch): (u64, u64) = env.storage().temporary().get(key)?;
    (epoch == approval_epoch(env) && env.ledger().timestamp() <= valid_until).then_some(valid_until)
}

/// Uses up the guardian's approval of exactly this payment, if there is one that is still good.
fn take_approval(
    env: &Env,
    agent: &Address,
    token: &Address,
    to: &MuxedAddress,
    amount: i128,
) -> bool {
    let key = DataKey::ApprovedPayment(payment_hash(env, agent, token, to, amount));
    let open = open_approval(env, &key).is_some();
    if open {
        env.storage().temporary().remove(&key);
    }
    open
}

/// The policy of an agent that may pay right now.
fn live_policy(env: &Env, agent: &Address) -> Result<AgentPolicy, TreasuryError> {
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&DataKey::AgentPolicyKey(agent.clone()))
        .ok_or(TreasuryError::AgentNotFound)?;
    if policy.revoked || env.ledger().timestamp() > policy.expires_at {
        return Err(TreasuryError::AgentRevokedOrExpired);
    }
    Ok(policy)
}

/// The agent whose budget `who` pays from, with its policy, when `who` is a helper. A helper stops
/// together with the agent that hired it.
fn employer(env: &Env, who: &Address) -> Result<Option<(Address, AgentPolicy)>, TreasuryError> {
    let hired: Option<Employment> = env
        .storage()
        .persistent()
        .get(&DataKey::HiredBy(who.clone()));
    match hired {
        Some(job) if job == employment(env, &job.agent) => {
            let policy = live_policy(env, &job.agent)?;
            Ok(Some((job.agent, policy)))
        }
        Some(_) => Err(TreasuryError::AgentRevokedOrExpired),
        None => Ok(None),
    }
}

/// What `agent` can offer a helper at this moment.
fn employment(env: &Env, agent: &Address) -> Employment {
    Employment {
        agent: agent.clone(),
        approval_epoch: approval_epoch(env),
        revocations: env
            .storage()
            .persistent()
            .get(&DataKey::Revocations(agent.clone()))
            .unwrap_or(0),
    }
}

/// Is `to` on the agent's list? A sub-account (`M...` or `W...`) of an allowed recipient can belong
/// to somebody else, for example to another customer of the same exchange. So it needs an entry of
/// its own in `PayeeIds`, and once a recipient has such an entry only those sub-accounts are paid.
/// A helper pays only whom the agent that hired it may pay as well, today and not when it was hired.
fn check_recipient(
    env: &Env,
    agent: &Address,
    policy: &AgentPolicy,
    to: &MuxedAddress,
) -> Result<(), TreasuryError> {
    let payee = to.address();
    if !policy.allowlist.contains(&payee) {
        return Err(TreasuryError::RecipientNotAllowlisted);
    }
    let ids: Option<Vec<u64>> = env
        .storage()
        .persistent()
        .get(&DataKey::PayeeIds(agent.clone(), payee));
    if let Some((hirer, hirer_policy)) = employer(env, agent)? {
        let mine = ids.is_none_or(|ids| to.id().is_some_and(|id| ids.contains(id)));
        if !mine {
            return Err(TreasuryError::PayeeIdNotAllowed);
        }
        return check_recipient(env, &hirer, &hirer_policy, to);
    }
    match (ids, to.id()) {
        (None, None) => Ok(()),
        (Some(ids), Some(id)) if ids.contains(id) => Ok(()),
        _ => Err(TreasuryError::PayeeIdNotAllowed),
    }
}

fn check_velocity(
    env: &Env,
    who: &Address,
    policy: &AgentPolicy,
    now: u64,
) -> Result<(), TreasuryError> {
    if let Some(last_tx) = env
        .storage()
        .persistent()
        .get::<DataKey, u64>(&DataKey::AgentLastTx(who.clone()))
    {
        if now.saturating_sub(last_tx) < policy.min_interval_secs {
            return Err(TreasuryError::VelocityLimitExceeded);
        }
    }
    Ok(())
}

/// Enforces one agent identity's velocity, per-tx and 24-hour USD limits for a spend worth
/// `usd_e7`, then records it in `AgentSpendWindow(who)` and `AgentLastTx(who)`.
///
/// `agent_spend` charges the `agent` argument; the delegated CAP-71 path in `__check_auth`
/// additionally charges every delegate that signed, so each delegate keeps its own independent
/// limits instead of sharing one vault-wide budget. A helper's spend also counts against the agent
/// that hired it, so an agent and all its helpers together never pass that agent's limits.
fn charge_agent_limits(
    env: &Env,
    who: &Address,
    policy: &AgentPolicy,
    usd_e7: i128,
    now: u64,
) -> Result<(), TreasuryError> {
    check_velocity(env, who, policy, now)?;
    if usd_e7 > policy.per_tx_usd_cap_e7 {
        return Err(TreasuryError::PerTxCapExceeded);
    }
    let spend_key = DataKey::AgentSpendWindow(who.clone());
    let window: SpendWindow = env
        .storage()
        .persistent()
        .get(&spend_key)
        .unwrap_or_else(|| Map::new(env));
    let spent = spent_in_window(&window, now)
        .checked_add(usd_e7)
        .ok_or(TreasuryError::ArithmeticOverflow)?;
    if spent > policy.daily_usd_cap_e7 {
        return Err(TreasuryError::DailyCapExceeded);
    }
    put_persistent(env, &spend_key, &add_to_window(env, &window, now, usd_e7));
    put_persistent(env, &DataKey::AgentLastTx(who.clone()), &now);
    bump_persistent_ttl(env, &DataKey::AgentPolicyKey(who.clone()));
    if let Some((hirer, hirer_policy)) = employer(env, who)? {
        charge_agent_limits(env, &hirer, &hirer_policy, usd_e7, now)?;
        bump_persistent_ttl(env, &DataKey::HiredBy(who.clone()));
    }
    Ok(())
}

/// Writes an agent's policy and opens its spend records, so the first payment does not carry the
/// rent of new entries.
fn put_agent(env: &Env, policy: &AgentPolicy) {
    let agent = policy.agent.clone();
    put_persistent(env, &DataKey::AgentPolicyKey(agent.clone()), policy);
    put_persistent(
        env,
        &DataKey::DelegateSigner(agent.clone()),
        &!policy.revoked,
    );
    let window_key = DataKey::AgentSpendWindow(agent.clone());
    if !env.storage().persistent().has(&window_key) {
        put_persistent(env, &window_key, &SpendWindow::new(env));
        put_persistent(env, &DataKey::AgentLastTx(agent), &0u64);
    }
}

/// From here on only the guardian decides about this agent.
fn end_employment(env: &Env, agent: &Address) {
    env.storage()
        .persistent()
        .remove(&DataKey::HiredBy(agent.clone()));
}

/// Ends every helper this agent hired so far.
fn dismiss_helpers(env: &Env, agent: &Address) {
    let revocations = employment(env, agent).revocations.saturating_add(1);
    put_persistent(env, &DataKey::Revocations(agent.clone()), &revocations);
}

fn verify_and_advance_pq_nonce(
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

/// Credits `amount` to the three treasury buckets and to `SubAccountTotal(muxed_id, token)`.
///
/// When `use_default_split_only` is true, any custom `SubAccount(muxed_id)` split rule is
/// ignored and the conservative vault-wide `DefaultSplit` is applied. Entry points that do not
/// carry the depositor's own authorization (e.g. `reconcile_direct_muxed_deposit`) MUST pass
/// `true` so even the registered reconciler can never route untracked funds through a
/// high-`hot_bps` sub-account rule to inflate the agent-accessible `AgentHot` bucket.
fn apply_waterfall_credit(
    env: &Env,
    muxed_id: u64,
    token: &Address,
    amount: i128,
    use_default_split_only: bool,
) -> Result<(i128, i128, i128), TreasuryError> {
    let default_split: SplitRule = env
        .storage()
        .instance()
        .get(&DataKey::DefaultSplit)
        .unwrap();
    let split = if use_default_split_only {
        default_split
    } else {
        match env
            .storage()
            .persistent()
            .get::<DataKey, SubAccountConfig>(&DataKey::SubAccount(muxed_id))
        {
            Some(cfg) if cfg.active => cfg.split,
            _ => default_split,
        }
    };

    let (cold, reserve, hot) = split
        .partition(amount)
        .ok_or(TreasuryError::ArithmeticOverflow)?;

    let cold_key = DataKey::BucketBalance(Bucket::ColdPq, token.clone());
    let reserve_key = DataKey::BucketBalance(Bucket::TaxReserve, token.clone());
    let hot_key = DataKey::BucketBalance(Bucket::AgentHot, token.clone());
    let total_key = DataKey::TotalTracked(token.clone());
    let sub_key = DataKey::SubAccountTotal(muxed_id, token.clone());

    let prev_cold: i128 = env.storage().persistent().get(&cold_key).unwrap_or(0);
    let prev_reserve: i128 = env.storage().persistent().get(&reserve_key).unwrap_or(0);
    let prev_hot: i128 = env.storage().persistent().get(&hot_key).unwrap_or(0);
    let prev_total: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
    let prev_sub: i128 = env.storage().persistent().get(&sub_key).unwrap_or(0);

    put_persistent(
        env,
        &cold_key,
        &prev_cold
            .checked_add(cold)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &reserve_key,
        &prev_reserve
            .checked_add(reserve)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &hot_key,
        &prev_hot
            .checked_add(hot)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &total_key,
        &prev_total
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );
    put_persistent(
        env,
        &sub_key,
        &prev_sub
            .checked_add(amount)
            .ok_or(TreasuryError::ArithmeticOverflow)?,
    );

    DepositSplitEvent {
        muxed_id,
        token: token.clone(),
        amount,
        cold,
        reserve,
        hot,
    }
    .publish(env);
    bump_instance_ttl(env);

    Ok((cold, reserve, hot))
}

/// Delegated CAP-71 policy of `__check_auth` (signature `None`): checks every authorization
/// context against the scope rules, the lockdown flag and each signing delegate's registration,
/// expiry, allowlist and USD limits, and debits `AgentHot` for direct `SAC.transfer` contexts.
///
/// `__check_auth` runs the same two phases (reading `env.custom_account().get_delegated_signers()`
/// in between) and then forwards authentication to every delegate with `delegate_auth`. This
/// wrapper is public so tests can run it inside
/// the vault's contract frame and assert the exact `TreasuryError`; an auth failure seen through
/// `require_auth` only surfaces as a generic host auth error. It is not a contract entry point.
pub fn authorize_delegated_contexts(
    env: &Env,
    auth_contexts: &Vec<Context>,
    delegates: &Vec<Address>,
) -> Result<(), TreasuryError> {
    let spends = check_delegated_scope(env, auth_contexts)?;
    enforce_delegate_limits(env, &spends, delegates)
}

/// Policy of `__check_auth` for an agent that signed with its own Ed25519 key. The signature itself
/// is already verified. Public for the same reason as [`authorize_delegated_contexts`].
pub fn authorize_agent_key(
    env: &Env,
    auth_contexts: &Vec<Context>,
    public_key: BytesN<32>,
) -> Result<(), TreasuryError> {
    let agent = Address::from_payload(env, AddressPayload::AccountIdPublicKeyEd25519(public_key));
    let spends = check_delegated_scope(env, auth_contexts)?;
    let policy: AgentPolicy = env
        .storage()
        .persistent()
        .get(&DataKey::AgentPolicyKey(agent.clone()))
        .ok_or(TreasuryError::DelegateNotAuthorized)?;
    if !policy.key_signs {
        return Err(TreasuryError::DelegateNotAuthorized);
    }
    enforce_delegate_limits(env, &spends, &Vec::from_array(env, [agent]))
}

/// Phase 1 of the delegated path: scope rules and the lockdown flag. Runs before the delegated
/// signers are read, so an out-of-scope request fails without touching any delegate state.
fn check_delegated_scope(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<Vec<DelegatedSpend>, TreasuryError> {
    // A delegated agent may only authorize `agent_spend` on this vault or a bounded direct
    // `transfer(vault, to, amount)` on a guardian-registered token. It can never approve, transfer_from or burn from the vault,
    // call any pq_* entry point, or touch an unregistered contract.
    let spends = delegated_spends(env, auth_contexts)?;
    ensure_not_frozen(env)?;
    Ok(spends)
}

/// Phase 2 of the delegated path: each signing delegate's registration, expiry, allowlist and
/// USD limits, then the `AgentHot` debit of every direct `SAC.transfer`.
fn enforce_delegate_limits(
    env: &Env,
    spends: &Vec<DelegatedSpend>,
    delegates: &Vec<Address>,
) -> Result<(), TreasuryError> {
    if delegates.is_empty() {
        return Err(TreasuryError::DelegateNotAuthorized);
    }

    let self_addr = env.current_contract_address();
    let now = env.ledger().timestamp();
    for delegate in delegates.iter() {
        if delegate == self_addr {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let registered: bool = env
            .storage()
            .persistent()
            .get(&DataKey::DelegateSigner(delegate.clone()))
            .unwrap_or(false);
        if !registered {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let policy: AgentPolicy = env
            .storage()
            .persistent()
            .get(&DataKey::AgentPolicyKey(delegate.clone()))
            .ok_or(TreasuryError::DelegateNotAuthorized)?;
        if policy.revoked || now > policy.expires_at {
            return Err(TreasuryError::AgentRevokedOrExpired);
        }
    }

    // Recipients come first, for every spend: a payment to a stranger is refused before anything
    // is priced. A payment the guardian approved for this delegate skips the list and the budget,
    // once; the pairs that still have to fit the budget are `(spend, delegate)` indexes.
    let mut to_charge: Vec<(u32, u32)> = Vec::new(env);
    for (s, (to, token, amount, _, _)) in (0u32..).zip(spends.iter()) {
        for (d, delegate) in (0u32..).zip(delegates.iter()) {
            if take_approval(env, &delegate, &token, &to, amount) {
                continue;
            }
            let policy: AgentPolicy = env
                .storage()
                .persistent()
                .get(&DataKey::AgentPolicyKey(delegate.clone()))
                .ok_or(TreasuryError::DelegateNotAuthorized)?;
            check_recipient(env, &delegate, &policy, &to)?;
            to_charge.push_back((s, d));
        }
    }

    // Per-delegate USD limits: every spend is priced once with the guardian-registered
    // symbol, then charged against each signing delegate's own per-tx cap, daily cap and
    // velocity (`AgentSpendWindow(delegate)`, `AgentLastTx(delegate)`). `agent_spend`
    // separately charges the vault-level policy (`agent = vault`), so a delegated
    // `agent_spend` must fit both budgets.
    //
    // Firewall invariant: a direct `SAC.transfer` is debited from `AgentHot` (and
    // `TotalTracked`) right here, before the token contract moves the funds, and fails with
    // `InsufficientBucketBalance` when `AgentHot` is short. `agent_spend` contexts are not
    // debited here because `agent_spend` debits `AgentHot` itself (no double debit).
    for (s, (_, token, amount, asset_symbol, direct_transfer)) in (0u32..).zip(spends.iter()) {
        let usd_e7 = price_spend_usd_e7(env, &token, &asset_symbol, amount)?;
        let mut within_limits = false;
        for (d, delegate) in (0u32..).zip(delegates.iter()) {
            if !to_charge.contains((s, d)) {
                continue;
            }
            within_limits = true;
            let policy: AgentPolicy = env
                .storage()
                .persistent()
                .get(&DataKey::AgentPolicyKey(delegate.clone()))
                .ok_or(TreasuryError::DelegateNotAuthorized)?;
            charge_agent_limits(env, &delegate, &policy, usd_e7, now)?;
        }
        if direct_transfer {
            if within_limits {
                charge_shared_budget(env, usd_e7)?;
            }
            debit_agent_hot(env, &token, amount)?;
        }
    }
    bump_instance_ttl(env);
    Ok(())
}

/// Token functions that spend this vault's own balance on the PQ path, next to `transfer`.
const SAC_APPROVE_FN: &str = "approve";
const SAC_BURN_FN: &str = "burn";
/// Live guardian-signed allowances one token may have at a time (bounds the reconcile loop).
const MAX_PQ_SPENDERS: u32 = 8;

/// A PQ-authorized token call that spends this vault's balance.
struct PqOutflow {
    token: Address,
    amount: i128,
    /// `approve`: `(spender, expiration_ledger)`. The spender pulls the funds later, without this
    /// vault's `__check_auth`.
    allowance: Option<(Address, u32)>,
}

/// Extracts the outflow of one authorized context, or `None` when it does not spend this
/// vault's balance: `transfer(vault, to, amount)`, `burn(vault, amount)` or
/// `approve(vault, spender, amount, expiration_ledger)` with `amount > 0`.
fn pq_outflow(env: &Env, ctx: &Context) -> Result<Option<PqOutflow>, TreasuryError> {
    let call = match ctx {
        Context::Contract(call) => call,
        _ => return Ok(None),
    };
    let self_addr = env.current_contract_address();
    if call.contract == self_addr {
        return Ok(None);
    }
    let argc = call.args.len();
    let (amount_idx, is_approve) = if call.fn_name == Symbol::new(env, SAC_TRANSFER_FN) && argc == 3
    {
        (2, false)
    } else if call.fn_name == Symbol::new(env, SAC_BURN_FN) && argc == 2 {
        (1, false)
    } else if call.fn_name == Symbol::new(env, SAC_APPROVE_FN) && argc == 4 {
        (2, true)
    } else {
        return Ok(None);
    };
    let from = call
        .args
        .get(0)
        .and_then(|val| Address::try_from_val(env, &val).ok());
    if from != Some(self_addr) {
        return Ok(None);
    }
    // The vault's own funds with an unreadable amount: fail closed.
    let amount = call
        .args
        .get(amount_idx)
        .and_then(|val| i128::try_from_val(env, &val).ok())
        .ok_or(TreasuryError::InvalidAmount)?;
    if amount <= 0 {
        return Ok(None);
    }
    let allowance = if is_approve {
        let spender = call
            .args
            .get(1)
            .and_then(|val| Address::try_from_val(env, &val).ok())
            .ok_or(TreasuryError::InvalidDestination)?;
        let expiration_ledger = call
            .args
            .get(3)
            .and_then(|val| u32::try_from_val(env, &val).ok())
            .ok_or(TreasuryError::InvalidAmount)?;
        Some((spender, expiration_ledger))
    } else {
        None
    };
    Ok(Some(PqOutflow {
        token: call.contract.clone(),
        amount,
        allowance,
    }))
}

/// Records a guardian-signed allowance so `reconcile_direct_muxed_deposit` never credits funds a
/// live allowance can still pull. Expired entries are dropped first.
fn record_pq_spender(
    env: &Env,
    token: &Address,
    spender: Address,
    expiration_ledger: u32,
) -> Result<(), TreasuryError> {
    let key = DataKey::PqSpenders(token.clone());
    let known: Map<Address, u32> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Map::new(env));
    let now = env.ledger().sequence();
    let mut live: Map<Address, u32> = Map::new(env);
    for (addr, expires) in known.iter() {
        if expires >= now {
            live.set(addr, expires);
        }
    }
    live.set(spender, expiration_ledger);
    if live.len() > MAX_PQ_SPENDERS {
        return Err(TreasuryError::TooManyAllowances);
    }
    put_persistent(env, &key, &live);
    Ok(())
}

/// Funds of `token` that live guardian-signed allowances can still pull out of this vault.
fn live_pq_allowances(
    env: &Env,
    token: &Address,
    client: &token::Client,
) -> Result<i128, TreasuryError> {
    let spenders: Map<Address, u32> = env
        .storage()
        .persistent()
        .get(&DataKey::PqSpenders(token.clone()))
        .unwrap_or_else(|| Map::new(env));
    let vault = env.current_contract_address();
    let mut total: i128 = 0;
    for spender in spenders.keys().iter() {
        total = total
            .checked_add(client.allowance(&vault, &spender))
            .ok_or(TreasuryError::ArithmeticOverflow)?;
    }
    Ok(total)
}

/// Debits a PQ-signed outflow from `ColdPq` first, then `AgentHot`, then (only once it is
/// unlocked) `TaxReserve`, and lowers `TotalTracked` by the debited sum. A transfer above every
/// tracked bucket comes from untracked balance and has no bucket to debit.
fn debit_pq_outflow(
    env: &Env,
    token: &Address,
    amount: i128,
    reserve_locked: bool,
) -> Result<(), TreasuryError> {
    let mut remaining = amount;
    let mut debited: i128 = 0;
    let mut order: Vec<Bucket> = Vec::new(env);
    order.push_back(Bucket::ColdPq);
    order.push_back(Bucket::AgentHot);
    if !reserve_locked {
        order.push_back(Bucket::TaxReserve);
    }
    for bucket in order.iter() {
        if remaining == 0 {
            break;
        }
        let key = DataKey::BucketBalance(bucket, token.clone());
        let balance: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if balance <= 0 {
            continue;
        }
        let take = if balance < remaining {
            balance
        } else {
            remaining
        };
        put_persistent(
            env,
            &key,
            &balance
                .checked_sub(take)
                .ok_or(TreasuryError::ArithmeticOverflow)?,
        );
        remaining -= take;
        debited = debited
            .checked_add(take)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
    }
    if debited > 0 {
        let total_key = DataKey::TotalTracked(token.clone());
        let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
        let next = tracked
            .checked_sub(debited)
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        put_persistent(env, &total_key, &next.max(0));
    }
    Ok(())
}

/// Bucket firewall of the PQ guardian path of `__check_auth`.
///
/// Every context that spends this vault's balance (see [`pq_outflow`]) is charged to the buckets
/// here, before the token moves anything:
/// - before `tax_unlock_timestamp`, with `TaxReserve > 0`, the amount must fit in
///   `ColdPq + AgentHot`, otherwise `TaxReserveLocked` (#16), the same rule as `pq_withdraw`;
/// - an `approve` is charged when it is granted, because the spender's later `transfer_from`
///   never reaches this function. It must be fully covered by spendable buckets, otherwise
///   `InsufficientBucketBalance` (#15), so an allowance signed before a deposit cannot reach the
///   reserve that deposit funds. Once an allowance expires or is revoked, its unused part is
///   untracked balance that `reconcile_direct_muxed_deposit` puts back into the buckets.
fn enforce_pq_bucket_firewall(
    env: &Env,
    auth_contexts: &Vec<Context>,
) -> Result<(), TreasuryError> {
    let unlock_ts: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TaxUnlockTimestamp)
        .unwrap_or(0);
    let before_unlock = env.ledger().timestamp() < unlock_ts;
    for ctx in auth_contexts.iter() {
        let Some(outflow) = pq_outflow(env, &ctx)? else {
            continue;
        };
        let read = |bucket: Bucket| -> i128 {
            env.storage()
                .persistent()
                .get(&DataKey::BucketBalance(bucket, outflow.token.clone()))
                .unwrap_or(0)
        };
        let reserve = read(Bucket::TaxReserve);
        let reserve_locked = before_unlock && reserve > 0;
        let mut spendable = read(Bucket::ColdPq)
            .checked_add(read(Bucket::AgentHot))
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        if !reserve_locked {
            spendable = spendable
                .checked_add(reserve)
                .ok_or(TreasuryError::ArithmeticOverflow)?;
        }
        if outflow.amount > spendable {
            if reserve_locked {
                return Err(TreasuryError::TaxReserveLocked);
            }
            if outflow.allowance.is_some() {
                return Err(TreasuryError::InsufficientBucketBalance);
            }
        }
        if let Some((spender, expiration_ledger)) = outflow.allowance {
            record_pq_spender(env, &outflow.token, spender, expiration_ledger)?;
        }
        debit_pq_outflow(env, &outflow.token, outflow.amount, reserve_locked)?;
    }
    bump_instance_ttl(env);
    Ok(())
}

#[contractimpl]
impl ParsecTreasury {
    pub fn __constructor(
        env: Env,
        guardian: PqKeyCommitment,
        price_guard: Address,
        default_split: SplitRule,
        tax_unlock_timestamp: u64,
        fleet_manager: Option<Address>,
    ) -> Result<(), TreasuryError> {
        if !default_split.is_valid() {
            return Err(TreasuryError::InvalidSplitRule);
        }
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::PqNonce, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::PriceGuard, &price_guard);
        env.storage()
            .instance()
            .set(&DataKey::FleetManager, &fleet_manager);
        env.storage().instance().set(&DataKey::LockedDown, &false);
        env.storage()
            .instance()
            .set(&DataKey::TaxUnlockTimestamp, &tax_unlock_timestamp);
        env.storage()
            .instance()
            .set(&DataKey::DefaultSplit, &default_split);
        bump_instance_ttl(&env);
        Ok(())
    }

    /// Guardian-signed binding of a token contract to the oracle symbol `agent_spend` prices it
    /// with. Re-registering a token overwrites its symbol (for example after a feed rename).
    /// The token is asked for its decimals here, once, so a dollar limit means dollars for a token
    /// with 6 or 18 decimals too.
    pub fn pq_register_token(
        env: Env,
        token: Address,
        asset_symbol: Symbol,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let mut raw = token.clone().to_xdr(&env);
        raw.append(&asset_symbol.clone().to_xdr(&env));
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_pq_nonce(&env, b"reg_token", nonce, &payload_hash, &pq_sig)?;

        let decimals = match token::Client::new(&env, &token).try_decimals() {
            Ok(Ok(d)) if d <= MAX_TOKEN_DECIMALS => d,
            _ => return Err(TreasuryError::TokenDecimalsUnsupported),
        };
        let decimals_key = DataKey::TokenDecimals(token.clone());
        if decimals == STELLAR_DECIMALS {
            env.storage().persistent().remove(&decimals_key);
        } else {
            put_persistent(&env, &decimals_key, &decimals);
        }
        put_persistent(&env, &DataKey::TokenSymbol(token.clone()), &asset_symbol);
        let mut tokens: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Tokens)
            .unwrap_or(Vec::new(&env));
        if !tokens.contains(&token) {
            tokens.push_back(token.clone());
            env.storage().instance().set(&DataKey::Tokens, &tokens);
        }
        TokenRegisteredEvent {
            token,
            asset_symbol,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn register_subaccount(
        env: Env,
        muxed_id: u64,
        label: Symbol,
        split: SplitRule,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if !split.is_valid() {
            return Err(TreasuryError::InvalidSplitRule);
        }
        let mut raw = Bytes::from_array(&env, &muxed_id.to_be_bytes());
        raw.append(&label.clone().to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &split.cold_bps.to_be_bytes()));
        raw.append(&Bytes::from_array(&env, &split.reserve_bps.to_be_bytes()));
        raw.append(&Bytes::from_array(&env, &split.hot_bps.to_be_bytes()));
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_pq_nonce(&env, b"reg_sub", nonce, &payload_hash, &pq_sig)?;

        put_persistent(
            &env,
            &DataKey::SubAccount(muxed_id),
            &SubAccountConfig {
                label,
                split,
                active: true,
            },
        );
        Ok(())
    }

    pub fn deposit_muxed(
        env: Env,
        from: Address,
        to: MuxedAddress,
        token: Address,
        amount: i128,
    ) -> Result<(), TreasuryError> {
        from.require_auth();
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        if to.address() != env.current_contract_address() {
            return Err(TreasuryError::InvalidDestination);
        }

        let muxed_id = to.id().unwrap_or(0);
        token::Client::new(&env, &token).transfer(&from, &to, &amount);
        // `from.require_auth()` explicitly chose this sub-account, so custom split rules apply.
        apply_waterfall_credit(&env, muxed_id, &token, amount, false)?;
        Ok(())
    }

    /// Guardian-signed (`set_recon`) registration of the single address allowed to call
    /// `reconcile_direct_muxed_deposit` (typically the deployer or the API relayer).
    pub fn pq_set_reconciler(
        env: Env,
        reconciler: Address,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &reconciler.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"set_recon", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Reconciler, &reconciler);
        ReconcilerSetEvent { reconciler, nonce }.publish(&env);
        Ok(())
    }

    /// Credits an untracked direct SAC transfer to `W... #muxed_id` with the conservative
    /// `DefaultSplit`. Only the guardian-registered `Reconciler` may call it, so a third party
    /// cannot attribute untracked balance to arbitrary sub-accounts or burn arbitrary `tx_ref`
    /// values. `tx_ref` is a replay key chosen by the reconciler (the deposit transaction hash).
    /// Funds that a live guardian-signed allowance can still pull are never credited.
    pub fn reconcile_direct_muxed_deposit(
        env: Env,
        muxed_id: u64,
        token: Address,
        amount: i128,
        tx_ref: BytesN<32>,
    ) -> Result<(), TreasuryError> {
        let reconciler: Address = env
            .storage()
            .instance()
            .get(&DataKey::Reconciler)
            .ok_or(TreasuryError::ReconcilerNotSet)?;
        reconciler.require_auth();
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        let rec_key = DataKey::ReconciledTx(tx_ref);
        if env.storage().persistent().has(&rec_key) {
            return Err(TreasuryError::AlreadyReconciled);
        }

        let token_client = token::Client::new(&env, &token);
        let actual_balance = token_client.balance(&env.current_contract_address());
        let tracked: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::TotalTracked(token.clone()))
            .unwrap_or(0);
        let untracked = actual_balance
            .checked_sub(tracked)
            .and_then(|v| {
                live_pq_allowances(&env, &token, &token_client)
                    .ok()
                    .and_then(|allowed| v.checked_sub(allowed))
            })
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        if untracked < amount {
            return Err(TreasuryError::InsufficientUntrackedBalance);
        }

        put_persistent(&env, &rec_key, &true);
        // Reconciler sweep: always apply the conservative DefaultSplit (defense in depth).
        apply_waterfall_credit(&env, muxed_id, &token, amount, true)?;
        Ok(())
    }

    pub fn pq_set_agent_policy(
        env: Env,
        policy: AgentPolicy,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if policy.daily_usd_cap_e7 < 0 || policy.per_tx_usd_cap_e7 < 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        let payload_hash = hash_bytes(&env, &policy.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"set_agent", nonce, &payload_hash, &pq_sig)?;

        put_agent(&env, &policy);
        end_employment(&env, &policy.agent);
        if policy.revoked {
            dismiss_helpers(&env, &policy.agent);
        }
        Ok(())
    }

    /// An agent shares its own budget with a helper, without the guardian. The helper's limits must
    /// fit inside the agent's, and every payment of the helper counts against both. The agent
    /// changes them by calling again and takes them back with `revoked`. A helper hires nobody.
    pub fn set_helper(env: Env, agent: Address, helper: AgentPolicy) -> Result<(), TreasuryError> {
        agent.require_auth();
        ensure_not_frozen(&env)?;
        let own = live_policy(&env, &agent)?;
        let storage = env.storage().persistent();
        if storage.has(&DataKey::HiredBy(agent.clone())) {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let who = helper.agent.clone();
        if who == env.current_contract_address() {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let hired_key = DataKey::HiredBy(who.clone());
        let mine = storage
            .get::<_, Employment>(&hired_key)
            .is_some_and(|job| job.agent == agent);
        if storage.has(&DataKey::AgentPolicyKey(who.clone())) && !mine {
            return Err(TreasuryError::NotYourHelper);
        }
        if helper.daily_usd_cap_e7 < 0 || helper.per_tx_usd_cap_e7 < 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        if helper.daily_usd_cap_e7 > own.daily_usd_cap_e7
            || helper.per_tx_usd_cap_e7 > own.per_tx_usd_cap_e7
            || helper.expires_at > own.expires_at
            || (helper.key_signs && !own.key_signs)
            || helper.allowlist.iter().any(|p| !own.allowlist.contains(p))
        {
            return Err(TreasuryError::BeyondOwnBudget);
        }
        put_agent(&env, &helper);
        put_persistent(&env, &hired_key, &employment(&env, &agent));
        HelperSetEvent {
            agent,
            helper: who,
            per_tx_usd_cap_e7: helper.per_tx_usd_cap_e7,
            daily_usd_cap_e7: helper.daily_usd_cap_e7,
            expires_at: helper.expires_at,
            revoked: helper.revoked,
        }
        .publish(&env);
        Ok(())
    }

    /// The agent whose budget this one shares, while it may pay as its helper.
    pub fn get_employer(env: Env, helper: Address) -> Option<Address> {
        let hired = employer(&env, &helper).ok()?;
        hired.map(|(agent, _)| agent)
    }

    pub fn pq_revoke_agent(
        env: Env,
        agent: Address,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &agent.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"rev_agent", nonce, &payload_hash, &pq_sig)?;

        if let Some(mut policy) = env
            .storage()
            .persistent()
            .get::<DataKey, AgentPolicy>(&DataKey::AgentPolicyKey(agent.clone()))
        {
            policy.revoked = true;
            put_persistent(&env, &DataKey::AgentPolicyKey(agent.clone()), &policy);
        }
        put_persistent(&env, &DataKey::DelegateSigner(agent.clone()), &false);
        end_employment(&env, &agent);
        dismiss_helpers(&env, &agent);
        Ok(())
    }

    /// Guardian-signed list of the sub-accounts (`M...` or `W...` ids) this agent may pay at one
    /// recipient of its allowlist. An empty list takes the entry away: only the plain address is
    /// paid again.
    pub fn pq_set_payee_ids(
        env: Env,
        agent: Address,
        payee: Address,
        ids: Vec<u64>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if ids.len() > MAX_PAYEE_IDS {
            return Err(TreasuryError::TooManyPayeeIds);
        }
        let mut raw = agent.clone().to_xdr(&env);
        raw.append(&payee.clone().to_xdr(&env));
        raw.append(&ids.clone().to_xdr(&env));
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_pq_nonce(&env, b"payee_ids", nonce, &payload_hash, &pq_sig)?;

        let key = DataKey::PayeeIds(agent.clone(), payee.clone());
        if ids.is_empty() {
            env.storage().persistent().remove(&key);
        } else {
            put_persistent(&env, &key, &ids);
        }
        PayeeIdsSetEvent {
            agent,
            payee,
            ids,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed yes to one exact payment that the agent's own limits refuse: this agent,
    /// token, recipient and amount, once, until `valid_until`. It may go to a recipient that is not
    /// on the list and be above both dollar limits, and it does not use up the agent's budget.
    /// `AgentHot`, an expired or revoked agent and a freeze still stop it, and a freeze voids it.
    pub fn pq_approve_payment(
        env: Env,
        approval: PaymentApproval,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &approval.clone().to_xdr(&env));
        let PaymentApproval {
            agent,
            token,
            to,
            amount,
            valid_until,
        } = approval;
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        let open_secs = valid_until
            .checked_sub(env.ledger().timestamp())
            .filter(|secs| *secs > 0 && *secs <= MAX_APPROVAL_SECS)
            .ok_or(TreasuryError::InvalidValidity)?;
        verify_and_advance_pq_nonce(&env, b"approve_pay", nonce, &payload_hash, &pq_sig)?;

        let key = DataKey::ApprovedPayment(payment_hash(&env, &agent, &token, &to, amount));
        env.storage()
            .temporary()
            .set(&key, &(valid_until, approval_epoch(&env)));
        let ledgers = (open_secs / MIN_SECS_PER_LEDGER + 1) as u32;
        env.storage().temporary().extend_ttl(&key, ledgers, ledgers);
        PaymentApprovedEvent {
            agent,
            token,
            to_addr: to.address(),
            to_muxed_id: to.id(),
            amount,
            valid_until,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed choice of the switch this vault obeys: any contract that answers
    /// `is_lockdown_active`, such as a `parsec-kill-switch` shared by all vaults of one owner, or
    /// `None` for no switch. A contract that does not answer is refused, because it would freeze
    /// the vault at once.
    pub fn pq_set_fleet(
        env: Env,
        fleet_manager: Option<Address>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &fleet_manager.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"set_fleet", nonce, &payload_hash, &pq_sig)?;
        if let Some(fleet) = &fleet_manager {
            if !matches!(
                FleetFreezeClient::new(&env, fleet).try_is_lockdown_active(),
                Ok(Ok(_))
            ) {
                return Err(TreasuryError::FleetNotReadable);
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::FleetManager, &fleet_manager);
        FleetSetEvent {
            fleet_manager,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Makes everything void that was still open when the vault was stopped: approved payments that
    /// were not made and allowances that were not used. The vault's own freeze does this by itself.
    /// After a stop by a switch or a card anybody may ask for it, because it can only take away.
    pub fn cancel_pending(env: Env) -> Result<(), TreasuryError> {
        if ensure_not_frozen(&env).is_ok() {
            return Err(TreasuryError::NotFrozen);
        }
        cancel_pending(&env);
        Ok(())
    }

    /// Guardian-signed choice to count this vault's payments against the cap that all wallets of
    /// the owner share (`pq_set_shared_cap` of the switch). While it is on, a payment the switch
    /// does not count is refused.
    pub fn pq_share_budget(
        env: Env,
        shares: bool,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &shares.to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"share_cap", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::SharesBudget, &shares);
        BudgetSharedEvent { shares, nonce }.publish(&env);
        Ok(())
    }

    /// Sets `amount` of `ColdPq` aside for whoever reports this agent's key as leaked. 0 takes the
    /// reward back. One report uses it up.
    pub fn pq_set_leak_reward(
        env: Env,
        agent: Address,
        token: Address,
        amount: i128,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if amount < 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        let mut raw = agent.clone().to_xdr(&env);
        raw.append(&token.clone().to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &amount.to_be_bytes()));
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_pq_nonce(&env, b"leak_reward", nonce, &payload_hash, &pq_sig)?;

        let storage = env.storage().persistent();
        let key = DataKey::LeakRewardFor(agent.clone());
        if let Some(old) = storage.get::<_, LeakReward>(&key) {
            let cold_key = DataKey::BucketBalance(Bucket::ColdPq, old.token);
            let cold: i128 = storage.get(&cold_key).unwrap_or(0);
            put_persistent(
                &env,
                &cold_key,
                &cold
                    .checked_add(old.amount)
                    .ok_or(TreasuryError::ArithmeticOverflow)?,
            );
            storage.remove(&key);
        }
        if amount > 0 {
            // The reward stays in `TotalTracked`, so nobody can count it as a new deposit.
            let cold_key = DataKey::BucketBalance(Bucket::ColdPq, token.clone());
            let cold: i128 = storage.get(&cold_key).unwrap_or(0);
            if cold < amount {
                return Err(TreasuryError::InsufficientBucketBalance);
            }
            put_persistent(&env, &cold_key, &(cold - amount));
            put_persistent(
                &env,
                &key,
                &LeakReward {
                    token: token.clone(),
                    amount,
                },
            );
        }
        LeakRewardSetEvent {
            agent,
            token,
            amount,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Whoever holds an agent's key signs "this key leaked" with it
    /// ([`parsec_types::build_leak_report_message`]). The agent can never pay again, and the reward
    /// goes to the address inside the signature. Only the guardian can let a new key in.
    pub fn report_leaked_key(
        env: Env,
        agent_key: BytesN<32>,
        finder: Address,
        signature: BytesN<64>,
    ) -> Result<Option<LeakReward>, TreasuryError> {
        ensure_not_frozen(&env)?;
        let vault = env.current_contract_address();
        if finder == vault {
            return Err(TreasuryError::InvalidDestination);
        }
        let agent = Address::from_payload(
            &env,
            AddressPayload::AccountIdPublicKeyEd25519(agent_key.clone()),
        );
        let storage = env.storage().persistent();
        let policy_key = DataKey::AgentPolicyKey(agent.clone());
        let mut policy: AgentPolicy = storage
            .get(&policy_key)
            .ok_or(TreasuryError::AgentNotFound)?;
        if !policy.key_signs {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        if policy.revoked || env.ledger().timestamp() > policy.expires_at {
            return Err(TreasuryError::AgentRevokedOrExpired);
        }
        env.crypto().ed25519_verify(
            &agent_key,
            &build_leak_report_message(&env, &vault, &finder),
            &signature,
        );

        policy.revoked = true;
        put_persistent(&env, &policy_key, &policy);
        put_persistent(&env, &DataKey::DelegateSigner(agent.clone()), &false);
        end_employment(&env, &agent);
        dismiss_helpers(&env, &agent);
        let reward_key = DataKey::LeakRewardFor(agent.clone());
        let reward: Option<LeakReward> = storage.get(&reward_key);
        if let Some(LeakReward { token, amount }) = &reward {
            storage.remove(&reward_key);
            let total_key = DataKey::TotalTracked(token.clone());
            let tracked: i128 = storage.get(&total_key).unwrap_or(0);
            put_persistent(
                &env,
                &total_key,
                &tracked
                    .checked_sub(*amount)
                    .ok_or(TreasuryError::ArithmeticOverflow)?,
            );
            token::Client::new(&env, token).transfer(&vault, &finder, amount);
        }
        bump_instance_ttl(&env);
        KeyLeakReportedEvent {
            agent,
            finder,
            reward: reward.clone(),
        }
        .publish(&env);
        Ok(reward)
    }

    /// The reward for reporting this agent's key, if the guardian set one aside.
    pub fn get_leak_reward(env: Env, agent: Address) -> Option<LeakReward> {
        env.storage()
            .persistent()
            .get(&DataKey::LeakRewardFor(agent))
    }

    pub fn shares_budget(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::SharesBudget)
            .unwrap_or(false)
    }

    pub fn agent_spend(
        env: Env,
        agent: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
        asset_symbol: Symbol,
    ) -> Result<i128, TreasuryError> {
        agent.require_auth();
        ensure_not_frozen(&env)?;
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }

        // Fail fast on an unregistered or spoofed symbol before touching the policy.
        let registered_symbol: Symbol = env
            .storage()
            .persistent()
            .get(&DataKey::TokenSymbol(token.clone()))
            .ok_or(TreasuryError::TokenNotRegistered)?;
        if registered_symbol != asset_symbol {
            return Err(TreasuryError::InvalidAssetSymbol);
        }

        let policy = live_policy(&env, &agent)?;
        let now = env.ledger().timestamp();

        let to_addr = to.address();
        let approved = take_approval(&env, &agent, &token, &to, amount);
        if !approved {
            check_recipient(&env, &agent, &policy, &to)?;
        }

        // `charge_agent_limits` enforces velocity, the per-tx cap and the daily cap.
        let usd_e7 = price_spend_usd_e7(&env, &token, &asset_symbol, amount)?;
        if !approved {
            charge_agent_limits(&env, &agent, &policy, usd_e7, now)?;
            charge_shared_budget(&env, usd_e7)?;
        }
        let hot_key = DataKey::BucketBalance(Bucket::AgentHot, token.clone());
        let hot_balance: i128 = env.storage().persistent().get(&hot_key).unwrap_or(0);
        if hot_balance < amount {
            return Err(TreasuryError::InsufficientBucketBalance);
        }

        let total_key = DataKey::TotalTracked(token.clone());
        let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);

        put_persistent(
            &env,
            &hot_key,
            &hot_balance
                .checked_sub(amount)
                .ok_or(TreasuryError::ArithmeticOverflow)?,
        );
        put_persistent(
            &env,
            &total_key,
            &tracked
                .checked_sub(amount)
                .ok_or(TreasuryError::ArithmeticOverflow)?,
        );
        bump_persistent_ttl(&env, &DataKey::TokenSymbol(token.clone()));
        bump_instance_ttl(&env);

        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);

        AgentSpendEvent {
            agent,
            token,
            to_addr,
            to_muxed_id: to.id(),
            amount,
            usd_e7,
        }
        .publish(&env);

        Ok(usd_e7)
    }

    pub fn pq_withdraw(
        env: Env,
        to: MuxedAddress,
        token: Address,
        bucket: Bucket,
        amount: i128,
        nonce: u64,
        pq_sig: PqSignaturePayload,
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

        let mut raw = to.clone().to_xdr(&env);
        raw.append(&token.clone().to_xdr(&env));
        raw.append(&bucket.to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &amount.to_be_bytes()));
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_pq_nonce(&env, b"withdraw", nonce, &payload_hash, &pq_sig)?;

        let bucket_key = DataKey::BucketBalance(bucket, token.clone());
        let bucket_bal: i128 = env.storage().persistent().get(&bucket_key).unwrap_or(0);
        if bucket_bal < amount {
            return Err(TreasuryError::InsufficientBucketBalance);
        }
        let total_key = DataKey::TotalTracked(token.clone());
        let tracked: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);

        put_persistent(
            &env,
            &bucket_key,
            &bucket_bal
                .checked_sub(amount)
                .ok_or(TreasuryError::ArithmeticOverflow)?,
        );
        put_persistent(
            &env,
            &total_key,
            &tracked
                .checked_sub(amount)
                .ok_or(TreasuryError::ArithmeticOverflow)?,
        );

        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
        Ok(())
    }

    pub fn pq_activate_lockdown(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"LOCKDOWN_ON"));
        verify_and_advance_pq_nonce(&env, b"lockdown", nonce, &payload_hash, &pq_sig)?;
        env.storage().instance().set(&DataKey::LockedDown, &true);
        cancel_pending(&env);
        LockdownChangedEvent {
            locked_down: true,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pq_lift_lockdown(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"LOCKDOWN_OFF"));
        verify_and_advance_pq_nonce(&env, b"unlock", nonce, &payload_hash, &pq_sig)?;
        env.storage().instance().set(&DataKey::LockedDown, &false);
        LockdownChangedEvent {
            locked_down: false,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &new_guardian.clone().to_xdr(&env));
        verify_and_advance_pq_nonce(&env, b"rot_guard", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Guardian, &new_guardian);
        GuardianRotatedEvent {
            new_pk_hash: new_guardian.pk_hash,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pq_detach_from_fleet(
        env: Env,
        pinned_wasm_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_array(&env, &pinned_wasm_hash.to_array()));
        verify_and_advance_pq_nonce(&env, b"detach", nonce, &payload_hash, &pq_sig)?;
        env.deployer()
            .update_current_contract(soroban_sdk::ContractExecutable::Wasm(pinned_wasm_hash));
        Ok(())
    }

    pub fn is_lockdown_image(_env: Env) -> bool {
        false
    }

    pub fn get_state(env: Env) -> TreasuryState {
        TreasuryState {
            guardian: env.storage().instance().get(&DataKey::Guardian).unwrap(),
            pq_nonce: env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0),
            price_guard: env.storage().instance().get(&DataKey::PriceGuard).unwrap(),
            fleet_manager: env
                .storage()
                .instance()
                .get(&DataKey::FleetManager)
                .unwrap_or(None),
            locked_down: env
                .storage()
                .instance()
                .get(&DataKey::LockedDown)
                .unwrap_or(false),
            tax_unlock_timestamp: env
                .storage()
                .instance()
                .get(&DataKey::TaxUnlockTimestamp)
                .unwrap_or(0),
            default_split: env
                .storage()
                .instance()
                .get(&DataKey::DefaultSplit)
                .unwrap(),
        }
    }

    pub fn get_guardian(env: Env) -> PqKeyCommitment {
        env.storage().instance().get(&DataKey::Guardian).unwrap()
    }

    pub fn get_nonce(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0)
    }

    /// Address allowed to call `reconcile_direct_muxed_deposit`, if the guardian set one.
    pub fn get_reconciler(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Reconciler)
    }

    pub fn get_bucket_balances(env: Env, token: Address) -> BucketBalances {
        BucketBalances {
            cold_pq: env
                .storage()
                .persistent()
                .get(&DataKey::BucketBalance(Bucket::ColdPq, token.clone()))
                .unwrap_or(0),
            tax_reserve: env
                .storage()
                .persistent()
                .get(&DataKey::BucketBalance(Bucket::TaxReserve, token.clone()))
                .unwrap_or(0),
            agent_hot: env
                .storage()
                .persistent()
                .get(&DataKey::BucketBalance(Bucket::AgentHot, token.clone()))
                .unwrap_or(0),
            total_tracked: env
                .storage()
                .persistent()
                .get(&DataKey::TotalTracked(token))
                .unwrap_or(0),
        }
    }

    pub fn get_subaccount_total(env: Env, muxed_id: u64, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::SubAccountTotal(muxed_id, token))
            .unwrap_or(0)
    }

    pub fn get_agent_policy(env: Env, agent: Address) -> Option<AgentPolicy> {
        env.storage()
            .persistent()
            .get(&DataKey::AgentPolicyKey(agent))
    }

    /// Oracle symbol registered for `token` via `pq_register_token`, if any.
    pub fn get_token_symbol(env: Env, token: Address) -> Option<Symbol> {
        env.storage().persistent().get(&DataKey::TokenSymbol(token))
    }

    /// Decimals the vault counts `token` with, if it is registered.
    pub fn get_token_decimals(env: Env, token: Address) -> Option<u32> {
        let storage = env.storage().persistent();
        if !storage.has(&DataKey::TokenSymbol(token.clone())) {
            return None;
        }
        Some(
            storage
                .get(&DataKey::TokenDecimals(token))
                .unwrap_or(STELLAR_DECIMALS),
        )
    }

    /// Sub-accounts of `payee` this agent may pay; empty when only the plain address is allowed.
    pub fn get_payee_ids(env: Env, agent: Address, payee: Address) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::PayeeIds(agent, payee))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Until when the guardian's approval of exactly this payment is good, if there is one.
    pub fn get_payment_approval(
        env: Env,
        agent: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
    ) -> Option<u64> {
        let key = DataKey::ApprovedPayment(payment_hash(&env, &agent, &token, &to, amount));
        open_approval(&env, &key)
    }

    /// USD (e7) that `agent` spent in the last 24 hours and that still counts against its cap.
    pub fn get_agent_daily_spend(env: Env, agent: Address) -> i128 {
        env.storage()
            .persistent()
            .get::<DataKey, SpendWindow>(&DataKey::AgentSpendWindow(agent))
            .map_or(0, |window| {
                spent_in_window(&window, env.ledger().timestamp())
            })
    }

    /// True while no agent can spend from this vault: frozen by its own guardian or by its fleet.
    pub fn is_frozen(env: Env) -> bool {
        ensure_not_frozen(&env).is_err()
    }
}

#[contractimpl]
impl CustomAccountInterface for ParsecTreasury {
    /// Three kinds of signature reach this vault:
    /// - a map (`PqSignaturePayload`): the ML-DSA guardian;
    /// - a list with one `KeySignature`: an agent's own Ed25519 key, in the format of an ordinary
    ///   Stellar account, so any Stellar client can pay from the vault;
    /// - void: CAP-71 delegates.
    type Signature = Val;
    type Error = TreasuryError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Val,
        auth_contexts: Vec<Context>,
    ) -> Result<(), TreasuryError> {
        // PQ guardian path: an ML-DSA signature over the auth payload is the vault's sovereign
        // key and keeps working while the vault is locked down. It is still bound by the bucket
        // firewall (`enforce_pq_bucket_firewall`): before `tax_unlock_timestamp` it cannot
        // transfer or approve more than the unlocked buckets, and direct transfers are debited.
        if Map::<Val, Val>::try_from_val(&env, &signatures).is_ok() {
            let pq_sig = PqSignaturePayload::try_from_val(&env, &signatures)
                .map_err(|_| TreasuryError::PqAuthFailed)?;
            let guardian: PqKeyCommitment =
                env.storage().instance().get(&DataKey::Guardian).unwrap();
            let msg = Bytes::from_array(&env, &signature_payload.to_array());
            verify_pq_commitment_and_sig(&env, &guardian, &msg, &pq_sig)
                .map_err(|_| TreasuryError::PqAuthFailed)?;
            return enforce_pq_bucket_firewall(&env, &auth_contexts);
        }

        // Agent key path: the same scope, freeze, allowlist and USD limits as a CAP-71 delegate,
        // for an agent whose guardian-signed policy allows its key to sign directly.
        if let Ok(keys) = Vec::<KeySignature>::try_from_val(&env, &signatures) {
            if keys.len() != 1 {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            let key = keys.get_unchecked(0);
            let payload = Bytes::from_array(&env, &signature_payload.to_array());
            env.crypto()
                .ed25519_verify(&key.public_key, &payload, &key.signature);
            return authorize_agent_key(&env, &auth_contexts, key.public_key);
        }

        // Delegated CAP-71 path (see `authorize_delegated_contexts`). The delegated signers are
        // read only after the scope and lockdown checks pass.
        let spends = check_delegated_scope(&env, &auth_contexts)?;
        let delegates = env.custom_account().get_delegated_signers();
        enforce_delegate_limits(&env, &spends, &delegates)?;
        for delegate in delegates.iter() {
            env.custom_account().delegate_auth(&delegate);
        }
        Ok(())
    }
}
