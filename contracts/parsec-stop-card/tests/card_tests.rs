use parsec_stop_card::{
    AlarmProof, AlarmTerms, CardError, CardTerms, ParsecStopCard, ParsecStopCardClient,
};
use parsec_types::{build_alarm_message, NOBODYS_ED25519, NOBODYS_P256};
use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    testutils::{Address as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Bytes, BytesN, Env, IntoVal, Map, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthPayload, ContextRuleType, Signer, SmartAccountError,
};

fn cards(env: &Env) -> ParsecStopCardClient<'_> {
    ParsecStopCardClient::new(env, &env.register(ParsecStopCard, (alarm(env),)))
}

/// The alarm with the keys nobody has.
fn alarm(env: &Env) -> AlarmTerms {
    AlarmTerms {
        ed25519: BytesN::from_array(env, &NOBODYS_ED25519),
        p256: BytesN::from_array(env, &NOBODYS_P256),
        drill_ledgers: None,
    }
}

const BROKEN_ED25519: [u8; 32] = [3; 32];
const BROKEN_P256: [u8; 32] = [4; 32];

/// The same alarm with keys the test has, as if both methods were broken.
fn broken(env: &Env, drill_ledgers: Option<u32>) -> AlarmTerms {
    let p256 = p256::ecdsa::SigningKey::from_slice(&BROKEN_P256).unwrap();
    AlarmTerms {
        ed25519: BytesN::from_array(
            env,
            ed25519_dalek::SigningKey::from_bytes(&BROKEN_ED25519)
                .verifying_key()
                .as_bytes(),
        ),
        p256: BytesN::from_array(
            env,
            p256.verifying_key()
                .to_encoded_point(false)
                .as_bytes()
                .try_into()
                .unwrap(),
        ),
        drill_ledgers,
    }
}

fn forged(env: &Env, c: &ParsecStopCardClient, finder: &Address, p256: bool) -> AlarmProof {
    let msg = build_alarm_message(env, &c.address, finder);
    let mut buf = [0u8; 256];
    let len = msg.len() as usize;
    msg.copy_into_slice(&mut buf[..len]);
    if p256 {
        use p256::ecdsa::signature::Signer;
        let key = p256::ecdsa::SigningKey::from_slice(&BROKEN_P256).unwrap();
        let sig: p256::ecdsa::Signature = key.sign(&buf[..len]);
        let sig = sig.normalize_s().unwrap_or(sig);
        return AlarmProof::P256(BytesN::from_array(env, &sig.to_bytes().into()));
    }
    use ed25519_dalek::Signer;
    let sig = ed25519_dalek::SigningKey::from_bytes(&BROKEN_ED25519).sign(&buf[..len]);
    AlarmProof::Ed25519(BytesN::from_array(env, &sig.to_bytes()))
}

#[test]
fn one_forged_signature_stops_everybody_and_pays_whoever_showed_it() {
    for p256 in [false, true] {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_sequence_number(100);
        let c =
            ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (broken(&env, None),)));
        let (a, b) = (Address::generate(&env), Address::generate(&env));
        c.register(&a, &hash_of(&env, 1));
        c.register(&b, &hash_of(&env, 2));
        let token = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        StellarAssetClient::new(&env, &token).mint(&c.address, &5_000);
        env.set_auths(&[]);

        // The recipient is inside the signature, so a copied proof is worth nothing to a thief.
        let (finder, thief) = (Address::generate(&env), Address::generate(&env));
        let proof = forged(&env, &c, &finder, p256);
        assert!(c
            .try_raise_alarm(&proof, &thief, &vec![&env, token.clone()])
            .is_err());
        assert_eq!(c.alarm_raised_at(), None);
        assert!(!c.is_stopped(&a));

        c.raise_alarm(&proof, &finder, &vec![&env, token.clone()]);
        assert_eq!(c.alarm_raised_at(), Some(100));
        assert!(c.is_stopped(&a) && c.is_stopped(&b));
        assert_eq!(TokenClient::new(&env, &token).balance(&finder), 5_000);
        assert_eq!(
            c.try_raise_alarm(&proof, &finder, &vec![&env]),
            Err(Ok(CardError::AlarmAlreadyRaised))
        );

        // An owner goes on with a new card. Everybody else stays stopped, for good.
        env.ledger().set_sequence_number(5_000_000);
        env.mock_all_auths();
        assert_eq!(
            c.try_register(&a, &hash_of(&env, 3)),
            Err(Ok(CardError::Stopped))
        );
        c.reopen(&a, &hash_of(&env, 3));
        assert!(!c.is_stopped(&a) && c.is_stopped(&b));
    }
}

#[test]
fn nobody_sets_off_the_real_alarm_with_a_key_of_their_own() {
    let env = Env::default();
    let c = cards(&env);
    let finder = Address::generate(&env);
    for p256 in [false, true] {
        let proof = forged(&env, &c, &finder, p256);
        assert!(c.try_raise_alarm(&proof, &finder, &vec![&env]).is_err());
    }
    assert_eq!(c.alarm_raised_at(), None);
    assert_eq!(c.get_alarm_terms(), alarm(&env));
}

#[test]
fn a_drill_falls_quiet_and_can_be_repeated() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_sequence_number(100);
    let c = ParsecStopCardClient::new(
        &env,
        &env.register(ParsecStopCard, (broken(&env, Some(120)),)),
    );
    let me = Address::generate(&env);
    c.register(&me, &hash_of(&env, 1));
    let proof = forged(&env, &c, &me, false);
    c.raise_alarm(&proof, &me, &vec![&env]);
    env.ledger().set_sequence_number(220);
    assert!(c.is_stopped(&me));
    env.ledger().set_sequence_number(221);
    assert!(!c.is_stopped(&me));
    c.raise_alarm(&proof, &me, &vec![&env]);
    assert!(c.is_stopped(&me));
    // A used card stays used after the drill.
    c.stop(&me, &secret(&env, 1));
    env.ledger().set_sequence_number(1_000);
    assert!(c.is_stopped(&me));
}

fn terms(env: &Env, n: u8, min_signers: Option<u32>) -> Val {
    CardTerms {
        card_hash: hash_of(env, n),
        min_signers,
    }
    .into_val(env)
}

fn secret(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

fn hash_of(env: &Env, n: u8) -> BytesN<32> {
    env.crypto().sha256(&Bytes::from(secret(env, n))).into()
}

#[test]
fn a_card_stops_its_own_owner_and_nobody_else() {
    let env = Env::default();
    let c = cards(&env);
    let (me, other) = (Address::generate(&env), Address::generate(&env));
    env.mock_all_auths();
    c.register(&me, &hash_of(&env, 1));
    c.register(&other, &hash_of(&env, 2));
    env.set_auths(&[]);

    assert_eq!(
        c.try_stop(&other, &secret(&env, 1)),
        Err(Ok(CardError::WrongSecret))
    );
    assert_eq!(
        c.try_stop(&Address::generate(&env), &secret(&env, 1)),
        Err(Ok(CardError::NoCard))
    );
    env.ledger().set_sequence_number(77);
    c.stop(&me, &secret(&env, 1));
    assert!(c.is_stopped(&me));
    assert!(!c.is_stopped(&other));
    assert_eq!(c.get_card(&me).unwrap().stopped_at, Some(77));
    assert_eq!(
        c.try_stop(&me, &secret(&env, 1)),
        Err(Ok(CardError::Stopped))
    );
}

#[test]
fn asking_about_an_address_without_a_card_is_an_error_not_a_no() {
    let env = Env::default();
    let c = cards(&env);
    assert_eq!(
        c.try_is_stopped(&Address::generate(&env)),
        Err(Ok(CardError::NoCard))
    );
}

#[test]
fn only_the_owner_makes_replaces_and_reopens() {
    let env = Env::default();
    let c = cards(&env);
    let me = Address::generate(&env);
    assert!(c.try_register(&me, &hash_of(&env, 1)).is_err());
    env.mock_all_auths();
    assert_eq!(
        c.try_reopen(&me, &hash_of(&env, 1)),
        Err(Ok(CardError::NoCard))
    );
    c.register(&me, &hash_of(&env, 1));
    assert_eq!(
        c.try_reopen(&me, &hash_of(&env, 2)),
        Err(Ok(CardError::NotStopped))
    );
    // A lost card: the new one replaces it.
    c.register(&me, &hash_of(&env, 2));
    assert!(c.try_stop(&me, &secret(&env, 1)).is_err());
    c.stop(&me, &secret(&env, 2));

    // Making a card is not a way around a stop, and the shown secret is worth nothing.
    assert_eq!(
        c.try_register(&me, &hash_of(&env, 3)),
        Err(Ok(CardError::Stopped))
    );
    assert_eq!(
        c.try_reopen(&me, &hash_of(&env, 2)),
        Err(Ok(CardError::CardUsed))
    );
    env.set_auths(&[]);
    assert!(c.try_reopen(&me, &hash_of(&env, 3)).is_err());
    assert!(c.is_stopped(&me));
    env.mock_all_auths();
    c.reopen(&me, &hash_of(&env, 3));
    assert!(!c.is_stopped(&me));
}

#[test]
fn being_asked_keeps_a_card_alive() {
    let env = Env::default();
    env.mock_all_auths();
    let c = cards(&env);
    let me = Address::generate(&env);
    c.register(&me, &hash_of(&env, 1));
    for _ in 0..20 {
        env.ledger().with_mut(|l| l.sequence_number += 100_000);
        assert!(!c.is_stopped(&me));
    }
}

/// A smart account made of OpenZeppelin's own building blocks: rule 0 is the owner's, rule 1 the
/// agent's, for one contract. Nothing in it knows Parsec.
#[contract]
pub struct OzAccount;

#[contractimpl]
impl OzAccount {
    pub fn __constructor(
        env: Env,
        owner: Signer,
        agent: Signer,
        shop: Address,
        policies: Map<Address, Val>,
    ) {
        for (kind, name, signer, rules) in [
            (ContextRuleType::Default, "owner", owner, Map::new(&env)),
            (
                ContextRuleType::CallContract(shop),
                "agent",
                agent,
                policies,
            ),
        ] {
            smart_account::add_context_rule(
                &env,
                &kind,
                &String::from_str(&env, name),
                None,
                &vec![&env, signer],
                &rules,
            );
        }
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

fn authorizes(
    env: &Env,
    account: &Address,
    who: Option<&Signer>,
    rule: u32,
    contract: &Address,
    fn_name: &str,
) -> bool {
    let mut signers: Map<Signer, Bytes> = Map::new(env);
    if let Some(who) = who {
        signers.set(who.clone(), Bytes::from_slice(env, b"ok"));
    }
    let payload = AuthPayload {
        signers,
        context_rule_ids: vec![env, rule],
    };
    let call = Context::Contract(ContractContext {
        contract: contract.clone(),
        fn_name: Symbol::new(env, fn_name),
        args: Vec::new(env),
    });
    env.try_invoke_contract_check_auth::<SmartAccountError>(
        account,
        &BytesN::from_array(env, &[1; 32]),
        payload.into_val(env),
        &vec![env, call],
    )
    .is_ok()
}

#[test]
fn an_openzeppelin_account_stops_its_agent_and_keeps_its_owner() {
    let env = Env::default();
    let c = cards(&env);
    let verifier = env.register(WordVerifier, ());
    let signer = |n: u8| Signer::External(verifier.clone(), Bytes::from_array(&env, &[n; 32]));
    let (owner, agent) = (signer(1), signer(2));
    let token = Address::generate(&env);
    let mut policies: Map<Address, Val> = Map::new(&env);
    policies.set(c.address.clone(), terms(&env, 1, None));
    let account = env.register(
        OzAccount,
        (owner.clone(), agent.clone(), token.clone(), policies),
    );
    let pays = |who, rule| authorizes(&env, &account, who, rule, &token, "transfer");

    assert!(pays(Some(&agent), 1));
    // The policy asks for the signer itself, because a rule with policies no longer does.
    assert!(!pays(None, 1));
    assert!(!pays(Some(&owner), 1));
    // An allowance would outlive a stop.
    assert!(!authorizes(
        &env,
        &account,
        Some(&agent),
        1,
        &token,
        "approve"
    ));

    c.stop(&account, &secret(&env, 1));
    assert!(!pays(Some(&agent), 1));
    assert!(pays(Some(&owner), 0));
    assert!(authorizes(
        &env,
        &account,
        Some(&owner),
        0,
        &c.address,
        "reopen"
    ));

    env.mock_all_auths();
    c.reopen(&account, &hash_of(&env, 2));
    env.set_auths(&[]);
    assert!(pays(Some(&agent), 1));
}

/// An account with a single rule, for everything, that its agent signs under.
#[contract]
pub struct OneRule;

#[contractimpl]
impl OneRule {
    pub fn __constructor(env: Env, agent: Signer, policies: Map<Address, Val>) {
        smart_account::add_context_rule(
            &env,
            &ContextRuleType::Default,
            &String::from_str(&env, "agent"),
            None,
            &vec![&env, agent],
            &policies,
        );
    }
}

#[contractimpl]
impl CustomAccountInterface for OneRule {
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

/// Even on an account whose agent signs under a rule for everything, the agent cannot take the card
/// off or make itself a new one.
#[test]
fn a_guarded_rule_cannot_loosen_its_own_card() {
    let env = Env::default();
    let c = cards(&env);
    let verifier = env.register(WordVerifier, ());
    let agent = Signer::External(verifier, Bytes::from_array(&env, &[2; 32]));
    let mut policies: Map<Address, Val> = Map::new(&env);
    policies.set(c.address.clone(), terms(&env, 1, None));
    let account = env.register(OneRule, (agent.clone(), policies));
    let may =
        |contract: &Address, name| authorizes(&env, &account, Some(&agent), 0, contract, name);
    assert!(may(&Address::generate(&env), "transfer"));
    assert!(!may(&account, "remove_policy"));
    assert!(!may(&c.address, "register"));
}
