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
