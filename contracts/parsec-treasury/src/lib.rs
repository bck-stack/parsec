#![no_std]

//! The vault: one ML-DSA key owns the money, agents spend a small part of it within limits.
//!
//! This file is the list of what can be asked of it. How it answers is in `parsec-vault`, which it
//! shares with the code that takes its place while a whole fleet is stopped.

use parsec_types::{
    bump_instance_ttl, hash_bytes, spent_in_window, AgentPolicy, Bucket, FleetFreezeClient,
    HiddenLimits, KeySignature, PqKeyCommitment, PqSignaturePayload, SpendWindow, SplitRule,
    MAX_TOKEN_DECIMALS, STELLAR_DECIMALS,
};
pub use parsec_vault::agents::{authorize_agent_key, authorize_delegated_contexts};
use parsec_vault::{agents::*, leak, money::*, owner, stop::*};
pub use parsec_vault::{events::*, state::*};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractimpl,
    crypto::Hash,
    token,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, MuxedAddress, Symbol, TryFromVal, Val, Vec,
};

/// Longest time a guardian can keep a [`ParsecTreasury::pq_approve_payment`] open: 7 days.
const MAX_APPROVAL_SECS: u64 = 604_800;
/// Ledgers close every 5 seconds or so; counting 4 keeps an approval stored until it expires.
const MIN_SECS_PER_LEDGER: u64 = 4;
/// Sub-accounts one agent may pay at one recipient (bounds the entry read on every payment).
const MAX_PAYEE_IDS: u32 = 32;

#[contract]
pub struct ParsecTreasury;

#[contractimpl]
impl ParsecTreasury {
    pub fn __constructor(
        env: Env,
        guardian: PqKeyCommitment,
        price_guard: Address,
        default_split: SplitRule,
        tax_unlock_timestamp: u64,
        fleet_manager: Option<Address>,
    ) -> Result<(), TreasuryError> {
        if !default_split.is_valid() {
            return Err(TreasuryError::InvalidSplitRule);
        }
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::PqNonce, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::PriceGuard, &price_guard);
        env.storage()
            .instance()
            .set(&DataKey::FleetManager, &fleet_manager);
        env.storage().instance().set(&DataKey::LockedDown, &false);
        env.storage()
            .instance()
            .set(&DataKey::TaxUnlockTimestamp, &tax_unlock_timestamp);
        env.storage()
            .instance()
            .set(&DataKey::DefaultSplit, &default_split);
        bump_instance_ttl(&env);
        Ok(())
    }

    /// Guardian-signed binding of a token contract to the oracle symbol `agent_spend` prices it
    /// with. Re-registering a token overwrites its symbol (for example after a feed rename).
    /// The token is asked for its decimals here, once, so a dollar limit means dollars for a token
    /// with 6 or 18 decimals too.
    pub fn pq_register_token(
        env: Env,
        token: Address,
        asset_symbol: Symbol,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let mut raw = token.clone().to_xdr(&env);
        raw.append(&asset_symbol.clone().to_xdr(&env));
        let payload_hash = hash_bytes(&env, &raw);
        owner::verify_and_advance_pq_nonce(&env, b"reg_token", nonce, &payload_hash, &pq_sig)?;

        let decimals = match token::Client::new(&env, &token).try_decimals() {
            Ok(Ok(d)) if d <= MAX_TOKEN_DECIMALS => d,
            _ => return Err(TreasuryError::TokenDecimalsUnsupported),
        };
        let decimals_key = DataKey::TokenDecimals(token.clone());
        if decimals == STELLAR_DECIMALS {
            env.storage().persistent().remove(&decimals_key);
        } else {
            put_persistent(&env, &decimals_key, &decimals);
        }
        put_persistent(&env, &DataKey::TokenSymbol(token.clone()), &asset_symbol);
        let mut tokens: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Tokens)
            .unwrap_or(Vec::new(&env));
        if !tokens.contains(&token) {
            tokens.push_back(token.clone());
            env.storage().instance().set(&DataKey::Tokens, &tokens);
        }
        TokenRegisteredEvent {
            token,
            asset_symbol,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn register_subaccount(
        env: Env,
        muxed_id: u64,
        label: Symbol,
        split: SplitRule,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if !split.is_valid() {
            return Err(TreasuryError::InvalidSplitRule);
        }
        let mut raw = Bytes::from_array(&env, &muxed_id.to_be_bytes());
        raw.append(&label.clone().to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &split.cold_bps.to_be_bytes()));
        raw.append(&Bytes::from_array(&env, &split.reserve_bps.to_be_bytes()));
        raw.append(&Bytes::from_array(&env, &split.hot_bps.to_be_bytes()));
        let payload_hash = hash_bytes(&env, &raw);
        owner::verify_and_advance_pq_nonce(&env, b"reg_sub", nonce, &payload_hash, &pq_sig)?;

        put_persistent(
            &env,
            &DataKey::SubAccount(muxed_id),
            &SubAccountConfig {
                label,
                split,
                active: true,
            },
        );
        Ok(())
    }

    pub fn deposit_muxed(
        env: Env,
        from: Address,
        to: MuxedAddress,
        token: Address,
        amount: i128,
    ) -> Result<(), TreasuryError> {
        from.require_auth();
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        if to.address() != env.current_contract_address() {
            return Err(TreasuryError::InvalidDestination);
        }

        let muxed_id = to.id().unwrap_or(0);
        token::Client::new(&env, &token).transfer(&from, &to, &amount);
        // `from.require_auth()` explicitly chose this sub-account, so custom split rules apply.
        apply_waterfall_credit(&env, muxed_id, &token, amount, false)?;
        Ok(())
    }

    /// Guardian-signed (`set_recon`) registration of the single address allowed to call
    /// `reconcile_direct_muxed_deposit` (typically the deployer or the API relayer).
    pub fn pq_set_reconciler(
        env: Env,
        reconciler: Address,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &reconciler.clone().to_xdr(&env));
        owner::verify_and_advance_pq_nonce(&env, b"set_recon", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::Reconciler, &reconciler);
        ReconcilerSetEvent { reconciler, nonce }.publish(&env);
        Ok(())
    }

    /// Credits an untracked direct SAC transfer to `W... #muxed_id` with the conservative
    /// `DefaultSplit`. Only the guardian-registered `Reconciler` may call it, so a third party
    /// cannot attribute untracked balance to arbitrary sub-accounts or burn arbitrary `tx_ref`
    /// values. `tx_ref` is a replay key chosen by the reconciler (the deposit transaction hash).
    /// Funds that a live guardian-signed allowance can still pull are never credited.
    pub fn reconcile_direct_muxed_deposit(
        env: Env,
        muxed_id: u64,
        token: Address,
        amount: i128,
        tx_ref: BytesN<32>,
    ) -> Result<(), TreasuryError> {
        let reconciler: Address = env
            .storage()
            .instance()
            .get(&DataKey::Reconciler)
            .ok_or(TreasuryError::ReconcilerNotSet)?;
        reconciler.require_auth();
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        let rec_key = DataKey::ReconciledTx(tx_ref);
        if env.storage().persistent().has(&rec_key) {
            return Err(TreasuryError::AlreadyReconciled);
        }

        let token_client = token::Client::new(&env, &token);
        let actual_balance = token_client.balance(&env.current_contract_address());
        let tracked: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::TotalTracked(token.clone()))
            .unwrap_or(0);
        let untracked = actual_balance
            .checked_sub(tracked)
            .and_then(|v| {
                live_pq_allowances(&env, &token, &token_client)
                    .ok()
                    .and_then(|allowed| v.checked_sub(allowed))
            })
            .ok_or(TreasuryError::ArithmeticOverflow)?;
        if untracked < amount {
            return Err(TreasuryError::InsufficientUntrackedBalance);
        }

        put_persistent(&env, &rec_key, &true);
        // Reconciler sweep: always apply the conservative DefaultSplit (defense in depth).
        apply_waterfall_credit(&env, muxed_id, &token, amount, true)?;
        Ok(())
    }

    pub fn pq_set_agent_policy(
        env: Env,
        policy: AgentPolicy,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if policy.daily_usd_cap_e7 < 0 || policy.per_tx_usd_cap_e7 < 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        if policy.hidden != HiddenLimits::No
            && (!policy.allowlist.is_empty()
                || policy.daily_usd_cap_e7 != 0
                || policy.per_tx_usd_cap_e7 != 0)
        {
            return Err(TreasuryError::HiddenAndPublic);
        }
        let payload_hash = hash_bytes(&env, &policy.clone().to_xdr(&env));
        owner::verify_and_advance_pq_nonce(&env, b"set_agent", nonce, &payload_hash, &pq_sig)?;

        put_agent(&env, &policy);
        end_employment(&env, &policy.agent);
        if policy.revoked {
            revoke_agent(&env, &policy.agent)?;
        } else if !policy.key_signs {
            // Nobody can report a key that does not sign.
            leak::release_reward(&env, &policy.agent)?;
        }
        Ok(())
    }

    /// An agent shares its own budget with a helper, without the guardian. The helper's limits must
    /// fit inside the agent's, and every payment of the helper counts against both. The agent
    /// changes them by calling again and takes them back with `revoked`. A helper hires nobody.
    pub fn set_helper(env: Env, agent: Address, helper: AgentPolicy) -> Result<(), TreasuryError> {
        agent.require_auth();
        ensure_not_frozen(&env)?;
        let own = live_policy(&env, &agent)?;
        let storage = env.storage().persistent();
        if storage.has(&DataKey::HiredBy(agent.clone())) {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let who = helper.agent.clone();
        if who == env.current_contract_address() {
            return Err(TreasuryError::DelegateNotAuthorized);
        }
        let hired_key = DataKey::HiredBy(who.clone());
        let mine = storage
            .get::<_, Employment>(&hired_key)
            .is_some_and(|job| job.agent == agent);
        if storage.has(&DataKey::AgentPolicyKey(who.clone())) && !mine {
            return Err(TreasuryError::NotYourHelper);
        }
        if helper.daily_usd_cap_e7 < 0 || helper.per_tx_usd_cap_e7 < 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        if helper.daily_usd_cap_e7 > own.daily_usd_cap_e7
            || helper.per_tx_usd_cap_e7 > own.per_tx_usd_cap_e7
            || helper.expires_at > own.expires_at
            || (helper.key_signs && !own.key_signs)
            || helper.hidden != HiddenLimits::No
            || helper.allowlist.iter().any(|p| !own.allowlist.contains(p))
        {
            return Err(TreasuryError::BeyondOwnBudget);
        }
        put_agent(&env, &helper);
        put_persistent(&env, &hired_key, &employment(&env, &agent)?);
        HelperSetEvent {
            agent,
            helper: who,
            per_tx_usd_cap_e7: helper.per_tx_usd_cap_e7,
            daily_usd_cap_e7: helper.daily_usd_cap_e7,
            expires_at: helper.expires_at,
            revoked: helper.revoked,
        }
        .publish(&env);
        Ok(())
    }

    /// The agent whose budget this one shares, while it may pay as its helper.
    pub fn get_employer(env: Env, helper: Address) -> Option<Address> {
        let hired = employer(&env, &helper).ok()?;
        hired.map(|(agent, _)| agent)
    }

    pub fn pq_revoke_agent(
        env: Env,
        agent: Address,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        owner::revoke_agent(&env, &agent, nonce, &pq_sig)
    }

    /// Guardian-signed list of the sub-accounts (`M...` or `W...` ids) this agent may pay at one
    /// recipient of its allowlist. An empty list takes the entry away: only the plain address is
    /// paid again.
    pub fn pq_set_payee_ids(
        env: Env,
        agent: Address,
        payee: Address,
        ids: Vec<u64>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        if ids.len() > MAX_PAYEE_IDS {
            return Err(TreasuryError::TooManyPayeeIds);
        }
        let mut raw = agent.clone().to_xdr(&env);
        raw.append(&payee.clone().to_xdr(&env));
        raw.append(&ids.clone().to_xdr(&env));
        let payload_hash = hash_bytes(&env, &raw);
        owner::verify_and_advance_pq_nonce(&env, b"payee_ids", nonce, &payload_hash, &pq_sig)?;

        let key = DataKey::PayeeIds(agent.clone(), payee.clone());
        if ids.is_empty() {
            env.storage().persistent().remove(&key);
        } else {
            put_persistent(&env, &key, &ids);
        }
        PayeeIdsSetEvent {
            agent,
            payee,
            ids,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed yes to one exact payment that the agent's own limits refuse: this agent,
    /// token, recipient and amount, once, until `valid_until`. It may go to a recipient that is not
    /// on the list and be above both dollar limits, and it does not use up the agent's budget.
    /// `AgentHot`, an expired or revoked agent and a freeze still stop it, and a freeze voids it.
    pub fn pq_approve_payment(
        env: Env,
        approval: PaymentApproval,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &approval.clone().to_xdr(&env));
        let PaymentApproval {
            agent,
            token,
            to,
            amount,
            valid_until,
        } = approval;
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }
        let open_secs = valid_until
            .checked_sub(env.ledger().timestamp())
            .filter(|secs| *secs > 0 && *secs <= MAX_APPROVAL_SECS)
            .ok_or(TreasuryError::InvalidValidity)?;
        owner::verify_and_advance_pq_nonce(&env, b"approve_pay", nonce, &payload_hash, &pq_sig)?;

        let key = DataKey::ApprovedPayment(payment_hash(&env, &agent, &token, &to, amount));
        env.storage()
            .temporary()
            .set(&key, &(valid_until, epoch(&env)?));
        let ledgers = (open_secs / MIN_SECS_PER_LEDGER + 1) as u32;
        env.storage().temporary().extend_ttl(&key, ledgers, ledgers);
        PaymentApprovedEvent {
            agent,
            token,
            to_addr: to.address(),
            to_muxed_id: to.id(),
            amount,
            valid_until,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Guardian-signed choice of the switch this vault obeys: any contract that answers
    /// `is_lockdown_active`, such as a `parsec-kill-switch` shared by all vaults of one owner, or
    /// `None` for no switch. A contract that does not answer is refused, because it would freeze
    /// the vault at once. Approved payments and helpers of before end with the old switch.
    pub fn pq_set_fleet(
        env: Env,
        fleet_manager: Option<Address>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &fleet_manager.clone().to_xdr(&env));
        owner::verify_and_advance_pq_nonce(&env, b"set_fleet", nonce, &payload_hash, &pq_sig)?;
        if let Some(fleet) = &fleet_manager {
            let switch = FleetFreezeClient::new(&env, fleet);
            if !matches!(switch.try_is_lockdown_active(), Ok(Ok(_)))
                || !matches!(switch.try_stop_epoch(), Ok(Ok(_)))
            {
                return Err(TreasuryError::FleetNotReadable);
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::FleetManager, &fleet_manager);
        // The new switch counts its stops from its own zero.
        next_epoch(&env);
        FleetSetEvent {
            fleet_manager,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Makes everything void that was still open when the vault was stopped: approved payments that
    /// were not made and allowances that were not used. The vault's own freeze does this by itself.
    /// After a stop by a switch or a card anybody may ask for it, because it can only take away.
    pub fn cancel_pending(env: Env) -> Result<(), TreasuryError> {
        if ensure_not_frozen(&env).is_ok() {
            return Err(TreasuryError::NotFrozen);
        }
        cancel_pending(&env);
        Ok(())
    }

    /// Guardian-signed choice to count this vault's payments against the cap that all wallets of
    /// the owner share (`pq_set_shared_cap` of the switch). While it is on, a payment the switch
    /// does not count is refused.
    pub fn pq_share_budget(
        env: Env,
        shares: bool,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &shares.to_xdr(&env));
        owner::verify_and_advance_pq_nonce(&env, b"share_cap", nonce, &payload_hash, &pq_sig)?;
        env.storage()
            .instance()
            .set(&DataKey::SharesBudget, &shares);
        BudgetSharedEvent { shares, nonce }.publish(&env);
        Ok(())
    }

    /// Sets `amount` of `ColdPq` aside for whoever reports this agent's key as leaked. 0 takes the
    /// reward back, and so does revoking the agent. One report uses it up.
    pub fn pq_set_leak_reward(
        env: Env,
        agent: Address,
        token: Address,
        amount: i128,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let mut raw = agent.clone().to_xdr(&env);
        raw.append(&token.clone().to_xdr(&env));
        raw.append(&Bytes::from_array(&env, &amount.to_be_bytes()));
        let payload_hash = hash_bytes(&env, &raw);
        owner::verify_and_advance_pq_nonce(&env, b"leak_reward", nonce, &payload_hash, &pq_sig)?;
        leak::set_reward(&env, &agent, &token, amount)?;
        LeakRewardSetEvent {
            agent,
            token,
            amount,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    /// Whoever holds an agent's key signs "this key leaked" with it and gets the reward. The agent
    /// can never pay again. See [`leak::report`] and, for how much a report earns, [`leak::earned`].
    pub fn report_leaked_key(
        env: Env,
        agent_key: BytesN<32>,
        finder: Address,
        signature: BytesN<64>,
    ) -> Result<Option<LeakReward>, TreasuryError> {
        leak::report(&env, agent_key, finder, signature)
    }

    /// The reward for reporting this agent's key, if the guardian set one aside.
    pub fn get_leak_reward(env: Env, agent: Address) -> Option<LeakReward> {
        env.storage()
            .persistent()
            .get(&DataKey::LeakRewardFor(agent))
    }

    pub fn shares_budget(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::SharesBudget)
            .unwrap_or(false)
    }

    pub fn agent_spend(
        env: Env,
        agent: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
        asset_symbol: Symbol,
    ) -> Result<i128, TreasuryError> {
        agent.require_auth();
        ensure_not_frozen(&env)?;
        if amount <= 0 {
            return Err(TreasuryError::InvalidAmount);
        }

        // Fail fast on an unregistered or spoofed symbol before touching the policy.
        let registered_symbol: Symbol = env
            .storage()
            .persistent()
            .get(&DataKey::TokenSymbol(token.clone()))
            .ok_or(TreasuryError::TokenNotRegistered)?;
        if registered_symbol != asset_symbol {
            return Err(TreasuryError::InvalidAssetSymbol);
        }

        let mut policy = live_policy(&env, &agent)?;
        let now = env.ledger().timestamp();

        let to_addr = to.address();
        let approved = take_approval(&env, &agent, &token, &to, amount);
        if !approved {
            policy = terms_for(&env, &agent, policy, &to)?;
        }

        // `charge_agent_limits` enforces velocity, the per-tx cap and the daily cap.
        let usd_e7 = price_spend_usd_e7(&env, &token, &asset_symbol, amount)?;
        if !approved {
            charge_agent_limits(&env, &agent, &policy, usd_e7, now)?;
            charge_shared_budget(&env, usd_e7)?;
        }
        debit_agent_hot(&env, &token, amount)?;
        bump_instance_ttl(&env);

        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);

        AgentSpendEvent {
            agent,
            token,
            to_addr,
            to_muxed_id: to.id(),
            amount,
            usd_e7,
        }
        .publish(&env);

        Ok(usd_e7)
    }

    pub fn pq_withdraw(
        env: Env,
        to: MuxedAddress,
        token: Address,
        bucket: Bucket,
        amount: i128,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        owner::withdraw(&env, to, token, bucket, amount, nonce, &pq_sig)
    }

    pub fn pq_activate_lockdown(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"LOCKDOWN_ON"));
        owner::verify_and_advance_pq_nonce(&env, b"lockdown", nonce, &payload_hash, &pq_sig)?;
        env.storage().instance().set(&DataKey::LockedDown, &true);
        cancel_pending(&env);
        LockdownChangedEvent {
            locked_down: true,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pq_lift_lockdown(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        let payload_hash = hash_bytes(&env, &Bytes::from_slice(&env, b"LOCKDOWN_OFF"));
        owner::verify_and_advance_pq_nonce(&env, b"unlock", nonce, &payload_hash, &pq_sig)?;
        env.storage().instance().set(&DataKey::LockedDown, &false);
        LockdownChangedEvent {
            locked_down: false,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn pq_rotate_guardian(
        env: Env,
        new_guardian: PqKeyCommitment,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        owner::rotate_guardian(&env, new_guardian, nonce, &pq_sig)
    }

    pub fn pq_detach_from_fleet(
        env: Env,
        pinned_wasm_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), TreasuryError> {
        owner::detach_from_fleet(&env, pinned_wasm_hash, nonce, &pq_sig)
    }

    pub fn is_lockdown_image(_env: Env) -> bool {
        false
    }

    pub fn get_state(env: Env) -> TreasuryState {
        TreasuryState {
            guardian: env.storage().instance().get(&DataKey::Guardian).unwrap(),
            pq_nonce: env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0),
            price_guard: env.storage().instance().get(&DataKey::PriceGuard).unwrap(),
            fleet_manager: env
                .storage()
                .instance()
                .get(&DataKey::FleetManager)
                .unwrap_or(None),
            locked_down: env
                .storage()
                .instance()
                .get(&DataKey::LockedDown)
                .unwrap_or(false),
            tax_unlock_timestamp: env
                .storage()
                .instance()
                .get(&DataKey::TaxUnlockTimestamp)
                .unwrap_or(0),
            default_split: env
                .storage()
                .instance()
                .get(&DataKey::DefaultSplit)
                .unwrap(),
        }
    }

    pub fn get_guardian(env: Env) -> PqKeyCommitment {
        env.storage().instance().get(&DataKey::Guardian).unwrap()
    }

    pub fn get_nonce(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::PqNonce).unwrap_or(0)
    }

    /// Address allowed to call `reconcile_direct_muxed_deposit`, if the guardian set one.
    pub fn get_reconciler(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Reconciler)
    }

    pub fn get_bucket_balances(env: Env, token: Address) -> BucketBalances {
        bucket_balances(&env, &token)
    }

    pub fn get_subaccount_total(env: Env, muxed_id: u64, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::SubAccountTotal(muxed_id, token))
            .unwrap_or(0)
    }

    pub fn get_agent_policy(env: Env, agent: Address) -> Option<AgentPolicy> {
        env.storage()
            .persistent()
            .get(&DataKey::AgentPolicyKey(agent))
    }

    /// Oracle symbol registered for `token` via `pq_register_token`, if any.
    pub fn get_token_symbol(env: Env, token: Address) -> Option<Symbol> {
        env.storage().persistent().get(&DataKey::TokenSymbol(token))
    }

    /// Decimals the vault counts `token` with, if it is registered.
    pub fn get_token_decimals(env: Env, token: Address) -> Option<u32> {
        let storage = env.storage().persistent();
        if !storage.has(&DataKey::TokenSymbol(token.clone())) {
            return None;
        }
        Some(
            storage
                .get(&DataKey::TokenDecimals(token))
                .unwrap_or(STELLAR_DECIMALS),
        )
    }

    /// Sub-accounts of `payee` this agent may pay; empty when only the plain address is allowed.
    pub fn get_payee_ids(env: Env, agent: Address, payee: Address) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::PayeeIds(agent, payee))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Until when the guardian's approval of exactly this payment is good, if there is one.
    pub fn get_payment_approval(
        env: Env,
        agent: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
    ) -> Option<u64> {
        let key = DataKey::ApprovedPayment(payment_hash(&env, &agent, &token, &to, amount));
        open_approval(&env, &key)
    }

    /// USD (e7) that `agent` spent in the last 24 hours and that still counts against its cap.
    pub fn get_agent_daily_spend(env: Env, agent: Address) -> i128 {
        env.storage()
            .persistent()
            .get::<DataKey, SpendWindow>(&DataKey::AgentSpendWindow(agent))
            .map_or(0, |window| {
                spent_in_window(&window, env.ledger().timestamp())
            })
    }

    /// True while no agent can spend from this vault: frozen by its own guardian or by its fleet.
    pub fn is_frozen(env: Env) -> bool {
        ensure_not_frozen(&env).is_err()
    }
}

#[contractimpl]
impl CustomAccountInterface for ParsecTreasury {
    /// Three kinds of signature reach this vault:
    /// - a map (`PqSignaturePayload`): the ML-DSA guardian;
    /// - a list with one `KeySignature`: an agent's own Ed25519 key, in the format of an ordinary
    ///   Stellar account, so any Stellar client can pay from the vault;
    /// - void: CAP-71 delegates.
    type Signature = Val;
    type Error = TreasuryError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Val,
        auth_contexts: Vec<Context>,
    ) -> Result<(), TreasuryError> {
        if let Some(answer) =
            owner::check_owner_auth(&env, &signature_payload, &signatures, &auth_contexts)
        {
            return answer;
        }

        // An agent's own key: the same scope, freeze, allowlist and USD limits as a CAP-71 delegate,
        // for an agent whose guardian-signed policy allows its key to sign directly.
        if let Ok(keys) = Vec::<KeySignature>::try_from_val(&env, &signatures) {
            if keys.len() != 1 {
                return Err(TreasuryError::DelegateNotAuthorized);
            }
            let key = keys.get_unchecked(0);
            let payload = Bytes::from_array(&env, &signature_payload.to_array());
            env.crypto()
                .ed25519_verify(&key.public_key, &payload, &key.signature);
            return authorize_agent_key(&env, &auth_contexts, key.public_key);
        }

        // Delegated CAP-71 path (see `authorize_delegated_contexts`). The delegated signers are
        // read only after the scope and lockdown checks pass.
        let spends = check_delegated_scope(&env, &auth_contexts)?;
        let delegates = env.custom_account().get_delegated_signers();
        enforce_delegate_limits(&env, &spends, &delegates)?;
        for delegate in delegates.iter() {
            env.custom_account().delegate_auth(&delegate);
        }
        Ok(())
    }
}
