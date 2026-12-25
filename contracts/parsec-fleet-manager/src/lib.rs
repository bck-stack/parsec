#![no_std]

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes,
    verify_pq_commitment_and_sig, PqKeyCommitment, PqSignaturePayload, SplitRule, StopCardClient,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, xdr::ToXdr, Address, Bytes,
    BytesN, ContractExecutable, ContractExecutableRef, Env, IntoVal, String, Val, Vec,
};

/// Upper bound on the number of vault addresses a single view call returns.
pub const MAX_LISTED_VAULTS: u32 = 50;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingUpgrade {
    pub wasm_hash: BytesN<32>,
    pub activate_after: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetStatus {
    pub guardian: PqKeyCommitment,
    pub tag: String,
    pub normal_wasm_hash: BytesN<32>,
    pub lockdown_wasm_hash: BytesN<32>,
    pub active_wasm_hash: BytesN<32>,
    pub timelock_secs: u64,
    pub lockdown_active: bool,
    pub fleet_size: u32,
    pub pq_nonce: u64,
    pub has_pending_upgrade: bool,
    pub has_pending_lockdown_code: bool,
    pub stop_epoch: u64,
    pub alarm: Option<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Guardian,
    PqNonce,
    Tag,
    NormalWasmHash,
    LockdownWasmHash,
    ActiveWasmHash,
    TimelockSecs,
    LockdownActive,
    /// O(1) fleet size counter (instance storage).
    FleetCount,
    /// Vault address at a 0-based deployment index (persistent storage).
    FleetVaultAt(u32),
    PendingUpgrade,
    /// New code for the next lockdown, waiting out the same timelock.
    PendingLockdownCode,
    /// How often the fleet was opened again after a stop.
    StopEpoch,
    /// `parsec-stop-card`, whose alarm stops this fleet too.
    Alarm,
    /// The alarm this fleet has already answered.
    AlarmAnswered,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetVaultDeployedEvent {
    #[topic]
    pub vault: Address,
    pub tag: String,
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetUpgradeProposedEvent {
    pub tag: String,
    pub new_wasm_hash: BytesN<32>,
    pub activate_after: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetUpgradeExecutedEvent {
    pub tag: String,
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetLockdownActivatedEvent {
    pub tag: String,
    pub lockdown_wasm_hash: BytesN<32>,
    pub fleet_size: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetLockdownRestoredEvent {
    pub tag: String,
    pub normal_wasm_hash: BytesN<32>,
    pub fleet_size: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetGuardianRotatedEvent {
    pub new_pk_hash: BytesN<32>,
    pub nonce: u64,
}

/// `activate_after` is set when the code was proposed, and `None` when it is in place.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LockdownCodeEvent {
    pub wasm_hash: BytesN<32>,
    pub activate_after: Option<u64>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FleetError {
    InvalidNonce = 1,
    PqAuthFailed = 2,
    NoPendingUpgrade = 3,
    TimelockNotElapsed = 4,
    InvalidSplitRule = 5,
    ArithmeticOverflow = 6,
    /// Nobody changes the code or adds a vault while the fleet is stopped. Only the guardian-signed
    /// `restore_fleet_normal` ends a stop.
    LockdownActive = 7,
    /// No alarm is on, or this fleet has answered it already.
    NoAlarm = 8,
}

#[contract]
pub struct ParsecFleetManager;

fn verify_and_advance_nonce(
    env: &Env,
    action_tag: &[u8],
    nonce: u64,
    payload_hash: &BytesN<32>,
    pq_sig: &PqSignaturePayload,
) -> Result<(), FleetError> {
    let current_nonce: u64 = env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0);
    if nonce != current_nonce {
        return Err(FleetError::InvalidNonce);
    }
    let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
    let msg = build_pq_action_message(
        env,
        &env.current_contract_address(),
        &Bytes::from_slice(env, action_tag),
        nonce,
        payload_hash,
    );
    verify_pq_commitment_and_sig(env, &guardian, &msg, pq_sig)
        .map_err(|_| FleetError::PqAuthFailed)?;
    let next_nonce = current_nonce
        .checked_add(1)
        .ok_or(FleetError::ArithmeticOverflow)?;
    env.storage().instance().set(&DataKey::PqNonce, &next_nonce);
    bump_instance_ttl(env);
    Ok(())
}

fn lockdown_active(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::LockdownActive)
        .unwrap_or(false)
}

/// Points the tag at the lockdown code. Every vault of the fleet runs it from the next call on.
fn lock(env: &Env) {
    let storage = env.storage().instance();
    let tag: String = storage.get(&DataKey::Tag).unwrap();
    let lockdown_hash: BytesN<32> = storage.get(&DataKey::LockdownWasmHash).unwrap();
    env.executable_refs().set(&tag, &lockdown_hash);
    storage.set(&DataKey::ActiveWasmHash, &lockdown_hash);
    storage.set(&DataKey::LockdownActive, &true);
    bump_instance_ttl(env);
    FleetLockdownActivatedEvent {
        tag,
        lockdown_wasm_hash: lockdown_hash,
        fleet_size: fleet_count(env),
    }
    .publish(env);
}

fn alarm_raised_at(env: &Env) -> Option<u32> {
    let alarm: Address = env.storage().instance().get(&DataKey::Alarm)?;
    match StopCardClient::new(env, &alarm).try_alarm_raised_at() {
        Ok(Ok(at)) => at,
        _ => None,
    }
}

fn set_alarm(env: &Env, alarm: &Option<Address>) {
    let storage = env.storage().instance();
    match alarm {
        Some(alarm) => storage.set(&DataKey::Alarm, alarm),
        None => storage.remove(&DataKey::Alarm),
    }
    storage.remove(&DataKey::AlarmAnswered);
}

/// When code proposed now may take its place.
fn after_timelock(env: &Env, wasm_hash: BytesN<32>) -> Result<PendingUpgrade, FleetError> {
    let timelock: u64 = env
        .storage()
        .instance()
        .get(&DataKey::TimelockSecs)
        .unwrap_or(0);
    let activate_after = env
        .ledger()
        .timestamp()
        .checked_add(timelock)
        .ok_or(FleetError::ArithmeticOverflow)?;
    Ok(PendingUpgrade {
        wasm_hash,
        activate_after,
    })
}

/// Takes the code waiting under `key` once its time has come. Never during a stop.
fn take_pending(env: &Env, key: &DataKey) -> Result<BytesN<32>, FleetError> {
    if lockdown_active(env) {
        return Err(FleetError::LockdownActive);
    }
    let storage = env.storage().instance();
    let pending: PendingUpgrade = storage.get(key).ok_or(FleetError::NoPendingUpgrade)?;
    if env.ledger().timestamp() < pending.activate_after {
        return Err(FleetError::TimelockNotElapsed);
    }
    storage.remove(key);
    Ok(pending.wasm_hash)
}

fn fleet_count(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::FleetCount)
        .unwrap_or(0)
}

/// Domain-separated payload for the guardian-signed `deploy_fleet_vault` (tag `dep_vault`):
/// `salt || param_set (u32 BE) || pk_hash || price_guard XDR || cold/reserve/hot bps (u32 BE) ||
/// tax_unlock_timestamp (u64 BE)`.
pub fn deploy_vault_payload(
    env: &Env,
    salt: &BytesN<32>,
    vault_guardian: &PqKeyCommitment,
    price_guard: &Address,
    default_split: &SplitRule,
    tax_unlock_timestamp: u64,
) -> Bytes {
    let mut raw = Bytes::from_array(env, &salt.to_array());
    raw.append(&Bytes::from_array(
        env,
        &(vault_guardian.param_set as u32).to_be_bytes(),
    ));
    raw.append(&Bytes::from_array(env, &vault_guardian.pk_hash.to_array()));
    raw.append(&price_guard.clone().to_xdr(env));
    raw.append(&Bytes::from_array(
        env,
        &default_split.cold_bps.to_be_bytes(),
    ));
    raw.append(&Bytes::from_array(
        env,
        &default_split.reserve_bps.to_be_bytes(),
    ));
    raw.append(&Bytes::from_array(
        env,
        &default_split.hot_bps.to_be_bytes(),
    ));
    raw.append(&Bytes::from_array(env, &tax_unlock_timestamp.to_be_bytes()));
    raw
}

#[contractimpl]
impl ParsecFleetManager {
    pub fn __constructor(
        env: Env,
        guardian: PqKeyCommitment,
        tag: String,
        initial_wasm_hash: BytesN<32>,
        lockdown_wasm_hash: BytesN<32>,
        timelock_secs: u64,
        alarm: Option<Address>,
    ) {
        set_alarm(&env, &alarm);
        env.executable_refs().set(&tag, &initial_wasm_hash);
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::PqNonce, &0u64);
        env.storage().instance().set(&DataKey::Tag, &tag);
        env.storage()
            .instance()
            .set(&DataKey::NormalWasmHash, &initial_wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::LockdownWasmHash, &lockdown_wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::ActiveWasmHash, &initial_wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::TimelockSecs, &timelock_secs);
        env.storage()
            .instance()
            .set(&DataKey::LockdownActive, &false);
        env.storage().instance().set(&DataKey::FleetCount, &0u32);
        bump_instance_ttl(&env);
    }

    /// Deploys a new CAP-85 fleet vault. Requires a guardian ML-DSA signature (tag `dep_vault`)
    /// over [`deploy_vault_payload`], so nobody else can grow the fleet registry.
    #[allow(clippy::too_many_arguments)]
    pub fn deploy_fleet_vault(
        env: Env,
        salt: BytesN<32>,
        vault_guardian: PqKeyCommitment,
        price_guard: Address,
        default_split: SplitRule,
        tax_unlock_timestamp: u64,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<Address, FleetError> {
        if !default_split.is_valid() {
            return Err(FleetError::InvalidSplitRule);
        }
        if lockdown_active(&env) {
            return Err(FleetError::LockdownActive);
        }
        let raw = deploy_vault_payload(
            &env,
            &salt,
            &vault_guardian,
            &price_guard,
            &default_split,
            tax_unlock_timestamp,
        );
        let payload_hash = hash_bytes(&env, &raw);
        verify_and_advance_nonce(&env, b"dep_vault", nonce, &payload_hash, &pq_sig)?;
        let tag: String = env.storage().instance().get(&DataKey::Tag).unwrap();
        let active_wasm: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::ActiveWasmHash)
            .unwrap();
        let executable = ContractExecutable::ExternalRef(ContractExecutableRef {
            owner: env.current_contract_address(),
            tag: tag.clone(),
        });

        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(vault_guardian.into_val(&env));
        args.push_back(price_guard.into_val(&env));
        args.push_back(default_split.into_val(&env));
        args.push_back(tax_unlock_timestamp.into_val(&env));
        args.push_back(Some(env.current_contract_address()).into_val(&env));

        let vault = env
            .deployer()
            .with_current_contract(salt)
            .deploy_contract(executable, args);

        let index = fleet_count(&env);
        let next_count = index.checked_add(1).ok_or(FleetError::ArithmeticOverflow)?;
        let slot = DataKey::FleetVaultAt(index);
        env.storage().persistent().set(&slot, &vault);
        bump_persistent_ttl(&env, &slot);
        env.storage()
            .instance()
            .set(&DataKey::FleetCount, &next_count);

        FleetVaultDeployedEvent {
            vault: vault.clone(),
            tag,
            wasm_hash: active_wasm,
        }
        .publish(&env);

        Ok(vault)
    }

    pub fn propose_fleet_upgrade(
        env: Env,
        new_wasm_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_array(&env, &new_wasm_hash.to_array()));
        verify_and_advance_nonce(&env, b"prop_upg", nonce, &payload_hash, &pq_sig)?;
        let pending = after_timelock(&env, new_wasm_hash.clone())?;
        env.storage()
            .instance()
            .set(&DataKey::PendingUpgrade, &pending);
        FleetUpgradeProposedEvent {
            tag: env.storage().instance().get(&DataKey::Tag).unwrap(),
            new_wasm_hash,
            activate_after: pending.activate_after,
        }
        .publish(&env);
        Ok(())
    }

    /// Permissionless once the timelock has elapsed, so it must never change lockdown state.
    /// While a lockdown is active it fails with [`FleetError::LockdownActive`]; the guardian
    /// must first sign `restore_fleet_normal`.
    pub fn execute_fleet_upgrade(env: Env) -> Result<(), FleetError> {
        let wasm_hash = take_pending(&env, &DataKey::PendingUpgrade)?;
        let storage = env.storage().instance();
        let tag: String = storage.get(&DataKey::Tag).unwrap();
        env.executable_refs().set(&tag, &wasm_hash);
        storage.set(&DataKey::NormalWasmHash, &wasm_hash);
        storage.set(&DataKey::ActiveWasmHash, &wasm_hash);
        bump_instance_ttl(&env);
        FleetUpgradeExecutedEvent { tag, wasm_hash }.publish(&env);
        Ok(())
    }

    pub fn cancel_fleet_upgrade(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"CANCEL_UPG"));
        verify_and_advance_nonce(&env, b"canc_upg", nonce, &payload_hash, &pq_sig)?;
        env.storage().instance().remove(&DataKey::PendingUpgrade);
        env.storage()
            .instance()
            .remove(&DataKey::PendingLockdownCode);
        Ok(())
    }

    /// Guardian-signed new code for the next lockdown. It waits out the same timelock as an upgrade
    /// of the vaults, because whoever could change it at once could empty a stopped fleet.
    pub fn propose_lockdown_code(
        env: Env,
        new_wasm_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_array(&env, &new_wasm_hash.to_array()));
        verify_and_advance_nonce(&env, b"prop_lock", nonce, &payload_hash, &pq_sig)?;
        let pending = after_timelock(&env, new_wasm_hash.clone())?;
        env.storage()
            .instance()
            .set(&DataKey::PendingLockdownCode, &pending);
        LockdownCodeEvent {
            wasm_hash: new_wasm_hash,
            activate_after: Some(pending.activate_after),
        }
        .publish(&env);
        Ok(())
    }

    /// Permissionless once the timelock has elapsed, and refused during a stop.
    pub fn execute_lockdown_code(env: Env) -> Result<(), FleetError> {
        let wasm_hash = take_pending(&env, &DataKey::PendingLockdownCode)?;
        env.storage()
            .instance()
            .set(&DataKey::LockdownWasmHash, &wasm_hash);
        bump_instance_ttl(&env);
        LockdownCodeEvent {
            wasm_hash,
            activate_after: None,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &new_guardian.clone().to_xdr(&env));
        verify_and_advance_nonce(&env, b"rot_guard", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Guardian, &new_guardian);
        FleetGuardianRotatedEvent {
            new_pk_hash: new_guardian.pk_hash,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed choice of the `parsec-stop-card` contract whose alarm stops this fleet.
    pub fn pq_set_alarm(
        env: Env,
        alarm: Option<Address>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &alarm.clone().to_xdr(&env));
        verify_and_advance_nonce(&env, b"set_alarm", nonce, &payload_hash, &pq_sig)?;
        set_alarm(&env, &alarm);
        Ok(())
    }

    /// Stops the whole fleet because the alarm is on: somebody has shown that agents' signatures can
    /// be forged. Anybody may send this, once per alarm. The guardian opens the fleet again.
    pub fn lock_on_alarm(env: Env) -> Result<(), FleetError> {
        let storage = env.storage().instance();
        let raised_at = alarm_raised_at(&env).ok_or(FleetError::NoAlarm)?;
        if storage.get::<_, u32>(&DataKey::AlarmAnswered) == Some(raised_at) {
            return Err(FleetError::NoAlarm);
        }
        storage.set(&DataKey::AlarmAnswered, &raised_at);
        lock(&env);
        Ok(())
    }

    /// How often the guardian opened the fleet again after a stop. Vaults note this number next to
    /// everything their owner allows, so a stop ends all of it.
    pub fn stop_epoch(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::StopEpoch)
            .unwrap_or(0)
    }

    pub fn activate_fleet_lockdown(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN"));
        verify_and_advance_nonce(&env, b"fleet_lock", nonce, &payload_hash, &pq_sig)?;
        lock(&env);
        Ok(())
    }

    pub fn restore_fleet_normal(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE"));
        verify_and_advance_nonce(&env, b"fleet_rest", nonce, &payload_hash, &pq_sig)?;

        if lockdown_active(&env) {
            let epoch = Self::stop_epoch(env.clone()).saturating_add(1);
            env.storage().instance().set(&DataKey::StopEpoch, &epoch);
        }
        let tag: String = env.storage().instance().get(&DataKey::Tag).unwrap();
        let normal_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::NormalWasmHash)
            .unwrap();
        env.executable_refs().set(&tag, &normal_hash);
        env.storage()
            .instance()
            .set(&DataKey::ActiveWasmHash, &normal_hash);
        env.storage()
            .instance()
            .set(&DataKey::LockdownActive, &false);

        FleetLockdownRestoredEvent {
            tag,
            normal_wasm_hash: normal_hash,
            fleet_size: fleet_count(&env),
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_fleet_status(env: Env) -> FleetStatus {
        FleetStatus {
            guardian: env.storage().instance().get(&DataKey::Guardian).unwrap(),
            tag: env.storage().instance().get(&DataKey::Tag).unwrap(),
            normal_wasm_hash: env
                .storage()
                .instance()
                .get(&DataKey::NormalWasmHash)
                .unwrap(),
            lockdown_wasm_hash: env
                .storage()
                .instance()
                .get(&DataKey::LockdownWasmHash)
                .unwrap(),
            active_wasm_hash: env
                .storage()
                .instance()
                .get(&DataKey::ActiveWasmHash)
                .unwrap(),
            timelock_secs: env
                .storage()
                .instance()
                .get(&DataKey::TimelockSecs)
                .unwrap_or(0),
            lockdown_active: lockdown_active(&env),
            fleet_size: fleet_count(&env),
            pq_nonce: env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0),
            has_pending_upgrade: env.storage().instance().has(&DataKey::PendingUpgrade),
            has_pending_lockdown_code: env.storage().instance().has(&DataKey::PendingLockdownCode),
            stop_epoch: Self::stop_epoch(env.clone()),
            alarm: env.storage().instance().get(&DataKey::Alarm),
        }
    }

    /// Vaults that run their own copy of the code read this before an agent may spend. The vaults
    /// that reference the fleet's Wasm need no such check: the freeze replaces their code.
    pub fn is_lockdown_active(env: Env) -> bool {
        bump_instance_ttl(&env);
        lockdown_active(&env)
    }

    pub fn get_pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        env.storage().instance().get(&DataKey::PendingUpgrade)
    }

    pub fn get_fleet_count(env: Env) -> u32 {
        fleet_count(&env)
    }

    pub fn get_fleet_vault_at(env: Env, index: u32) -> Option<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::FleetVaultAt(index))
    }

    /// Up to [`MAX_LISTED_VAULTS`] vaults starting at index `start` (view call, bounded cost).
    pub fn list_fleet_vaults_page(env: Env, start: u32, limit: u32) -> Vec<Address> {
        let count = fleet_count(&env);
        let take = limit.min(MAX_LISTED_VAULTS);
        let end = start.saturating_add(take).min(count);
        let mut out = Vec::new(&env);
        let mut i = start;
        while i < end {
            if let Some(vault) = env
                .storage()
                .persistent()
                .get::<DataKey, Address>(&DataKey::FleetVaultAt(i))
            {
                out.push_back(vault);
            }
            i += 1;
        }
        out
    }

    /// The first [`MAX_LISTED_VAULTS`] vaults, in deployment order.
    pub fn list_fleet_vaults(env: Env) -> Vec<Address> {
        Self::list_fleet_vaults_page(env, 0, MAX_LISTED_VAULTS)
    }
}
