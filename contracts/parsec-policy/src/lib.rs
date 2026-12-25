#![no_std]

//! What every Parsec policy of an OpenZeppelin smart account has to look at.

use soroban_sdk::{auth::Context, Address, Env, Symbol, Vec};
use stellar_accounts::smart_account::{ContextRule, Signer};

/// Asks for every signer of the rule, however many it has at that moment.
const ALL_SIGNERS: u32 = 0;

/// How many signers a policy will ask for: what the owner said, or all of them. `None` when the
/// rule could never reach that number, or when the owner asked for nobody.
pub fn signer_terms(rule: &ContextRule, min_signers: Option<u32>) -> Option<u32> {
    match min_signers {
        None => Some(ALL_SIGNERS),
        Some(n) => (n > 0 && n <= rule.signers.len()).then_some(n),
    }
}

/// A rule without policies needs all of its signers. Once it has one, only its policies decide, and
/// none of them can see whether another one counts the signers. So each counts for itself.
pub fn enough_signers(signed: &Vec<Signer>, rule: &ContextRule, terms: u32) -> bool {
    let needed = if terms == ALL_SIGNERS {
        rule.signers.len()
    } else {
        terms
    };
    signed.len() >= needed.max(1)
}

/// Calls that a stop could not take back: an allowance, which its spender uses without asking the
/// account again, and any change of the account or of the policy itself, which could take the policy
/// off.
pub fn reaches_past_a_stop(env: &Env, context: &Context, account: &Address) -> bool {
    matches!(context, Context::Contract(call)
        if call.contract == *account
            || call.contract == env.current_contract_address()
            || call.fn_name == Symbol::new(env, "approve"))
}
