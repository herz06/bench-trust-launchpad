//! The payout (`docs/creator-withdrawal-model.md`, Presale and launch 4 and
//! Launch reliability 5): after the launch, each depositor gets their share of
//! the tokens the presale swap bought, in permissionless batches.
//!
//! The launch never reads a ticket, so it costs the same with 1 or 10,000
//! depositors; this instruction hands the tokens out afterwards, as many
//! tickets per transaction as fit.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Token, TokenAccount, Transfer};

use crate::events::{PaidOut, PayoutCompleted};
use crate::state::{Global, LaunchRecord, Ticket, TokenState};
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
/// - the destination must be the depositor's associated token account of this
///   mint (classic SPL Token), initialized and owned by `ticket.depositor`,
///   else `WrongPayoutDestination`;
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
    let remaining = ctx.remaining_accounts;
    require!(remaining.len().is_multiple_of(2), BenchError::OddPayoutAccounts);
    let a = ctx.accounts;

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    // The frozen trusted sale and what its swap bought: every share's divisor
    // and multiplier.
    let presale_total = a.token_state.presale_total;
    let tokens_bought = a.launch_record.tokens_bought;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];

    let mut unpaid = a.launch_record.unpaid_tickets;
    let mut paid: Vec<&'info AccountInfo<'info>> = Vec::with_capacity(remaining.len() / 2);

    // 1. The transfers. Nothing here changes lamports.
    for pair in remaining.chunks_exact(2) {
        let (ticket_info, destination) = (&pair[0], &pair[1]);
        // Already paid (closed), or emptied by a withdrawal before the close:
        // nothing to do.
        let Some(ticket) = read_ticket(ticket_info, &mint)? else {
            continue;
        };
        if ticket.amount == 0 {
            continue;
        }
        require!(
            ticket_info.is_writable && destination.is_writable,
            anchor_lang::error::ErrorCode::ConstraintMut
        );
        check_destination(destination, &mint, &ticket.depositor)?;
        let tokens = share(ticket.amount, tokens_bought, presale_total)?;

        // Paid from here on: the ticket's amount is zeroed in the account
        // itself first, so the same ticket named again reads as empty.
        clear_amount(ticket_info, &ticket)?;
        unpaid = unpaid.checked_sub(1).ok_or(BenchError::Overflow)?;
        if tokens > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    Transfer {
                        from: a.payout_vault.to_account_info(),
                        to: destination.clone(),
                        authority: a.token_state.to_account_info(),
                    },
                    &[state_seeds],
                ),
                tokens,
            )?;
        }
        emit!(PaidOut {
            mint,
            depositor: ticket.depositor,
            deposit: ticket.amount,
            tokens,
        });
        paid.push(ticket_info);
    }
    a.launch_record.unpaid_tickets = unpaid;

    // 2. Everyone is paid: the flooring dust joins the unsold tokens, and the
    //    payout vault closes. Still CPIs only.
    if unpaid == 0 {
        a.payout_vault.reload()?;
        let dust = a.payout_vault.amount;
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
        token::close_account(CpiContext::new_with_signer(
            a.token_program.key(),
            CloseAccount {
                account: a.payout_vault.to_account_info(),
                destination: a.bench_payer.to_account_info(),
                authority: a.token_state.to_account_info(),
            },
            &[state_seeds],
        ))?;
        emit!(PayoutCompleted { mint, dust });
    }

    // 3. Only now, after the last CPI, the paid tickets close: their lamports
    //    move directly to Bench's payer, which paid their rent.
    let bench_payer = a.bench_payer.to_account_info();
    for ticket_info in paid {
        Account::<Ticket>::try_from(ticket_info)?.close(bench_payer.clone())?;
    }
    Ok(())
}

/// The ticket in `info` for `mint`'s trusted sale. `None` if the account is a
/// closed one (the System Program owns it and it has no data): its ticket was
/// paid before. Anything else that isn't this program's ticket for this mint
/// is refused.
fn read_ticket(info: &AccountInfo, mint: &Pubkey) -> Result<Option<Ticket>> {
    if info.owner == &system_program::ID && info.data_is_empty() {
        return Ok(None);
    }
    // Remaining accounts are unchecked: the owner, the size and the
    // discriminator first, then the contents.
    require!(info.owner == &crate::ID, BenchError::WrongPayoutTicket);
    let data = info.try_borrow_data()?;
    require!(
        data.len() == Ticket::SPACE && data.starts_with(Ticket::DISCRIMINATOR),
        BenchError::WrongPayoutTicket
    );
    let ticket = Ticket::try_deserialize(&mut &data[..])
        .map_err(|_| error!(BenchError::WrongPayoutTicket))?;
    require!(ticket.mint == *mint, BenchError::WrongPayoutTicket);
    Ok(Some(ticket))
}

/// The associated token program: its address for a wallet and a mint is the
/// wallet's standard account of that token, the one Bench's pages use.
pub const ASSOCIATED_TOKEN_PROGRAM: Pubkey =
    pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/// The destination must be the depositor's associated token account of `mint`
/// (classic SPL Token), initialized and still theirs. Only that one: anyone
/// may send a payout, and any other token account of theirs, which anyone can
/// open for them, would leave their tokens where Bench's pages don't look
/// (decided 2026-11-13, step 10).
fn check_destination(info: &AccountInfo, mint: &Pubkey, depositor: &Pubkey) -> Result<()> {
    let (associated, _) = Pubkey::find_program_address(
        &[depositor.as_ref(), token::ID.as_ref(), mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM,
    );
    require!(info.key == &associated, BenchError::WrongPayoutDestination);
    require!(info.owner == &token::ID, BenchError::WrongPayoutDestination);
    let data = info.try_borrow_data()?;
    // Unpacking checks the size and that the account is initialized. The
    // address fixes the mint: only the associated token program can create an
    // account there, and only of that mint. The holder can still have changed
    // (classic SPL Token lets the holder hand the account to another wallet).
    let account = TokenAccount::try_deserialize(&mut &data[..])
        .map_err(|_| error!(BenchError::WrongPayoutDestination))?;
    require!(account.owner == *depositor, BenchError::WrongPayoutDestination);
    Ok(())
}

/// `floor(amount * tokens_bought / presale_total)`: rounded down, so the
/// payouts never add up to more than the swap bought.
fn share(amount: u64, tokens_bought: u64, presale_total: u64) -> Result<u64> {
    let tokens = u128::from(amount)
        .checked_mul(u128::from(tokens_bought))
        .and_then(|product| product.checked_div(u128::from(presale_total)))
        .ok_or(BenchError::Overflow)?;
    u64::try_from(tokens).map_err(|_| error!(BenchError::Overflow))
}

/// Writes `ticket` back into its account with amount 0.
fn clear_amount(info: &AccountInfo, ticket: &Ticket) -> Result<()> {
    let mut cleared = ticket.clone();
    cleared.amount = 0;
    let mut data = info.try_borrow_mut_data()?;
    let mut writer: &mut [u8] = &mut data;
    cleared.try_serialize(&mut writer)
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
    /// Bench's payer, which paid the tickets' rent and gets it back. What kind
    /// of account it is isn't checked, so the payer's own key can't block a
    /// payout by handing its account to another program; and only a key that
    /// confirmed (`accept_bench_payer`) can be the payer.
    /// CHECK: the address is the settings' (checked here); it only receives.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: UncheckedAccount<'info>,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shares_round_down_and_never_overflow() {
        assert_eq!(share(1, 10, 3).unwrap(), 3);
        assert_eq!(share(2, 10, 3).unwrap(), 6);
        assert_eq!(share(3, 10, 3).unwrap(), 10);
        assert_eq!(share(0, 10, 3).unwrap(), 0);
        // Three thirds of 10 pay 9: the tenth is the dust.
        assert_eq!(3 * share(1, 10, 3).unwrap(), 9);
        // The largest values still fit: the product stays below 2^128.
        assert_eq!(share(u64::MAX, u64::MAX, u64::MAX).unwrap(), u64::MAX);
        assert_eq!(share(u64::MAX / 2, u64::MAX, u64::MAX).unwrap(), u64::MAX / 2);
        // A sale without deposits can't be divided.
        assert!(share(1, 10, 0).is_err());
        // A share above what a u64 holds is refused, not cut.
        assert!(share(u64::MAX, u64::MAX, 1).is_err());
    }
}

#[cfg(test)]
mod properties {
    //! The payout's share under random sales (step 10, part 2; the settings and
    //! the other properties are in `crate::properties`).

    use super::*;
    use crate::properties::settings;
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(settings(2_000))]

        /// Paid out together, the shares never add up to more than the launch
        /// bought, the dust left is less than one base unit per depositor, and
        /// each share is its deposit's part rounded down.
        #[test]
        fn the_shares_never_exceed_what_the_launch_bought(
            deposits in prop::collection::vec(prop_oneof![1_000_000u64..10_000_000_000_000, 1u64..=u64::MAX / 64], 1..60),
            bought in prop_oneof![1u64..=crate::TOTAL_SUPPLY, any::<u64>()],
        ) {
            let total: u64 = deposits.iter().sum();
            let shares: Vec<u64> = deposits.iter().map(|deposit| share(*deposit, bought, total).unwrap()).collect();
            let paid: u128 = shares.iter().map(|tokens| u128::from(*tokens)).sum();
            prop_assert!(paid <= u128::from(bought));
            prop_assert!(u128::from(bought) - paid < deposits.len() as u128);
            for (deposit, tokens) in deposits.iter().zip(&shares) {
                let exact = u128::from(*deposit) * u128::from(bought);
                prop_assert!(u128::from(*tokens) * u128::from(total) <= exact);
                prop_assert!(exact < (u128::from(*tokens) + 1) * u128::from(total));
            }
        }
    }
}
