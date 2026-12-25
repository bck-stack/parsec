use ml_dsa::{ExpandedSigningKey, MlDsa65};
use parsec_kill_switch::{CardOrder, ParsecKillSwitch, ParsecKillSwitchClient, SwitchError};
use parsec_price_guard::{OracleConfig, ParsecPriceGuard};
use parsec_stop_card::{
    AlarmProof, AlarmTerms, CardError, CardTerms, ParsecStopCard, ParsecStopCardClient,
};
use parsec_treasury::{ParsecTreasury, ParsecTreasuryClient, TreasuryError};
use parsec_types::{
    build_alarm_message, build_leak_report_message, build_pq_action_message, compute_pk_hash,
    hash_bytes, AgentPolicy, Asset, HiddenLimits, PqKeyCommitment, PqParamSet, PqSignaturePayload,
    PriceData, SplitRule, NOBODYS_ED25519, NOBODYS_P256, PARSEC_MLDSA_CONTEXT,
};
use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    symbol_short,
    testutils::{Address as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Map, MuxedAddress, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthPayload, ContextRuleType, Signer, SmartAccountError,
};

const OWNER: [u8; 32] = [7; 32];
const NEW_OWNER: [u8; 32] = [8; 32];

/// The alarm with the keys nobody has.
fn alarm(env: &Env) -> AlarmTerms {
    AlarmTerms {
        ed25519: BytesN::from_array(env, &NOBODYS_ED25519),
        p256: BytesN::from_array(env, &NOBODYS_P256),
        drill_ledgers: None,
    }
}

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
    let id = env.register(
        ParsecKillSwitch,
        (commitment(env, OWNER), None::<CardOrder>),
    );
    ParsecKillSwitchClient::new(env, &id)
}

fn turn(env: &Env, s: &ParsecKillSwitchClient, seed: [u8; 32], freeze: bool, nonce: u64) -> bool {
    if !freeze {
        return resume(env, s, seed, None, nonce).is_ok();
    }
    let word = Bytes::from_slice(env, b"FREEZE_ALL");
    let sig = sign(env, &s.address, seed, b"freeze_all", &word, nonce);
    s.try_pq_freeze_all(&nonce, &sig).is_ok()
}

fn resume(
    env: &Env,
    s: &ParsecKillSwitchClient,
    seed: [u8; 32],
    new_card: Option<BytesN<32>>,
    nonce: u64,
) -> Result<(), SwitchError> {
    let mut word = Bytes::from_slice(env, b"RESUME_ALL");
    word.append(&new_card.clone().to_xdr(env));
    let sig = sign(env, &s.address, seed, b"resume_all", &word, nonce);
    s.try_pq_resume_all(&new_card, &nonce, &sig)
        .map(|_| ())
        .map_err(|e| e.unwrap_or(SwitchError::PqAuthFailed))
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
    assert!(s.try_pq_resume_all(&None, &0, &freeze).is_err());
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

/// A policy that decides about something else and leaves the signers to others.
#[contract]
pub struct AnySigner;

#[contractimpl]
impl AnySigner {
    pub fn enforce(_e: Env, _c: Val, _s: Val, _r: Val, _a: Address) {}
    pub fn install(_e: Env, _p: Val, _r: Val, _a: Address) {}
    pub fn uninstall(_e: Env, _r: Val, _a: Address) {}
}

/// Does the account let its agents call `fn_name` of `contract`?
fn may_call(env: &Env, oz: &Oz, contract: &Address, fn_name: &str) -> bool {
    let mut signers: Map<Signer, Bytes> = Map::new(env);
    for s in &oz.signers {
        signers.set(s.clone(), Bytes::from_slice(env, b"ok"));
    }
    let call = Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: Symbol::new(env, fn_name),
        args: Vec::new(env),
    });
    env.try_invoke_contract_check_auth::<SmartAccountError>(
        &oz.account,
        &BytesN::from_array(env, &[1; 32]),
        AuthPayload {
            signers,
            context_rule_ids: vec![env, 0u32],
        }
        .into_val(env),
        &vec![env, call],
    )
    .is_ok()
}

/// An agent with a rule for everything must not take the switch off its own account.
#[test]
fn a_guarded_rule_cannot_take_the_switch_off() {
    let env = Env::default();
    let s = switch(&env);
    let oz = oz_account(&env, 1, &[&s.address]);
    assert!(may_call(&env, &oz, &Address::generate(&env), "transfer"));
    assert!(!may_call(&env, &oz, &Address::generate(&env), "approve"));
    assert!(!may_call(&env, &oz, &oz.account, "remove_policy"));
    assert!(!may_call(&env, &oz, &s.address, "uninstall"));
}

/// Two of three agents are enough when the owner says so, next to a policy that decides about M-of-N.
#[test]
fn an_m_of_n_rule_keeps_its_number_of_signers() {
    let env = Env::default();
    let s = switch(&env);
    let verifier = env.register(WordVerifier, ());
    let signers: std::vec::Vec<Signer> = (0..3u8)
        .map(|i| Signer::External(verifier.clone(), Bytes::from_array(&env, &[i; 32])))
        .collect();
    let make = |min: Option<u32>| {
        let mut attached: Map<Address, Val> = Map::new(&env);
        attached.set(s.address.clone(), min.into_val(&env));
        let list: Vec<Signer> = Vec::from_iter(&env, signers.iter().cloned());
        Oz {
            account: env.register(OzAccount, (list, attached)),
            signers: signers.clone(),
        }
    };
    let two = make(Some(2));
    assert!(!authorizes(&env, &two, &[]));
    assert!(!authorizes(&env, &two, &[1]));
    assert!(authorizes(&env, &two, &[0, 2]));
    let all = make(None);
    assert!(!authorizes(&env, &all, &[0, 2]));
    assert!(authorizes(&env, &all, &[0, 1, 2]));
    for wrong in [0, 4] {
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| make(Some(wrong))));
        assert!(refused.is_err());
    }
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

    // Nor next to a policy that does not look at the signers.
    let other = env.register(AnySigner, ());
    let both = oz_account(&env, 2, &[&s.address, &other]);
    assert!(!authorizes(&env, &both, &[]));
    assert!(!authorizes(&env, &both, &[1]));
    assert!(authorizes(&env, &both, &[0, 1]));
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

fn secret(env: &Env, n: u8) -> (BytesN<32>, BytesN<32>) {
    let secret = BytesN::from_array(env, &[n; 32]);
    let hash = env.crypto().sha256(&Bytes::from(secret.clone())).into();
    (secret, hash)
}

fn switch_with_card<'a>(
    env: &Env,
    cards: &ParsecStopCardClient,
    hash: &BytesN<32>,
) -> ParsecKillSwitchClient<'a> {
    let card = CardOrder {
        contract: cards.address.clone(),
        hash: hash.clone(),
    };
    let id = env.register(ParsecKillSwitch, (commitment(env, OWNER), Some(card)));
    ParsecKillSwitchClient::new(env, &id)
}

#[test]
fn the_card_stops_every_vault_and_only_the_owner_with_a_new_card_opens_again() {
    let env = Env::default();
    let cards = ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (alarm(&env),)));
    let (paper, hash) = secret(&env, 1);
    let s = switch_with_card(&env, &cards, &hash);
    let neighbour = switch_with_card(&env, &cards, &secret(&env, 9).1);
    let (a, b) = (
        vault(&env, Some(s.address.clone())),
        vault(&env, Some(s.address.clone())),
    );
    assert!(!a.is_frozen() && !b.is_frozen());

    // No signature of anybody, only the paper.
    cards.stop(&s.address, &paper);
    assert!(a.is_frozen() && b.is_frozen());
    assert!(s.get_state().stopped_by_card);
    assert!(!neighbour.is_lockdown_active());

    // The owner's signature alone is not enough, and neither is a stranger with a new card.
    let (new_paper, new_hash) = secret(&env, 2);
    assert_eq!(
        resume(&env, &s, OWNER, None, 0),
        Err(SwitchError::CardNeeded)
    );
    assert!(resume(&env, &s, NEW_OWNER, Some(new_hash.clone()), 0).is_err());
    assert!(resume(&env, &s, OWNER, Some(hash), 0).is_err());
    assert!(a.is_frozen());

    resume(&env, &s, OWNER, Some(new_hash), 0).unwrap();
    assert!(!a.is_frozen() && !b.is_frozen());
    assert_eq!(
        cards.try_stop(&s.address, &paper),
        Err(Ok(CardError::WrongSecret))
    );
    cards.stop(&s.address, &new_paper);
    assert!(a.is_frozen());
}

/// Two policies that both look for a signature must not leave it to each other.
#[test]
fn an_account_with_the_switch_and_a_card_still_needs_its_signer() {
    let env = Env::default();
    let s = switch(&env);
    let cards = ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (alarm(&env),)));
    let verifier = env.register(WordVerifier, ());
    let signer = Signer::External(verifier, Bytes::from_array(&env, &[0; 32]));
    let (paper, hash) = secret(&env, 9);
    let mut attached: Map<Address, Val> = Map::new(&env);
    attached.set(s.address.clone(), ().into_val(&env));
    let terms = CardTerms {
        card_hash: hash,
        min_signers: None,
    };
    attached.set(cards.address.clone(), terms.into_val(&env));
    let account = env.register(OzAccount, (vec![&env, signer.clone()], attached));
    let oz = Oz {
        account: account.clone(),
        signers: std::vec![signer],
    };
    assert!(!authorizes(&env, &oz, &[]));
    assert!(authorizes(&env, &oz, &[0]));
    cards.stop(&account, &paper);
    assert!(!authorizes(&env, &oz, &[0]));
}

#[test]
fn a_lost_card_is_replaced_but_not_after_it_was_used() {
    let env = Env::default();
    let cards = ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (alarm(&env),)));
    let s = switch(&env);
    let set = |n: u8, nonce: u64| {
        let card = CardOrder {
            contract: cards.address.clone(),
            hash: secret(&env, n).1,
        };
        let payload = card.clone().to_xdr(&env);
        let sig = sign(&env, &s.address, OWNER, b"set_card", &payload, nonce);
        s.try_pq_set_card(&card, &nonce, &sig).is_ok()
    };
    assert!(set(1, 0));
    assert!(set(2, 1));
    assert!(cards.try_stop(&s.address, &secret(&env, 1).0).is_err());
    cards.stop(&s.address, &secret(&env, 2).0);
    assert!(!set(3, 2));
    assert!(s.is_lockdown_active());
}

#[test]
fn a_card_contract_that_gives_no_answer_counts_as_stopped() {
    let env = Env::default();
    let cards = ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (alarm(&env),)));
    let s = switch_with_card(&env, &cards, &secret(&env, 1).1);
    let v = vault(&env, Some(s.address.clone()));
    assert!(!v.is_frozen());
    env.as_contract(&s.address, || {
        env.storage().instance().set(
            &parsec_kill_switch::DataKey::CardContract,
            &Address::generate(&env),
        )
    });
    assert!(v.is_frozen());
}

#[contract]
pub struct QuarterDollar;

#[contractimpl]
impl QuarterDollar {
    pub fn decimals(_env: Env) -> u32 {
        14
    }
    pub fn lastprice(env: Env, _asset: Asset) -> Option<PriceData> {
        Some(PriceData {
            price: 25_000_000_000_000,
            timestamp: env.ledger().timestamp(),
        })
    }
}

fn shared_cap(
    env: &Env,
    s: &ParsecKillSwitchClient,
    cap: Option<i128>,
    wallets: Vec<Address>,
    nonce: u64,
) {
    let mut payload = cap.to_xdr(env);
    payload.append(&wallets.clone().to_xdr(env));
    let sig = sign(env, &s.address, OWNER, b"shared_cap", &payload, nonce);
    s.pq_set_shared_cap(&cap, &wallets, &nonce, &sig);
}

/// Two wallets with $10 a day each, and $12 a day together.
#[test]
fn separate_wallets_share_one_dollar_cap() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000_000);
    let s = switch(&env);
    let oracle = env.register(QuarterDollar, ());
    let guard = env.register(
        ParsecPriceGuard,
        (
            commitment(&env, OWNER),
            vec![
                &env,
                OracleConfig {
                    oracle,
                    max_staleness_secs: 300,
                },
            ],
            1u32,
            500u32,
        ),
    );
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let (agent, shop, funder) = (
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    );
    StellarAssetClient::new(&env, &token).mint(&funder, &20_000_000_000);

    let wallets: std::vec::Vec<ParsecTreasuryClient> = (0..2)
        .map(|_| {
            let id = env.register(
                ParsecTreasury,
                (
                    commitment(&env, OWNER),
                    guard.clone(),
                    SplitRule {
                        cold_bps: 0,
                        reserve_bps: 0,
                        hot_bps: 10_000,
                    },
                    0u64,
                    Some(s.address.clone()),
                ),
            );
            let v = ParsecTreasuryClient::new(&env, &id);
            let order =
                |tag: &[u8], payload: Bytes, nonce| sign(&env, &id, OWNER, tag, &payload, nonce);
            let policy = AgentPolicy {
                agent: agent.clone(),
                daily_usd_cap_e7: 100_000_000,
                per_tx_usd_cap_e7: 100_000_000,
                min_interval_secs: 0,
                allowlist: vec![&env, shop.clone()],
                expires_at: 2_000_000,
                revoked: false,
                key_signs: true,
                hidden: HiddenLimits::No,
            };
            v.pq_set_agent_policy(
                &policy,
                &0,
                &order(b"set_agent", policy.clone().to_xdr(&env), 0),
            );
            let xlm = symbol_short!("XLM");
            let mut raw = token.clone().to_xdr(&env);
            raw.append(&xlm.clone().to_xdr(&env));
            v.pq_register_token(&token, &xlm, &1, &order(b"reg_token", raw, 1));
            v.pq_share_budget(&true, &2, &order(b"share_cap", true.to_xdr(&env), 2));
            v.deposit_muxed(&funder, MuxedAddress::from(id), &token, &10_000_000_000);
            v
        })
        .collect();
    let xlm_name = symbol_short!("XLM");
    let pay = |v: &ParsecTreasuryClient, xlm: i128| {
        v.try_agent_spend(
            &agent,
            &token,
            MuxedAddress::from(shop.clone()),
            &(xlm * 10_000_000),
            &xlm_name,
        )
        .map(|_| ())
        .map_err(|e| e.unwrap())
    };

    // Without a cap there is nothing to count.
    assert_eq!(pay(&wallets[0], 0), Err(TreasuryError::InvalidAmount));
    assert_eq!(s.get_shared_budget(), None);
    s.charge(&wallets[0].address, &1);

    // A wallet that the owner did not add is not counted, so it does not pay.
    shared_cap(
        &env,
        &s,
        Some(120_000_000),
        vec![&env, wallets[0].address.clone()],
        0,
    );
    assert_eq!(pay(&wallets[1], 1), Err(TreasuryError::SharedCapExceeded));
    shared_cap(
        &env,
        &s,
        Some(120_000_000),
        vec![&env, wallets[1].address.clone()],
        1,
    );

    // 40 XLM is $10. After it, the other wallet has $10 of its own and only $2 of the shared cap.
    assert_eq!(pay(&wallets[0], 40), Ok(()));
    assert_eq!(pay(&wallets[1], 9), Err(TreasuryError::SharedCapExceeded));
    assert_eq!(pay(&wallets[1], 8), Ok(()));
    assert_eq!(wallets[1].get_agent_daily_spend(&agent), 20_000_000);
    let budget = s.get_shared_budget().unwrap();
    assert_eq!(
        (budget.cap_usd_e7, budget.spent_usd_e7),
        (120_000_000, 120_000_000)
    );
    assert_eq!(TokenClient::new(&env, &token).balance(&shop), 480_000_000);

    // Only the wallet itself can count: nobody uses up the cap from outside.
    env.set_auths(&[]);
    assert!(s.try_charge(&wallets[0].address, &0).is_err());
    env.mock_all_auths();

    env.ledger().set_timestamp(1_000_000 + 25 * 3_600);
    assert_eq!(pay(&wallets[1], 40), Ok(()));
    // A wallet the owner no longer has does not use up the cap of the others.
    let gone = vec![&env, wallets[0].address.clone()];
    let sig = sign(
        &env,
        &s.address,
        OWNER,
        b"rm_wallets",
        &gone.clone().to_xdr(&env),
        2,
    );
    s.pq_remove_wallets(&gone, &2, &sig);
    assert!(!s.is_wallet(&wallets[0].address) && s.is_wallet(&wallets[1].address));
    assert_eq!(pay(&wallets[0], 1), Err(TreasuryError::SharedCapExceeded));
    assert_eq!(s.get_shared_budget().unwrap().spent_usd_e7, 100_000_000);

    // During a stop nothing is counted either.
    assert!(turn(&env, &s, OWNER, true, 3));
    assert_eq!(
        s.try_charge(&wallets[1].address, &1),
        Err(Ok(SwitchError::Frozen))
    );
    assert_eq!(s.stop_epoch(), 0);
    assert!(turn(&env, &s, OWNER, false, 4));
    assert_eq!(s.stop_epoch(), 1);
    // Opening what is open is not another stop.
    assert!(turn(&env, &s, OWNER, false, 5));
    assert_eq!(s.stop_epoch(), 1);

    shared_cap(&env, &s, None, vec![&env], 6);
    assert_eq!(pay(&wallets[0], 40), Ok(()));
}

/// Whoever forges one agent signature stops every vault whose switch has a card, in that call.
#[test]
fn the_alarm_reaches_every_vault_through_its_card() {
    use ed25519_dalek::Signer as _;
    let env = Env::default();
    let broken = ed25519_dalek::SigningKey::from_bytes(&[3; 32]);
    let mut terms = alarm(&env);
    terms.ed25519 = BytesN::from_array(&env, broken.verifying_key().as_bytes());
    let cards = ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (terms,)));
    let owners = [1u8, 2].map(|n| switch_with_card(&env, &cards, &secret(&env, n).1));
    let vaults = owners
        .each_ref()
        .map(|s| vault(&env, Some(s.address.clone())));
    let without_a_card = vault(&env, Some(switch(&env).address));
    assert!(vaults.iter().all(|v| !v.is_frozen()));

    let finder = Address::generate(&env);
    let msg: std::vec::Vec<u8> = build_alarm_message(&env, &cards.address, &finder)
        .iter()
        .collect();
    let sig = BytesN::from_array(&env, &broken.sign(&msg).to_bytes());
    cards.raise_alarm(&AlarmProof::Ed25519(sig), &finder, &vec![&env]);
    assert!(vaults.iter().all(|v| v.is_frozen()));
    assert!(!without_a_card.is_frozen());

    // The ML-DSA owner opens again with a new card, knowing what happened.
    env.ledger().with_mut(|l| l.sequence_number += 1);
    assert_eq!(
        resume(&env, &owners[0], OWNER, None, 0),
        Err(SwitchError::CardNeeded)
    );
    resume(&env, &owners[0], OWNER, Some(secret(&env, 5).1), 0).unwrap();
    assert!(!vaults[0].is_frozen() && vaults[1].is_frozen());
    assert_eq!(owners[0].stop_epoch(), 1);
}

/// Same inputs as packages/sdk/test/vault-actions.test.ts and new-orders.test.ts.
#[test]
fn switch_orders_match_sdk_vectors() {
    let env = Env::default();
    let passphrase = Bytes::from_slice(&env, b"Test SDF Network ; September 2015");
    let network: BytesN<32> = env.crypto().sha256(&passphrase).into();
    env.ledger().set_network_id(network.to_array());
    let at = |s: &str| Address::from_str(&env, s);
    let vault = at("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
    let xlm = at("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
    let payee = at("GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H");
    let hash = BytesN::from_array(&env, &[0xab; 32]);
    let joined = |parts: &[Bytes]| {
        let mut all = Bytes::new(&env);
        for part in parts {
            all.append(part);
        }
        all
    };
    let payloads = [
        joined(&[
            Bytes::from_slice(&env, b"RESUME_ALL"),
            Some(hash.clone()).to_xdr(&env),
        ]),
        CardOrder {
            contract: xlm.clone(),
            hash: hash.clone(),
        }
        .to_xdr(&env),
        joined(&[
            Some(50_000_000i128).to_xdr(&env),
            vec![&env, vault.clone(), xlm.clone()].to_xdr(&env),
        ]),
        joined(&[
            None::<i128>.to_xdr(&env),
            Vec::<Address>::new(&env).to_xdr(&env),
        ]),
        true.to_xdr(&env),
        joined(&[
            payee.clone().to_xdr(&env),
            xlm.to_xdr(&env),
            Bytes::from_array(&env, &50_000_000i128.to_be_bytes()),
        ]),
        build_leak_report_message(&env, &vault, &payee),
        AgentPolicy {
            agent: payee.clone(),
            daily_usd_cap_e7: 0,
            per_tx_usd_cap_e7: 0,
            min_interval_secs: 0,
            allowlist: vec![&env],
            expires_at: 1_800_000_000,
            revoked: false,
            key_signs: true,
            hidden: HiddenLimits::Yes(vault.clone(), hash.clone()),
        }
        .to_xdr(&env),
        CardTerms {
            card_hash: hash.clone(),
            min_signers: Some(2),
        }
        .to_xdr(&env),
        AlarmTerms {
            drill_ledgers: Some(120),
            ..alarm(&env)
        }
        .to_xdr(&env),
        build_alarm_message(&env, &vault, &payee),
        vec![
            &env,
            vault.clone(),
            at("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"),
        ]
        .to_xdr(&env),
    ];
    let expected = [
        "bacc4c38a4e0d6ba62f926e4a1ce093a88766cf42219e54ccd81953a869ceae0",
        "794772fdd3d56691448ce446a5589a6ec2c961de18e03b0da23c2a0b4b1620f1",
        "dde84d9810ec66952b280f99a7a49bdbab0f690bc6d080a831a97f2366accb13",
        "f9fd76bc380638cadb86809ef587895a05601a1d35ef83d9e53e35040b31501c",
        "cd2662154e6d76b2b2b92e70c0cac3ccf534f9b74eb5b89819ec509083d00a50",
        "aa6a3edabfab8db789b528dd2f3f163659d4f9ccea11388f53bc8c99ccf9c895",
        "8733e84a287d60f7460fe5ecdcc102aa3486fb24f386db04c1a0f66f9b6d0557",
        "af1d4f3c69c76564e2a07e2ed5d4f762b6c6ed57d74641028da46c58de09e141",
        "552b2886623a41b16702f99416857c9b07b4526fc4f53796a138b70ae144f66d",
        "790ef84603e77ba4f0be5b49053fc082356b7c8358aab086596ef49ca0bbc143",
        "47c831f487c8b02e8495a1b5ac25d25dc3c68545bb89d5ebdd1341c4471acf57",
        "e5112a03105933d45e8ae18a737859aae36913adaced38ba558ed8851942872e",
    ];
    for (payload, expected) in payloads.iter().zip(expected) {
        let got: std::string::String = hash_bytes(&env, payload)
            .to_array()
            .iter()
            .map(|b| std::format!("{b:02x}"))
            .collect();
        assert_eq!(got, expected);
    }
}
