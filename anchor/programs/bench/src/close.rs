//! Closing the trusted sale (`docs/creator-withdrawal-model.md`, Closing the
//! trusted sale, rules 1–5).
//!
//! CONTRACT (round 1 of build step 5): the accounts struct and the function
//! signature below are fixed; the body is still to be written.

use anchor_lang::prelude::*;

use crate::state::{Global, PullKeys, TokenState};
use crate::{BenchError, GLOBAL_SEED, PULL_KEYS_SEED, TOKEN_STATE_SEED};

/// The owner closes their trusted sale. In this order:
/// - launches are open, else `LaunchesNotOpen`;
/// - a lapsed close is settled first (`TokenState::settle_lapse`, emitting
///   `SaleReopened`), then the phase must be `Open`, else `SaleNotOpen`
///   (already closed, or live);
/// - `presale_total > 0`, else `EmptySale`.
/// The owner's pull keys must exist (the accounts struct loads them).
/// Then: phase `Closed`, `closed_at = now`; emits `SaleClosed`.
pub fn handle_close_sale(ctx: Context<CloseSale>) -> Result<()> {
    let _ = ctx;
    unimplemented!("round 1")
}

/// Only the owner signs. Bench pays the fee as the transaction's fee payer but
/// isn't an account here, so it can't block a close.
#[derive(Accounts)]
pub struct CloseSale<'info> {
    /// The token's owner (the member's Turnkey wallet).
    pub owner: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    /// The owner's token.
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The owner's pull keys: no token goes live without a registered passkey.
    #[account(
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub pull_keys: Box<Account<'info, PullKeys>>,
}
