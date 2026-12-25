#![no_std]

//! Everything the vault (`parsec-treasury`) and the code that replaces it during a fleet stop
//! (`parsec-lockdown-wasm`) have in common. Both run on the same ledger entries, so both use the
//! same functions to change them.

pub mod agents;
pub mod events;
pub mod leak;
pub mod money;
pub mod owner;
pub mod state;
pub mod stop;

pub use events::*;
pub use state::*;
