//! The fees of a token on Meteora DLMM Pro outside a pull
//! (`docs/dlmm-pro.md`, section 2, item 3; `docs/creator-withdrawal-model.md`,
//! Requirement 5 and Fees).
//!
//! Two instructions, with the pull's split and the same rules for what
//! waits in the token's SOL vault:
//! - `dlmm_claim_fees`, signed by the owner: Bench's half goes to
//!   `bench_fees`, and the owner gets theirs together with everything else
//!   of theirs that waits in the token's SOL vault. Once DLMM Pro has opened
//!   the pool to everyone (its range bought empty), it claims nothing more
//!   and calls nothing in DLMM Pro, but still pays what waits.
//! - `dlmm_collect_fees`, which anyone can send: Bench's half goes to
//!   `bench_fees`, and the owner's half waits in the token's SOL vault for
//!   their next claim or pull. It doesn't name the owner's wallet, so
//!   nothing about that wallet can make it fail. It refuses an opened pool.
//!
//! DLMM Pro pays a position's fees in two calls: `refresh_fees_and_rewards`
//! counts them, `claim_fee` pays them, in SOL (`OnlyY`). The first writes the
//! pool, so the pool can't be passed read-only. Bench therefore checks
//! itself that the pool's price and its liquidity are after the two calls
//! what they were before (`DlmmPoolMoved`).
//!
//! The SOL moves the pull's way: DLMM Pro pays wrapped SOL into `pull_wsol`,
//! which exists only inside the instruction (the fee payer lends its rent).
//! Closing it unwraps everything into the token's SOL vault.
//!
//! Neither reads the instruction before it, so neither is limited to the top
//! level of a transaction.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount};

use super::super::sol::pay_from_vault;
use super::super::treasury::bench_share;
use super::cpi::{Pool, Position};
use super::layout::{
    balances, took_at_most, BenchPool, DLMM_EVENT_AUTHORITY, DLMM_POOL_AUTHORITY, MEMO_PROGRAM,
};
use crate::dlmm_pro;
use crate::error::BenchError;
use crate::events::{FeesClaimed, FeesCollected};
use crate::state::{DlmmPool, LaunchRecord, SalePhase, TokenState};
use crate::{
    AMM_DLMM_PRO, BENCH_FEES_SEED, DLMM_POOL_SEED, LAUNCH_SEED, PULL_WSOL_SEED, SALE_VAULT_SEED,
    TOKEN_STATE_SEED, TOKEN_VAULT_SEED, WSOL_MINT,
};

/// The accounts both instructions hand to the claim.
struct Claim<'a, 'info> {
    token_state: &'a Account<'info, TokenState>,
    dlmm_pool: &'a Account<'info, DlmmPool>,
    mint: AccountInfo<'info>,
    wsol_mint: AccountInfo<'info>,
    token_vault: AccountInfo<'info>,
    sale_vault: &'a SystemAccount<'info>,
    pull_wsol: AccountInfo<'info>,
    pool: AccountInfo<'info>,
    reserve_x: AccountInfo<'info>,
    reserve_y: AccountInfo<'info>,
    position: AccountInfo<'info>,
    position_nft_account: AccountInfo<'info>,
    tick_array_lower: AccountInfo<'info>,
    tick_array_upper: AccountInfo<'info>,
    pool_authority: AccountInfo<'info>,
    dlmm_event_authority: AccountInfo<'info>,
    dlmm_program: AccountInfo<'info>,
    memo_program: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    payer: AccountInfo<'info>,
    system_program: &'a Program<'info, System>,
}

/// What a claim does with a pool DLMM Pro has opened to everyone, which it
/// does for good once its range was bought empty (`docs/dlmm-pro.md`,
/// section 2, item 6).
#[derive(Clone, Copy, PartialEq, Eq)]
enum WhenOpened {
    /// The owner's claim: nothing more is claimed from the pool, and nothing
    /// in DLMM Pro is called, but what already waits for the owner in the
    /// token's SOL vault is paid (decided 2026-11-20, part 10: before any
    /// audit).
    PayWhatWaits,
    /// Bench's collection: refused for good, as the pull is (decided
    /// 2026-11-20: left as it is; `withdraw_all.rs` says more).
    Refuse,
}

/// Claims the position's fees and unwraps them into the token's SOL vault,
/// then pays the wrapped-SOL account's rent to whoever lent it. Returns the
/// lamports claimed, as a difference: lamports sent to that account's address
/// beforehand aren't fees (up to its rent they end with the fee payer, the
/// rest in the SOL vault). Token fees, if any, stay in the token vault. A pool
/// DLMM Pro opened claims nothing, or is refused (`WhenOpened`).
fn claim_into_vault(
    c: &Claim,
    state_seeds: &[&[u8]],
    sale_seeds: &[&[u8]],
    when_opened: WhenOpened,
) -> Result<u64> {
    let mint = c.token_state.mint;
    let token_state_key = c.token_state.key();
    let floor_sqrt_price = c.dlmm_pool.floor_sqrt_price;

    // The pool before the claim: this token's, with the recorded floor, and
    // still closed to everyone but the token state, or opened by DLMM Pro
    // where `when_opened` lets a claim go on. Where its price stands isn't
    // asked (decided 2026-11-20): a claim moves no price, and no price may
    // block one.
    let before = BenchPool::read(&c.pool)?;
    let opened = when_opened == WhenOpened::PayWhatWaits && before.is_opened_from(&token_state_key);
    require!(
        before.token_x_mint == mint
            && before.token_y_mint == WSOL_MINT
            && before.reserve_x == c.reserve_x.key()
            && before.reserve_y == c.reserve_y.key()
            && (before.is_closed_to(&token_state_key) || opened)
            && before.init_sqrt_price == floor_sqrt_price,
        BenchError::UnexpectedDlmmPool
    );
    // Once the pool is open to everyone, Bench no longer vouches for what it
    // would be handed: nothing is called there, and nothing is claimed.
    let fees_claimed = if opened {
        0
    } else {
        claim_from_pool(c, &before, state_seeds)?
    };

    token::close_account(CpiContext::new_with_signer(
        c.token_program.key(),
        CloseAccount {
            account: c.pull_wsol.clone(),
            destination: c.sale_vault.to_account_info(),
            authority: c.token_state.to_account_info(),
        },
        &[state_seeds],
    ))?;
    pay_from_vault(
        c.sale_vault,
        sale_seeds,
        c.system_program,
        c.payer.clone(),
        Rent::get()?.minimum_balance(TokenAccount::LEN),
    )?;
    Ok(fees_claimed)
}

/// DLMM Pro's two calls that pay the position's fees into `pull_wsol`, and
/// the checks around them: nothing leaves the vaults, and the pool's price
/// and liquidity are what they were (`before`). Returns the lamports claimed.
fn claim_from_pool(c: &Claim, before: &BenchPool, state_seeds: &[&[u8]]) -> Result<u64> {
    let token_state = c.token_state.to_account_info();
    let token_state_key = c.token_state.key();
    let pool = Pool {
        program: &c.dlmm_program,
        event_authority: &c.dlmm_event_authority,
        pool_authority: &c.pool_authority,
        pool: &c.pool,
        reserve_x: &c.reserve_x,
        reserve_y: &c.reserve_y,
        mint_x: &c.mint,
        mint_y: &c.wsol_mint,
        token_program: &c.token_program,
        // Neither call below takes the pool's bitmap extension.
        bitmap_extension: None,
    };
    let position = Position {
        position: &c.position,
        nft_account: &c.position_nft_account,
    };

    pool.refresh(
        &position,
        &token_state,
        [&c.tick_array_lower, &c.tick_array_upper],
        &[state_seeds],
    )?;
    let before_claim = balances(&c.token_vault, &c.pull_wsol, &token_state_key)?;
    pool.claim_fee(
        &position,
        &c.memo_program,
        &token_state,
        &c.token_vault,
        &c.pull_wsol,
        &[state_seeds],
    )?;
    let after_claim = balances(&c.token_vault, &c.pull_wsol, &token_state_key)?;
    took_at_most(before_claim, after_claim, 0, 0)?;
    let fees_claimed = after_claim
        .1
        .checked_sub(before_claim.1)
        .ok_or(BenchError::Overflow)?;

    // A claim moves neither the price nor the liquidity.
    let after = BenchPool::read(&c.pool)?;
    require!(
        after.sqrt_price == before.sqrt_price && after.liquidity == before.liquidity,
        BenchError::DlmmPoolMoved
    );
    Ok(fees_claimed)
}

pub fn handle_dlmm_claim_fees(ctx: Context<DlmmClaimFees>) -> Result<()> {
    let rent = Rent::get()?;
    let wallet_minimum = rent.minimum_balance(0);
    let a = &mut *ctx.accounts;
    require!(a.token_state.phase == SalePhase::Live, BenchError::NotLive);
    require!(a.launch_record.amm == AMM_DLMM_PRO, BenchError::WrongAmm);

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];

    let fees_claimed = claim_into_vault(
        &Claim {
            token_state: &a.token_state,
            dlmm_pool: &a.dlmm_pool,
            mint: a.mint.to_account_info(),
            wsol_mint: a.wsol_mint.to_account_info(),
            token_vault: a.token_vault.to_account_info(),
            sale_vault: &a.sale_vault,
            pull_wsol: a.pull_wsol.to_account_info(),
            pool: a.pool.to_account_info(),
            reserve_x: a.reserve_x.to_account_info(),
            reserve_y: a.reserve_y.to_account_info(),
            position: a.position.to_account_info(),
            position_nft_account: a.position_nft_account.to_account_info(),
            tick_array_lower: a.tick_array_lower.to_account_info(),
            tick_array_upper: a.tick_array_upper.to_account_info(),
            pool_authority: a.pool_authority.to_account_info(),
            dlmm_event_authority: a.dlmm_event_authority.to_account_info(),
            dlmm_program: a.dlmm_program.to_account_info(),
            memo_program: a.memo_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
            payer: a.payer.to_account_info(),
            system_program: &a.system_program,
        },
        state_seeds,
        sale_seeds,
        WhenOpened::PayWhatWaits,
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
    // (A wallet that isn't a plain one any more is refused before this, by
    // the accounts' checks.)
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

    emit_cpi!(FeesClaimed {
        mint,
        owner,
        fees_claimed,
        bench_fees,
        paid,
    });
    Ok(())
}

pub fn handle_dlmm_collect_fees(ctx: Context<DlmmCollectFees>) -> Result<()> {
    let wallet_minimum = Rent::get()?.minimum_balance(0);
    let a = &mut *ctx.accounts;
    require!(a.token_state.phase == SalePhase::Live, BenchError::NotLive);
    require!(a.launch_record.amm == AMM_DLMM_PRO, BenchError::WrongAmm);

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];

    let fees_claimed = claim_into_vault(
        &Claim {
            token_state: &a.token_state,
            dlmm_pool: &a.dlmm_pool,
            mint: a.mint.to_account_info(),
            wsol_mint: a.wsol_mint.to_account_info(),
            token_vault: a.token_vault.to_account_info(),
            sale_vault: &a.sale_vault,
            pull_wsol: a.pull_wsol.to_account_info(),
            pool: a.pool.to_account_info(),
            reserve_x: a.reserve_x.to_account_info(),
            reserve_y: a.reserve_y.to_account_info(),
            position: a.position.to_account_info(),
            position_nft_account: a.position_nft_account.to_account_info(),
            tick_array_lower: a.tick_array_lower.to_account_info(),
            tick_array_upper: a.tick_array_upper.to_account_info(),
            pool_authority: a.pool_authority.to_account_info(),
            dlmm_event_authority: a.dlmm_event_authority.to_account_info(),
            dlmm_program: a.dlmm_program.to_account_info(),
            memo_program: a.memo_program.to_account_info(),
            token_program: a.token_program.to_account_info(),
            payer: a.payer.to_account_info(),
            system_program: &a.system_program,
        },
        state_seeds,
        sale_seeds,
        WhenOpened::Refuse,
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
    emit_cpi!(FeesCollected {
        mint,
        fees_claimed,
        bench_fees,
        kept,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct DlmmClaimFees<'info> {
    /// Pays the fee and lends the wrapped-SOL account's rent, which comes back
    /// before the instruction ends. Bench's payer in practice; the program
    /// doesn't ask who.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The owner's wallet: signs, and receives the SOL. It must still be a
    /// plain wallet, as `create_token` required (the audit's finding S003,
    /// 2026-11-26): no SOL goes into an account another program, or a nonce's
    /// authority, could take it from. The fees then stay in the position.
    #[account(
        mut,
        constraint = *owner.owner == system_program::ID @ BenchError::OwnerNotSystemOwned,
        constraint = owner.data_is_empty() @ BenchError::OwnerHasData
    )]
    pub owner: Signer<'info>,
    /// The owner's token: owns the position's NFT and signs for the vaults.
    #[account(
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump = token_state.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// Says which AMM the token is on.
    #[account(
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    /// The token's DLMM Pro record: it names every DLMM Pro account below.
    #[account(
        seeds = [DLMM_POOL_SEED, token_state.mint.as_ref()],
        bump = dlmm_pool.bump
    )]
    pub dlmm_pool: Box<Account<'info, DlmmPool>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// Where token fees would go; with `OnlyY` there are none.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump,
        // Whole: the token state's, with no delegate and no close authority
        // (the first review's H012; `dlmm::layout::token_vault_intact` checks
        // the same after every call into DLMM Pro).
        constraint = token_vault.owner == token_state.key()
            && token_vault.delegate.is_none()
            && token_vault.close_authority.is_none() @ BenchError::VaultNotIntact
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
    /// CHECK: the token's pool (the record's); read by the instruction.
    #[account(mut, address = dlmm_pool.pool @ BenchError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the pool's token account for the token (the record's).
    #[account(mut, address = dlmm_pool.reserve_x @ BenchError::WrongDlmmAccount)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: the pool's wrapped-SOL account (the record's).
    #[account(mut, address = dlmm_pool.reserve_y @ BenchError::WrongDlmmAccount)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the program's position (the record's).
    #[account(mut, address = dlmm_pool.position @ BenchError::WrongDlmmAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the account holding the position's NFT (the record's).
    #[account(address = dlmm_pool.position_nft_account @ BenchError::WrongDlmmAccount)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: the tick array of the floor (the record's); only read.
    #[account(address = dlmm_pool.tick_array_lower @ BenchError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the tick array of the top (the record's); only read.
    #[account(address = dlmm_pool.tick_array_upper @ BenchError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's pool authority (address checked).
    #[account(address = DLMM_POOL_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's event authority (address checked).
    #[account(address = DLMM_EVENT_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub dlmm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DLMM Pro program (address checked).
    #[account(address = dlmm_pro::ID @ BenchError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: the SPL Memo program (address checked), which DLMM Pro names.
    #[account(address = MEMO_PROGRAM @ BenchError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct DlmmCollectFees<'info> {
    /// Pays the fee and lends the wrapped-SOL account's rent, which comes back
    /// before the instruction ends. Anyone; Bench's payer in practice.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The token; its address follows from its own owner field, and the
    /// owner's wallet isn't named.
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// Says which AMM the token is on.
    #[account(
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    /// The token's DLMM Pro record: it names every DLMM Pro account below.
    #[account(
        seeds = [DLMM_POOL_SEED, token_state.mint.as_ref()],
        bump = dlmm_pool.bump
    )]
    pub dlmm_pool: Box<Account<'info, DlmmPool>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// Where token fees would go; with `OnlyY` there are none.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump,
        // Whole: the token state's, with no delegate and no close authority
        // (the first review's H012; `dlmm::layout::token_vault_intact` checks
        // the same after every call into DLMM Pro).
        constraint = token_vault.owner == token_state.key()
            && token_vault.delegate.is_none()
            && token_vault.close_authority.is_none() @ BenchError::VaultNotIntact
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
    /// CHECK: the token's pool (the record's); read by the instruction.
    #[account(mut, address = dlmm_pool.pool @ BenchError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the pool's token account for the token (the record's).
    #[account(mut, address = dlmm_pool.reserve_x @ BenchError::WrongDlmmAccount)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: the pool's wrapped-SOL account (the record's).
    #[account(mut, address = dlmm_pool.reserve_y @ BenchError::WrongDlmmAccount)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the program's position (the record's).
    #[account(mut, address = dlmm_pool.position @ BenchError::WrongDlmmAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the account holding the position's NFT (the record's).
    #[account(address = dlmm_pool.position_nft_account @ BenchError::WrongDlmmAccount)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: the tick array of the floor (the record's); only read.
    #[account(address = dlmm_pool.tick_array_lower @ BenchError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the tick array of the top (the record's); only read.
    #[account(address = dlmm_pool.tick_array_upper @ BenchError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's pool authority (address checked).
    #[account(address = DLMM_POOL_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's event authority (address checked).
    #[account(address = DLMM_EVENT_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub dlmm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DLMM Pro program (address checked).
    #[account(address = dlmm_pro::ID @ BenchError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: the SPL Memo program (address checked), which DLMM Pro names.
    #[account(address = MEMO_PROGRAM @ BenchError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}
