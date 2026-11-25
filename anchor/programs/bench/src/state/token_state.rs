use anchor_lang::prelude::*;

use crate::{CLOSE_LAPSE, REOPEN_WAIT};

/// Where a token's trusted sale stands: `Open` from token creation on, `Closed`
/// by the owner's `close_sale`, `Live` once `dlmm_launch` has run.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SalePhase {
    /// The trusted sale takes deposits and withdrawals.
    Open,
    /// The owner closed the sale: the amount is frozen and the launch may run
    /// (`dlmm_create_pool`, then `dlmm_launch`).
    /// If it hasn't 7 days after `closed_at`, the close lapses and the sale
    /// counts as open again.
    Closed,
    /// Launched: the pool exists and the token trades. Final.
    Live,
}

/// A member's token, one per owner wallet (`["token_state", wallet]`).
/// Fixed-size fields only, so offsets stay stable for memcmp filters:
/// `owner` at 8, `mint` at 40, `number` at 72.
#[account]
pub struct TokenState {
    /// The owner's wallet (the member's Turnkey wallet). Never a signer at creation.
    pub owner: Pubkey,
    /// The token's mint: classic SPL Token, 6 decimals, fixed supply.
    pub mint: Pubkey,
    /// The token number from sign-up; the name is `TT <number>`.
    pub number: u32,
    pub phase: SalePhase,
    /// Unix time the token was created (its trusted sale opened).
    pub created_at: i64,
    pub bump: u8,
    /// Bump of the token vault `["token_vault", mint]`, which holds the supply.
    pub token_vault_bump: u8,
    /// Bump of the trusted-sale SOL vault `["sale_vault", mint]`.
    pub sale_vault_bump: u8,
    /// Lamports deposited into the trusted sale and not taken back: the sum
    /// of the tickets. The vault also holds its rent and any SOL sent to it
    /// directly, neither of which counts.
    pub presale_total: u64,
    /// Tickets holding more than 0.
    pub depositors: u32,
    /// Unix time of the owner's `close_sale`; 0 while the sale is open. A token
    /// state from before this field existed reads as 0.
    pub closed_at: i64,
    /// Unix time a lapsed close reopened the sale: its `closed_at` plus
    /// `CLOSE_LAPSE`, 0 if it never did. The owner can't close again until
    /// `REOPEN_WAIT` after it. Taken from `reserved` (step 10), so a token
    /// state from before reads as 0.
    pub reopened_at: i64,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 36],
}

impl TokenState {
    /// 152 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 4 + 1 + 8 + 1 + 1 + 1 + 8 + 4 + 8 + 8 + 36;
    /// Offset of `mint`, for memcmp filters (mint → token state).
    pub const MINT_OFFSET: usize = 40;

    /// Whether the owner's close has lapsed by `now`: the sale is `Closed` and
    /// the token hasn't launched `CLOSE_LAPSE` (7 days) after `closed_at`.
    pub fn close_lapsed(&self, now: i64) -> bool {
        self.phase == SalePhase::Closed && now >= self.closed_at.saturating_add(CLOSE_LAPSE)
    }

    /// Reopens a sale whose close has lapsed: depositors can withdraw again,
    /// connections can deposit, and the owner can close again from
    /// `REOPEN_WAIT` after the lapse. Every instruction that needs an open
    /// sale calls this first, so nobody has to send a transaction to reopen
    /// it. Returns whether it reopened.
    pub fn settle_lapse(&mut self, now: i64) -> bool {
        if !self.close_lapsed(now) {
            return false;
        }
        self.phase = SalePhase::Open;
        // When it lapsed, not when this runs: the wait counts from the lapse.
        self.reopened_at = self.closed_at.saturating_add(CLOSE_LAPSE);
        self.closed_at = 0;
        true
    }

    /// Whether the owner may close the sale at `now`: not within
    /// `REOPEN_WAIT` of a lapse that reopened it. 0 means it never reopened:
    /// a lapse's time is a close's time plus `CLOSE_LAPSE`, and a close's is
    /// never 0.
    pub fn may_close(&self, now: i64) -> bool {
        self.reopened_at == 0 || now >= self.reopened_at.saturating_add(REOPEN_WAIT)
    }
}

const _: () = assert!(TokenState::SPACE == 152);
