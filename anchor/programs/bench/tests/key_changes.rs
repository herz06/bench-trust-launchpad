//! `add_pull_key` and `remove_pull_key`: the wallet's signature plus an
//! approval by a registered key; adding also needs the new key's proof.

mod common;

use anchor_lang::error::ErrorCode as AnchorError;
use bench::BenchError;
use common::*;
use solana_sdk::signature::{Keypair, Signer};

/// An owner with `k1` registered.
fn registered(env: &mut Env) -> (Keypair, SoftPasskey) {
    let owner = Keypair::new();
    let k1 = SoftPasskey::from_seed("k1");
    ok(env.register(&owner, &k1));
    (owner, k1)
}

fn keys(env: &Env, owner: &Keypair) -> Vec<[u8; 33]> {
    env.pull_keys(&owner.pubkey()).unwrap().registered().to_vec()
}

#[test]
fn adds_a_second_key() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    ok(env.add(&owner, &k1, &k2));
    let pull_keys = env.pull_keys(&owner.pubkey()).unwrap();
    assert_eq!(pull_keys.registered(), &[k1.key(), k2.key()]);
    assert_eq!(pull_keys.counter, 1);
    // The new key can approve changes too.
    let k3 = SoftPasskey::from_seed("k3");
    ok(env.add(&owner, &k2, &k3));
    assert_eq!(keys(&env, &owner), vec![k1.key(), k2.key(), k3.key()]);
    assert_eq!(env.pull_keys(&owner.pubkey()).unwrap().counter, 2);
}

#[test]
fn adding_needs_an_approval_by_a_registered_key() {
    let mut env = Env::new();
    let (owner, _k1) = registered(&mut env);
    let stranger = SoftPasskey::from_seed("stranger");
    let k2 = SoftPasskey::from_seed("k2");
    fails_bench(env.add(&owner, &stranger, &k2), 2, BenchError::UnknownPasskey);
    // The new key can't approve itself either.
    fails_bench(env.add(&owner, &k2, &k2), 2, BenchError::UnknownPasskey);
}

#[test]
fn adding_needs_the_new_keys_own_proof() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    let k3 = SoftPasskey::from_seed("k3");
    let (approval_ix, approval) = env.approval(&k1, &o, ADD, &k2.key(), &Opts::default());
    // k3 signs the proof for k2's key.
    let (proof_ix, proof) = env.proof(&k3, &o, &k2.key(), &Opts::default());
    let ix = add_ix(&o, k2.key(), approval, proof);
    fails_bench(env.send(&[approval_ix, proof_ix, ix], &[&owner]), 2, BenchError::WrongPasskey);
}

#[test]
fn adding_needs_both_checks_in_order() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    let (approval_ix, approval) = env.approval(&k1, &o, ADD, &k2.key(), &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    let ix = add_ix(&o, k2.key(), approval, proof);
    // Swapped: the approval slot holds the new key's proof.
    fails_bench(
        env.send(&[proof_ix.clone(), approval_ix.clone(), ix.clone()], &[&owner]),
        2,
        BenchError::UnknownPasskey,
    );
    // Only one check.
    fails_bench(env.send(&[proof_ix.clone(), ix.clone()], &[&owner]), 1, BenchError::MissingPasskeySignature);
    // Something in between.
    fails_bench(
        env.send(&[approval_ix.clone(), filler_ix(), proof_ix.clone(), ix.clone()], &[&owner]),
        3,
        BenchError::MissingPasskeySignature,
    );
    // A valid approval, but no proof directly before.
    fails_bench(
        env.send(&[approval_ix.clone(), filler_ix(), ix.clone()], &[&owner]),
        2,
        BenchError::MissingPasskeySignature,
    );
    // Something after the proof: the approval slot then holds the proof (an unknown key).
    fails_bench(
        env.send(&[approval_ix.clone(), proof_ix.clone(), filler_ix(), ix.clone()], &[&owner]),
        3,
        BenchError::UnknownPasskey,
    );
    // In order, it works.
    ok(env.send(&[approval_ix, proof_ix, ix], &[&owner]));
}

#[test]
fn refuses_a_key_that_is_already_registered() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    fails_bench(env.add(&owner, &k1, &k1), 2, BenchError::PullKeyAlreadyRegistered);
}

#[test]
fn holds_at_most_four_keys() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    for seed in ["k2", "k3", "k4"] {
        ok(env.add(&owner, &k1, &SoftPasskey::from_seed(seed)));
    }
    assert_eq!(keys(&env, &owner).len(), 4);
    fails_bench(env.add(&owner, &k1, &SoftPasskey::from_seed("k5")), 2, BenchError::TooManyPullKeys);
}

#[test]
fn adding_needs_the_owners_signature() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    let (approval_ix, approval) = env.approval(&k1, &o, ADD, &k2.key(), &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    let ix = unsigned(add_ix(&o, k2.key(), approval, proof), &o);
    fails_with(
        env.send(&[approval_ix, proof_ix, ix], &[]),
        2,
        AnchorError::AccountNotSigner as u32,
    );
}

#[test]
fn an_approval_works_once() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    let (approval_ix, approval) = env.approval(&k1, &o, ADD, &k2.key(), &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    ok(env.send(
        &[approval_ix.clone(), proof_ix, add_ix(&o, k2.key(), approval.clone(), proof)],
        &[&owner],
    ));
    ok(env.remove(&owner, &k1, &k2.key()));
    // Replaying the first approval (counter 0; the account is at 2 now) for the same change.
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    fails_bench(
        env.send(&[approval_ix, proof_ix, add_ix(&o, k2.key(), approval, proof)], &[&owner]),
        2,
        BenchError::WrongPasskeyChallenge,
    );
}

#[test]
fn an_approval_names_its_action_and_key() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    let k3 = SoftPasskey::from_seed("k3");
    // An approval to remove k2, used to add it.
    let (approval_ix, approval) = env.approval(&k1, &o, REMOVE, &k2.key(), &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    fails_bench(
        env.send(&[approval_ix, proof_ix, add_ix(&o, k2.key(), approval, proof)], &[&owner]),
        2,
        BenchError::WrongPasskeyChallenge,
    );
    // An approval to add k3, used to add k2.
    let (approval_ix, approval) = env.approval(&k1, &o, ADD, &k3.key(), &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    fails_bench(
        env.send(&[approval_ix, proof_ix, add_ix(&o, k2.key(), approval, proof)], &[&owner]),
        2,
        BenchError::WrongPasskeyChallenge,
    );
    // Another owner's approval.
    let someone = Keypair::new();
    let (approval_ix, approval) = env.approval_at(&k1, &someone.pubkey(), ADD, &k2.key(), 0, &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    fails_bench(
        env.send(&[approval_ix, proof_ix, add_ix(&o, k2.key(), approval, proof)], &[&owner]),
        2,
        BenchError::WrongPasskeyChallenge,
    );
}

#[test]
fn removes_a_key_and_keeps_the_order() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    let k3 = SoftPasskey::from_seed("k3");
    ok(env.add(&owner, &k1, &k2));
    ok(env.add(&owner, &k1, &k3));
    ok(env.remove(&owner, &k3, &k2.key()));
    let pull_keys = env.pull_keys(&owner.pubkey()).unwrap();
    assert_eq!(pull_keys.registered(), &[k1.key(), k3.key()]);
    assert_eq!(pull_keys.keys[2], [0u8; 33]);
    assert_eq!(pull_keys.counter, 3);
    // The removed key no longer approves anything.
    fails_bench(env.remove(&owner, &k2, &k3.key()), 1, BenchError::UnknownPasskey);
}

#[test]
fn a_key_can_approve_its_own_removal() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    ok(env.add(&owner, &k1, &k2));
    ok(env.remove(&owner, &k1, &k1.key()));
    assert_eq!(keys(&env, &owner), vec![k2.key()]);
}

#[test]
fn the_last_key_cannot_be_removed() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    fails_bench(env.remove(&owner, &k1, &k1.key()), 1, BenchError::LastPullKey);
    assert_eq!(keys(&env, &owner), vec![k1.key()]);
}

#[test]
fn refuses_to_remove_an_unregistered_key() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    fails_bench(env.remove(&owner, &k1, &k2.key()), 1, BenchError::PullKeyNotRegistered);
}

#[test]
fn removing_needs_a_registered_approver() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    ok(env.add(&owner, &k1, &k2));
    let stranger = SoftPasskey::from_seed("stranger");
    fails_bench(env.remove(&owner, &stranger, &k2.key()), 1, BenchError::UnknownPasskey);
}

#[test]
fn removing_needs_the_owners_signature() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    ok(env.add(&owner, &k1, &k2));
    let o = owner.pubkey();
    let (approval_ix, approval) = env.approval(&k1, &o, REMOVE, &k2.key(), &Opts::default());
    let ix = unsigned(remove_ix(&o, k2.key(), approval), &o);
    fails_with(env.send(&[approval_ix, ix], &[]), 1, AnchorError::AccountNotSigner as u32);
}

#[test]
fn refuses_an_expired_approval() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    ok(env.add(&owner, &k1, &k2));
    let o = owner.pubkey();
    let opts = Opts {
        expires_in: -1,
        ..Opts::default()
    };
    let (approval_ix, approval) = env.approval(&k1, &o, REMOVE, &k2.key(), &opts);
    fails_bench(
        env.send(&[approval_ix, remove_ix(&o, k2.key(), approval)], &[&owner]),
        1,
        BenchError::ApprovalExpired,
    );
}

#[test]
fn another_owner_cannot_change_these_keys() {
    let mut env = Env::new();
    let (owner, k1) = registered(&mut env);
    let k2 = SoftPasskey::from_seed("k2");
    ok(env.add(&owner, &k1, &k2));
    // Mallory signs, but points the instruction at the owner's pull keys.
    let mallory = Keypair::new();
    let (approval_ix, approval) = env.approval(&k1, &owner.pubkey(), REMOVE, &k2.key(), &Opts::default());
    let mut ix = remove_ix(&mallory.pubkey(), k2.key(), approval);
    let theirs = pull_keys_pda(&mallory.pubkey());
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == theirs {
            meta.pubkey = pull_keys_pda(&owner.pubkey());
        }
    }
    fails_with(env.send(&[approval_ix, ix], &[&mallory]), 1, AnchorError::ConstraintSeeds as u32);
    assert_eq!(keys(&env, &owner).len(), 2);
}
