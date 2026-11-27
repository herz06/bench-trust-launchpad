//! Closing the trusted sale (`docs/creator-withdrawal-model.md`, Closing the
//! trusted sale, rules 1–5).
//!
//! One small instruction, signed by the owner once: it only touches the token
//! state. The close freezes the amount; the launch follows, sent by anyone
//! (`dlmm_create_pool`, then `dlmm_launch`).

use anchor_lang::prelude::*;

use crate::events::{SaleClosed, SaleReopened};
use crate::passkey::{refuse_durable_nonce, INSTRUCTIONS_SYSVAR_ID};
use crate::state::{Global, PullKeys, SalePhase, TokenState};
use crate::{BenchError, GLOBAL_SEED, PULL_KEYS_SEED, TOKEN_STATE_SEED};

/// The owner closes their trusted sale. In this order:
/// - not in a durable-nonce transaction, else `DurableNonceRefused`: the
///   owner's signature can't be kept and sent later, after the signing
///   session that made it has ended (the audit's finding S001, 2026-11-26);
/// - launches are open, else `LaunchesNotOpen`;
/// - a lapsed close is settled first (`TokenState::settle_lapse`, emitting
///   `SaleReopened`), then the phase must be `Open`, else `SaleNotOpen`
///   (already closed, or live);
/// - not within `REOPEN_WAIT` (1 day) of a lapse that reopened the sale, else
///   `SaleJustReopened`;
/// - `presale_total > 0`, else `EmptySale`.
///
/// The owner's pull keys must exist (the accounts struct loads them).
/// Then: phase `Closed`, `closed_at = now`; emits `SaleClosed`.
///
/// From here on deposits and withdrawals are refused, so what's in the sale
/// now is exactly what launches.
pub fn handle_close_sale(ctx: Context<CloseSale>) -> Result<()> {
    refuse_durable_nonce(&ctx.accounts.instructions.to_account_info())?;
    require!(ctx.accounts.global.launches_open, BenchError::LaunchesNotOpen);

    let now = Clock::get()?.unix_timestamp;
    let state = &mut ctx.accounts.token_state;
    let mint = state.mint;
    // A close that lapsed counts as open again: the owner closes anew, but
    // not within a day of the lapse, so depositors get a day to withdraw.
    if state.settle_lapse(now) {
        emit!(SaleReopened { mint });
    }
    require!(state.phase == SalePhase::Open, BenchError::SaleNotOpen);
    require!(state.may_close(now), BenchError::SaleJustReopened);
    require!(state.presale_total > 0, BenchError::EmptySale);

    state.phase = SalePhase::Closed;
    // 0 means "not closed"; a real clock is never there.
    state.closed_at = now.max(1);
    emit!(SaleClosed {
        mint,
        owner: state.owner,
        presale_total: state.presale_total,
        depositors: state.depositors,
        closed_at: state.closed_at,
    });
    Ok(())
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
    /// The Instructions sysvar, read to refuse a durable-nonce transaction.
    /// CHECK: the address is checked.
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}
