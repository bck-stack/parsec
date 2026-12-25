#![no_std]

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes,
    to_stellar_decimals, verify_pq_commitment_and_sig, Asset, PqKeyCommitment, PqSignaturePayload,
    PriceGuardClient, MAX_TOKEN_DECIMALS, STELLAR_DECIMALS,
};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Bytes,
    BytesN, Env, MuxedAddress, Symbol,
};

const VOUCHER_DOMAIN: &[u8] = b"parsec:mpp:v1";

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ChannelStatus {
    Open = 0,
    /// Unilateral close in progress (`start_close` or `pq_freeze_channel`). The recipient can
    /// still settle any valid voucher until `close_deadline_ledger`; only then can the funder
    /// (`refund`) or the guardian (`pq_reclaim_after_wait`) return the unspent remainder.
    Closing = 1,
    Closed = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelState {
    pub channel_id: u64,
    pub funder: Address,
    pub recipient_addr: Address,
    pub recipient_muxed_id: Option<u64>,
    pub recipient_muxed: MuxedAddress,
    pub token: Address,
    pub commitment_ed25519_pk: BytesN<32>,
    pub pq_guardian: PqKeyCommitment,
    pub max_usd_cap_e7: i128,
    pub price_guard: Address,
    pub asset_symbol: Symbol,
    pub deposit: i128,
    pub settled_amount: i128,
    pub last_seq: u64,
    pub wait_ledgers: u32,
    pub close_deadline_ledger: u32,
    pub pq_nonce: u64,
    pub status: ChannelStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    NextChannelId,
    Channel(u64),
    /// ML-DSA guardian commitment allowed to register token symbols (instance storage).
    Guardian,
    /// Monotonic nonce of guardian-signed registry actions (instance storage).
    RegistryNonce,
    /// The only price guard `open_channel` and `top_up` consult (instance storage).
    PriceGuard,
    /// Guardian-registered oracle symbol for a token contract (persistent storage).
    TokenSymbol(Address),
    /// Decimals of a registered token, stored only when they are not 7.
    TokenDecimals(Address),
}

/// Deploy-time configuration returned by `get_config`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelConfig {
    pub guardian: PqKeyCommitment,
    pub price_guard: Address,
    pub registry_nonce: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelOpenedEvent {
    #[topic]
    pub channel_id: u64,
    pub funder: Address,
    pub recipient_addr: Address,
    pub recipient_muxed_id: Option<u64>,
    pub deposit: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VoucherSettledEvent {
    #[topic]
    pub channel_id: u64,
    pub seq: u64,
    pub delta: i128,
    pub cumulative_amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelFrozenEvent {
    #[topic]
    pub channel_id: u64,
    pub close_deadline_ledger: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelReclaimedEvent {
    #[topic]
    pub channel_id: u64,
    pub reclaimed: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenRegisteredEvent {
    #[topic]
    pub token: Address,
    pub asset_symbol: Symbol,
    pub nonce: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ChannelError {
    InvalidAmount = 1,
    InvalidConfig = 2,
    ChannelNotFound = 3,
    ChannelNotOpen = 4,
    ChannelFrozenOrClosed = 5,
    InvalidSequence = 6,
    InvalidCumulativeAmount = 7,
    InsufficientDeposit = 8,
    OracleCheckFailed = 9,
    UsdCapExceeded = 10,
    CloseNotStarted = 11,
    CloseWindowNotElapsed = 12,
    InvalidNonce = 13,
    PqAuthFailed = 14,
    UnauthorizedFunder = 15,
    ArithmeticOverflow = 16,
    /// The token has no guardian-registered oracle symbol, so its deposit cannot be priced.
    TokenNotRegistered = 17,
    /// The caller-supplied `asset_symbol` differs from the symbol registered for the token.
    InvalidAssetSymbol = 18,
    /// The token does not say how many decimals it has, or has more than 30.
    TokenDecimalsUnsupported = 19,
}

#[contract]
pub struct ParsecChannel;

fn build_voucher_bytes(
    env: &Env,
    contract_id: &Address,
    channel_id: u64,
    cumulative_amount: i128,
    seq: u64,
) -> Bytes {
    use soroban_sdk::xdr::ToXdr;
    let mut msg = Bytes::from_slice(env, VOUCHER_DOMAIN);
    let net_id: BytesN<32> = env.ledger().network_id();
    msg.append(&Bytes::from_array(env, &net_id.to_array()));
    msg.append(&contract_id.clone().to_xdr(env));
    msg.append(&Bytes::from_array(env, &channel_id.to_be_bytes()));
    msg.append(&Bytes::from_array(env, &cumulative_amount.to_be_bytes()));
    msg.append(&Bytes::from_array(env, &seq.to_be_bytes()));
    msg
}

fn recipient_muxed_address(ch: &ChannelState) -> MuxedAddress {
    ch.recipient_muxed.clone()
}

/// Persists a channel and keeps both the channel entry and the contract instance alive.
fn save_channel(env: &Env, ch: &ChannelState) {
    let key = DataKey::Channel(ch.channel_id);
    env.storage().persistent().set(&key, ch);
    bump_persistent_ttl(env, &key);
    bump_instance_ttl(env);
}

fn load_channel(env: &Env, channel_id: u64) -> Result<ChannelState, ChannelError> {
    env.storage()
        .persistent()
        .get(&DataKey::Channel(channel_id))
        .ok_or(ChannelError::ChannelNotFound)
}

fn configured_price_guard(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::PriceGuard).unwrap()
}

/// Checks that `asset_symbol` is the symbol the guardian registered for `token`.
fn check_registered_symbol(
    env: &Env,
    token: &Address,
    asset_symbol: &Symbol,
) -> Result<(), ChannelError> {
    let key = DataKey::TokenSymbol(token.clone());
    let registered: Symbol = env
        .storage()
        .persistent()
        .get(&key)
        .ok_or(ChannelError::TokenNotRegistered)?;
    if &registered != asset_symbol {
        return Err(ChannelError::InvalidAssetSymbol);
    }
    bump_persistent_ttl(env, &key);
    Ok(())
}

/// Enforces the USD cap on the total locked deposit at the moment the funder locks funds.
///
/// The token must have a guardian-registered symbol equal to `asset_symbol`, and the price comes
/// from the deploy-time price guard only, so a funder can neither supply a fake oracle nor price
/// one asset as another. The cap is checked only at `open_channel` and `top_up`. Settlement
/// never calls the oracle, so a stale feed or a price swing after delivery cannot block a
/// recipient from settling a voucher the funder's key already signed.
fn check_deposit_usd_cap(
    env: &Env,
    token: &Address,
    asset_symbol: &Symbol,
    deposit: i128,
    max_usd_cap_e7: i128,
) -> Result<(), ChannelError> {
    check_registered_symbol(env, token, asset_symbol)?;
    let decimals_key = DataKey::TokenDecimals(token.clone());
    let decimals = match env.storage().persistent().get(&decimals_key) {
        Some(decimals) => {
            bump_persistent_ttl(env, &decimals_key);
            decimals
        }
        None => STELLAR_DECIMALS,
    };
    let deposit_e7 =
        to_stellar_decimals(deposit, decimals).ok_or(ChannelError::ArithmeticOverflow)?;
    let price_guard = configured_price_guard(env);
    let usd_e7 = PriceGuardClient::new(env, &price_guard)
        .try_convert_to_usd_e7(&Asset::Other(asset_symbol.clone()), &deposit_e7)
        .map_err(|_| ChannelError::OracleCheckFailed)?
        .map_err(|_| ChannelError::OracleCheckFailed)?;
    if usd_e7 > max_usd_cap_e7 {
        return Err(ChannelError::UsdCapExceeded);
    }
    Ok(())
}

/// Returns `deposit - settled_amount` to the funder and marks the channel `Closed`.
fn pay_remainder_and_close(env: &Env, ch: &mut ChannelState) -> Result<i128, ChannelError> {
    ch.status = ChannelStatus::Closed;
    let remainder = ch
        .deposit
        .checked_sub(ch.settled_amount)
        .ok_or(ChannelError::ArithmeticOverflow)?;
    if remainder > 0 {
        token::Client::new(env, &ch.token).transfer(
            &env.current_contract_address(),
            &ch.funder,
            &remainder,
        );
    }
    Ok(remainder)
}

fn verify_guardian(
    env: &Env,
    ch: &ChannelState,
    action: &[u8],
    nonce: u64,
    pq_sig: &PqSignaturePayload,
) -> Result<(), ChannelError> {
    if nonce != ch.pq_nonce {
        return Err(ChannelError::InvalidNonce);
    }
    let raw = Bytes::from_array(env, &ch.channel_id.to_be_bytes());
    let payload_hash = hash_bytes(env, &raw);
    let msg = build_pq_action_message(
        env,
        &env.current_contract_address(),
        &Bytes::from_slice(env, action),
        nonce,
        &payload_hash,
    );
    verify_pq_commitment_and_sig(env, &ch.pq_guardian, &msg, pq_sig)
        .map_err(|_| ChannelError::PqAuthFailed)
}

/// Settles a voucher. Checks only channel status, the Ed25519 signature, a strictly increasing
/// `seq` and `settled_amount < cumulative_amount <= deposit`. Allowed while `Open` and during
/// the whole `Closing` window, so neither the funder nor the guardian can outrun a recipient
/// that holds a valid voucher.
fn settle_internal(
    env: &Env,
    ch: &mut ChannelState,
    cumulative_amount: i128,
    seq: u64,
    ed25519_sig: &BytesN<64>,
) -> Result<i128, ChannelError> {
    if ch.status == ChannelStatus::Closed {
        return Err(ChannelError::ChannelFrozenOrClosed);
    }
    if seq <= ch.last_seq {
        return Err(ChannelError::InvalidSequence);
    }
    if cumulative_amount <= ch.settled_amount {
        return Err(ChannelError::InvalidCumulativeAmount);
    }
    if cumulative_amount > ch.deposit {
        return Err(ChannelError::InsufficientDeposit);
    }

    let msg = build_voucher_bytes(
        env,
        &env.current_contract_address(),
        ch.channel_id,
        cumulative_amount,
        seq,
    );
    env.crypto()
        .ed25519_verify(&ch.commitment_ed25519_pk, &msg, ed25519_sig);

    let delta = cumulative_amount
        .checked_sub(ch.settled_amount)
        .ok_or(ChannelError::ArithmeticOverflow)?;
    ch.settled_amount = cumulative_amount;
    ch.last_seq = seq;

    let rcpt = recipient_muxed_address(ch);
    token::Client::new(env, &ch.token).transfer(&env.current_contract_address(), &rcpt, &delta);

    VoucherSettledEvent {
        channel_id: ch.channel_id,
        seq,
        delta,
        cumulative_amount,
    }
    .publish(env);

    Ok(delta)
}

#[contractimpl]
impl ParsecChannel {
    /// Stores the ML-DSA guardian of the token registry and the only price guard used for the
    /// deposit USD cap. The guardian can be the vault custody guardian commitment, so binding a
    /// token to an oracle feed has the same post-quantum protection as `pq_register_token` on
    /// `parsec-treasury`.
    pub fn __constructor(env: Env, guardian: PqKeyCommitment, price_guard: Address) {
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        env.storage().instance().set(&DataKey::RegistryNonce, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::PriceGuard, &price_guard);
        bump_instance_ttl(&env);
    }

    /// Guardian-signed (ML-DSA, action `reg_token`) binding of a token contract to its oracle
    /// symbol, for example the XLM SAC to `XLM`. The payload hash is
    /// `sha256(token.to_xdr() || asset_symbol.to_xdr())`, the same as `parsec-treasury`
    /// `pq_register_token`, and the message is bound to this contract and `RegistryNonce`.
    /// `open_channel` and `top_up` reject any token without a binding and any mismatched symbol.
    /// Re-registering a token overwrites its symbol.
    pub fn pq_register_token(
        env: Env,
        token: Address,
        asset_symbol: Symbol,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), ChannelError> {
        use soroban_sdk::xdr::ToXdr;
        let current: u64 = env
            .storage()
            .instance()
            .get(&DataKey::RegistryNonce)
            .unwrap_or(0);
        if nonce != current {
            return Err(ChannelError::InvalidNonce);
        }
        let mut raw = token.clone().to_xdr(&env);
        raw.append(&asset_symbol.clone().to_xdr(&env));
        let payload_hash = hash_bytes(&env, &raw);
        let msg = build_pq_action_message(
            &env,
            &env.current_contract_address(),
            &Bytes::from_slice(&env, b"reg_token"),
            nonce,
            &payload_hash,
        );
        let guardian: PqKeyCommitment = env.storage().instance().get(&DataKey::Guardian).unwrap();
        verify_pq_commitment_and_sig(&env, &guardian, &msg, &pq_sig)
            .map_err(|_| ChannelError::PqAuthFailed)?;

        let next = current
            .checked_add(1)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        env.storage().instance().set(&DataKey::RegistryNonce, &next);
        // Asked once, here, so the cap means dollars for a token with 6 or 18 decimals too.
        let decimals = match token::Client::new(&env, &token).try_decimals() {
            Ok(Ok(d)) if d <= MAX_TOKEN_DECIMALS => d,
            _ => return Err(ChannelError::TokenDecimalsUnsupported),
        };
        let decimals_key = DataKey::TokenDecimals(token.clone());
        if decimals == STELLAR_DECIMALS {
            env.storage().persistent().remove(&decimals_key);
        } else {
            env.storage().persistent().set(&decimals_key, &decimals);
            bump_persistent_ttl(&env, &decimals_key);
        }
        let key = DataKey::TokenSymbol(token.clone());
        env.storage().persistent().set(&key, &asset_symbol);
        bump_persistent_ttl(&env, &key);
        bump_instance_ttl(&env);
        TokenRegisteredEvent {
            token,
            asset_symbol,
            nonce,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_config(env: Env) -> ChannelConfig {
        ChannelConfig {
            guardian: env.storage().instance().get(&DataKey::Guardian).unwrap(),
            price_guard: configured_price_guard(&env),
            registry_nonce: env
                .storage()
                .instance()
                .get(&DataKey::RegistryNonce)
                .unwrap_or(0),
        }
    }
    pub fn get_token_symbol(env: Env, token: Address) -> Option<Symbol> {
        env.storage().persistent().get(&DataKey::TokenSymbol(token))
    }

    /// Opens a channel. The deposit is priced with the deploy-time price guard and the
    /// guardian-registered symbol for `token`; `asset_symbol` must match that registration.
    #[allow(clippy::too_many_arguments)]
    pub fn open_channel(
        env: Env,
        funder: Address,
        recipient_muxed: MuxedAddress,
        token: Address,
        commitment_ed25519_pk: BytesN<32>,
        pq_guardian: PqKeyCommitment,
        max_usd_cap_e7: i128,
        asset_symbol: Symbol,
        deposit: i128,
        wait_ledgers: u32,
    ) -> Result<u64, ChannelError> {
        funder.require_auth();
        if deposit <= 0 || max_usd_cap_e7 <= 0 {
            return Err(ChannelError::InvalidAmount);
        }
        if wait_ledgers == 0 {
            return Err(ChannelError::InvalidConfig);
        }
        check_deposit_usd_cap(&env, &token, &asset_symbol, deposit, max_usd_cap_e7)?;
        let price_guard = configured_price_guard(&env);

        token::Client::new(&env, &token).transfer(
            &funder,
            env.current_contract_address(),
            &deposit,
        );

        let channel_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextChannelId)
            .unwrap_or(1);
        let next_id = channel_id
            .checked_add(1)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        env.storage()
            .instance()
            .set(&DataKey::NextChannelId, &next_id);

        let recipient_addr = recipient_muxed.address();
        let recipient_muxed_id = recipient_muxed.id();

        let state = ChannelState {
            channel_id,
            funder: funder.clone(),
            recipient_addr: recipient_addr.clone(),
            recipient_muxed_id,
            recipient_muxed,
            token,
            commitment_ed25519_pk,
            pq_guardian,
            max_usd_cap_e7,
            price_guard,
            asset_symbol,
            deposit,
            settled_amount: 0,
            last_seq: 0,
            wait_ledgers,
            close_deadline_ledger: 0,
            pq_nonce: 0,
            status: ChannelStatus::Open,
        };
        save_channel(&env, &state);

        ChannelOpenedEvent {
            channel_id,
            funder,
            recipient_addr,
            recipient_muxed_id,
            deposit,
        }
        .publish(&env);

        Ok(channel_id)
    }

    pub fn top_up(
        env: Env,
        channel_id: u64,
        funder: Address,
        amount: i128,
    ) -> Result<(), ChannelError> {
        funder.require_auth();
        if amount <= 0 {
            return Err(ChannelError::InvalidAmount);
        }
        let mut ch = load_channel(&env, channel_id)?;

        if ch.funder != funder {
            return Err(ChannelError::UnauthorizedFunder);
        }
        if ch.status != ChannelStatus::Open {
            return Err(ChannelError::ChannelNotOpen);
        }
        let new_deposit = ch
            .deposit
            .checked_add(amount)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        check_deposit_usd_cap(
            &env,
            &ch.token,
            &ch.asset_symbol,
            new_deposit,
            ch.max_usd_cap_e7,
        )?;

        token::Client::new(&env, &ch.token).transfer(
            &funder,
            env.current_contract_address(),
            &amount,
        );
        ch.deposit = new_deposit;
        save_channel(&env, &ch);
        Ok(())
    }

    pub fn prepare_voucher_message(
        env: Env,
        channel_id: u64,
        cumulative_amount: i128,
        seq: u64,
    ) -> Bytes {
        build_voucher_bytes(
            &env,
            &env.current_contract_address(),
            channel_id,
            cumulative_amount,
            seq,
        )
    }

    pub fn settle_voucher(
        env: Env,
        channel_id: u64,
        cumulative_amount: i128,
        seq: u64,
        ed25519_sig: BytesN<64>,
    ) -> Result<i128, ChannelError> {
        let mut ch = load_channel(&env, channel_id)?;

        let delta = settle_internal(&env, &mut ch, cumulative_amount, seq, &ed25519_sig)?;
        save_channel(&env, &ch);
        Ok(delta)
    }

    /// Settles the final voucher, closes the channel and refunds the remainder to the funder.
    ///
    /// Only the channel recipient may close this way: a voucher observed in transit (or in a
    /// mempool) cannot be used by a third party to end an active stream early. Works while
    /// `Open` and during the `Closing` window. The funder's unilateral path is `start_close` +
    /// `refund` after `wait_ledgers`; the guardian's is `pq_freeze_channel` +
    /// `pq_reclaim_after_wait`.
    pub fn close_with_voucher(
        env: Env,
        channel_id: u64,
        cumulative_amount: i128,
        seq: u64,
        ed25519_sig: BytesN<64>,
    ) -> Result<i128, ChannelError> {
        let mut ch = load_channel(&env, channel_id)?;
        ch.recipient_addr.require_auth();
        let delta = settle_internal(&env, &mut ch, cumulative_amount, seq, &ed25519_sig)?;
        pay_remainder_and_close(&env, &mut ch)?;
        save_channel(&env, &ch);
        Ok(delta)
    }

    pub fn start_close(env: Env, channel_id: u64) -> Result<u32, ChannelError> {
        let mut ch = load_channel(&env, channel_id)?;
        ch.funder.require_auth();
        if ch.status != ChannelStatus::Open {
            return Err(ChannelError::ChannelNotOpen);
        }
        let deadline = env
            .ledger()
            .sequence()
            .checked_add(ch.wait_ledgers)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        ch.status = ChannelStatus::Closing;
        ch.close_deadline_ledger = deadline;
        save_channel(&env, &ch);
        Ok(deadline)
    }

    /// Returns only the unspent remainder (`deposit - settled_amount`) to the funder once the
    /// `Closing` window (`wait_ledgers`) has elapsed.
    pub fn refund(env: Env, channel_id: u64) -> Result<i128, ChannelError> {
        let mut ch = load_channel(&env, channel_id)?;
        ch.funder.require_auth();
        if ch.status != ChannelStatus::Closing {
            return Err(ChannelError::CloseNotStarted);
        }
        if env.ledger().sequence() < ch.close_deadline_ledger {
            return Err(ChannelError::CloseWindowNotElapsed);
        }
        let remainder = pay_remainder_and_close(&env, &mut ch)?;
        save_channel(&env, &ch);
        Ok(remainder)
    }

    /// Guardian (ML-DSA, action `ch_freeze`) moves an `Open` channel to `Closing` with
    /// `close_deadline_ledger = now + wait_ledgers`. No funds move: the recipient can still
    /// settle or close with any valid voucher during the window, so a freeze never takes
    /// tokens the recipient already earned. Returns the deadline ledger.
    pub fn pq_freeze_channel(
        env: Env,
        channel_id: u64,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<u32, ChannelError> {
        let mut ch = load_channel(&env, channel_id)?;
        if ch.status == ChannelStatus::Closed {
            return Err(ChannelError::ChannelFrozenOrClosed);
        }
        if ch.status != ChannelStatus::Open {
            return Err(ChannelError::ChannelNotOpen);
        }
        verify_guardian(&env, &ch, b"ch_freeze", nonce, &pq_sig)?;

        ch.pq_nonce = ch
            .pq_nonce
            .checked_add(1)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        let deadline = env.ledger().sequence().saturating_add(ch.wait_ledgers);
        ch.status = ChannelStatus::Closing;
        ch.close_deadline_ledger = deadline;
        save_channel(&env, &ch);

        ChannelFrozenEvent {
            channel_id,
            close_deadline_ledger: deadline,
        }
        .publish(&env);

        Ok(deadline)
    }

    /// Guardian (ML-DSA, action `ch_reclaim`) returns only the unspent remainder
    /// (`deposit - settled_amount`) to the funder after the `Closing` window has elapsed, and
    /// marks the channel `Closed`. The funds always go to the recorded funder.
    pub fn pq_reclaim_after_wait(
        env: Env,
        channel_id: u64,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<i128, ChannelError> {
        let mut ch = load_channel(&env, channel_id)?;
        if ch.status == ChannelStatus::Closed {
            return Err(ChannelError::ChannelFrozenOrClosed);
        }
        if ch.status != ChannelStatus::Closing {
            return Err(ChannelError::CloseNotStarted);
        }
        if env.ledger().sequence() < ch.close_deadline_ledger {
            return Err(ChannelError::CloseWindowNotElapsed);
        }
        verify_guardian(&env, &ch, b"ch_reclaim", nonce, &pq_sig)?;

        ch.pq_nonce = ch
            .pq_nonce
            .checked_add(1)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        let reclaimed = pay_remainder_and_close(&env, &mut ch)?;
        save_channel(&env, &ch);

        ChannelReclaimedEvent {
            channel_id,
            reclaimed,
        }
        .publish(&env);

        Ok(reclaimed)
    }
    pub fn get_channel(env: Env, channel_id: u64) -> Option<ChannelState> {
        env.storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
    }

    pub fn get_channel_count(env: Env) -> u64 {
        let next: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextChannelId)
            .unwrap_or(1);
        next.saturating_sub(1)
    }
}
