//! A new pull key, for a lost passkey or a new device (the only way to change
//! an owner's key since 2026-11-28): the wallet, with Bench's approval of the
//! replacement (since 2026-11-26, the audit's finding H002), sets a
//! replacement that takes effect after 7 days; the registered key cancels
//! it, without the wallet, and keeps working until then.

mod common;

use anchor_lang::error::ErrorCode as AnchorError;
use anchor_lang::{AccountDeserialize, AccountSerialize};
use bench::BenchError;
use common::*;
use solana_sdk::{
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

fn registered(env: &mut Env) -> (Keypair, SoftPasskey) {
    let owner = Keypair::new();
    let k1 = SoftPasskey::from_seed("k1");
    ok(env.register(&owner, &k1));
    (owner, k1)
}

#[test]
fn the_wallet_with_benchs_approval_starts_a_recovery() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));
    let pull_keys = env.pull_keys(&owner.pubkey()).unwrap();
    assert!(pull_keys.recovery_pending());
    assert_eq!(pull_keys.recovery_key, r.key());
    assert_eq!(pull_keys.recovery_started_at, NOW);
    assert_eq!(pull_keys.recovery_takes_effect_at(), NOW + RECOVERY_DELAY);
    assert_eq!(pull_keys.registered(), &[k1.key()]);
    assert_eq!(pull_keys.counter, 1);
}

#[test]
fn the_old_key_works_until_the_seventh_day() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));

    // One second before: the replacement approves nothing yet, and the old
    // key still does (its cancel lands).
    env.set_time(NOW + RECOVERY_DELAY - 1);
    fails_bench(env.cancel_recovery(&o, &r), 1, BenchError::UnknownPasskey);
    let pull_keys = env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.registered(), &[k1.key()]);
    assert_eq!(pull_keys.recovery_key, r.key());
    ok(env.cancel_recovery(&o, &k1));
    assert!(!env.pull_keys(&o).unwrap().recovery_pending());
}

/// At exactly 7 days the replacement is the only key. Nothing needs sending
/// for it: the next instruction that uses the keys applies it first (here a
/// new start; the pull does the same, `dlmm_pull.rs`).
#[test]
fn at_seven_days_the_replacement_is_the_only_key() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));

    env.set_time(NOW + RECOVERY_DELAY);
    let next = SoftPasskey::from_seed("the next replacement");
    ok(env.start_recovery(&owner, &next));
    let pull_keys = env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.registered(), &[r.key()]);
    assert_eq!(pull_keys.recovery_key, next.key());
    assert_eq!(pull_keys.recovery_started_at, NOW + RECOVERY_DELAY);
    // The old key approves nothing any more; the replacement does.
    fails_bench(env.cancel_recovery(&o, &k1), 1, BenchError::UnknownPasskey);
    ok(env.cancel_recovery(&o, &r));
    assert_eq!(env.pull_keys(&o).unwrap().registered(), &[r.key()]);
}

#[test]
fn a_new_start_restarts_the_clock() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let r1 = SoftPasskey::from_seed("r1");
    let r2 = SoftPasskey::from_seed("r2");
    ok(env.start_recovery(&owner, &r1));
    env.set_time(NOW + 3 * DAY);
    ok(env.start_recovery(&owner, &r2));
    let pull_keys = env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.recovery_key, r2.key());
    assert_eq!(pull_keys.recovery_started_at, NOW + 3 * DAY);

    // When the first one would have taken effect, nothing changes: the old
    // key still approves, and neither replacement does.
    env.set_time(NOW + RECOVERY_DELAY);
    fails_bench(env.cancel_recovery(&o, &r1), 1, BenchError::UnknownPasskey);
    fails_bench(env.cancel_recovery(&o, &r2), 1, BenchError::UnknownPasskey);
    ok(env.cancel_recovery(&o, &k1));
    assert_eq!(env.pull_keys(&o).unwrap().registered(), &[k1.key()]);
}

#[test]
fn the_second_start_takes_over_seven_days_after_itself() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let r1 = SoftPasskey::from_seed("r1");
    let r2 = SoftPasskey::from_seed("r2");
    ok(env.start_recovery(&owner, &r1));
    env.set_time(NOW + 3 * DAY);
    ok(env.start_recovery(&owner, &r2));

    // One second before the second start's 7 days: still the old key.
    env.set_time(NOW + 3 * DAY + RECOVERY_DELAY - 1);
    fails_bench(env.cancel_recovery(&o, &r2), 1, BenchError::UnknownPasskey);
    // At its 7 days, the second replacement is the only key.
    env.set_time(NOW + 3 * DAY + RECOVERY_DELAY);
    let next = SoftPasskey::from_seed("r3");
    ok(env.start_recovery(&owner, &next));
    assert_eq!(env.pull_keys(&o).unwrap().registered(), &[r2.key()]);
    fails_bench(env.cancel_recovery(&o, &k1), 1, BenchError::UnknownPasskey);
    fails_bench(env.cancel_recovery(&o, &r1), 1, BenchError::UnknownPasskey);
    ok(env.cancel_recovery(&o, &r2));
}

/// Bench's approval of a replacement and the replacement's proof name no
/// counter, so while both are current the same instructions can be sent
/// again in a new transaction the wallet signs: the same replacement starts
/// again, to the same key, its 7 days from then. Accepted (decided
/// 2026-11-27 after the independent review): Bench's approval lasts at most
/// 300 s, so it moves the 7 days by minutes at most and makes approvals in
/// flight fail once, and the key is always the one Bench approved, one of
/// the owner's own sign-in passkeys.
#[test]
fn the_same_replacement_can_be_sent_again_while_its_approval_lasts() {
    let mut env = Env::new();
    let (owner, _) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    let approval_ix = env.key_approval_ix(&o, &r.key(), REPLACEMENT);
    let (proof_ix, proof) = env.proof(&r, &o, &r.key(), &Opts::default());
    let ixs = [approval_ix, proof_ix, start_recovery_ix(&o, r.key(), proof)];
    ok(env.send(&ixs, &[&owner]));
    assert_eq!(env.pull_keys(&o).unwrap().counter, 1);

    env.advance(60);
    ok(env.send(&ixs, &[&owner]));
    let pull_keys = env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.recovery_key, r.key());
    assert_eq!(pull_keys.recovery_started_at, NOW + 60);
    assert_eq!(pull_keys.counter, 2);

    // Once Bench's approval has run out (240 s, as Bench's backend gives
    // it), never again.
    env.set_time(NOW + 241);
    fails_bench(env.send(&ixs, &[&owner]), 2, BenchError::KeyApprovalExpired);
    assert_eq!(env.pull_keys(&o).unwrap().counter, 2);
}

#[test]
fn starting_needs_the_wallet() {
    let mut env = Env::new();
    let (owner, _k1) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    let approval_ix = env.key_approval_ix(&o, &r.key(), REPLACEMENT);
    let (proof_ix, proof) = env.proof(&r, &o, &r.key(), &Opts::default());
    let ix = unsigned(start_recovery_ix(&o, r.key(), proof), &o);
    fails_with(env.send(&[approval_ix, proof_ix, ix], &[]), 2, AnchorError::AccountNotSigner as u32);
}

#[test]
fn starting_needs_registered_pull_keys() {
    let mut env = Env::new();
    let owner = Keypair::new();
    fails_with(
        env.start_recovery(&owner, &SoftPasskey::from_seed("replacement")),
        2,
        AnchorError::AccountNotInitialized as u32,
    );
}

#[test]
fn starting_refuses_a_registered_key() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    fails_bench(env.start_recovery(&owner, &k1), 2, BenchError::PullKeyAlreadyRegistered);
}

#[test]
fn starting_needs_the_replacements_proof() {
    let mut env = Env::new();
    let (owner, _k1) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    let other = SoftPasskey::from_seed("other");
    let approval_ix = env.key_approval_ix(&o, &r.key(), REPLACEMENT);
    let (proof_ix, proof) = env.proof(&other, &o, &r.key(), &Opts::default());
    fails_bench(
        env.send(&[approval_ix, proof_ix, start_recovery_ix(&o, r.key(), proof)], &[&owner]),
        2,
        BenchError::WrongPasskey,
    );
}

/// The audit's finding H002: the wallet's signature and the replacement's
/// own proof, as a copied signing session could make for a software key of
/// its own, were enough to start a replacement that takes over the pull in
/// 7 days. Now Bench's approval of that very key, for a replacement, is needed.
#[test]
fn the_wallet_and_a_proof_alone_start_nothing() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let theirs = SoftPasskey::from_seed("a key the attacker made");
    let start = |env: &mut Env| {
        let (proof_ix, proof) = env.proof(&theirs, &o, &theirs.key(), &Opts::default());
        (proof_ix, start_recovery_ix(&o, theirs.key(), proof))
    };
    // No approval.
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[proof_ix, ix], &[&owner]), 1, BenchError::MissingKeyApproval);
    // The attacker's own approval.
    let message = key_approval_preimage(&PROGRAM_ID, &o, &theirs.key(), REPLACEMENT, env.now() + 240);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(
        env.send(&[signed_ed25519_ix(&Keypair::new(), &message), proof_ix, ix], &[&owner]),
        2,
        BenchError::WrongApprovalSigner,
    );
    // Bench's approval of the key as a first key, of another key, or expired.
    let first_key = env.key_approval_ix(&o, &theirs.key(), FIRST_KEY);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[first_key, proof_ix, ix], &[&owner]), 2, BenchError::BadKeyApproval);
    let another = env.key_approval_ix(&o, &SoftPasskey::from_seed("another").key(), REPLACEMENT);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[another, proof_ix, ix], &[&owner]), 2, BenchError::ApprovalNotForThisKey);
    let expired = env.key_approval_ix_in(&o, &theirs.key(), REPLACEMENT, -1);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[expired, proof_ix, ix], &[&owner]), 2, BenchError::KeyApprovalExpired);

    let pull_keys = env.pull_keys(&o).unwrap();
    assert!(!pull_keys.recovery_pending());
    assert_eq!(pull_keys.registered(), &[k1.key()]);
    assert_eq!(pull_keys.counter, 0);
}

#[test]
fn the_registered_key_cancels_without_the_wallet() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    ok(env.start_recovery(&owner, &SoftPasskey::from_seed("replacement")));
    let before = env.pull_keys(&owner.pubkey()).unwrap().counter;

    // Only Bench's payer signs the transaction.
    ok(env.cancel_recovery(&owner.pubkey(), &k1));
    let pull_keys = env.pull_keys(&owner.pubkey()).unwrap();
    assert!(!pull_keys.recovery_pending());
    assert_eq!(pull_keys.recovery_key, [0u8; 33]);
    assert_eq!(pull_keys.recovery_started_at, 0);
    assert_eq!(pull_keys.registered(), &[k1.key()]);
    assert_eq!(pull_keys.counter, before + 1);
}

#[test]
fn the_replacement_cannot_cancel_its_own_recovery() {
    let mut env = Env::new();
    let (owner, _k1) = registered(&mut env);
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));
    fails_bench(env.cancel_recovery(&owner.pubkey(), &r), 1, BenchError::UnknownPasskey);
}

#[test]
fn cancelling_needs_a_pending_recovery() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let (approval_ix, approval) = env.approval(&k1, &o, CANCEL, &[0u8; 33], &Opts::default());
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::NoRecoveryPending,
    );
}

#[test]
fn a_recovery_that_took_effect_cannot_be_cancelled() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));
    // Signed while still pending, sent once the 7 days have passed.
    let o = owner.pubkey();
    let opts = Opts {
        expires_in: 300,
        ..Opts::default()
    };
    env.set_time(NOW + RECOVERY_DELAY - 100);
    let (approval_ix, approval) = env.approval(&k1, &o, CANCEL, &r.key(), &opts);
    env.set_time(NOW + RECOVERY_DELAY);
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::NoRecoveryPending,
    );
}

#[test]
fn a_cancel_approval_works_once() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    ok(env.start_recovery(&owner, &r));
    let (approval_ix, approval) = env.approval(&k1, &o, CANCEL, &r.key(), &Opts::default());
    ok(env.send(&[approval_ix.clone(), cancel_recovery_ix(&o, approval.clone())], &[]));
    // The same replacement started again: the old cancel approval no longer counts.
    ok(env.start_recovery(&owner, &r));
    fails_bench(
        env.send(&[approval_ix, cancel_recovery_ix(&o, approval)], &[]),
        1,
        BenchError::WrongPasskeyChallenge,
    );
    assert!(env.pull_keys(&o).unwrap().recovery_pending());
}

/// The replacement path's refusals the first review's fixes added and no test
/// pinned (the second review's T18, 2026-11-27): no approval key named, an
/// approval valid for too long, one for another owner's wallet, and one that
/// isn't directly before the replacement's proof.
#[test]
fn a_start_refuses_every_approval_but_benchs_for_exactly_this_replacement() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let r = SoftPasskey::from_seed("replacement");
    let start = |env: &mut Env| {
        let (proof_ix, proof) = env.proof(&r, &o, &r.key(), &Opts::default());
        (proof_ix, start_recovery_ix(&o, r.key(), proof))
    };

    // Valid for longer than the program allows.
    let too_long = env.key_approval_ix_in(&o, &r.key(), REPLACEMENT, bench::MAX_KEY_APPROVAL_LIFETIME + 1);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[too_long, proof_ix, ix], &[&owner]), 2, BenchError::KeyApprovalTooLong);
    // Bench's approval of the same key, for another owner's wallet.
    let elsewhere = env.key_approval_ix(&Keypair::new().pubkey(), &r.key(), REPLACEMENT);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[elsewhere, proof_ix, ix], &[&owner]), 2, BenchError::ApprovalNotForThisWallet);
    // The right approval, but not directly before the proof: after it, or
    // with another instruction between.
    let approval = env.key_approval_ix(&o, &r.key(), REPLACEMENT);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(env.send(&[proof_ix.clone(), approval.clone(), ix.clone()], &[&owner]), 2, BenchError::MissingKeyApproval);
    let between = solana_sdk::instruction::Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            solana_sdk::instruction::AccountMeta::new(o, true),
            solana_sdk::instruction::AccountMeta::new(o, false),
        ],
        data: [2u32.to_le_bytes().as_slice(), &0u64.to_le_bytes()].concat(),
    };
    fails_bench(env.send(&[approval, between, proof_ix, ix], &[&owner]), 3, BenchError::MissingKeyApproval);
    // No approval key named in the settings: nothing Bench signs counts.
    let mut account = env.svm.get_account(&global_pda()).unwrap();
    let mut global = bench::Global::try_deserialize(&mut account.data.as_slice()).unwrap();
    global.approval_signer = Pubkey::default();
    let mut data = Vec::new();
    global.try_serialize(&mut data).unwrap();
    account.data = data;
    env.svm.set_account(global_pda(), account).unwrap();
    let message = key_approval_preimage(&PROGRAM_ID, &o, &r.key(), REPLACEMENT, env.now() + 240);
    let (proof_ix, ix) = start(&mut env);
    fails_bench(
        env.send(&[signed_ed25519_ix(&test_approver(), &message), proof_ix, ix], &[&owner]),
        2,
        BenchError::ApprovalSignerNotSet,
    );

    let pull_keys = env.pull_keys(&o).unwrap();
    assert!(!pull_keys.recovery_pending());
    assert_eq!(pull_keys.registered(), &[k1.key()]);
    assert_eq!(pull_keys.counter, 0);
}
