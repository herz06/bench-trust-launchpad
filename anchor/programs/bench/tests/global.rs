//! Global settings: only the upgrade authority creates them; only the admin changes the origin.

mod common;

use bench::BenchError;
use common::*;
use solana_sdk::signature::{Keypair, Signer};

#[test]
fn the_upgrade_authority_initializes_global() {
    let mut env = Env::bare();
    let admin = env.admin.insecure_clone();
    ok(env.send(&[initialize_global_ix(&admin.pubkey(), ORIGIN.as_bytes())], &[&admin]));

    let global = env.global();
    assert_eq!(global.admin, admin.pubkey());
    assert_eq!(global.origin(), ORIGIN.as_bytes());
    assert_eq!(global.bench_payer, solana_sdk::pubkey::Pubkey::default());
    assert!(!global.has_bench_payer());
    assert_eq!(global.approval_signer, solana_sdk::pubkey::Pubkey::default());
    assert!(!global.has_approval_signer());
    assert!(!global.has_pending_bench_payer());
    assert_eq!(global.reserved, [0u8; 49]);
    assert_eq!(env.svm.get_account(&global_pda()).unwrap().data.len(), 362);
}

#[test]
fn nobody_else_can_initialize() {
    let mut env = Env::bare();
    let other = Keypair::new();
    env.svm.airdrop(&other.pubkey(), LAMPORTS_PER_SOL).unwrap();
    fails_bench(
        env.send(&[initialize_global_ix(&other.pubkey(), ORIGIN.as_bytes())], &[&other]),
        0,
        BenchError::NotUpgradeAuthority,
    );
}

#[test]
fn an_immutable_program_cannot_be_initialized() {
    let mut env = Env::bare();
    env.set_upgrade_authority(None);
    let admin = env.admin.insecure_clone();
    fails_bench(
        env.send(&[initialize_global_ix(&admin.pubkey(), ORIGIN.as_bytes())], &[&admin]),
        0,
        BenchError::NotUpgradeAuthority,
    );
}

#[test]
fn global_is_initialized_once() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    fails_at(
        env.send(&[initialize_global_ix(&admin.pubkey(), b"https://other.example")], &[&admin]),
        0,
    );
    assert_eq!(env.global().origin(), ORIGIN.as_bytes());
}

#[test]
fn the_admin_changes_the_origin() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    ok(env.send(&[set_origin_ix(&admin.pubkey(), b"https://bench.markets")], &[&admin]));
    assert_eq!(env.global().origin(), b"https://bench.markets");
    // A shorter origin clears the rest.
    ok(env.send(&[set_origin_ix(&admin.pubkey(), b"http://a.b")], &[&admin]));
    let global = env.global();
    assert_eq!(global.origin(), b"http://a.b");
    assert!(global.passkey_origin[10..].iter().all(|&b| b == 0));
}

#[test]
fn only_the_admin_changes_the_origin() {
    let mut env = Env::new();
    let other = Keypair::new();
    fails_bench(
        env.send(&[set_origin_ix(&other.pubkey(), b"https://evil.example")], &[&other]),
        0,
        BenchError::NotAdmin,
    );
}

#[test]
fn the_origin_must_be_valid() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let too_long = vec![b'a'; 65];
    let bad: [&[u8]; 6] = [
        b"",
        &too_long,
        b"https://bench.markets x",
        b"https://bench\".markets",
        b"https://bench\\.markets",
        "https://bénch.markets".as_bytes(),
    ];
    for origin in bad {
        fails_bench(
            env.send(&[set_origin_ix(&admin.pubkey(), origin)], &[&admin]),
            0,
            BenchError::InvalidOrigin,
        );
    }
    let longest = vec![b'a'; 64];
    ok(env.send(&[set_origin_ix(&admin.pubkey(), &longest)], &[&admin]));
    assert_eq!(env.global().origin(), longest.as_slice());
}
