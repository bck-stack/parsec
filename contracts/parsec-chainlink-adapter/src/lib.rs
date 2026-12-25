#![no_std]

//! `parsec-chainlink-adapter`: a read-only SEP-40 view (`decimals`, `lastprice`) over the Chainlink
//! Data Feeds proxy on Stellar (`latest_round(data_id, decimals) -> Round`).
//!
//! It gives `parsec-price-guard` a third oracle network next to Reflector and RedStone, so one of
//! them can be wrong or silent and the other two still agree on a price. The proxy's address is
//! fixed at construction and there is no administrator: another source means another adapter and a
//! signature of the price guard's ML-DSA guardian.

use parsec_types::{bump_instance_ttl, Asset, PriceData};
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, Address, BytesN, Env, Symbol, I256,
};

pub const DECIMALS: u32 = 8;

/// Symbols and the first eight bytes of their feed ids; the other 24 are zero.
pub const FEEDS: [(&str, [u8; 8]); 4] = [
    ("XLM", [0x01, 0x7b, 0xe2, 0xf5, 0x5a, 0x00, 0x03, 0x32]),
    ("USDC", [0x01, 0xa8, 0x0f, 0xf2, 0x16, 0x00, 0x03, 0x32]),
    ("BTC", [0x01, 0xa0, 0xb4, 0xd9, 0x20, 0x00, 0x03, 0x32]),
    ("ETH", [0x01, 0xd5, 0x85, 0x32, 0x7c, 0x00, 0x03, 0x32]),
];

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Proxy,
}

/// What the proxy answers. `timestamp` is in Unix seconds.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

#[contractclient(name = "ChainlinkProxyClient")]
pub trait ChainlinkProxy {
    fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round;
}

pub fn feed_id(env: &Env, asset: &Asset) -> Option<BytesN<32>> {
    let Asset::Other(symbol) = asset else {
        return None;
    };
    let (_, head) = FEEDS
        .iter()
        .find(|(name, _)| *symbol == Symbol::new(env, name))?;
    let mut id = [0u8; 32];
    id[..8].copy_from_slice(head);
    Some(BytesN::from_array(env, &id))
}

#[contract]
pub struct ParsecChainlinkAdapter;

#[contractimpl]
impl ParsecChainlinkAdapter {
    pub fn __constructor(env: Env, proxy: Address) {
        env.storage().instance().set(&DataKey::Proxy, &proxy);
        bump_instance_ttl(&env);
    }

    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    /// SEP-40 `lastprice`: `None` for an asset without a feed, a feed that does not answer, or a
    /// price that does not fit in `i128`. The price guard checks age, sign and divergence.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let id = feed_id(&env, &asset)?;
        bump_instance_ttl(&env);
        let proxy = ChainlinkProxyClient::new(&env, &Self::get_proxy(env.clone()));
        let round = proxy.try_latest_round(&id, &DECIMALS).ok()?.ok()?;
        Some(PriceData {
            price: round.answer.to_i128()?,
            timestamp: round.timestamp,
        })
    }

    pub fn get_proxy(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Proxy).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{symbol_short, testutils::Address as _};

    #[contract]
    pub struct Proxy;

    #[contractimpl]
    impl Proxy {
        pub fn set(env: Env, id: BytesN<32>, answer: I256, timestamp: u64) {
            env.storage().instance().set(&id, &(answer, timestamp));
        }
        pub fn latest_round(env: Env, data_id: BytesN<32>, decimals: u32) -> Round {
            assert_eq!(decimals, 8);
            let (answer, timestamp) = env.storage().instance().get(&data_id).unwrap();
            Round {
                answer,
                round_id: 1,
                timestamp,
            }
        }
    }

    #[test]
    fn a_feed_becomes_a_sep40_price_and_everything_else_becomes_nothing() {
        let env = Env::default();
        let proxy = ProxyClient::new(&env, &env.register(Proxy, ()));
        let adapter = ParsecChainlinkAdapterClient::new(
            &env,
            &env.register(ParsecChainlinkAdapter, (&proxy.address,)),
        );
        let asset = |name: &str| Asset::Other(Symbol::new(&env, name));
        let id = |name: &str| feed_id(&env, &asset(name)).unwrap();
        proxy.set(
            &id("XLM"),
            &I256::from_i128(&env, 12_002_905),
            &1_798_201_000,
        );
        assert_eq!(adapter.decimals(), 8);
        assert_eq!(
            adapter.lastprice(&Asset::Other(symbol_short!("XLM"))),
            Some(PriceData {
                price: 12_002_905,
                timestamp: 1_798_201_000
            })
        );
        // No answer, no feed, no symbol, and a number that does not fit.
        assert_eq!(adapter.lastprice(&asset("BTC")), None);
        assert_eq!(adapter.lastprice(&asset("DOGE")), None);
        assert_eq!(
            adapter.lastprice(&Asset::Stellar(Address::generate(&env))),
            None
        );
        let huge = I256::from_i128(&env, i128::MAX).add(&I256::from_i32(&env, 1));
        proxy.set(&id("ETH"), &huge, &1_798_201_000);
        assert_eq!(adapter.lastprice(&asset("ETH")), None);
        assert_eq!(adapter.get_proxy(), proxy.address);
    }
}
