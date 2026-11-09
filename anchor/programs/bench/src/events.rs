use anchor_lang::prelude::*;

use crate::PASSKEY_LEN;

#[event]
pub struct PasskeyOriginSet {
    pub origin: Vec<u8>,
}

#[event]
pub struct PullKeyRegistered {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
}

#[event]
pub struct PullKeyAdded {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
    pub counter: u64,
}

#[event]
pub struct PullKeyRemoved {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
    pub counter: u64,
}

/// Bench emails the owner when one starts (`connections-and-approvals.md`, Wallet authority).
#[event]
pub struct PullKeyRecoveryStarted {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
    pub takes_effect_at: i64,
    pub counter: u64,
}

#[event]
pub struct PullKeyRecoveryCancelled {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
    pub counter: u64,
}

/// A recovery's 7 days passed and its key replaced the old ones.
#[event]
pub struct PullKeyRecoveryCompleted {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
}

#[event]
pub struct BenchPayerSet {
    pub bench_payer: Pubkey,
}

/// A member's token was created and its trusted sale opened.
#[event]
pub struct TokenCreated {
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub number: u32,
}

#[event]
pub struct ApprovalSignerSet {
    pub approval_signer: Pubkey,
}

/// A connection deposited into a trusted sale.
#[event]
pub struct Deposited {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub amount: u64,
    /// The depositor's ticket afterwards.
    pub ticket_amount: u64,
    /// The trusted sale's total afterwards.
    pub presale_total: u64,
}

/// A depositor took their whole deposit back.
#[event]
pub struct Withdrawn {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub amount: u64,
    /// The trusted sale's total afterwards.
    pub presale_total: u64,
    /// Whether the ticket closed (its last approval had expired).
    pub ticket_closed: bool,
}

/// An empty ticket whose last approval had expired was closed.
#[event]
pub struct TicketClosed {
    pub mint: Pubkey,
    pub depositor: Pubkey,
}

/// A closed trusted sale launched: the pool exists and the token trades.
#[event]
pub struct Launched {
    pub mint: Pubkey,
    pub pool: Pubkey,
    pub position: Pubkey,
    /// Lamports the presale swap spent (the frozen trusted sale).
    pub presale_total: u64,
    /// Tokens it bought, for the depositors.
    pub tokens_bought: u64,
    /// Liquidity of the launch position, and the slice of it locked for good.
    pub liquidity: u128,
    pub anchor_liquidity: u128,
}
