//! Payments out of a token's SOL vault (`["sale_vault", mint]`), shared by
//! every instruction that pays from it
//! (`docs/creator-withdrawal-model.md`, Pull and restart 4; Requirement 5).
//!
//! On a live token everything in that vault above its rent minimum is the
//! owner's, but for Bench's half of fees just claimed and the rent a fee
//! payer lent to the instruction's wrapped-SOL account.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::TokenAccount;

use super::treasury::bench_share;
use crate::error::BenchError;
use crate::wallet::is_plain_wallet;

/// A payment out of the token's SOL vault, signed with its seeds.
pub(super) fn pay_from_vault<'info>(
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

/// What a pull paid out of the token's SOL vault.
pub(super) struct PullPayout {
    /// Bench's half of the fees the pull claimed, paid to `bench_fees`.
    pub bench_fees: u64,
    /// Lamports paid into the owner's wallet.
    pub paid: u64,
    /// Lamports that are the owner's but stayed in the vault, because their
    /// wallet couldn't take them: it isn't a plain wallet any more, or it
    /// would have stayed below its rent minimum.
    pub kept: u64,
}

/// A pull's payout, once its wrapped-SOL account has been closed into the
/// token's SOL vault. The vault keeps its own rent minimum. In order:
/// 1. the wrapped-SOL account's rent goes back to whoever lent it;
/// 2. Bench's half of `fees_claimed` goes to `bench_fees`, by the rule the
///    fee claims share (`bench_share`); the odd lamport is the owner's;
/// 3. the rest is the owner's, if their wallet can take it: it must still be
///    a plain wallet (`wallet::is_plain_wallet`; the audit's finding S003,
///    2026-11-26) and end up at or above its own rent minimum. Otherwise it
///    stays in the vault for their next claim or pull.
#[allow(clippy::too_many_arguments)]
pub(super) fn pay_out_pull<'info>(
    sale_vault: &SystemAccount<'info>,
    sale_seeds: &[&[u8]],
    system_program: &Program<'info, System>,
    payer: AccountInfo<'info>,
    bench_fees_account: AccountInfo<'info>,
    owner: AccountInfo<'info>,
    fees_claimed: u64,
    rent: &Rent,
) -> Result<PullPayout> {
    let wallet_minimum = rent.minimum_balance(0);
    let lent = rent.minimum_balance(TokenAccount::LEN);
    let mut owed = sale_vault
        .lamports()
        .checked_sub(wallet_minimum)
        .and_then(|above| above.checked_sub(lent))
        .ok_or(BenchError::Overflow)?;
    pay_from_vault(sale_vault, sale_seeds, system_program, payer, lent)?;

    let bench_fees = bench_share(fees_claimed, bench_fees_account.lamports(), wallet_minimum);
    if bench_fees > 0 {
        pay_from_vault(sale_vault, sale_seeds, system_program, bench_fees_account, bench_fees)?;
        owed = owed.checked_sub(bench_fees).ok_or(BenchError::Overflow)?;
    }

    let owner_minimum = rent.minimum_balance(owner.data_len());
    let can_take =
        is_plain_wallet(&owner) && owner.lamports().saturating_add(owed) >= owner_minimum;
    let (paid, kept) = if owed > 0 && can_take {
        pay_from_vault(sale_vault, sale_seeds, system_program, owner, owed)?;
        (owed, 0)
    } else {
        (0, owed)
    };
    Ok(PullPayout {
        bench_fees,
        paid,
        kept,
    })
}
