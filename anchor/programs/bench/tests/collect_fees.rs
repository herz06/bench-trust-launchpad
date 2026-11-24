//! Bench's collection (`docs/creator-withdrawal-model.md`, Requirement 5;
//! Fees), against the real DAMM v2 program: anyone sends it, Bench's half of
//! the position's fees goes to `bench_fees`, and the owner's half waits in
//! the token's SOL vault for their next claim or pull. The owner isn't asked,
//! and their wallet isn't among the accounts.
//!
//! What the position was owed is taken from the pool's own SOL vault (what
//! DAMM v2 paid out), not from the program's event.

mod common;

use bench::{BenchError, FeesClaimed, FeesCollected, Pulled};
use common::launchpad::*;
use common::pulls::*;
use common::*;
use solana_sdk::signature::{Keypair, Signer};

const SOL: u64 = LAMPORTS_PER_SOL;
/// Fee, in lamports, of a collection's transaction: one signature.
const COLLECT_FEE: u64 = 5_000;

/// A launched token. Its treasury is set, as launches require, and the
/// owner's wallet is empty, as most owners' are.
fn live(deposits: &[u64]) -> Launchpad {
    Launchpad::damm_live(deposits).0
}

// ------------------------------------------------------------------ the collection

#[test]
fn anyone_collects_bench_s_half_and_the_owner_s_half_waits() {
    let mut pad = live(&[SOL]);
    let a = pad.addresses();
    let owner = pad.owner.pubkey();
    let pool_before = pad.pool();
    let position_before = pad.position();
    let tokens_in_pool = pad.token_amount(&a.damm_token_a_vault);
    let token_vault = pad.token_amount(&token_vault_pda(&pad.mint));
    let record_before = pad.record().unwrap();
    let counter_before = pad.env.pull_keys(&owner).unwrap().counter;
    let rent = pad.env.rent_exempt(0);
    let bench_payer = pad.env.balance(&pad.env.payer.pubkey());

    // A stranger pays for it and signs alone: nothing of the owner's or of
    // Bench's is asked for.
    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    let ix = pad.collect_fees_ix(&stranger.pubkey());
    assert!(!ix.accounts.iter().any(|meta| meta.pubkey == owner), "the owner's wallet is named");
    assert_eq!(ix.accounts.iter().filter(|meta| meta.is_signer).count(), 1);
    let collected = pad.fee_outcome(|pad| pad.send_as(&stranger, &[ix]));
    println!(
        "collect_fees: {} compute units, instruction trace {} of 64",
        collected.meta.compute_units_consumed, collected.trace
    );

    // The presale paid 1.5%, of which 80% is the position's.
    let fees = collected.pool_paid;
    let fee = presale_fee(SOL);
    let expected = fee - fee / 5;
    assert!(fees <= expected && fees + 2 >= expected, "collected {fees}, expected {expected}");

    // Bench's half arrived. The owner's half, with the odd lamport, waits in
    // the token's SOL vault, and the owner's wallet didn't move.
    let event: FeesCollected = event_of(&collected.meta.logs);
    assert_eq!(event.mint, pad.mint);
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(event.bench_fees, fees / 2);
    assert_eq!(event.kept, fees - fees / 2);
    assert_eq!(collected.bench_gained, fees / 2);
    assert_eq!(collected.owner_gained, 0);
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(collected.vault_before, rent);
    assert_eq!(collected.vault_after, rent + fees - fees / 2);
    assert_eq!(pad.waiting(), fees - fees / 2);

    // Neither the liquidity nor the price moved, and no token did.
    let pool = pad.pool();
    let position = pad.position();
    assert_eq!(pool.sqrt_price, pool_before.sqrt_price);
    assert_eq!(pool.liquidity, pool_before.liquidity);
    assert_eq!(position.unlocked_liquidity, position_before.unlocked_liquidity);
    assert_eq!(position.permanent_locked_liquidity, position_before.permanent_locked_liquidity);
    assert_eq!(pad.token_amount(&a.damm_token_a_vault), tokens_in_pool);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault);

    // Nothing of the pull's state moved.
    let record = pad.record().unwrap();
    assert_eq!(record.pulls, record_before.pulls);
    assert_eq!(record.restart_pending, record_before.restart_pending);
    assert_eq!(pad.env.pull_keys(&owner).unwrap().counter, counter_before);

    // The stranger paid the fee only, and Bench's payer nothing.
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(pad.env.balance(&stranger.pubkey()), SOL - COLLECT_FEE);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer);
}

/// As Bench's backend sends it: Bench's payer alone.
#[test]
fn bench_s_payer_collects_for_the_fee_alone() {
    let mut pad = live(&[SOL]);
    let collected = pad.collect();
    assert_eq!(collected.bench_gained, collected.pool_paid / 2);
    assert_eq!(collected.payer_spent, COLLECT_FEE);
}

/// The collection stays far inside a transaction's limits.
#[test]
fn the_collection_fits_one_transaction_with_room_to_spare() {
    let mut pad = live(&[SOL]);
    let ix = pad.collect_fees_ix(&pad.env.payer.pubkey());
    let size = v1_size(&pad.env.payer.pubkey(), &[ix]);
    let collected = pad.collect();
    println!(
        "the collection: {size} bytes as a version 1 transaction, {} compute units, trace {} of 64",
        collected.meta.compute_units_consumed, collected.trace
    );
    assert!(size < 900, "{size} bytes");
    assert!(collected.meta.compute_units_consumed < 120_000);
    assert!(collected.trace <= 16, "trace {}", collected.trace);
}

/// It reads no instruction before it, so another program can pass it on.
#[test]
fn a_collection_through_another_program_lands() {
    let mut pad = live(&[SOL]);
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let ix = pad.collect_fees_ix(&pad.env.payer.pubkey());
    let collected = pad.fee_outcome(|pad| pad.env.send(&[through_cpi(&ix)], &[]));
    assert!(collected.bench_gained > 0);
    assert_eq!(collected.bench_gained, collected.pool_paid / 2);
}

// ------------------------------------------------------------------ what the owner gets afterwards

#[test]
fn the_owner_s_next_claim_pays_what_waited_and_their_half_of_newer_fees() {
    let mut pad = live(&[SOL]);
    let collected = pad.collect();
    let waited = collected.pool_paid - collected.pool_paid / 2;
    assert_eq!(pad.waiting(), waited);

    // A claim right away pays what waits, although there are no new fees.
    let claimed = pad.claim();
    let event: FeesClaimed = event_of(&claimed.meta.logs);
    assert_eq!(claimed.pool_paid, 0);
    assert_eq!(event.fees_claimed, 0);
    assert_eq!(event.bench_fees, 0);
    assert_eq!(event.paid, waited);
    assert_eq!(claimed.owner_gained, waited);
    assert_eq!(claimed.bench_gained, 0);
    assert_eq!(pad.waiting(), 0);

    // Collected again after a trade, then more trading: the claim pays what
    // waits and the owner's half of the fees since.
    let trader = pad.trader();
    pad.buy(&trader, 2 * SOL);
    let collected = pad.collect();
    let waited = collected.pool_paid - collected.pool_paid / 2;
    pad.buy(&trader, SOL);
    let claimed = pad.claim();
    let newer = claimed.pool_paid;
    assert!(newer > 0);
    assert_eq!(claimed.bench_gained, newer / 2);
    assert_eq!(claimed.owner_gained, waited + newer - newer / 2);
    assert_eq!(pad.waiting(), 0);
}

#[test]
fn several_collections_in_a_row_add_up_for_the_owner() {
    let mut pad = live(&[SOL]);
    let trader = pad.trader();
    let (mut for_bench, mut for_owner) = (0u64, 0u64);
    for amount in [SOL / 3, SOL / 7, 2 * SOL] {
        pad.buy(&trader, amount);
        let collected = pad.collect();
        let fees = collected.pool_paid;
        assert_eq!(collected.bench_gained, fees / 2);
        assert_eq!(collected.owner_gained, 0);
        for_bench += fees / 2;
        for_owner += fees - fees / 2;
        assert_eq!(pad.waiting(), for_owner);
    }
    assert!(for_bench > 0);
    assert_eq!(pad.env.balance(&bench_fees_pda()), pad.env.rent_exempt(0) + for_bench);

    let claimed = pad.claim();
    assert_eq!(claimed.pool_paid, 0);
    assert_eq!(claimed.owner_gained, for_owner);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), for_owner);
}

/// A collection and then a pull bring the owner and Bench exactly what a
/// pull alone brings: the pull pays out what the collection left waiting.
#[test]
fn a_collection_and_a_pull_together_pay_what_a_pull_alone_pays() {
    let trade = |pad: &mut Launchpad| {
        let trader = pad.trader();
        pad.buy(&trader, 3 * SOL);
        let tokens = pad.token_amount(&trader.tokens);
        pad.sell(&trader, tokens / 3);
    };

    let mut both = live(&[SOL]);
    trade(&mut both);
    let collected = both.collect();
    let waited = both.waiting();
    let pulled = both.pull();

    let mut alone = live(&[SOL]);
    trade(&mut alone);
    let only = alone.pull();

    assert!(waited > 0);
    assert_eq!(collected.owner_gained, 0);
    assert_eq!(pulled.owner_gained, only.owner_gained);
    assert_eq!(collected.bench_gained + pulled.bench_gained, only.bench_gained);
    let event: Pulled = event_of(&pulled.meta.logs);
    assert_eq!(event.fees_claimed, 0);
    assert_eq!(event.kept, 0);
    assert_eq!(both.waiting(), 0);
}

// ------------------------------------------------------------------ collections that are refused

#[test]
fn a_collection_that_brings_bench_nothing_is_refused() {
    let mut pad = live(&[SOL]);
    pad.collect();
    let waiting = pad.waiting();
    let bench = pad.env.balance(&bench_fees_pda());

    // Nothing has been traded since.
    fails_bench(pad.try_collect(), 0, BenchError::NothingToCollect);
    assert_eq!(pad.waiting(), waiting);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));

    // After a trade there is something again.
    let trader = pad.trader();
    pad.buy(&trader, SOL);
    let collected = pad.collect();
    assert!(collected.bench_gained > 0);
}

/// Without a treasury ever set, the account Bench's share collects in doesn't
/// exist, and a half below its rent minimum can't be paid into it. Then
/// there is nothing to collect: the fees stay in the position. Launches open
/// only with a treasury since step 7, so this is a deployment that opened
/// them earlier.
#[test]
fn without_a_treasury_a_small_half_can_t_be_collected() {
    let (mut pad, _) = Launchpad::damm_live_without_treasury(&[MIN_DEPOSIT]);
    let pool_sol = pad.token_amount(&pad.addresses().damm_token_b_vault);
    fails_bench(pad.try_collect(), 0, BenchError::NothingToCollect);
    assert_eq!(pad.token_amount(&pad.addresses().damm_token_b_vault), pool_sol);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
    assert_eq!(pad.waiting(), 0);

    // A half worth an account creates it.
    let (mut pad, _) = Launchpad::damm_live_without_treasury(&[SOL]);
    let collected = pad.collect();
    assert_eq!(pad.env.balance(&bench_fees_pda()), collected.pool_paid / 2);
    assert_eq!(pad.waiting(), collected.pool_paid - collected.pool_paid / 2);
}

/// Lamports someone sent beforehand to the addresses a collection uses can't
/// block it and aren't fees.
#[test]
fn lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_collection() {
    let mut pad = live(&[SOL]);
    let rent = pad.env.rent_exempt(0);
    pad.env.send_lamports(&pull_wsol_pda(&pad.mint), rent);
    pad.env.send_lamports(&sale_vault_pda(&pad.mint), 12_345);
    pad.env.send_lamports(&token_vault_pda(&pad.mint), 777);

    let collected = pad.collect();
    let fees = collected.pool_paid;
    assert_eq!(event_of::<FeesCollected>(&collected.meta.logs).fees_claimed, fees);
    assert_eq!(collected.bench_gained, fees / 2);
    // What was sent to the SOL vault waits there with the owner's half.
    assert_eq!(pad.waiting(), 12_345 + fees - fees / 2);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert!(collected.payer_spent <= COLLECT_FEE, "payer spent {}", collected.payer_spent);
}
