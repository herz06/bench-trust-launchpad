//! The two one-way switches of the launch settings
//! (`docs/creator-withdrawal-model.md`, Template and Closing the trusted
//! sale, rule 6): freezing the template and opening launches for every
//! token. The template itself is set by `set_dlmm_template`
//! (`dlmm/settings.rs`), and neither switch works before it is.
//!
//! A handler can't carry its instruction's name: `#[program]` re-exports those
//! at the crate root, and the clash is a warning that crashes the SBF compiler.

use anchor_lang::prelude::*;

use crate::error::BenchError;
use crate::events::{LaunchesOpened, TemplateFrozen};
use crate::state::{DlmmSettings, Global};
use crate::{DLMM_SETTINGS_SEED, GLOBAL_SEED};

/// Freezes the template for good. Needs a template: the settings account
/// must exist (Anchor refuses one that doesn't) and hold one
/// (`LaunchSettingsNotSet`; an account that exists always does today: only
/// `set_dlmm_template` creates it, and it writes one). A second call fails
/// with `TemplateIsFrozen`.
/// Emits `TemplateFrozen`.
pub fn handle_freeze_template(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    require!(!global.template_frozen, BenchError::TemplateIsFrozen);
    require!(ctx.accounts.dlmm_settings.has_template(), BenchError::LaunchSettingsNotSet);
    global.template_frozen = true;
    emit!(TemplateFrozen {});
    Ok(())
}

/// Opens launches for good. Needs the template, as `freeze_template` does,
/// frozen (`TemplateNotFrozen`), and the treasury (`TreasuryNotSet`); a second
/// call fails with `LaunchesAlreadyOpen`. Emits `LaunchesOpened`. Nothing in
/// the program sets the switch back.
///
/// Frozen first (the first review's H017, 2026-11-27): while the admin can
/// still change the template, a sale closed under one template could launch
/// under another one set between its close and its launch, at a price its
/// depositors never saw. With the freeze required here, every close happens
/// under the one template that stays.
///
/// The treasury, because setting it creates `["bench_fees"]`: no token can
/// then go live before the account Bench's half of the fees collects in
/// exists. Without it a half below the rent minimum goes to the owner, which
/// an owner could repeat with small claims.
pub fn handle_open_launches(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    require!(!global.launches_open, BenchError::LaunchesAlreadyOpen);
    require!(global.template_frozen, BenchError::TemplateNotFrozen);
    require!(ctx.accounts.dlmm_settings.has_template(), BenchError::LaunchSettingsNotSet);
    require!(global.has_treasury(), BenchError::TreasuryNotSet);
    global.launches_open = true;
    emit!(LaunchesOpened {});
    Ok(())
}

/// Accounts of `freeze_template` and `open_launches`.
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
    /// The template both switches are about. It exists once
    /// `set_dlmm_template` has run.
    #[account(seeds = [DLMM_SETTINGS_SEED], bump = dlmm_settings.bump)]
    pub dlmm_settings: Account<'info, DlmmSettings>,
}
