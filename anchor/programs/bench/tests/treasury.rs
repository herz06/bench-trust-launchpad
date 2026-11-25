//! Bench's share of the fees (`docs/creator-withdrawal-model.md`, Fees): it
//! collects in `["bench_fees"]`, and the permissionless `sweep_treasury`
//! forwards it to the treasury in the settings.

mod common;

use bench::{BenchError, TreasurySet, TreasurySwept};
use common::launchpad::*;
use common::*;
use solana_sdk::{
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

fn admin(env: &Env) -> Keypair {
    env.admin.insecure_clone()
}

fn set_treasury(env: &mut Env, treasury: &Pubkey) -> TxResult {
    let admin = admin(env);
    env.send(&[set_treasury_ix(&admin.pubkey(), treasury)], &[&admin])
}

/// The settings with a treasury that already holds SOL, as a multisig's vault would.
fn with_treasury() -> (Env, Pubkey) {
    let mut env = Env::new();
    let treasury = Pubkey::new_unique();
    env.send_lamports(&treasury, LAMPORTS_PER_SOL);
    ok(set_treasury(&mut env, &treasury));
    (env, treasury)
}

// ------------------------------------------------------------------ set_treasury

#[test]
fn the_treasury_is_unset_until_the_admin_sets_it() {
    let mut env = Env::new();
    assert!(!env.global().has_treasury());
    assert_eq!(env.balance(&bench_fees_pda()), 0);

    let treasury = Pubkey::new_unique();
    let admin_before = env.balance(&env.admin.pubkey());
    let meta = ok(set_treasury(&mut env, &treasury));
    logged(&meta.logs, &TreasurySet { treasury });
    let global = env.global();
    assert_eq!(global.treasury, treasury);
    assert!(global.has_treasury());
    assert!(!global.has_pending_bench_payer());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);
    // The account the fees collect in exists from now on: the admin paid its
    // rent minimum, and nothing else (the transaction's fee is the payer's).
    let rent = env.rent_exempt(0);
    assert_eq!(env.balance(&bench_fees_pda()), rent);
    assert_eq!(env.balance(&env.admin.pubkey()), admin_before - rent);
    println!("set_treasury: {} compute units", meta.compute_units_consumed);
}

#[test]
fn the_admin_can_change_the_treasury_and_pays_the_rent_once() {
    let (mut env, first) = with_treasury();
    let admin_before = env.balance(&env.admin.pubkey());
    let second = Pubkey::new_unique();
    let meta = ok(set_treasury(&mut env, &second));
    logged(&meta.logs, &TreasurySet { treasury: second });
    assert_eq!(env.global().treasury, second);
    assert_ne!(first, second);
    assert_eq!(env.balance(&env.admin.pubkey()), admin_before);
    assert_eq!(env.balance(&bench_fees_pda()), env.rent_exempt(0));
}

#[test]
fn lamports_sent_to_the_fee_account_beforehand_count_towards_its_rent() {
    let mut env = Env::new();
    let rent = env.rent_exempt(0);
    // Less than the minimum can't be sent to an empty account, so someone
    // sends more.
    env.send_lamports(&bench_fees_pda(), rent + 5);
    let admin_before = env.balance(&env.admin.pubkey());
    ok(set_treasury(&mut env, &Pubkey::new_unique()));
    assert_eq!(env.balance(&env.admin.pubkey()), admin_before);
    assert_eq!(env.balance(&bench_fees_pda()), rent + 5);
}

#[test]
fn only_the_admin_sets_the_treasury() {
    let mut env = Env::new();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    let result = env.send(
        &[set_treasury_ix(&stranger.pubkey(), &Pubkey::new_unique())],
        &[&stranger],
    );
    fails_bench(result, 0, BenchError::NotAdmin);
    assert!(!env.global().has_treasury());
}

#[test]
fn the_zero_address_and_the_fee_account_itself_are_refused() {
    let mut env = Env::new();
    fails_bench(set_treasury(&mut env, &Pubkey::default()), 0, BenchError::InvalidTreasury);
    fails_bench(set_treasury(&mut env, &bench_fees_pda()), 0, BenchError::InvalidTreasury);
    assert!(!env.global().has_treasury());
    assert_eq!(env.balance(&bench_fees_pda()), 0);
}

// ------------------------------------------------------------------ sweep_treasury

#[test]
fn anyone_forwards_the_fees_to_the_treasury() {
    let (mut env, treasury) = with_treasury();
    let rent = env.rent_exempt(0);
    env.send_lamports(&bench_fees_pda(), 123_456);
    let treasury_before = env.balance(&treasury);

    // No signer but the fee payer.
    let meta = ok(env.send(&[sweep_treasury_ix(&treasury)], &[]));
    logged(&meta.logs, &TreasurySwept { treasury, lamports: 123_456 });
    assert_eq!(env.balance(&treasury), treasury_before + 123_456);
    assert_eq!(env.balance(&bench_fees_pda()), rent);
    println!("sweep_treasury: {} compute units", meta.compute_units_consumed);

    // Nothing is left to forward.
    fails_bench(env.send(&[sweep_treasury_ix(&treasury)], &[]), 0, BenchError::NothingToSweep);
}

#[test]
fn a_sweep_goes_only_to_the_treasury_in_the_settings() {
    let (mut env, treasury) = with_treasury();
    env.send_lamports(&bench_fees_pda(), 50_000);
    let other = Pubkey::new_unique();
    env.send_lamports(&other, LAMPORTS_PER_SOL);
    fails_bench(env.send(&[sweep_treasury_ix(&other)], &[]), 0, BenchError::WrongTreasury);
    assert_eq!(env.balance(&other), LAMPORTS_PER_SOL);

    // After the admin changes it, the fees go to the new one.
    ok(set_treasury(&mut env, &other));
    fails_bench(env.send(&[sweep_treasury_ix(&treasury)], &[]), 0, BenchError::WrongTreasury);
    ok(env.send(&[sweep_treasury_ix(&other)], &[]));
    assert_eq!(env.balance(&other), LAMPORTS_PER_SOL + 50_000);
}

#[test]
fn nothing_is_swept_while_the_treasury_is_unset() {
    let mut env = Env::new();
    env.send_lamports(&bench_fees_pda(), LAMPORTS_PER_SOL);
    let before = env.balance(&bench_fees_pda());
    // The account the fees collect in is found by the bump `set_treasury`
    // stores, which isn't there yet: the seeds don't match, whatever treasury
    // is named. (The handler's own `TreasuryNotSet` comes after that check.)
    for treasury in [Pubkey::default(), Pubkey::new_unique()] {
        fails_with(
            env.send(&[sweep_treasury_ix(&treasury)], &[]),
            0,
            anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds),
        );
    }
    assert_eq!(env.balance(&bench_fees_pda()), before);
}

/// Solana refuses a payment that leaves an account below its rent minimum, so
/// a small sweep into an empty treasury fails: with the program's own error,
/// and without touching a pull, which never pays the treasury.
#[test]
fn an_empty_treasury_refuses_a_sweep_below_its_rent() {
    let mut env = Env::new();
    let treasury = Pubkey::new_unique();
    ok(set_treasury(&mut env, &treasury));
    let rent = env.rent_exempt(0);
    env.send_lamports(&bench_fees_pda(), rent - 1);
    fails_bench(env.send(&[sweep_treasury_ix(&treasury)], &[]), 0, BenchError::TreasuryBelowRent);
    assert_eq!(env.balance(&treasury), 0);

    // One more lamport and the treasury can take it.
    env.send_lamports(&bench_fees_pda(), 1);
    ok(env.send(&[sweep_treasury_ix(&treasury)], &[]));
    assert_eq!(env.balance(&treasury), rent);
    assert_eq!(env.balance(&bench_fees_pda()), rent);
}
