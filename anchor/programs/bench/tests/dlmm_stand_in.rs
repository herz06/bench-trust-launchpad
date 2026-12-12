//! Bench's own checks of DLMM Pro (`docs/dlmm-pro.md`, section 2, item 5),
//! against a stand-in for DLMM Pro that breaks one rule at a time
//! (`programs/dlmm_stand_in`), loaded at DLMM Pro's address once a token's
//! pool exists. The real DLMM Pro never takes more than it was offered, ends
//! a pull's sale on the floor and leaves a pool alone in a fee claim (the
//! other tests run it); these show that Bench would refuse if an upgrade of
//! DLMM Pro did otherwise.
//!
//! What the stand-in does is a byte the test writes into the pool's padding
//! (`dlmm_stand_in::MODE_OFFSET`; the modes are that crate's constants).
//!
//! The second half needs no stand-in: a pool that no longer reads as the one
//! Bench created is refused before anything is called. The tests write the
//! pool's bytes, as only DLMM Pro could.
//!
//! The last part is a launch's first step, which reads back what DLMM Pro
//! created before it records anything. There the stand-in creates nothing:
//! the test has written the accounts the real DLMM Pro creates (taken from a
//! real first step on a copy of the world), one of them changed.

mod common;

use bench::{BenchError, Pulled};
use common::dlmm::*;
use common::launchpad::*;
use common::pulls::*;
use common::*;
// The crate by its full path: it also exports a module of its own name.
use ::dlmm_stand_in::{
    ADD_TAKES_WRAPPED_SOL, CANCEL_TAKES_A_TOKEN, CANCEL_TAKES_WRAPPED_SOL, CLAIM_APPROVES_A_DELEGATE,
    CLAIM_HANDS_THE_VAULT_AWAY, CLAIM_SETS_A_CLOSE_AUTHORITY, CLAIM_TAKES_A_TOKEN, FEES, GUARD_ADD_APPROVES_A_DELEGATE,
    GUARD_ADD_TAKES_A_TOKEN_MORE, HONEST, INIT_SQRT_PRICE_OFFSET, LAUNCH, LAUNCH_ADD_APPROVES_A_DELEGATE,
    LAUNCH_ADD_TAKES_NOTHING, LAUNCH_BUY_DOES_NOTHING, LAUNCH_BUY_PAYS_NOTHING, LAUNCH_BUY_TAKES_HALF,
    LAUNCH_MOVE_APPROVES_A_DELEGATE, LAUNCH_MOVE_ENDS_IN_THE_TICK_BELOW, LAUNCH_MOVE_LEAVES_THE_PRICE,
    LAUNCH_MOVE_OPENS_THE_POOL, LAUNCH_MOVE_TAKES_A_TOKEN, LAUNCH_MOVE_TAKES_WRAPPED_SOL,
    LAUNCH_REMOVAL_APPROVES_A_DELEGATE, LAUNCH_REMOVAL_LEAVES_THE_POOL, LAUNCH_REMOVAL_LEAVES_THE_POSITION,
    LAUNCH_REMOVAL_TAKES_A_TOKEN, LIQUIDITY_OFFSET, MODE_OFFSET, ORDER_GIVES_THE_PAYER_S_ACCOUNT_DATA,
    ORDER_KEEPS_A_LAMPORT_OF_THE_PAYER, ORDER_TAKES_A_LAMPORT_MORE,
    ORDER_TAKES_THE_PAYER_S_ACCOUNT, PAID_OUT, POSITION_LIQUIDITY_OFFSET, REFRESH_CHANGES_THE_LIQUIDITY,
    REFRESH_MOVES_THE_PRICE, REMOVAL_APPROVES_A_DELEGATE, REMOVAL_PAYS_NOTHING, REMOVAL_TAKES_A_TOKEN,
    SALE_ENDS_ABOVE_THE_FLOOR, SALE_ENDS_BELOW_THE_FLOOR, SALE_LEAVES_THE_PRICE, SALE_TAKES_A_TOKEN_MORE,
    SALE_TAKES_WRAPPED_SOL, SQRT_PRICE_OFFSET, TICK_CURRENT_ID_OFFSET,
};
use solana_sdk::{account::Account, pubkey::Pubkey, signature::Keypair, signer::Signer};

const SOL: u64 = LAMPORTS_PER_SOL;
/// What the test puts into Bench's token vault, for the stand-in to take and
/// for the pull to sell from.
const VAULT: u64 = 1_000_000;
/// The pull's instruction in its transaction (after the passkey check).
const PULL: u8 = 1;

/// Where DLMM Pro keeps what Bench reads of a pool beyond its prices
/// (`instructions/dlmm/layout.rs`).
const POOL_TOKEN_X_MINT: usize = 8;
const POOL_RESERVE_Y: usize = 104;
const POOL_EXTENSIONS: usize = 575;
const ACCESS_SWAP: usize = POOL_HEADER;
const ACCESS_ADD: usize = POOL_HEADER + 32;
const ACCESS_REMOVE: usize = POOL_HEADER + 64;
const ACCESS_SLOT_0: usize = POOL_HEADER + 96;
const ACCESS_SLOT_1: usize = POOL_HEADER + 112;
const ACCESS_TARGET_REACHED: usize = POOL_HEADER + 113;
/// A position's permanently locked and its vesting liquidity, in its array.
const POSITION_LOCKED: usize = POSITION_HEADER + 16;
const POSITION_VESTING: usize = POSITION_HEADER + 32;

/// A token live on DLMM Pro whose pool a trader bought from with 3 SOL: its
/// price is above the floor, and its SOL account holds what the stand-in
/// pays out.
fn bought() -> Launchpad {
    let (mut pad, _) = Launchpad::live(&[SOL]);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 3 * SOL);
    pad
}

/// Changes the token's pool, as only DLMM Pro could.
fn write_pool(pad: &mut Launchpad, change: impl FnOnce(&mut solana_sdk::account::Account)) {
    let pool = pad.dlmm_addresses().pool;
    let mut account = pad.env.svm.get_account(&pool).unwrap();
    change(&mut account);
    pad.env.svm.set_account(pool, account).unwrap();
}

fn set_token_amount(pad: &mut Launchpad, address: &Pubkey, amount: u64) {
    let mut account = pad.env.svm.get_account(address).unwrap();
    account.data[64..72].copy_from_slice(&amount.to_le_bytes());
    pad.env.svm.set_account(*address, account).unwrap();
}

/// Replaces DLMM Pro by the stand-in in `mode`.
fn load_stand_in(pad: &mut Launchpad, mode: u8) {
    pad.env.svm.add_program(DLMM_PRO, &dlmm_stand_in_bytes()).expect("load the stand-in");
    write_pool(pad, |pool| pool.data[MODE_OFFSET] = mode);
}

/// That token with DLMM Pro replaced by the stand-in in `mode`, and `VAULT`
/// tokens in Bench's vault.
fn stand_in(mode: u8) -> Launchpad {
    let mut pad = bought();
    load_stand_in(&mut pad, mode);
    let vault = token_vault_pda(&pad.mint);
    set_token_amount(&mut pad, &vault, VAULT);
    pad
}

/// A token whose launch's first step ran on the real DLMM Pro, with the
/// stand-in in `mode` in its place for the second.
fn stand_in_before_the_second_step(mode: u8) -> (Launchpad, Keypair) {
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    load_stand_in(&mut pad, mode);
    (pad, payer)
}

// ------------------------------------------------------------------ the pull

#[test]
fn a_stand_in_that_breaks_nothing_lets_the_pull_land() {
    // The stand-in is wired right: a DLMM Pro that pays the fees and the
    // removal, takes nothing and ends the sale on the floor is accepted.
    let mut pad = stand_in(HONEST);
    let liquidity = pad.dlmm_pool().0.liquidity;
    let out = pad.dlmm_pull();
    assert_eq!(out.bench_gained, FEES / 2);
    assert_eq!(out.owner_gained, PAID_OUT + FEES - FEES / 2);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), VAULT);
    let event = cpi_events::<Pulled>(&out.meta).remove(0);
    assert_eq!(event.fees_claimed, FEES);
    assert_eq!(event.tokens_sold, 0);
    assert_eq!(event.restart_liquidity, liquidity);
    assert_eq!(pad.record().unwrap().pulls, 1);
    assert_eq!(pad.dlmm_pool().0.sqrt_price, FLOOR_SQRT_PRICE);
}

#[test]
fn a_fee_claim_that_takes_a_token_is_refused() {
    let mut pad = stand_in(CLAIM_TAKES_A_TOKEN);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::DlmmTookTooMuch);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::DlmmTookTooMuch);
}

/// The first review's H012: DLMM Pro gets the token state's signature with
/// Bench's token vault writable. A call that approves a delegate on the
/// vault, sets its close authority or hands it to another holder moves no
/// balance, so the amount checks alone would pass it; the vault check after
/// every call refuses it, and the foothold reverts with the instruction.
#[test]
fn a_call_that_takes_a_foothold_on_the_vault_is_refused() {
    for mode in [CLAIM_APPROVES_A_DELEGATE, CLAIM_SETS_A_CLOSE_AUTHORITY, CLAIM_HANDS_THE_VAULT_AWAY] {
        let mut pad = stand_in(mode);
        let vault = token_vault_pda(&pad.mint);
        let before = pad.env.svm.get_account(&vault).unwrap();
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::VaultNotIntact);
        fails_bench(pad.try_dlmm_claim(), 0, BenchError::VaultNotIntact);
        // The permissionless collection too: anyone could otherwise make
        // Bench sign such a call on every live token.
        fails_bench(pad.try_dlmm_collect(), 0, BenchError::VaultNotIntact);
        assert_eq!(pad.env.svm.get_account(&vault).unwrap(), before, "mode {mode}");
    }
    let mut pad = stand_in(REMOVAL_APPROVES_A_DELEGATE);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::VaultNotIntact);
    let (mut pad, payer) = stand_in_before_the_second_step(LAUNCH_ADD_APPROVES_A_DELEGATE);
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::VaultNotIntact);
}

/// A vault that has a foothold already (no instruction leads there now) is
/// refused at every instruction's entry, before any call into DLMM Pro.
#[test]
fn a_vault_with_a_foothold_is_refused_at_entry() {
    // Delegate tag at 72, close-authority tag at 129, holder at 32.
    for (offset, value) in [(72usize, 1u8), (129, 1), (32, 7)] {
        let mut pad = stand_in(HONEST);
        let vault = token_vault_pda(&pad.mint);
        let mut account = pad.env.svm.get_account(&vault).unwrap();
        account.data[offset] = value;
        pad.env.svm.set_account(vault, account).unwrap();
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::VaultNotIntact);
        fails_bench(pad.try_dlmm_claim(), 0, BenchError::VaultNotIntact);
        fails_bench(pad.try_dlmm_collect(), 0, BenchError::VaultNotIntact);
    }
}

#[test]
fn a_removal_that_takes_a_token_is_refused() {
    let mut pad = stand_in(REMOVAL_TAKES_A_TOKEN);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
}

#[test]
fn a_removal_that_pays_less_than_the_order_needs_is_refused() {
    // Bench worked out that the position holds more than twice the order.
    let mut pad = stand_in(REMOVAL_PAYS_NOTHING);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::UnexpectedDlmmPool);
}

#[test]
fn an_order_that_takes_more_than_it_was_given_is_refused() {
    let mut pad = stand_in(ORDER_TAKES_A_LAMPORT_MORE);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
}

#[test]
fn an_order_that_does_more_to_its_payer_than_take_rent_is_refused() {
    // Whoever lends the order's rent signs DLMM Pro's `open_limit_order`:
    // the one wallet's signature that reaches DLMM Pro. With it a program
    // can move the wallet's lamports, make itself the owner of its account
    // (and empty it in a later transaction), or give it data, after which
    // it pays no fee again. Once the order is closed the account must be
    // what it was.
    for mode in [
        ORDER_KEEPS_A_LAMPORT_OF_THE_PAYER,
        ORDER_TAKES_THE_PAYER_S_ACCOUNT,
        ORDER_GIVES_THE_PAYER_S_ACCOUNT_DATA,
    ] {
        let mut pad = stand_in(mode);
        let payer = pad.env.payer.pubkey();
        let before = pad.env.svm.get_account(&payer).unwrap();
        eprintln!("mode {mode}");
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
        // Nothing of it happened: the transaction failed as a whole, and
        // the payer paid only its fee.
        let after = pad.env.svm.get_account(&payer).unwrap();
        assert_eq!((after.owner, after.data.len()), (before.owner, 0));
        assert!(before.lamports - after.lamports <= 20_000, "{}", before.lamports - after.lamports);
    }
}

#[test]
fn the_order_s_two_accounts_are_the_ones_dlmm_pro_derives_or_the_pull_is_refused() {
    // The token state signs the calls that take the temporary order's two
    // accounts, and it has authority over the payout vault too, which no
    // check after a call measures. The real DLMM Pro refuses any account
    // but the two it derives. The stand-in takes whatever it is handed, so
    // here it is Bench that refuses, before anything is called.
    for slot in ["the order's NFT account", "the order"] {
        let mut pad = stand_in(HONEST);
        let a = pad.dlmm_addresses();
        let (check, approval) = pad.pull_approval(&Opts::default());
        let owner = pad.owner.insecure_clone();
        let payer = pad.env.payer.insecure_clone();
        let mut ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
        let derived = if slot == "the order" { a.limit_order } else { a.order_nft_account };
        let named = ix.accounts.iter_mut().find(|meta| meta.pubkey == derived).unwrap();
        named.pubkey = a.payout_vault;
        let paid_out = pad.token_amount(&a.payout_vault);
        eprintln!("{slot}");
        fails_bench(
            send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]),
            PULL,
            BenchError::WrongDlmmAccount,
        );
        assert_eq!(pad.token_amount(&a.payout_vault), paid_out);
    }
}

#[test]
fn a_sale_that_takes_more_than_it_was_offered_is_refused() {
    let mut pad = stand_in(SALE_TAKES_A_TOKEN_MORE);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
}

#[test]
fn a_sale_that_takes_sol_is_refused() {
    let mut pad = stand_in(SALE_TAKES_WRAPPED_SOL);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
}

#[test]
fn a_pull_that_doesn_t_end_exactly_on_the_floor_is_refused() {
    for mode in [SALE_LEAVES_THE_PRICE, SALE_ENDS_ABOVE_THE_FLOOR, SALE_ENDS_BELOW_THE_FLOOR] {
        let mut pad = stand_in(mode);
        eprintln!("mode {mode}");
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmNotOnFloor);
    }
}

#[test]
fn a_cancelled_order_that_takes_anything_is_refused() {
    for mode in [CANCEL_TAKES_A_TOKEN, CANCEL_TAKES_WRAPPED_SOL] {
        let mut pad = stand_in(mode);
        eprintln!("mode {mode}");
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
    }
}

#[test]
fn an_add_that_takes_sol_is_refused() {
    let mut pad = stand_in(ADD_TAKES_WRAPPED_SOL);
    fails_bench(pad.try_dlmm_pull(), PULL, BenchError::DlmmTookTooMuch);
}

// ------------------------------------------------------------------ the fee claims

#[test]
fn a_stand_in_that_breaks_nothing_lets_the_claims_land() {
    let mut pad = stand_in(HONEST);
    let claimed = pad.dlmm_claim();
    assert_eq!(claimed.bench_gained, FEES / 2);
    assert_eq!(claimed.owner_gained, FEES - FEES / 2);
    let collected = pad.dlmm_collect();
    assert_eq!(collected.bench_gained, FEES / 2);
    assert_eq!(pad.waiting(), FEES - FEES / 2);
}

#[test]
fn a_fee_count_that_moves_the_pool_is_refused() {
    for mode in [REFRESH_MOVES_THE_PRICE, REFRESH_CHANGES_THE_LIQUIDITY] {
        let mut pad = stand_in(mode);
        eprintln!("mode {mode}");
        fails_bench(pad.try_dlmm_claim(), 0, BenchError::DlmmPoolMoved);
        fails_bench(pad.try_dlmm_collect(), 0, BenchError::DlmmPoolMoved);
        // A pull moves the pool itself, and checks where it ends: on the
        // floor, with nothing taken that wasn't offered.
        pad.dlmm_pull();
        assert_eq!(pad.dlmm_pool().0.sqrt_price, FLOOR_SQRT_PRICE);
    }
}

// ------------------------------------------------------------------ the launch's second step

#[test]
fn a_stand_in_that_takes_what_it_is_offered_lets_the_launch_land() {
    // The stand-in is wired right: it gives the guard back, takes the supply
    // it is offered and sells one base unit for the trusted sale.
    let (mut pad, payer) = stand_in_before_the_second_step(LAUNCH);
    ok(try_dlmm_launch(&mut pad, &payer));
    assert_eq!(pad.state().phase, bench::SalePhase::Live);
    let record = pad.record().unwrap();
    assert_eq!(record.amm, bench::AMM_DLMM_PRO);
    assert_eq!(record.tokens_bought, 1);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), 0);
}

#[test]
fn a_launch_whose_supply_isn_t_in_the_pool_is_refused() {
    // The guard comes back, but the add takes nothing: the supply is still
    // in Bench's vault.
    let (mut pad, payer) = stand_in_before_the_second_step(LAUNCH_ADD_TAKES_NOTHING);
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::SupplyNotInPool);
    assert_eq!(pad.state().phase, bench::SalePhase::Closed);
}

#[test]
fn a_removal_of_the_guard_that_cheats_is_refused() {
    for (mode, refusal) in [
        // It gives nothing back and takes a token from Bench's vault.
        (LAUNCH_REMOVAL_TAKES_A_TOKEN, BenchError::DlmmTookTooMuch),
        // It pays, but the position or the pool still counts the guard: the
        // supply would go in on top of liquidity Bench didn't put there.
        (LAUNCH_REMOVAL_LEAVES_THE_POSITION, BenchError::UnexpectedDlmmPool),
        (LAUNCH_REMOVAL_LEAVES_THE_POOL, BenchError::UnexpectedDlmmPool),
        // It leaves a foothold on Bench's vault.
        (LAUNCH_REMOVAL_APPROVES_A_DELEGATE, BenchError::VaultNotIntact),
    ] {
        let (mut pad, payer) = stand_in_before_the_second_step(mode);
        eprintln!("mode {mode}");
        fails_bench(try_dlmm_launch(&mut pad, &payer), 0, refusal);
        assert_eq!(pad.state().phase, bench::SalePhase::Closed);
        assert!(pad.record().is_none());
    }
}

/// Where a test leaves the pool before the second step, as only DLMM Pro
/// could: its price and the tick it counts the price in.
type Stands = (&'static str, u128, i32);
/// The three ways a pool can stand off its floor once the guard is out:
/// above it (someone bought from the guard), below it (someone moved the
/// price where the pool holds nothing), and on its price but counted in the
/// tick below, where a sale that ends exactly on the floor leaves a pool.
const OFF_THE_FLOOR: [Stands; 3] = [
    ("above the floor", FLOOR_SQRT_PRICE + 1_000, FLOOR_TICK),
    ("below the floor", FLOOR_SQRT_PRICE - 1_000, FLOOR_TICK - 1),
    ("on the floor's price, in the tick below", FLOOR_SQRT_PRICE, FLOOR_TICK - 1),
];

fn write_price(pad: &mut Launchpad, sqrt_price: u128, tick: i32) {
    write_pool(pad, |pool| {
        write_u128(pool, SQRT_PRICE_OFFSET, sqrt_price);
        pool.data[TICK_CURRENT_ID_OFFSET..TICK_CURRENT_ID_OFFSET + 4].copy_from_slice(&tick.to_le_bytes());
    });
}

#[test]
fn a_stand_in_that_moves_the_price_as_asked_lets_the_launch_land() {
    // The stand-in is wired right here too: from wherever the pool stands,
    // the launch moves its price onto the floor and into the floor's tick.
    for (what, sqrt_price, tick) in OFF_THE_FLOOR {
        let (mut pad, payer) = stand_in_before_the_second_step(LAUNCH);
        write_price(&mut pad, sqrt_price, tick);
        eprintln!("{what}");
        ok(try_dlmm_launch(&mut pad, &payer));
        assert_eq!(pad.state().phase, bench::SalePhase::Live);
        let (pool, _) = pad.dlmm_pool();
        assert_eq!((pool.sqrt_price, pool.tick_current_id), (FLOOR_SQRT_PRICE, FLOOR_TICK));
    }
}

#[test]
fn a_move_of_the_price_that_cheats_is_refused() {
    const ABOVE: Stands = OFF_THE_FLOOR[0];
    for (mode, stands, refusal) in [
        // The move down, which only a pool above its floor gets: it takes
        // the token it was offered, or leaves a foothold on Bench's vault.
        (LAUNCH_MOVE_TAKES_A_TOKEN, &[ABOVE][..], BenchError::DlmmTookTooMuch),
        (LAUNCH_MOVE_APPROVES_A_DELEGATE, &[ABOVE][..], BenchError::VaultNotIntact),
        // The move up, which every pool off its floor gets (after the move
        // down too: that one ends in the tick below): it takes the lamport
        // it was offered from the wrapped presale ...
        (LAUNCH_MOVE_TAKES_WRAPPED_SOL, &OFF_THE_FLOOR[..], BenchError::DlmmTookTooMuch),
        // ... or the price isn't the floor's afterwards, or it is but still
        // counted in the tick below, where the supply would be out of range.
        (LAUNCH_MOVE_LEAVES_THE_PRICE, &OFF_THE_FLOOR[..], BenchError::UnexpectedDlmmPool),
        (LAUNCH_MOVE_ENDS_IN_THE_TICK_BELOW, &OFF_THE_FLOOR[..], BenchError::UnexpectedDlmmPool),
        // Either one ends where it should, but opens the pool to everyone:
        // the supply would go into a pool that isn't Bench's alone.
        (LAUNCH_MOVE_OPENS_THE_POOL, &OFF_THE_FLOOR[..], BenchError::UnexpectedDlmmPool),
    ] {
        for (what, sqrt_price, tick) in stands.iter().copied() {
            let (mut pad, payer) = stand_in_before_the_second_step(mode);
            write_price(&mut pad, sqrt_price, tick);
            eprintln!("mode {mode}, {what}");
            fails_bench(try_dlmm_launch(&mut pad, &payer), 0, refusal);
            assert_eq!(pad.state().phase, bench::SalePhase::Closed);
            assert!(pad.record().is_none());
        }
        // A pool on its floor gets no move at all: there the same stand-in
        // has nothing to cheat in.
        let (mut pad, payer) = stand_in_before_the_second_step(mode);
        ok(try_dlmm_launch(&mut pad, &payer));
        assert_eq!(pad.state().phase, bench::SalePhase::Live);
    }
}

#[test]
fn a_launch_whose_buy_doesn_t_use_the_trusted_sale_is_refused() {
    for mode in [LAUNCH_BUY_DOES_NOTHING, LAUNCH_BUY_TAKES_HALF] {
        let (mut pad, payer) = stand_in_before_the_second_step(mode);
        eprintln!("mode {mode}");
        fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::PresaleNotFullyUsed);
    }
}

#[test]
fn a_launch_whose_buy_buys_nothing_is_refused() {
    let (mut pad, payer) = stand_in_before_the_second_step(LAUNCH_BUY_PAYS_NOTHING);
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::NothingBought);
    assert_eq!(pad.state().phase, bench::SalePhase::Closed);
}

// ------------------------------------------------------------------ a pool that reads otherwise

/// One way a pool can stop being the one Bench created.
type Change = (&'static str, fn(&mut solana_sdk::account::Account));

fn write_u128(account: &mut solana_sdk::account::Account, offset: usize, value: u128) {
    account.data[offset..offset + 16].copy_from_slice(&value.to_le_bytes());
}

/// DLMM Pro opened the pool to everyone, as it does once its range was bought
/// empty: the pull, the collection and the launch refuse it, while the
/// owner's claim calls nothing in DLMM Pro and pays only what waits
/// (`dlmm_pull.rs`, `an_opened_pool_pays_its_owner_what_waits_…`).
const OPENED: Change = ("the target was reached: the pool is open to all", |pool| {
    pool.data[ACCESS_TARGET_REACHED] = 1
});

/// What no pull, collection or launch accepts, nor a claim but for `OPENED`.
const NOT_BENCH_S_POOL: &[Change] = &[
    ("the starting price isn't the recorded floor", |pool| {
        write_u128(pool, INIT_SQRT_PRICE_OFFSET, FLOOR_SQRT_PRICE + 1)
    }),
    ("the token isn't this one", |pool| pool.data[POOL_TOKEN_X_MINT] ^= 1),
    ("the other side isn't wrapped SOL", |pool| pool.data[POOL_TOKEN_Y_MINT] ^= 1),
    ("the token account isn't the recorded one", |pool| pool.data[POOL_RESERVE_X] ^= 1),
    ("the SOL account isn't the recorded one", |pool| pool.data[POOL_RESERVE_Y] ^= 1),
    ("someone else may add liquidity", |pool| pool.data[ACCESS_ADD] ^= 1),
    ("someone else may remove liquidity", |pool| pool.data[ACCESS_REMOVE] ^= 1),
    ("someone is named for swaps", |pool| pool.data[ACCESS_SWAP] ^= 1),
    ("swaps aren't open from the start", |pool| pool.data[ACCESS_SLOT_0] = 1),
    ("everything is open from the start", |pool| pool.data[ACCESS_SLOT_1] = 0),
    OPENED,
    ("the pool has another extension", |pool| pool.data[POOL_EXTENSIONS] = 3),
    ("the pool has no extension", |pool| pool.data[POOL_EXTENSIONS] = 0),
    ("the pool is one byte longer", |pool| pool.data.push(0)),
    ("the pool is one byte shorter", |pool| {
        pool.data.pop();
    }),
    ("the pool isn't a pool", |pool| pool.data[0] ^= 1),
    ("the pool is another program's", |pool| pool.owner = Pubkey::new_from_array([7; 32])),
];

#[test]
fn a_live_pool_that_isn_t_what_bench_created_is_refused_before_anything_is_called() {
    for (what, change) in NOT_BENCH_S_POOL {
        let mut pad = bought();
        write_pool(&mut pad, change);
        eprintln!("{what}");
        // Nothing waits for the owner here, so a claim of an opened pool has
        // nothing to pay.
        let claim_refusal = if *what == OPENED.0 {
            BenchError::NothingToClaim
        } else {
            BenchError::UnexpectedDlmmPool
        };
        for (name, result, index, refusal) in [
            ("the pull", pad.try_dlmm_pull(), PULL, BenchError::UnexpectedDlmmPool),
            ("the claim", pad.try_dlmm_claim(), 0, claim_refusal),
            ("the collection", pad.try_dlmm_collect(), 0, BenchError::UnexpectedDlmmPool),
        ] {
            eprintln!("  {name}");
            fails_bench(result, index, refusal);
        }
        // Nothing was called: the wrapped-SOL account isn't there.
        assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
        assert_eq!(pad.record().unwrap().pulls, 0);
    }
}

#[test]
fn an_opened_pool_that_isn_t_otherwise_bench_s_is_refused_by_the_claim_too() {
    // The owner's claim of an opened pool pays what waits and calls nothing
    // in DLMM Pro, but only where the pool is otherwise the one Bench
    // created: opened and changed in any other way, it is refused as before.
    for (what, change) in NOT_BENCH_S_POOL {
        if *what == OPENED.0 {
            continue;
        }
        let mut pad = bought();
        write_pool(&mut pad, OPENED.1);
        write_pool(&mut pad, change);
        eprintln!("opened, and {what}");
        fails_bench(pad.try_dlmm_claim(), 0, BenchError::UnexpectedDlmmPool);
        assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    }
}

#[test]
fn a_price_below_the_floor_blocks_neither_a_pull_nor_a_claim() {
    // Nobody can bring a pool there today (`dlmm_outsiders.rs`). Should an
    // upgrade of DLMM Pro ever let someone: such a pool is treated like one
    // on its floor (decided 2026-11-20). The position holds no SOL there,
    // and where the price stands must never block the owner.
    let below = |pool: &mut Account| write_u128(pool, SQRT_PRICE_OFFSET, FLOOR_SQRT_PRICE - 1);

    // The owner's claim and Bench's collection land.
    let mut pad = bought();
    write_pool(&mut pad, below);
    let claimed = pad.dlmm_claim();
    assert!(claimed.owner_gained > 0 && claimed.bench_gained > 0);
    assert_eq!(pad.dlmm_pool().0.sqrt_price, FLOOR_SQRT_PRICE - 1);
    let mut pad = bought();
    write_pool(&mut pad, below);
    let collected = pad.dlmm_collect();
    assert!(collected.bench_gained > 0);

    // The pull lands: it pays the fees and what waits, takes nothing out of
    // the position, sells nothing, and leaves the price where it found it.
    let mut pad = bought();
    let liquidity = pad.dlmm_position().unlocked_liquidity;
    write_pool(&mut pad, below);
    let a = pad.dlmm_addresses();
    let pool_sol = pad.token_amount(&a.reserve_y);
    let out = pad.dlmm_pull();
    let event = cpi_events::<Pulled>(&out.meta).remove(0);
    assert!(event.fees_claimed > 0);
    assert_eq!(pool_sol - pad.token_amount(&a.reserve_y), event.fees_claimed);
    assert_eq!(out.owner_gained + out.bench_gained, event.fees_claimed);
    assert_eq!((event.tokens_sold, event.restart_liquidity), (0, 0));
    assert_eq!(pad.dlmm_pool().0.sqrt_price, FLOOR_SQRT_PRICE - 1);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, liquidity);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(pad.record().unwrap().pulls, 1);
}

#[test]
fn a_position_with_locked_or_vesting_liquidity_isn_t_pulled() {
    // Only the token state could lock or vest any, and the program never
    // does: a position that says otherwise isn't the one Bench reads.
    for offset in [POSITION_LOCKED, POSITION_VESTING] {
        let mut pad = bought();
        let position = pad.dlmm_addresses().position;
        let mut account = pad.env.svm.get_account(&position).unwrap();
        account.data[offset] = 1;
        pad.env.svm.set_account(position, account).unwrap();
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::UnexpectedDlmmPool);
    }
}

#[test]
fn a_position_that_isn_t_dlmm_pro_s_position_any_more_isn_t_pulled() {
    // The account is the one the token's record names; what it holds is
    // DLMM Pro's to write. If it stops being a position array of DLMM Pro's,
    // Bench doesn't read a liquidity out of it. (With the real DLMM Pro the
    // fee claim before would already fail; the stand-in lets the pull get
    // as far as Bench's own reading.)
    let changes: &[(&str, fn(&mut Account))] = &[
        ("another program's", |position| position.owner = Pubkey::new_from_array([7; 32])),
        ("not a position array", |position| position.data[0] ^= 1),
        ("no position in it", |position| position.data.truncate(POSITION_HEADER)),
    ];
    for (what, change) in changes.iter().copied() {
        let mut pad = stand_in(HONEST);
        let position = pad.dlmm_addresses().position;
        let mut account = pad.env.svm.get_account(&position).unwrap();
        change(&mut account);
        pad.env.svm.set_account(position, account).unwrap();
        eprintln!("{what}");
        fails_bench(pad.try_dlmm_pull(), PULL, BenchError::UnexpectedDlmmPool);
    }
}

/// Where its price stands and what it holds no longer stop a launch (the
/// second step takes the guard out and moves the price back, above); what
/// makes a pool no longer the token's does, before anything is called.
#[test]
fn a_pool_that_isn_t_the_one_the_first_step_made_doesn_t_launch() {
    for (what, change) in NOT_BENCH_S_POOL.iter() {
        let mut pad = Launchpad::new();
        pad.deposit(SOL);
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        send_dlmm_create_pool(&mut pad, &payer);
        write_pool(&mut pad, change);
        eprintln!("{what}");
        let failed = try_dlmm_launch(&mut pad, &payer);
        let logs = failed.as_ref().err().map(|failed| failed.meta.logs.join("\n")).unwrap_or_default();
        fails_bench(failed, 0, BenchError::UnexpectedDlmmPool);
        assert!(!logs.contains(&format!("Program {DLMM_PRO} invoke")), "{what}: DLMM Pro was called\n{logs}");
        assert_eq!(pad.state().phase, bench::SalePhase::Closed);
    }
}

// ------------------------------------------------------------------ the launch's first step

/// What a real first step left: the accounts DLMM Pro created, by the names
/// Bench's instruction gives them, and Bench's record of them.
struct Created {
    accounts: Vec<(&'static str, Pubkey, Account)>,
    record: Vec<u8>,
}

/// The first step on the real DLMM Pro, on a copy of the world.
fn real_first_step(pad: &mut Launchpad, payer: &Keypair) -> Created {
    let world = pad.env.svm.clone();
    send_dlmm_create_pool(pad, payer);
    let a = pad.dlmm_addresses();
    let accounts = [
        ("pool", a.pool),
        ("oracle", a.oracle),
        ("reserve_x", a.reserve_x),
        ("reserve_y", a.reserve_y),
        ("position", a.position),
        ("position_nft_mint", a.position_nft_mint),
        ("position_nft_account", a.position_nft_account),
        ("tick_array_lower", a.tick_array_lower),
        ("tick_array_upper", a.tick_array_upper),
    ]
    .into_iter()
    .map(|(name, address)| (name, address, pad.env.svm.get_account(&address).unwrap()))
    .collect();
    let record = pad.env.svm.get_account(&a.dlmm_pool).unwrap().data;
    pad.env.svm = world;
    Created { accounts, record }
}

/// A closed token's first step against the stand-in, which creates nothing,
/// in a world where DLMM Pro's accounts are already written: as the real
/// program creates them, but for `change` to the account named `which`.
fn first_step_reading(which: &str, change: fn(&mut Account)) -> (TxResult, Launchpad, Created) {
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    let created = real_first_step(&mut pad, &payer);
    pad.env.svm.add_program(DLMM_PRO, &dlmm_stand_in_bytes()).expect("load the stand-in");
    let mut changed = false;
    for (name, address, account) in &created.accounts {
        let mut account = account.clone();
        if *name == which {
            change(&mut account);
            changed = true;
        }
        pad.env.svm.set_account(*address, account).unwrap();
    }
    assert!(changed || which.is_empty(), "no account named {which}");
    let result = try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET);
    (result, pad, created)
}

#[test]
fn a_first_step_that_reads_back_what_the_real_dlmm_pro_creates_lands() {
    // The stand-in is wired right: with the accounts exactly as the real
    // program leaves them, the first step lands and records what it records
    // on the real program.
    let (result, pad, created) = first_step_reading("", |_| {});
    ok(result);
    let a = pad.dlmm_addresses();
    assert_eq!(pad.env.svm.get_account(&a.dlmm_pool).unwrap().data, created.record);
    assert_eq!(pad.state().phase, bench::SalePhase::Closed);
}

/// A pool's fields the first step reads back beyond those every instruction
/// checks (`NOT_BENCH_S_POOL`), and the tick of its floor.
const POOL_TOKEN_Y_MINT: usize = 40;
const POOL_RESERVE_X: usize = 72;
const POOL_CREATOR: usize = 136;
/// The base fee's mode and its data, and whether there is a dynamic fee
/// (`fee_config`; the outside audit's F-16).
const POOL_BASE_FEE_MODE: usize = 168;
const POOL_BASE_FEE_DATA: usize = 169;
const POOL_DYNAMIC_FEE_INITIALIZED: usize = 216;
/// The pool's partner (the first field of `pool_partner`), a partner's share
/// of Meteora's cut, and the pool's kind: static 0, of a dynamic config 1, a
/// launch pool 2.
const POOL_PARTNER: usize = 280;
const POOL_PARTNER_FEE_BPS: usize = 568;
const POOL_TYPE: usize = 570;
/// When the pool opens, and in what unit: slots 0, a timestamp 1.
const POOL_ACTIVATION_POINT: usize = 536;
const POOL_ACTIVATION_TYPE: usize = 573;
const POOL_TICK_SPACING: usize = 564;
const POOL_COLLECT_FEE_MODE: usize = 574;
const POOL_HAS_BITMAP_EXTENSION: usize = 576;
const ACCESS_TARGET: usize = POOL_HEADER + 120;
/// A tick's id inside its 160 bytes.
const TICK_ID: usize = 88;

#[test]
fn a_first_step_refuses_a_pool_that_isn_t_what_bench_asked_for() {
    let changes: &[(&str, fn(&mut Account))] = &[
        ("another token", |pool| pool.data[POOL_TOKEN_X_MINT] ^= 1),
        ("not against wrapped SOL", |pool| pool.data[POOL_TOKEN_Y_MINT] ^= 1),
        ("another token account", |pool| pool.data[POOL_RESERVE_X] ^= 1),
        ("another SOL account", |pool| pool.data[POOL_RESERVE_Y] ^= 1),
        ("another creator than the token state", |pool| pool.data[POOL_CREATOR] ^= 1),
        ("a launch pool, not a pool of Bench's config", |pool| pool.data[POOL_TYPE] = 2),
        ("a pool of a static config", |pool| pool.data[POOL_TYPE] = 0),
        ("another partner than the program's PDA", |pool| pool.data[POOL_PARTNER] ^= 1),
        ("no partner", |pool| pool.data[POOL_PARTNER..POOL_PARTNER + 32].fill(0)),
        ("a partner's share of Meteora's cut", |pool| pool.data[POOL_PARTNER_FEE_BPS] = 1),
        ("another base fee mode", |pool| pool.data[POOL_BASE_FEE_MODE] = 4),
        ("another fee schedule", |pool| pool.data[POOL_BASE_FEE_DATA] ^= 1),
        ("the fee schedule's last byte", |pool| pool.data[POOL_BASE_FEE_DATA + 30] ^= 1),
        ("a dynamic fee", |pool| pool.data[POOL_DYNAMIC_FEE_INITIALIZED] = 1),
        ("activation by slot", |pool| pool.data[POOL_ACTIVATION_TYPE] = 0),
        ("an activation after the first step", |pool| {
            pool.data[POOL_ACTIVATION_POINT..POOL_ACTIVATION_POINT + 8].copy_from_slice(&(i64::MAX as u64).to_le_bytes())
        }),
        ("an activation point no clock reaches", |pool| {
            pool.data[POOL_ACTIVATION_POINT..POOL_ACTIVATION_POINT + 8].copy_from_slice(&u64::MAX.to_le_bytes())
        }),
        ("a starting price that isn't the floor", |pool| write_u128(pool, INIT_SQRT_PRICE_OFFSET, FLOOR_SQRT_PRICE + 1)),
        ("a price that isn't the floor", |pool| write_u128(pool, SQRT_PRICE_OFFSET, FLOOR_SQRT_PRICE + 1)),
        // The guard's liquidity, to the digit, counted in the floor's tick.
        ("no liquidity: the guard isn't in the pool", |pool| write_u128(pool, LIQUIDITY_OFFSET, 0)),
        ("one more than the guard's liquidity", |pool| write_u128(pool, LIQUIDITY_OFFSET, GUARD_LIQUIDITY + 1)),
        ("one less than the guard's liquidity", |pool| write_u128(pool, LIQUIDITY_OFFSET, GUARD_LIQUIDITY - 1)),
        ("the price counted in the tick below the floor's", |pool| {
            pool.data[TICK_CURRENT_ID_OFFSET..TICK_CURRENT_ID_OFFSET + 4].copy_from_slice(&(FLOOR_TICK - 1).to_le_bytes())
        }),
        ("the price counted in the tick above the floor's", |pool| {
            pool.data[TICK_CURRENT_ID_OFFSET..TICK_CURRENT_ID_OFFSET + 4].copy_from_slice(&(FLOOR_TICK + 1).to_le_bytes())
        }),
        ("another tick spacing", |pool| pool.data[POOL_TICK_SPACING] ^= 1),
        ("fees in both tokens", |pool| pool.data[POOL_COLLECT_FEE_MODE] = 0),
        ("a bitmap extension from the start", |pool| pool.data[POOL_HAS_BITMAP_EXTENSION] = 1),
        ("another target", |pool| pool.data[ACCESS_TARGET] ^= 1),
        ("someone else may add liquidity", |pool| pool.data[ACCESS_ADD] ^= 1),
        ("someone else may remove liquidity", |pool| pool.data[ACCESS_REMOVE] ^= 1),
        ("someone is named for swaps", |pool| pool.data[ACCESS_SWAP] ^= 1),
        ("swaps aren't open from the start", |pool| pool.data[ACCESS_SLOT_0] = 1),
        ("everything is open from the start", |pool| pool.data[ACCESS_SLOT_1] = 0),
        ("the target counts as reached", |pool| pool.data[ACCESS_TARGET_REACHED] = 1),
        ("another extension", |pool| pool.data[POOL_EXTENSIONS] = 3),
        ("no extension", |pool| pool.data[POOL_EXTENSIONS] = 0),
        ("one byte longer", |pool| pool.data.push(0)),
        ("one byte shorter", |pool| {
            pool.data.pop();
        }),
        ("not a pool", |pool| pool.data[0] ^= 1),
        ("another program's", |pool| pool.owner = Pubkey::new_from_array([7; 32])),
    ];
    for (what, change) in changes.iter().copied() {
        eprintln!("{what}");
        let (result, pad, _) = first_step_reading("pool", change);
        fails_bench(result, 0, BenchError::UnexpectedDlmmPool);
        // Nothing was recorded.
        assert!(pad.dlmm_record().is_none());
    }
}

#[test]
fn a_first_step_refuses_a_position_tick_arrays_or_an_oracle_that_aren_t_the_pool_s() {
    // The floor's tick is the first of its array: its price, then its id.
    let changes: &[(&str, &str, fn(&mut Account), BenchError)] = &[
        ("the position is another pool's", "position", |a| a.data[8] ^= 1, BenchError::WrongDlmmAccount),
        ("the position has another NFT", "position", |a| a.data[40] ^= 1, BenchError::WrongDlmmAccount),
        ("the position isn't a position", "position", |a| a.data[0] ^= 1, BenchError::WrongDlmmAccount),
        ("the position is another program's", "position", |a| a.owner = Pubkey::new_from_array([7; 32]), BenchError::WrongDlmmAccount),
        ("the position is cut short", "position", |a| a.data.truncate(POSITION_HEADER - 1), BenchError::WrongDlmmAccount),
        ("the NFT is another's", "position_nft_account", |a| a.data[0] ^= 1, BenchError::WrongPositionNftAccount),
        ("the NFT is held for someone else", "position_nft_account", |a| a.data[32] ^= 1, BenchError::WrongPositionNftAccount),
        ("the NFT account is empty", "position_nft_account", |a| a.data[64] = 0, BenchError::WrongPositionNftAccount),
        ("the NFT account holds two", "position_nft_account", |a| a.data[64] = 2, BenchError::WrongPositionNftAccount),
        ("the NFT account isn't Token-2022's", "position_nft_account", |a| a.owner = TOKEN_PROGRAM_ID, BenchError::WrongPositionNftAccount),
        ("the NFT account is cut short", "position_nft_account", |a| a.data.truncate(71), BenchError::WrongPositionNftAccount),
        ("the floor's tick array is another pool's", "tick_array_lower", |a| a.data[8] ^= 1, BenchError::WrongDlmmAccount),
        ("the floor's tick array has another number", "tick_array_lower", |a| a.data[40] ^= 1, BenchError::WrongDlmmAccount),
        ("the floor's tick array isn't one", "tick_array_lower", |a| a.data[0] ^= 1, BenchError::WrongDlmmAccount),
        ("the floor's tick array is another program's", "tick_array_lower", |a| a.owner = Pubkey::new_from_array([7; 32]), BenchError::WrongDlmmAccount),
        ("the top's tick array is another pool's", "tick_array_upper", |a| a.data[8] ^= 1, BenchError::WrongDlmmAccount),
        ("the top's tick array has another number", "tick_array_upper", |a| a.data[40] ^= 1, BenchError::WrongDlmmAccount),
        ("the top's tick array isn't one", "tick_array_upper", |a| a.data[0] ^= 1, BenchError::WrongDlmmAccount),
        ("the oracle is another pool's", "oracle", |a| a.data[8] ^= 1, BenchError::WrongDlmmAccount),
        ("the oracle isn't one", "oracle", |a| a.data[0] ^= 1, BenchError::WrongDlmmAccount),
        ("the oracle is another program's", "oracle", |a| a.owner = Pubkey::new_from_array([7; 32]), BenchError::WrongDlmmAccount),
        // The price DLMM Pro keeps for the floor's tick isn't the one Bench
        // worked out, or the tick isn't there at all.
        ("the floor's tick has another price", "tick_array_lower", |a| a.data[TICK_ARRAY_HEADER] ^= 1, BenchError::UnexpectedDlmmPool),
        ("the floor's tick isn't in its array", "tick_array_lower", |a| a.data[TICK_ARRAY_HEADER + TICK_ID] ^= 1, BenchError::UnexpectedDlmmPool),
        ("the floor's tick array holds no tick", "tick_array_lower", |a| a.data.truncate(TICK_ARRAY_HEADER), BenchError::UnexpectedDlmmPool),
    ];
    for (what, which, change, error) in changes.iter().copied() {
        eprintln!("{what}");
        let (result, pad, _) = first_step_reading(which, change);
        fails_bench(result, 0, error);
        assert!(pad.dlmm_record().is_none());
    }
}

#[test]
fn a_first_step_refuses_a_guard_that_isn_t_in_the_position_or_took_more_than_offered() {
    // The position holds what the pool counts: the guard, none of it locked.
    let positions: &[(&str, fn(&mut Account))] = &[
        ("the position holds nothing", |a| write_u128(a, POSITION_LIQUIDITY_OFFSET, 0)),
        ("the position holds one less than the pool counts", |a| {
            write_u128(a, POSITION_LIQUIDITY_OFFSET, GUARD_LIQUIDITY - 1)
        }),
        ("the position holds one more than the pool counts", |a| {
            write_u128(a, POSITION_LIQUIDITY_OFFSET, GUARD_LIQUIDITY + 1)
        }),
        ("some of the position is locked for good", |a| write_u128(a, POSITION_LOCKED, 1)),
        ("some of the position is vesting", |a| write_u128(a, POSITION_VESTING, 1)),
    ];
    for (what, change) in positions.iter().copied() {
        eprintln!("{what}");
        let (result, pad, _) = first_step_reading("position", change);
        fails_bench(result, 0, BenchError::UnexpectedDlmmPool);
        assert!(pad.dlmm_record().is_none());
    }

    // The add itself: one token more than the guard it was offered, or a
    // foothold on Bench's vault. (The stand-in's mode is a byte of the
    // written pool.)
    let adds: &[(&str, fn(&mut Account), BenchError)] = &[
        (
            "the add takes a token more than the guard",
            |pool| pool.data[MODE_OFFSET] = GUARD_ADD_TAKES_A_TOKEN_MORE,
            BenchError::DlmmTookTooMuch,
        ),
        (
            "the add approves a delegate on the vault",
            |pool| pool.data[MODE_OFFSET] = GUARD_ADD_APPROVES_A_DELEGATE,
            BenchError::VaultNotIntact,
        ),
    ];
    for (what, change, refusal) in adds.iter().copied() {
        eprintln!("{what}");
        let (result, pad, _) = first_step_reading("pool", change);
        fails_bench(result, 0, refusal);
        assert!(pad.dlmm_record().is_none());
        assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);
    }
}

#[test]
fn the_floor_s_tick_is_the_first_of_its_array_as_the_test_above_takes_it() {
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    let (_, ticks) = read_ticks(&pad.env, &pad.dlmm_addresses().tick_array_lower);
    assert_eq!(ticks[0].tick_id, FLOOR_TICK);
    assert_eq!(ticks[0].sqrt_price, FLOOR_SQRT_PRICE);
}
