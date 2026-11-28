//! The key change a registered key approves: cancelling a pending recovery
//! (`cancel_pull_key_recovery`). Adding and removing keys were removed on
//! 2026-11-28 (one pull key per owner): their instructions are gone, and an
//! approval made for either can't cancel. A registered key's approval names
//! the action, the key, the owner and the counter, and lasts at most 300 s.

mod common;

use anchor_lang::error::ErrorCode as AnchorError;
use bench::BenchError;
use common::*;
use sha2::{Digest, Sha256};
use solana_sdk::{
    instruction::{AccountMeta, Instruction},
    signature::{Keypair, Signer},
};

/// An owner with `k1` registered and a replacement pending.
fn pending(env: &mut Env) -> (Keypair, SoftPasskey, SoftPasskey) {
    let owner = Keypair::new();
    let k1 = SoftPasskey::from_seed("k1");
    ok(env.register(&owner, &k1));
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));
    (owner, k1, r)
}

fn still_pending(env: &Env, owner: &Keypair, r: &SoftPasskey) {
    let pull_keys = env.pull_keys(&owner.pubkey()).unwrap();
    assert!(pull_keys.recovery_pending());
    assert_eq!(pull_keys.recovery_key, r.key());
}

#[test]
fn a_cancel_needs_an_approval_by_a_registered_key() {
    let mut env = Env::new();
    let (owner, _k1, r) = pending(&mut env);
    fails_bench(
        env.cancel_recovery(&owner.pubkey(), &SoftPasskey::from_seed("stranger")),
        1,
        BenchError::UnknownPasskey,
    );
    // Another owner's registered key, approving a cancel of this owner's recovery.
    let mallory = Keypair::new();
    let theirs = SoftPasskey::from_seed("mallory's key");
    ok(env.register(&mallory, &theirs));
    fails_bench(env.cancel_recovery(&owner.pubkey(), &theirs), 1, BenchError::UnknownPasskey);
    still_pending(&env, &owner, &r);
}

/// The challenge carries the action, the pending key, the owner and the
/// counter: an approval of anything else is refused. Actions 1 and 2 were
/// adding and removing a key; a passkey's old approval of either, for the
/// same key and counter, cancels nothing.
#[test]
fn a_cancel_approval_names_its_action_key_and_owner() {
    let mut env = Env::new();
    let (owner, k1, r) = pending(&mut env);
    let o = owner.pubkey();
    for action in [1u8, 2] {
        let (approval_ix, approval) = env.approval(&k1, &o, action, &r.key(), &Opts::default());
        fails_bench(
            env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
            1,
            BenchError::WrongPasskeyChallenge,
        );
    }
    // Another key than the pending one.
    let (approval_ix, approval) =
        env.approval(&k1, &o, CANCEL, &SoftPasskey::from_seed("another").key(), &Opts::default());
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::WrongPasskeyChallenge,
    );
    // The right action and key, for another owner's wallet.
    let (approval_ix, approval) =
        env.approval_at(&k1, &Keypair::new().pubkey(), CANCEL, &r.key(), 1, &Opts::default());
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::WrongPasskeyChallenge,
    );
    // Another counter (the start moved it to 1).
    let (approval_ix, approval) = env.approval_at(&k1, &o, CANCEL, &r.key(), 0, &Opts::default());
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::WrongPasskeyChallenge,
    );
    still_pending(&env, &owner, &r);
    ok(env.cancel_recovery(&o, &k1));
}

#[test]
fn a_cancel_approval_comes_directly_before() {
    let mut env = Env::new();
    let (owner, k1, r) = pending(&mut env);
    let o = owner.pubkey();
    let (approval_ix, approval) = env.approval(&k1, &o, CANCEL, &r.key(), &Opts::default());
    let cancel = cancel_recovery_ix(&o, approval);
    // None at all.
    fails_bench(env.send(&[cancel.clone()], &[]), 0, BenchError::MissingPasskeySignature);
    // Something in between.
    fails_bench(
        env.send(&[approval_ix.clone(), filler_ix(), cancel.clone()], &[]),
        2,
        BenchError::MissingPasskeySignature,
    );
    // After it.
    fails_bench(
        env.send(&[cancel.clone(), approval_ix.clone()], &[]),
        0,
        BenchError::MissingPasskeySignature,
    );
    still_pending(&env, &owner, &r);
    ok(env.send(&[approval_ix, cancel], &[]));
    assert!(!env.pull_keys(&o).unwrap().recovery_pending());
}

#[test]
fn a_cancel_approval_is_current_and_short_lived() {
    let mut env = Env::new();
    let (owner, k1, r) = pending(&mut env);
    let o = owner.pubkey();
    let expired = Opts {
        expires_in: -1,
        ..Opts::default()
    };
    let (approval_ix, approval) = env.approval(&k1, &o, CANCEL, &r.key(), &expired);
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::ApprovalExpired,
    );
    let too_long = Opts {
        expires_in: bench::MAX_APPROVAL_LIFETIME + 1,
        ..Opts::default()
    };
    let (approval_ix, approval) = env.approval(&k1, &o, CANCEL, &r.key(), &too_long);
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::ApprovalTooLong,
    );
    still_pending(&env, &owner, &r);
}

/// Bench's payer signs the transaction (`Env::cancel_recovery`), never the
/// owner, so the approval's challenge is what ties a cancel to one account:
/// it names the owner. Here both owners even hold the same passkey and the
/// same pending replacement, and an approval of one's cancel still can't
/// cancel the other's.
#[test]
fn a_cancel_touches_only_the_account_its_approval_names() {
    let mut env = Env::new();
    let (owner, k1, r) = pending(&mut env);
    let (other, other_k1, other_r) = pending(&mut env);
    assert_eq!((k1.key(), r.key()), (other_k1.key(), other_r.key()));
    // An approval of the owner's cancel, sent against the other owner's account.
    let (approval_ix, approval) = env.approval(&k1, &owner.pubkey(), CANCEL, &r.key(), &Opts::default());
    let mut ix = cancel_recovery_ix(&owner.pubkey(), approval);
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == pull_keys_pda(&owner.pubkey()) {
            meta.pubkey = pull_keys_pda(&other.pubkey());
        }
    }
    fails_bench(env.send(&[approval_ix, ix], &[]), 1, BenchError::WrongPasskeyChallenge);
    still_pending(&env, &owner, &r);
    still_pending(&env, &other, &other_r);
    ok(env.cancel_recovery(&other.pubkey(), &other_k1));
    still_pending(&env, &owner, &r);
}

/// `add_pull_key` and `remove_pull_key` are no longer instructions of the
/// program: their data, whatever follows the discriminator, is refused before
/// any account is read.
#[test]
fn adding_and_removing_keys_are_gone() {
    let mut env = Env::new();
    let (owner, k1, _r) = pending(&mut env);
    let o = owner.pubkey();
    for name in ["add_pull_key", "remove_pull_key"] {
        let discriminator = Sha256::digest(format!("global:{name}").as_bytes());
        let ix = Instruction {
            program_id: PROGRAM_ID,
            accounts: vec![
                AccountMeta::new_readonly(o, true),
                AccountMeta::new_readonly(global_pda(), false),
                AccountMeta::new(pull_keys_pda(&o), false),
                AccountMeta::new_readonly(INSTRUCTIONS_SYSVAR_ID, false),
            ],
            data: [&discriminator[..8], &[0u8; 64][..]].concat(),
        };
        fails_with(
            env.send(&[ix], &[&owner]),
            0,
            AnchorError::InstructionFallbackNotFound as u32,
        );
    }
    let pull_keys = env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.registered(), &[k1.key()]);
    assert_eq!(pull_keys.counter, 1);
}

/// An account from before one key per owner may hold several keys (devnet's
/// owners could add them). Each still approves until a replacement takes
/// over; then the replacement is the only key.
#[test]
fn an_account_with_several_keys_from_before_keeps_them_until_a_replacement() {
    let mut env = Env::new();
    let (owner, k1, r) = pending(&mut env);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("a second key from before");
    env.write_pull_keys(&o, &[k1.key(), k2.key()]);
    // The second key cancels, as the first could.
    ok(env.cancel_recovery(&o, &k2));
    assert_eq!(env.pull_keys(&o).unwrap().registered(), &[k1.key(), k2.key()]);
    // A replacement started again takes over after its 7 days, from both.
    env.set_time(NOW + DAY);
    ok(env.start_recovery(&owner, &r));
    env.set_time(NOW + DAY + RECOVERY_DELAY);
    let next = SoftPasskey::from_seed("the next replacement");
    ok(env.start_recovery(&owner, &next));
    let pull_keys = env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.registered(), &[r.key()]);
    assert_eq!(pull_keys.key_count, 1);
    assert_eq!(&pull_keys.keys[1..], &[[0u8; 33]; 3]);
    fails_bench(env.cancel_recovery(&o, &k1), 1, BenchError::UnknownPasskey);
    fails_bench(env.cancel_recovery(&o, &k2), 1, BenchError::UnknownPasskey);
    ok(env.cancel_recovery(&o, &r));
}
