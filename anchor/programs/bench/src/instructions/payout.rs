//! The payout (`docs/creator-withdrawal-model.md`, Presale and launch 4 and
//! Launch reliability 5): after the launch, each depositor gets their tokens
//! and, in SOL, the part of their order the fill didn't take, in
//! permissionless batches.
//!
//! The launch reads neither a ticket nor an order, so it costs the same with
//! 1 or 10,000 depositors; this instruction hands the tokens and the refunds
//! out afterwards, as many tickets per transaction as fit.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_lang::AccountsClose;
use anchor_spl::token::{self, CloseAccount, Token, TokenAccount, Transfer};

use crate::events::{PaidOut, PayoutCompleted, RefundWaiting, TokensClaimed, TokensWaiting};
use crate::wallet::is_plain_wallet;
use crate::fill::{is_orders_of, tokens_of, Orders};
use crate::state::{FillBook, FillPhase, Global, LaunchRecord, Ticket, TokenState};
use crate::{
    BenchError, FILL_BOOK_SEED, FILL_ORDERS_SEED, GLOBAL_SEED, LAUNCH_SEED, PAYOUT_VAULT_SEED,
    REFUND_WAITING, TICKET_SEED, TOKEN_STATE_SEED, TOKEN_VAULT_SEED,
};

/// A ticket this batch pays.
struct Paid<'info> {
    ticket: &'info AccountInfo<'info>,
    wallet: &'info AccountInfo<'info>,
    destination: &'info AccountInfo<'info>,
    tokens: u64,
    refund: u64,
    /// The wallet can't take the refund yet: it stays in the ticket.
    waits: bool,
    /// The token account can't take the tokens safely: they stay in the
    /// payout vault, owed by the ticket, for `claim_tokens`.
    parked: bool,
}

/// Pays one batch. `ctx.remaining_accounts` come in threes `[ticket, wallet,
/// destination]`: the ticket and the destination writable, and the wallet
/// writable when its refund goes into it; any other count fails with
/// `OddPayoutAccounts`.
///
/// Per three:
/// - a ticket that no longer exists (closed: the System Program owns it and
///   it has no data), holds 0, or whose refund already waits in it is
///   skipped without an error, so a resent batch is harmless;
/// - otherwise the ticket must be this program's `Ticket` for this mint, else
///   `WrongPayoutTicket`, and the wallet its depositor's, else
///   `WrongPayoutWallet`;
/// - a revealed order (in the close's orders, found by its ticket's address)
///   gets `floor(weight * tokens_bought / total weight)` tokens and
///   `amount - fill` back in SOL; an order nobody revealed gets its whole
///   amount back and no tokens;
/// - tokens go only to the depositor's associated token account of this mint
///   (classic SPL Token), else `WrongPayoutDestination`; it isn't checked
///   when there are no tokens;
/// - the ticket is written back BEFORE any transfer, so a ticket named twice
///   in one batch is paid once;
/// - `launch_record.unpaid_tickets` goes down by one.
///
/// A refund the wallet can't take now waits in the ticket: its amount becomes
/// the refund, its seal `REFUND_WAITING`, and `claim_refund` pays it later.
/// The ticket counts as paid. A wallet can't take it when it would hold less
/// than its rent minimum, as an emptied wallet would, or when it isn't a
/// plain wallet any more (`wallet::is_plain_wallet`; the audit's finding
/// S003, 2026-11-26), since another program, or a nonce's authority, could
/// then take what's paid into it.
///
/// Tokens the account can't take safely wait too (the second review's H-04
/// and the first review's H015, 2026-11-27): when the account isn't there
/// (never opened, or closed by its holder), is held by another wallet, or
/// has a delegate or a close authority (`clean_for`), or when the depositor's
/// wallet isn't an account of the System Program any more (a multisig of SPL
/// Token's acts for it then). A delegate could move
/// whatever arrives without the depositor, and one signature from a copied
/// session sets it for good. The tokens then stay in the payout vault: the
/// ticket's seal becomes `Ticket::tokens_waiting_seal(tokens)` (its amount
/// keeps any refund that waits), `launch_record.parked_tokens` grows by
/// them, and `claim_tokens` pays them once the depositor has a clean
/// account. The ticket counts as paid, so a stuck account no longer holds up
/// the last payout.
///
/// Order matters: every transfer by a call (CPI) comes first; only then do
/// lamports move directly (the refunds out of the fill book, the paid
/// tickets' rent to Bench's payer). Changing lamports directly before a CPI
/// fails the runtime's balance check unless every changed account is part of
/// that CPI.
///
/// When `unpaid_tickets` reaches 0: what's left in the payout vault beyond the
/// tokens that wait (the flooring dust) goes to the token vault, the payout
/// vault closes (its rent to Bench's payer) unless tokens wait in it,
/// `PayoutCompleted` is emitted, and, after every other move, the fill book
/// and its orders close, their rent to Bench's payer. With tokens waiting,
/// the last `claim_tokens` closes the payout vault.
pub fn handle_payout<'info>(ctx: Context<'info, Payout<'info>>) -> Result<()> {
    let remaining = ctx.remaining_accounts;
    require!(remaining.len().is_multiple_of(3), BenchError::OddPayoutAccounts);
    let a = ctx.accounts;

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    require!(a.fill_book.phase == FillPhase::Launched, BenchError::NotFilled);
    let tokens_bought = a.launch_record.tokens_bought;
    let total_weight = a.fill_book.total_weight;
    let count = a.fill_book.count as usize;
    let wallet_minimum = Rent::get()?.minimum_balance(0);
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];

    let mut unpaid = a.launch_record.unpaid_tickets;
    let mut parked_tokens = a.launch_record.parked_tokens;
    let mut paid: Vec<Paid<'info>> = Vec::with_capacity(remaining.len() / 3);

    // 1. What each ticket gets, and the tickets marked paid. Nothing here
    //    moves tokens or lamports.
    {
        let orders_info = a.fill_orders.to_account_info();
        let mut data = orders_info.try_borrow_mut_data()?;
        require!(
            is_orders_of(&data, &mint, a.fill_book.closed_at, a.fill_book.capacity),
            BenchError::WrongFillOrders
        );
        let orders = Orders::new(&mut data, a.fill_book.capacity);
        for three in remaining.chunks_exact(3) {
            let (ticket_info, wallet, destination) = (&three[0], &three[1], &three[2]);
            // Already paid (closed), emptied by a withdrawal before the close,
            // or its refund or its tokens wait in it: nothing to do.
            let Some(ticket) = Ticket::read(ticket_info, &mint)? else {
                continue;
            };
            if ticket.amount == 0 || ticket.seal == REFUND_WAITING || ticket.tokens_waiting().is_some() {
                continue;
            }
            require!(
                ticket_info.is_writable && destination.is_writable,
                anchor_lang::error::ErrorCode::ConstraintMut
            );
            require!(wallet.key == &ticket.depositor, BenchError::WrongPayoutWallet);
            let (tokens, filled) = match orders.find(count, ticket_info.key) {
                Some(i) => (
                    tokens_of(orders.weight(i), tokens_bought, total_weight)?,
                    orders.fill(i),
                ),
                None => (0, 0),
            };
            let refund = ticket
                .amount
                .checked_sub(filled)
                .ok_or(BenchError::Overflow)?;
            let waits = refund > 0
                && (!is_plain_wallet(wallet)
                    || wallet.lamports().saturating_add(refund) < wallet_minimum);
            // The wallet is written only when its refund goes into it (step
            // 4). A wallet the runtime keeps read-only, a program's account
            // passed as writable, is never plain, so its refund waits in the
            // ticket instead and the batch still lands (the verification
            // round's R-H015-V1).
            require!(
                refund == 0 || waits || wallet.is_writable,
                anchor_lang::error::ErrorCode::ConstraintMut
            );
            // The wallet must still be the System Program's too: SPL Token
            // lets the signers of a multisig act for a holder that is a
            // Token-program account of a multisig's size, so a wallet made
            // one (`Allocate`, `Assign`, `InitializeMultisig2`, all signed by
            // its own key, a copied session's will do) hands every token
            // account it holds to the multisig's signers, though none of them
            // shows a delegate. A wallet assigned to another program could be
            // made one later without its key.
            let parked = tokens > 0
                && (!destination_takes(destination, &mint, &ticket.depositor)?
                    || *wallet.owner != system_program::ID);

            // Paid from here on: the ticket is written back first, so the
            // same ticket named again reads as empty or as waiting.
            let mut written = ticket.clone();
            written.amount = if waits { refund } else { 0 };
            if parked {
                written.seal = Ticket::tokens_waiting_seal(tokens);
                parked_tokens = parked_tokens.checked_add(tokens).ok_or(BenchError::Overflow)?;
            } else if waits {
                written.seal = REFUND_WAITING;
            }
            write_ticket(ticket_info, &written)?;
            unpaid = unpaid.checked_sub(1).ok_or(BenchError::Overflow)?;
            emit!(PaidOut {
                mint,
                depositor: ticket.depositor,
                deposit: ticket.amount,
                tokens,
                filled,
                refund,
            });
            if waits {
                emit!(RefundWaiting {
                    mint,
                    depositor: ticket.depositor,
                    refund,
                });
            }
            if parked {
                emit!(TokensWaiting {
                    mint,
                    depositor: ticket.depositor,
                    tokens,
                });
            }
            paid.push(Paid {
                ticket: ticket_info,
                wallet,
                destination,
                tokens,
                refund,
                waits,
                parked,
            });
        }
    }
    a.launch_record.unpaid_tickets = unpaid;
    a.launch_record.parked_tokens = parked_tokens;

    // 2. The token transfers. Still nothing moves lamports.
    for entry in paid.iter().filter(|entry| entry.tokens > 0 && !entry.parked) {
        token::transfer(
            CpiContext::new_with_signer(
                a.token_program.key(),
                Transfer {
                    from: a.payout_vault.to_account_info(),
                    to: entry.destination.clone(),
                    authority: a.token_state.to_account_info(),
                },
                &[state_seeds],
            ),
            entry.tokens,
        )?;
    }

    // 3. Everyone is paid: the flooring dust joins the unsold tokens, and the
    //    payout vault closes unless tokens wait in it. Still CPIs only.
    if unpaid == 0 {
        a.payout_vault.reload()?;
        let dust = a
            .payout_vault
            .amount
            .checked_sub(parked_tokens)
            .ok_or(BenchError::Overflow)?;
        if dust > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    Transfer {
                        from: a.payout_vault.to_account_info(),
                        to: a.token_vault.to_account_info(),
                        authority: a.token_state.to_account_info(),
                    },
                    &[state_seeds],
                ),
                dust,
            )?;
        }
        if parked_tokens == 0 {
            token::close_account(CpiContext::new_with_signer(
                a.token_program.key(),
                CloseAccount {
                    account: a.payout_vault.to_account_info(),
                    destination: a.bench_payer.to_account_info(),
                    authority: a.token_state.to_account_info(),
                },
                &[state_seeds],
            ))?;
        }
        emit!(PayoutCompleted { mint, dust });
    }

    // 4. Only now, after the last CPI, lamports move directly: each refund
    //    out of the fill book, to the wallet or into the ticket where it
    //    waits; then the paid tickets close, their rent to Bench's payer,
    //    which paid it.
    let book_info = a.fill_book.to_account_info();
    let bench_payer = a.bench_payer.to_account_info();
    for entry in &paid {
        if entry.refund > 0 {
            let to = if entry.waits { entry.ticket } else { entry.wallet };
            move_lamports(&book_info, to, entry.refund)?;
            a.fill_book.refunds = a
                .fill_book
                .refunds
                .checked_sub(entry.refund)
                .ok_or(BenchError::Overflow)?;
        }
    }
    for entry in paid.iter().filter(|entry| !entry.waits && !entry.parked) {
        Account::<Ticket>::try_from(entry.ticket)?.close(bench_payer.clone())?;
    }

    // 5. The last payout closes the fill book and its orders: every refund
    //    has left the book by now (paid, or waiting in its ticket).
    if unpaid == 0 {
        require!(a.fill_book.refunds == 0, BenchError::Overflow);
        close_orders(&a.fill_orders.to_account_info(), &bench_payer)?;
        a.fill_book.close(bench_payer)?;
    }
    Ok(())
}

/// Moves `lamports` from `from`, an account of this program, to `to`.
pub(crate) fn move_lamports(from: &AccountInfo, to: &AccountInfo, lamports: u64) -> Result<()> {
    let left = from
        .lamports()
        .checked_sub(lamports)
        .ok_or(BenchError::Overflow)?;
    let credited = to
        .lamports()
        .checked_add(lamports)
        .ok_or(BenchError::Overflow)?;
    **from.try_borrow_mut_lamports()? = left;
    **to.try_borrow_mut_lamports()? = credited;
    Ok(())
}

/// Closes a close's orders account (an account of this program without
/// Anchor's layout): its lamports to `to`, its data gone, back to the
/// System Program.
pub(crate) fn close_orders(orders: &AccountInfo, to: &AccountInfo) -> Result<()> {
    let lamports = orders.lamports();
    move_lamports(orders, to, lamports)?;
    orders.assign(&system_program::ID);
    orders.resize(0)?;
    Ok(())
}

/// The associated token program: its address for a wallet and a mint is the
/// wallet's standard account of that token, the one Bench's pages use.
pub const ASSOCIATED_TOKEN_PROGRAM: Pubkey =
    pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/// Whether the payout can pay the tokens into `info` now: true for a clean
/// account (`clean_for`), false when they must wait (`claim_tokens`).
///
/// The account must be the depositor's associated token account of `mint`
/// (classic SPL Token), else `WrongPayoutDestination`. Only that one: anyone
/// may send a payout, and any other token account of theirs, which anyone can
/// open for them, would leave their tokens where Bench's trades don't look
/// (decided 2026-11-13, step 10). The tokens wait when it isn't there (never
/// opened, or closed by its holder: the System Program owns the address and
/// it has no data), or isn't clean.
fn destination_takes(info: &AccountInfo, mint: &Pubkey, depositor: &Pubkey) -> Result<bool> {
    require!(*info.key == associated_address(depositor, mint), BenchError::WrongPayoutDestination);
    if info.owner == &system_program::ID && info.data_is_empty() {
        return Ok(false);
    }
    require!(info.owner == &token::ID, BenchError::WrongPayoutDestination);
    let data = info.try_borrow_data()?;
    // Unpacking checks the size and that the account is initialized. The
    // address fixes the mint: only the associated token program can create an
    // account there, and only of that mint. The holder can still have changed
    // (classic SPL Token lets the holder hand the account to another wallet).
    let account = TokenAccount::try_deserialize(&mut &data[..])
        .map_err(|_| error!(BenchError::WrongPayoutDestination))?;
    Ok(clean_for(&account, depositor))
}

/// `depositor`'s associated token account of `mint` (classic SPL Token).
pub(crate) fn associated_address(depositor: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[depositor.as_ref(), token::ID.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM,
    )
    .0
}

/// A token account the depositor's tokens can be paid into safely: held by
/// the depositor, with no delegate (who could move whatever arrives, without
/// them) and no close authority (who could close it once it is empty, or
/// lock a wrapped-SOL account).
pub(crate) fn clean_for(account: &TokenAccount, depositor: &Pubkey) -> bool {
    account.owner == *depositor && account.delegate.is_none() && account.close_authority.is_none()
}

/// Writes `ticket` back into its account.
fn write_ticket(info: &AccountInfo, ticket: &Ticket) -> Result<()> {
    let mut data = info.try_borrow_mut_data()?;
    let mut writer: &mut [u8] = &mut data;
    ticket.try_serialize(&mut writer)
}

/// Permissionless: any fee payer may send it. A depositor's token account is
/// theirs to open, and Bench's deposit opens it (the second review's H-11,
/// 2026-11-27: Bench's payer no longer pays a depositor's token account);
/// where it isn't there, their tokens wait.
#[derive(Accounts)]
pub struct Payout<'info> {
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet
    )]
    pub global: Box<Account<'info, Global>>,
    /// Bench's payer, which paid the tickets' and the fill book's rent and
    /// gets it back. What kind of account it is isn't checked, so the payer's
    /// own key can't block a payout by handing its account to another
    /// program; and only a key that confirmed (`accept_bench_payer`) can be
    /// the payer.
    /// CHECK: the address is the settings' (checked here); it only receives.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: UncheckedAccount<'info>,
    /// The token's state: the payout vault's authority. Its `closed_at` is
    /// the close the token launched from, which the fill book is for.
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
        bump = token_state.token_vault_bump,
        // Whole: the token state's, with no delegate and no close authority
        // (the first review's H012; `dlmm::layout::token_vault_intact` checks
        // the same after every call into DLMM Pro).
        constraint = token_vault.owner == token_state.key()
            && token_vault.delegate.is_none()
            && token_vault.close_authority.is_none() @ BenchError::VaultNotIntact
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    /// The launch's fill book: the total weight, and the refunds in its
    /// lamports.
    #[account(
        mut,
        seeds = [FILL_BOOK_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.bump
    )]
    pub fill_book: Box<Account<'info, FillBook>>,
    /// The launch's orders: each one's fill and weight.
    /// CHECK: the seeds fix the address; its bytes are checked
    /// (`fill::is_orders_of`).
    #[account(
        mut,
        seeds = [FILL_ORDERS_SEED, token_state.mint.as_ref(), &token_state.closed_at.to_le_bytes()],
        bump = fill_book.orders_bump
    )]
    pub fill_orders: UncheckedAccount<'info>,
}

/// Pays the tokens that wait in a ticket into a clean token account of the
/// depositor's (`clean_for`). Anyone can send it into the depositor's
/// associated token account, the one Bench's pages trade from, as the payout
/// pays only there (decided 2026-11-13, step 10). Into any other account of
/// theirs only with the depositor's signature, so a depositor whose
/// associated account was handed away, or carries someone else's close
/// authority, can still be paid, and nobody else can send their tokens where
/// Bench's pages don't trade from.
///
/// The ticket's seal goes back to `REFUND_WAITING` when a refund still waits
/// in it, for `claim_refund`; otherwise the ticket closes, its rent to
/// Bench's payer. `launch_record.parked_tokens` goes down by the tokens. The
/// last claim after the last payout empties the payout vault into the token
/// vault (anything sent to it since) and closes it, its rent to Bench's
/// payer.
pub fn handle_claim_tokens(ctx: Context<ClaimTokens>) -> Result<()> {
    let a = ctx.accounts;
    let tokens = a.ticket.tokens_waiting().ok_or(BenchError::TokensNotWaiting)?;
    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let depositor = a.ticket.depositor;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];

    token::transfer(
        CpiContext::new_with_signer(
            a.token_program.key(),
            Transfer {
                from: a.payout_vault.to_account_info(),
                to: a.destination.to_account_info(),
                authority: a.token_state.to_account_info(),
            },
            &[state_seeds],
        ),
        tokens,
    )?;
    let parked = a
        .launch_record
        .parked_tokens
        .checked_sub(tokens)
        .ok_or(BenchError::Overflow)?;
    a.launch_record.parked_tokens = parked;
    emit!(TokensClaimed {
        mint,
        depositor,
        tokens,
        destination: a.destination.key(),
    });

    if parked == 0 && a.launch_record.unpaid_tickets == 0 {
        a.payout_vault.reload()?;
        let left = a.payout_vault.amount;
        if left > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    Transfer {
                        from: a.payout_vault.to_account_info(),
                        to: a.token_vault.to_account_info(),
                        authority: a.token_state.to_account_info(),
                    },
                    &[state_seeds],
                ),
                left,
            )?;
        }
        token::close_account(CpiContext::new_with_signer(
            a.token_program.key(),
            CloseAccount {
                account: a.payout_vault.to_account_info(),
                destination: a.bench_payer.to_account_info(),
                authority: a.token_state.to_account_info(),
            },
            &[state_seeds],
        ))?;
    }

    if a.ticket.amount > 0 {
        a.ticket.seal = REFUND_WAITING;
        Ok(())
    } else {
        a.ticket.close(a.bench_payer.to_account_info())
    }
}

/// Accounts of `claim_tokens`.
#[derive(Accounts)]
pub struct ClaimTokens<'info> {
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet
    )]
    pub global: Box<Account<'info, Global>>,
    /// Bench's payer, which paid the ticket's and the payout vault's rent and
    /// gets it back.
    /// CHECK: the address is the settings' (checked here); it only receives.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: UncheckedAccount<'info>,
    /// The token's state: the payout vault's authority.
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump,
        constraint = token_state.mint == ticket.mint @ BenchError::WrongMint
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        mut,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    /// The tokens that wait.
    #[account(
        mut,
        seeds = [PAYOUT_VAULT_SEED, token_state.mint.as_ref()],
        bump = launch_record.payout_vault_bump
    )]
    pub payout_vault: Box<Account<'info, TokenAccount>>,
    /// The token vault: gets what's left in the payout vault at the end.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump,
        constraint = token_vault.owner == token_state.key()
            && token_vault.delegate.is_none()
            && token_vault.close_authority.is_none() @ BenchError::VaultNotIntact
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut,
        seeds = [TICKET_SEED, ticket.mint.as_ref(), ticket.depositor.as_ref()],
        bump = ticket.bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
    /// The ticket's depositor. Signs only to have the tokens paid into an
    /// account other than their associated one (`destination`). Still an
    /// account of the System Program: one that SPL Token could take for a
    /// multisig would let others move what it holds (`handle_payout`).
    /// CHECK: the address is the ticket's depositor, and its owner the System
    /// Program (both checked here); nothing else is read from it.
    #[account(
        address = ticket.depositor @ BenchError::WrongPayoutWallet,
        constraint = *depositor.owner == system_program::ID @ BenchError::WalletNotSystemOwned
    )]
    pub depositor: UncheckedAccount<'info>,
    /// A token account of the mint, held by the ticket's depositor, with no
    /// delegate and no close authority: their associated one, or with their
    /// signature any other.
    #[account(
        mut,
        constraint = destination.mint == ticket.mint
            && clean_for(&destination, &ticket.depositor) @ BenchError::DestinationNotClean,
        constraint = depositor.is_signer
            || destination.key() == associated_address(&ticket.depositor, &ticket.mint)
            @ BenchError::OtherAccountNeedsDepositor
    )]
    pub destination: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}
