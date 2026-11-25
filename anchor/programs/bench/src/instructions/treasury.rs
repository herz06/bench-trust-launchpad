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

/// Bench's half of `fees_claimed` lamports of a position's fees, as the pull,
/// the owner's claim and Bench's collection all split them: half, rounded
/// down, so the odd lamport is the owner's.
///
/// 0 if `bench_fees`, which holds `bench_fees_lamports`, couldn't take it:
/// Solana refuses a payment that leaves an account below `rent_minimum`. That
/// happens only while no treasury was ever set, when the account doesn't
/// exist yet and its half is small; what the caller then does with the
/// lamports is its own rule.
pub fn bench_share(fees_claimed: u64, bench_fees_lamports: u64, rent_minimum: u64) -> u64 {
    let half = fees_claimed / 2;
    if half > 0 && bench_fees_lamports.saturating_add(half) >= rent_minimum {
        half
    } else {
        0
    }
}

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

#[cfg(test)]
mod tests {
    use super::bench_share;

    /// The rent minimum of an account without data, as on devnet and mainnet
    /// on 2026-11-10.
    const RENT: u64 = 650_240;

    #[test]
    fn bench_gets_half_and_the_odd_lamport_is_the_owner_s() {
        // With the fee account in place, any half can be paid.
        assert_eq!(bench_share(0, RENT, RENT), 0);
        assert_eq!(bench_share(1, RENT, RENT), 0);
        assert_eq!(bench_share(2, RENT, RENT), 1);
        assert_eq!(bench_share(3, RENT, RENT), 1);
        assert_eq!(bench_share(1_000_001, RENT, RENT), 500_000);
        assert_eq!(bench_share(u64::MAX, RENT, RENT), u64::MAX / 2);
        // An account that holds more than its minimum takes it all the same.
        assert_eq!(bench_share(10, RENT + 5, RENT), 5);
        assert_eq!(bench_share(u64::MAX, u64::MAX, RENT), u64::MAX / 2);
    }

    #[test]
    fn a_half_the_fee_account_can_t_take_is_nobody_s_yet() {
        // No account yet: its half must reach the rent minimum by itself.
        assert_eq!(bench_share(2 * RENT - 2, 0, RENT), 0);
        assert_eq!(bench_share(2 * RENT - 1, 0, RENT), 0);
        assert_eq!(bench_share(2 * RENT, 0, RENT), RENT);
        assert_eq!(bench_share(2 * RENT + 1, 0, RENT), RENT);
        // Lamports someone sent there beforehand count towards the minimum.
        assert_eq!(bench_share(2 * 100, RENT - 100, RENT), 100);
        assert_eq!(bench_share(2 * 100, RENT - 101, RENT), 0);
    }
}
