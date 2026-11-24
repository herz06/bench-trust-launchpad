//! The fees of a token on Meteora DLMM Pro outside a pull
//! (`docs/dlmm-pro.md`, section 2, item 3; `docs/creator-withdrawal-model.md`,
//! Requirement 5 and Fees), against the real program: the owner's claim,
//! Bench's collection, their 50/50 split, the payout of what waits for the
//! owner, and the claims that are refused.
//!
//! What the position was owed is taken from the pool's own SOL account (what
//! DLMM Pro paid out), not from the program's event, so the tests check the
//! program against DLMM Pro and not against itself.

mod common;

use anchor_lang::error::ErrorCode;
use bench::{dlmm_pro, BenchError, FeesClaimed, FeesCollected, Pulled};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::{send_v1, stranger};
use common::pulls::*;
use common::*;
use solana_sdk::signature::Signer;

const SOL: u64 = LAMPORTS_PER_SOL;
/// A transaction may make this many calls, its own instructions included.
const MAX_TRACE: usize = 64;
/// Fee, in lamports, of a claim's transaction as Bench relays it: Bench's
/// payer and the owner sign. A collection has one signature.
const CLAIM_FEE: u64 = 10_000;
const COLLECT_FEE: u64 = 5_000;

/// A launched token. Its treasury is set, as launches require, and the
/// owner's wallet is empty, as most owners' are.
fn live(deposits: &[u64]) -> Launchpad {
    Launchpad::dlmm_live(deposits).0
}

/// The position's share of a buy's fee: 1.5% of it, less Meteora's fifth
/// (a launch pool's protocol fee).
fn lp_fee(lamports: u64) -> u64 {
    let fee = dlmm_presale_fee(lamports);
    fee - fee / 5
}

/// The one event of type `T` the program sent to itself.
#[track_caller]
fn sent_event<T: anchor_lang::AnchorDeserialize + anchor_lang::Discriminator>(
    meta: &litesvm::types::TransactionMetadata,
) -> T {
    let found = cpi_events::<T>(meta);
    assert_eq!(found.len(), 1, "one event");
    found.into_iter().next().unwrap()
}

// ------------------------------------------------------------------ the claim

#[test]
fn a_claim_pays_the_owner_and_bench_half_each_and_touches_nothing_else() {
    let mut pad = live(&[SOL]);
    let a = pad.dlmm_addresses();
    let owner = pad.owner.pubkey();
    let (pool_before, _) = pad.dlmm_pool();
    let position_before = pad.dlmm_position();
    let tokens_in_pool = pad.token_amount(&a.reserve_x);
    let token_vault = pad.token_amount(&token_vault_pda(&pad.mint));
    let record_before = pad.record().unwrap();
    let counter_before = pad.env.pull_keys(&owner).unwrap().counter;
    let rent = pad.env.rent_exempt(0);
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.waiting(), 0);

    let claimed = pad.dlmm_claim();
    println!(
        "dlmm_claim_fees: {} compute units, instruction trace {} of {MAX_TRACE}",
        claimed.meta.compute_units_consumed, claimed.trace
    );

    // The presale paid 1.5%, of which four fifths are the position's. DLMM
    // Pro paid exactly that out of the pool's SOL account.
    let fees = claimed.pool_paid;
    let expected = lp_fee(SOL);
    assert!(fees <= expected && fees + 2 >= expected, "claimed {fees}, expected {expected}");
    let paid: dlmm_pro::events::EvtClaimFee = sent_event(&claimed.meta);
    assert_eq!((paid.amount_x, paid.amount_y), (0, fees));

    // Half each; the event says the same.
    let event: FeesClaimed = sent_event(&claimed.meta);
    assert_eq!(event.mint, pad.mint);
    assert_eq!(event.owner, owner);
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(event.bench_fees, fees / 2);
    assert_eq!(event.paid, fees - fees / 2);
    assert_eq!(claimed.bench_gained, fees / 2);
    assert_eq!(claimed.owner_gained, fees - fees / 2);
    assert_eq!(events(&claimed.meta.logs), 0);

    // Neither the liquidity nor the price moved, and no token did.
    let (pool, _) = pad.dlmm_pool();
    let position = pad.dlmm_position();
    assert_eq!(pool.sqrt_price, pool_before.sqrt_price);
    assert_eq!(pool.tick_current_id, pool_before.tick_current_id);
    assert_eq!(pool.liquidity, pool_before.liquidity);
    assert_eq!(position.unlocked_liquidity, position_before.unlocked_liquidity);
    assert_eq!((position.fee_pending_x, position.fee_pending_y), (0, 0));
    assert_eq!(pad.token_amount(&a.reserve_x), tokens_in_pool);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault);

    // Nothing of the pull's state moved: the record, and the counter a pull's
    // approval names.
    let record = pad.record().unwrap();
    assert_eq!(record.pulls, record_before.pulls);
    assert_eq!(record.last_pull_at, record_before.last_pull_at);
    assert_eq!(pad.env.pull_keys(&owner).unwrap().counter, counter_before);

    // The SOL vault is back at its rent minimum, the wrapped-SOL account is
    // gone, and Bench's payer paid the fee only.
    assert_eq!(claimed.vault_before, rent);
    assert_eq!(claimed.vault_after, rent);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(claimed.payer_spent, CLAIM_FEE);
    assert!(claimed.trace <= MAX_TRACE);
}

#[test]
fn the_odd_lamport_is_the_owner_s() {
    let mut pad = live(&[SOL]);
    pad.dlmm_claim();
    let trader = pad.trader();
    let mut odd = 0;
    for amount in [SOL / 7, SOL / 9, SOL / 11, SOL / 13, SOL / 17, SOL / 19, SOL / 23] {
        pad.dlmm_buy(&trader, amount);
        let claimed = pad.dlmm_claim();
        let fees = claimed.pool_paid;
        assert_eq!(claimed.bench_gained, fees / 2);
        assert_eq!(claimed.owner_gained, fees - fees / 2);
        odd += fees % 2;
    }
    assert!(odd > 0, "no claim of an odd number of lamports among these");
}

#[test]
fn every_size_of_launch_claims_its_presale_s_fee() {
    for presale in [MIN_DEPOSIT, SOL / 10, 3 * SOL, 500 * SOL, 10_000 * SOL] {
        let mut pad = live(&[presale]);
        let expected = lp_fee(presale);
        // The smallest sale's half is below the rent minimum of an empty
        // wallet: the owner's wallet holds some SOL here.
        pad.set_owner_balance(SOL);
        let claimed = pad.dlmm_claim();
        let fees = claimed.pool_paid;
        assert!(fees <= expected && fees + 2 >= expected, "{presale}: claimed {fees}, expected {expected}");
        assert_eq!(claimed.owner_gained + claimed.bench_gained, fees);
    }
}

#[test]
fn only_the_owner_claims() {
    let mut pad = live(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    // A stranger in the owner's place: the token isn't theirs.
    let other = stranger(&mut pad);
    let mut ix = pad.dlmm_claim_fees_ix(&payer.pubkey());
    ix.accounts[1].pubkey = other.pubkey();
    fails_with(
        send_v1_signed(&mut pad, &payer, &[&other], &[ix]),
        0,
        anchor_code(ErrorCode::ConstraintSeeds),
    );
    // Another token's owner can't claim this token's fees with their own
    // token state either: every pool account is the other token's.
    let (other_token, _) = pad.other_token(32, &[SOL]);
    let payer_key = payer.pubkey();
    pad.as_token(&other_token, |pad| {
        pad.close();
        send_dlmm_launch(pad, &payer);
    });
    let theirs = pad.as_token(&other_token, |pad| pad.dlmm_claim_fees_ix(&payer_key));
    let mut ix = pad.dlmm_claim_fees_ix(&payer_key);
    // Their wallet and token state, this token's pool.
    ix.accounts[1].pubkey = theirs.accounts[1].pubkey;
    ix.accounts[2].pubkey = theirs.accounts[2].pubkey;
    let their_owner = other_token.owner.insecure_clone();
    let result = send_v1_signed(&mut pad, &payer, &[&their_owner], &[ix]);
    assert!(result.is_err(), "another owner claimed this token's fees");
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), 0);
}

#[test]
fn the_owner_can_pay_for_their_own_claim() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    pad.set_owner_balance(SOL / 100);
    let payer_before = pad.env.balance(&pad.env.payer.pubkey());
    let before = pad.env.balance(&owner.pubkey());
    // The owner is the fee payer and lends the rent themselves.
    let ix = pad.dlmm_claim_fees_ix(&owner.pubkey());
    let meta = ok(send_v1(&mut pad, &owner, &[ix]));
    let event: FeesClaimed = sent_event(&meta);
    assert_eq!(pad.env.balance(&owner.pubkey()), before + event.paid - 5_000);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), payer_before);
}

#[test]
fn a_claim_and_a_collection_through_another_program_land() {
    // Neither reads the instruction before it, so neither needs the top level.
    let mut pad = live(&[SOL]);
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let ix = through_cpi(&pad.dlmm_claim_fees_ix(&payer.pubkey()));
    ok(send_v1_signed(&mut pad, &payer, &[&owner], &[ix]));
    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    let ix = through_cpi(&pad.dlmm_collect_fees_ix(&payer.pubkey()));
    ok(send_v1(&mut pad, &payer, &[ix]));
    assert!(pad.waiting() > 0);
}

#[test]
fn a_claim_with_nothing_to_pay_is_refused() {
    let mut pad = live(&[SOL]);
    pad.dlmm_claim();
    // No fees since, and nothing waits.
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::NothingToClaim);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::NothingToCollect);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
}

#[test]
fn an_empty_wallet_is_paid_only_once_its_share_reaches_the_rent_minimum() {
    // The smallest sale's fees: 15,000 lamports, 13,500 of them the
    // position's, 6,750 the owner's half. An empty wallet can't take that.
    let mut pad = live(&[MIN_DEPOSIT]);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), 0);
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::OwnerBelowRent);
    // Nothing moved: the fees are still the position's.
    assert_eq!(pad.waiting(), 0);
    // Bench can still collect its half; the owner's waits.
    let collected = pad.dlmm_collect();
    assert_eq!(pad.waiting(), collected.pool_paid - collected.bench_gained);
    // Once enough has been traded, the claim pays what waited too.
    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    let waiting = pad.waiting();
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.owner_gained, waiting + claimed.pool_paid - claimed.bench_gained);
    assert_eq!(pad.waiting(), 0);
}

#[test]
fn a_claim_pays_a_pull_s_payout_that_waited() {
    let mut pad = live(&[SOL]);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    pad.dlmm_pull();
    // A pull that only pays fees, into an empty wallet: it stays in the vault.
    pad.set_owner_balance(0);
    pad.dlmm_buy(&trader, 1_000_000);
    let pulled = pad.dlmm_pull();
    let event = cpi_events::<Pulled>(&pulled.meta).remove(0);
    assert!(event.kept > 0);
    // More trading, and the claim pays both.
    pad.dlmm_buy(&trader, SOL);
    let waiting = pad.waiting();
    assert_eq!(waiting, event.kept);
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.owner_gained, waiting + claimed.pool_paid - claimed.bench_gained);
}

#[test]
fn lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_claim() {
    let mut pad = live(&[SOL]);
    // Someone sends lamports to the address of the wrapped-SOL account.
    pad.env.send_lamports(&pull_wsol_pda(&pad.mint), SOL / 5);
    let claimed = pad.dlmm_claim();
    let fees = claimed.pool_paid;
    let expected = lp_fee(SOL);
    assert!(fees <= expected && fees + 2 >= expected);
    // Bench's half is half the fees, not half of what was sent: the gift,
    // above the account's rent, went to the owner with their half.
    let event: FeesClaimed = sent_event(&claimed.meta);
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(claimed.bench_gained, fees / 2);
    assert!(claimed.owner_gained > fees - fees / 2);
}

#[test]
fn a_claim_and_a_pull_together_pay_what_a_pull_alone_pays() {
    // The same trades on two tokens; one owner claims before pulling.
    let mut totals = Vec::new();
    for claim_first in [false, true] {
        let mut pad = live(&[2 * SOL]);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 7 * SOL);
        pad.set_owner_balance(SOL);
        let mut owner = 0;
        let mut bench = 0;
        if claim_first {
            let claimed = pad.dlmm_claim();
            owner += claimed.owner_gained;
            bench += claimed.bench_gained;
        }
        let pulled = pad.dlmm_pull();
        owner += pulled.owner_gained;
        bench += pulled.bench_gained;
        totals.push((owner, bench));
    }
    assert_eq!(totals[0], totals[1]);
}

// ------------------------------------------------------------------ the collection

#[test]
fn anyone_collects_bench_s_half_and_the_owner_s_half_waits() {
    let mut pad = live(&[SOL]);
    let a = pad.dlmm_addresses();
    let (pool_before, _) = pad.dlmm_pool();
    let someone = stranger(&mut pad);
    let before = pad.env.balance(&someone.pubkey());
    let bench_before = pad.env.balance(&bench_fees_pda());
    let pool_sol = pad.token_amount(&a.reserve_y);

    let ix = pad.dlmm_collect_fees_ix(&someone.pubkey());
    let meta = ok(send_v1(&mut pad, &someone, &[ix]));
    let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
    println!(
        "dlmm_collect_fees: {} compute units, instruction trace {} of {MAX_TRACE}",
        meta.compute_units_consumed,
        1 + inner
    );
    let fees = pool_sol - pad.token_amount(&a.reserve_y);
    let expected = lp_fee(SOL);
    assert!(fees <= expected && fees + 2 >= expected);
    let event: FeesCollected = sent_event(&meta);
    assert_eq!(event.mint, pad.mint);
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(event.bench_fees, fees / 2);
    assert_eq!(event.kept, fees - fees / 2);
    assert_eq!(pad.env.balance(&bench_fees_pda()) - bench_before, fees / 2);
    // The owner's half waits in the token's SOL vault; their wallet isn't
    // named, and nothing reached it.
    assert_eq!(pad.waiting(), fees - fees / 2);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), 0);
    // Whoever sent it paid the fee and nothing else.
    assert_eq!(before - pad.env.balance(&someone.pubkey()), COLLECT_FEE);
    let (pool, _) = pad.dlmm_pool();
    assert_eq!((pool.sqrt_price, pool.liquidity), (pool_before.sqrt_price, pool_before.liquidity));
    assert!(1 + inner <= MAX_TRACE);
}

#[test]
fn the_owner_s_next_claim_pays_what_waited_and_their_half_of_newer_fees() {
    let mut pad = live(&[SOL]);
    let first = pad.dlmm_collect();
    let waiting = pad.waiting();
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 3 * SOL);
    let second = pad.dlmm_collect();
    assert_eq!(pad.waiting(), waiting + second.pool_paid - second.bench_gained);
    pad.dlmm_buy(&trader, SOL);
    let waiting = pad.waiting();
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.owner_gained, waiting + claimed.pool_paid - claimed.bench_gained);
    assert_eq!(pad.waiting(), 0);
    // Bench got half of every fee, to the lamport, whoever took it out.
    let all = first.pool_paid + second.pool_paid + claimed.pool_paid;
    let bench = first.bench_gained + second.bench_gained + claimed.bench_gained;
    assert_eq!(bench, first.pool_paid / 2 + second.pool_paid / 2 + claimed.pool_paid / 2);
    assert!(all - bench >= bench);
}

#[test]
fn a_collection_and_a_pull_together_pay_what_a_pull_alone_pays() {
    let mut totals = Vec::new();
    for collect_first in [false, true] {
        let mut pad = live(&[2 * SOL]);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 7 * SOL);
        pad.set_owner_balance(SOL);
        let mut bench = 0;
        if collect_first {
            bench += pad.dlmm_collect().bench_gained;
        }
        let pulled = pad.dlmm_pull();
        totals.push((pulled.owner_gained, bench + pulled.bench_gained));
    }
    assert_eq!(totals[0], totals[1]);
}

#[test]
fn without_a_treasury_a_small_half_can_t_be_collected_and_goes_to_the_owner_on_a_claim() {
    // A deployment whose launches were opened before a treasury was required:
    // `bench_fees` doesn't exist, and can't take less than its rent minimum.
    let mut pad = Launchpad::before_launches(31);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
    ok(pad.env.send(&[set_template_ix(&a, M0_100, SQRT_MIN_PRICE_100, FEE_STEP_100)], &[&admin]));
    pad.rewrite::<bench::Global>(global_pda(), |global| global.launches_open = true);
    pad.switch_to_dlmm();
    pad.deposit(SOL / 10);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    assert!(!pad.exists(&bench_fees_pda()));

    // Half of these fees is below the rent minimum of Bench's fee account.
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::NothingToCollect);
    pad.set_owner_balance(SOL);
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.bench_gained, 0);
    assert_eq!(claimed.owner_gained, claimed.pool_paid);
}

// ------------------------------------------------------------------ only this token's

#[test]
fn a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_has_no_fees_here() {
    // Closed, its pool created, not launched.
    let mut pad = Launchpad::dlmm();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    fails_on_account(pad.try_dlmm_claim(), 0, ErrorCode::AccountNotInitialized, "launch_record");
    fails_on_account(pad.try_dlmm_collect(), 0, ErrorCode::AccountNotInitialized, "launch_record");

    // A token on DAMM v2 has no DLMM Pro record.
    let mut pad = Launchpad::before_launches(31);
    pad.open_launches_at_100_sol();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    load_dlmm_program(&mut pad.env);
    fails_on_account(pad.try_dlmm_claim(), 0, ErrorCode::AccountNotInitialized, "dlmm_pool");
    fails_on_account(pad.try_dlmm_collect(), 0, ErrorCode::AccountNotInitialized, "dlmm_pool");

    // A token whose DLMM Pro pool was created, and which then launched on
    // DAMM v2 because the admin had moved the switch back: it has a DLMM Pro
    // record, but its fees are DAMM v2's.
    let mut pad = Launchpad::dlmm();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.set_launch_amm(bench::AMM_DAMM_V2);
    send_launch(&mut pad, &payer);
    assert!(pad.dlmm_record().is_some());
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::WrongAmm);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::WrongAmm);
    pad.set_owner_balance(SOL);
    ok(pad.try_claim());

    // And DAMM v2's claims don't take a token on DLMM Pro.
    let mut pad = live(&[SOL]);
    assert!(pad.try_claim().is_err());
    assert!(pad.try_collect().is_err());
    assert_eq!(pad.waiting(), 0);
}

#[test]
fn the_claims_fit_one_transaction_with_room_to_spare() {
    let mut pad = live(&[5 * SOL]);
    let payer = pad.env.payer.pubkey();
    let claim = pad.dlmm_claim_fees_ix(&payer);
    let collect = pad.dlmm_collect_fees_ix(&payer);
    println!(
        "bytes as version 1 transactions: the claim {} ({} accounts), the collection {} ({} accounts)",
        v1_size(&payer, std::slice::from_ref(&claim)),
        claim.accounts.len(),
        v1_size(&payer, std::slice::from_ref(&collect)),
        collect.accounts.len()
    );
    let collected = pad.dlmm_collect();
    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    let claimed = pad.dlmm_claim();
    println!(
        "the collection: {} CU, {} calls; the claim: {} CU, {} calls",
        collected.meta.compute_units_consumed, collected.trace, claimed.meta.compute_units_consumed, claimed.trace
    );
    assert!(claimed.trace <= 20 && collected.trace <= 20);
    assert!(claimed.meta.compute_units_consumed < 120_000);
    assert!(collected.meta.compute_units_consumed < 120_000);
    assert_eq!(collected.payer_spent, COLLECT_FEE);
}
