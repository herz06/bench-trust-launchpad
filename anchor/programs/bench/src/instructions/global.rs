//! The global settings (`["global"]`), one account per program: created once
//! by the program's upgrade authority, then changed only by the admin. Here:
//! Bench's site (the origin every passkey approval must come from), Bench's
//! payer and the approval signer. The launch settings are in `settings.rs`.
//!
//! Each `handle_<instruction>` is that instruction's body; its rules are on
//! its entry point in `lib.rs`.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;

use crate::error::BenchError;
use crate::events::{ApprovalSignerSet, BenchPayerSet, PasskeyOriginSet};
use crate::state::Global;
use crate::GLOBAL_SEED;

pub fn handle_initialize_global(ctx: Context<InitializeGlobal>, passkey_origin: Vec<u8>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    global.admin = ctx.accounts.authority.key();
    global.set_origin(&passkey_origin)?;
    global.bump = ctx.bumps.global;
    global.bench_payer = Pubkey::default();
    global.approval_signer = Pubkey::default();
    global.launches_open = false;
    global.template_frozen = false;
    global.damm_config = Pubkey::default();
    global.starting_market_cap = 0;
    global.sqrt_min_price = 0;
    global.launch_liquidity = 0;
    global.fee_sqrt_price_step_bps = 0;
    global.treasury = Pubkey::default();
    global.bench_fees_bump = 0;
    global.reserved = [0u8; 81];
    emit!(PasskeyOriginSet { origin: passkey_origin });
    Ok(())
}

pub fn handle_set_passkey_origin(ctx: Context<SetPasskeyOrigin>, passkey_origin: Vec<u8>) -> Result<()> {
    ctx.accounts.global.set_origin(&passkey_origin)?;
    emit!(PasskeyOriginSet { origin: passkey_origin });
    Ok(())
}

pub fn handle_set_bench_payer(ctx: Context<SetBenchPayer>, bench_payer: Pubkey) -> Result<()> {
    require!(bench_payer != Pubkey::default(), BenchError::InvalidBenchPayer);
    ctx.accounts.global.bench_payer = bench_payer;
    emit!(BenchPayerSet { bench_payer });
    Ok(())
}

pub fn handle_set_approval_signer(
    ctx: Context<SetApprovalSigner>,
    approval_signer: Pubkey,
) -> Result<()> {
    require!(
        approval_signer != Pubkey::default(),
        BenchError::InvalidApprovalSigner
    );
    ctx.accounts.global.approval_signer = approval_signer;
    emit!(ApprovalSignerSet { approval_signer });
    Ok(())
}

#[derive(Accounts)]
pub struct InitializeGlobal<'info> {
    /// The program's upgrade authority; pays the rent and becomes the admin.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = Global::SPACE,
        seeds = [GLOBAL_SEED],
        bump
    )]
    pub global: Account<'info, Global>,
    /// This program's ProgramData account, which names its upgrade authority.
    #[account(
        seeds = [crate::ID.as_ref()],
        bump,
        seeds::program = bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ BenchError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPasskeyOrigin<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

#[derive(Accounts)]
pub struct SetBenchPayer<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

#[derive(Accounts)]
pub struct SetApprovalSigner<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}
