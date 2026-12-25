use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_fleet_manager::{
    deploy_vault_payload, FleetError, ParsecFleetManager, ParsecFleetManagerClient,
    MAX_LISTED_VAULTS,
};
use parsec_lockdown_wasm::ParsecLockdownVaultClient;
use parsec_price_guard::{OracleConfig, ParsecPriceGuard};
use parsec_treasury::{ParsecTreasury, ParsecTreasuryClient, TreasuryError};
use parsec_types::{
    build_pq_action_message, compute_pk_hash, hash_bytes, AgentPolicy, Asset, Bucket, HiddenLimits,
    PqKeyCommitment, PqParamSet, PqSignaturePayload, PriceData, SplitRule,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress, String as SorobanString,
};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Once;

#[contract]
pub struct MockOracle;

#[contracttype]
#[derive(Clone)]
pub enum MockKey {
    Decimals,
    Price,
    Timestamp,
}

#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, decimals: u32, price: i128, timestamp: u64) {
        env.storage().instance().set(&MockKey::Decimals, &decimals);
        env.storage().instance().set(&MockKey::Price, &price);
        env.storage()
            .instance()
            .set(&MockKey::Timestamp, &timestamp);
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&MockKey::Decimals)
            .unwrap_or(14)
    }

    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        Some(PriceData {
            price: env.storage().instance().get(&MockKey::Price).unwrap_or(0),
            timestamp: env
                .storage()
                .instance()
                .get(&MockKey::Timestamp)
                .unwrap_or(0),
        })
    }
}

/// `parsec-price-guard` over one mock oracle (300 s window), guarded by its own ML-DSA-65 key.
fn register_guard(env: &Env, oracle: &Address) -> Address {
    env.register(
        ParsecPriceGuard,
        (
            &commitment_65(env, [0x31; 32]),
            &vec![
                env,
                OracleConfig {
                    oracle: oracle.clone(),
                    max_staleness_secs: 300,
                },
            ],
            1u32,
            500u32,
        ),
    )
}

fn commitment_65(env: &Env, seed: [u8; 32]) -> PqKeyCommitment {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let pk = Bytes::from_array(env, &sk.verifying_key().encode().into());
    PqKeyCommitment {
        param_set: PqParamSet::MlDsa65,
        pk_hash: compute_pk_hash(env, &pk),
    }
}

fn sign_pq_65(env: &Env, seed: [u8; 32], msg: &Bytes) -> PqSignaturePayload {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sig_raw = sk
        .sign_deterministic(&buf[..len], parsec_types::PARSEC_MLDSA_CONTEXT)
        .unwrap();
    PqSignaturePayload {
        public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
        signature: Bytes::from_array(env, &sig_raw.encode().into()),
    }
}

#[allow(clippy::too_many_arguments)]
fn sign_deploy(
    env: &Env,
    fleet_id: &Address,
    fleet_seed: [u8; 32],
    salt: &BytesN<32>,
    vault_guardian: &PqKeyCommitment,
    price_guard: &Address,
    split: &SplitRule,
    tax_unlock: u64,
    nonce: u64,
) -> PqSignaturePayload {
    let raw = deploy_vault_payload(env, salt, vault_guardian, price_guard, split, tax_unlock);
    let msg = build_pq_action_message(
        env,
        fleet_id,
        &Bytes::from_slice(env, b"dep_vault"),
        nonce,
        &hash_bytes(env, &raw),
    );
    sign_pq_65(env, fleet_seed, &msg)
}

/// Guardian-signed `deploy_fleet_vault` at the fleet's current PQ nonce.
#[allow(clippy::too_many_arguments)]
fn deploy_signed(
    env: &Env,
    fleet: &ParsecFleetManagerClient,
    fleet_id: &Address,
    fleet_seed: [u8; 32],
    salt_byte: u8,
    vault_guardian: &PqKeyCommitment,
    price_guard: &Address,
    split: &SplitRule,
    tax_unlock: u64,
) -> Address {
    let nonce = fleet.get_fleet_status().pq_nonce;
    let salt = BytesN::from_array(env, &[salt_byte; 32]);
    let sig = sign_deploy(
        env,
        fleet_id,
        fleet_seed,
        &salt,
        vault_guardian,
        price_guard,
        split,
        tax_unlock,
        nonce,
    );
    fleet.deploy_fleet_vault(
        &salt,
        vault_guardian,
        price_guard,
        split,
        &tax_unlock,
        &nonce,
        &sig,
    )
}

fn split_70_20_10() -> SplitRule {
    SplitRule {
        cold_bps: 7000,
        reserve_bps: 2000,
        hot_bps: 1000,
    }
}

fn sign_vault_action(
    env: &Env,
    vault: &Address,
    seed: [u8; 32],
    tag: &[u8],
    nonce: u64,
    raw: &Bytes,
) -> PqSignaturePayload {
    let msg = build_pq_action_message(
        env,
        vault,
        &Bytes::from_slice(env, tag),
        nonce,
        &hash_bytes(env, raw),
    );
    sign_pq_65(env, seed, &msg)
}

/// WASM files the fleet tests upload, with the workspace package that produces each one.
const REQUIRED_WASMS: [(&str, &str); 3] = [
    ("parsec_treasury.wasm", "parsec-treasury"),
    ("parsec_lockdown_wasm.wasm", "parsec-lockdown-wasm"),
    ("parsec_channel.wasm", "parsec-channel"),
];

/// Target directory used when the fleet tests have to build the WASMs themselves. It is separate
/// from `target/` because the outer `cargo test` still holds the lock on the main build directory.
const FALLBACK_TARGET_SUBDIR: &str = "target/fleet-test-wasm";

static BUILD_WASMS: Once = Once::new();

fn workspace_root() -> PathBuf {
    let mut root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    root.pop();
    root.pop();
    root
}

fn release_dir(target_dir: &Path) -> PathBuf {
    target_dir.join("wasm32v1-none").join("release")
}

fn all_wasms_present(dir: &Path) -> bool {
    REQUIRED_WASMS
        .iter()
        .all(|(file, _)| dir.join(file).is_file())
}

/// Returns the directory holding the release WASMs. Prefers the `stellar contract build` output
/// in `target/wasm32v1-none/release`. In a fresh clone where those files are missing it builds
/// the needed packages once (from the workspace root) into a separate target directory, so a
/// bare `cargo test` works without a manual build step.
///
/// soroban-sdk 30 refuses wasm builds unless `STELLAR_CLI_VERSION` is set, which
/// `stellar contract build` does. That is the first choice; if the CLI is not on `PATH`, the
/// fallback is `cargo build --release --target wasm32v1-none` with that variable set to the SDK
/// major. The fallback skips spec shaking, which is fine here because the tests only upload code.
fn wasm_dir() -> PathBuf {
    let root = workspace_root();
    let primary = release_dir(&root.join("target"));
    if all_wasms_present(&primary) {
        return primary;
    }
    let fallback_target = root.join(FALLBACK_TARGET_SUBDIR);
    BUILD_WASMS.call_once(|| {
        if all_wasms_present(&release_dir(&fallback_target)) {
            return;
        }
        let status = match Command::new("stellar")
            .current_dir(&root)
            .args(["contract", "build", "--quiet"])
            .env("CARGO_TARGET_DIR", &fallback_target)
            .status()
        {
            Ok(status) => status,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_string());
                let mut cmd = Command::new(cargo);
                cmd.current_dir(&root)
                    .args(["build", "--release", "--target", "wasm32v1-none"])
                    .arg("--target-dir")
                    .arg(&fallback_target)
                    .env("STELLAR_CLI_VERSION", "30.0.0");
                for (_, package) in REQUIRED_WASMS {
                    cmd.args(["-p", package]);
                }
                cmd.status().unwrap_or_else(|e| {
                    panic!("Failed to start `cargo build --target wasm32v1-none`: {e}")
                })
            }
            Err(e) => panic!("Failed to start `stellar contract build`: {e}"),
        };
        assert!(
            status.success(),
            "Building the test WASMs failed ({status}). Install the target with \
             `rustup target add wasm32v1-none` or run `stellar contract build`."
        );
    });
    release_dir(&fallback_target)
}

fn load_wasm(env: &Env, filename: &str) -> BytesN<32> {
    let path = wasm_dir().join(filename);
    let bytes = std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "Missing compiled WASM at {}: {e}. Run `stellar contract build` first.",
            path.display()
        )
    });
    env.deployer().upload_contract_wasm(bytes.as_slice())
}

#[test]
fn test_real_wasm_cap85_three_vault_fleet_lockdown_and_restore() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_wasm = load_wasm(&env, "parsec_lockdown_wasm.wasm");

    let oracle_id = env.register(MockOracle, ());
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990);
    let guard_id = register_guard(&env, &oracle_id);

    let token_admin_addr = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin_addr);
    let token_id = sac.address();
    let token = TokenClient::new(&env, &token_id);
    let token_admin = StellarAssetClient::new(&env, &token_id);

    let fleet_seed = [0x44; 32];
    let fleet_guardian = commitment_65(&env, fleet_seed);
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &fleet_guardian,
            &tag,
            &treasury_wasm,
            &lockdown_wasm,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    // Deploy 3 fleet vaults sharing the CAP-85 ExternalRef (guardian-signed, fleet nonces 0..2)
    let vault_seed = [0x55; 32];
    let vault_guardian = commitment_65(&env, vault_seed);
    let split = split_70_20_10();
    let v1 = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        fleet_seed,
        1,
        &vault_guardian,
        &guard_id,
        &split,
        1_005_000,
    );
    let v2 = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        fleet_seed,
        2,
        &vault_guardian,
        &guard_id,
        &split,
        1_005_000,
    );
    let v3 = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        fleet_seed,
        3,
        &vault_guardian,
        &guard_id,
        &split,
        1_005_000,
    );
    assert_eq!(fleet.list_fleet_vaults().len(), 3);
    assert_eq!(fleet.get_fleet_count(), 3);
    assert_eq!(fleet.get_fleet_status().pq_nonce, 3);

    // Fund all 3 vaults, bind XLM SAC -> "XLM" (vault nonce 0) and authorize an agent (nonce 1)
    let agent = Address::generate(&env);
    let rcpt = Address::generate(&env);
    let depositor = Address::generate(&env);
    token_admin.mint(&depositor, &300_000_000);
    let xlm = symbol_short!("XLM");

    for v in [&v1, &v2, &v3] {
        let tc = ParsecTreasuryClient::new(&env, v);
        tc.deposit_muxed(
            &depositor,
            MuxedAddress::new(v.clone(), 4021),
            &token_id,
            &100_000_000,
        );
        let mut reg_raw = token_id.clone().to_xdr(&env);
        reg_raw.append(&xlm.clone().to_xdr(&env));
        tc.pq_register_token(
            &token_id,
            &xlm,
            &0,
            &sign_vault_action(&env, v, vault_seed, b"reg_token", 0, &reg_raw),
        );
        let policy = AgentPolicy {
            agent: agent.clone(),
            daily_usd_cap_e7: 50_000_000,
            per_tx_usd_cap_e7: 50_000_000,
            min_interval_secs: 0,
            allowlist: vec![&env, rcpt.clone()],
            expires_at: 2_000_000,
            revoked: false,
            key_signs: false,
            hidden: HiddenLimits::No,
        };
        tc.pq_set_agent_policy(
            &policy,
            &1,
            &sign_vault_action(
                &env,
                v,
                vault_seed,
                b"set_agent",
                1,
                &policy.clone().to_xdr(&env),
            ),
        );

        // Agent spend succeeds on all 3 vaults!
        tc.agent_spend(
            &agent,
            &token_id,
            MuxedAddress::from(rcpt.clone()),
            &1_000_000,
            &xlm,
        );
    }

    // 1-block O(1) Q-Day Fleet Lockdown with ML-DSA-65 (fleet nonce 3)
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        3,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&3, &sign_pq_65(&env, fleet_seed, &lock_msg));
    let status = fleet.get_fleet_status();
    assert!(status.lockdown_active);
    assert_eq!(status.active_wasm_hash, lockdown_wasm);
    assert_eq!(status.fleet_size, 3);

    // Immediately ALL 3 vaults reject agent_spend while allowing sovereign pq_withdraw!
    for v in [&v1, &v2, &v3] {
        let lc = ParsecLockdownVaultClient::new(&env, v);
        assert!(lc.is_lockdown_image());
        assert!(lc
            .try_agent_spend(
                &agent,
                &token_id,
                MuxedAddress::from(rcpt.clone()),
                &1_000_000,
                &xlm
            )
            .is_err());

        // Read-only views stay available on the lockdown image (dashboards and guard checks).
        let policy = lc.get_agent_policy(&agent).unwrap();
        assert_eq!(policy.per_tx_usd_cap_e7, 50_000_000);
        assert_eq!(lc.get_subaccount_total(&4021, &token_id), 100_000_000);
        assert_eq!(lc.get_token_symbol(&token_id), Some(xlm.clone()));
        assert_eq!(lc.get_agent_daily_spend(&agent), 250_000);

        // Sovereign pq_withdraw (vault nonce 2: reg_token used 0, set_agent used 1) succeeds!
        let to_w = MuxedAddress::from(rcpt.clone());
        let mut raw = to_w.clone().to_xdr(&env);
        raw.append(&token_id.clone().to_xdr(&env));
        raw.append(&Bucket::ColdPq.to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &5_000_000i128.to_be_bytes()));
        lc.pq_withdraw(
            &to_w,
            &token_id,
            &Bucket::ColdPq,
            &5_000_000,
            &2,
            &sign_vault_action(&env, v, vault_seed, b"withdraw", 2, &raw),
        );
    }
    assert_eq!(token.balance(&rcpt), 18_000_000); // 3 * 1M agent + 3 * 5M pq_withdraw

    // Restore normal fleet with ML-DSA-65 at fleet nonce 4
    let rest_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_rest"),
        4,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE")),
    );
    fleet.restore_fleet_normal(&4, &sign_pq_65(&env, fleet_seed, &rest_msg));
    assert!(!fleet.get_fleet_status().lockdown_active);

    // Agent spend works again on all 3 vaults!
    for v in [&v1, &v2, &v3] {
        let tc = ParsecTreasuryClient::new(&env, v);
        assert!(!tc.is_lockdown_image());
        tc.agent_spend(
            &agent,
            &token_id,
            MuxedAddress::from(rcpt.clone()),
            &1_000_000,
            &xlm,
        );
    }
}

/// Builds a fleet with `n` guardian-signed vaults and meters `activate_fleet_lockdown`:
/// returns (CPU instructions, ledger entries read, ledger bytes written, reported fleet size).
fn lockdown_cost_with_vaults(n: u8) -> (u64, u32, u32, u32) {
    let env = Env::default();
    env.mock_all_auths();
    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_wasm = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &treasury_wasm,
            &lockdown_wasm,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let guard = Address::generate(&env);
    let vault_guardian = commitment_65(&env, [0x55; 32]);
    for i in 0..n {
        deploy_signed(
            &env,
            &fleet,
            &fleet_id,
            fleet_seed,
            i + 1,
            &vault_guardian,
            &guard,
            &split_70_20_10(),
            1_005_000,
        );
    }
    let nonce = u64::from(n);
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        nonce,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    let sig = sign_pq_65(&env, fleet_seed, &lock_msg);
    env.cost_estimate().budget().reset_default();
    fleet.activate_fleet_lockdown(&nonce, &sig);
    let cpu = env.cost_estimate().budget().cpu_instruction_cost();
    let res = env.cost_estimate().resources();
    let st = fleet.get_fleet_status();
    assert!(st.lockdown_active);
    (cpu, res.memory_read_entries, res.write_bytes, st.fleet_size)
}

#[test]
fn test_fleet_lockdown_cost_is_o1_in_fleet_size() {
    // Same fleet sizes as the live Testnet proof: 3 funded vaults, then the full 25-vault fleet.
    let (cpu_3, reads_3, writes_3, size_3) = lockdown_cost_with_vaults(3);
    let (cpu_25, reads_25, writes_25, size_25) = lockdown_cost_with_vaults(25);
    assert_eq!(size_3, 3);
    assert_eq!(size_25, 25);
    // Lockdown reads only the instance FleetCount counter, never a per-vault entry or a vault
    // list: 8x the vaults touches exactly the same ledger entries and writes the same bytes.
    assert_eq!(reads_3, reads_25);
    assert_eq!(writes_3, writes_25);
    // CPU stays flat too (within 1% for ML-DSA verification noise).
    let diff = cpu_25.abs_diff(cpu_3);
    assert!(
        diff * 100 <= cpu_3,
        "lockdown CPU grew with fleet size: 3 vaults = {cpu_3}, 25 vaults = {cpu_25}"
    );
}

#[test]
fn test_revoke_compromised_agent_and_rotate_guardian_during_lockdown_then_restore() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_wasm = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let oracle_id = env.register(MockOracle, ());
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990);
    let guard_id = register_guard(&env, &oracle_id);
    let token_id = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_admin = StellarAssetClient::new(&env, &token_id);

    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &treasury_wasm,
            &lockdown_wasm,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let vault_seed = [0x55; 32];
    let vault = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        fleet_seed,
        1,
        &commitment_65(&env, vault_seed),
        &guard_id,
        &split_70_20_10(),
        1_005_000,
    );
    let tc = ParsecTreasuryClient::new(&env, &vault);
    let depositor = Address::generate(&env);
    token_admin.mint(&depositor, &100_000_000);
    tc.deposit_muxed(
        &depositor,
        MuxedAddress::new(vault.clone(), 4021),
        &token_id,
        &100_000_000,
    );
    let xlm = symbol_short!("XLM");
    let mut reg_raw = token_id.clone().to_xdr(&env);
    reg_raw.append(&xlm.clone().to_xdr(&env));
    tc.pq_register_token(
        &token_id,
        &xlm,
        &0,
        &sign_vault_action(&env, &vault, vault_seed, b"reg_token", 0, &reg_raw),
    );
    let leaked_agent = Address::generate(&env);
    let rcpt = Address::generate(&env);
    let policy = AgentPolicy {
        agent: leaked_agent.clone(),
        daily_usd_cap_e7: 50_000_000,
        per_tx_usd_cap_e7: 10_000_000,
        min_interval_secs: 0,
        allowlist: vec![&env, rcpt.clone()],
        expires_at: 2_000_000,
        revoked: false,
        key_signs: false,
        hidden: HiddenLimits::No,
    };
    tc.pq_set_agent_policy(
        &policy,
        &1,
        &sign_vault_action(
            &env,
            &vault,
            vault_seed,
            b"set_agent",
            1,
            &policy.clone().to_xdr(&env),
        ),
    );
    let to = MuxedAddress::from(rcpt.clone());
    tc.agent_spend(&leaked_agent, &token_id, &to, &1_000_000, &xlm);
    // The thief hired a helper before anybody noticed.
    let thief = Address::generate(&env);
    let mut hired = policy.clone();
    hired.agent = thief.clone();
    tc.set_helper(&leaked_agent, &hired);
    tc.agent_spend(&thief, &token_id, &to, &1_000_000, &xlm);

    // The agent key leaks: the fleet guardian freezes the whole fleet (fleet nonce 1).
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        1,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&1, &sign_pq_65(&env, fleet_seed, &lock_msg));
    let lc = ParsecLockdownVaultClient::new(&env, &vault);
    assert!(lc.is_lockdown_image());

    // While locked down the vault guardian revokes the leaked agent (vault nonce 2) and rotates
    // to a fresh ML-DSA-65 guardian (vault nonce 3). Granting new policies stays blocked.
    assert!(lc
        .try_pq_set_agent_policy(
            &policy,
            &2,
            &sign_pq_65(&env, vault_seed, &Bytes::from_slice(&env, b"x"))
        )
        .is_err());
    lc.pq_revoke_agent(
        &leaked_agent,
        &2,
        &sign_vault_action(
            &env,
            &vault,
            vault_seed,
            b"rev_agent",
            2,
            &leaked_agent.clone().to_xdr(&env),
        ),
    );
    let new_seed = [0x56; 32];
    let new_guardian = commitment_65(&env, new_seed);
    lc.pq_rotate_guardian(
        &new_guardian,
        &3,
        &sign_vault_action(
            &env,
            &vault,
            vault_seed,
            b"rot_guard",
            3,
            &new_guardian.clone().to_xdr(&env),
        ),
    );
    assert!(lc.get_agent_policy(&leaked_agent).unwrap().revoked);
    assert_eq!(lc.get_guardian(), new_guardian);

    // Restore the fleet (fleet nonce 2): the revoked agent fails immediately.
    let rest_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_rest"),
        2,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE")),
    );
    fleet.restore_fleet_normal(&2, &sign_pq_65(&env, fleet_seed, &rest_msg));
    assert!(!tc.is_lockdown_image());
    assert_eq!(
        tc.try_agent_spend(&leaked_agent, &token_id, &to, &1_000_000, &xlm),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
    assert_eq!(
        tc.try_agent_spend(&thief, &token_id, &to, &1_000_000, &xlm),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );
    assert_eq!(tc.get_nonce(), 4);

    // Letting the agent in again does not bring back whom the thief had hired.
    env.as_contract(&vault, || {
        parsec_vault::agents::put_agent(&env, &policy);
    });
    tc.agent_spend(&leaked_agent, &token_id, &to, &1_000_000, &xlm);
    assert_eq!(
        tc.try_agent_spend(&thief, &token_id, &to, &1_000_000, &xlm),
        Err(Ok(TreasuryError::AgentRevokedOrExpired))
    );

    // The rotated guardian controls the restored vault; the old one does not.
    let mut raw = to.clone().to_xdr(&env);
    raw.append(&token_id.clone().to_xdr(&env));
    raw.append(&Bucket::ColdPq.to_xdr(&env));
    raw.append(&Bytes::from_array(&env, &1_000_000i128.to_be_bytes()));
    assert_eq!(
        tc.try_pq_withdraw(
            &to,
            &token_id,
            &Bucket::ColdPq,
            &1_000_000,
            &4,
            &sign_vault_action(&env, &vault, vault_seed, b"withdraw", 4, &raw)
        ),
        Err(Ok(TreasuryError::PqAuthFailed))
    );
    tc.pq_withdraw(
        &to,
        &token_id,
        &Bucket::ColdPq,
        &1_000_000,
        &4,
        &sign_vault_action(&env, &vault, new_seed, b"withdraw", 4, &raw),
    );
}

#[test]
fn test_unauthorized_deploy_fleet_vault_rejected_and_registry_unchanged() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let guard = Address::generate(&env);
    let vault_guardian = commitment_65(&env, [0x55; 32]);
    let split = split_70_20_10();
    let salt = BytesN::from_array(&env, &[7; 32]);

    // Wrong ML-DSA key (an attacker without the fleet guardian).
    let attacker_sig = sign_deploy(
        &env,
        &fleet_id,
        [0x99; 32],
        &salt,
        &vault_guardian,
        &guard,
        &split,
        1_005_000,
        0,
    );
    assert_eq!(
        fleet.try_deploy_fleet_vault(
            &salt,
            &vault_guardian,
            &guard,
            &split,
            &1_005_000,
            &0,
            &attacker_sig
        ),
        Err(Ok(FleetError::PqAuthFailed))
    );
    // Guardian signature replayed with tampered parameters (different vault guardian / split).
    // The ML-DSA host function traps on a signature that does not match the message, so the
    // call aborts instead of returning a contract error; either way nothing is deployed.
    let good_sig = sign_deploy(
        &env,
        &fleet_id,
        fleet_seed,
        &salt,
        &vault_guardian,
        &guard,
        &split,
        1_005_000,
        0,
    );
    let attacker_guardian = commitment_65(&env, [0x98; 32]);
    assert!(fleet
        .try_deploy_fleet_vault(
            &salt,
            &attacker_guardian,
            &guard,
            &split,
            &1_005_000,
            &0,
            &good_sig
        )
        .is_err());
    let hot_split = SplitRule {
        cold_bps: 0,
        reserve_bps: 0,
        hot_bps: 10_000,
    };
    assert!(fleet
        .try_deploy_fleet_vault(
            &salt,
            &vault_guardian,
            &guard,
            &hot_split,
            &1_005_000,
            &0,
            &good_sig
        )
        .is_err());
    // Wrong nonce.
    assert_eq!(
        fleet.try_deploy_fleet_vault(
            &salt,
            &vault_guardian,
            &guard,
            &split,
            &1_005_000,
            &5,
            &good_sig
        ),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(fleet.get_fleet_count(), 0);
    assert_eq!(fleet.list_fleet_vaults().len(), 0);

    // The genuine guardian signature deploys exactly one vault; replaying it is rejected.
    let v1 = fleet.deploy_fleet_vault(
        &salt,
        &vault_guardian,
        &guard,
        &split,
        &1_005_000,
        &0,
        &good_sig,
    );
    assert_eq!(
        fleet.try_deploy_fleet_vault(
            &salt,
            &vault_guardian,
            &guard,
            &split,
            &1_005_000,
            &0,
            &good_sig
        ),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(fleet.get_fleet_count(), 1);
    assert_eq!(fleet.get_fleet_vault_at(&0), Some(v1));
    assert_eq!(fleet.get_fleet_vault_at(&1), None);
}

#[test]
fn test_fleet_vault_index_and_bounded_pagination() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let guard = Address::generate(&env);
    let vault_guardian = commitment_65(&env, [0x55; 32]);
    let mut deployed = std::vec::Vec::new();
    for i in 0..5u8 {
        deployed.push(deploy_signed(
            &env,
            &fleet,
            &fleet_id,
            fleet_seed,
            i + 1,
            &vault_guardian,
            &guard,
            &split_70_20_10(),
            1_005_000,
        ));
    }
    assert_eq!(fleet.get_fleet_count(), 5);
    assert_eq!(fleet.get_fleet_status().fleet_size, 5);
    for (i, v) in deployed.iter().enumerate() {
        assert_eq!(fleet.get_fleet_vault_at(&(i as u32)), Some(v.clone()));
    }
    let page = fleet.list_fleet_vaults_page(&1, &2);
    assert_eq!(page.len(), 2);
    assert_eq!(page.get(0).unwrap(), deployed[1]);
    assert_eq!(page.get(1).unwrap(), deployed[2]);
    assert_eq!(fleet.list_fleet_vaults_page(&4, &10).len(), 1);
    assert_eq!(fleet.list_fleet_vaults_page(&9, &10).len(), 0);
    assert_eq!(fleet.list_fleet_vaults_page(&0, &1_000).len(), 5);
    assert_eq!(MAX_LISTED_VAULTS, 50);
    assert_eq!(fleet.list_fleet_vaults().len(), 5);
}
#[test]
fn test_timelocked_upgrade_propose_wait_execute_and_cancel() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);

    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_guardian = commitment_65(&env, fleet_seed);
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &fleet_guardian,
            &tag,
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    // Propose upgrade to w2
    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &prop_msg));

    // Cannot execute before timelock elapses
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::TimelockNotElapsed))
    );

    // Advance past 3600s -> permissionless execute succeeds
    env.ledger().set_timestamp(1_003_600);
    fleet.execute_fleet_upgrade();
    let status = fleet.get_fleet_status();
    assert_eq!(status.normal_wasm_hash, w2);
    assert_eq!(status.active_wasm_hash, w2);
    assert!(!status.has_pending_upgrade);

    // Propose another upgrade and cancel it
    let prop_msg2 = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        1,
        &hash_bytes(&env, &Bytes::from_array(&env, &w1.to_array())),
    );
    fleet.propose_fleet_upgrade(&w1, &1, &sign_pq_65(&env, fleet_seed, &prop_msg2));
    let canc_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"canc_upg"),
        2,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"CANCEL_UPG")),
    );
    fleet.cancel_fleet_upgrade(&2, &sign_pq_65(&env, fleet_seed, &canc_msg));
    assert!(!fleet.get_fleet_status().has_pending_upgrade);
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::NoPendingUpgrade))
    );
}

#[test]
fn test_fleet_invalid_nonce_and_bad_pq_sig_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let wrong_seed = [0x99; 32];
    let fleet_guardian = commitment_65(&env, fleet_seed);
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &fleet_guardian,
            &tag,
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    assert_eq!(
        fleet.try_activate_fleet_lockdown(&1, &sign_pq_65(&env, fleet_seed, &lock_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(
        fleet.try_activate_fleet_lockdown(&0, &sign_pq_65(&env, wrong_seed, &lock_msg)),
        Err(Ok(FleetError::PqAuthFailed))
    );
}

#[test]
fn test_sovereign_detach_from_fleet_compiles_and_executes_with_real_wasm() {
    let env = Env::default();
    env.mock_all_auths();
    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_wasm = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let oracle_id = env.register(MockOracle, ());
    let guard_id = register_guard(&env, &oracle_id);
    let fleet_seed = [0x44; 32];
    let vault_seed = [0x55; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &treasury_wasm,
            &lockdown_wasm,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let v1 = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        fleet_seed,
        9,
        &commitment_65(&env, vault_seed),
        &guard_id,
        &split_70_20_10(),
        1_005_000,
    );
    let tc = ParsecTreasuryClient::new(&env, &v1);
    let detach_msg = build_pq_action_message(
        &env,
        &v1,
        &Bytes::from_slice(&env, b"detach"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &treasury_wasm.to_array())),
    );
    tc.pq_detach_from_fleet(
        &treasury_wasm,
        &0,
        &sign_pq_65(&env, vault_seed, &detach_msg),
    );
    assert_eq!(tc.get_nonce(), 1);
    assert!(!tc.is_lockdown_image());
    let _ = TreasuryError::InvalidNonce;
}

#[test]
fn test_fleet_deploy_invalid_split_and_upgrade_auth_errors() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let wrong_seed = [0x99; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    assert!(fleet.get_pending_upgrade().is_none());

    let bad_split = SplitRule {
        cold_bps: 7000,
        reserve_bps: 2000,
        hot_bps: 500,
    };
    assert_eq!(
        fleet.try_deploy_fleet_vault(
            &BytesN::from_array(&env, &[1; 32]),
            &commitment_65(&env, [0x55; 32]),
            &Address::generate(&env),
            &bad_split,
            &1_000_000u64,
            &0,
            &sign_pq_65(&env, fleet_seed, &Bytes::from_slice(&env, b"unused"))
        ),
        Err(Ok(FleetError::InvalidSplitRule))
    );

    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w1.to_array())),
    );
    assert_eq!(
        fleet.try_propose_fleet_upgrade(&w1, &1, &sign_pq_65(&env, fleet_seed, &prop_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(
        fleet.try_propose_fleet_upgrade(&w1, &0, &sign_pq_65(&env, wrong_seed, &prop_msg)),
        Err(Ok(FleetError::PqAuthFailed))
    );
    assert_eq!(
        fleet.try_restore_fleet_normal(&1, &sign_pq_65(&env, fleet_seed, &prop_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
    assert_eq!(
        fleet.try_cancel_fleet_upgrade(&1, &sign_pq_65(&env, fleet_seed, &prop_msg)),
        Err(Ok(FleetError::InvalidNonce))
    );
}

#[test]
fn test_fleet_cancel_and_restore_wrong_sig_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let wrong_seed = [0x99; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let dummy = sign_pq_65(&env, wrong_seed, &Bytes::from_slice(&env, b"bad"));
    assert_eq!(
        fleet.try_cancel_fleet_upgrade(&0, &dummy),
        Err(Ok(FleetError::PqAuthFailed))
    );
    assert_eq!(
        fleet.try_restore_fleet_normal(&0, &dummy),
        Err(Ok(FleetError::PqAuthFailed))
    );
}

#[test]
fn test_fleet_execute_upgrade_without_proposal_rejected() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::NoPendingUpgrade))
    );
}

#[test]
fn test_fleet_status_initial_fields() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let tag = SorobanString::from_str(&env, "parsec-fleet-v1");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &tag,
            &w1,
            &w_lock,
            120u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let st = fleet.get_fleet_status();
    assert!(!st.lockdown_active);
    assert_eq!(st.fleet_size, 0);
    assert_eq!(st.timelock_secs, 120);
    assert_eq!(st.normal_wasm_hash, w1);
    assert_eq!(st.lockdown_wasm_hash, w_lock);
    assert_eq!(st.active_wasm_hash, w1);
    assert_eq!(fleet.list_fleet_vaults().len(), 0);
}

#[test]
fn test_fleet_lockdown_and_restore_idempotent_nonce_increments() {
    let env = Env::default();
    env.mock_all_auths();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&0, &sign_pq_65(&env, fleet_seed, &lock_msg));
    assert!(fleet.get_fleet_status().lockdown_active);
    assert_eq!(fleet.get_fleet_status().pq_nonce, 1);

    let rest_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_rest"),
        1,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE")),
    );
    fleet.restore_fleet_normal(&1, &sign_pq_65(&env, fleet_seed, &rest_msg));
    assert!(!fleet.get_fleet_status().lockdown_active);
    assert_eq!(fleet.get_fleet_status().pq_nonce, 2);
}

#[test]
fn test_fleet_deploy_vault_updates_list_and_active_wasm() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let v1 = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        [0x44; 32],
        11,
        &commitment_65(&env, [0x55; 32]),
        &Address::generate(&env),
        &split_70_20_10(),
        1_000_000,
    );
    assert_eq!(fleet.list_fleet_vaults().len(), 1);
    assert_eq!(fleet.list_fleet_vaults().get(0).unwrap(), v1);
    assert_eq!(fleet.get_fleet_status().fleet_size, 1);
}

#[test]
fn test_fleet_deploy_vault_split_100_percent_cold_allowed() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let v1 = deploy_signed(
        &env,
        &fleet,
        &fleet_id,
        [0x44; 32],
        12,
        &commitment_65(&env, [0x55; 32]),
        &Address::generate(&env),
        &SplitRule {
            cold_bps: 10_000,
            reserve_bps: 0,
            hot_bps: 0,
        },
        1_000_000,
    );
    assert!(!ParsecTreasuryClient::new(&env, &v1).is_lockdown_image());
}

#[test]
fn test_fleet_propose_upgrade_sets_pending_upgrade_and_flag() {
    let env = Env::default();
    env.ledger().set_timestamp(5_000);
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &msg));
    assert!(fleet.get_fleet_status().has_pending_upgrade);
    let pending = fleet.get_pending_upgrade().unwrap();
    assert_eq!(pending.wasm_hash, w2);
    assert_eq!(pending.activate_after, 5_600);
}

#[test]
fn test_execute_fleet_upgrade_blocked_while_lockdown_active() {
    // No `mock_all_auths`: `execute_fleet_upgrade` is permissionless, so any caller can try it.
    let env = Env::default();
    env.ledger().set_timestamp(1_000);
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            100u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    // Guardian proposes an upgrade (nonce 0), then activates the lockdown (nonce 1).
    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &prop_msg));
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        1,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    fleet.activate_fleet_lockdown(&1, &sign_pq_65(&env, fleet_seed, &lock_msg));
    assert!(fleet.get_fleet_status().lockdown_active);

    // The timelock has elapsed, yet an unauthenticated caller still cannot lift the lockdown
    // (or swap the active image) through the pending upgrade.
    env.ledger().set_timestamp(1_100);
    assert_eq!(
        fleet.try_execute_fleet_upgrade(),
        Err(Ok(FleetError::LockdownActive))
    );
    let st = fleet.get_fleet_status();
    assert!(st.lockdown_active);
    assert_eq!(st.active_wasm_hash, w_lock);
    assert_eq!(st.normal_wasm_hash, w1);
    assert!(st.has_pending_upgrade);
    assert_eq!(st.pq_nonce, 2);

    // Only the guardian-signed restore lifts the lockdown (nonce 2).
    let rest_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_rest"),
        2,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_RESTORE")),
    );
    fleet.restore_fleet_normal(&2, &sign_pq_65(&env, fleet_seed, &rest_msg));
    let st = fleet.get_fleet_status();
    assert!(!st.lockdown_active);
    assert_eq!(st.active_wasm_hash, w1);

    // After the restore, the pending upgrade executes cleanly and leaves lockdown off.
    fleet.execute_fleet_upgrade();
    let st = fleet.get_fleet_status();
    assert!(!st.lockdown_active);
    assert_eq!(st.active_wasm_hash, w2);
    assert_eq!(st.normal_wasm_hash, w2);
    assert!(!st.has_pending_upgrade);
}

#[test]
fn test_fleet_zero_timelock_allows_immediate_upgrade() {
    let env = Env::default();
    env.ledger().set_timestamp(2_000);
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w2 = load_wasm(&env, "parsec_channel.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            0u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let prop_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"prop_upg"),
        0,
        &hash_bytes(&env, &Bytes::from_array(&env, &w2.to_array())),
    );
    fleet.propose_fleet_upgrade(&w2, &0, &sign_pq_65(&env, fleet_seed, &prop_msg));
    fleet.execute_fleet_upgrade();
    assert_eq!(fleet.get_fleet_status().normal_wasm_hash, w2);
}

#[test]
fn test_fleet_lockdown_replay_same_nonce_rejected() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &w1,
            &w_lock,
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    let lock_msg = build_pq_action_message(
        &env,
        &fleet_id,
        &Bytes::from_slice(&env, b"fleet_lock"),
        0,
        &hash_bytes(&env, &Bytes::from_slice(&env, b"FLEET_LOCKDOWN")),
    );
    let sig = sign_pq_65(&env, fleet_seed, &lock_msg);
    fleet.activate_fleet_lockdown(&0, &sig);
    assert_eq!(
        fleet.try_activate_fleet_lockdown(&0, &sig),
        Err(Ok(FleetError::InvalidNonce))
    );
}

#[test]
fn test_deploy_vault_payload_matches_sdk_vector() {
    // Same inputs as packages/sdk/test (buildDeployFleetVaultPayloadHash parity vector).
    let env = Env::default();
    let raw = deploy_vault_payload(
        &env,
        &BytesN::from_array(&env, &[1; 32]),
        &PqKeyCommitment {
            param_set: PqParamSet::MlDsa65,
            pk_hash: BytesN::from_array(&env, &[2; 32]),
        },
        &Address::from_str(
            &env,
            "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
        ),
        &split_70_20_10(),
        1_700_000_000,
    );
    let expected: [u8; 32] = [
        0x55, 0x84, 0x2f, 0x90, 0x5f, 0xe5, 0x73, 0x7f, 0x4b, 0xe7, 0x60, 0x87, 0x8e, 0xe8, 0x30,
        0x92, 0x82, 0x43, 0xe6, 0x1b, 0x47, 0xb1, 0xb0, 0x1e, 0x4f, 0xc9, 0xdb, 0x1a, 0xf4, 0x5e,
        0x8b, 0x9f,
    ];
    assert_eq!(hash_bytes(&env, &raw).to_array(), expected);
}

#[test]
fn test_fleet_tag_preserved_in_status() {
    let env = Env::default();
    let w1 = load_wasm(&env, "parsec_treasury.wasm");
    let w_lock = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let tag = SorobanString::from_str(&env, "custom-tag-v2");
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, [0x44; 32]),
            &tag,
            &w1,
            &w_lock,
            10u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);
    assert_eq!(fleet.get_fleet_status().tag, tag);
}

/// A vault with its own copy of the code (such as the live agent's vault, which standard x402
/// clients must be able to simulate) follows the freeze of the fleet it was created with.
#[test]
fn test_vault_with_its_own_code_follows_the_fleet_freeze() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let oracle_id = env.register(MockOracle, ());
    MockOracleClient::new(&env, &oracle_id).set(&14, &25_000_000_000_000, &999_990);
    let guard_id = register_guard(&env, &oracle_id);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token_id = sac.address();
    let token = TokenClient::new(&env, &token_id);

    let treasury_wasm = load_wasm(&env, "parsec_treasury.wasm");
    let fleet_seed = [0x44; 32];
    let fleet_id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, fleet_seed),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &treasury_wasm,
            &load_wasm(&env, "parsec_lockdown_wasm.wasm"),
            3_600u64,
            None::<Address>,
        ),
    );
    let fleet = ParsecFleetManagerClient::new(&env, &fleet_id);

    let vault_seed = [0x55; 32];
    let agent = Address::generate(&env);
    let rcpt = Address::generate(&env);
    let depositor = Address::generate(&env);
    StellarAssetClient::new(&env, &token_id).mint(&depositor, &400_000_000);
    let xlm = symbol_short!("XLM");
    let new_vault = |follows: Option<Address>| {
        let id = env.register(
            ParsecTreasury,
            (
                &commitment_65(&env, vault_seed),
                &guard_id,
                &split_70_20_10(),
                1_005_000u64,
                &follows,
            ),
        );
        let tc = ParsecTreasuryClient::new(&env, &id);
        tc.deposit_muxed(
            &depositor,
            MuxedAddress::new(id.clone(), 4021),
            &token_id,
            &100_000_000,
        );
        let mut raw = token_id.clone().to_xdr(&env);
        raw.append(&xlm.clone().to_xdr(&env));
        tc.pq_register_token(
            &token_id,
            &xlm,
            &0,
            &sign_vault_action(&env, &id, vault_seed, b"reg_token", 0, &raw),
        );
        let policy = AgentPolicy {
            agent: agent.clone(),
            daily_usd_cap_e7: 50_000_000,
            per_tx_usd_cap_e7: 50_000_000,
            min_interval_secs: 0,
            allowlist: vec![&env, rcpt.clone()],
            expires_at: 2_000_000,
            revoked: false,
            key_signs: false,
            hidden: HiddenLimits::No,
        };
        let policy_raw = policy.clone().to_xdr(&env);
        tc.pq_set_agent_policy(
            &policy,
            &1,
            &sign_vault_action(&env, &id, vault_seed, b"set_agent", 1, &policy_raw),
        );
        id
    };
    let follower = new_vault(Some(fleet_id.clone()));
    let independent = new_vault(None);
    let spend = |vault: &Address| {
        ParsecTreasuryClient::new(&env, vault).try_agent_spend(
            &agent,
            &token_id,
            MuxedAddress::from(rcpt.clone()),
            &1_000_000,
            &xlm,
        )
    };
    let frozen = |vault: &Address| ParsecTreasuryClient::new(&env, vault).is_frozen();
    assert!(spend(&follower).is_ok());
    assert!(!frozen(&follower));

    let lock = sign_vault_action(
        &env,
        &fleet_id,
        fleet_seed,
        b"fleet_lock",
        0,
        &Bytes::from_slice(&env, b"FLEET_LOCKDOWN"),
    );
    fleet.activate_fleet_lockdown(&0, &lock);
    assert!(fleet.is_lockdown_active());
    let before = token.balance(&rcpt);
    assert_eq!(spend(&follower), Err(Ok(TreasuryError::FleetLockedDown)));
    assert!(frozen(&follower));
    assert_eq!(token.balance(&rcpt), before);
    // Somebody else's vault is none of this fleet's business.
    assert!(spend(&independent).is_ok());
    assert!(!frozen(&independent));

    // The owner's own key keeps working during the freeze.
    let mut raw = MuxedAddress::from(rcpt.clone()).to_xdr(&env);
    raw.append(&token_id.clone().to_xdr(&env));
    raw.append(&Bucket::ColdPq.to_xdr(&env));
    raw.append(&Bytes::from_array(&env, &5_000_000i128.to_be_bytes()));
    ParsecTreasuryClient::new(&env, &follower).pq_withdraw(
        MuxedAddress::from(rcpt.clone()),
        &token_id,
        &Bucket::ColdPq,
        &5_000_000,
        &2,
        &sign_vault_action(&env, &follower, vault_seed, b"withdraw", 2, &raw),
    );

    let restore = sign_vault_action(
        &env,
        &fleet_id,
        fleet_seed,
        b"fleet_rest",
        1,
        &Bytes::from_slice(&env, b"FLEET_RESTORE"),
    );
    fleet.restore_fleet_normal(&1, &restore);
    assert!(spend(&follower).is_ok());

    // A fleet that cannot be read counts as frozen.
    let orphan = new_vault(Some(guard_id.clone()));
    assert_eq!(spend(&orphan), Err(Ok(TreasuryError::FleetLockedDown)));
}

const FLEET: [u8; 32] = [0x44; 32];

struct Fleet<'a> {
    env: Env,
    client: ParsecFleetManagerClient<'a>,
    guard: Address,
    code: BytesN<32>,
    lockdown_code: BytesN<32>,
}

fn new_fleet<'a>(alarm: Option<Address>, env: Env) -> Fleet<'a> {
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let code = load_wasm(&env, "parsec_treasury.wasm");
    let lockdown_code = load_wasm(&env, "parsec_lockdown_wasm.wasm");
    let id = env.register(
        ParsecFleetManager,
        (
            &commitment_65(&env, FLEET),
            &SorobanString::from_str(&env, "parsec-fleet-v1"),
            &code,
            &lockdown_code,
            3_600u64,
            alarm,
        ),
    );
    let oracle = env.register(MockOracle, ());
    let guard = register_guard(&env, &oracle);
    Fleet {
        client: ParsecFleetManagerClient::new(&env, &id),
        env,
        guard,
        code,
        lockdown_code,
    }
}

impl Fleet<'_> {
    /// An order of `seed` at the current nonce.
    fn sign(&self, seed: [u8; 32], tag: &[u8], raw: &Bytes) -> (u64, PqSignaturePayload) {
        let nonce = self.client.get_fleet_status().pq_nonce;
        let sig = sign_vault_action(&self.env, &self.client.address, seed, tag, nonce, raw);
        (nonce, sig)
    }
    fn lock(&self) {
        let word = Bytes::from_slice(&self.env, b"FLEET_LOCKDOWN");
        let (nonce, sig) = self.sign(FLEET, b"fleet_lock", &word);
        self.client.activate_fleet_lockdown(&nonce, &sig);
    }
    fn restore(&self, seed: [u8; 32]) {
        let word = Bytes::from_slice(&self.env, b"FLEET_RESTORE");
        let (nonce, sig) = self.sign(seed, b"fleet_rest", &word);
        self.client.restore_fleet_normal(&nonce, &sig);
    }
    fn deploy(&self, salt: u8) -> Address {
        deploy_signed(
            &self.env,
            &self.client,
            &self.client.address,
            FLEET,
            salt,
            &commitment_65(&self.env, [0x55; 32]),
            &self.guard,
            &split_70_20_10(),
            0,
        )
    }
}

#[test]
fn a_new_guardian_takes_the_fleet_over_and_the_old_one_is_out() {
    let f = new_fleet(None, Env::default());
    let next = commitment_65(&f.env, [9; 32]);
    let raw = next.clone().to_xdr(&f.env);
    let (nonce, wrong) = f.sign([9; 32], b"rot_guard", &raw);
    assert!(f
        .client
        .try_pq_rotate_guardian(&next, &nonce, &wrong)
        .is_err());
    let (nonce, sig) = f.sign(FLEET, b"rot_guard", &raw);
    f.client.pq_rotate_guardian(&next, &nonce, &sig);
    assert_eq!(f.client.get_fleet_status().guardian, next);
    let word = Bytes::from_slice(&f.env, b"FLEET_LOCKDOWN");
    let (nonce, old) = f.sign(FLEET, b"fleet_lock", &word);
    assert!(f.client.try_activate_fleet_lockdown(&nonce, &old).is_err());
    let (nonce, new) = f.sign([9; 32], b"fleet_lock", &word);
    f.client.activate_fleet_lockdown(&nonce, &new);
    f.restore([9; 32]);
    assert!(!f.client.is_lockdown_active());
}

#[test]
fn no_vault_joins_a_stopped_fleet() {
    let f = new_fleet(None, Env::default());
    f.deploy(1);
    f.lock();
    let salt = BytesN::from_array(&f.env, &[2; 32]);
    let (guardian, split) = (commitment_65(&f.env, [0x55; 32]), split_70_20_10());
    let nonce = f.client.get_fleet_status().pq_nonce;
    let sig = sign_deploy(
        &f.env,
        &f.client.address,
        FLEET,
        &salt,
        &guardian,
        &f.guard,
        &split,
        0,
        nonce,
    );
    assert_eq!(
        f.client
            .try_deploy_fleet_vault(&salt, &guardian, &f.guard, &split, &0, &nonce, &sig),
        Err(Ok(FleetError::LockdownActive))
    );
    f.restore(FLEET);
    f.deploy(2);
    assert_eq!(f.client.get_fleet_count(), 2);
}

#[test]
fn new_lockdown_code_waits_like_every_other_code() {
    let f = new_fleet(None, Env::default());
    let vault = f.deploy(1);
    // Any other uploaded code will do to see which one runs.
    let raw = Bytes::from(f.code.clone());
    let (nonce, sig) = f.sign(FLEET, b"prop_lock", &raw);
    f.client.propose_lockdown_code(&f.code, &nonce, &sig);
    assert!(f.client.get_fleet_status().has_pending_lockdown_code);
    assert_eq!(
        f.client.try_execute_lockdown_code(),
        Err(Ok(FleetError::TimelockNotElapsed))
    );

    // A stop in between runs the code that was agreed before, and nobody swaps it meanwhile.
    f.env.ledger().set_timestamp(1_003_600);
    f.lock();
    assert!(ParsecLockdownVaultClient::new(&f.env, &vault).is_lockdown_image());
    assert_eq!(
        f.client.try_execute_lockdown_code(),
        Err(Ok(FleetError::LockdownActive))
    );
    f.restore(FLEET);
    f.client.execute_lockdown_code();
    let status = f.client.get_fleet_status();
    assert_eq!(status.lockdown_wasm_hash, f.code);
    assert!(!status.has_pending_lockdown_code);

    // Cancelling takes back whatever is waiting.
    let raw = Bytes::from(f.lockdown_code.clone());
    let (nonce, sig) = f.sign(FLEET, b"prop_lock", &raw);
    f.client
        .propose_lockdown_code(&f.lockdown_code, &nonce, &sig);
    let (nonce, sig) = f.sign(
        FLEET,
        b"canc_upg",
        &Bytes::from_slice(&f.env, b"CANCEL_UPG"),
    );
    f.client.cancel_fleet_upgrade(&nonce, &sig);
    f.env.ledger().set_timestamp(2_000_000);
    assert_eq!(
        f.client.try_execute_lockdown_code(),
        Err(Ok(FleetError::NoPendingUpgrade))
    );
}

/// Says what `parsec-stop-card` says when somebody raised the alarm.
#[contract]
pub struct Siren;

#[contractimpl]
impl Siren {
    pub fn set(env: Env, at: Option<u32>) {
        env.storage().instance().set(&symbol_short!("at"), &at);
    }
    pub fn alarm_raised_at(env: Env) -> Option<u32> {
        env.storage()
            .instance()
            .get(&symbol_short!("at"))
            .unwrap_or(None)
    }
}

#[test]
fn anybody_stops_the_fleet_on_an_alarm_once() {
    let env = Env::default();
    let siren = SirenClient::new(&env, &env.register(Siren, ()));
    let f = new_fleet(Some(siren.address.clone()), env.clone());
    let vaults = [f.deploy(1), f.deploy(2)];
    env.set_auths(&[]);
    assert_eq!(f.client.try_lock_on_alarm(), Err(Ok(FleetError::NoAlarm)));

    siren.set(&Some(70));
    f.client.lock_on_alarm();
    for v in &vaults {
        assert!(ParsecLockdownVaultClient::new(&env, v).is_lockdown_image());
    }
    // The guardian knows about it and opens again; the same alarm does not lock a second time.
    f.restore(FLEET);
    assert_eq!(f.client.stop_epoch(), 1);
    assert_eq!(f.client.try_lock_on_alarm(), Err(Ok(FleetError::NoAlarm)));
    siren.set(&Some(90));
    f.client.lock_on_alarm();
    assert!(f.client.is_lockdown_active());
    f.restore(FLEET);

    // A fleet can leave the alarm with its guardian's signature.
    let none: Option<Address> = None;
    let (nonce, sig) = f.sign(FLEET, b"set_alarm", &none.clone().to_xdr(&env));
    f.client.pq_set_alarm(&none, &nonce, &sig);
    siren.set(&Some(110));
    assert_eq!(f.client.try_lock_on_alarm(), Err(Ok(FleetError::NoAlarm)));
}
