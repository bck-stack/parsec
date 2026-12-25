use crate::state::LeakReward;
use soroban_sdk::{contractevent, Address, BytesN, Symbol, Vec};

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

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentRevokedEvent {
    #[topic]
    pub agent: Address,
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

/// The holder of an agent's key said it leaked. The agent is stopped, and `reward` is what the
/// report earned.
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
