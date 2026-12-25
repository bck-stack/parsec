#![no_std]

//! An ordinary contract with a stop card.
//!
//! It pays the same amount to the same address, at most once per period, whoever calls it. Nothing
//! here uses Parsec's code. The lines marked `stop card` are all it takes.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, token, Address, BytesN,
    Env,
};

/// stop card: the two functions this contract calls on the shared deployment.
#[contractclient(name = "StopCardClient")]
pub trait StopCard {
    fn register(env: Env, owner: Address, card_hash: BytesN<32>);
    fn is_stopped(env: Env, owner: Address) -> bool;
}

#[contracttype]
pub struct Plan {
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub every_secs: u64,
    pub stop_card: Address,
}

#[contracttype]
enum Key {
    Plan,
    LastPaid,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum DripError {
    TooEarly = 1,
    Stopped = 2,
}

#[contract]
pub struct Drip;

#[contractimpl]
impl Drip {
    pub fn __constructor(env: Env, plan: Plan, card_hash: BytesN<32>) {
        // stop card: make one for this contract.
        StopCardClient::new(&env, &plan.stop_card)
            .register(&env.current_contract_address(), &card_hash);
        env.storage().instance().set(&Key::Plan, &plan);
    }

    pub fn pay(env: Env) -> Result<(), DripError> {
        let store = env.storage().instance();
        let plan: Plan = store.get(&Key::Plan).unwrap();
        let me = env.current_contract_address();
        // stop card: ask before every payment.
        if StopCardClient::new(&env, &plan.stop_card).is_stopped(&me) {
            return Err(DripError::Stopped);
        }
        let now = env.ledger().timestamp();
        let last: u64 = store.get(&Key::LastPaid).unwrap_or(0);
        if now < last + plan.every_secs {
            return Err(DripError::TooEarly);
        }
        store.set(&Key::LastPaid, &now);
        token::Client::new(&env, &plan.token).transfer(&me, &plan.to, &plan.amount);
        Ok(())
    }
}

#[cfg(test)]
mod test {
    extern crate std;
    use super::*;
    use parsec_stop_card::{AlarmTerms, ParsecStopCard, ParsecStopCardClient};
    use soroban_sdk::{
        testutils::{Address as _, Ledger as _},
        token::StellarAssetClient,
        Bytes,
    };

    #[test]
    fn whoever_holds_the_paper_stops_it() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(100_000);
        let alarm = AlarmTerms {
            ed25519: BytesN::from_array(&env, &[1; 32]),
            p256: BytesN::from_array(&env, &[4; 65]),
            drill_ledgers: None,
        };
        let cards = ParsecStopCardClient::new(&env, &env.register(ParsecStopCard, (alarm,)));
        let token = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let secret = BytesN::from_array(&env, &[5; 32]);
        let hash: BytesN<32> = env.crypto().sha256(&Bytes::from(secret.clone())).into();
        let plan = Plan {
            token: token.clone(),
            to: Address::generate(&env),
            amount: 100,
            every_secs: 60,
            stop_card: cards.address.clone(),
        };
        let drip = DripClient::new(&env, &env.register(Drip, (plan, hash)));
        StellarAssetClient::new(&env, &token).mint(&drip.address, &1_000);

        env.set_auths(&[]);
        drip.pay();
        assert_eq!(drip.try_pay(), Err(Ok(DripError::TooEarly)));
        env.ledger().set_timestamp(100_060);
        drip.pay();

        cards.stop(&drip.address, &secret);
        env.ledger().set_timestamp(200_000);
        assert_eq!(drip.try_pay(), Err(Ok(DripError::Stopped)));
        assert_eq!(token::Client::new(&env, &token).balance(&drip.address), 800);
    }
}
