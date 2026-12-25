#![no_std]

//! Opens wallets in one transaction.
//!
//! A Stellar transaction holds one contract call, and a new wallet needs eight: two deploys, four
//! orders signed by its owner and two deposits. This contract runs such a list in order. Either all
//! of it happens or none of it, so nobody ends up with half a wallet.
//!
//! The payer signs the hash of the list, not the list itself. An authorization repeats what it
//! covers, and an ML-DSA-65 signature with its key takes 5 KB: with the whole list in it, one
//! wallet filled half a transaction. With the hash, three wallets fit into one.
//!
//! It keeps no state, holds no funds and is trusted by nobody: contract IDs derive from the payer
//! and a salt exactly as in a plain deploy, and every order still carries its owner's signature.

use soroban_sdk::{
    contract, contractimpl, contracttype, vec, xdr::ToXdr, Address, BytesN, ContractExecutable,
    Env, IntoVal, Symbol, Val, Vec,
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
    /// Runs `deploys`, then `calls`, and returns the new contract IDs in order. What `payer`
    /// authorizes is SHA-256 of the XDR of both lists.
    pub fn run(env: Env, payer: Address, deploys: Vec<Deploy>, calls: Vec<Call>) -> Vec<Address> {
        let list = env
            .crypto()
            .sha256(&(deploys.clone(), calls.clone()).to_xdr(&env));
        payer.require_auth_for_args(vec![&env, BytesN::<32>::from(list).into_val(&env)]);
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
