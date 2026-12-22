#![no_std]

use parsec_types::{
    build_pq_action_message, hash_bytes, verify_pq_commitment_and_sig, PqKeyCommitment,
    PqSignaturePayload, SplitRule,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Bytes, BytesN,
    ContractExecutable, ContractExecutableRef, Env, IntoVal, String, Val, Vec,
};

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
    FleetVaults,
    PendingUpgrade,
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
    Ok(())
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
    ) {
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
        env.storage()
            .persistent()
            .set(&DataKey::FleetVaults, &Vec::<Address>::new(&env));
    }

    pub fn deploy_fleet_vault(
        env: Env,
        salt: BytesN<32>,
        vault_guardian: PqKeyCommitment,
        price_guard: Address,
        default_split: SplitRule,
        tax_unlock_timestamp: u64,
    ) -> Result<Address, FleetError> {
        if !default_split.is_valid() {
            return Err(FleetError::InvalidSplitRule);
        }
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

        let mut vaults: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::FleetVaults)
            .unwrap_or(Vec::new(&env));
        vaults.push_back(vault.clone());
        env.storage()
            .persistent()
            .set(&DataKey::FleetVaults, &vaults);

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
        let pending = PendingUpgrade {
            wasm_hash: new_wasm_hash.clone(),
            activate_after,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingUpgrade, &pending);

        let tag: String = env.storage().instance().get(&DataKey::Tag).unwrap();
        FleetUpgradeProposedEvent {
            tag,
            new_wasm_hash,
            activate_after,
        }
        .publish(&env);
        Ok(())
    }

    pub fn execute_fleet_upgrade(env: Env) -> Result<(), FleetError> {
        let pending: PendingUpgrade = env
            .storage()
            .instance()
            .get(&DataKey::PendingUpgrade)
            .ok_or(FleetError::NoPendingUpgrade)?;
        if env.ledger().timestamp() < pending.activate_after {
            return Err(FleetError::TimelockNotElapsed);
        }

        let tag: String = env.storage().instance().get(&DataKey::Tag).unwrap();
        env.executable_refs().set(&tag, &pending.wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::NormalWasmHash, &pending.wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::ActiveWasmHash, &pending.wasm_hash);
        env.storage()
            .instance()
            .set(&DataKey::LockdownActive, &false);
        env.storage().instance().remove(&DataKey::PendingUpgrade);

        FleetUpgradeExecutedEvent {
            tag,
            wasm_hash: pending.wasm_hash,
        }
        .publish(&env);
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
        Ok(())
    }

    pub fn activate_fleet_lockdown(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN"));
        verify_and_advance_nonce(&env, b"fleet_lock", nonce, &payload_hash, &pq_sig)?;

        let tag: String = env.storage().instance().get(&DataKey::Tag).unwrap();
        let lockdown_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::LockdownWasmHash)
            .unwrap();
        env.executable_refs().set(&tag, &lockdown_hash);
        env.storage()
            .instance()
            .set(&DataKey::ActiveWasmHash, &lockdown_hash);
        env.storage()
            .instance()
            .set(&DataKey::LockdownActive, &true);

        let vaults: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::FleetVaults)
            .unwrap_or(Vec::new(&env));

        FleetLockdownActivatedEvent {
            tag,
            lockdown_wasm_hash: lockdown_hash,
            fleet_size: vaults.len(),
        }
        .publish(&env);
        Ok(())
    }

    pub fn restore_fleet_normal(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), FleetError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE"));
        verify_and_advance_nonce(&env, b"fleet_rest", nonce, &payload_hash, &pq_sig)?;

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

        let vaults: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::FleetVaults)
            .unwrap_or(Vec::new(&env));

        FleetLockdownRestoredEvent {
            tag,
            normal_wasm_hash: normal_hash,
            fleet_size: vaults.len(),
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_fleet_status(env: Env) -> FleetStatus {
        let vaults: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::FleetVaults)
            .unwrap_or(Vec::new(&env));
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
            lockdown_active: env
                .storage()
                .instance()
                .get(&DataKey::LockdownActive)
                .unwrap_or(false),
            fleet_size: vaults.len(),
            pq_nonce: env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0),
            has_pending_upgrade: env.storage().instance().has(&DataKey::PendingUpgrade),
        }
    }

    pub fn get_pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        env.storage().instance().get(&DataKey::PendingUpgrade)
    }

    pub fn list_fleet_vaults(env: Env) -> Vec<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::FleetVaults)
            .unwrap_or(Vec::new(&env))
    }
}
