//! The second step of a launch on Meteora DLMM Pro (`docs/dlmm-pro.md`,
//! section 2, item 2; `docs/creator-withdrawal-model.md`, Presale and launch
//! 3): the whole supply into the program's position, tokens only, and the
//! trusted sale's buy into the payout vault, in one instruction, so nobody
//! trades in between. Then the token is live. For anyone who pays the fee,
//! with no parameter at all.
//!
//! The pool is the one `dlmm_create_pool` recorded for the token, and it must
//! still be closed to everyone but the token state. Where its price stands
//! and what it holds is no longer taken as that step left it. Since DLMM Pro
//! 0.2.0 a swap moves the price for free wherever no liquidity lies, so the
//! first step leaves a guard in the position (`LAUNCH_GUARD_TOKENS`), and
//! between the two steps anyone can have bought some of it or pushed the
//! price below the floor. So this step first takes the guard out, with
//! whatever SOL a stranger paid for tokens, and moves the price of the then
//! empty pool back onto the floor (`back_on_the_floor`). After that the pool
//! is as a launch has always needed it: on the floor's price and tick, empty.
//! A pool whose first step left no guard (a build before the guard) launches
//! the same way, with nothing to take out.
//!
//! How the SOL moves: the fill's total (`FillBook.total`, step 15) is wrapped
//! in `launch_wsol`, which the first step created and this one closes; the
//! buy takes exactly that, never the sale vault's rent or lamports someone
//! sent to it; the rest of the trusted sale, the orders' refunds, moves into
//! the fill book, where `payout` takes them from; what a stranger paid into
//! the pool before the launch goes to the sale vault, the owner's with their
//! first claim or pull, never to whoever sends this step; everything is
//! measured as a difference. The launch reads the fill book's header only,
//! so it costs the same with 1 or 10,000 orders.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Mint, SyncNative, Token, TokenAccount};

use super::cpi::{Pool, Position};
use super::layout::{
    balances, bitmap_extension_of, position_liquidity, token_amount, took_at_most, BenchPool,
    DLMM_EVENT_AUTHORITY, DLMM_POOL_AUTHORITY, MEMO_PROGRAM,
};
use crate::dlmm_pro;
use crate::error::BenchError;
use crate::events::Launched;
use crate::state::{DlmmPool, FillBook, FillPhase, LaunchRecord, SalePhase, TokenState};
use crate::{
    AMM_DLMM_PRO, DLMM_POOL_SEED, FILL_BOOK_SEED, LAUNCH_PAYER_SEED, LAUNCH_SEED,
    LAUNCH_WSOL_SEED, PAYOUT_VAULT_SEED, PRESALE_DUST_LAMPORTS, SALE_VAULT_SEED, SUPPLY_DUST,
    TOKEN_STATE_SEED, TOKEN_VAULT_SEED, WSOL_MINT,
};

pub fn handle_dlmm_launch(ctx: Context<DlmmLaunch>) -> Result<()> {
    let payer_bump = [ctx.bumps.launch_payer];
    let record_bump = ctx.bumps.launch_record;
    let payout_vault_bump = ctx.bumps.payout_vault;
    let now = Clock::get()?.unix_timestamp;
    let a = &mut *ctx.accounts;

    // The sale is closed, its close hasn't lapsed, and its orders are filled
    // (the fill book's seeds name this close): the launch buys with the
    // fill's total, and the rest of the sale is refunded.
    require!(a.token_state.phase == SalePhase::Closed, BenchError::SaleNotClosed);
    require!(!a.token_state.close_lapsed(now), BenchError::CloseLapsed);
    require!(a.fill_book.phase == FillPhase::Filled, BenchError::NotFilled);
    let buy = a.fill_book.total;
    require!(buy > 0, BenchError::EmptySale);
    let refunds = a
        .token_state
        .presale_total
        .checked_sub(buy)
        .ok_or(BenchError::Overflow)?;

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
    let floor_tick = a.dlmm_pool.floor_tick;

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

    // The pool is this token's, as the first step made it, and still closed
    // to everyone but the token state. A pool DLMM Pro has opened (its price
    // reached the top) can't launch: there anyone can have added liquidity.
    let opening = standing(
        &pool_info,
        &mint,
        &reserve_x.key(),
        &reserve_y.key(),
        &token_state_key,
        floor_sqrt_price,
    )?;
    // Anyone can have paid for the pool's bitmap extension since: it is
    // named exactly when the pool says it has one.
    let extension = bitmap_extension_of(opening.has_bitmap_extension, &bitmap_extension, &pool_key)?;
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

    // 1. Wrap the presale: exactly the fill's total, never the refunds, the
    //    vault's rent or lamports someone sent to it.
    system_program::transfer(
        CpiContext::new_with_signer(
            system.key(),
            system_program::Transfer {
                from: sale_vault.clone(),
                to: launch_wsol.clone(),
            },
            &[sale_seeds],
        ),
        buy,
    )?;
    token::sync_native(CpiContext::new(
        token_program.key(),
        SyncNative {
            account: launch_wsol.clone(),
        },
    ))?;

    // 2. The guard out of the position and the price back on the floor,
    //    whatever anyone did in the pool since the first step. What a
    //    stranger paid for tokens of the guard comes out as wrapped SOL.
    let strangers_sol = back_on_the_floor(
        &pool,
        &position,
        &oracle,
        &memo_program,
        &token_state,
        &token_vault,
        &launch_payer,
        &launch_wsol,
        [&lower, &upper],
        &token_state_key,
        floor_sqrt_price,
        floor_tick,
        state_seeds,
        payer_seeds,
    )?;

    // The pool as a launch needs it: still this token's and closed, on the
    // floor's price and in the floor's tick, and empty, the position too.
    // Nobody but the token state can add anything, so anything else means
    // DLMM Pro has changed.
    let before_launch = standing(
        &pool_info,
        &mint,
        &reserve_x.key(),
        &reserve_y.key(),
        &token_state_key,
        floor_sqrt_price,
    )?;
    require!(
        before_launch.sqrt_price == floor_sqrt_price
            && before_launch.tick == floor_tick
            && before_launch.liquidity == 0
            && position_liquidity(&position_info)? == 0,
        BenchError::UnexpectedDlmmPool
    );

    // 3. The whole supply into the position, tokens only, from the floor up
    //    (less what a stranger bought of the guard). DLMM Pro deposits the
    //    largest liquidity the supply funds, so a few base units of rounding
    //    may stay in the vault.
    let before_add = balances(&token_vault, &launch_wsol, &token_state_key)?;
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
    let after_add = balances(&token_vault, &launch_wsol, &token_state_key)?;
    took_at_most(before_add, after_add, supply, 0)?;
    require!(after_add.0 <= SUPPLY_DUST, BenchError::SupplyNotInPool);
    let liquidity = BenchPool::read(&pool_info)?.liquidity;

    // 4. The trusted sale's buy, before anyone else can trade: the same
    //    instruction that put the supply in.
    let payout_before = token_amount(&payout_vault)?;
    pool.swap(
        &oracle,
        &memo_program,
        &launch_wsol,
        &payout_vault,
        &launch_payer,
        &[&lower, &upper],
        buy,
        1,
        &[payer_seeds],
    )?;
    let after_buy = balances(&token_vault, &launch_wsol, &token_state_key)?;
    took_at_most(after_add, after_buy, 0, buy)?;

    // 5. The buy used the whole presale (dust aside) and bought tokens. Both
    //    are differences, so lamports sent beforehand don't count.
    let used = after_add
        .1
        .checked_sub(after_buy.1)
        .ok_or(BenchError::Overflow)?;
    let unused = buy
        .checked_sub(used)
        .ok_or(BenchError::PresaleNotFullyUsed)?;
    require!(unused <= PRESALE_DUST_LAMPORTS, BenchError::PresaleNotFullyUsed);
    let tokens_bought = token_amount(&payout_vault)?
        .checked_sub(payout_before)
        .ok_or(BenchError::Overflow)?;
    require!(tokens_bought > 0, BenchError::NothingBought);

    // 6. Unwrap what's left. The presale's dust and what a stranger paid
    //    into the pool before the launch go to the sale vault (the owner's
    //    with their first claim or pull); the rest goes back to the fee
    //    payer: the account's rent, which the first step's payer lent, and
    //    anything sent to the account itself.
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: launch_wsol.clone(),
            destination: launch_payer.clone(),
            authority: launch_payer.clone(),
        },
        &[payer_seeds],
    ))?;
    let to_the_sale_vault = unused.checked_add(strangers_sol).ok_or(BenchError::Overflow)?;
    if to_the_sale_vault > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system.key(),
                system_program::Transfer {
                    from: launch_payer.clone(),
                    to: sale_vault.clone(),
                },
                &[payer_seeds],
            ),
            to_the_sale_vault,
        )?;
    }
    // The refunds into the fill book, for the payouts: what's left in the
    // sale vault after this is its rent, the buy's dust, what a stranger paid
    // into the pool and anything sent to the vault directly, which go to the
    // owner with their first claim or pull.
    if refunds > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system.key(),
                system_program::Transfer {
                    from: sale_vault.clone(),
                    to: a.fill_book.to_account_info(),
                },
                &[sale_seeds],
            ),
            refunds,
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

    // 7. Live, exactly once: the launch record is created here, so this
    //    step can't run twice for a token.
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
    record.filled_total = buy;
    record.parked_tokens = 0;
    record.reserved = [0u8; 34];
    a.token_state.phase = SalePhase::Live;
    a.fill_book.refunds = refunds;
    a.fill_book.phase = FillPhase::Launched;

    emit_cpi!(Launched {
        mint,
        pool: pool_key,
        position: position_key,
        presale_total: buy,
        tokens_bought,
        liquidity,
        // Nothing of the position is locked.
        anchor_liquidity: 0,
        refunds,
    });
    Ok(())
}

/// Where a token's pool stands, as the launch reads it.
struct Standing {
    has_bitmap_extension: bool,
    sqrt_price: u128,
    /// The tick the pool counts its price in (`BenchPool::tick_current_id`).
    tick: i32,
    liquidity: u128,
}

/// Reads the pool and holds it to the token: the token's mint against
/// wrapped SOL, the record's two reserves, Bench's access rule with its
/// target not reached (closed to everyone but the token state), and the
/// record's floor as its starting price. Else `UnexpectedDlmmPool`.
#[inline(never)]
fn standing(
    pool: &AccountInfo,
    mint: &Pubkey,
    reserve_x: &Pubkey,
    reserve_y: &Pubkey,
    token_state: &Pubkey,
    floor_sqrt_price: u128,
) -> Result<Standing> {
    let read = BenchPool::read(pool)?;
    require!(
        read.token_x_mint == *mint
            && read.token_y_mint == WSOL_MINT
            && read.reserve_x == *reserve_x
            && read.reserve_y == *reserve_y
            && read.is_closed_to(token_state)
            && read.init_sqrt_price == floor_sqrt_price,
        BenchError::UnexpectedDlmmPool
    );
    Ok(Standing {
        has_bitmap_extension: read.has_bitmap_extension,
        sqrt_price: read.sqrt_price,
        tick: read.tick_current_id,
        liquidity: read.liquidity,
    })
}

/// Takes the launch's guard out of the position and moves the price of the
/// then empty pool back onto the floor, so that the launch starts where it
/// always has, whatever anyone did in the pool since `dlmm_create_pool`.
/// Returns the wrapped SOL the removal brought: what strangers paid for
/// tokens of the guard, now in `launch_wsol`.
///
/// - **The guard out.** Everything in the position, the pull's call
///   (`remove_all`): the tokens to the vault, the SOL to `launch_wsol`. Left
///   out for an empty position (a pool from before the guard). Afterwards
///   the position holds nothing; and since only the token state may add
///   liquidity or place an order in a closed pool, neither does the pool.
/// - **Down to the floor,** if the price is above it: a free move
///   (`move_price`), tokens offered, limit on the floor's tick. It ends on
///   the floor's price, with the pool counting it in the tick below.
/// - **Up onto the floor,** if the price is below it, or on it and counted
///   in another tick: a free move, wrapped SOL offered, limit on the floor's
///   tick. It ends on the floor's price and in the floor's tick, the only
///   state in which DLMM Pro counts the supply added next as in range.
///
/// Nothing may leave the vault or `launch_wsol` in any of the three
/// (`took_at_most`): a move that found something to trade against takes the
/// base unit it offers, and the launch is refused. Where the price ended is
/// the caller's to check.
#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn back_on_the_floor<'info>(
    pool: &Pool<'_, 'info>,
    position: &Position<'_, 'info>,
    oracle: &AccountInfo<'info>,
    memo_program: &AccountInfo<'info>,
    token_state: &AccountInfo<'info>,
    token_vault: &AccountInfo<'info>,
    launch_payer: &AccountInfo<'info>,
    launch_wsol: &AccountInfo<'info>,
    tick_arrays: [&AccountInfo<'info>; 2],
    token_state_key: &Pubkey,
    floor_sqrt_price: u128,
    floor_tick: i32,
    state_seeds: &[&[u8]],
    payer_seeds: &[&[u8]],
) -> Result<u64> {
    let mut held = balances(token_vault, launch_wsol, token_state_key)?;
    let mut strangers_sol = 0;
    if position_liquidity(position.position)? > 0 {
        pool.remove_all(
            position,
            memo_program,
            token_state,
            token_vault,
            launch_wsol,
            tick_arrays,
            &[state_seeds],
        )?;
        let after = balances(token_vault, launch_wsol, token_state_key)?;
        took_at_most(held, after, 0, 0)?;
        strangers_sol = after.1.checked_sub(held.1).ok_or(BenchError::Overflow)?;
        held = after;
        require!(
            position_liquidity(position.position)? == 0,
            BenchError::UnexpectedDlmmPool
        );
    }

    if BenchPool::read(pool.pool)?.sqrt_price > floor_sqrt_price {
        pool.move_price(
            oracle,
            memo_program,
            token_vault,
            launch_wsol,
            token_state,
            floor_tick,
            &[state_seeds],
        )?;
        let after = balances(token_vault, launch_wsol, token_state_key)?;
        took_at_most(held, after, 0, 0)?;
        held = after;
    }

    let moved = BenchPool::read(pool.pool)?;
    if moved.sqrt_price != floor_sqrt_price || moved.tick_current_id != floor_tick {
        pool.move_price(
            oracle,
            memo_program,
            launch_wsol,
            token_vault,
            launch_payer,
            floor_tick,
            &[payer_seeds],
        )?;
        let after = balances(token_vault, launch_wsol, token_state_key)?;
        took_at_most(held, after, 0, 0)?;
    }
    Ok(strangers_sol)
}

#[event_cpi]
#[derive(Accounts)]
pub struct DlmmLaunch<'info> {
    /// Pays the fee and the rent of the launch record and the payout vault.
    /// Anyone; Bench's payer in practice.
    #[account(mut)]
    pub payer: Signer<'info>,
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
    /// Created here, so a token launches once.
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
    /// The supply: all of it once the guard is back, until it goes into the
    /// position.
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
    /// Signs the buy, and a move of the price up onto the floor; holds
    /// lamports only inside this instruction.
    #[account(
        mut,
        seeds = [LAUNCH_PAYER_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_payer: SystemAccount<'info>,
    /// The presale as wrapped SOL: created by `dlmm_create_pool` (here, for a
    /// pool from before that step created it), closed before this
    /// instruction ends.
    #[account(
        init_if_needed,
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
    /// The pool's tick array bitmap extension, which may not exist: passed
    /// on only if the pool says it has one, and checked then
    /// (`layout::bitmap_extension_of`).
    /// CHECK: held to the pool's own when it is passed on.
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
    /// This close's fill book: the total the launch buys with; it takes the
    /// refunds. Last, so the accounts before it keep their places.
    #[account(
        mut,
        seeds = [FILL_BOOK_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.bump
    )]
    pub fill_book: Box<Account<'info, FillBook>>,
}
