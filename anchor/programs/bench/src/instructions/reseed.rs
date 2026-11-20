//! `reseed` (`docs/creator-withdrawal-model.md`, Pull and restart, item 4):
//! the restart a pull couldn't do, because its price drop stopped above the
//! pool's minimum price (outside liquidity took the half of the vault it may
//! sell). Once holders' selling has brought the price close, anyone can send
//! this:
//! 1. a finishing sell of at most 0.1% of the vault's tokens, which must land
//!    exactly on the minimum, so nobody can call it early to sell vault tokens
//!    into outside liquidity;
//! 2. the vault's remaining tokens into the owner's position, token-only,
//!    but for `RESTART_MARGIN` base units.
//!
//! The SOL from the finishing sell is the owner's. It isn't paid into their
//! wallet, which may be empty and then couldn't take a small payment: it stays
//! in the token's SOL vault and goes out with their next claim or pull.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount};

use super::damm::{Damm, PoolPrices};
use crate::cp_amm;
use crate::error::BenchError;
use crate::events::Reseeded;
use crate::math::token_only_liquidity;
use crate::state::{LaunchRecord, TokenState};
use crate::{
    AMM_DAMM_V2, DAMM_EVENT_AUTHORITY, DAMM_POOL_AUTHORITY, LAUNCH_SEED, PULL_WSOL_SEED,
    RESEED_DIVISOR, RESTART_MARGIN, SALE_VAULT_SEED, TOKEN_STATE_SEED, TOKEN_VAULT_SEED, WSOL_MINT,
};

pub fn handle_reseed(ctx: Context<Reseed>) -> Result<()> {
    let a = ctx.accounts;
    require!(a.launch_record.amm == AMM_DAMM_V2, BenchError::WrongAmm);
    require!(a.launch_record.restart_pending, BenchError::NoRestartPending);

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];

    let pool_authority = a.pool_authority.to_account_info();
    let pool = a.pool.to_account_info();
    let position = a.position.to_account_info();
    let position_nft_account = a.position_nft_account.to_account_info();
    let token_a_vault = a.damm_token_a_vault.to_account_info();
    let token_b_vault = a.damm_token_b_vault.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let wsol = a.pull_wsol.to_account_info();
    let token_state = a.token_state.to_account_info();
    let token_program = a.token_program.to_account_info();
    let event_authority = a.damm_event_authority.to_account_info();
    let damm_program = a.damm_program.to_account_info();
    let damm = Damm {
        pool_authority: &pool_authority,
        pool: &pool,
        position: &position,
        position_nft_account: &position_nft_account,
        token_a_vault: &token_a_vault,
        token_b_vault: &token_b_vault,
        mint: &mint_info,
        wsol_mint: &wsol_mint,
        token_vault: &token_vault,
        wsol: &wsol,
        token_state: &token_state,
        token_program: &token_program,
        event_authority: &event_authority,
        program: &damm_program,
        state_seeds,
    };

    // The accounts DAMM v2 checks, checked by Bench too. After each call,
    // Bench also checks what DAMM v2 took (`Damm`).
    damm.check_accounts()?;

    // 1. The finishing sell: only as much as the cap allows, and only if the
    //    price isn't at the minimum already.
    let vault_before = a.token_vault.amount;
    let wsol_before = a.pull_wsol.amount;
    let offered = vault_before / RESEED_DIVISOR;
    if offered > 0 && !PoolPrices::read(&pool)?.at_minimum() {
        damm.sell_down(offered)?;
        a.token_vault.reload()?;
        a.pull_wsol.reload()?;
    }
    let tokens_sold = vault_before
        .checked_sub(a.token_vault.amount)
        .ok_or(BenchError::Overflow)?;
    let lamports = a
        .pull_wsol
        .amount
        .checked_sub(wsol_before)
        .ok_or(BenchError::Overflow)?;

    // It must have been enough: token-only liquidity goes in only at the minimum.
    let prices = PoolPrices::read(&pool)?;
    require!(prices.at_minimum(), BenchError::PriceNotAtMinimum);

    // 2. The restart, over the pool's own range, but for `RESTART_MARGIN`
    //    base units.
    let remaining = a.token_vault.amount;
    let restart_liquidity = token_only_liquidity(
        remaining.saturating_sub(RESTART_MARGIN),
        prices.sqrt_min,
        prices.sqrt_max,
    )
    .ok_or(BenchError::Overflow)?;
    if restart_liquidity > 0 {
        damm.add_token_only(restart_liquidity, remaining)?;
    }

    // Unwrap into the token's SOL vault, where the sell's SOL waits for the
    // owner's next claim or pull; the rent goes back to whoever lent it.
    token::close_account(CpiContext::new_with_signer(
        a.token_program.key(),
        CloseAccount {
            account: a.pull_wsol.to_account_info(),
            destination: a.sale_vault.to_account_info(),
            authority: a.token_state.to_account_info(),
        },
        &[state_seeds],
    ))?;
    system_program::transfer(
        CpiContext::new_with_signer(
            a.system_program.key(),
            system_program::Transfer {
                from: a.sale_vault.to_account_info(),
                to: a.payer.to_account_info(),
            },
            &[sale_seeds],
        ),
        Rent::get()?.minimum_balance(TokenAccount::LEN),
    )?;

    a.launch_record.restart_pending = false;
    emit!(Reseeded {
        mint,
        tokens_sold,
        lamports,
        restart_liquidity,
    });
    Ok(())
}

/// Permissionless: any fee payer may send it, and nothing it passes changes
/// the outcome.
#[derive(Accounts)]
pub struct Reseed<'info> {
    /// Pays the fee and lends the wrapped-SOL account's rent, which comes back
    /// before the instruction ends.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// Pins the pool and the position, and says a restart is owed.
    #[account(
        mut,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump,
        has_one = pool @ BenchError::WrongPool,
        has_one = position @ BenchError::WrongPosition
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The finishing sell's SOL as wrapped SOL; closed before the instruction ends.
    #[account(
        init,
        payer = payer,
        seeds = [PULL_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub pull_wsol: Box<Account<'info, TokenAccount>>,
    /// CHECK: DAMM v2's pool authority (address checked).
    #[account(address = DAMM_POOL_AUTHORITY @ BenchError::WrongPoolAuthority)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the token's pool (pinned by the launch record), owned by DAMM v2.
    #[account(mut, owner = cp_amm::ID @ BenchError::InvalidPool)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the program-owned position (pinned by the launch record).
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// The position NFT's account: a Token-2022 account holding this
    /// position's NFT for the token state (`Damm::check_accounts`).
    /// CHECK: checked by Bench, and again by DAMM v2.
    pub position_nft_account: UncheckedAccount<'info>,
    /// The pool's token vault: the one the pool names (`Damm::check_accounts`).
    /// CHECK: checked by Bench, and again by DAMM v2.
    #[account(mut)]
    pub damm_token_a_vault: UncheckedAccount<'info>,
    /// The pool's SOL vault: the one the pool names (`Damm::check_accounts`).
    /// CHECK: checked by Bench, and again by DAMM v2.
    #[account(mut)]
    pub damm_token_b_vault: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: DAMM v2's event authority (address checked).
    #[account(address = DAMM_EVENT_AUTHORITY @ BenchError::WrongEventAuthority)]
    pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program (address checked).
    #[account(address = cp_amm::ID @ BenchError::WrongDammProgram)]
    pub damm_program: UncheckedAccount<'info>,
}
