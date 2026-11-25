//! Global settings: only the upgrade authority creates them; only the admin
//! changes the origin; the admin hands over in two steps.

mod common;

use bench::{AdminProposed, AdminSet, BenchError};
use common::launchpad::logged;
use common::*;
use solana_sdk::{
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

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
    assert!(!global.has_pending_admin());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);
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
    fails_in_use(
        env.send(&[initialize_global_ix(&admin.pubkey(), b"https://other.example")], &[&admin]),
        0,
        &global_pda(),
    );
    assert_eq!(env.global().origin(), ORIGIN.as_bytes());
}

#[test]
fn another_program_s_upgrade_authority_can_t_initialize() {
    // Mallory deploys a program of her own, so its ProgramData names her as
    // the upgrade authority, and passes that in place of Bench's.
    let mut env = Env::bare();
    let mallory = Keypair::new();
    env.svm.airdrop(&mallory.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let theirs = Pubkey::find_program_address(
        &[CPI_PROBE.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0;
    let mut account = env.svm.get_account(&theirs).expect("the probe's ProgramData");
    assert_eq!(&account.data[..4], &3u32.to_le_bytes(), "ProgramData tag");
    account.data[12] = 1;
    account.data[13..45].copy_from_slice(mallory.pubkey().as_ref());
    env.svm.set_account(theirs, account).unwrap();

    let ix = with_account(
        initialize_global_ix(&mallory.pubkey(), ORIGIN.as_bytes()),
        &program_data_pda(),
        &theirs,
    );
    fails_with(env.send(&[ix], &[&mallory]), 0, anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds));
    assert!(env.svm.get_account(&global_pda()).is_none());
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

// ------------------------------------------------------------------ the admin, in two steps

/// The admin names a new admin, who takes over only once their own key
/// confirms (step 10, part 6, decided 2026-11-13), so a mistyped address
/// can't lock the settings for good.
#[test]
fn the_admin_hands_over_in_two_steps() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let next = Keypair::new();
    let stranger = Keypair::new();

    // Only the admin names one, and never the zero address or the program's own.
    fails_bench(
        env.send(&[set_admin_ix(&stranger.pubkey(), &next.pubkey())], &[&stranger]),
        0,
        BenchError::NotAdmin,
    );
    for invalid in [Pubkey::default(), PROGRAM_ID] {
        fails_bench(
            env.send(&[set_admin_ix(&admin.pubkey(), &invalid)], &[&admin]),
            0,
            BenchError::InvalidAdmin,
        );
    }
    fails_bench(env.send(&[accept_admin_ix(&next.pubkey())], &[&next]), 0, BenchError::NoPendingAdmin);

    let meta = ok(env.send(&[set_admin_ix(&admin.pubkey(), &next.pubkey())], &[&admin]));
    logged(&meta.logs, &AdminProposed { admin: next.pubkey() });
    let global = env.global();
    assert_eq!(global.pending_admin, next.pubkey());
    // Until the named key confirms, the admin is still the admin.
    assert_eq!(global.admin, admin.pubkey());
    ok(env.send(&[set_origin_ix(&admin.pubkey(), b"https://still.example")], &[&admin]));

    // Only the named key confirms.
    fails_bench(
        env.send(&[accept_admin_ix(&stranger.pubkey())], &[&stranger]),
        0,
        BenchError::NotPendingAdmin,
    );
    let meta = ok(env.send(&[accept_admin_ix(&next.pubkey())], &[&next]));
    logged(&meta.logs, &AdminSet { admin: next.pubkey() });
    let global = env.global();
    assert_eq!(global.admin, next.pubkey());
    assert!(!global.has_pending_admin());

    // The old admin can't change anything any more; the new one can.
    fails_bench(
        env.send(&[set_origin_ix(&admin.pubkey(), b"https://old.example")], &[&admin]),
        0,
        BenchError::NotAdmin,
    );
    ok(env.send(&[set_origin_ix(&next.pubkey(), b"https://new.example")], &[&next]));
    // Confirming again does nothing: nobody waits.
    fails_bench(env.send(&[accept_admin_ix(&next.pubkey())], &[&next]), 0, BenchError::NoPendingAdmin);
}

#[test]
fn naming_the_admin_again_withdraws_a_proposal() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let named = Keypair::new();
    ok(env.send(&[set_admin_ix(&admin.pubkey(), &named.pubkey())], &[&admin]));
    ok(env.send(&[set_admin_ix(&admin.pubkey(), &admin.pubkey())], &[&admin]));
    fails_bench(
        env.send(&[accept_admin_ix(&named.pubkey())], &[&named]),
        0,
        BenchError::NotPendingAdmin,
    );
    // The admin confirming itself changes nothing, and clears the proposal.
    ok(env.send(&[accept_admin_ix(&admin.pubkey())], &[&admin]));
    let global = env.global();
    assert_eq!(global.admin, admin.pubkey());
    assert!(!global.has_pending_admin());
}
