//! The position's trading fees outside a pull
//! (`docs/creator-withdrawal-model.md`, Requirement 5 and Fees).
//!
//! DAMM v2 pays out all of a position's fees at once, in SOL (`OnlyB`). Two
//! instructions make that claim and split it 50/50, as the pull does:
//! - `claim_fees`, signed by the owner: Bench's half goes to `bench_fees`, and
//!   the owner gets theirs together with everything else of theirs that waits
//!   in the token's SOL vault.
//! - `collect_fees`, which anyone can send: Bench's half goes to `bench_fees`,
//!   and the owner's half waits in the token's SOL vault for their next claim
//!   or pull. It doesn't name the owner's wallet, so nothing about that wallet
//!   can make it fail.
//!
//! The SOL moves the pull's way: DAMM v2 pays wrapped SOL into `pull_wsol`,
//! which exists only inside the instruction (the fee payer lends its rent).
//! Closing it unwraps everything into the token's SOL vault.
//!
//! On a live token everything in that vault above its rent minimum is the
//! owner's: their half of collected fees, what a `reseed` sold, a pull's
//! payout their wallet couldn't take, the presale's dust. A claim pays all of
//! it out, as a pull does.
//!
//! Neither instruction touches the liquidity or the price: DAMM v2's
//! `claim_position_fee` doesn't write the pool, which is passed read-only.
//! Neither reads the instruction before it, so neither is limited to the top
//! level of a transaction.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount};

use super::damm::Damm;
use super::treasury::bench_share;
use crate::cp_amm;
use crate::error::BenchError;
use crate::events::{FeesClaimed, FeesCollected};
use crate::state::{LaunchRecord, SalePhase, TokenState};
use crate::{
    BENCH_FEES_SEED, DAMM_EVENT_AUTHORITY, DAMM_POOL_AUTHORITY, LAUNCH_SEED, PULL_WSOL_SEED, SALE_VAULT_SEED,
    TOKEN_STATE_SEED, TOKEN_VAULT_SEED, WSOL_MINT,
};

/// Claims the position's fees and unwraps them into the token's SOL vault,
/// then pays the wrapped-SOL account's rent to whoever lent it. Returns the
/// lamports claimed, as a difference: lamports sent to that account's address
/// beforehand aren't fees (up to its rent they end with the fee payer, the
/// rest in the SOL vault). Token fees, if any, stay in the token vault.
fn claim_into_vault<'info>(
    damm: &Damm<'_, 'info>,
    pull_wsol: &mut Account<'info, TokenAccount>,
    sale_vault: &SystemAccount<'info>,
    sale_seeds: &[&[u8]],
    payer: &Signer<'info>,
    system_program: &Program<'info, System>,
) -> Result<u64> {
    // The accounts DAMM v2 checks, checked by Bench too; after the call,
    // Bench also checks it took nothing (`Damm::claim_fees`).
    damm.check_accounts()?;
    let wsol_before = pull_wsol.amount;
    damm.claim_fees()?;
    pull_wsol.reload()?;
    let fees_claimed = pull_wsol
        .amount
        .checked_sub(wsol_before)
        .ok_or(BenchError::Overflow)?;

    token::close_account(CpiContext::new_with_signer(
        damm.token_program.key(),
        CloseAccount {
            account: pull_wsol.to_account_info(),
            destination: sale_vault.to_account_info(),
            authority: damm.token_state.clone(),
        },
        &[damm.state_seeds],
    ))?;
    pay_from_vault(
        sale_vault,
        sale_seeds,
        system_program,
        payer.to_account_info(),
        Rent::get()?.minimum_balance(TokenAccount::LEN),
    )?;
    Ok(fees_claimed)
}

/// A payment out of the token's SOL vault, signed with its seeds.
fn pay_from_vault<'info>(
    sale_vault: &SystemAccount<'info>,
    sale_seeds: &[&[u8]],
    system_program: &Program<'info, System>,
    to: AccountInfo<'info>,
    lamports: u64,
) -> Result<()> {
    system_program::transfer(
        CpiContext::new_with_signer(
            system_program.key(),
            system_program::Transfer {
                from: sale_vault.to_account_info(),
                to,
            },
            &[sale_seeds],
        ),
        lamports,
    )
}

pub fn handle_claim_fees(ctx: Context<ClaimFees>) -> Result<()> {
    let a = ctx.accounts;
    require!(a.token_state.phase == SalePhase::Live, BenchError::NotLive);
    let rent = Rent::get()?;
    let wallet_minimum = rent.minimum_balance(0);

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

    let fees_claimed = claim_into_vault(
        &damm,
        &mut a.pull_wsol,
        &a.sale_vault,
        sale_seeds,
        &a.payer,
        &a.system_program,
    )?;

    // Bench's half of what was just claimed; the odd lamport is the owner's.
    let bench_fees = bench_share(fees_claimed, a.bench_fees.lamports(), wallet_minimum);
    if bench_fees > 0 {
        pay_from_vault(
            &a.sale_vault,
            sale_seeds,
            &a.system_program,
            a.bench_fees.to_account_info(),
            bench_fees,
        )?;
    }

    // Everything else above the SOL vault's own rent minimum is the owner's:
    // their half, and whatever waited there. A claim that can't pay them is
    // refused, and with it everything above: the fees stay in the position.
    let paid = a.sale_vault.lamports().saturating_sub(wallet_minimum);
    require!(paid > 0, BenchError::NothingToClaim);
    let owner_minimum = rent.minimum_balance(a.owner.to_account_info().data_len());
    require!(
        a.owner.lamports().saturating_add(paid) >= owner_minimum,
        BenchError::OwnerBelowRent
    );
    pay_from_vault(
        &a.sale_vault,
        sale_seeds,
        &a.system_program,
        a.owner.to_account_info(),
        paid,
    )?;

    emit!(FeesClaimed {
        mint,
        owner,
        fees_claimed,
        bench_fees,
        paid,
    });
    Ok(())
}

pub fn handle_collect_fees(ctx: Context<CollectFees>) -> Result<()> {
    let a = ctx.accounts;
    require!(a.token_state.phase == SalePhase::Live, BenchError::NotLive);
    let wallet_minimum = Rent::get()?.minimum_balance(0);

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

    let fees_claimed = claim_into_vault(
        &damm,
        &mut a.pull_wsol,
        &a.sale_vault,
        sale_seeds,
        &a.payer,
        &a.system_program,
    )?;

    // Bench's half. A collection that brings Bench nothing is refused: no
    // fees, or `bench_fees` doesn't exist yet and couldn't take its half.
    let bench_fees = bench_share(fees_claimed, a.bench_fees.lamports(), wallet_minimum);
    require!(bench_fees > 0, BenchError::NothingToCollect);
    pay_from_vault(
        &a.sale_vault,
        sale_seeds,
        &a.system_program,
        a.bench_fees.to_account_info(),
        bench_fees,
    )?;

    // The owner's half, with the odd lamport, stays in the token's SOL vault.
    let kept = fees_claimed
        .checked_sub(bench_fees)
        .ok_or(BenchError::Overflow)?;
    emit!(FeesCollected {
        mint,
        fees_claimed,
        bench_fees,
        kept,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct ClaimFees<'info> {
    /// Pays the fee and lends the wrapped-SOL account's rent, which comes back
    /// before the instruction ends. Bench's payer in practice; the program
    /// doesn't ask who.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The owner's wallet: signs, and receives the SOL.
    #[account(mut)]
    pub owner: Signer<'info>,
    /// The owner's token: owns the position's NFT and signs for the vaults.
    #[account(
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump = token_state.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// Pins the pool and the position.
    #[account(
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
    /// Where token fees would go; with `OnlyB` there are none.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The token's SOL vault: where the fees are unwrapped, and what is the
    /// owner's from before.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The fees as wrapped SOL; closed again before the instruction ends.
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
    /// Where Bench's half of the fees collects.
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: DAMM v2's pool authority (address checked).
    #[account(address = DAMM_POOL_AUTHORITY @ BenchError::WrongPoolAuthority)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the token's pool (pinned by the launch record), owned by DAMM
    /// v2. Read-only: a fee claim doesn't write it.
    #[account(owner = cp_amm::ID @ BenchError::InvalidPool)]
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

/// Permissionless: any fee payer may send it, and nothing it passes changes
/// where the two halves go.
#[derive(Accounts)]
pub struct CollectFees<'info> {
    /// Pays the fee and lends the wrapped-SOL account's rent, which comes back
    /// before the instruction ends.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// Pins the pool and the position.
    #[account(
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
    /// Where token fees would go; with `OnlyB` there are none.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The token's SOL vault: where the fees are unwrapped, and where the
    /// owner's half waits.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The fees as wrapped SOL; closed again before the instruction ends.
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
    /// Where Bench's half of the fees collects.
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: DAMM v2's pool authority (address checked).
    #[account(address = DAMM_POOL_AUTHORITY @ BenchError::WrongPoolAuthority)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the token's pool (pinned by the launch record), owned by DAMM
    /// v2. Read-only: a fee claim doesn't write it.
    #[account(owner = cp_amm::ID @ BenchError::InvalidPool)]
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
