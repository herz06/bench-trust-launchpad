//! Bench's on-chain program.
//!
//! Build step 2: the global settings and the owners' pull keys, the passkeys
//! that approve a pull (`docs/connections-and-approvals.md`, Wallet authority).
//! Later steps add token creation, the trusted sale, launch, the pull and fees.
//!
//! - `initialize_global` (the program's upgrade authority) and
//!   `set_passkey_origin` (admin): Bench's site, which every passkey approval
//!   must come from.
//! - `register_pull_key`: the owner's first passkey. Needs the wallet's
//!   signature and a proof signed by the new passkey.
//! - `add_pull_key` / `remove_pull_key`: need the wallet's signature and an
//!   approval by one of the registered passkeys (adding also needs the new
//!   passkey's proof). At most 4 keys; the last one can't be removed.
//! - `start_pull_key_recovery`: every passkey lost. The wallet alone (plus the
//!   replacement's proof) sets a replacement that takes effect after 7 days;
//!   the old keys keep working until then, and a new start restarts the clock.
//! - `cancel_pull_key_recovery`: any registered passkey stops a pending
//!   recovery, without the wallet, so an owner who lost their X account can
//!   still stop a hostile one.
//!
//! Bench's signature is never required: Bench pays fees and rent by policy,
//! but can't block a key change.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;

mod error;
mod events;
pub mod passkey;
mod state;

pub use error::BenchError;
pub use events::*;
pub use passkey::{ClientData, PasskeyApproval, INSTRUCTIONS_SYSVAR_ID, SECP256R1_PROGRAM_ID};
pub use state::{Global, PullKeys};

use passkey::{
    check_expiry, key_change_challenge, passkey_signature_before, pull_key_challenge,
    require_top_level, verify_webauthn,
};

declare_id!("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");

/// Seed of the global settings PDA.
#[constant]
pub const GLOBAL_SEED: &[u8] = b"global";
/// Seed of an owner's pull-keys PDA, followed by the owner's wallet.
#[constant]
pub const PULL_KEYS_SEED: &[u8] = b"pull_keys";
/// Domain of a new key's proof (see `passkey::pull_key_challenge`).
#[constant]
pub const PULL_KEY_DOMAIN: &[u8] = b"bench-pullkey-v1";
/// Domain of a registered key's approval of a key change (see `passkey::key_change_challenge`).
#[constant]
pub const KEY_CHANGE_DOMAIN: &[u8] = b"bench-keychange-v1";
/// Key-change actions, as signed in the approval's challenge.
#[constant]
pub const KEY_CHANGE_ADD: u8 = 1;
#[constant]
pub const KEY_CHANGE_REMOVE: u8 = 2;
#[constant]
pub const KEY_CHANGE_CANCEL_RECOVERY: u8 = 3;
/// A passkey approval may be valid for at most this long (seconds).
#[constant]
pub const MAX_APPROVAL_LIFETIME: i64 = 300;
/// A recovery replaces the keys this long after it starts: 7 days, in seconds.
/// (A plain literal, because the IDL carries the constant's source text.)
#[constant]
pub const RECOVERY_DELAY: i64 = 604800;
const _: () = assert!(RECOVERY_DELAY == 7 * 24 * 60 * 60);

/// Maximum number of pull keys per owner.
pub const MAX_PULL_KEYS: usize = 4;
/// A compressed P-256 public key.
pub const PASSKEY_LEN: usize = 33;
/// Maximum length of the passkey origin.
pub const MAX_ORIGIN_LEN: usize = 64;

#[program]
pub mod bench {
    use super::*;

    /// Creates the global settings. Only the program's upgrade authority can,
    /// so nobody can initialize a freshly deployed program first.
    pub fn initialize_global(ctx: Context<InitializeGlobal>, passkey_origin: Vec<u8>) -> Result<()> {
        let global = &mut ctx.accounts.global;
        global.admin = ctx.accounts.authority.key();
        global.set_origin(&passkey_origin)?;
        global.bump = ctx.bumps.global;
        global.reserved = [0u8; 256];
        emit!(PasskeyOriginSet { origin: passkey_origin });
        Ok(())
    }

    /// Changes the origin passkey approvals must come from.
    pub fn set_passkey_origin(ctx: Context<SetPasskeyOrigin>, passkey_origin: Vec<u8>) -> Result<()> {
        ctx.accounts.global.set_origin(&passkey_origin)?;
        emit!(PasskeyOriginSet { origin: passkey_origin });
        Ok(())
    }

    /// Registers the owner's first pull key. The secp256r1 instruction directly
    /// before must be the new passkey's proof: a WebAuthn assertion by that key
    /// over `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`.
    pub fn register_pull_key(
        ctx: Context<RegisterPullKey>,
        key: [u8; PASSKEY_LEN],
        proof: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let owner = ctx.accounts.owner.key();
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

    /// Adds a pull key. The two secp256r1 instructions directly before are an
    /// approval by a registered key (action `KEY_CHANGE_ADD`), then the new
    /// key's proof.
    pub fn add_pull_key(
        ctx: Context<ChangePullKeys>,
        new_key: [u8; PASSKEY_LEN],
        approval: PasskeyApproval,
        proof: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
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

    /// Removes a pull key. The secp256r1 instruction directly before is an
    /// approval by a registered key (any of them, the removed one included).
    pub fn remove_pull_key(
        ctx: Context<ChangePullKeys>,
        key: [u8; PASSKEY_LEN],
        approval: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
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

    /// Every passkey lost: sets a replacement with the wallet alone. It takes
    /// effect `RECOVERY_DELAY` (7 days) later; the old keys keep working until
    /// then, and any of them can cancel it. A new start replaces a pending one
    /// and restarts the clock. The secp256r1 instruction directly before is the
    /// replacement's proof.
    pub fn start_pull_key_recovery(
        ctx: Context<ChangePullKeys>,
        new_key: [u8; PASSKEY_LEN],
        proof: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let origin = ctx.accounts.global.origin();
        let pull_keys = &mut ctx.accounts.pull_keys;
        settle(pull_keys, now);

        require!(!pull_keys.is_registered(&new_key), BenchError::PullKeyAlreadyRegistered);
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

    /// Cancels a pending recovery. The secp256r1 instruction directly before is
    /// an approval by a registered key (action `KEY_CHANGE_CANCEL_RECOVERY`,
    /// naming the pending recovery key). The owner's wallet doesn't sign.
    pub fn cancel_pull_key_recovery(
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
}

/// Applies a matured recovery before the keys are used (see `PullKeys::settle`).
fn settle(pull_keys: &mut PullKeys, now: i64) {
    if let Some(key) = pull_keys.settle(now) {
        emit!(PullKeyRecoveryCompleted {
            owner: pull_keys.owner,
            key,
        });
    }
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
    check_expiry(approval.expires_at, now)?;
    let (signer, message) = passkey_signature_before(instructions, back)?;
    require!(pull_keys.is_registered(&signer), BenchError::UnknownPasskey);
    let challenge = key_change_challenge(
        &crate::ID,
        &pull_keys.owner,
        action,
        key,
        pull_keys.counter,
        approval.expires_at,
    );
    verify_webauthn(&message, &challenge, &approval.client_data, origin)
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
/// key, and starting a recovery.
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
