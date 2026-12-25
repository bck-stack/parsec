use parsec_batch::{Call, Deploy, ParsecBatch, ParsecBatchClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, IntoVal, Vec,
};

/// The smallest module the host accepts: a header and the environment version, no functions.
fn empty_contract(env: &Env) -> BytesN<32> {
    let name = b"contractenvmetav0";
    let mut module = std::vec![0, b'a', b's', b'm', 1, 0, 0, 0];
    module.extend([0, (1 + name.len() + 12) as u8, name.len() as u8]);
    module.extend(name);
    module.extend([0, 0, 0, 0, 0, 0, 0, 22, 0, 0, 0, 0]);
    env.deployer()
        .upload_contract_wasm(Bytes::from_slice(env, &module))
}

struct Fixture<'a> {
    env: Env,
    batch: ParsecBatchClient<'a>,
    token: TokenClient<'a>,
    payer: Address,
}

fn fixture<'a>() -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let batch = ParsecBatchClient::new(&env, &env.register(ParsecBatch, ()));
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let payer = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&payer, &100);
    let token = TokenClient::new(&env, &sac.address());
    Fixture {
        env,
        batch,
        token,
        payer,
    }
}

fn pay(f: &Fixture, to: &Address, amount: i128) -> Call {
    Call {
        contract: f.token.address.clone(),
        function: symbol_short!("transfer"),
        args: (&f.payer, to, amount).into_val(&f.env),
    }
}

fn deploy(f: &Fixture, salt: u8) -> Deploy {
    Deploy {
        wasm_hash: empty_contract(&f.env),
        salt: BytesN::from_array(&f.env, &[salt; 32]),
        args: Vec::new(&f.env),
    }
}

#[test]
fn contracts_get_the_ids_of_a_plain_deploy_and_calls_run_in_order() {
    let f = fixture();
    let expected = [1u8, 2].map(|s| {
        f.env
            .deployer()
            .with_address(f.payer.clone(), BytesN::from_array(&f.env, &[s; 32]))
            .deployed_address()
    });
    // The second payment only works after the first: together they are all the payer has.
    let created = f.batch.run(
        &f.payer,
        &vec![&f.env, deploy(&f, 1), deploy(&f, 2)],
        &vec![&f.env, pay(&f, &expected[0], 60), pay(&f, &expected[1], 40)],
    );
    assert_eq!(
        created,
        vec![&f.env, expected[0].clone(), expected[1].clone()]
    );
    assert_eq!(f.token.balance(&expected[0]), 60);
    assert_eq!(f.token.balance(&expected[1]), 40);
}

#[test]
fn one_failing_call_undoes_the_whole_batch() {
    let f = fixture();
    let to = Address::generate(&f.env);
    let calls = vec![&f.env, pay(&f, &to, 60), pay(&f, &to, 60)];
    assert!(f
        .batch
        .try_run(&f.payer, &vec![&f.env, deploy(&f, 1)], &calls)
        .is_err());
    assert_eq!(f.token.balance(&to), 0);
    // The contract ID is still free.
    f.batch
        .run(&f.payer, &vec![&f.env, deploy(&f, 1)], &Vec::new(&f.env));
}

#[test]
fn nobody_runs_a_batch_in_the_name_of_somebody_else() {
    let f = fixture();
    let thief = Address::generate(&f.env);
    let none = Vec::<Deploy>::new(&f.env);
    let calls = vec![&f.env, pay(&f, &thief, 60)];
    f.env.mock_auths(&[MockAuth {
        address: &thief,
        invoke: &MockAuthInvoke {
            contract: &f.batch.address,
            fn_name: "run",
            args: (&f.payer, &none, &calls).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f.batch.try_run(&f.payer, &none, &calls).is_err());
    assert_eq!(f.token.balance(&thief), 0);
}

#[test]
fn the_payer_signs_the_hash_of_exactly_this_list() {
    let f = fixture();
    let shop = Address::generate(&f.env);
    let none = Vec::<Deploy>::new(&f.env);
    let signed = vec![&f.env, pay(&f, &shop, 60)];
    let other = vec![&f.env, pay(&f, &shop, 61)];
    let list = f
        .env
        .crypto()
        .sha256(&(none.clone(), signed.clone()).to_xdr(&f.env));
    let transfer = |amount: i128| MockAuthInvoke {
        contract: &f.token.address,
        fn_name: "transfer",
        args: (&f.payer, &shop, amount).into_val(&f.env),
        sub_invokes: &[],
    };
    for (calls, amount, goes) in [(&other, 61, false), (&signed, 60, true)] {
        f.env.mock_auths(&[MockAuth {
            address: &f.payer,
            invoke: &MockAuthInvoke {
                contract: &f.batch.address,
                fn_name: "run",
                args: (BytesN::<32>::from(list.clone()),).into_val(&f.env),
                sub_invokes: &[transfer(amount)],
            },
        }]);
        assert_eq!(f.batch.try_run(&f.payer, &none, calls).is_ok(), goes);
    }
    assert_eq!(f.token.balance(&shop), 60);
}
