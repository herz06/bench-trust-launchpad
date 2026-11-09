//! The launch settings (`docs/creator-withdrawal-model.md`, Template and
//! Closing the trusted sale, rule 6): Bench's DAMM v2 config, the template
//! (the starting market cap M0 and what follows from it), and the two one-way
//! switches: freezing the template and opening launches.
//!
//! CONTRACT (round 1 of build step 5): the accounts structs and the function
//! signatures below are fixed; the bodies are still to be written. A handler
//! can't carry its instruction's name: `#[program]` re-exports those at the
//! crate root, and the clash is a warning that crashes the SBF compiler.

use anchor_lang::prelude::*;

use crate::cp_amm;
use crate::error::BenchError;
use crate::state::Global;
use crate::GLOBAL_SEED;

/// Sets `global.damm_config`. The account must be owned by DAMM v2 and name
/// this program's PDA `["damm_pool_creator"]` as its pool creator authority
/// (bytes 40..72 of the config account), else `InvalidDammConfig`.
/// Emits `DammConfigSet`.
pub fn handle_set_damm_config(ctx: Context<SetDammConfig>) -> Result<()> {
    let _ = ctx;
    unimplemented!("round 1")
}

/// Sets the template. Refused once frozen (`TemplateIsFrozen`). Checks both
/// derived numbers against `starting_market_cap` (M0, lamports), else
/// `InvalidTemplate`:
/// - `sqrt_min_price` is `floor(sqrt(M0 * 2^128 / TOTAL_SUPPLY))`, i.e.
///   `s^2 <= floor(M0 * 2^128 / TOTAL_SUPPLY) < (s + 1)^2`;
/// - `fee_sqrt_price_step_bps` is the largest step with
///   `(10_000 + 19 * step)^2 * M0 <= 98_240 SOL * 10^8` (`docs/fee-schedule.md`).
/// Computes and stores `launch_liquidity = floor(TOTAL_SUPPLY * sqrt_min_price
/// * DAMM_MAX_SQRT_PRICE / (DAMM_MAX_SQRT_PRICE - sqrt_min_price))`.
/// Emits `TemplateSet`.
pub fn handle_set_template(
    ctx: Context<ChangeLaunchSettings>,
    starting_market_cap: u64,
    sqrt_min_price: u128,
    fee_sqrt_price_step_bps: u32,
) -> Result<()> {
    let _ = (ctx, starting_market_cap, sqrt_min_price, fee_sqrt_price_step_bps);
    unimplemented!("round 1")
}

/// Freezes the template for good. Needs a template; a second call fails with
/// `TemplateIsFrozen`. Emits `TemplateFrozen`.
pub fn handle_freeze_template(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
    let _ = ctx;
    unimplemented!("round 1")
}

/// Opens launches for good. Needs the DAMM v2 config and the template
/// (`LaunchSettingsNotSet`); a second call fails with `LaunchesAlreadyOpen`.
/// Emits `LaunchesOpened`.
pub fn handle_open_launches(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
    let _ = ctx;
    unimplemented!("round 1")
}

#[derive(Accounts)]
pub struct SetDammConfig<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
    /// CHECK: owned by DAMM v2 (checked here); its pool creator authority is
    /// checked by the instruction.
    #[account(owner = cp_amm::ID @ BenchError::InvalidDammConfig)]
    pub damm_config: UncheckedAccount<'info>,
}

/// Accounts of `set_template`, `freeze_template` and `open_launches`.
#[derive(Accounts)]
pub struct ChangeLaunchSettings<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}
