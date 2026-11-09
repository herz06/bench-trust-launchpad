use anchor_lang::prelude::*;

use crate::error::BenchError;
use crate::{MAX_PULL_KEYS, PASSKEY_LEN, RECOVERY_DELAY};

/// An owner's pull keys: the passkeys (compressed P-256 public keys) that can
/// approve a pull of their liquidity, one account per owner wallet
/// (`["pull_keys", wallet]`). Never empty once created.
#[account]
pub struct PullKeys {
    /// The owner's wallet (the member's Turnkey wallet).
    pub owner: Pubkey,
    /// Registered keys; the first `key_count` are in use, the rest are zero.
    pub keys: [[u8; PASSKEY_LEN]; MAX_PULL_KEYS],
    pub key_count: u8,
    /// Increases with every key change and every pull. Each passkey approval
    /// names its value, so an approval works only once.
    pub counter: u64,
    /// The replacement set by `start_pull_key_recovery`, while one is pending.
    pub recovery_key: [u8; PASSKEY_LEN],
    /// Unix time the pending recovery started; 0 when none is pending.
    pub recovery_started_at: i64,
    pub bump: u8,
}

impl PullKeys {
    /// 223 bytes.
    pub const SPACE: usize =
        8 + 32 + PASSKEY_LEN * MAX_PULL_KEYS + 1 + 8 + PASSKEY_LEN + 8 + 1;

    /// The registered keys.
    pub fn registered(&self) -> &[[u8; PASSKEY_LEN]] {
        &self.keys[..usize::from(self.key_count).min(MAX_PULL_KEYS)]
    }

    pub fn is_registered(&self, key: &[u8; PASSKEY_LEN]) -> bool {
        self.registered().iter().any(|k| k == key)
    }

    pub fn recovery_pending(&self) -> bool {
        self.recovery_started_at != 0
    }

    /// When the pending recovery replaces the keys.
    pub fn recovery_takes_effect_at(&self) -> i64 {
        self.recovery_started_at.saturating_add(RECOVERY_DELAY)
    }

    /// Applies a pending recovery whose 7 days have passed: the replacement
    /// becomes the only key. Every instruction that uses the keys calls this
    /// first, so nobody has to send a separate transaction to finish a
    /// recovery. Returns the new key if it applied one.
    pub fn settle(&mut self, now: i64) -> Option<[u8; PASSKEY_LEN]> {
        if !self.recovery_pending() || now < self.recovery_takes_effect_at() {
            return None;
        }
        let key = self.recovery_key;
        self.keys = [[0u8; PASSKEY_LEN]; MAX_PULL_KEYS];
        self.keys[0] = key;
        self.key_count = 1;
        self.recovery_key = [0u8; PASSKEY_LEN];
        self.recovery_started_at = 0;
        Some(key)
    }

    pub fn add(&mut self, key: [u8; PASSKEY_LEN]) -> Result<()> {
        require!(!self.is_registered(&key), BenchError::PullKeyAlreadyRegistered);
        let count = usize::from(self.key_count);
        require!(count < MAX_PULL_KEYS, BenchError::TooManyPullKeys);
        self.keys[count] = key;
        self.key_count += 1;
        Ok(())
    }

    /// Removes a key, keeping the others in order. The last key stays.
    pub fn remove(&mut self, key: &[u8; PASSKEY_LEN]) -> Result<()> {
        let count = usize::from(self.key_count).min(MAX_PULL_KEYS);
        let index = self.keys[..count]
            .iter()
            .position(|k| k == key)
            .ok_or(BenchError::PullKeyNotRegistered)?;
        require!(count > 1, BenchError::LastPullKey);
        for i in index..count - 1 {
            self.keys[i] = self.keys[i + 1];
        }
        self.keys[count - 1] = [0u8; PASSKEY_LEN];
        self.key_count -= 1;
        Ok(())
    }

    pub fn bump_counter(&mut self) -> Result<()> {
        self.counter = self.counter.checked_add(1).ok_or(BenchError::Overflow)?;
        Ok(())
    }
}

const _: () = assert!(PullKeys::SPACE == 223);
