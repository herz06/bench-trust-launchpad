//! The owners' pull keys: the passkeys that approve a pull
//! (`docs/connections-and-approvals.md`, Wallet authority). Registering the
//! first key, adding and removing keys, and the 7-day recovery. The first key
//! and a recovery's replacement also need Bench's approval of the key (since
//! 2026-11-26), which Bench's backend gives only for one of the member's
//! sign-in passkeys.
//!
//! Each `handle_<instruction>` is that instruction's body; its rules are on
//! its entry point in `lib.rs`.

use anchor_lang::prelude::*;

use crate::approval::{
    check_key_approval_expiry, check_key_approval_message, key_approval_signature_before,
};
use crate::error::BenchError;
use crate::events::{
    PullKeyAdded, PullKeyRecoveryCancelled, PullKeyRecoveryCompleted, PullKeyRecoveryStarted,
    PullKeyRegistered, PullKeyRemoved,
};
use crate::passkey::{
    check_expiry, key_change_challenge, passkey_signature_before, pull_challenge,
    pull_key_challenge, refuse_durable_nonce, require_top_level, verify_webauthn,
    PasskeyApproval, INSTRUCTIONS_SYSVAR_ID,
};
use crate::state::{Global, PullKeys};
use crate::{
    GLOBAL_SEED, KEY_APPROVAL_FIRST_KEY, KEY_APPROVAL_REPLACEMENT, KEY_CHANGE_ADD,
    KEY_CHANGE_CANCEL_RECOVERY, KEY_CHANGE_REMOVE, MAX_PULL_KEYS, PASSKEY_LEN, PULL_KEYS_SEED,
};

pub fn handle_register_pull_key(
    ctx: Context<RegisterPullKey>,
    key: [u8; PASSKEY_LEN],
    proof: PasskeyApproval,
) -> Result<()> {
    let instructions = ctx.accounts.instructions.to_account_info();
    require_top_level(&instructions)?;
    refuse_durable_nonce(&instructions)?;
    let now = Clock::get()?.unix_timestamp;
    let owner = ctx.accounts.owner.key();
    verify_bench_key_approval(
        &instructions,
        2,
        &ctx.accounts.global,
        &owner,
        &key,
        KEY_APPROVAL_FIRST_KEY,
        now,
    )?;
    verify_new_key_proof(
        &instructions,
        1,
        &owner,
        &key,
        &proof,
        ctx.accounts.global.origin(),
        now,
    )?;

    let pull_keys = &mut ctx.accounts.pull_keys;
    pull_keys.owner = owner;
    pull_keys.keys = [[0u8; PASSKEY_LEN]; MAX_PULL_KEYS];
    pull_keys.keys[0] = key;
    pull_keys.key_count = 1;
    pull_keys.counter = 0;
    pull_keys.recovery_key = [0u8; PASSKEY_LEN];
    pull_keys.recovery_started_at = 0;
    pull_keys.bump = ctx.bumps.pull_keys;
    emit!(PullKeyRegistered { owner, key });
    Ok(())
}

pub fn handle_add_pull_key(
    ctx: Context<ChangePullKeys>,
    new_key: [u8; PASSKEY_LEN],
    approval: PasskeyApproval,
    proof: PasskeyApproval,
) -> Result<()> {
    let instructions = ctx.accounts.instructions.to_account_info();
    require_top_level(&instructions)?;
    refuse_durable_nonce(&instructions)?;
    let now = Clock::get()?.unix_timestamp;
    let origin = ctx.accounts.global.origin();
    let pull_keys = &mut ctx.accounts.pull_keys;
    settle(pull_keys, now);

    require!(!pull_keys.is_registered(&new_key), BenchError::PullKeyAlreadyRegistered);
    require!(
        usize::from(pull_keys.key_count) < MAX_PULL_KEYS,
        BenchError::TooManyPullKeys
    );
    verify_key_change_approval(&instructions, 2, pull_keys, KEY_CHANGE_ADD, &new_key, &approval, origin, now)?;
    verify_new_key_proof(&instructions, 1, &pull_keys.owner, &new_key, &proof, origin, now)?;

    pull_keys.add(new_key)?;
    pull_keys.bump_counter()?;
    emit!(PullKeyAdded {
        owner: pull_keys.owner,
        key: new_key,
        counter: pull_keys.counter,
    });
    Ok(())
}

pub fn handle_remove_pull_key(
    ctx: Context<ChangePullKeys>,
    key: [u8; PASSKEY_LEN],
    approval: PasskeyApproval,
) -> Result<()> {
    let instructions = ctx.accounts.instructions.to_account_info();
    require_top_level(&instructions)?;
    refuse_durable_nonce(&instructions)?;
    let now = Clock::get()?.unix_timestamp;
    let origin = ctx.accounts.global.origin();
    let pull_keys = &mut ctx.accounts.pull_keys;
    settle(pull_keys, now);

    require!(pull_keys.is_registered(&key), BenchError::PullKeyNotRegistered);
    require!(pull_keys.key_count > 1, BenchError::LastPullKey);
    verify_key_change_approval(&instructions, 1, pull_keys, KEY_CHANGE_REMOVE, &key, &approval, origin, now)?;

    pull_keys.remove(&key)?;
    pull_keys.bump_counter()?;
    emit!(PullKeyRemoved {
        owner: pull_keys.owner,
        key,
        counter: pull_keys.counter,
    });
    Ok(())
}

pub fn handle_start_pull_key_recovery(
    ctx: Context<ChangePullKeys>,
    new_key: [u8; PASSKEY_LEN],
    proof: PasskeyApproval,
) -> Result<()> {
    let instructions = ctx.accounts.instructions.to_account_info();
    require_top_level(&instructions)?;
    refuse_durable_nonce(&instructions)?;
    let now = Clock::get()?.unix_timestamp;
    let global = &ctx.accounts.global;
    let origin = global.origin();
    let pull_keys = &mut ctx.accounts.pull_keys;
    settle(pull_keys, now);

    require!(!pull_keys.is_registered(&new_key), BenchError::PullKeyAlreadyRegistered);
    verify_bench_key_approval(
        &instructions,
        2,
        global,
        &pull_keys.owner,
        &new_key,
        KEY_APPROVAL_REPLACEMENT,
        now,
    )?;
    verify_new_key_proof(&instructions, 1, &pull_keys.owner, &new_key, &proof, origin, now)?;

    pull_keys.recovery_key = new_key;
    // 0 means "no recovery pending"; a real clock is never there.
    pull_keys.recovery_started_at = now.max(1);
    pull_keys.bump_counter()?;
    emit!(PullKeyRecoveryStarted {
        owner: pull_keys.owner,
        key: new_key,
        takes_effect_at: pull_keys.recovery_takes_effect_at(),
        counter: pull_keys.counter,
    });
    Ok(())
}

pub fn handle_cancel_pull_key_recovery(
    ctx: Context<CancelPullKeyRecovery>,
    approval: PasskeyApproval,
) -> Result<()> {
    let instructions = ctx.accounts.instructions.to_account_info();
    require_top_level(&instructions)?;
    let now = Clock::get()?.unix_timestamp;
    let origin = ctx.accounts.global.origin();
    let pull_keys = &mut ctx.accounts.pull_keys;
    settle(pull_keys, now);

    require!(pull_keys.recovery_pending(), BenchError::NoRecoveryPending);
    let key = pull_keys.recovery_key;
    verify_key_change_approval(
        &instructions,
        1,
        pull_keys,
        KEY_CHANGE_CANCEL_RECOVERY,
        &key,
        &approval,
        origin,
        now,
    )?;

    pull_keys.recovery_key = [0u8; PASSKEY_LEN];
    pull_keys.recovery_started_at = 0;
    pull_keys.bump_counter()?;
    emit!(PullKeyRecoveryCancelled {
        owner: pull_keys.owner,
        key,
        counter: pull_keys.counter,
    });
    Ok(())
}

/// Applies a matured recovery before the keys are used (see `PullKeys::settle`).
pub(super) fn settle(pull_keys: &mut PullKeys, now: i64) {
    if let Some(key) = pull_keys.settle(now) {
        emit!(PullKeyRecoveryCompleted {
            owner: pull_keys.owner,
            key,
        });
    }
}

/// Bench's approval of `key` as `owner`'s pull key for `step`, `back`
/// instructions before: an Ed25519 signature by the approval signer over the
/// key-approval message (`approval::key_approval_message`), current and
/// short-lived. Bench's backend signs one only for one of the member's
/// sign-in passkeys, which a wallet signature alone can't add.
fn verify_bench_key_approval(
    instructions: &AccountInfo,
    back: usize,
    global: &Global,
    owner: &Pubkey,
    key: &[u8; PASSKEY_LEN],
    step: u8,
    now: i64,
) -> Result<()> {
    require!(global.has_approval_signer(), BenchError::ApprovalSignerNotSet);
    let (signer, message) = key_approval_signature_before(instructions, back)?;
    require!(
        signer == global.approval_signer,
        BenchError::WrongApprovalSigner
    );
    let expires_at = check_key_approval_message(&message, owner, key, step)?;
    check_key_approval_expiry(expires_at, now)
}

/// The new key's proof, `back` instructions before: a WebAuthn assertion by
/// exactly `key` over the pull-key challenge, current and made on `origin`.
fn verify_new_key_proof(
    instructions: &AccountInfo,
    back: usize,
    owner: &Pubkey,
    key: &[u8; PASSKEY_LEN],
    proof: &PasskeyApproval,
    origin: &[u8],
    now: i64,
) -> Result<()> {
    check_expiry(proof.expires_at, now)?;
    let (signer, message) = passkey_signature_before(instructions, back)?;
    require!(signer == *key, BenchError::WrongPasskey);
    let challenge = pull_key_challenge(&crate::ID, owner, key, proof.expires_at);
    verify_webauthn(&message, &challenge, &proof.client_data, origin)
}

/// A registered key's approval of one key change, `back` instructions before:
/// a WebAuthn assertion over the key-change challenge with the current counter.
#[allow(clippy::too_many_arguments)]
fn verify_key_change_approval(
    instructions: &AccountInfo,
    back: usize,
    pull_keys: &PullKeys,
    action: u8,
    key: &[u8; PASSKEY_LEN],
    approval: &PasskeyApproval,
    origin: &[u8],
    now: i64,
) -> Result<()> {
    let challenge = key_change_challenge(
        &crate::ID,
        &pull_keys.owner,
        action,
        key,
        pull_keys.counter,
        approval.expires_at,
    );
    verify_registered_approval(instructions, back, pull_keys, &challenge, approval, origin, now)
}

/// An approval by one of the owner's registered keys, `back` instructions
/// before: current, and a WebAuthn assertion over `challenge` made on `origin`.
/// The challenge carries what is approved and the counter that makes it
/// single-use; the caller increases the counter afterwards.
pub(super) fn verify_registered_approval(
    instructions: &AccountInfo,
    back: usize,
    pull_keys: &PullKeys,
    challenge: &[u8; 32],
    approval: &PasskeyApproval,
    origin: &[u8],
    now: i64,
) -> Result<()> {
    check_expiry(approval.expires_at, now)?;
    let (signer, message) = passkey_signature_before(instructions, back)?;
    require!(pull_keys.is_registered(&signer), BenchError::UnknownPasskey);
    verify_webauthn(&message, challenge, &approval.client_data, origin)
}

/// The passkey step of a pull of `mint`
/// (`docs/creator-withdrawal-model.md`, Pull without warning 1): a recovery
/// that has matured is applied first, so a replaced key can't approve; then
/// one of the owner's registered keys must have approved exactly this pull,
/// in the instruction directly before, on Bench's site (`origin`), with the
/// current counter. The counter then moves on, so the approval works once.
pub(super) fn approve_pull(
    instructions: &AccountInfo,
    pull_keys: &mut PullKeys,
    mint: &Pubkey,
    approval: &PasskeyApproval,
    origin: &[u8],
    now: i64,
) -> Result<()> {
    settle(pull_keys, now);
    let challenge = pull_challenge(&crate::ID, mint, pull_keys.counter, approval.expires_at);
    verify_registered_approval(instructions, 1, pull_keys, &challenge, approval, origin, now)?;
    pull_keys.bump_counter()
}

/// The first key: the owner's wallet signs, and Bench's approval and the new
/// key's proof come directly before.
#[derive(Accounts)]
pub struct RegisterPullKey<'info> {
    /// Pays the account's rent (Bench's payer in practice).
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The owner's wallet (the member's Turnkey wallet).
    pub owner: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        init,
        payer = payer,
        space = PullKeys::SPACE,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Accounts of the key changes the owner's wallet signs: adding and removing a
/// key, and starting a recovery (which also needs Bench's approval of the
/// replacement; `global` holds the approval signer).
#[derive(Accounts)]
pub struct ChangePullKeys<'info> {
    /// The owner's wallet.
    pub owner: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}

/// Cancelling needs only a registered passkey's approval, not the wallet.
#[derive(Accounts)]
pub struct CancelPullKeyRecovery<'info> {
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, pull_keys.owner.as_ref()],
        bump = pull_keys.bump
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}
