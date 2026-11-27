//! The bottom-up fill's instructions (`docs/creator-withdrawal-model.md`,
//! Closing the trusted sale; the arithmetic is in `fill.rs`): after the
//! owner's close, the fill book is opened (`open_fill_book`), every order is
//! revealed into it (`reveal_orders`), and the orders are filled
//! (`fill_orders`); `dlmm_launch` then buys with the fill's total, and
//! `payout` pays the tokens and the refunds. A refund an emptied wallet
//! couldn't take waits in its ticket (`claim_refund`). The book of a close
//! that lapsed is closed (`close_stale_fill_book`).
//!
//! Each `handle_<instruction>` is that instruction's body; its rules are on
//! its entry point in `lib.rs`. All of them are permissionless.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::entrypoint::MAX_PERMITTED_DATA_INCREASE;
use anchor_lang::system_program;
use anchor_lang::AccountsClose;

use super::payout::{close_orders, move_lamports};
use crate::error::BenchError;
use crate::events::{FillBookClosed, OrderRevealed, RefundPaid, SaleFilled};
use crate::wallet::is_plain_wallet;
use crate::fill::{
    fill_curve_m, is_orders_of, orders_size, seal_of, write_orders_header, Orders,
    FILL_ORDERS_DISCRIMINATOR, NO_LIMIT,
};
use crate::state::{DlmmPool, FillBook, FillPhase, Global, SalePhase, Ticket, TokenState};
use crate::{
    DLMM_POOL_SEED, FILL_BOOK_SEED, FILL_ORDERS_SEED, GLOBAL_SEED, REFUND_WAITING,
    REVEAL_DEADLINE, TICKET_SEED, TOKEN_STATE_SEED,
};

/// A closed sale whose close hasn't lapsed: the only kind whose orders are
/// revealed and filled.
fn require_closed(state: &TokenState, now: i64) -> Result<()> {
    require!(state.phase == SalePhase::Closed, BenchError::SaleNotClosed);
    require!(!state.close_lapsed(now), BenchError::CloseLapsed);
    Ok(())
}

pub fn handle_open_fill_book(ctx: Context<OpenFillBook>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require_closed(&ctx.accounts.token_state, now)?;
    let mint = ctx.accounts.token_state.mint;
    let closed_at = ctx.accounts.token_state.closed_at;
    let book = &mut ctx.accounts.fill_book;
    if book.mint == Pubkey::default() {
        // New: one entry for each order in the sale at the close.
        book.mint = mint;
        book.closed_at = closed_at;
        book.capacity = ctx.accounts.token_state.depositors;
        book.count = 0;
        book.phase = FillPhase::Revealing;
        book.curve_m = 0;
        book.next_by_amount = 0;
        book.next_by_level = 0;
        book.active = 0;
        book.in_group = false;
        book.group_level = 0;
        book.stopped_total = 0;
        book.level = 0;
        book.pool = 0;
        book.weight_sum = 0;
        book.total = 0;
        book.total_weight = 0;
        book.refunds = 0;
        book.bump = ctx.bumps.fill_book;
        book.orders_bump = ctx.bumps.fill_orders;
        book.reserved = [0u8; 32];
    }
    require!(book.phase == FillPhase::Revealing, BenchError::RevealClosed);
    let capacity = book.capacity;
    let full = orders_size(capacity);
    let orders = ctx.accounts.fill_orders.to_account_info();
    let payer = ctx.accounts.payer.to_account_info();
    let system = ctx.accounts.system_program.key();
    let rent = Rent::get()?;
    let orders_bump = [book.orders_bump];
    let closed_bytes = closed_at.to_le_bytes();
    let orders_seeds: &[&[u8]] = &[FILL_ORDERS_SEED, mint.as_ref(), &closed_bytes, &orders_bump];

    let (current, target) = if orders.owner == &system_program::ID {
        // Created here, as large as one instruction may make it. Lamports
        // someone sent to the address beforehand count towards its rent.
        (0, full.min(MAX_PERMITTED_DATA_INCREASE))
    } else {
        require!(orders.owner == &crate::ID, BenchError::WrongFillOrders);
        let len = orders.data_len();
        require!(len < full, BenchError::FillBookFull);
        let data = orders.try_borrow_data()?;
        require!(
            data.len() >= 52
                && data[..8] == FILL_ORDERS_DISCRIMINATOR
                && data[8..40] == mint.to_bytes()
                && data[40..48] == closed_bytes,
            BenchError::WrongFillOrders
        );
        (len, full.min(len + MAX_PERMITTED_DATA_INCREASE))
    };
    let needed = rent.minimum_balance(target).saturating_sub(orders.lamports());
    if needed > 0 {
        system_program::transfer(
            CpiContext::new(
                system,
                system_program::Transfer {
                    from: payer,
                    to: orders.clone(),
                },
            ),
            needed,
        )?;
    }
    if current == 0 {
        system_program::allocate(
            CpiContext::new_with_signer(
                system,
                system_program::Allocate {
                    account_to_allocate: orders.clone(),
                },
                &[orders_seeds],
            ),
            target as u64,
        )?;
        system_program::assign(
            CpiContext::new_with_signer(
                system,
                system_program::Assign {
                    account_to_assign: orders.clone(),
                },
                &[orders_seeds],
            ),
            &crate::ID,
        )?;
        let mut data = orders.try_borrow_mut_data()?;
        write_orders_header(&mut data, &mint, closed_at, capacity);
    } else {
        orders.resize(target)?;
    }
    Ok(())
}

pub fn handle_reveal_orders(
    ctx: Context<RevealOrders>,
    levels: Vec<u64>,
    secrets: Vec<[u8; 32]>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require_closed(&ctx.accounts.token_state, now)?;
    let mint = ctx.accounts.token_state.mint;
    let tickets = ctx.remaining_accounts;
    require!(
        levels.len() == tickets.len() && secrets.len() == tickets.len(),
        BenchError::BadRevealData
    );
    let book = &mut ctx.accounts.fill_book;
    require!(book.phase == FillPhase::Revealing, BenchError::RevealClosed);
    let orders_info = ctx.accounts.fill_orders.to_account_info();
    let mut data = orders_info.try_borrow_mut_data()?;
    require!(
        is_orders_of(&data, &mint, book.closed_at, book.capacity),
        BenchError::WrongFillOrders
    );
    let mut orders = Orders::new(&mut data, book.capacity);
    for ((info, level), secret) in tickets.iter().zip(levels).zip(secrets) {
        // A closed or empty ticket is no order: nothing to reveal.
        let Some(ticket) = Ticket::read(info, &mint)? else {
            continue;
        };
        if ticket.amount == 0 {
            continue;
        }
        // A ticket from before levels existed has no seal: no limit.
        let level = if ticket.seal == [0u8; 32] {
            NO_LIMIT
        } else {
            require!(
                seal_of(&mint, &ticket.depositor, level, &secret) == ticket.seal,
                BenchError::WrongSeal
            );
            level
        };
        if orders.insert(book.count as usize, info.key, ticket.amount, level)? {
            book.count = book.count.checked_add(1).ok_or(BenchError::Overflow)?;
            emit!(OrderRevealed {
                mint,
                depositor: ticket.depositor,
                amount: ticket.amount,
                level,
            });
        }
    }
    Ok(())
}

pub fn handle_fill_orders(ctx: Context<FillSale>, max_orders: u32) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require_closed(&ctx.accounts.token_state, now)?;
    let mint = ctx.accounts.token_state.mint;
    let presale_total = ctx.accounts.token_state.presale_total;
    let floor_sqrt_price = ctx.accounts.dlmm_pool.floor_sqrt_price;
    let book = &mut ctx.accounts.fill_book;
    match book.phase {
        FillPhase::Revealing => {
            // Every order is in, or the deadline has passed: the orders
            // nobody revealed by then are refunded in full.
            require!(
                book.count == book.capacity
                    || now >= book.closed_at.saturating_add(REVEAL_DEADLINE),
                BenchError::RevealPending
            );
            require!(book.count > 0, BenchError::NothingRevealed);
            book.curve_m = fill_curve_m(floor_sqrt_price).ok_or(BenchError::Overflow)?;
            book.active = book.count;
            book.phase = FillPhase::Filling;
        }
        FillPhase::Filling => {}
        FillPhase::Filled | FillPhase::Launched => return err!(BenchError::AlreadyFilled),
    }
    let orders_info = ctx.accounts.fill_orders.to_account_info();
    let mut data = orders_info.try_borrow_mut_data()?;
    require!(
        is_orders_of(&data, &mint, book.closed_at, book.capacity),
        BenchError::WrongFillOrders
    );
    let mut orders = Orders::new(&mut data, book.capacity);
    if orders.run(book, max_orders.max(1))? {
        book.total = book.stopped_total;
        book.phase = FillPhase::Filled;
        emit!(SaleFilled {
            mint,
            total: book.total,
            refunds: presale_total
                .checked_sub(book.total)
                .ok_or(BenchError::Overflow)?,
            orders: book.count,
            unrevealed: book
                .capacity
                .checked_sub(book.count)
                .ok_or(BenchError::Overflow)?,
        });
    }
    Ok(())
}

pub fn handle_claim_refund(ctx: Context<ClaimRefund>) -> Result<()> {
    let ticket = &ctx.accounts.ticket;
    // A refund waits alone (`REFUND_WAITING`), or beside tokens that wait too
    // (the ticket stays for `claim_tokens` then).
    let tokens_wait = ticket.tokens_waiting().is_some();
    require!(
        (ticket.seal == REFUND_WAITING || tokens_wait) && ticket.amount > 0,
        BenchError::RefundNotWaiting
    );
    let refund = ticket.amount;
    let mint = ticket.mint;
    let depositor = ticket.depositor;
    let wallet = ctx.accounts.wallet.to_account_info();
    // Only into a plain wallet (the audit's finding S003, 2026-11-26): the
    // refund keeps waiting otherwise.
    require!(is_plain_wallet(&wallet), BenchError::WalletNotPlain);
    let wallet_minimum = Rent::get()?.minimum_balance(wallet.data_len());
    require!(
        wallet.lamports().saturating_add(refund) >= wallet_minimum,
        BenchError::WalletBelowRent
    );
    move_lamports(&ctx.accounts.ticket.to_account_info(), &wallet, refund)?;
    emit!(RefundPaid {
        mint,
        depositor,
        refund,
    });
    if tokens_wait {
        ctx.accounts.ticket.amount = 0;
        return Ok(());
    }
    ctx.accounts
        .ticket
        .close(ctx.accounts.bench_payer.to_account_info())
}

pub fn handle_close_stale_fill_book(ctx: Context<CloseStaleFillBook>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let state = &ctx.accounts.token_state;
    let book = &ctx.accounts.fill_book;
    // Stale: the token's close is another one (a lapse reopened the sale, or
    // it closed again), or this close has lapsed and nobody has settled it
    // yet. A launched book is never stale: it holds the refunds, and the last
    // payout closes it.
    require!(
        book.phase != FillPhase::Launched
            && (book.closed_at != state.closed_at || state.close_lapsed(now)),
        BenchError::FillBookInUse
    );
    let orders = ctx.accounts.fill_orders.to_account_info();
    if orders.owner == &crate::ID {
        close_orders(&orders, &ctx.accounts.bench_payer.to_account_info())?;
    }
    emit!(FillBookClosed {
        mint: book.mint,
        closed_at: book.closed_at,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct OpenFillBook<'info> {
    /// Pays the rent (it goes to Bench's payer when the book closes) and the
    /// fee. Anyone; Bench's payer in practice.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The close's fill book, created by the first call.
    #[account(
        init_if_needed,
        payer = payer,
        space = FillBook::SPACE,
        seeds = [FILL_BOOK_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump
    )]
    pub fill_book: Box<Account<'info, FillBook>>,
    /// The close's orders, created by the first call and grown by the next.
    /// CHECK: the seeds fix the address; created and checked here.
    #[account(
        mut,
        seeds = [FILL_ORDERS_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump
    )]
    pub fill_orders: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevealOrders<'info> {
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        mut,
        seeds = [FILL_BOOK_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.bump
    )]
    pub fill_book: Box<Account<'info, FillBook>>,
    /// CHECK: the seeds fix the address; its bytes are checked
    /// (`fill::is_orders_of`).
    #[account(
        mut,
        seeds = [FILL_ORDERS_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.orders_bump
    )]
    pub fill_orders: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct FillSale<'info> {
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The token's DLMM Pro record, written by `dlmm_create_pool`: its floor
    /// is where the curve starts, as the launch's buy does.
    #[account(
        seeds = [DLMM_POOL_SEED, token_state.mint.as_ref()],
        bump = dlmm_pool.bump
    )]
    pub dlmm_pool: Box<Account<'info, DlmmPool>>,
    #[account(
        mut,
        seeds = [FILL_BOOK_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.bump
    )]
    pub fill_book: Box<Account<'info, FillBook>>,
    /// CHECK: the seeds fix the address; its bytes are checked
    /// (`fill::is_orders_of`).
    #[account(
        mut,
        seeds = [FILL_ORDERS_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.orders_bump
    )]
    pub fill_orders: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClaimRefund<'info> {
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
        seeds = [TICKET_SEED, ticket.mint.as_ref(), ticket.depositor.as_ref()],
        bump = ticket.bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
    /// The depositor's wallet, which gets the refund.
    /// CHECK: the address is the ticket's depositor (checked here); it only
    /// receives.
    #[account(mut, address = ticket.depositor @ BenchError::WrongPayoutWallet)]
    pub wallet: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CloseStaleFillBook<'info> {
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet
    )]
    pub global: Box<Account<'info, Global>>,
    /// Bench's payer: gets the book's rent, whoever paid it.
    /// CHECK: the address is the settings' (checked here); it only receives.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: UncheckedAccount<'info>,
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump,
        constraint = token_state.mint == fill_book.mint @ BenchError::WrongMint
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        mut,
        close = bench_payer,
        seeds = [FILL_BOOK_SEED, fill_book.mint.as_ref(), &fill_book.closed_at.to_le_bytes()],
        bump = fill_book.bump
    )]
    pub fill_book: Box<Account<'info, FillBook>>,
    /// CHECK: the seeds fix the address; closed here.
    #[account(
        mut,
        seeds = [FILL_ORDERS_SEED, fill_book.mint.as_ref(), &fill_book.closed_at.to_le_bytes()],
        bump = fill_book.orders_bump
    )]
    pub fill_orders: UncheckedAccount<'info>,
}
