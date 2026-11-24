//! The owner's fee claim (`docs/creator-withdrawal-model.md`, Requirement 5;
//! Fees), against the real DAMM v2 program: the claim, its 50/50 split with
//! Bench, the payout of everything that waits for the owner in the token's
//! SOL vault, and the claims that are refused.
//!
//! What the position was owed is taken from the pool's own SOL vault (what
//! DAMM v2 paid out), not from the program's event, so the tests check the
//! program against DAMM v2 and not against itself.

mod common;

use anchor_lang::error::ErrorCode;
use bench::{BenchError, FeesClaimed, Pulled};
use common::launchpad::*;
use common::pulls::*;
use common::*;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};

const SOL: u64 = LAMPORTS_PER_SOL;
/// Fee, in lamports, of a claim's transaction as Bench relays it: Bench's
/// payer and the owner sign.
const CLAIM_FEE: u64 = 10_000;

/// A launched token. Its treasury is set, as launches require, and the
/// owner's wallet is empty, as most owners' are.
fn live(deposits: &[u64]) -> Launchpad {
    Launchpad::damm_live(deposits).0
}

/// The position's share of a presale's fee: 1.5% of it, less Meteora's 20%.
fn presale_lp_fee(deposit: u64) -> u64 {
    let fee = presale_fee(deposit);
    fee - fee / 5
}

// ------------------------------------------------------------------ the claim

#[test]
fn a_claim_pays_the_owner_and_bench_half_each_and_touches_nothing_else() {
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
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.waiting(), 0);

    let claimed = pad.claim();
    println!(
        "claim_fees: {} compute units, instruction trace {} of 64",
        claimed.meta.compute_units_consumed, claimed.trace
    );

    // The presale paid 1.5%, of which 80% is the position's. DAMM v2 paid
    // exactly that out of the pool's SOL vault.
    let fees = claimed.pool_paid;
    let expected = presale_lp_fee(SOL);
    assert!(fees <= expected && fees + 2 >= expected, "claimed {fees}, expected {expected}");

    // Half each; the event says the same.
    let event: FeesClaimed = event_of(&claimed.meta.logs);
    assert_eq!(event.mint, pad.mint);
    assert_eq!(event.owner, owner);
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(event.bench_fees, fees / 2);
    assert_eq!(event.paid, fees - fees / 2);
    assert_eq!(claimed.bench_gained, fees / 2);
    assert_eq!(claimed.owner_gained, fees - fees / 2);

    // Neither the liquidity nor the price moved, and no token did.
    let pool = pad.pool();
    let position = pad.position();
    assert_eq!(pool.sqrt_price, pool_before.sqrt_price);
    assert_eq!(pool.liquidity, pool_before.liquidity);
    assert_eq!(position.unlocked_liquidity, position_before.unlocked_liquidity);
    assert_eq!(position.permanent_locked_liquidity, position_before.permanent_locked_liquidity);
    assert_eq!(pad.token_amount(&a.damm_token_a_vault), tokens_in_pool);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault);

    // Nothing of the pull's state moved: the record, and the counter a pull's
    // approval names.
    let record = pad.record().unwrap();
    assert_eq!(record.pulls, record_before.pulls);
    assert_eq!(record.restart_pending, record_before.restart_pending);
    assert_eq!(record.last_pull_at, record_before.last_pull_at);
    assert_eq!(pad.env.pull_keys(&owner).unwrap().counter, counter_before);

    // The SOL vault is back at its rent minimum, the wrapped-SOL account is
    // gone, and Bench's payer paid the fee only.
    assert_eq!(claimed.vault_before, rent);
    assert_eq!(claimed.vault_after, rent);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(claimed.payer_spent, CLAIM_FEE);
}

#[test]
fn the_odd_lamport_is_the_owner_s() {
    let mut pad = live(&[SOL]);
    pad.claim();
    let trader = pad.trader();
    let mut odd = 0;
    for amount in [SOL / 7, SOL / 9, SOL / 11, SOL / 13, SOL / 17, SOL / 19, SOL / 23] {
        pad.buy(&trader, amount);
        let claimed = pad.claim();
        let fees = claimed.pool_paid;
        assert!(fees > 0);
        assert_eq!(claimed.bench_gained, fees / 2, "buy of {amount}");
        assert_eq!(claimed.owner_gained, fees - fees / 2, "buy of {amount}");
        if fees % 2 == 1 {
            assert_eq!(claimed.owner_gained, claimed.bench_gained + 1);
            odd += 1;
        }
    }
    assert!(odd > 0, "no claim with an odd number of lamports: pick other amounts");
}

/// From the smallest launch to a very large one, the first claim takes the
/// position's share of the presale's fee and splits it exactly.
#[test]
fn every_size_of_launch_claims_its_presale_s_fee() {
    for deposit in [MIN_DEPOSIT, SOL / 10, 50 * SOL, 10_000 * SOL] {
        let mut pad = live(&[deposit]);
        // A wallet that holds SOL takes any amount, however small.
        pad.set_owner_balance(SOL);
        let claimed = pad.claim();
        let fees = claimed.pool_paid;
        let expected = presale_lp_fee(deposit);
        assert!(fees <= expected && fees + 2 >= expected, "deposit {deposit}: claimed {fees}, expected {expected}");
        assert_eq!(claimed.bench_gained, fees / 2, "deposit {deposit}");
        assert_eq!(claimed.owner_gained, fees - fees / 2, "deposit {deposit}");
        println!(
            "claim after a {deposit}-lamport launch: {} compute units, owner {}, Bench {}",
            claimed.meta.compute_units_consumed, claimed.owner_gained, claimed.bench_gained
        );
    }
}

/// The claim stays far inside a transaction's limits.
#[test]
fn the_claim_fits_one_transaction_with_room_to_spare() {
    let mut pad = live(&[SOL]);
    let ix = pad.claim_fees_ix(&pad.env.payer.pubkey());
    let size = v1_size(&pad.env.payer.pubkey(), &[ix]);
    let claimed = pad.claim();
    println!(
        "the claim: {size} bytes as a version 1 transaction, {} compute units, trace {} of 64",
        claimed.meta.compute_units_consumed, claimed.trace
    );
    assert!(size < 1_000, "{size} bytes");
    assert!(claimed.meta.compute_units_consumed < 120_000);
    assert!(claimed.trace <= 16, "trace {}", claimed.trace);
}

// ------------------------------------------------------------------ who can claim

#[test]
fn only_the_owner_claims() {
    let mut pad = live(&[SOL]);
    let payer = pad.env.payer.pubkey();
    let owner = pad.owner.pubkey();

    // Another wallet as "owner": the token isn't theirs.
    let stranger = Keypair::new();
    let mut ix = pad.claim_fees_ix(&payer);
    ix.accounts[1].pubkey = stranger.pubkey();
    fails_with(pad.env.send(&[ix], &[&stranger]), 0, anchor_code(ErrorCode::ConstraintSeeds));

    // The owner's wallet named, but not signing.
    let ix = unsigned(pad.claim_fees_ix(&payer), &owner);
    fails_with(pad.env.send(&[ix], &[]), 0, anchor_code(ErrorCode::AccountNotSigner));

    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.env.balance(&bench_fees_pda()), pad.env.rent_exempt(0));
    // Nothing was claimed: the owner still gets it all.
    let claimed = pad.claim();
    assert_eq!(claimed.pool_paid, claimed.owner_gained + claimed.bench_gained);
}

/// Bench pays the fee by policy, but the program doesn't ask who does: an
/// owner can pay for their own claim, with their wallet as both accounts.
#[test]
fn the_owner_can_pay_for_their_own_claim() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    pad.set_owner_balance(SOL);
    let bench_payer_before = pad.env.balance(&pad.env.payer.pubkey());
    let bench_before = pad.env.balance(&bench_fees_pda());

    let ix = pad.claim_fees_ix(&owner.pubkey());
    let meta = ok(pad.send_as(&owner, &[ix]));
    let event: FeesClaimed = event_of(&meta.logs);

    // One signature: 5,000 lamports, and the rent they lent came back.
    assert_eq!(pad.env.balance(&owner.pubkey()), SOL + event.paid - 5_000);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench_before + event.bench_fees);
    assert_eq!(event.bench_fees, event.fees_claimed / 2);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer_before);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
}

/// A claim reads no instruction before it, so it isn't limited to the top
/// level of a transaction: another program can pass it on.
#[test]
fn a_claim_through_another_program_lands() {
    let mut pad = live(&[SOL]);
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let owner = pad.owner.insecure_clone();
    let ix = pad.claim_fees_ix(&pad.env.payer.pubkey());
    let meta = ok(pad.env.send(&[through_cpi(&ix)], &[&owner]));
    let event: FeesClaimed = event_of(&meta.logs);
    assert!(event.paid > 0);
    assert_eq!(pad.env.balance(&owner.pubkey()), event.paid);
}

#[test]
fn a_token_that_isn_t_live_has_no_fees_to_claim_or_collect() {
    // Closed but not launched: there is no launch record, so the accounts
    // don't even load.
    let mut pad = Launchpad::damm_new();
    pad.deposit(SOL);
    pad.close();
    fails_on_account(pad.try_claim(), 0, ErrorCode::AccountNotInitialized, "launch_record");
    fails_on_account(pad.try_collect(), 0, ErrorCode::AccountNotInitialized, "launch_record");
}

/// The pool and the position are the launch record's: another token's, or an
/// outsider's position in the same pool, can't be passed in.
#[test]
fn another_pool_or_position_is_refused() {
    let (mut pad, _, _, outsiders_position) = Launchpad::damm_with_outside_liquidity();
    let other = Addresses::of(&Pubkey::new_unique());
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.pubkey();
    let a = pad.addresses();
    let index_of = |ix: &solana_sdk::instruction::Instruction, address: Pubkey| {
        ix.accounts.iter().position(|meta| meta.pubkey == address).unwrap()
    };

    let mut ix = pad.claim_fees_ix(&payer);
    let pool = index_of(&ix, a.pool);
    ix.accounts[pool].pubkey = other.pool;
    fails_bench(pad.env.send(&[ix], &[&owner]), 0, BenchError::WrongPool);

    for position in [other.position, outsiders_position] {
        let mut ix = pad.claim_fees_ix(&payer);
        let at = index_of(&ix, a.position);
        ix.accounts[at].pubkey = position;
        fails_bench(pad.env.send(&[ix], &[&owner]), 0, BenchError::WrongPosition);

        let mut ix = pad.collect_fees_ix(&payer);
        let at = index_of(&ix, a.position);
        ix.accounts[at].pubkey = position;
        fails_bench(pad.env.send(&[ix], &[]), 0, BenchError::WrongPosition);
    }

    let mut ix = pad.collect_fees_ix(&payer);
    let pool = index_of(&ix, a.pool);
    ix.accounts[pool].pubkey = other.pool;
    fails_bench(pad.env.send(&[ix], &[]), 0, BenchError::WrongPool);
}

// ------------------------------------------------------------------ claims that are refused

#[test]
fn a_claim_with_nothing_to_pay_is_refused() {
    let mut pad = live(&[SOL]);
    pad.claim();
    let owner = pad.env.balance(&pad.owner.pubkey());
    let bench = pad.env.balance(&bench_fees_pda());

    fails_bench(pad.try_claim(), 0, BenchError::NothingToClaim);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), owner);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));

    // After a trade there is something again.
    let trader = pad.trader();
    pad.buy(&trader, SOL);
    let claimed = pad.claim();
    assert!(claimed.owner_gained > 0);
}

/// Solana refuses a payment that leaves a wallet below its rent minimum. A
/// claim an empty wallet can't take is refused and moves nothing: the fees
/// stay in the position, and Bench's half with them.
#[test]
fn an_empty_wallet_is_paid_only_once_its_share_reaches_the_rent_minimum() {
    // The smallest launch: the owner's half of the fees is 6,000 lamports.
    let mut pad = live(&[MIN_DEPOSIT]);
    let a = pad.addresses();
    let owner = pad.owner.pubkey();
    let rent = pad.env.rent_exempt(0);
    let pool_sol = pad.token_amount(&a.damm_token_b_vault);
    let bench = pad.env.balance(&bench_fees_pda());
    assert_eq!(pad.env.balance(&owner), 0);

    fails_bench(pad.try_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), pool_sol, "the fees left the position");
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.waiting(), 0);

    // A buy pays 1.5%, of which 80% is the position's and half of that the
    // owner's: 0.6% of what is bought. So buys of 150 times the rent minimum
    // bring the owner's half to nine tenths of it: still refused.
    let trader = pad.trader();
    pad.buy(&trader, 150 * rent);
    fails_bench(pad.try_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench);
    assert_eq!(pad.waiting(), 0);

    // A little more, and it lands: everything since the launch, half each.
    pad.buy(&trader, 30 * rent);
    let claimed = pad.claim();
    assert!(claimed.owner_gained >= rent, "owner got {}", claimed.owner_gained);
    assert_eq!(claimed.owner_gained, claimed.pool_paid - claimed.pool_paid / 2);
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert_eq!(pad.env.balance(&owner), claimed.owner_gained);

    // A wallet that holds SOL takes any amount.
    pad.buy(&trader, MIN_DEPOSIT);
    let small = pad.claim();
    assert!(small.owner_gained > 0 && small.owner_gained < rent);
}

/// Without a treasury ever set, the account Bench's share collects in doesn't
/// exist. As in a pull, a half too small to create it goes to the owner, and
/// a larger one creates it. Launches open only with a treasury since step 7,
/// so this is a deployment that opened them earlier.
#[test]
fn without_a_treasury_a_small_half_goes_to_the_owner() {
    let (mut pad, _) = Launchpad::damm_live_without_treasury(&[MIN_DEPOSIT]);
    pad.set_owner_balance(SOL);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
    let claimed = pad.claim();
    let event: FeesClaimed = event_of(&claimed.meta.logs);
    assert!(claimed.pool_paid > 0);
    assert_eq!(event.bench_fees, 0);
    assert_eq!(claimed.bench_gained, 0);
    assert_eq!(claimed.owner_gained, claimed.pool_paid);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);

    let (mut pad, _) = Launchpad::damm_live_without_treasury(&[SOL]);
    let claimed = pad.claim();
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert_eq!(pad.env.balance(&bench_fees_pda()), claimed.pool_paid / 2);
    assert_eq!(claimed.owner_gained, claimed.pool_paid - claimed.pool_paid / 2);
}

// ------------------------------------------------------------------ what waits in the SOL vault

/// A pull's payout the owner's wallet couldn't take waits in the token's SOL
/// vault. A claim pays it out with the fees, once the wallet can take both.
#[test]
fn a_claim_pays_a_pull_s_payout_that_waited() {
    let mut pad = live(&[SOL]);
    pad.pull();
    // The owner sends everything out of their wallet, and pulls again: all
    // that brings is the fee of the first pull's price drop.
    pad.set_owner_balance(0);
    let small = pad.pull();
    let kept = event_of::<Pulled>(&small.meta.logs).kept;
    assert!(kept > 0 && kept < pad.env.rent_exempt(0));
    assert_eq!(pad.waiting(), kept);

    // Too little for an empty wallet, so the claim is refused.
    fails_bench(pad.try_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.waiting(), kept);

    // After a buy the claim pays both: what waited, and the owner's half.
    let buyer = pad.trader();
    pad.buy(&buyer, SOL);
    let claimed = pad.claim();
    let fees = claimed.pool_paid;
    assert_eq!(claimed.bench_gained, fees / 2);
    assert_eq!(claimed.owner_gained, kept + fees - fees / 2);
    assert_eq!(pad.waiting(), 0);
}

/// Lamports someone sent beforehand to the addresses a claim uses can't block
/// it and aren't fees: Bench gets half of what the position paid, no more.
#[test]
fn lamports_sent_beforehand_aren_t_fees_and_can_t_block_a_claim() {
    let mut pad = live(&[SOL]);
    let rent = pad.env.rent_exempt(0);
    pad.env.send_lamports(&pull_wsol_pda(&pad.mint), rent);
    pad.env.send_lamports(&sale_vault_pda(&pad.mint), 12_345);
    pad.env.send_lamports(&token_vault_pda(&pad.mint), 777);

    let claimed = pad.claim();
    let fees = claimed.pool_paid;
    assert_eq!(event_of::<FeesClaimed>(&claimed.meta.logs).fees_claimed, fees);
    assert_eq!(claimed.bench_gained, fees / 2);
    // What was sent to the SOL vault is the owner's, as everything there is.
    assert_eq!(claimed.owner_gained, fees - fees / 2 + 12_345);
    assert_eq!(claimed.vault_after, rent);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    // Bench's payer is never out of pocket for it.
    assert!(claimed.payer_spent <= CLAIM_FEE, "payer spent {}", claimed.payer_spent);

    // A gift larger than the wrapped-SOL account's rent ends up with the owner.
    let buyer = pad.trader();
    pad.buy(&buyer, SOL);
    pad.env.send_lamports(&pull_wsol_pda(&pad.mint), 5 * SOL);
    let claimed = pad.claim();
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert!(claimed.owner_gained > 4 * SOL);
    assert!(claimed.payer_spent <= CLAIM_FEE);
}

// ------------------------------------------------------------------ with the pull

/// A claim and then a pull bring the owner and Bench exactly what a pull
/// alone brings: the pull splits the fees as a claim does.
#[test]
fn a_claim_and_a_pull_together_pay_what_a_pull_alone_pays() {
    let trade = |pad: &mut Launchpad| {
        let trader = pad.trader();
        pad.buy(&trader, 3 * SOL);
        let tokens = pad.token_amount(&trader.tokens);
        pad.sell(&trader, tokens / 3);
    };

    let mut both = live(&[SOL]);
    trade(&mut both);
    let claimed = both.claim();
    let pulled = both.pull();

    let mut alone = live(&[SOL]);
    trade(&mut alone);
    let only = alone.pull();

    assert!(claimed.owner_gained > 0 && claimed.bench_gained > 0);
    assert_eq!(claimed.owner_gained + pulled.owner_gained, only.owner_gained);
    assert_eq!(claimed.bench_gained + pulled.bench_gained, only.bench_gained);
    // The pull after the claim found no fees left to split.
    assert_eq!(event_of::<Pulled>(&pulled.meta.logs).fees_claimed, 0);
    assert_eq!(both.pool().sqrt_price, alone.pool().sqrt_price);
    assert_eq!(both.position().unlocked_liquidity, alone.position().unlocked_liquidity);
}

/// A claim doesn't move the counter a pull's approval names: an approval made
/// before a claim still pulls after it.
#[test]
fn an_approval_made_before_a_claim_still_pulls_after_it() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    let (check, approval) = pad.pull_approval(&Opts::default());
    pad.claim();
    let ix = pad.withdraw_all_ix(&pad.env.payer.pubkey(), approval);
    ok(pad.env.send(&[check, ix], &[&owner]));
    assert_eq!(pad.record().unwrap().pulls, 1);

    // And after a pull the fee of its price drop is there to claim.
    let claimed = pad.claim();
    assert!(claimed.pool_paid > 0);
}

// ------------------------------------------------------------------ outside liquidity and a pending restart

/// An outsider's position earns its own share of the fees. A claim takes the
/// program's position's share and nothing of theirs.
#[test]
fn with_an_outsider_s_position_a_claim_takes_only_the_program_s_share() {
    let (mut pad, _, _, _) = Launchpad::damm_with_outside_liquidity();
    pad.claim();

    let buyer = pad.trader();
    pad.buy(&buyer, 10 * SOL);

    let claimed = pad.claim();
    let fees = claimed.pool_paid;
    // Less than the whole of the positions' fees on that buy (at most 1.2%
    // of it), and more than nothing.
    assert!(fees > 0 && fees < 10 * SOL * 12 / 1000, "claimed {fees}");
    assert_eq!(claimed.bench_gained, fees / 2);
    assert_eq!(claimed.owner_gained, fees - fees / 2);
    // Nothing is left for a second claim: the outsider's fees aren't the owner's.
    fails_bench(pad.try_claim(), 0, BenchError::NothingToClaim);
}

/// While a restart is owed the position holds only its anchor, which still
/// earns fees. They stay claimable and collectable; the restart is untouched
/// by either; and what `reseed`'s finishing sell brings goes out with the
/// owner's next claim.
#[test]
fn fees_stay_claimable_and_collectable_while_a_restart_is_owed() {
    let (mut pad, holder, _, _) = Launchpad::damm_with_outside_liquidity();
    pad.pull();
    assert!(pad.record().unwrap().restart_pending);
    assert_eq!(pad.position().unlocked_liquidity, 0);
    assert_eq!(pad.waiting(), 0);
    let vault_tokens = pad.token_amount(&token_vault_pda(&pad.mint));

    // A buyer trades into the outsider's liquidity; the anchor earns its share.
    let buyer = pad.trader();
    let bought = pad.buy(&buyer, 100 * SOL);
    let collected = pad.collect();
    assert!(collected.bench_gained > 0);
    assert_eq!(collected.bench_gained, collected.pool_paid / 2);
    assert_eq!(collected.owner_gained, 0);
    assert_eq!(pad.waiting(), collected.pool_paid - collected.pool_paid / 2);

    pad.sell(&buyer, bought);
    let claimed = pad.claim();
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert_eq!(
        claimed.owner_gained,
        collected.pool_paid - collected.pool_paid / 2 + claimed.pool_paid - claimed.pool_paid / 2
    );
    assert_eq!(pad.waiting(), 0);

    // Neither touched the restart, the vault's tokens or the pull's refusal.
    assert!(pad.record().unwrap().restart_pending);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), vault_tokens);
    assert_eq!(pad.position().unlocked_liquidity, 0);
    fails_bench(pad.try_pull(), 1, BenchError::RestartPending);
    fails_bench(pad.try_reseed(), 0, BenchError::PriceNotAtMinimum);

    // Holders sell the price down, and `reseed` finishes the restart. The SOL
    // its finishing sell made waits in the SOL vault.
    let needed = pad.tokens_to_minimum();
    pad.sell(&holder, needed - vault_tokens / 5000);
    ok(pad.try_reseed());
    assert!(!pad.record().unwrap().restart_pending);
    let from_reseed = pad.waiting();
    assert!(from_reseed > 0);

    // The owner's next claim pays it out, with their half of the fees since.
    let claimed = pad.claim();
    assert_eq!(claimed.bench_gained, claimed.pool_paid / 2);
    assert_eq!(claimed.owner_gained, from_reseed + claimed.pool_paid - claimed.pool_paid / 2);
    assert_eq!(pad.waiting(), 0);
}

// ------------------------------------------------------------------ accounts that can't be swapped

/// Bench's half goes to `["bench_fees"]` and nowhere else: neither
/// instruction takes another account in its place.
#[test]
fn another_account_in_place_of_bench_s_fee_account_is_refused() {
    let mut pad = live(&[SOL]);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.pubkey();
    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    let pool_sol = pad.token_amount(&pad.addresses().damm_token_b_vault);

    for target in [stranger.pubkey(), owner.pubkey(), payer, sale_vault_pda(&pad.mint)] {
        let mut ix = pad.claim_fees_ix(&payer);
        let at = ix.accounts.iter().position(|meta| meta.pubkey == bench_fees_pda()).unwrap();
        ix.accounts[at].pubkey = target;
        fails_with(pad.env.send(&[ix], &[&owner]), 0, anchor_code(ErrorCode::ConstraintSeeds));

        let mut ix = pad.collect_fees_ix(&payer);
        let at = ix.accounts.iter().position(|meta| meta.pubkey == bench_fees_pda()).unwrap();
        ix.accounts[at].pubkey = target;
        fails_with(pad.env.send(&[ix], &[]), 0, anchor_code(ErrorCode::ConstraintSeeds));
    }
    assert_eq!(pad.token_amount(&pad.addresses().damm_token_b_vault), pool_sol);
    assert_eq!(pad.env.balance(&stranger.pubkey()), SOL);
}

/// A token's fees are its owner's: another owner, signing with their own
/// token state, can't name this token's record, pool, position and vaults.
#[test]
fn an_owner_can_t_claim_another_token_s_fees() {
    let mut pad = live(&[SOL]);
    let bench_payer = pad.env.payer.insecure_clone();
    let payer = bench_payer.pubkey();
    let first_owner = pad.owner.insecure_clone();
    let first_claim = pad.claim_fees_ix(&payer);

    // A second owner's token goes live on the same chain.
    let second_owner = Keypair::new();
    let (mint, result) = pad.env.create_token(&second_owner.pubkey(), 32);
    ok(result);
    pad.owner = second_owner.insecure_clone();
    pad.mint = mint.pubkey();
    pad.deposit(SOL);
    pad.close();
    send_launch(&mut pad, &bench_payer);
    let second_claim = pad.claim_fees_ix(&payer);

    // Their wallet and their token state, with everything else the first token's.
    let mut ix = first_claim.clone();
    ix.accounts[1] = second_claim.accounts[1].clone();
    ix.accounts[2] = second_claim.accounts[2].clone();
    fails_with(pad.env.send(&[ix], &[&second_owner]), 0, anchor_code(ErrorCode::ConstraintSeeds));
    // Their wallet alone, with the first owner's token state.
    let mut ix = first_claim.clone();
    ix.accounts[1] = second_claim.accounts[1].clone();
    fails_with(pad.env.send(&[ix], &[&second_owner]), 0, anchor_code(ErrorCode::ConstraintSeeds));
    assert_eq!(pad.env.balance(&second_owner.pubkey()), 0);
    assert_eq!(pad.env.balance(&first_owner.pubkey()), 0);

    // Each owner's own claim pays that owner.
    ok(pad.env.send(&[second_claim], &[&second_owner]));
    assert!(pad.env.balance(&second_owner.pubkey()) > 0);
    assert_eq!(pad.env.balance(&first_owner.pubkey()), 0);
    ok(pad.env.send(&[first_claim], &[&first_owner]));
    assert!(pad.env.balance(&first_owner.pubkey()) > 0);
}

/// A fee claim doesn't write the pool, the launch record or the token state,
/// so it can't move the price, the liquidity or the pull's state.
#[test]
fn the_pool_the_record_and_the_token_state_are_read_only() {
    let pad = live(&[SOL]);
    let payer = pad.env.payer.pubkey();
    let a = pad.addresses();
    let read_only = [a.pool, a.launch_record, token_state_pda(&pad.owner.pubkey())];
    for ix in [pad.claim_fees_ix(&payer), pad.collect_fees_ix(&payer)] {
        for address in read_only {
            let meta = ix.accounts.iter().find(|meta| meta.pubkey == address).unwrap();
            assert!(!meta.is_writable, "{address} is writable");
        }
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
    let payer = both.env.payer.pubkey();

    let ixs = [both.collect_fees_ix(&payer), both.claim_fees_ix(&payer)];
    let together = both.fee_outcome(|pad| pad.env.send(&ixs, &[&owner]));
    let single = alone.claim();
    assert!(together.owner_gained > 0);
    assert_eq!(together.owner_gained, single.owner_gained);
    assert_eq!(together.bench_gained, single.bench_gained);
    assert_eq!(both.waiting(), 0);
    assert!(!both.exists(&pull_wsol_pda(&both.mint)));

    let trader = both.trader();
    both.buy(&trader, SOL);
    let owner_before = both.env.balance(&owner.pubkey());
    let ixs = [both.claim_fees_ix(&payer), both.claim_fees_ix(&payer)];
    fails_bench(both.env.send(&ixs, &[&owner]), 1, BenchError::NothingToClaim);
    assert_eq!(both.env.balance(&owner.pubkey()), owner_before);
    // The fees are still in the position: one claim pays them.
    let claimed = both.claim();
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
    let payer = both.env.payer.pubkey();
    let owner_before = both.env.balance(&owner.pubkey());
    let bench_before = both.env.balance(&bench_fees_pda());

    let (check, approval) = both.pull_approval(&Opts::default());
    let ixs = [both.claim_fees_ix(&payer), check, both.withdraw_all_ix(&payer, approval)];
    ok(both.env.send(&ixs, &[&owner]));
    let only = alone.pull();

    assert_eq!(both.env.balance(&owner.pubkey()) - owner_before, only.owner_gained);
    assert_eq!(both.env.balance(&bench_fees_pda()) - bench_before, only.bench_gained);
    assert_eq!(both.record().unwrap().pulls, 1);
    assert_eq!(both.pool().sqrt_price, alone.pool().sqrt_price);
}

/// The rent boundary to the lamport: an empty wallet is paid exactly its
/// rent minimum, and refused one lamport less.
#[test]
fn an_empty_wallet_is_paid_at_exactly_the_rent_minimum_and_not_a_lamport_below() {
    let mut pad = live(&[SOL]);
    pad.claim();
    pad.set_owner_balance(0);
    let rent = pad.env.rent_exempt(0);
    let sale_vault = sale_vault_pda(&pad.mint);

    // No fees are left. What is sent to the SOL vault is the owner's, which
    // sets their payout to the lamport.
    pad.env.send_lamports(&sale_vault, rent - 1);
    fails_bench(pad.try_claim(), 0, BenchError::OwnerBelowRent);
    assert_eq!(pad.waiting(), rent - 1);

    pad.env.send_lamports(&sale_vault, 1);
    let claimed = pad.claim();
    assert_eq!(claimed.pool_paid, 0);
    assert_eq!(claimed.owner_gained, rent);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), rent);
    assert_eq!(pad.waiting(), 0);
}
