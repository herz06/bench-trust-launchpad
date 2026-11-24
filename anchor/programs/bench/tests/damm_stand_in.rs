//! Bench's own checks of DAMM v2 (step 10, part 6, decided 2026-11-13),
//! against a stand-in for DAMM v2 that breaks one rule at a time
//! (`programs/damm_stand_in`), loaded at DAMM v2's address once a token is
//! live. The real DAMM v2 never takes more than it was offered and keeps its
//! pool's prices in order (the other tests run it); these show that Bench
//! would refuse if an upgrade of DAMM v2 did otherwise.
//!
//! What the stand-in does is a byte the test writes into the pool's padding
//! (`damm_stand_in::MODE_OFFSET`): 0, nothing moves; 1, the fee claim takes a
//! token from Bench's vault; 2, the removal does; 3, the sale takes a token
//! more than it was offered; 4, the removal pays wrapped SOL in and the sale
//! takes some back; 5, the removal pays wrapped SOL in and the restart takes
//! some back.

mod common;

use bench::{BenchError, LaunchRecord, DAMM_MAX_SQRT_PRICE};
use common::launchpad::*;
use common::*;
use solana_sdk::pubkey::Pubkey;

/// What the test puts into Bench's token vault, for the stand-in to take.
const VAULT: u64 = 1_000_000;

/// Where DAMM v2 keeps a pool's range and price (`instructions/damm.rs`).
const SQRT_MIN: usize = 424;
const SQRT_MAX: usize = 440;
const SQRT_PRICE: usize = 456;

/// A live token with a treasury, its DAMM v2 replaced by the stand-in in
/// `mode`, and `VAULT` tokens in Bench's vault.
fn stand_in(mode: u8) -> Launchpad {
    let (mut pad, _) = Launchpad::damm_live(&[LAMPORTS_PER_SOL]);
    pad.set_treasury();
    pad.env.svm.add_program(CP_AMM, &damm_stand_in_bytes()).expect("load the stand-in");
    let pool = pad.addresses().pool;
    let mut account = pad.env.svm.get_account(&pool).unwrap();
    account.data[damm_stand_in::MODE_OFFSET] = mode;
    pad.env.svm.set_account(pool, account).unwrap();
    let vault = token_vault_pda(&pad.mint);
    set_token_amount(&mut pad, &vault, VAULT);
    pad
}

fn set_token_amount(pad: &mut Launchpad, address: &Pubkey, amount: u64) {
    let mut account = pad.env.svm.get_account(address).unwrap();
    account.data[64..72].copy_from_slice(&amount.to_le_bytes());
    pad.env.svm.set_account(*address, account).unwrap();
}

/// Writes one of the pool's three prices.
fn set_pool_price(pad: &mut Launchpad, offset: usize, value: u128) {
    let pool = pad.addresses().pool;
    let mut account = pad.env.svm.get_account(&pool).unwrap();
    account.data[offset..offset + 16].copy_from_slice(&value.to_le_bytes());
    pad.env.svm.set_account(pool, account).unwrap();
}

/// The pull's instruction in its transaction (after the passkey check).
const PULL: u8 = 1;

#[test]
fn a_stand_in_that_moves_nothing_lets_the_pull_land() {
    // The stand-in is wired right: a DAMM v2 that takes nothing and moves
    // no price is accepted, and the restart is owed, as the price never got
    // to the minimum.
    let mut pad = stand_in(0);
    pad.pull();
    assert!(pad.record().unwrap().restart_pending);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), VAULT);
}

#[test]
fn a_fee_claim_that_takes_a_token_is_refused() {
    let mut pad = stand_in(1);
    fails_bench(pad.try_pull(), PULL, BenchError::DammTookTooMuch);
    fails_bench(pad.try_claim(), 0, BenchError::DammTookTooMuch);
    fails_bench(pad.try_collect(), 0, BenchError::DammTookTooMuch);
}

#[test]
fn a_removal_that_takes_a_token_is_refused() {
    let mut pad = stand_in(2);
    fails_bench(pad.try_pull(), PULL, BenchError::DammTookTooMuch);
}

#[test]
fn a_sale_that_takes_more_than_it_was_offered_is_refused() {
    let mut pad = stand_in(3);
    fails_bench(pad.try_pull(), PULL, BenchError::DammTookTooMuch);

    // The restart's finishing sell too.
    let record = pad.addresses().launch_record;
    pad.rewrite::<LaunchRecord>(record, |record| record.restart_pending = true);
    fails_bench(pad.try_reseed(), 0, BenchError::DammTookTooMuch);
}

#[test]
fn a_sale_that_takes_sol_is_refused() {
    let mut pad = stand_in(4);
    fails_bench(pad.try_pull(), PULL, BenchError::DammTookTooMuch);
}

#[test]
fn a_restart_that_takes_sol_is_refused() {
    // At the minimum price the pull skips the drop and restarts at once.
    let mut pad = stand_in(5);
    let minimum = pad.pool().sqrt_min_price;
    set_pool_price(&mut pad, SQRT_PRICE, minimum);
    fails_bench(pad.try_pull(), PULL, BenchError::DammTookTooMuch);
}

#[test]
fn pool_prices_out_of_order_are_refused() {
    let pool = stand_in(0).pool();
    let (min, max) = (pool.sqrt_min_price, pool.sqrt_max_price);
    assert_eq!(max, DAMM_MAX_SQRT_PRICE);
    for (what, changes) in [
        ("a price above the range", vec![(SQRT_PRICE, max + 1)]),
        ("a price below the range", vec![(SQRT_PRICE, min - 1)]),
        ("a range short of DAMM v2's maximum", vec![(SQRT_MAX, max - 1)]),
        ("no minimum", vec![(SQRT_MIN, 0), (SQRT_PRICE, 0)]),
        ("an empty range", vec![(SQRT_MIN, max), (SQRT_PRICE, max)]),
    ] {
        let mut pad = stand_in(0);
        for (offset, value) in changes {
            set_pool_price(&mut pad, offset, value);
        }
        eprintln!("{what}");
        fails_bench(pad.try_pull(), PULL, BenchError::UnexpectedPoolPrices);
    }
}
