//! Closing the trusted sale (`docs/creator-withdrawal-model.md`, Closing the
//! trusted sale, rules 1–6): the owner's `close_sale`, what it freezes, and
//! the lapse seven days later.
//!
//! The harness (`common/launchpad.rs`) sets the launch settings and opens
//! launches the way the admin does; `Launchpad::before_launches` leaves them
//! unset, as at go-live.

mod common;

use anchor_lang::error::ErrorCode;
use bench::{BenchError, SaleClosed, SalePhase, SaleReopened};
use common::launchpad::*;
use common::*;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::Transaction,
};

const SOL: u64 = LAMPORTS_PER_SOL;
/// A close lapses this long after it.
const WEEK: i64 = 7 * DAY;

/// A token with one deposit per amount, whose owner has a pull key and may
/// close (launches are open): all a close needs. Returns the depositors'
/// wallets, in order.
fn closable(deposits: &[u64]) -> (Launchpad, Vec<Keypair>) {
    let mut pad = Launchpad::new();
    let wallets = deposits.iter().map(|amount| pad.deposit(*amount)).collect();
    pad.register_pull_key();
    (pad, wallets)
}

/// The owner closes; Bench's payer pays the fee.
fn close(pad: &mut Launchpad) -> TxResult {
    pad.try_close()
}

/// A funded wallet that hasn't deposited.
fn newcomer(pad: &mut Launchpad) -> Keypair {
    let wallet = Keypair::new();
    pad.env.svm.airdrop(&wallet.pubkey(), 10 * SOL).unwrap();
    wallet
}

/// A transaction whose fee payer is `payer` instead of Bench's payer.
fn send_paid_by(env: &mut Env, payer: &Keypair, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend_from_slice(signers);
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, env.svm.latest_blockhash());
    let result = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    result
}

// ------------------------------------------------------------------ the close

#[test]
fn the_owner_closes_their_trusted_sale_with_one_signature() {
    let (mut pad, _) = closable(&[SOL, SOL / 2]);
    let owner = pad.owner.pubkey();
    let before = pad.state();
    assert_eq!(before.phase, SalePhase::Open);
    assert_eq!(before.closed_at, 0);
    let vault = sale_vault_pda(&pad.mint);
    let vault_before = pad.env.balance(&vault);

    // The instruction itself: the owner is its only signer, the token state
    // its only writable account, and Bench's payer isn't part of it.
    let ix = close_sale_ix(&owner);
    let signers: Vec<Pubkey> = ix.accounts.iter().filter(|meta| meta.is_signer).map(|meta| meta.pubkey).collect();
    assert_eq!(signers, vec![owner]);
    let writable: Vec<Pubkey> = ix.accounts.iter().filter(|meta| meta.is_writable).map(|meta| meta.pubkey).collect();
    assert_eq!(writable, vec![token_state_pda(&owner)]);
    assert!(ix.accounts.iter().all(|meta| meta.pubkey != pad.env.payer.pubkey()));
    assert_eq!(ix.accounts.len(), 4);

    let meta = ok(close(&mut pad));
    let now = pad.env.now();
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.closed_at, now);
    // The amount is frozen as it stands; nothing else changed.
    assert_eq!(state.presale_total, SOL + SOL / 2);
    assert_eq!(state.depositors, 2);
    assert_eq!(state.owner, before.owner);
    assert_eq!(state.mint, before.mint);
    assert_eq!(state.number, before.number);
    assert_eq!(state.created_at, before.created_at);
    assert_eq!(state.reopened_at, 0);
    assert_eq!(state.reserved, [0u8; 36]);
    assert_eq!(pad.env.balance(&vault), vault_before);
    assert!(pad.record().is_none());
    logged(
        &meta.logs,
        &SaleClosed {
            mint: pad.mint,
            owner,
            presale_total: SOL + SOL / 2,
            depositors: 2,
            closed_at: now,
        },
    );
    // An open sale reopens nothing.
    assert!(event_position(&meta.logs, &SaleReopened { mint: pad.mint }).is_none());
    println!("close_sale: {} compute units", meta.compute_units_consumed);
}

#[test]
fn a_closed_sale_launches() {
    let (mut pad, _) = closable(&[SOL, 3 * SOL]);
    ok(close(&mut pad));
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Live);
    // What launched is what the close froze.
    assert_eq!(state.presale_total, 4 * SOL);
    let a = pad.addresses();
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), 4 * SOL);
    let bought = pad.token_amount(&a.payout_vault);
    let expected = curve_tokens(4 * SOL - presale_fee(4 * SOL));
    assert!(bought.abs_diff(expected) <= 2, "bought {bought}, the curve gives {expected}");
    assert_eq!(pad.record().unwrap().unpaid_tickets, 2);
}

/// `close_sale` has no account of Bench's, so Bench can't block a close: the
/// owner, or anyone, can pay the fee.
#[test]
fn bench_isn_t_needed_to_close() {
    // A stranger pays.
    let (mut pad, _) = closable(&[SOL]);
    let owner = pad.owner.insecure_clone();
    let stranger = newcomer(&mut pad);
    let bench_before = pad.env.balance(&pad.env.payer.pubkey());
    ok(send_paid_by(&mut pad.env, &stranger, &[close_sale_ix(&owner.pubkey())], &[&owner]));
    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_before);

    // The owner pays for their own close: one signature in all.
    let (mut pad, _) = closable(&[SOL]);
    let owner = pad.owner.insecure_clone();
    pad.env.svm.airdrop(&owner.pubkey(), SOL).unwrap();
    let tx = Transaction::new_signed_with_payer(
        &[close_sale_ix(&owner.pubkey())],
        Some(&owner.pubkey()),
        &[&owner],
        pad.env.svm.latest_blockhash(),
    );
    assert_eq!(tx.signatures.len(), 1);
    ok(pad.env.svm.send_transaction(tx));
    assert_eq!(pad.state().phase, SalePhase::Closed);
}

// ------------------------------------------------------------------ refusals

#[test]
fn closing_needs_launches_open() {
    // As at go-live: the trusted sale takes deposits, launches aren't open.
    let mut pad = Launchpad::before_launches(31);
    let wallet = pad.deposit(SOL);
    pad.register_pull_key();
    assert!(!pad.env.global().launches_open);
    fails_bench(close(&mut pad), 0, BenchError::LaunchesNotOpen);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.closed_at, 0);

    // Before the switch the trusted sale works as usual.
    pad.deposit(SOL);
    ok(pad.withdraw(&wallet));
    assert_eq!(pad.state().presale_total, SOL);

    // The switch is checked first: an empty sale gets the same answer.
    let mut empty = Launchpad::before_launches(32);
    empty.register_pull_key();
    fails_bench(close(&mut empty), 0, BenchError::LaunchesNotOpen);

    // Once the admin has opened launches, the same close goes through.
    pad.open_launches();
    ok(close(&mut pad));
    assert_eq!(pad.state().phase, SalePhase::Closed);
}

#[test]
fn only_the_owner_closes_their_sale() {
    let (mut pad, _) = closable(&[SOL]);
    let owner = pad.owner.pubkey();
    let seeds = anchor_code(ErrorCode::ConstraintSeeds);

    // A stranger signs in the owner's place, naming the owner's token and keys.
    let stranger = newcomer(&mut pad);
    let s = stranger.pubkey();
    fails_with(pad.env.send(&[close_sale_ix_for(&s, &owner, &owner)], &[&stranger]), 0, seeds);

    // The same with pull keys of their own.
    ok(pad.env.register(&stranger, &SoftPasskey::from_seed("a stranger's passkey")));
    fails_with(pad.env.send(&[close_sale_ix_for(&s, &owner, &s)], &[&stranger]), 0, seeds);

    // Another owner, with a token and pull keys of their own, can't close
    // this one either; their own sale is empty.
    let other = Keypair::new();
    let (_, result) = pad.env.create_token(&other.pubkey(), 32);
    ok(result);
    ok(pad.env.register(&other, &SoftPasskey::from_seed("another owner's passkey")));
    let o = other.pubkey();
    fails_with(pad.env.send(&[close_sale_ix_for(&o, &owner, &o)], &[&other]), 0, seeds);
    fails_bench(pad.env.send(&[close_sale_ix(&o)], &[&other]), 0, BenchError::EmptySale);

    // The owner's address without the owner's signature.
    let ix = unsigned(close_sale_ix(&owner), &owner);
    fails_with(pad.env.send(&[ix], &[]), 0, anchor_code(ErrorCode::AccountNotSigner));

    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.closed_at, 0);
    // The owner still can.
    ok(close(&mut pad));
}

#[test]
fn closing_needs_a_registered_pull_key() {
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    let owner = pad.owner.insecure_clone();
    let o = owner.pubkey();
    assert!(pad.env.pull_keys(&o).is_none());
    fails_with(close(&mut pad), 0, anchor_code(ErrorCode::AccountNotInitialized));
    assert_eq!(pad.state().phase, SalePhase::Open);

    // Someone else's pull keys aren't the owner's.
    let other = Keypair::new();
    ok(pad.env.register(&other, &SoftPasskey::from_seed("someone else's passkey")));
    let ix = close_sale_ix_for(&o, &o, &other.pubkey());
    fails_with(pad.env.send(&[ix], &[&owner]), 0, anchor_code(ErrorCode::ConstraintSeeds));

    // Lamports at the pull keys' address aren't keys.
    pad.env.send_lamports(&pull_keys_pda(&o), SOL / 100);
    fails_with(close(&mut pad), 0, anchor_code(ErrorCode::AccountOwnedByWrongProgram));
    assert_eq!(pad.state().phase, SalePhase::Open);

    // With a passkey registered, the close goes through.
    pad.register_pull_key();
    assert_eq!(pad.env.pull_keys(&o).unwrap().key_count, 1);
    ok(close(&mut pad));
    assert_eq!(pad.state().phase, SalePhase::Closed);
}

#[test]
fn an_empty_sale_can_t_close() {
    // Never any deposit.
    let mut pad = Launchpad::new();
    pad.register_pull_key();
    fails_bench(close(&mut pad), 0, BenchError::EmptySale);

    // Every depositor took their SOL back.
    let wallet = pad.deposit(SOL);
    ok(pad.withdraw(&wallet));
    assert_eq!(pad.state().presale_total, 0);
    assert_eq!(pad.state().depositors, 0);
    fails_bench(close(&mut pad), 0, BenchError::EmptySale);

    // SOL sent straight to the sale vault is no deposit.
    pad.env.send_lamports(&sale_vault_pda(&pad.mint), SOL);
    fails_bench(close(&mut pad), 0, BenchError::EmptySale);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.closed_at, 0);

    // The smallest deposit is enough.
    pad.deposit(MIN_DEPOSIT);
    ok(close(&mut pad));
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.presale_total, MIN_DEPOSIT);
}

#[test]
fn a_closed_or_live_sale_can_t_be_closed_again() {
    // Closed.
    let (mut pad, _) = closable(&[SOL]);
    ok(close(&mut pad));
    let closed_at = pad.state().closed_at;
    pad.env.advance(60);
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.closed_at, closed_at);

    // Live: never again, however long ago the close was.
    let (mut pad, _) = Launchpad::live(&[SOL]);
    pad.register_pull_key();
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
    pad.env.advance(2 * WEEK);
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
    assert_eq!(pad.state().phase, SalePhase::Live);
}

// ------------------------------------------------------------------ what a close freezes

#[test]
fn the_close_freezes_deposits_and_withdrawals() {
    let (mut pad, wallets) = closable(&[SOL, 2 * SOL]);
    ok(close(&mut pad));
    let closed = pad.state();
    let vault = sale_vault_pda(&pad.mint);
    let vault_before = pad.env.balance(&vault);
    // A second later, so a new approval is newer than a ticket's last one.
    pad.env.advance(1);

    // A depositor can't take their SOL back,
    fails_bench(pad.withdraw(&wallets[0]), 0, BenchError::SaleNotOpen);
    // can't add to it,
    fails_bench(pad.deposit_from(&wallets[1], SOL), 1, BenchError::SaleNotOpen);
    // and nobody new gets in.
    let late = newcomer(&mut pad);
    fails_bench(pad.deposit_from(&late, SOL), 1, BenchError::SaleNotOpen);

    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.closed_at, closed.closed_at);
    assert_eq!(state.presale_total, 3 * SOL);
    assert_eq!(state.depositors, 2);
    assert_eq!(pad.env.balance(&vault), vault_before);
    assert_eq!(pad.ticket(&wallets[0].pubkey()).unwrap().amount, SOL);
    assert_eq!(pad.ticket(&wallets[1].pubkey()).unwrap().amount, 2 * SOL);
    assert!(pad.ticket(&late.pubkey()).is_none());

    // Hours later it's the same: only the lapse, days away, would reopen it.
    pad.env.advance(6 * DAY);
    fails_bench(pad.withdraw(&wallets[1]), 0, BenchError::SaleNotOpen);
    fails_bench(pad.deposit_from(&late, SOL), 1, BenchError::SaleNotOpen);
    assert_eq!(pad.state().presale_total, 3 * SOL);
}

// ------------------------------------------------------------------ the lapse

#[test]
fn a_close_lapses_seven_days_later_and_a_withdrawal_reopens_the_sale() {
    let (mut pad, wallets) = closable(&[SOL, 2 * SOL]);
    ok(close(&mut pad));
    let closed_at = pad.state().closed_at;
    let reopened = SaleReopened { mint: pad.mint };

    // One second before the seven days are over: still frozen.
    pad.env.set_time(closed_at + WEEK - 1);
    fails_bench(pad.withdraw(&wallets[0]), 0, BenchError::SaleNotOpen);
    fails_bench(pad.deposit_from(&wallets[1], SOL), 1, BenchError::SaleNotOpen);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.closed_at, closed_at);
    assert!(!state.close_lapsed(closed_at + WEEK - 1));
    assert!(state.close_lapsed(closed_at + WEEK));

    // At seven days exactly the sale counts as open again: a depositor takes
    // their SOL back, which reopens it for everyone.
    pad.env.set_time(closed_at + WEEK);
    let wallet_before = pad.env.balance(&wallets[0].pubkey());
    let meta = ok(pad.withdraw(&wallets[0]));
    logged(&meta.logs, &reopened);
    assert_eq!(pad.env.balance(&wallets[0].pubkey()), wallet_before + SOL);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.closed_at, 0);
    assert_eq!(state.presale_total, 2 * SOL);
    assert_eq!(state.depositors, 1);

    // Open like any open sale; nothing reopens twice.
    let meta = ok(pad.deposit_from(&wallets[1], SOL));
    assert!(event_position(&meta.logs, &reopened).is_none());
    let late = newcomer(&mut pad);
    let meta = ok(pad.deposit_from(&late, SOL));
    assert!(event_position(&meta.logs, &reopened).is_none());
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.presale_total, 4 * SOL);
    assert_eq!(state.depositors, 2);
}

#[test]
fn a_deposit_reopens_a_lapsed_sale_too() {
    let (mut pad, wallets) = closable(&[SOL]);
    ok(close(&mut pad));
    let closed_at = pad.state().closed_at;

    // Not a second early, for someone new either.
    let late = newcomer(&mut pad);
    pad.env.set_time(closed_at + WEEK - 1);
    fails_bench(pad.deposit_from(&late, SOL), 1, BenchError::SaleNotOpen);
    assert!(pad.ticket(&late.pubkey()).is_none());

    // Long after the lapse, with nobody having touched the sale since.
    pad.env.set_time(closed_at + 30 * DAY);
    assert_eq!(pad.state().phase, SalePhase::Closed);
    let meta = ok(pad.deposit_from(&late, 2 * SOL));
    logged(&meta.logs, &SaleReopened { mint: pad.mint });
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.closed_at, 0);
    assert_eq!(state.presale_total, 3 * SOL);
    assert_eq!(state.depositors, 2);
    // The earlier depositor is free again as well.
    ok(pad.withdraw(&wallets[0]));
    assert_eq!(pad.state().presale_total, 2 * SOL);
}

#[test]
fn the_owner_can_close_again_after_a_lapse() {
    let (mut pad, wallets) = closable(&[SOL]);
    ok(close(&mut pad));
    let first = pad.state().closed_at;

    // Not while the first close still stands.
    pad.env.set_time(first + WEEK - 1);
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
    assert_eq!(pad.state().closed_at, first);

    // At seven days the close has lapsed, and the sale counts as open again,
    // but its owner can't close it for a day (decided 2026-11-13, step 10):
    // depositors get that day to withdraw.
    pad.env.set_time(first + WEEK);
    fails_bench(close(&mut pad), 0, BenchError::SaleJustReopened);
    pad.env.set_time(first + WEEK + DAY - 1);
    fails_bench(close(&mut pad), 0, BenchError::SaleJustReopened);
    assert_eq!(pad.state().closed_at, first);

    // A day after the lapse, closing again reopens the sale and closes it
    // anew, in this order, in one instruction.
    pad.env.set_time(first + WEEK + DAY);
    let meta = ok(close(&mut pad));
    let second = first + WEEK + DAY;
    let reopened = event_position(&meta.logs, &SaleReopened { mint: pad.mint }).expect("SaleReopened");
    let closed = event_position(
        &meta.logs,
        &SaleClosed {
            mint: pad.mint,
            owner: pad.owner.pubkey(),
            presale_total: SOL,
            depositors: 1,
            closed_at: second,
        },
    )
    .expect("SaleClosed");
    assert!(reopened < closed);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.closed_at, second);
    assert_eq!(state.reopened_at, first + WEEK);
    assert_eq!(state.presale_total, SOL);
    assert_eq!(state.depositors, 1);

    // The new close counts its own seven days,
    pad.env.set_time(second + WEEK - 1);
    fails_bench(pad.withdraw(&wallets[0]), 0, BenchError::SaleNotOpen);
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
    // and it launches.
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);
}

/// The day after a lapse counts from the lapse itself, not from whichever
/// transaction settles it: a withdrawal half a day later reopens the sale
/// with the lapse's time, and the owner can close at the day's end.
#[test]
fn depositors_get_a_day_from_the_lapse_to_withdraw() {
    let (mut pad, wallets) = closable(&[SOL, SOL]);
    ok(close(&mut pad));
    let closed_at = pad.state().closed_at;
    let lapse = closed_at + WEEK;

    pad.env.set_time(lapse + DAY / 2);
    ok(pad.withdraw(&wallets[0]));
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.reopened_at, lapse);
    assert_eq!(state.presale_total, SOL);

    fails_bench(close(&mut pad), 0, BenchError::SaleJustReopened);
    pad.env.set_time(lapse + DAY - 1);
    fails_bench(close(&mut pad), 0, BenchError::SaleJustReopened);
    pad.env.set_time(lapse + DAY);
    ok(close(&mut pad));
    assert_eq!(pad.state().phase, SalePhase::Closed);
}

#[test]
fn a_lapsed_sale_that_withdrawals_emptied_can_t_close() {
    let (mut pad, wallets) = closable(&[SOL, SOL]);
    ok(close(&mut pad));
    let closed_at = pad.state().closed_at;
    pad.env.set_time(closed_at + WEEK);
    for wallet in &wallets {
        ok(pad.withdraw(wallet));
    }
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.presale_total, 0);
    assert_eq!(state.depositors, 0);

    pad.env.set_time(closed_at + WEEK + DAY);
    fails_bench(close(&mut pad), 0, BenchError::EmptySale);
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.closed_at, 0);

    // With a deposit it closes again.
    pad.deposit(SOL);
    ok(close(&mut pad));
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Closed);
    assert_eq!(state.closed_at, closed_at + WEEK + DAY);
}

/// 0 in `closed_at` means "not closed", so a close never stores it, whatever
/// the clock says.
#[test]
fn the_close_time_is_never_zero() {
    for clock in [0, -5] {
        let (mut pad, _) = closable(&[SOL]);
        pad.env.set_time(clock);
        ok(close(&mut pad));
        let state = pad.state();
        assert_eq!(state.phase, SalePhase::Closed);
        assert_eq!(state.closed_at, 1);
        // A closed sale like any other: frozen, and lapsing seven days on.
        fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
        assert!(!state.close_lapsed(WEEK));
        assert!(state.close_lapsed(1 + WEEK));
    }
}

// ------------------------------------------------------------------ with the real settings

#[test]
fn the_settings_the_close_and_the_launch_work_together() {
    let mut pad = Launchpad::before_launches(7);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    let wallet = pad.deposit(SOL);
    pad.register_pull_key();

    // Launches aren't open: nothing is even set.
    fails_bench(close(&mut pad), 0, BenchError::LaunchesNotOpen);
    ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
    ok(pad.env.send(&[set_template_ix(&a, M0, SQRT_MIN_PRICE, FEE_STEP_BPS)], &[&admin]));
    fails_bench(close(&mut pad), 0, BenchError::LaunchesNotOpen);
    // Depositors come and go meanwhile.
    ok(pad.withdraw(&wallet));
    let wallet = pad.deposit(SOL);

    // Launches also need a treasury.
    fails_bench(pad.env.send(&[open_launches_ix(&a)], &[&admin]), 0, BenchError::TreasuryNotSet);
    pad.set_treasury();
    ok(pad.env.send(&[open_launches_ix(&a)], &[&admin]));
    let global = pad.env.global();
    assert!(global.launches_open);
    // The program computed the launch liquidity itself: the SDK's number.
    assert_eq!(global.launch_liquidity, LAUNCH_LIQUIDITY);

    ok(close(&mut pad));
    assert_eq!(pad.state().phase, SalePhase::Closed);
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);
    let bought = pad.token_amount(&pad.addresses().payout_vault);
    let expected = curve_tokens(SOL - presale_fee(SOL));
    assert!(bought.abs_diff(expected) <= 2, "bought {bought}, the curve gives {expected}");
    assert_eq!(pad.record().unwrap().tokens_bought, bought);

    // Live: the trusted sale is over for good.
    fails_bench(pad.withdraw(&wallet), 0, BenchError::SaleNotOpen);
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
}

/// A template the program accepts must launch: DAMM v2 takes the starting
/// price, the liquidity the program computed and the fee step, and the
/// presale buys along that template's curve, to the base unit. (Python's
/// numbers, as in `settings.rs`.)
#[test]
fn a_token_launches_on_whatever_template_the_program_accepted() {
    let templates: [(u64, u128, u32); 5] = [
        (1_000_000, 4_025_409_573_488_193, 5_216_110),            // 0.001 SOL
        (1_000_000_000, 127_294_627_672_696_395, 164_438),         // 1 SOL
        (M0, SQRT_MIN_PRICE, FEE_STEP_BPS),                        // 50 SOL
        (1_000_000_000_000, 4_025_409_573_488_193_887, 4_690),     // 1,000 SOL
        (97_000_000_000_000, 39_645_686_483_273_928_714, 3),       // 97,000 SOL
    ];
    for (number, (m0, sqrt_min_price, step)) in (1u32..).zip(templates) {
        let mut pad = Launchpad::before_launches(number);
        let admin = pad.env.admin.insecure_clone();
        let a = admin.pubkey();
        ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
        ok(pad.env.send(&[set_template_ix(&a, m0, sqrt_min_price, step)], &[&admin]));
        pad.set_treasury();
        ok(pad.env.send(&[open_launches_ix(&a)], &[&admin]));
        let presale = 2 * SOL;
        pad.deposit(presale);
        pad.register_pull_key();
        ok(close(&mut pad));
        let payer = pad.env.payer.insecure_clone();
        let sent = send_launch(&mut pad, &payer);
        assert_eq!(pad.state().phase, SalePhase::Live, "M0 {m0}");
        let a = pad.addresses();
        let bought = pad.token_amount(&a.payout_vault);
        let expected = curve_tokens_from(m0, sqrt_min_price, presale - presale_fee(presale));
        assert!(
            bought.abs_diff(expected) <= 2,
            "M0 {m0}: bought {bought}, the curve gives {expected}"
        );
        // The whole supply went into the position.
        let left = pad.token_amount(&token_vault_pda(&pad.mint));
        assert_eq!(pad.token_amount(&a.damm_token_a_vault), SUPPLY - left - bought, "M0 {m0}");
        println!(
            "M0 {m0} lamports: launched with {} compute units; bought {bought} (curve {expected}); {left} left in the vault",
            sent.compute_units
        );
    }
}
