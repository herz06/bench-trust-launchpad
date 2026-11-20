//! The second step of a launch on Meteora DLMM Pro (`docs/dlmm-pro.md`,
//! section 2, item 2; `docs/creator-withdrawal-model.md`, Presale and launch
//! 3): the whole supply into the program's position, tokens only, and the
//! trusted sale's buy into the payout vault, in one instruction, so nobody
//! trades in between. Then the token is live. For anyone who pays the fee,
//! with no parameter at all.
//!
//! The pool is the one `dlmm_create_pool` recorded for the token, and it must
//! still be as that step left it: closed to everyone but the token state, at
//! the floor, empty.
//!
//! The SOL moves as in DAMM v2's launch: the presale is wrapped in
//! `launch_wsol`, which exists only inside the instruction; the buy takes
//! exactly `presale_total`, never the sale vault's rent or lamports someone
//! sent to it; everything is measured as a difference.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Mint, SyncNative, Token, TokenAccount};

use super::cpi::{Pool, Position};
use super::layout::{
    balances, bitmap_extension_of, token_amount, took_at_most, BenchPool, DLMM_EVENT_AUTHORITY,
    DLMM_POOL_AUTHORITY, MEMO_PROGRAM,
};
use crate::dlmm_pro;
use crate::error::BenchError;
use crate::events::Launched;
use crate::state::{DlmmPool, Global, LaunchRecord, SalePhase, TokenState};
use crate::{
    AMM_DLMM_PRO, DLMM_POOL_SEED, GLOBAL_SEED, LAUNCH_PAYER_SEED, LAUNCH_SEED, LAUNCH_WSOL_SEED,
    PAYOUT_VAULT_SEED, PRESALE_DUST_LAMPORTS, SALE_VAULT_SEED, SUPPLY_DUST, TOKEN_STATE_SEED,
    TOKEN_VAULT_SEED, WSOL_MINT,
};

pub fn handle_dlmm_launch(ctx: Context<DlmmLaunch>) -> Result<()> {
    let payer_bump = [ctx.bumps.launch_payer];
    let record_bump = ctx.bumps.launch_record;
    let payout_vault_bump = ctx.bumps.payout_vault;
    let now = Clock::get()?.unix_timestamp;
    let a = &mut *ctx.accounts;

    // New launches go to DLMM Pro, and the sale is closed with deposits in it
    // and its close hasn't lapsed.
    require!(a.global.launch_amm == AMM_DLMM_PRO, BenchError::WrongLaunchAmm);
    require!(a.token_state.phase == SalePhase::Closed, BenchError::SaleNotClosed);
    require!(!a.token_state.close_lapsed(now), BenchError::CloseLapsed);
    let presale_total = a.token_state.presale_total;
    require!(presale_total > 0, BenchError::EmptySale);

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let token_state_key = a.token_state.key();
    let pool_key = a.pool.key();
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let payer_seeds: &[&[u8]] = &[LAUNCH_PAYER_SEED, mint.as_ref(), &payer_bump];
    let floor_sqrt_price = a.dlmm_pool.floor_sqrt_price;

    let payer = a.payer.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let sale_vault = a.sale_vault.to_account_info();
    let payout_vault = a.payout_vault.to_account_info();
    let launch_payer = a.launch_payer.to_account_info();
    let launch_wsol = a.launch_wsol.to_account_info();
    let pool_info = a.pool.to_account_info();
    let oracle = a.oracle.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let position_info = a.position.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let bitmap_extension = a.bitmap_extension.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let dlmm_event_authority = a.dlmm_event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let memo_program = a.memo_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let system = a.system_program.to_account_info();

    // The pool as the first step left it: this token's, closed to everyone
    // but the token state, at the floor, and empty. Nobody but the token
    // state can have added anything, and a swap into an empty pool is
    // refused, so anything else means DLMM Pro has changed.
    let before_launch = BenchPool::read(&pool_info)?;
    require!(
        before_launch.token_x_mint == mint
            && before_launch.token_y_mint == WSOL_MINT
            && before_launch.reserve_x == reserve_x.key()
            && before_launch.reserve_y == reserve_y.key()
            && before_launch.is_closed_to(&token_state_key)
            && before_launch.init_sqrt_price == floor_sqrt_price
            && before_launch.sqrt_price == floor_sqrt_price
            && before_launch.liquidity == 0,
        BenchError::UnexpectedDlmmPool
    );
    // Anyone can have paid for the pool's bitmap extension since: it is
    // named exactly when the pool says it has one.
    let extension = bitmap_extension_of(before_launch.has_bitmap_extension, &bitmap_extension, &pool_key)?;
    let pool = Pool {
        program: &dlmm_program,
        event_authority: &dlmm_event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        bitmap_extension: extension,
    };
    let position = Position {
        position: &position_info,
        nft_account: &nft_account,
    };

    // 1. Wrap the presale: exactly the deposits, never the vault's rent or
    //    lamports someone sent to it.
    system_program::transfer(
        CpiContext::new_with_signer(
            system.key(),
            system_program::Transfer {
                from: sale_vault.clone(),
                to: launch_wsol.clone(),
            },
            &[sale_seeds],
        ),
        presale_total,
    )?;
    token::sync_native(CpiContext::new(
        token_program.key(),
        SyncNative {
            account: launch_wsol.clone(),
        },
    ))?;

    // 2. The whole supply into the position, tokens only, from the floor up.
    //    DLMM Pro deposits the largest liquidity the supply funds, so a few
    //    base units of rounding may stay in the vault.
    let before_add = balances(&token_vault, &launch_wsol)?;
    let supply = before_add.0;
    pool.add_tokens_only(
        &position,
        &token_vault,
        &launch_wsol,
        &token_state,
        [&lower, &upper],
        supply,
        &[state_seeds],
    )?;
    let after_add = balances(&token_vault, &launch_wsol)?;
    took_at_most(before_add, after_add, supply, 0)?;
    require!(after_add.0 <= SUPPLY_DUST, BenchError::SupplyNotInPool);
    let liquidity = BenchPool::read(&pool_info)?.liquidity;

    // 3. The trusted sale's buy, before anyone else can trade: the same
    //    instruction that put the supply in.
    let payout_before = token_amount(&payout_vault)?;
    pool.swap(
        &oracle,
        &memo_program,
        &launch_wsol,
        &payout_vault,
        &launch_payer,
        &[&lower, &upper],
        presale_total,
        1,
        &[payer_seeds],
    )?;
    let after_buy = balances(&token_vault, &launch_wsol)?;
    took_at_most(after_add, after_buy, 0, presale_total)?;

    // 4. The buy used the whole presale (dust aside) and bought tokens. Both
    //    are differences, so lamports sent beforehand don't count.
    let used = after_add
        .1
        .checked_sub(after_buy.1)
        .ok_or(BenchError::Overflow)?;
    let unused = presale_total
        .checked_sub(used)
        .ok_or(BenchError::PresaleNotFullyUsed)?;
    require!(unused <= PRESALE_DUST_LAMPORTS, BenchError::PresaleNotFullyUsed);
    let tokens_bought = token_amount(&payout_vault)?
        .checked_sub(payout_before)
        .ok_or(BenchError::Overflow)?;
    require!(tokens_bought > 0, BenchError::NothingBought);

    // 5. Unwrap what's left. The presale's dust stays in the sale vault (it
    //    goes to the owner with their first claim or pull); the rest goes
    //    back to the fee payer.
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: launch_wsol.clone(),
            destination: launch_payer.clone(),
            authority: launch_payer.clone(),
        },
        &[payer_seeds],
    ))?;
    if unused > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system.key(),
                system_program::Transfer {
                    from: launch_payer.clone(),
                    to: sale_vault.clone(),
                },
                &[payer_seeds],
            ),
            unused,
        )?;
    }
    let rest = launch_payer.lamports();
    if rest > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system.key(),
                system_program::Transfer {
                    from: launch_payer.clone(),
                    to: payer.clone(),
                },
                &[payer_seeds],
            ),
            rest,
        )?;
    }

    // 6. Live, exactly once: the launch record is DAMM v2's too, so a token
    //    launches on one AMM only.
    let position_key = position_info.key();
    let record = &mut a.launch_record;
    record.mint = mint;
    record.pool = pool_key;
    record.position = position_key;
    record.launched_at = now;
    record.tokens_bought = tokens_bought;
    record.unpaid_tickets = a.token_state.depositors;
    record.bump = record_bump;
    record.payout_vault_bump = payout_vault_bump;
    record.position_nft_mint_bump = a.dlmm_pool.position_nft_mint_bump;
    record.restart_pending = false;
    record.pulls = 0;
    record.last_pull_at = 0;
    record.amm = AMM_DLMM_PRO;
    record.reserved = [0u8; 50];
    a.token_state.phase = SalePhase::Live;

    emit_cpi!(Launched {
        mint,
        pool: pool_key,
        position: position_key,
        presale_total,
        tokens_bought,
        liquidity,
        // Nothing is locked on DLMM Pro.
        anchor_liquidity: 0,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct DlmmLaunch<'info> {
    /// Pays the fee and the rent of the launch record and the payout vault.
    /// Anyone; Bench's payer in practice.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The token's DLMM Pro record, written by `dlmm_create_pool`: it names
    /// every DLMM Pro account below.
    #[account(
        seeds = [DLMM_POOL_SEED, token_state.mint.as_ref()],
        bump = dlmm_pool.bump
    )]
    pub dlmm_pool: Box<Account<'info, DlmmPool>>,
    /// Created here, so a token launches once, on one AMM.
    #[account(
        init,
        payer = payer,
        space = LaunchRecord::SPACE,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// The whole supply, until it goes into the position.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The trusted sale's deposits.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The tokens the trusted sale buys, until `payout` has handed them out.
    #[account(
        init,
        payer = payer,
        seeds = [PAYOUT_VAULT_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub payout_vault: Box<Account<'info, TokenAccount>>,
    /// Signs the buy; holds lamports only inside this instruction.
    #[account(
        mut,
        seeds = [LAUNCH_PAYER_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_payer: SystemAccount<'info>,
    /// The presale as wrapped SOL; closed again before the instruction ends.
    #[account(
        init,
        payer = payer,
        seeds = [LAUNCH_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = launch_payer,
        token::token_program = token_program
    )]
    pub launch_wsol: Box<Account<'info, TokenAccount>>,
    /// CHECK: the token's pool (the record's); read by the instruction.
    #[account(mut, address = dlmm_pool.pool @ BenchError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the pool's oracle (the record's).
    #[account(mut, address = dlmm_pool.oracle @ BenchError::WrongDlmmAccount)]
    pub oracle: UncheckedAccount<'info>,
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
    /// CHECK: the tick array of the floor (the record's).
    #[account(mut, address = dlmm_pool.tick_array_lower @ BenchError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the tick array of the top (the record's).
    #[account(mut, address = dlmm_pool.tick_array_upper @ BenchError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: the pool's tick array bitmap extension, which may not exist:
    /// passed on only if the pool says it has one, and checked then
    /// (`layout::bitmap_extension_of`).
    #[account(mut)]
    pub bitmap_extension: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's pool authority (address checked).
    #[account(address = DLMM_POOL_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's event authority (address checked).
    #[account(address = DLMM_EVENT_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub dlmm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DLMM Pro program (address checked).
    #[account(address = dlmm_pro::ID @ BenchError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: the SPL Memo program (address checked), which DLMM Pro's swap names.
    #[account(address = MEMO_PROGRAM @ BenchError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}
