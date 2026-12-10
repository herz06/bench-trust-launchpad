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
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};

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
    Launchpad::live(deposits).0
}

/// The position's share of a buy's fee: 1.5% of it, less Meteora's tenth
/// (the protocol fee of a pool through a config).
fn lp_fee(lamports: u64) -> u64 {
    let fee = dlmm_presale_fee(lamports);
    fee - fee / 10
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

    // The presale paid 1.5%, of which nine tenths are the position's. DLMM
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
        assert_eq!(claimed.bench_gained, fees / 2, "{presale}");
        assert_eq!(claimed.owner_gained, fees - fees / 2, "{presale}");
    }
}

#[test]
fn only_the_owner_claims() {
    let mut pad = live(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    let owner = pad.owner.pubkey();
    // A stranger in the owner's place: the token isn't theirs.
    let other = stranger(&mut pad);
    let mut ix = pad.dlmm_claim_fees_ix(&payer.pubkey());
    ix.accounts[1].pubkey = other.pubkey();
    fails_with(
        send_v1_signed(&mut pad, &payer, &[&other], &[ix]),
        0,
        anchor_code(ErrorCode::ConstraintSeeds),
    );

    // The owner's wallet named, but not signing.
    let ix = unsigned(pad.dlmm_claim_fees_ix(&payer.pubkey()), &owner);
    fails_with(send_v1(&mut pad, &payer, &[ix]), 0, anchor_code(ErrorCode::AccountNotSigner));

    // Another token's owner can't claim this token's fees with their own
    // token state either: every pool account is the other token's.
    let (other_token, _) = pad.other_live_token(32, &[SOL]);
    let payer_key = payer.pubkey();
    let theirs = pad.as_token(&other_token, |pad| pad.dlmm_claim_fees_ix(&payer_key));
    let mut ix = pad.dlmm_claim_fees_ix(&payer_key);
    // Their wallet and token state, this token's pool. The program derives
    // every address of a token from the token state's mint, and the first
    // it checks is the wrapped-SOL account it would create.
    ix.accounts[1].pubkey = theirs.accounts[1].pubkey;
    ix.accounts[2].pubkey = theirs.accounts[2].pubkey;
    let their_owner = other_token.owner.insecure_clone();
    fails_on_account(
        send_v1_signed(&mut pad, &payer, &[&their_owner], &[ix]),
        0,
        ErrorCode::ConstraintSeeds,
        "pull_wsol",
    );

    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.env.balance(&bench_fees_pda()), pad.env.rent_exempt(0));
    // Nothing was claimed: the owner still gets it all.
    let claimed = pad.dlmm_claim();
    assert!(claimed.pool_paid > 0);
    assert_eq!(claimed.pool_paid, claimed.owner_gained + claimed.bench_gained);
}

#[test]
fn the_owner_can_pay_for_their_own_claim() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    pad.set_owner_balance(SOL / 100);
    let payer_before = pad.env.balance(&pad.env.payer.pubkey());
    let bench_before = pad.env.balance(&bench_fees_pda());
    let before = pad.env.balance(&owner.pubkey());
    // The owner is the fee payer and lends the rent themselves.
    let ix = pad.dlmm_claim_fees_ix(&owner.pubkey());
    let meta = ok(send_v1(&mut pad, &owner, &[ix]));
    let event: FeesClaimed = sent_event(&meta);
    // One signature: 5,000 lamports, and the rent they lent came back.
    assert_eq!(pad.env.balance(&owner.pubkey()), before + event.paid - 5_000);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench_before + event.bench_fees);
    assert_eq!(event.bench_fees, event.fees_claimed / 2);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), payer_before);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
}

#[test]
fn a_claim_and_a_collection_through_another_program_land() {
    // Neither reads the instruction before it, so neither needs the top level.
    let mut pad = live(&[SOL]);
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let ix = through_cpi(&pad.dlmm_claim_fees_ix(&payer.pubkey()));
    let claimed = pad.dlmm_fee_outcome(|pad| send_v1_signed(pad, &payer, &[&owner], &[ix]));
    let event: FeesClaimed = sent_event(&claimed.meta);
    assert!(event.paid > 0);
    assert_eq!(pad.env.balance(&owner.pubkey()), event.paid);
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);

    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    let ix = through_cpi(&pad.dlmm_collect_fees_ix(&payer.pubkey()));
    let collected = pad.dlmm_fee_outcome(|pad| send_v1(pad, &payer, &[ix]));
    assert!(collected.bench_gained > 0);
    assert_eq!(collected.bench_gained, collected.pool_paid / 2);
    assert_eq!(pad.waiting(), collected.pool_paid - collected.pool_paid / 2);
}

#[test]
fn a_claim_with_nothing_to_pay_is_refused() {
    let mut pad = live(&[SOL]);
    pad.dlmm_claim();
    let owner = pad.env.balance(&pad.owner.pubkey());
    let bench = pad.env.balance(&bench_fees_pda());

    // No fees since, and nothing waits.
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::NothingToClaim);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::NothingToCollect);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), owner);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));

    // After a trade there is something again.
    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    let claimed = pad.dlmm_claim();
    assert!(claimed.owner_gained > 0);
}

#[test]
fn an_empty_wallet_is_paid_only_once_its_share_reaches_the_rent_minimum() {
    // The smallest sale's fees: 15,000 lamports, 12,000 of them the
    // position's, 6,000 the owner's half. An empty wallet can't take that.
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

/// Solana refuses a payment that leaves a wallet below its rent minimum. A
/// claim an empty wallet can't take is refused and moves nothing: the fees
/// stay in the position, and Bench's half with them.
#[test]
fn a_claim_an_empty_wallet_can_t_take_leaves_the_fees_in_the_position() {
    // The smallest launch: the owner's half of the fees is 6,750 lamports.
    let mut pad = live(&[MIN_DEPOSIT]);
    let a = pad.dlmm_addresses();
    let owner = pad.owner.pubkey();
    let rent = pad.env.rent_exempt(0);
    let pool_sol = pad.token_amount(&a.reserve_y);
    let bench = pad.env.balance(&bench_fees_pda());
    assert_eq!(pad.env.balance(&owner), 0);

    fails_bench(pad.try_dlmm_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.token_amount(&a.reserve_y), pool_sol, "the fees left the position");
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.waiting(), 0);

    // A buy pays 1.5%, of which nine tenths are the position's (Meteora's
    // cut of a pool through a config is a tenth) and half of that the
    // owner's: 0.675% of what is bought. So buys of 133 times the rent
    // minimum bring the owner's half to about nine tenths of it: still
    // refused.
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 133 * rent);
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert_eq!(pad.waiting(), 0);

    // A little more, and it lands: everything since the launch, half each.
    pad.dlmm_buy(&trader, 30 * rent);
    let claimed = pad.dlmm_claim();
    assert!(claimed.owner_gained >= rent, "owner got {}", claimed.owner_gained);
    assert_eq!(claimed.owner_gained, claimed.pool_paid - claimed.pool_paid / 2);
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert_eq!(pad.env.balance(&owner), claimed.owner_gained);

    // A wallet that holds SOL takes any amount.
    pad.dlmm_buy(&trader, MIN_DEPOSIT);
    let small = pad.dlmm_claim();
    assert!(small.owner_gained > 0 && small.owner_gained < rent);
}

/// The rent boundary to the lamport: an empty wallet is paid exactly its
/// rent minimum, and refused one lamport less.
#[test]
fn an_empty_wallet_is_paid_at_exactly_the_rent_minimum_and_not_a_lamport_below() {
    let mut pad = live(&[SOL]);
    pad.dlmm_claim();
    pad.set_owner_balance(0);
    let rent = pad.env.rent_exempt(0);
    let sale_vault = sale_vault_pda(&pad.mint);

    // No fees are left. What is sent to the SOL vault is the owner's, which
    // sets their payout to the lamport.
    pad.env.send_lamports(&sale_vault, rent - 1);
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.waiting(), rent - 1);

    pad.env.send_lamports(&sale_vault, 1);
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.pool_paid, 0);
    assert_eq!(claimed.owner_gained, rent);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), rent);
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
    let kept = cpi_events::<Pulled>(&pulled.meta).remove(0).kept;
    assert!(kept > 0 && kept < pad.env.rent_exempt(0));
    assert_eq!(pad.waiting(), kept);

    // Too little for an empty wallet, so the claim is refused.
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.waiting(), kept);

    // After a buy the claim pays both: what waited, and the owner's half.
    pad.dlmm_buy(&trader, SOL);
    let claimed = pad.dlmm_claim();
    let fees = claimed.pool_paid;
    assert_eq!(claimed.bench_gained, fees / 2);
    assert_eq!(claimed.owner_gained, kept + fees - fees / 2);
    assert_eq!(pad.waiting(), 0);
}

#[test]
fn lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_claim() {
    let mut pad = live(&[SOL]);
    let rent = pad.env.rent_exempt(0);
    pad.env.send_lamports(&pull_wsol_pda(&pad.mint), rent);
    pad.env.send_lamports(&sale_vault_pda(&pad.mint), 12_345);
    pad.env.send_lamports(&token_vault_pda(&pad.mint), 777);

    let claimed = pad.dlmm_claim();
    let fees = claimed.pool_paid;
    let expected = lp_fee(SOL);
    assert!(fees <= expected && fees + 2 >= expected);
    // Bench's half is half the fees, not half of what was sent.
    let event: FeesClaimed = sent_event(&claimed.meta);
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(claimed.bench_gained, fees / 2);
    // What was sent to the SOL vault is the owner's, as everything there is.
    assert_eq!(claimed.owner_gained, fees - fees / 2 + 12_345);
    assert_eq!(claimed.vault_after, rent);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    // Bench's payer is never out of pocket for it.
    assert!(claimed.payer_spent <= CLAIM_FEE, "payer spent {}", claimed.payer_spent);

    // A gift larger than the wrapped-SOL account's rent ends up with the owner.
    let buyer = pad.trader();
    pad.dlmm_buy(&buyer, SOL);
    pad.env.send_lamports(&pull_wsol_pda(&pad.mint), 5 * SOL);
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert!(claimed.owner_gained > 4 * SOL);
    assert!(claimed.payer_spent <= CLAIM_FEE);
}

#[test]
fn a_claim_and_a_pull_together_pay_what_a_pull_alone_pays() {
    // The same trades on two tokens; one owner claims before pulling.
    let mut totals = Vec::new();
    for claim_first in [false, true] {
        let mut pad = live(&[2 * SOL]);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 7 * SOL);
        let tokens = pad.token_amount(&trader.tokens);
        pad.dlmm_sell(&trader, tokens / 3);
        pad.set_owner_balance(SOL);
        let mut owner = 0;
        let mut bench = 0;
        if claim_first {
            let claimed = pad.dlmm_claim();
            assert!(claimed.owner_gained > 0 && claimed.bench_gained > 0);
            owner += claimed.owner_gained;
            bench += claimed.bench_gained;
        }
        let pulled = pad.dlmm_pull();
        // The pull after the claim found no fees left to split.
        let fees_claimed = cpi_events::<Pulled>(&pulled.meta).remove(0).fees_claimed;
        assert_eq!(fees_claimed == 0, claim_first);
        owner += pulled.owner_gained;
        bench += pulled.bench_gained;
        totals.push((owner, bench, pad.dlmm_pool().0.sqrt_price, pad.dlmm_position().unlocked_liquidity));
    }
    assert_eq!(totals[0], totals[1]);
}

/// A claim doesn't move the counter a pull's approval names: an approval made
/// before a claim still pulls after it.
#[test]
fn an_approval_made_before_a_claim_still_pulls_after_it() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let (check, approval) = pad.pull_approval(&Opts::default());
    pad.dlmm_claim();
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    ok(send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]));
    assert_eq!(pad.record().unwrap().pulls, 1);

    // On DAMM v2 the pull's own price drop left a fee to claim. On DLMM Pro
    // the pull's sale fills only the pull's own order, which pays the
    // position nothing: after a pull there is nothing to claim.
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::NothingToClaim);
}

// ------------------------------------------------------------------ the collection

#[test]
fn anyone_collects_bench_s_half_and_the_owner_s_half_waits() {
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
    let someone = stranger(&mut pad);
    let before = pad.env.balance(&someone.pubkey());
    let bench_before = pad.env.balance(&bench_fees_pda());
    let bench_payer = pad.env.balance(&pad.env.payer.pubkey());
    let pool_sol = pad.token_amount(&a.reserve_y);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), rent);

    // A stranger pays for it and signs alone: nothing of the owner's or of
    // Bench's is asked for.
    let ix = pad.dlmm_collect_fees_ix(&someone.pubkey());
    assert!(!ix.accounts.iter().any(|meta| meta.pubkey == owner), "the owner's wallet is named");
    assert_eq!(ix.accounts.iter().filter(|meta| meta.is_signer).count(), 1);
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
    // The owner's half, with the odd lamport, waits in the token's SOL
    // vault; their wallet isn't named, and nothing reached it.
    assert_eq!(pad.waiting(), fees - fees / 2);
    assert_eq!(pad.env.balance(&owner), 0);

    // Neither the liquidity nor the price moved, and no token did.
    let (pool, _) = pad.dlmm_pool();
    assert_eq!((pool.sqrt_price, pool.liquidity), (pool_before.sqrt_price, pool_before.liquidity));
    assert_eq!(pad.dlmm_position().unlocked_liquidity, position_before.unlocked_liquidity);
    assert_eq!(pad.token_amount(&a.reserve_x), tokens_in_pool);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault);

    // Nothing of the pull's state moved.
    let record = pad.record().unwrap();
    assert_eq!((record.pulls, record.last_pull_at), (record_before.pulls, record_before.last_pull_at));
    assert_eq!(pad.env.pull_keys(&owner).unwrap().counter, counter_before);

    // Whoever sent it paid the fee and nothing else, and Bench's payer nothing.
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(before - pad.env.balance(&someone.pubkey()), COLLECT_FEE);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer);
    assert!(1 + inner <= MAX_TRACE);
}

/// As Bench's backend sends it: Bench's payer alone.
#[test]
fn bench_s_payer_collects_for_the_fee_alone() {
    let mut pad = live(&[SOL]);
    let collected = pad.dlmm_collect();
    assert_eq!(collected.bench_gained, collected.pool_paid / 2);
    assert_eq!(collected.payer_spent, COLLECT_FEE);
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
fn several_collections_in_a_row_add_up_for_the_owner() {
    let mut pad = live(&[SOL]);
    let trader = pad.trader();
    let (mut for_bench, mut for_owner) = (0u64, 0u64);
    for amount in [SOL / 3, SOL / 7, 2 * SOL] {
        pad.dlmm_buy(&trader, amount);
        let collected = pad.dlmm_collect();
        let fees = collected.pool_paid;
        assert_eq!(collected.bench_gained, fees / 2);
        assert_eq!(collected.owner_gained, 0);
        for_bench += fees / 2;
        for_owner += fees - fees / 2;
        assert_eq!(pad.waiting(), for_owner);
    }
    assert!(for_bench > 0);
    assert_eq!(pad.env.balance(&bench_fees_pda()), pad.env.rent_exempt(0) + for_bench);

    // A claim right away pays what waits, although there are no new fees.
    let claimed = pad.dlmm_claim();
    let event: FeesClaimed = sent_event(&claimed.meta);
    assert_eq!(claimed.pool_paid, 0);
    assert_eq!((event.fees_claimed, event.bench_fees, event.paid), (0, 0, for_owner));
    assert_eq!(claimed.bench_gained, 0);
    assert_eq!(claimed.owner_gained, for_owner);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), for_owner);
    assert_eq!(pad.waiting(), 0);
}

#[test]
fn a_collection_and_a_pull_together_pay_what_a_pull_alone_pays() {
    let mut totals = Vec::new();
    for collect_first in [false, true] {
        let mut pad = live(&[2 * SOL]);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 7 * SOL);
        let tokens = pad.token_amount(&trader.tokens);
        pad.dlmm_sell(&trader, tokens / 3);
        pad.set_owner_balance(SOL);
        let mut bench = 0;
        if collect_first {
            let collected = pad.dlmm_collect();
            // The owner's half waits, and nothing reached their wallet.
            assert!(pad.waiting() > 0);
            assert_eq!(collected.owner_gained, 0);
            bench += collected.bench_gained;
        }
        let pulled = pad.dlmm_pull();
        // The pull pays out what the collection left waiting, and finds no
        // fees of its own to split.
        let event = cpi_events::<Pulled>(&pulled.meta).remove(0);
        assert_eq!(event.fees_claimed == 0, collect_first);
        assert_eq!(event.kept, 0);
        assert_eq!(pad.waiting(), 0);
        totals.push((pulled.owner_gained, bench + pulled.bench_gained));
    }
    assert_eq!(totals[0], totals[1]);
}

// ------------------------------------------------------------------ collections that are refused

#[test]
fn a_collection_that_brings_bench_nothing_is_refused() {
    let mut pad = live(&[SOL]);
    pad.dlmm_collect();
    let waiting = pad.waiting();
    let bench = pad.env.balance(&bench_fees_pda());

    // Nothing has been traded since.
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::NothingToCollect);
    assert_eq!(pad.waiting(), waiting);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));

    // After a trade there is something again.
    let trader = pad.trader();
    pad.dlmm_buy(&trader, SOL);
    let collected = pad.dlmm_collect();
    assert!(collected.bench_gained > 0);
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

    let collected = pad.dlmm_collect();
    let fees = collected.pool_paid;
    assert_eq!(sent_event::<FeesCollected>(&collected.meta).fees_claimed, fees);
    assert_eq!(collected.bench_gained, fees / 2);
    // What was sent to the SOL vault waits there with the owner's half.
    assert_eq!(pad.waiting(), 12_345 + fees - fees / 2);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert!(collected.payer_spent <= COLLECT_FEE, "payer spent {}", collected.payer_spent);
}

#[test]
fn without_a_treasury_a_small_half_can_t_be_collected_and_goes_to_the_owner_on_a_claim() {
    // A deployment whose launches were opened before a treasury was required:
    // `bench_fees` doesn't exist, and can't take less than its rent minimum.
    let (mut pad, _) = Launchpad::live_without_treasury(&[SOL / 10]);
    let pool_sol = pad.token_amount(&pad.dlmm_addresses().reserve_y);

    // Half of these fees is below the rent minimum of Bench's fee account.
    // Then there is nothing to collect: the fees stay in the position.
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::NothingToCollect);
    assert_eq!(pad.token_amount(&pad.dlmm_addresses().reserve_y), pool_sol);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
    assert_eq!(pad.waiting(), 0);
    // As in a pull, a half too small to create the account goes to the owner.
    pad.set_owner_balance(SOL);
    let claimed = pad.dlmm_claim();
    let event: FeesClaimed = sent_event(&claimed.meta);
    assert!(claimed.pool_paid > 0);
    assert_eq!(event.bench_fees, 0);
    assert_eq!(claimed.bench_gained, 0);
    assert_eq!(claimed.owner_gained, claimed.pool_paid);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
}

#[test]
fn without_a_treasury_a_half_worth_an_account_creates_it() {
    // A collection.
    let (mut pad, _) = Launchpad::live_without_treasury(&[SOL]);
    let collected = pad.dlmm_collect();
    assert_eq!(pad.env.balance(&bench_fees_pda()), collected.pool_paid / 2);
    assert_eq!(pad.waiting(), collected.pool_paid - collected.pool_paid / 2);

    // The owner's claim.
    let (mut pad, _) = Launchpad::live_without_treasury(&[SOL]);
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert_eq!(pad.env.balance(&bench_fees_pda()), claimed.pool_paid / 2);
    assert_eq!(claimed.owner_gained, claimed.pool_paid - claimed.pool_paid / 2);
}

// ------------------------------------------------------------------ only this token's

#[test]
fn a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_has_no_fees_here() {
    // Closed, its pool created, not launched.
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    fails_on_account(pad.try_dlmm_claim(), 0, ErrorCode::AccountNotInitialized, "launch_record");
    fails_on_account(pad.try_dlmm_collect(), 0, ErrorCode::AccountNotInitialized, "launch_record");

    // A token that launched on DAMM v2 (one of devnet's retired tokens) has
    // no DLMM Pro record: Anchor refuses before the program's own check.
    let mut pad = live(&[SOL]);
    pad.retire_to_damm_v2(false);
    fails_on_account(pad.try_dlmm_claim(), 0, ErrorCode::AccountNotInitialized, "dlmm_pool");
    fails_on_account(pad.try_dlmm_collect(), 0, ErrorCode::AccountNotInitialized, "dlmm_pool");

    // A token whose DLMM Pro pool was created, and which then launched on
    // DAMM v2 because the previous build's switch had moved back: it has a
    // DLMM Pro record, but its launch record names DAMM v2. Its fees aren't
    // DLMM Pro's to claim here (`retired_tokens.rs` holds that nothing moves).
    let mut pad = live(&[SOL]);
    pad.retire_to_damm_v2(true);
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::WrongAmm);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::WrongAmm);
    assert_eq!(pad.waiting(), 0);
}

/// The pool and the position are the ones in the token's DLMM Pro record:
/// another token's can't be passed in.
#[test]
fn another_token_s_pool_or_position_is_refused() {
    let mut pad = live(&[SOL]);
    let (other, _) = pad.other_live_token(32, &[SOL]);
    let theirs = pad.as_token(&other, |pad| pad.dlmm_addresses());
    let a = pad.dlmm_addresses();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    for (mine, other) in [(a.pool, theirs.pool), (a.position, theirs.position)] {
        let mut ix = pad.dlmm_claim_fees_ix(&payer.pubkey());
        let at = ix.accounts.iter().position(|meta| meta.pubkey == mine).unwrap();
        ix.accounts[at].pubkey = other;
        fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[ix]), 0, BenchError::WrongDlmmAccount);

        let mut ix = pad.dlmm_collect_fees_ix(&payer.pubkey());
        let at = ix.accounts.iter().position(|meta| meta.pubkey == mine).unwrap();
        ix.accounts[at].pubkey = other;
        fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::WrongDlmmAccount);
    }
    assert_eq!(pad.env.balance(&owner.pubkey()), 0);
    assert_eq!(pad.waiting(), 0);
}

/// Bench's half goes to `["bench_fees"]` and nowhere else: neither
/// instruction takes another account in its place.
#[test]
fn another_account_in_place_of_bench_s_fee_account_is_refused() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let someone = Keypair::new();
    pad.env.svm.airdrop(&someone.pubkey(), SOL).unwrap();
    let pool_sol = pad.token_amount(&pad.dlmm_addresses().reserve_y);

    for target in [someone.pubkey(), owner.pubkey(), payer.pubkey(), sale_vault_pda(&pad.mint)] {
        let mut ix = pad.dlmm_claim_fees_ix(&payer.pubkey());
        let at = ix.accounts.iter().position(|meta| meta.pubkey == bench_fees_pda()).unwrap();
        ix.accounts[at].pubkey = target;
        fails_on_account(
            send_v1_signed(&mut pad, &payer, &[&owner], &[ix]),
            0,
            ErrorCode::ConstraintSeeds,
            "bench_fees",
        );

        let mut ix = pad.dlmm_collect_fees_ix(&payer.pubkey());
        let at = ix.accounts.iter().position(|meta| meta.pubkey == bench_fees_pda()).unwrap();
        ix.accounts[at].pubkey = target;
        fails_on_account(send_v1(&mut pad, &payer, &[ix]), 0, ErrorCode::ConstraintSeeds, "bench_fees");
    }
    assert_eq!(pad.token_amount(&pad.dlmm_addresses().reserve_y), pool_sol);
    assert_eq!(pad.env.balance(&someone.pubkey()), SOL);
}

/// A token's fees are its owner's: another owner, signing with their own
/// token state, can't name this token's records, pool, position and vaults.
#[test]
fn an_owner_can_t_claim_another_token_s_fees() {
    let mut pad = live(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    let first_owner = pad.owner.insecure_clone();
    let first_claim = pad.dlmm_claim_fees_ix(&payer.pubkey());

    // A second owner's token goes live on the same chain.
    let (second, _) = pad.other_live_token(32, &[SOL]);
    let second_owner = second.owner.insecure_clone();
    let second_claim = pad.as_token(&second, |pad| pad.dlmm_claim_fees_ix(&payer.pubkey()));

    // Their wallet and their token state, with everything else the first
    // token's: none of it follows from their token's mint, and the first
    // address the program checks is the wrapped-SOL account it would create.
    let mut ix = first_claim.clone();
    ix.accounts[1] = second_claim.accounts[1].clone();
    ix.accounts[2] = second_claim.accounts[2].clone();
    fails_on_account(
        send_v1_signed(&mut pad, &payer, &[&second_owner], &[ix]),
        0,
        ErrorCode::ConstraintSeeds,
        "pull_wsol",
    );
    // Their wallet alone, with the first owner's token state.
    let mut ix = first_claim.clone();
    ix.accounts[1] = second_claim.accounts[1].clone();
    fails_on_account(
        send_v1_signed(&mut pad, &payer, &[&second_owner], &[ix]),
        0,
        ErrorCode::ConstraintSeeds,
        "token_state",
    );
    assert_eq!(pad.env.balance(&second_owner.pubkey()), 0);
    assert_eq!(pad.env.balance(&first_owner.pubkey()), 0);

    // Each owner's own claim pays that owner.
    ok(send_v1_signed(&mut pad, &payer, &[&second_owner], &[second_claim]));
    assert!(pad.env.balance(&second_owner.pubkey()) > 0);
    assert_eq!(pad.env.balance(&first_owner.pubkey()), 0);
    ok(send_v1_signed(&mut pad, &payer, &[&first_owner], &[first_claim]));
    assert!(pad.env.balance(&first_owner.pubkey()) > 0);
}

/// A fee claim doesn't write the launch record, the token's DLMM Pro record,
/// the token state or the range's two tick arrays, so it can't move the
/// pull's state or the range. The pool it can't pass read-only as DAMM v2's
/// claim does: DLMM Pro's count of the fees writes it. Bench holds the
/// pool's price and liquidity to what they were instead (`DlmmPoolMoved`:
/// `dlmm_stand_in.rs`, `a_fee_count_that_moves_the_pool_is_refused`).
#[test]
fn the_records_the_token_state_and_the_tick_arrays_are_read_only() {
    let pad = live(&[SOL]);
    let payer = pad.env.payer.pubkey();
    let a = pad.dlmm_addresses();
    let read_only = [
        a.launch_record,
        a.dlmm_pool,
        token_state_pda(&pad.owner.pubkey()),
        a.tick_array_lower,
        a.tick_array_upper,
        a.position_nft_account,
    ];
    for ix in [pad.dlmm_claim_fees_ix(&payer), pad.dlmm_collect_fees_ix(&payer)] {
        let meta_of = |address: Pubkey| ix.accounts.iter().find(|meta| meta.pubkey == address).unwrap();
        for address in read_only {
            assert!(!meta_of(address).is_writable, "{address} is writable");
        }
        assert!(meta_of(a.pool).is_writable);
    }
}

// ------------------------------------------------------------------ several in one transaction

/// A collection and a claim in one transaction pay what one claim pays, and
/// the second of two claims finds nothing: it fails, and takes the first
/// with it.
#[test]
fn a_collection_and_a_claim_in_one_transaction_pay_what_one_claim_pays() {
    let mut both = live(&[SOL]);
    let mut alone = live(&[SOL]);
    let owner = both.owner.insecure_clone();
    let payer = both.env.payer.insecure_clone();

    let ixs = [both.dlmm_collect_fees_ix(&payer.pubkey()), both.dlmm_claim_fees_ix(&payer.pubkey())];
    let together = both.dlmm_fee_outcome(|pad| send_v1_signed(pad, &payer, &[&owner], &ixs));
    let single = alone.dlmm_claim();
    assert!(together.owner_gained > 0);
    assert_eq!(together.owner_gained, single.owner_gained);
    assert_eq!(together.bench_gained, single.bench_gained);
    assert_eq!(both.waiting(), 0);
    assert!(!both.exists(&pull_wsol_pda(&both.mint)));

    let trader = both.trader();
    both.dlmm_buy(&trader, SOL);
    let owner_before = both.env.balance(&owner.pubkey());
    let ixs = [both.dlmm_claim_fees_ix(&payer.pubkey()), both.dlmm_claim_fees_ix(&payer.pubkey())];
    fails_bench(send_v1_signed(&mut both, &payer, &[&owner], &ixs), 1, BenchError::NothingToClaim);
    assert_eq!(both.env.balance(&owner.pubkey()), owner_before);
    // The fees are still in the position: one claim pays them.
    let claimed = both.dlmm_claim();
    assert!(claimed.pool_paid > 0);
    assert_eq!(claimed.owner_gained, claimed.pool_paid - claimed.pool_paid / 2);
}

/// A claim, the passkey check and the pull in one transaction pay what a
/// pull alone pays.
#[test]
fn a_claim_and_a_pull_in_one_transaction_pay_what_a_pull_alone_pays() {
    let mut both = live(&[SOL]);
    let mut alone = live(&[SOL]);
    let owner = both.owner.insecure_clone();
    let payer = both.env.payer.insecure_clone();
    let owner_before = both.env.balance(&owner.pubkey());
    let bench_before = both.env.balance(&bench_fees_pda());

    let (check, approval) = both.pull_approval(&Opts::default());
    let ixs = [
        both.dlmm_claim_fees_ix(&payer.pubkey()),
        check,
        both.dlmm_withdraw_all_ix(&payer.pubkey(), approval),
    ];
    let meta = ok(send_v1_signed(&mut both, &payer, &[&owner], &ixs));
    let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
    println!(
        "a claim and a pull in one transaction: {} CU, {} of {MAX_TRACE} calls",
        meta.compute_units_consumed,
        3 + inner
    );
    assert!(3 + inner <= MAX_TRACE);
    let only = alone.dlmm_pull();

    assert_eq!(both.env.balance(&owner.pubkey()) - owner_before, only.owner_gained);
    assert_eq!(both.env.balance(&bench_fees_pda()) - bench_before, only.bench_gained);
    assert_eq!(both.record().unwrap().pulls, 1);
    assert_eq!(both.dlmm_pool().0.sqrt_price, alone.dlmm_pool().0.sqrt_price);
}

// ------------------------------------------------------------------ limits

#[test]
fn the_claims_fit_one_transaction_with_room_to_spare() {
    let mut pad = live(&[5 * SOL]);
    let payer = pad.env.payer.pubkey();
    let claim = pad.dlmm_claim_fees_ix(&payer);
    let collect = pad.dlmm_collect_fees_ix(&payer);
    let sizes = (v1_size(&payer, std::slice::from_ref(&claim)), v1_size(&payer, std::slice::from_ref(&collect)));
    println!(
        "bytes as version 1 transactions: the claim {} ({} accounts), the collection {} ({} accounts)",
        sizes.0,
        claim.accounts.len(),
        sizes.1,
        collect.accounts.len()
    );
    // A version 1 transaction holds 4,096 bytes and names every account
    // inline.
    assert!(sizes.0 < 1_100 && sizes.1 < 1_000, "{sizes:?} bytes");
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

/// The pre-audit review's S003 for the fee claim, which no test pinned (the
/// second review's defect pass, 2026-11-27): an owner whose wallet isn't
/// plain any more, handed to another program, given data or made a nonce
/// account, gets no claim; the fees stay in the position.
#[test]
fn an_owner_whose_wallet_isn_t_plain_can_t_claim() {
    for how in NOT_PLAIN {
        let mut pad = live(&[SOL]);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, SOL);
        let owner = pad.owner.insecure_clone();
        make_not_plain(&mut pad.env, &owner, how);
        let wallet = pad.env.svm.get_account(&owner.pubkey()).unwrap();
        let error = match how {
            NotPlain::HandedAway => BenchError::OwnerNotSystemOwned,
            NotPlain::WithData | NotPlain::NonceAccount => BenchError::OwnerHasData,
        };
        fails_bench(pad.try_dlmm_claim(), 0, error);
        assert_eq!(pad.env.svm.get_account(&owner.pubkey()).unwrap(), wallet, "{how:?}");
    }
}
