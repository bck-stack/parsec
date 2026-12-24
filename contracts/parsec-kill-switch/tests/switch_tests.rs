use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_kill_switch::{ParsecKillSwitch, ParsecKillSwitchClient, SwitchError};
use parsec_treasury::{ParsecTreasury, ParsecTreasuryClient, TreasuryError};
use parsec_types::{
    build_pq_action_message, compute_pk_hash, hash_bytes, PqKeyCommitment, PqParamSet,
    PqSignaturePayload, SplitRule, PARSEC_MLDSA_CONTEXT,
};
use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    symbol_short,
    testutils::{Address as _, Ledger as _},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthPayload, ContextRuleType, Signer, SmartAccountError,
};

const OWNER: [u8; 32] = [7; 32];
const NEW_OWNER: [u8; 32] = [8; 32];

fn commitment(env: &Env, seed: [u8; 32]) -> PqKeyCommitment {
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    PqKeyCommitment {
        param_set: PqParamSet::MlDsa65,
        pk_hash: compute_pk_hash(
            env,
            &Bytes::from_array(env, &sk.verifying_key().encode().into()),
        ),
    }
}

fn sign(
    env: &Env,
    contract: &Address,
    seed: [u8; 32],
    tag: &[u8],
    payload: &Bytes,
    nonce: u64,
) -> PqSignaturePayload {
    let msg = build_pq_action_message(
        env,
        contract,
        &Bytes::from_slice(env, tag),
        nonce,
        &hash_bytes(env, payload),
    );
    let mut buf = [0u8; 512];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    let sk = ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into());
    let sig = sk
        .sign_deterministic(&buf[..len], PARSEC_MLDSA_CONTEXT)
        .unwrap();
    PqSignaturePayload {
        public_key: Bytes::from_array(env, &sk.verifying_key().encode().into()),
        signature: Bytes::from_array(env, &sig.encode().into()),
    }
}

fn switch(env: &Env) -> ParsecKillSwitchClient<'_> {
    let id = env.register(ParsecKillSwitch, (commitment(env, OWNER),));
    ParsecKillSwitchClient::new(env, &id)
}

fn turn(env: &Env, s: &ParsecKillSwitchClient, seed: [u8; 32], freeze: bool, nonce: u64) -> bool {
    let (tag, word): (&[u8], &[u8]) = if freeze {
        (b"freeze_all", b"FREEZE_ALL")
    } else {
        (b"resume_all", b"RESUME_ALL")
    };
    let sig = sign(
        env,
        &s.address,
        seed,
        tag,
        &Bytes::from_slice(env, word),
        nonce,
    );
    if freeze {
        s.try_pq_freeze_all(&nonce, &sig).is_ok()
    } else {
        s.try_pq_resume_all(&nonce, &sig).is_ok()
    }
}

#[test]
fn only_the_owner_turns_the_switch_and_each_signature_works_once() {
    let env = Env::default();
    let s = switch(&env);
    assert!(!s.is_lockdown_active());

    assert!(!turn(&env, &s, NEW_OWNER, true, 0));
    let freeze = sign(
        &env,
        &s.address,
        OWNER,
        b"freeze_all",
        &Bytes::from_slice(&env, b"FREEZE_ALL"),
        0,
    );
    // A freeze signature does not resume, and cannot be used twice.
    assert!(s.try_pq_resume_all(&0, &freeze).is_err());
    s.pq_freeze_all(&0, &freeze);
    assert!(s.is_lockdown_active());
    assert_eq!(
        s.try_pq_freeze_all(&0, &freeze),
        Err(Ok(SwitchError::InvalidNonce))
    );
    assert!(turn(&env, &s, OWNER, false, 1));
    assert!(!s.is_lockdown_active());

    // Another switch of the same owner does not accept the signature.
    let other = switch(&env);
    assert!(other.try_pq_freeze_all(&0, &freeze).is_err());
    assert!(!other.is_lockdown_active());
}

#[test]
fn a_rotated_key_takes_over_and_the_old_one_stops() {
    let env = Env::default();
    let s = switch(&env);
    let next = commitment(&env, NEW_OWNER);
    let sig = sign(
        &env,
        &s.address,
        OWNER,
        b"rot_guard",
        &next.clone().to_xdr(&env),
        0,
    );
    s.pq_rotate_guardian(&next, &0, &sig);
    assert!(!turn(&env, &s, OWNER, true, 1));
    assert!(turn(&env, &s, NEW_OWNER, true, 1));
    let state = s.get_state();
    assert_eq!(
        (state.guardian, state.pq_nonce, state.frozen),
        (next, 2, true)
    );
}

fn vault<'a>(env: &Env, fleet: Option<Address>) -> ParsecTreasuryClient<'a> {
    let id = env.register(
        ParsecTreasury,
        (
            commitment(env, OWNER),
            Address::generate(env),
            SplitRule {
                cold_bps: 7000,
                reserve_bps: 2000,
                hot_bps: 1000,
            },
            0u64,
            fleet,
        ),
    );
    ParsecTreasuryClient::new(env, &id)
}

fn set_fleet(
    env: &Env,
    v: &ParsecTreasuryClient,
    fleet: Option<Address>,
    nonce: u64,
) -> Result<(), TreasuryError> {
    let sig = sign(
        env,
        &v.address,
        OWNER,
        b"set_fleet",
        &fleet.clone().to_xdr(env),
        nonce,
    );
    v.try_pq_set_fleet(&fleet, &nonce, &sig)
        .map(|_| ())
        .map_err(|e| e.unwrap())
}

#[test]
fn one_signature_stops_every_vault_that_follows_the_switch() {
    let env = Env::default();
    let s = switch(&env);
    let born_with_it = vault(&env, Some(s.address.clone()));
    let joined_later = vault(&env, None);
    let on_its_own = vault(&env, None);
    set_fleet(&env, &joined_later, Some(s.address.clone()), 0).unwrap();
    assert_eq!(
        joined_later.get_state().fleet_manager,
        Some(s.address.clone())
    );

    assert!(turn(&env, &s, OWNER, true, 0));
    assert!(born_with_it.is_frozen() && joined_later.is_frozen());
    assert!(!on_its_own.is_frozen());

    // Leaving takes the vault owner's signature, and works during a freeze too.
    set_fleet(&env, &joined_later, None, 1).unwrap();
    assert!(!joined_later.is_frozen());

    assert!(turn(&env, &s, OWNER, false, 1));
    assert!(!born_with_it.is_frozen());
}

#[test]
fn a_vault_refuses_a_switch_that_gives_no_answer() {
    let env = Env::default();
    let v = vault(&env, None);
    let not_a_switch = vault(&env, None);
    for wrong in [not_a_switch.address.clone(), Address::generate(&env)] {
        assert_eq!(
            set_fleet(&env, &v, Some(wrong), 0),
            Err(TreasuryError::FleetNotReadable)
        );
    }
    assert!(!v.is_frozen());
    assert_eq!(v.get_nonce(), 0);
}

/// A smart account made of OpenZeppelin's own building blocks. Nothing in it knows Parsec.
#[contract]
pub struct OzAccount;

#[contractimpl]
impl OzAccount {
    pub fn __constructor(env: Env, signers: Vec<Signer>, policies: Map<Address, Val>) {
        smart_account::add_context_rule(
            &env,
            &ContextRuleType::Default,
            &String::from_str(&env, "agent"),
            None,
            &signers,
            &policies,
        );
    }

    pub fn remove_policy(env: Env, rule: u32, policy: u32) {
        env.current_contract_address().require_auth();
        smart_account::remove_policy(&env, rule, policy);
    }
}

#[contractimpl]
impl CustomAccountInterface for OzAccount {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    fn __check_auth(
        env: Env,
        payload: Hash<32>,
        signatures: AuthPayload,
        contexts: Vec<Context>,
    ) -> Result<(), SmartAccountError> {
        smart_account::do_check_auth(&env, &payload, &signatures, &contexts)
    }
}

/// Accepts the signature `ok`, so the tests decide who signed.
#[contract]
pub struct WordVerifier;

#[contractimpl]
impl WordVerifier {
    pub fn verify(env: Env, _hash: Bytes, _key: Bytes, sig: Bytes) -> bool {
        sig == Bytes::from_slice(&env, b"ok")
    }
    pub fn canonicalize_key(_env: Env, key: Bytes) -> Bytes {
        key
    }
    pub fn batch_canonicalize_key(_env: Env, keys: Vec<Bytes>) -> Vec<Bytes> {
        keys
    }
}

/// Another policy of the account's owner, such as a threshold: here it accepts any signer.
#[contract]
pub struct AnySigner;

#[contractimpl]
impl AnySigner {
    pub fn enforce(_e: Env, _c: Val, _s: Val, _r: Val, _a: Address) {}
    pub fn install(_e: Env, _p: Val, _r: Val, _a: Address) {}
    pub fn uninstall(_e: Env, _r: Val, _a: Address) {}
}

struct Oz {
    account: Address,
    signers: std::vec::Vec<Signer>,
}

fn oz_account(env: &Env, signer_count: u8, policies: &[&Address]) -> Oz {
    let verifier = env.register(WordVerifier, ());
    let signers: std::vec::Vec<Signer> = (0..signer_count)
        .map(|i| Signer::External(verifier.clone(), Bytes::from_array(env, &[i; 32])))
        .collect();
    let mut attached: Map<Address, Val> = Map::new(env);
    for p in policies {
        attached.set((*p).clone(), ().into_val(env));
    }
    let list: Vec<Signer> = Vec::from_iter(env, signers.iter().cloned());
    Oz {
        account: env.register(OzAccount, (list, attached)),
        signers,
    }
}

/// Does the account authorize a payment that signers `who` signed?
fn authorizes(env: &Env, oz: &Oz, who: &[usize]) -> bool {
    let mut signers: Map<Signer, Bytes> = Map::new(env);
    for i in who {
        signers.set(oz.signers[*i].clone(), Bytes::from_slice(env, b"ok"));
    }
    let payload = AuthPayload {
        signers,
        context_rule_ids: vec![env, 0u32],
    };
    let pay = Context::Contract(ContractContext {
        contract: Address::generate(env),
        fn_name: symbol_short!("transfer"),
        args: (oz.account.clone(), Address::generate(env), 5i128).into_val(env),
    });
    env.try_invoke_contract_check_auth::<SmartAccountError>(
        &oz.account,
        &BytesN::from_array(env, &[1; 32]),
        payload.into_val(env),
        &vec![env, pay],
    )
    .is_ok()
}

#[test]
fn the_same_signature_stops_an_openzeppelin_account_and_a_vault() {
    let env = Env::default();
    let s = switch(&env);
    let v = vault(&env, Some(s.address.clone()));
    let oz = oz_account(&env, 1, &[&s.address]);
    let bystander = oz_account(&env, 1, &[]);
    assert!(authorizes(&env, &oz, &[0]));

    assert!(turn(&env, &s, OWNER, true, 0));
    assert!(v.is_frozen());
    assert!(!authorizes(&env, &oz, &[0]));
    assert!(authorizes(&env, &bystander, &[0]));

    assert!(turn(&env, &s, OWNER, false, 1));
    assert!(authorizes(&env, &oz, &[0]));
}

#[test]
fn attaching_the_switch_never_changes_who_has_to_sign() {
    let env = Env::default();
    let s = switch(&env);

    // On its own it asks for every signer, like a rule without policies.
    let alone = oz_account(&env, 2, &[&s.address]);
    let without = oz_account(&env, 2, &[]);
    for account in [&alone, &without] {
        assert!(!authorizes(&env, account, &[]));
        assert!(!authorizes(&env, account, &[0]));
        assert!(!authorizes(&env, account, &[1]));
        assert!(authorizes(&env, account, &[0, 1]));
    }

    // Next to another policy, that policy decides.
    let other = env.register(AnySigner, ());
    let both = oz_account(&env, 2, &[&s.address, &other]);
    assert!(authorizes(&env, &both, &[1]));
    assert!(turn(&env, &s, OWNER, true, 0));
    assert!(!authorizes(&env, &both, &[0, 1]));
}

#[test]
fn an_account_can_leave_during_a_freeze() {
    let env = Env::default();
    let s = switch(&env);
    let oz = oz_account(&env, 1, &[&s.address]);
    assert!(turn(&env, &s, OWNER, true, 0));
    env.mock_all_auths();
    OzAccountClient::new(&env, &oz.account).remove_policy(&0, &0);
    env.set_auths(&[]);
    assert!(authorizes(&env, &oz, &[0]));
}

#[test]
fn asking_the_switch_keeps_it_alive() {
    let env = Env::default();
    let s = switch(&env);
    let v = vault(&env, Some(s.address.clone()));
    for _ in 0..20 {
        env.ledger().with_mut(|l| l.sequence_number += 100_000);
        env.as_contract(&v.address, || {
            env.storage().instance().extend_ttl(200_000, 200_000)
        });
        assert!(!v.is_frozen());
    }
}
