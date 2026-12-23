#![no_std]

//! `parsec-redstone-adapter`: a read-only SEP-40 view (`decimals`, `lastprice`) over the
//! RedStone multi-feed adapter deployed on Stellar Testnet
//! (`read_price_data_for_feed(feed_id: String) -> PriceData`).
//!
//! RedStone reports `price` as a `U256` with 8 decimals and `package_timestamp` in milliseconds;
//! this adapter converts the price to `i128` (rejecting values that do not fit) and the
//! timestamp to Unix seconds, so `parsec-price-guard` can use RedStone as a second, independent
//! oracle network next to Reflector. The RedStone contract address is fixed at construction and
//! there is no admin: changing the source means deploying a new adapter and having the price
//! guard's ML-DSA guardian sign `pq_set_oracles`.

use parsec_types::{bump_instance_ttl, Asset, PriceData};
use soroban_sdk::{
    contract, contractclient, contractimpl, contracttype, Address, Env, String, Symbol, U256,
};

/// RedStone feeds report 8 decimals.
pub const REDSTONE_DECIMALS: u32 = 8;

/// Feeds this adapter maps from `Asset::Other(symbol)`.
pub const SUPPORTED_FEEDS: [&str; 4] = ["XLM", "USDC", "BTC", "ETH"];

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    RedStone,
}

/// Record returned by the RedStone multi-feed adapter (`read_price_data_for_feed`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

/// Client interface for the live RedStone multi-feed adapter.
#[contractclient(name = "RedStoneFeedClient")]
pub trait RedStoneFeed {
    fn read_price_data_for_feed(env: Env, feed_id: String) -> RedStonePriceData;
}

#[contract]
pub struct ParsecRedStoneAdapter;

/// RedStone feed id for a SEP-40 asset, or `None` for assets the adapter does not serve.
pub fn feed_id_for(env: &Env, asset: &Asset) -> Option<String> {
    let symbol = match asset {
        Asset::Other(symbol) => symbol,
        Asset::Stellar(_) => return None,
    };
    for feed in SUPPORTED_FEEDS {
        if *symbol == Symbol::new(env, feed) {
            return Some(String::from_str(env, feed));
        }
    }
    None
}

/// Converts one RedStone record to SEP-40: `U256 -> u128 -> i128` (rejecting values that do not
/// fit) and `package_timestamp` milliseconds to Unix seconds.
pub fn to_sep40(data: &RedStonePriceData) -> Option<PriceData> {
    let price = i128::try_from(data.price.to_u128()?).ok()?;
    Some(PriceData {
        price,
        timestamp: data.package_timestamp / 1000,
    })
}

#[contractimpl]
impl ParsecRedStoneAdapter {
    pub fn __constructor(env: Env, redstone: Address) {
        env.storage().instance().set(&DataKey::RedStone, &redstone);
        bump_instance_ttl(&env);
    }

    pub fn decimals(_env: Env) -> u32 {
        REDSTONE_DECIMALS
    }

    /// SEP-40 `lastprice`: `None` for unsupported assets, missing feeds, or prices that do not
    /// fit in `i128`. Staleness, sign and divergence are checked by `parsec-price-guard`.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let feed_id = feed_id_for(&env, &asset)?;
        let redstone: Address = env.storage().instance().get(&DataKey::RedStone)?;
        bump_instance_ttl(&env);
        let data =
            match RedStoneFeedClient::new(&env, &redstone).try_read_price_data_for_feed(&feed_id) {
                Ok(Ok(data)) => data,
                _ => return None,
            };
        to_sep40(&data)
    }

    pub fn get_redstone(env: Env) -> Address {
        env.storage().instance().get(&DataKey::RedStone).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{contracterror, symbol_short, testutils::Address as _};

    #[contracterror]
    #[derive(Copy, Clone, Debug, Eq, PartialEq)]
    #[repr(u32)]
    pub enum MockError {
        MissingFeed = 1,
    }

    /// Mirrors the live Testnet RedStone adapter's `read_price_data_for_feed`.
    #[contract]
    pub struct MockRedStone;

    #[contractimpl]
    impl MockRedStone {
        pub fn set(env: Env, feed: String, price: U256, package_timestamp: u64) {
            env.storage().persistent().set(
                &feed,
                &RedStonePriceData {
                    package_timestamp,
                    price,
                    write_timestamp: package_timestamp + 18_000,
                },
            );
        }

        pub fn read_price_data_for_feed(
            env: Env,
            feed_id: String,
        ) -> Result<RedStonePriceData, MockError> {
            env.storage()
                .persistent()
                .get(&feed_id)
                .ok_or(MockError::MissingFeed)
        }
    }

    fn setup(env: &Env) -> (MockRedStoneClient<'_>, ParsecRedStoneAdapterClient<'_>) {
        let rs_id = env.register(MockRedStone, ());
        let adapter_id = env.register(ParsecRedStoneAdapter, (&rs_id,));
        (
            MockRedStoneClient::new(env, &rs_id),
            ParsecRedStoneAdapterClient::new(env, &adapter_id),
        )
    }

    #[test]
    fn test_live_testnet_values_convert_to_sep40() {
        let env = Env::default();
        let (rs, adapter) = setup(&env);
        // Values read from the live Testnet RedStone adapter.
        rs.set(
            &String::from_str(&env, "XLM"),
            &U256::from_u32(&env, 11_367_627),
            &1_798_023_750_000,
        );
        rs.set(
            &String::from_str(&env, "USDC"),
            &U256::from_u32(&env, 99_978_526),
            &1_798_023_750_000,
        );
        assert_eq!(adapter.decimals(), 8);
        assert_eq!(
            adapter.lastprice(&Asset::Other(symbol_short!("XLM"))),
            Some(PriceData {
                price: 11_367_627,
                timestamp: 1_798_023_750
            })
        );
        assert_eq!(
            adapter
                .lastprice(&Asset::Other(symbol_short!("USDC")))
                .unwrap()
                .price,
            99_978_526
        );
        assert_eq!(adapter.get_redstone(), rs.address);
    }

    #[test]
    fn test_unsupported_missing_and_oversized_prices_return_none() {
        let env = Env::default();
        let (rs, adapter) = setup(&env);
        // Unsupported symbol and Stellar asset.
        assert_eq!(
            adapter.lastprice(&Asset::Other(symbol_short!("DOGE"))),
            None
        );
        assert_eq!(
            adapter.lastprice(&Asset::Stellar(Address::generate(&env))),
            None
        );
        // Supported symbol with no feed on the RedStone side.
        assert_eq!(adapter.lastprice(&Asset::Other(symbol_short!("BTC"))), None);
        // U256 above i128::MAX does not fit.
        rs.set(
            &String::from_str(&env, "ETH"),
            &U256::from_u128(&env, u128::MAX),
            &1_000_000,
        );
        assert_eq!(adapter.lastprice(&Asset::Other(symbol_short!("ETH"))), None);
        // U256 above u128::MAX does not fit either.
        let huge = U256::from_u128(&env, u128::MAX).mul(&U256::from_u32(&env, 16));
        rs.set(&String::from_str(&env, "ETH"), &huge, &1_000_000);
        assert_eq!(adapter.lastprice(&Asset::Other(symbol_short!("ETH"))), None);
    }

    #[test]
    fn test_feed_id_mapping_covers_supported_feeds() {
        let env = Env::default();
        for feed in SUPPORTED_FEEDS {
            assert_eq!(
                feed_id_for(&env, &Asset::Other(Symbol::new(&env, feed))),
                Some(String::from_str(&env, feed))
            );
        }
    }
}
