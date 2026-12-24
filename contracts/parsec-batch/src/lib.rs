#![no_std]

//! Opens a wallet in one transaction.
//!
//! A Stellar transaction holds one contract call, and a new wallet needs eight: two deploys, four
//! orders signed by its owner and two deposits. This contract runs such a list in order. Either all
//! of it happens or none of it, so nobody ends up with half a wallet.
//!
//! It keeps no state, holds no funds and is trusted by nobody: contract IDs derive from the payer
//! and a salt exactly as in a plain deploy, and every order still carries its owner's signature.

use soroban_sdk::{
    contract, contractimpl, contracttype, Address, BytesN, ContractExecutable, Env, Symbol, Val,
    Vec,
};

#[contracttype]
#[derive(Clone)]
pub struct Deploy {
    pub wasm_hash: BytesN<32>,
    pub salt: BytesN<32>,
    pub args: Vec<Val>,
}

#[contracttype]
#[derive(Clone)]
pub struct Call {
    pub contract: Address,
    pub function: Symbol,
    pub args: Vec<Val>,
}

#[contract]
pub struct ParsecBatch;

#[contractimpl]
impl ParsecBatch {
    /// Runs `deploys`, then `calls`, and returns the new contract IDs in order.
    pub fn run(env: Env, payer: Address, deploys: Vec<Deploy>, calls: Vec<Call>) -> Vec<Address> {
        payer.require_auth();
        let mut created = Vec::new(&env);
        for d in deploys.iter() {
            created.push_back(
                env.deployer()
                    .with_address(payer.clone(), d.salt)
                    .deploy_contract(ContractExecutable::Wasm(d.wasm_hash), d.args),
            );
        }
        for c in calls.iter() {
            env.invoke_contract::<Val>(&c.contract, &c.function, c.args);
        }
        created
    }
}
