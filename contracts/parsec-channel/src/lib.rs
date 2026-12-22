#![no_std]

use parsec_types::{
    build_pq_action_message, bump_instance_ttl, bump_persistent_ttl, hash_bytes,
    verify_pq_commitment_and_sig, Asset, PqKeyCommitment, PqSignaturePayload, PriceGuardClient,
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
    Closing = 1,
    Closed = 2,
    Frozen = 3,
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
    pub usd_e7: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChannelFrozenEvent {
    #[topic]
    pub channel_id: u64,
    pub reclaimed: i128,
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
    WaitPeriodNotElapsed = 12,
    InvalidNonce = 13,
    PqAuthFailed = 14,
    UnauthorizedFunder = 15,
    ArithmeticOverflow = 16,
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

fn settle_internal(
    env: &Env,
    ch: &mut ChannelState,
    cumulative_amount: i128,
    seq: u64,
    ed25519_sig: &BytesN<64>,
) -> Result<i128, ChannelError> {
    if ch.status == ChannelStatus::Closed || ch.status == ChannelStatus::Frozen {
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

    let usd_e7 = PriceGuardClient::new(env, &ch.price_guard)
        .try_convert_to_usd_e7(&Asset::Other(ch.asset_symbol.clone()), &cumulative_amount)
        .map_err(|_| ChannelError::OracleCheckFailed)?
        .map_err(|_| ChannelError::OracleCheckFailed)?;
    if usd_e7 > ch.max_usd_cap_e7 {
        return Err(ChannelError::UsdCapExceeded);
    }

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
        usd_e7,
    }
    .publish(env);

    Ok(delta)
}

#[contractimpl]
impl ParsecChannel {
    #[allow(clippy::too_many_arguments)]
    pub fn open_channel(
        env: Env,
        funder: Address,
        recipient_muxed: MuxedAddress,
        token: Address,
        commitment_ed25519_pk: BytesN<32>,
        pq_guardian: PqKeyCommitment,
        max_usd_cap_e7: i128,
        price_guard: Address,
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
        let mut ch: ChannelState = env
            .storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
            .ok_or(ChannelError::ChannelNotFound)?;
        if ch.funder != funder {
            return Err(ChannelError::UnauthorizedFunder);
        }
        if ch.status != ChannelStatus::Open {
            return Err(ChannelError::ChannelNotOpen);
        }

        token::Client::new(&env, &ch.token).transfer(
            &funder,
            env.current_contract_address(),
            &amount,
        );
        ch.deposit = ch
            .deposit
            .checked_add(amount)
            .ok_or(ChannelError::ArithmeticOverflow)?;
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
        let mut ch: ChannelState = env
            .storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
            .ok_or(ChannelError::ChannelNotFound)?;
        let delta = settle_internal(&env, &mut ch, cumulative_amount, seq, &ed25519_sig)?;
        save_channel(&env, &ch);
        Ok(delta)
    }

    /// Settles the final voucher, closes the channel and refunds the remainder to the funder.
    ///
    /// Only the channel recipient may close this way: a voucher observed in transit (or in a
    /// mempool) cannot be used by a third party to end an active stream early. The funder's
    /// unilateral path is `start_close` + `refund` after `wait_ledgers`.
    pub fn close_with_voucher(
        env: Env,
        channel_id: u64,
        cumulative_amount: i128,
        seq: u64,
        ed25519_sig: BytesN<64>,
    ) -> Result<i128, ChannelError> {
        let mut ch: ChannelState = env
            .storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
            .ok_or(ChannelError::ChannelNotFound)?;
        ch.recipient_addr.require_auth();
        let delta = settle_internal(&env, &mut ch, cumulative_amount, seq, &ed25519_sig)?;
        ch.status = ChannelStatus::Closed;
        let remainder = ch
            .deposit
            .checked_sub(ch.settled_amount)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        if remainder > 0 {
            token::Client::new(&env, &ch.token).transfer(
                &env.current_contract_address(),
                &ch.funder,
                &remainder,
            );
        }
        save_channel(&env, &ch);
        Ok(delta)
    }

    pub fn start_close(env: Env, channel_id: u64) -> Result<u32, ChannelError> {
        let mut ch: ChannelState = env
            .storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
            .ok_or(ChannelError::ChannelNotFound)?;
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

    pub fn refund(env: Env, channel_id: u64) -> Result<i128, ChannelError> {
        let mut ch: ChannelState = env
            .storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
            .ok_or(ChannelError::ChannelNotFound)?;
        ch.funder.require_auth();
        if ch.status != ChannelStatus::Closing {
            return Err(ChannelError::CloseNotStarted);
        }
        if env.ledger().sequence() < ch.close_deadline_ledger {
            return Err(ChannelError::WaitPeriodNotElapsed);
        }
        ch.status = ChannelStatus::Closed;
        let remainder = ch
            .deposit
            .checked_sub(ch.settled_amount)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        if remainder > 0 {
            token::Client::new(&env, &ch.token).transfer(
                &env.current_contract_address(),
                &ch.funder,
                &remainder,
            );
        }
        save_channel(&env, &ch);
        Ok(remainder)
    }

    pub fn pq_freeze_and_reclaim(
        env: Env,
        channel_id: u64,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<i128, ChannelError> {
        let mut ch: ChannelState = env
            .storage()
            .persistent()
            .get(&DataKey::Channel(channel_id))
            .ok_or(ChannelError::ChannelNotFound)?;
        if ch.status == ChannelStatus::Closed || ch.status == ChannelStatus::Frozen {
            return Err(ChannelError::ChannelFrozenOrClosed);
        }
        if nonce != ch.pq_nonce {
            return Err(ChannelError::InvalidNonce);
        }

        let raw = Bytes::from_array(&env, &channel_id.to_be_bytes());
        let payload_hash = hash_bytes(&env, &raw);
        let msg = build_pq_action_message(
            &env,
            &env.current_contract_address(),
            &Bytes::from_slice(&env, b"freeze_chan"),
            nonce,
            &payload_hash,
        );
        verify_pq_commitment_and_sig(&env, &ch.pq_guardian, &msg, &pq_sig)
            .map_err(|_| ChannelError::PqAuthFailed)?;

        ch.pq_nonce = ch
            .pq_nonce
            .checked_add(1)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        ch.status = ChannelStatus::Frozen;

        let reclaimed = ch
            .deposit
            .checked_sub(ch.settled_amount)
            .ok_or(ChannelError::ArithmeticOverflow)?;
        if reclaimed > 0 {
            token::Client::new(&env, &ch.token).transfer(
                &env.current_contract_address(),
                &ch.funder,
                &reclaimed,
            );
        }
        save_channel(&env, &ch);

        ChannelFrozenEvent {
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
