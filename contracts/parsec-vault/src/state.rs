//! What a vault keeps on the ledger, and what it answers when it says no.

use parsec_types::{bump_persistent_ttl, Bucket, PqKeyCommitment, SplitRule};
use soroban_sdk::{
    contracterror, contracttype, Address, BytesN, Env, IntoVal, MuxedAddress, Symbol, Val,
};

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
    /// second it is good for and the [`Epoch`] it was given in, and disappears when it is made.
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

/// Moves with every stop, of this vault or of the switch it follows. Whatever was allowed in an
/// earlier epoch is void: nobody has to remember to cancel it before opening again.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Epoch {
    pub cancelled: u64,
    pub switch_stops: u64,
}

/// Why a helper may pay. A stop or a revocation of the agent moves one of the counts, which ends
/// every helper hired before: a fooled agent may have hired a thief, and that key must not come
/// back when the agent does.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Employment {
    pub agent: Address,
    pub epoch: Epoch,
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
    /// A reward is for the key of an agent that signs for the vault itself. No other key can
    /// report itself.
    NoKeyToReport = 34,
    /// Hidden limits stay hidden: the public list has to be empty and the public limits 0.
    HiddenAndPublic = 35,
    /// The agent has not shown that its hidden limits allow this recipient.
    LimitsNotShown = 36,
    /// The whole fleet is stopped, and its vaults run the lockdown code.
    FleetEmergencyLockdown = 100,
}

/// Writes a persistent entry and extends its TTL in the same call.
pub fn put_persistent<V>(env: &Env, key: &DataKey, val: &V)
where
    V: IntoVal<Env, Val>,
{
    env.storage().persistent().set(key, val);
    bump_persistent_ttl(env, key);
}
