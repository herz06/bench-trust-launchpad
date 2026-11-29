//! The global settings (`["global"]`), one account per program: created once
//! by the program's upgrade authority, then changed only by the admin. Here:
//! the admin itself, Bench's site (the origin every passkey approval must come
//! from), Bench's payer and the approval signer. The launch settings are the
//! template (`dlmm/settings.rs`) and two switches (`settings.rs`).
//!
//! Each `handle_<instruction>` is that instruction's body; its rules are on
//! its entry point in `lib.rs`.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_lang::system_program;

use crate::error::BenchError;
use crate::events::{
    AdminProposed, AdminSet, ApprovalSignerSet, BenchPayerProposed, BenchPayerSet, PasskeyOriginSet,
};
use crate::state::Global;
use crate::{GLOBAL_SEED, PUBLISHED_TEST_KEYS};

pub fn handle_initialize_global(ctx: Context<InitializeGlobal>, passkey_origin: Vec<u8>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    global.admin = ctx.accounts.authority.key();
    global.set_origin(&passkey_origin)?;
    global.bump = ctx.bumps.global;
    global.bench_payer = Pubkey::default();
    global.approval_signer = Pubkey::default();
    global.launches_open = false;
    global.template_frozen = false;
    global.retired = [0u8; 76];
    global.treasury = Pubkey::default();
    global.bench_fees_bump = 0;
    global.pending_bench_payer = Pubkey::default();
    global.pending_admin = Pubkey::default();
    global.retired_switch = 0;
    global.reserved = [0u8; 16];
    emit!(PasskeyOriginSet { origin: passkey_origin });
    Ok(())
}

pub fn handle_set_passkey_origin(ctx: Context<SetPasskeyOrigin>, passkey_origin: Vec<u8>) -> Result<()> {
    ctx.accounts.global.set_origin(&passkey_origin)?;
    emit!(PasskeyOriginSet { origin: passkey_origin });
    Ok(())
}

/// The admin names a new payer. It takes over only once its own key confirms
/// (`handle_accept_bench_payer`), so only a key someone holds can become
/// Bench's payer: never a sysvar, a builtin program, an address only a program
/// can sign for, or another account Solana passes read-only, any of which would
/// stop every withdrawal and payout (they refund rent to the payer). This
/// program's own address is refused here, since its keypair exists, and so
/// are the approval signer (the payer signs every transaction it pays for,
/// so a shared key would make each approval its own; the second review's
/// H-26, the verification round's R-H003-V1) and the published test keys,
/// which anyone can sign with.
pub fn handle_set_bench_payer(ctx: Context<SetBenchPayer>, bench_payer: Pubkey) -> Result<()> {
    let global = &ctx.accounts.global;
    require!(
        bench_payer != Pubkey::default()
            && bench_payer != crate::ID
            && bench_payer != global.approval_signer
            && !PUBLISHED_TEST_KEYS.contains(&bench_payer),
        BenchError::InvalidBenchPayer
    );
    ctx.accounts.global.pending_bench_payer = bench_payer;
    emit!(BenchPayerProposed { bench_payer });
    Ok(())
}

/// The payer the admin named confirms with its own signature, and takes over.
pub fn handle_accept_bench_payer(ctx: Context<AcceptBenchPayer>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    let bench_payer = global.pending_bench_payer;
    global.bench_payer = bench_payer;
    global.pending_bench_payer = Pubkey::default();
    emit!(BenchPayerSet { bench_payer });
    Ok(())
}

/// The admin names a new admin, who takes over only once their own key
/// confirms (`handle_accept_admin`), so a mistyped address can't lock the
/// settings for good. Naming the current admin again withdraws a proposal.
/// The zero address and this program's own address are refused.
pub fn handle_set_admin(ctx: Context<SetAdmin>, new_admin: Pubkey) -> Result<()> {
    require!(
        new_admin != Pubkey::default() && new_admin != crate::ID,
        BenchError::InvalidAdmin
    );
    ctx.accounts.global.pending_admin = new_admin;
    emit!(AdminProposed { admin: new_admin });
    Ok(())
}

/// The admin the current one named confirms with their own signature (a
/// multisig's vault signs through its program), and takes over.
pub fn handle_accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    let admin = global.pending_admin;
    global.admin = admin;
    global.pending_admin = Pubkey::default();
    emit!(AdminSet { admin });
    Ok(())
}

/// The approval signer can't be the all-zero key, this program's own address
/// (its keypair exists), Bench's payer, the current one or one named and not
/// confirmed yet (the payer signs every transaction it pays for, so a shared
/// key would make each approval its own), or a published test key (the
/// verification round's R-H003-V1).
pub fn handle_set_approval_signer(
    ctx: Context<SetApprovalSigner>,
    approval_signer: Pubkey,
) -> Result<()> {
    let global = &ctx.accounts.global;
    require!(
        approval_signer != Pubkey::default()
            && approval_signer != crate::ID
            && approval_signer != global.bench_payer
            && approval_signer != global.pending_bench_payer
            && !PUBLISHED_TEST_KEYS.contains(&approval_signer),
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

/// Signed by the new payer itself, as a plain wallet.
#[derive(Accounts)]
pub struct AcceptBenchPayer<'info> {
    #[account(
        constraint = *bench_payer.owner == system_program::ID @ BenchError::BenchPayerNotWallet,
        constraint = bench_payer.data_is_empty() @ BenchError::BenchPayerNotWallet
    )]
    pub bench_payer: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_pending_bench_payer() @ BenchError::NoPendingBenchPayer,
        constraint = global.pending_bench_payer == bench_payer.key() @ BenchError::NotPendingBenchPayer
    )]
    pub global: Account<'info, Global>,
}

#[derive(Accounts)]
pub struct SetAdmin<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

/// Signed by the new admin.
#[derive(Accounts)]
pub struct AcceptAdmin<'info> {
    pub new_admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_pending_admin() @ BenchError::NoPendingAdmin,
        constraint = global.pending_admin == new_admin.key() @ BenchError::NotPendingAdmin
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
