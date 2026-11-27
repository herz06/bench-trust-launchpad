//! The trusted sale's deposits and withdrawals
//! (`docs/creator-withdrawal-model.md`, Connections; Presale and launch 1–2):
//! `presale_deposit`, `presale_withdraw` and `close_ticket`.
//!
//! Each `handle_<instruction>` is that instruction's body; its rules are on
//! its entry point in `lib.rs`.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_lang::AccountsClose;

use crate::approval::{
    approval_signature_before, check_approval_message, check_deposit_approval_expiry,
};
use crate::error::BenchError;
use crate::events::{Deposited, SaleReopened, TicketClosed, Withdrawn};
use crate::passkey::{require_top_level, INSTRUCTIONS_SYSVAR_ID};
use crate::state::{Global, SalePhase, Ticket, TokenState};
use crate::wallet::is_plain_wallet;
use crate::{
    GLOBAL_SEED, MIN_DEPOSIT_LAMPORTS, REFUND_WAITING, SALE_VAULT_SEED, TICKET_SEED, TOKENS_WAITING_PREFIX,
    TOKEN_STATE_SEED,
};

pub fn handle_presale_deposit(ctx: Context<PresaleDeposit>, amount: u64) -> Result<()> {
    let instructions = ctx.accounts.instructions.to_account_info();
    // Only as a top-level instruction, so the one before it is the approval.
    require_top_level(&instructions)?;
    // The approval directly before: one Ed25519 signature, all inside it.
    let (signer, message) = approval_signature_before(&instructions)?;
    // Signed with Bench's approval key.
    let global = &ctx.accounts.global;
    require!(global.has_approval_signer(), BenchError::ApprovalSignerNotSet);
    require!(
        signer == global.approval_signer,
        BenchError::WrongApprovalSigner
    );
    // For this program, this wallet and this token; current, short-lived,
    // and newer than the last approval the ticket used. It names the seal of
    // the order's trust level, which Bench signs only once it can reveal it.
    let depositor = ctx.accounts.depositor.key();
    let mint = ctx.accounts.token_state.mint;
    let (expires_at, seal) = check_approval_message(&message, &depositor, &mint)?;
    require!(
        seal != [0u8; 32] && seal != REFUND_WAITING && seal[..24] != TOKENS_WAITING_PREFIX,
        BenchError::BadSeal
    );
    let now = Clock::get()?.unix_timestamp;
    check_deposit_approval_expiry(expires_at, now)?;
    let ticket = &mut ctx.accounts.ticket;
    if ticket.depositor == Pubkey::default() {
        // A new ticket (its first deposit, or the first since it closed).
        ticket.depositor = depositor;
        ticket.mint = mint;
        ticket.amount = 0;
        ticket.last_approval_expires_at = 0;
        ticket.bump = ctx.bumps.ticket;
        ticket.seal = [0u8; 32];
    } else {
        require!(
            ticket.depositor == depositor && ticket.mint == mint,
            BenchError::WrongTicket
        );
    }
    require!(
        expires_at > ticket.last_approval_expires_at,
        BenchError::ApprovalAlreadyUsed
    );
    // An open sale (a lapsed close counts as open again), not the owner's
    // own, and at least the technical minimum; or 0, to seal an order that
    // holds SOL anew (a new trust level, nothing added).
    let state = &mut ctx.accounts.token_state;
    if state.settle_lapse(now) {
        emit!(SaleReopened { mint });
    }
    require!(state.phase == SalePhase::Open, BenchError::SaleNotOpen);
    require!(depositor != state.owner, BenchError::OwnerCantDeposit);
    require!(
        amount >= MIN_DEPOSIT_LAMPORTS || (amount == 0 && ticket.amount > 0),
        BenchError::DepositTooSmall
    );

    if amount > 0 {
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.depositor.to_account_info(),
                    to: ctx.accounts.sale_vault.to_account_info(),
                },
            ),
            amount,
        )?;
    }

    if ticket.amount == 0 {
        state.depositors = state.depositors.checked_add(1).ok_or(BenchError::Overflow)?;
    }
    ticket.amount = ticket.amount.checked_add(amount).ok_or(BenchError::Overflow)?;
    ticket.last_approval_expires_at = expires_at;
    ticket.seal = seal;
    state.presale_total = state
        .presale_total
        .checked_add(amount)
        .ok_or(BenchError::Overflow)?;
    emit!(Deposited {
        mint,
        depositor,
        amount,
        ticket_amount: ticket.amount,
        presale_total: state.presale_total,
    });
    Ok(())
}

pub fn handle_presale_withdraw(ctx: Context<PresaleWithdraw>) -> Result<()> {
    let amount = ctx.accounts.ticket.amount;
    require!(amount > 0, BenchError::EmptyTicket);
    let now = Clock::get()?.unix_timestamp;
    let state = &mut ctx.accounts.token_state;
    let mint = state.mint;
    // A lapsed close counts as open again.
    if state.settle_lapse(now) {
        emit!(SaleReopened { mint });
    }
    require!(state.phase == SalePhase::Open, BenchError::SaleNotOpen);
    let vault_bump = [state.sale_vault_bump];
    let vault_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &vault_bump];

    // Only the deposit: the vault keeps its rent and anything sent to it directly.
    system_program::transfer(
        CpiContext::new_with_signer(
            ctx.accounts.system_program.key(),
            system_program::Transfer {
                from: ctx.accounts.sale_vault.to_account_info(),
                to: ctx.accounts.depositor.to_account_info(),
            },
            &[vault_seeds],
        ),
        amount,
    )?;

    state.presale_total = state
        .presale_total
        .checked_sub(amount)
        .ok_or(BenchError::Overflow)?;
    state.depositors = state.depositors.checked_sub(1).ok_or(BenchError::Overflow)?;
    let presale_total = state.presale_total;
    let depositor = ctx.accounts.depositor.key();
    let ticket = &mut ctx.accounts.ticket;
    ticket.amount = 0;
    // An empty ticket is no order: its seal goes with the SOL, and a new
    // deposit seals it anew.
    ticket.seal = [0u8; 32];
    let ticket_closed = now > ticket.last_approval_expires_at;
    if ticket_closed {
        ctx.accounts
            .ticket
            .close(ctx.accounts.bench_payer.to_account_info())?;
    }
    emit!(Withdrawn {
        mint,
        depositor,
        amount,
        presale_total,
        ticket_closed,
    });
    Ok(())
}

pub fn handle_close_ticket(ctx: Context<CloseTicket>) -> Result<()> {
    let ticket = &ctx.accounts.ticket;
    // Tokens that wait are owed by the ticket: `claim_tokens` closes it.
    require!(ticket.tokens_waiting().is_none(), BenchError::TokensStillWaiting);
    require!(ticket.amount == 0, BenchError::TicketNotEmpty);
    require!(
        Clock::get()?.unix_timestamp > ticket.last_approval_expires_at,
        BenchError::TicketApprovalLive
    );
    emit!(TicketClosed {
        mint: ticket.mint,
        depositor: ticket.depositor,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct PresaleDeposit<'info> {
    /// The depositing connection's wallet: pays the deposit, signs.
    #[account(mut)]
    pub depositor: Signer<'info>,
    /// Bench's payer: pays the fee and the ticket's rent (refunded when the
    /// ticket closes), and must sign, as for every deposit.
    #[account(mut)]
    pub bench_payer: Signer<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet,
        constraint = global.bench_payer == bench_payer.key() @ BenchError::NotBenchPayer
    )]
    pub global: Box<Account<'info, Global>>,
    /// The token's state, at its owner's PDA.
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The trusted sale's SOL vault.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The depositor's ticket in this sale: created by their first deposit.
    #[account(
        init_if_needed,
        payer = bench_payer,
        space = Ticket::SPACE,
        seeds = [TICKET_SEED, token_state.mint.as_ref(), depositor.key().as_ref()],
        bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PresaleWithdraw<'info> {
    /// The depositor: gets their whole deposit back, so it must still be a
    /// plain wallet (the audit's finding S003, 2026-11-26): no SOL goes into
    /// an account another program, or a nonce's authority, could take it
    /// from. The deposit then stays in the sale.
    #[account(mut, constraint = is_plain_wallet(&depositor) @ BenchError::WalletNotPlain)]
    pub depositor: Signer<'info>,
    /// Bench's payer: gets the ticket's rent back if it closes. Not a signer:
    /// Bench pays the fee by policy (its relay is the fee payer), but can't
    /// block a withdrawal; a depositor can send one without Bench, paying
    /// their own fee, so their SOL is never stuck. What kind of account it is
    /// isn't checked either, so the payer's own key can't block a withdrawal by
    /// handing its account to another program. And only a key that confirmed
    /// (`accept_bench_payer`) can be the payer, so the admin can't name an
    /// address Solana would pass read-only.
    /// CHECK: the address is the settings' (checked on `global`); it only receives.
    #[account(mut)]
    pub bench_payer: UncheckedAccount<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet,
        constraint = global.bench_payer == bench_payer.key() @ BenchError::NotBenchPayer
    )]
    pub global: Box<Account<'info, Global>>,
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The depositor's own ticket in this sale (seeds bind it to both).
    #[account(
        mut,
        seeds = [TICKET_SEED, token_state.mint.as_ref(), depositor.key().as_ref()],
        bump = ticket.bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
    pub system_program: Program<'info, System>,
}

/// Permissionless: any fee payer may send it.
#[derive(Accounts)]
pub struct CloseTicket<'info> {
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet
    )]
    pub global: Box<Account<'info, Global>>,
    /// Bench's payer, which paid the ticket's rent and gets it back.
    /// CHECK: the address is the settings' (checked here); it only receives.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: UncheckedAccount<'info>,
    #[account(
        mut,
        close = bench_payer,
        seeds = [TICKET_SEED, ticket.mint.as_ref(), ticket.depositor.as_ref()],
        bump = ticket.bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
}
