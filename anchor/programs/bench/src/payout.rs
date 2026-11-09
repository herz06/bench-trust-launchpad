//! The payout (`docs/creator-withdrawal-model.md`, Presale and launch 4 and
//! Launch reliability 5): after the launch, each depositor gets their share of
//! the tokens the presale swap bought, in permissionless batches.
//!
//! CONTRACT (round 1 of build step 5): the accounts struct and the function
//! signature below are fixed; the body is still to be written.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::state::{Global, LaunchRecord, TokenState};
use crate::{
    BenchError, GLOBAL_SEED, LAUNCH_SEED, PAYOUT_VAULT_SEED, TOKEN_STATE_SEED, TOKEN_VAULT_SEED,
};

/// Pays one batch. `ctx.remaining_accounts` are pairs `[ticket, destination]`,
/// both writable; an odd count fails with `OddPayoutAccounts`.
///
/// Per pair:
/// - a ticket that no longer exists (closed: the System Program owns it and
///   it has no data), or holds 0, is skipped without an error, so a resent
///   batch is harmless;
/// - otherwise the ticket must be this program's `Ticket` for this mint, else
///   `WrongPayoutTicket`;
/// - the destination must be a classic SPL token account of this mint whose
///   owner is `ticket.depositor`, else `WrongPayoutDestination`;
/// - `tokens = floor(ticket.amount * tokens_bought / presale_total)`, moved
///   from the payout vault (the token state signs); emits `PaidOut`;
/// - the ticket's amount is zeroed in its account data BEFORE the transfer, so
///   a ticket named twice in one batch is paid once;
/// - `launch_record.unpaid_tickets` goes down by one.
///
/// Order matters: every token transfer (a CPI) comes first; only then do the
/// paid tickets close, their rent going to Bench's payer. Changing lamports
/// directly before a CPI fails the runtime's balance check unless every
/// changed account is part of that CPI.
///
/// When `unpaid_tickets` reaches 0: what's left in the payout vault (the
/// flooring dust) goes to the token vault, the payout vault closes (its rent
/// to Bench's payer), and `PayoutCompleted` is emitted. These CPIs too come
/// before any ticket closes.
pub fn handle_payout<'info>(ctx: Context<'info, Payout<'info>>) -> Result<()> {
    let _ = ctx;
    unimplemented!("round 1")
}

/// Permissionless: any fee payer may send it. The depositors' token accounts
/// are created beforehand, by whoever sends it (Bench's backend adds an
/// idempotent associated-token-account creation per depositor to the same
/// transaction).
#[derive(Accounts)]
pub struct Payout<'info> {
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet
    )]
    pub global: Box<Account<'info, Global>>,
    /// Bench's payer, which paid the tickets' rent and gets it back.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: SystemAccount<'info>,
    /// The token's state: the payout vault's authority. Its `presale_total`
    /// is the frozen trusted sale, the divisor of every share.
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The launch's record: it exists only once the token is live.
    #[account(
        mut,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    /// The depositors' tokens.
    #[account(
        mut,
        seeds = [PAYOUT_VAULT_SEED, token_state.mint.as_ref()],
        bump = launch_record.payout_vault_bump
    )]
    pub payout_vault: Box<Account<'info, TokenAccount>>,
    /// The token vault (unsold tokens): gets the flooring dust at the end.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}
