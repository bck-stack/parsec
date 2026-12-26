use parsec_types::{Asset, ShownLimits};
use parsec_usd_policy::{
    Limits, OpenLimits, ParsecUsdPolicy, ParsecUsdPolicyClient, UsdPolicyError, UsdTerms,
};
use soroban_sdk::{
    auth::{Context, ContractContext, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    symbol_short,
    testutils::{Address as _, Ledger as _, MuxedAddress as _},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Map, MuxedAddress, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{
    self, AuthPayload, ContextRule, ContextRuleType, Signer, SmartAccountError,
};

/// XLM at $0.25 and USDC at $1. Everything else has no price.
#[contract]
pub struct Prices;

#[contractimpl]
impl Prices {
    pub fn convert_to_usd_e7(_env: Env, asset: Asset, token_amount_e7: i128) -> i128 {
        match asset {
            Asset::Other(s) if s == symbol_short!("XLM") => (token_amount_e7 + 3) / 4,
            Asset::Other(s) if s == symbol_short!("USDC") => token_amount_e7,
            _ => panic!("no price"),
        }
    }
}

#[contract]
pub struct Token;

#[contractimpl]
impl Token {
    pub fn __constructor(env: Env, decimals: u32) {
        env.storage().instance().set(&symbol_short!("d"), &decimals);
    }
    pub fn decimals(env: Env) -> u32 {
        env.storage().instance().get(&symbol_short!("d")).unwrap()
    }
}

/// Knows one recipient, up to $2 a payment and $3 a day.
#[contract]
pub struct Shown;

#[contractimpl]
impl Shown {
    pub fn __constructor(env: Env, root: BytesN<32>, to: MuxedAddress) {
        env.storage()
            .instance()
            .set(&symbol_short!("shown"), &(root, to));
    }
    pub fn limits(env: Env, root: BytesN<32>, to: MuxedAddress) -> Option<ShownLimits> {
        let known: (BytesN<32>, MuxedAddress) = env
            .storage()
            .instance()
            .get(&symbol_short!("shown"))
            .unwrap();
        (known == (root, to)).then_some(ShownLimits {
            per_payment_usd_e7: 20_000_000,
            per_day_usd_e7: 30_000_000,
        })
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

/// A smart account made of OpenZeppelin's own building blocks: rule 0 is the agent's.
#[contract]
pub struct OzAccount;

#[contractimpl]
impl OzAccount {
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
    pub fn rule(env: Env) -> ContextRule {
        smart_account::get_context_rule(&env, 0)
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

const XLM: i128 = 10_000_000;
/// USDC with 6 decimals here, to see that a dollar stays a dollar.
const USDC: i128 = 1_000_000;

struct World<'a> {
    env: Env,
    policy: ParsecUsdPolicyClient<'a>,
    account: OzAccountClient<'a>,
    agent: Signer,
    terms: UsdTerms,
    xlm: Address,
    usdc: Address,
    shop: MuxedAddress,
    router: Address,
}

/// $5 a payment and $12 a day to one shop, and swaps that lose at most 1%.
fn world<'a>(change: impl FnOnce(&Env, &mut UsdTerms, &MuxedAddress)) -> World<'a> {
    let env = Env::default();
    env.ledger().set_timestamp(1_000_000);
    let policy = ParsecUsdPolicyClient::new(&env, &env.register(ParsecUsdPolicy, ()));
    let (xlm, usdc) = (env.register(Token, (7u32,)), env.register(Token, (6u32,)));
    let shop = MuxedAddress::from(Address::generate(&env));
    let router = Address::generate(&env);
    let mut tokens = Map::new(&env);
    tokens.set(xlm.clone(), symbol_short!("XLM"));
    tokens.set(usdc.clone(), symbol_short!("USDC"));
    let mut terms = UsdTerms {
        price_guard: env.register(Prices, ()),
        tokens,
        limits: Limits::Open(OpenLimits {
            recipients: vec![&env, shop.clone()],
            per_payment_usd_e7: 50_000_000,
            per_day_usd_e7: 120_000_000,
        }),
        swap_router: Some(router.clone()),
        max_swap_loss_bps: 100,
        min_signers: None,
    };
    change(&env, &mut terms, &shop);
    let verifier = env.register(WordVerifier, ());
    let agent = Signer::External(verifier, Bytes::from_array(&env, &[2; 32]));
    let mut policies: Map<Address, Val> = Map::new(&env);
    policies.set(policy.address.clone(), terms.clone().into_val(&env));
    let account = OzAccountClient::new(&env, &env.register(OzAccount, (agent.clone(), policies)));
    World {
        env,
        policy,
        account,
        agent,
        terms,
        xlm,
        usdc,
        shop,
        router,
    }
}

impl World<'_> {
    fn call(&self, contract: &Address, name: &str, args: impl IntoVal<Env, Vec<Val>>) -> Context {
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.env, name),
            args: args.into_val(&self.env),
        })
    }
    fn transfer(&self, token: &Address, to: &MuxedAddress, amount: i128) -> Context {
        let from = self.account.address.clone();
        self.call(token, "transfer", (from, to.clone(), amount))
    }
    fn swap(&self, path: &[&Address], give: i128, least: i128) -> Context {
        let to = self.account.address.clone();
        let path: Vec<Address> = Vec::from_iter(&self.env, path.iter().map(|a| (*a).clone()));
        self.call(
            &self.router,
            "swap_exact_tokens_for_tokens",
            (give, least, path, to, u64::MAX),
        )
    }
    /// Does the account authorize these calls when its agent signs?
    fn signs(&self, calls: &[Context]) -> Result<(), UsdPolicyError> {
        self.signs_as(true, calls)
    }
    fn signs_as(&self, signed: bool, calls: &[Context]) -> Result<(), UsdPolicyError> {
        let env = &self.env;
        let mut signers: Map<Signer, Bytes> = Map::new(env);
        if signed {
            signers.set(self.agent.clone(), Bytes::from_slice(env, b"ok"));
        }
        let payload = AuthPayload {
            signers,
            context_rule_ids: Vec::from_iter(env, calls.iter().map(|_| 0u32)),
        };
        env.try_invoke_contract_check_auth::<UsdPolicyError>(
            &self.account.address,
            &BytesN::from_array(env, &[1; 32]),
            payload.into_val(env),
            &Vec::from_iter(env, calls.iter().cloned()),
        )
        .map_err(|e| e.unwrap())
    }
    fn pays(&self, token: &Address, amount: i128) -> Result<(), UsdPolicyError> {
        self.signs(&[self.transfer(token, &self.shop, amount)])
    }
    fn spent(&self) -> i128 {
        self.policy.get_spent(&self.account.address, &0)
    }
}

#[test]
fn dollars_are_counted_over_all_tokens_together() {
    let w = world(|_, _, _| {});
    // $5 in XLM, $5 in USDC, and $2 are left.
    assert_eq!(w.pays(&w.xlm, 20 * XLM), Ok(()));
    assert_eq!(w.pays(&w.usdc, 5 * USDC), Ok(()));
    assert_eq!(w.spent(), 100_000_000);
    assert_eq!(
        w.pays(&w.usdc, 5 * USDC + 1),
        Err(UsdPolicyError::PerPaymentCapExceeded)
    );
    assert_eq!(
        w.pays(&w.xlm, 8 * XLM + 1),
        Err(UsdPolicyError::DailyCapExceeded)
    );
    assert_eq!(w.pays(&w.xlm, 8 * XLM), Ok(()));
    // Two payments in one signature are two payments.
    w.env.ledger().set_timestamp(1_000_000 + 25 * 3_600);
    assert_eq!(w.spent(), 0);
    let five = w.transfer(&w.usdc, &w.shop, 5 * USDC);
    assert_eq!(
        w.signs(&[five.clone(), five.clone(), five]),
        Err(UsdPolicyError::DailyCapExceeded)
    );
    assert_eq!(w.spent(), 0);
}

#[test]
fn nothing_but_a_payment_to_the_list_gets_through() {
    let w = world(|_, _, _| {});
    let stranger = MuxedAddress::from(Address::generate(&w.env));
    let sub_account = MuxedAddress::new(w.shop.address(), 5);
    for to in [stranger, sub_account] {
        assert_eq!(
            w.signs(&[w.transfer(&w.usdc, &to, 1)]),
            Err(UsdPolicyError::RecipientNotAllowed)
        );
    }
    let me = w.account.address.clone();
    let other = Address::generate(&w.env);
    for call in [
        w.call(
            &w.usdc,
            "approve",
            (me.clone(), w.shop.clone(), 1i128, 9u32),
        ),
        w.call(&w.usdc, "burn", (me.clone(), 1i128)),
        w.call(&w.usdc, "transfer", (other.clone(), w.shop.clone(), 1i128)),
        w.transfer(&w.usdc, &w.shop, 0),
        w.transfer(&w.usdc, &w.shop, -5),
        w.transfer(&other, &w.shop, 1),
        w.call(&me, "remove_policy", (0u32, 0u32)),
        w.call(&w.policy.address, "set_terms", (0u32,)),
        w.call(&w.router, "add_liquidity", (1i128,)),
    ] {
        assert_eq!(w.signs(&[call]), Err(UsdPolicyError::NotAPayment));
    }
    // The policy asks for the signer itself, because a rule with policies no longer does.
    assert_eq!(
        w.signs_as(false, &[w.transfer(&w.usdc, &w.shop, 1)]),
        Err(UsdPolicyError::SignerMissing)
    );
}

#[test]
fn a_swap_is_worth_its_price_and_counts_against_the_limits() {
    let w = world(|_, _, _| {});
    let pool = MuxedAddress::from(Address::generate(&w.env));
    let direct = [&w.xlm, &w.usdc];
    // 16 XLM are $4. The least it accepts may be 1% below, not more.
    assert_eq!(
        w.signs(&[
            w.swap(&direct, 16 * XLM, 3_959_999),
            w.transfer(&w.xlm, &pool, 16 * XLM)
        ]),
        Err(UsdPolicyError::BadSwapPrice)
    );
    assert_eq!(
        w.signs(&[
            w.swap(&direct, 16 * XLM, 3_960_000),
            w.transfer(&w.xlm, &pool, 16 * XLM)
        ]),
        Ok(())
    );
    // Counted once, although it moves the same money in two calls.
    assert_eq!(w.spent(), 40_000_000);
    assert_eq!(
        w.signs(&[w.swap(&direct, 24 * XLM, 6 * USDC)]),
        Err(UsdPolicyError::PerPaymentCapExceeded)
    );

    // Another token on the way brings the code of a stranger with it.
    let trap = Address::generate(&w.env);
    assert_eq!(
        w.signs(&[w.swap(&[&w.xlm, &trap, &w.usdc], XLM, USDC)]),
        Err(UsdPolicyError::NotAPayment)
    );
    let elsewhere = w.call(
        &w.router,
        "swap_exact_tokens_for_tokens",
        (
            XLM,
            USDC,
            vec![&w.env, w.xlm.clone(), w.usdc.clone()],
            pool.address(),
            u64::MAX,
        ),
    );
    assert_eq!(w.signs(&[elsewhere]), Err(UsdPolicyError::NotAPayment));
}

/// The transfer inside a swap goes to a pool that is on no list. That opening is as large as the
/// swap itself, and closes with it.
#[test]
fn a_swap_lets_its_own_transfer_through_and_no_other() {
    let w = world(|_, _, _| {});
    let pool = MuxedAddress::from(Address::generate(&w.env));
    let swap = || w.swap(&[&w.xlm, &w.usdc], 4 * XLM, USDC);
    let own = w.transfer(&w.xlm, &pool, 4 * XLM);
    for wrong in [
        std::vec![own.clone()],
        std::vec![swap(), own.clone(), own.clone()],
        std::vec![swap(), w.transfer(&w.xlm, &pool, 4 * XLM + 1)],
        std::vec![swap(), w.transfer(&w.usdc, &pool, 4 * XLM)],
        std::vec![own.clone(), swap()],
    ] {
        assert_eq!(w.signs(&wrong), Err(UsdPolicyError::RecipientNotAllowed));
    }
    // Left open by a swap that moved nothing, it is gone with the next ledger.
    assert_eq!(w.signs(&[swap()]), Ok(()));
    w.env.ledger().with_mut(|l| l.sequence_number += 1);
    assert_eq!(
        w.signs(std::slice::from_ref(&own)),
        Err(UsdPolicyError::RecipientNotAllowed)
    );
    assert_eq!(w.signs(&[swap(), own]), Ok(()));
}

#[test]
fn an_account_without_a_router_does_not_swap() {
    let w = world(|_, t, _| t.swap_router = None);
    assert_eq!(
        w.signs(&[w.swap(&[&w.xlm, &w.usdc], 4 * XLM, USDC)]),
        Err(UsdPolicyError::NotAPayment)
    );
}

#[test]
fn hidden_limits_work_here_too() {
    let w = world(|env, t, shop| {
        let root = BytesN::from_array(env, &[7; 32]);
        let shown = env.register(Shown, (root.clone(), shop.clone()));
        t.limits = Limits::Hidden(shown, root);
    });
    assert_eq!(w.pays(&w.usdc, 2 * USDC), Ok(()));
    assert_eq!(
        w.pays(&w.usdc, 2 * USDC + 1),
        Err(UsdPolicyError::PerPaymentCapExceeded)
    );
    assert_eq!(
        w.pays(&w.usdc, USDC + 1),
        Err(UsdPolicyError::DailyCapExceeded)
    );
    let stranger = MuxedAddress::from(Address::generate(&w.env));
    assert_eq!(
        w.signs(&[w.transfer(&w.usdc, &stranger, 1)]),
        Err(UsdPolicyError::RecipientNotAllowed)
    );
    // A swap needs its router shown, like any recipient.
    assert_eq!(
        w.signs(&[w.swap(&[&w.xlm, &w.usdc], 4 * XLM, USDC)]),
        Err(UsdPolicyError::RecipientNotAllowed)
    );
}

#[test]
fn a_token_without_a_price_is_not_paid_with() {
    let w = world(|env, t, _| {
        t.tokens
            .set(env.register(Token, (7u32,)), symbol_short!("MOON"));
    });
    let moon = w
        .terms
        .tokens
        .iter()
        .find(|(_, s)| *s == symbol_short!("MOON"))
        .unwrap()
        .0;
    assert_eq!(w.pays(&moon, 1), Err(UsdPolicyError::NoPrice));
}

#[test]
fn only_the_account_changes_its_terms_and_the_day_goes_on() {
    let w = world(|_, _, _| {});
    let rule = w.account.rule();
    assert_eq!(w.pays(&w.usdc, 5 * USDC), Ok(()));
    let mut more = w.terms.clone();
    if let Limits::Open(open) = &mut more.limits {
        open.per_day_usd_e7 = 60_000_000;
    }
    assert!(w
        .policy
        .try_set_terms(&more, &rule, &w.account.address)
        .is_err());
    w.env.mock_all_auths();
    w.policy.set_terms(&more, &rule, &w.account.address);
    assert_eq!(w.policy.get_terms(&w.account.address, &0), Some(more));

    let refuse = |change: fn(&Env, &mut UsdTerms), why: UsdPolicyError| {
        let mut terms = w.terms.clone();
        change(&w.env, &mut terms);
        assert_eq!(
            w.policy.try_set_terms(&terms, &rule, &w.account.address),
            Err(Ok(why))
        );
    };
    refuse(
        |_, t| t.max_swap_loss_bps = 10_000,
        UsdPolicyError::InvalidTerms,
    );
    refuse(|e, t| t.tokens = Map::new(e), UsdPolicyError::InvalidTerms);
    refuse(
        |_, t| t.min_signers = Some(2),
        UsdPolicyError::TooManySigners,
    );
    refuse(
        |_, t| t.min_signers = Some(0),
        UsdPolicyError::TooManySigners,
    );
    refuse(
        |e, t| {
            t.limits = Limits::Open(OpenLimits {
                recipients: vec![e],
                per_payment_usd_e7: 1,
                per_day_usd_e7: 1,
            })
        },
        UsdPolicyError::InvalidTerms,
    );
    w.env.set_auths(&[]);
    assert_eq!(w.pays(&w.usdc, USDC), Ok(()));
    assert_eq!(w.pays(&w.usdc, 1), Err(UsdPolicyError::DailyCapExceeded));

    w.env.mock_all_auths();
    w.account.remove_policy(&0, &0);
    assert_eq!(w.policy.get_terms(&w.account.address, &0), None);
    assert_eq!(w.spent(), 0);
}

/// Same inputs as packages/sdk/test/new-orders.test.ts.
#[test]
fn terms_match_sdk_vectors() {
    let env = Env::default();
    let at = |s: &str| Address::from_str(&env, s);
    let vault = at("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
    let xlm = at("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
    let payee = at("GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H");
    let mut tokens = Map::new(&env);
    tokens.set(xlm.clone(), symbol_short!("XLM"));
    tokens.set(vault.clone(), symbol_short!("USDC"));
    let open = UsdTerms {
        price_guard: vault.clone(),
        tokens,
        limits: Limits::Open(OpenLimits {
            recipients: vec![
                &env,
                MuxedAddress::from(payee),
                MuxedAddress::new(vault.clone(), 9),
            ],
            per_payment_usd_e7: 5,
            per_day_usd_e7: 12,
        }),
        swap_router: Some(xlm.clone()),
        max_swap_loss_bps: 100,
        min_signers: Some(2),
    };
    let hidden = UsdTerms {
        limits: Limits::Hidden(xlm, BytesN::from_array(&env, &[0xab; 32])),
        swap_router: None,
        max_swap_loss_bps: 0,
        min_signers: None,
        ..open.clone()
    };
    for (terms, expected) in [
        (
            open,
            "08e36817ead41e3db33f3def5fe1ef246060c64026fad2f5c9386cd161012f4d",
        ),
        (
            hidden,
            "2a816aeaad2d2823ec68fa8d84ae9bcdb323e2f9d8be5e43b8965b7b3d74e94a",
        ),
    ] {
        let hash = env.crypto().sha256(&terms.to_xdr(&env)).to_array();
        let got: std::string::String = hash.iter().map(|b| std::format!("{b:02x}")).collect();
        assert_eq!(got, expected);
    }
}

#[test]
fn swap_bounds_and_non_transfer_calls_are_enforced() {
    let w = world(|_, _, _| {});
    let me = w.account.address.clone();
    // A 3-argument call on a registered token whose function is not `transfer` must fail.
    assert_eq!(
        w.signs(&[w.call(&w.usdc, "not_transfer", (me.clone(), w.shop.clone(), 1i128))]),
        Err(UsdPolicyError::NotAPayment)
    );
    // Swaps with zero min_out or fewer than 2 tokens in path must fail.
    assert_eq!(
        w.signs(&[w.swap(&[&w.xlm, &w.usdc], 4 * XLM, 0)]),
        Err(UsdPolicyError::NotAPayment)
    );
    assert_eq!(
        w.signs(&[w.swap(&[&w.xlm], 4 * XLM, USDC)]),
        Err(UsdPolicyError::NotAPayment)
    );
    // A valid multi-hop path (3 listed tokens) succeeds.
    assert_eq!(
        w.signs(&[w.swap(&[&w.xlm, &w.usdc, &w.usdc], 4 * XLM, USDC)]),
        Ok(())
    );
}
