//! Bench's share of the fees (`docs/creator-withdrawal-model.md`, Fees).
//!
//! It collects in `["bench_fees"]`, a System Program account without data that
//! belongs to this program's address space, so a pull or a fee claim never
//! pays an address outside the program for Bench. `sweep_treasury`, which
//! anyone can send, forwards it to the treasury in the settings. An empty or
//! wrong treasury can therefore fail only the sweep, never a pull.

use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::error::BenchError;
use crate::events::{TreasurySet, TreasurySwept};
use crate::state::Global;
use crate::{BENCH_FEES_SEED, GLOBAL_SEED};

/// Sets `global.treasury` and brings `bench_fees` up to its rent minimum from
/// the admin's wallet. Refuses the zero address and `bench_fees` itself
/// (`InvalidTreasury`). Emits `TreasurySet`.
pub fn handle_set_treasury(ctx: Context<SetTreasury>, treasury: Pubkey) -> Result<()> {
    let a = ctx.accounts;
    require!(
        treasury != Pubkey::default() && treasury != a.bench_fees.key(),
        BenchError::InvalidTreasury
    );
    // Whatever someone sent there beforehand counts towards the minimum.
    let missing = Rent::get()?
        .minimum_balance(0)
        .saturating_sub(a.bench_fees.lamports());
    if missing > 0 {
        system_program::transfer(
            CpiContext::new(
                a.system_program.key(),
                system_program::Transfer {
                    from: a.admin.to_account_info(),
                    to: a.bench_fees.to_account_info(),
                },
            ),
            missing,
        )?;
    }
    a.global.treasury = treasury;
    a.global.bench_fees_bump = ctx.bumps.bench_fees;
    emit!(TreasurySet { treasury });
    Ok(())
}

/// Sends everything in `bench_fees` above its rent minimum to the treasury.
/// `TreasuryNotSet` while it's unset, `NothingToSweep` when there is nothing
/// above the minimum, `TreasuryBelowRent` if the treasury would end up below
/// its own rent minimum (an empty wallet and a small amount). Emits
/// `TreasurySwept`.
pub fn handle_sweep_treasury(ctx: Context<SweepTreasury>) -> Result<()> {
    let a = ctx.accounts;
    require!(a.global.has_treasury(), BenchError::TreasuryNotSet);
    let rent = Rent::get()?;
    let lamports = a
        .bench_fees
        .lamports()
        .saturating_sub(rent.minimum_balance(0));
    require!(lamports > 0, BenchError::NothingToSweep);
    let treasury_after = a
        .treasury
        .lamports()
        .checked_add(lamports)
        .ok_or(BenchError::Overflow)?;
    require!(
        treasury_after >= rent.minimum_balance(a.treasury.data_len()),
        BenchError::TreasuryBelowRent
    );
    let bump = [a.global.bench_fees_bump];
    let seeds: &[&[u8]] = &[BENCH_FEES_SEED, &bump];
    system_program::transfer(
        CpiContext::new_with_signer(
            a.system_program.key(),
            system_program::Transfer {
                from: a.bench_fees.to_account_info(),
                to: a.treasury.to_account_info(),
            },
            &[seeds],
        ),
        lamports,
    )?;
    emit!(TreasurySwept {
        treasury: a.treasury.key(),
        lamports,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SetTreasury<'info> {
    /// Pays what `bench_fees` lacks of its rent minimum.
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
    /// Where Bench's share of the fees collects.
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Permissionless: no signer besides the transaction's fee payer.
#[derive(Accounts)]
pub struct SweepTreasury<'info> {
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(mut, seeds = [BENCH_FEES_SEED], bump = global.bench_fees_bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: the treasury in the settings (address checked); it only receives.
    #[account(mut, address = global.treasury @ BenchError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}
