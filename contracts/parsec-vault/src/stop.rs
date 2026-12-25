//! The switch a vault obeys, and the budget it shares with the owner's other wallets.

use crate::state::*;
use parsec_types::{FleetFreezeClient, SharedBudgetClient};
use soroban_sdk::{Address, Env};

/// Refuses agent spending while the vault or the fleet it follows is frozen.
///
/// A vault that references the fleet's Wasm never gets here during a freeze, because the freeze
/// replaced its code. A vault with its own copy of the code (`fleet_manager` set in the
/// constructor) asks the fleet, and an answer it cannot read counts as frozen. The guardian's own
/// signature does not depend on either.
pub fn ensure_not_frozen(env: &Env) -> Result<(), TreasuryError> {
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
pub fn charge_shared_budget(env: &Env, usd_e7: i128) -> Result<(), TreasuryError> {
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

/// The count behind [`Epoch::switch_stops`]. A switch that does not answer gives no epoch, and
/// without an epoch nothing that was allowed counts.
pub fn epoch(env: &Env) -> Result<Epoch, TreasuryError> {
    let storage = env.storage().instance();
    let switch: Option<Address> = storage.get(&DataKey::FleetManager).unwrap_or(None);
    let switch_stops = match switch {
        None => 0,
        Some(switch) => match FleetFreezeClient::new(env, &switch).try_stop_epoch() {
            Ok(Ok(stops)) => stops,
            _ => return Err(TreasuryError::FleetNotReadable),
        },
    };
    Ok(Epoch {
        cancelled: storage.get(&DataKey::ApprovalEpoch).unwrap_or(0),
        switch_stops,
    })
}

/// Voids every approved payment and every helper of before.
pub fn next_epoch(env: &Env) -> u64 {
    let storage = env.storage().instance();
    let cancelled: u64 = storage.get(&DataKey::ApprovalEpoch).unwrap_or(0);
    let next = cancelled.saturating_add(1);
    storage.set(&DataKey::ApprovalEpoch, &next);
    next
}
