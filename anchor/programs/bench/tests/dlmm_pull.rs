//! The pull of a token on Meteora DLMM Pro (`docs/dlmm-pro.md`, section 2,
//! item 4; `docs/creator-withdrawal-model.md`, Requirement 2 and Pull and
//! restart), against the real program (the 0.2.0 build, see
//! `tests/fixtures/README.md`).
//!
//! What a pull moved is taken from the accounts (the owner's wallet, Bench's
//! fee account, the pool's own SOL account, the position as DLMM Pro stores
//! it), and what DLMM Pro did from its own events, so the tests check the
//! program against DLMM Pro and not against itself.

mod common;

use bench::math::U256;
use bench::{dlmm_pro, BenchError, ClientData, FeesClaimed, Pulled};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::stranger;
use common::pulls::*;
use common::*;
use litesvm::types::TransactionMetadata;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

const SOL: u64 = LAMPORTS_PER_SOL;
/// A version 1 transaction may be this large.
const MAX_V1_BYTES: usize = 4096;
/// A transaction may make this many calls, its own instructions included.
const MAX_TRACE: usize = 64;
/// Fee, in lamports, of a pull's transaction: Bench's payer, the owner and
/// the passkey check sign.
const PULL_FEE: u64 = 15_000;
/// A pull that only claims and pays makes this many calls.
const SHORT_PULL_TRACE: usize = 10;
/// Fee, in lamports, of a claim's transaction: Bench's payer and the owner
/// sign.
const CLAIM_FEE: u64 = 10_000;

/// A launched token. Its treasury is set, as launches require, and the
/// owner's wallet is empty, as most owners' are.
fn live(deposits: &[u64]) -> Launchpad {
    Launchpad::live(deposits).0
}

/// A live token whose trusted sale was `presale` and which a trader then
/// bought for `lamports`.
fn traded(presale: u64, lamports: u64) -> (Launchpad, Trader) {
    let mut pad = live(&[presale]);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, lamports);
    (pad, trader)
}

/// The SOL the program's position holds: what DLMM Pro pays for taking it
/// out, `liquidity * (price - floor) / 2^64`, rounded down (the SDK's
/// `getAmountsFromLiquidity`).
fn position_sol(pad: &Launchpad) -> u64 {
    let (pool, _) = pad.dlmm_pool();
    let liquidity = pad.dlmm_position().unlocked_liquidity;
    let product = U256::mul_u128(liquidity, pool.sqrt_price - FLOOR_SQRT_PRICE);
    assert_eq!(product.hi >> 64, 0);
    u64::try_from((product.hi << 64) | (product.lo >> 64)).unwrap()
}

/// The pull's event, which the program sends to itself.
#[track_caller]
fn pulled(meta: &TransactionMetadata) -> Pulled {
    let events = cpi_events::<Pulled>(meta);
    assert_eq!(events.len(), 1, "one Pulled event");
    events.into_iter().next().unwrap()
}

/// The token's supply, where it is: in the pool, in the vaults and with the
/// holders named.
#[track_caller]
fn assert_supply(pad: &Launchpad, holders: &[&Trader]) {
    let a = pad.dlmm_addresses();
    let held: u64 = holders.iter().map(|holder| pad.token_amount(&holder.tokens)).sum();
    let payout = if pad.exists(&a.payout_vault) { pad.token_amount(&a.payout_vault) } else { 0 };
    assert_eq!(
        pad.token_amount(&a.reserve_x) + pad.token_amount(&token_vault_pda(&pad.mint)) + payout + held,
        SUPPLY
    );
}

/// The pool stands on its floor with the program's position as its only
/// liquidity, and nothing of a pull is left behind.
#[track_caller]
fn assert_on_the_floor(pad: &Launchpad) {
    let a = pad.dlmm_addresses();
    let (pool, access) = pad.dlmm_pool();
    assert_eq!(pool.sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!(pool.tick_current_id, FLOOR_TICK);
    let position = pad.dlmm_position();
    assert!(position.unlocked_liquidity > 0);
    assert_eq!(pool.liquidity, position.unlocked_liquidity);
    assert_eq!((position.tick_lower, position.tick_upper), (FLOOR_TICK, TOP_TICK));
    // Still closed to everyone but the token state.
    assert_eq!(access.whitelisted_add_liquidity, token_state_pda(&pad.owner.pubkey()));
    assert_eq!(access.slots[1].1[0], 0);
    // The floor's tick holds the position and no order.
    let (_, lower) = read_ticks(&pad.env, &a.tick_array_lower);
    assert_eq!(lower.len(), 1);
    assert_eq!(lower[0].liquidity_gross, position.unlocked_liquidity);
    assert_eq!(lower[0].open_order_amount, 0);
    for (name, address) in a.future_of_a_pull(&pad.mint) {
        assert!(!pad.exists(&address), "{name} is left behind");
    }
    // The vault holds what the position's liquidity couldn't take: a few
    // base units.
    assert!(pad.token_amount(&token_vault_pda(&pad.mint)) <= 1_000);
}

// ------------------------------------------------------------------ the pull

#[test]
fn a_pull_pays_the_owner_everything_lands_on_the_floor_and_puts_the_tokens_back() {
    let (mut pad, trader) = traded(3 * SOL, 20 * SOL);
    let a = pad.dlmm_addresses();
    let owner = pad.owner.pubkey();
    let held = position_sol(&pad);
    let pool_sol = pad.token_amount(&a.reserve_y);
    let liquidity_before = pad.dlmm_position().unlocked_liquidity;
    assert_eq!(liquidity_before, DLMM_LIQUIDITY);
    assert_eq!(pool_sol, 23 * SOL);
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.waiting(), 0);
    let counter_before = pad.env.pull_keys(&owner).unwrap().counter;

    let out = pad.dlmm_pull();
    println!(
        "dlmm_withdraw_all: {} compute units, instruction trace {} of {MAX_TRACE}",
        out.meta.compute_units_consumed, out.trace
    );
    assert_on_the_floor(&pad);
    assert_supply(&pad, &[&trader]);

    // DLMM Pro's own account of it: the fees it paid, what it took out, and
    // the pull's sale into the pull's own order.
    let claims = cpi_events::<dlmm_pro::events::EvtClaimFee>(&out.meta);
    let removals = cpi_events::<dlmm_pro::events::EvtRemoveLiquidity>(&out.meta);
    let swaps = cpi_events::<dlmm_pro::events::EvtSwap>(&out.meta);
    assert_eq!((claims.len(), removals.len(), swaps.len()), (1, 1, 1));
    let fees = claims[0].amount_y;
    assert_eq!(claims[0].amount_x, 0);
    // 1.5% of everything bought so far, less Meteora's tenth.
    let all_fees = dlmm_presale_fee(3 * SOL) + dlmm_presale_fee(20 * SOL);
    let expected_fees = all_fees - all_fees / 10;
    assert!(fees <= expected_fees && fees + 2 >= expected_fees, "claimed {fees}, expected {expected_fees}");
    // The removal paid exactly what the position held.
    assert_eq!(removals[0].amount_y, held);
    assert_eq!(removals[0].liquidities, vec![liquidity_before]);
    let swap = &swaps[0];
    assert!(swap.swap_for_y);
    assert_eq!((swap.amount_in, swap.amount_left), (ORDER_SALE_TOKENS, 0));
    assert_eq!(swap.post_sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!(swap.post_tick_id, FLOOR_TICK);
    // Nothing but the order filled it.
    assert_eq!(swap.mm_fee, 0);

    // What the pull's own sale cost: Meteora's half of the fee on the order's
    // fill, and at most two lamports of rounding. Everything else that left
    // the pool reached the owner and Bench.
    let paid_out = out.owner_gained + out.bench_gained;
    let sale_cost = held + fees - paid_out;
    assert!(
        sale_cost >= swap.protocol_fee && sale_cost <= swap.protocol_fee + 2,
        "the sale cost {sale_cost}, Meteora's part of its fee is {}",
        swap.protocol_fee
    );
    assert!(sale_cost <= 3_752, "{sale_cost}");
    assert_eq!(pool_sol - pad.token_amount(&a.reserve_y), paid_out);

    // Half the fees each, the odd lamport to the owner; the event says what
    // the accounts say.
    let event = pulled(&out.meta);
    assert_eq!((event.mint, event.owner, event.pulls), (pad.mint, owner, 1));
    assert_eq!(event.fees_claimed, fees);
    assert_eq!(event.bench_fees, fees / 2);
    assert_eq!(out.bench_gained, fees / 2);
    assert_eq!(event.paid, out.owner_gained);
    assert_eq!(event.kept, 0);
    assert_eq!(event.tokens_sold, ORDER_SALE_TOKENS);
    assert_eq!(event.restart_liquidity, pad.dlmm_position().unlocked_liquidity);
    assert!(!event.restart_pending);
    // Not in the log, which a transaction of 50 calls loses the end of.
    assert_eq!(events(&out.meta.logs), 0);

    // The record counts the pull; no restart is owed.
    let record = pad.record().unwrap();
    assert_eq!((record.pulls, record.last_pull_at), (1, NOW));
    assert!(!record.restart_pending);
    assert_eq!(record.amm, bench::AMM_DLMM_PRO);

    // The SOL vault is back at its rent minimum, and Bench's payer paid the
    // fee only: the rent it lent to four accounts came back.
    assert_eq!(pad.waiting(), 0);
    assert_eq!(out.payer_spent, PULL_FEE);
    assert!(out.trace <= MAX_TRACE);

    // The approval is used up.
    assert_eq!(pad.env.pull_keys(&owner).unwrap().counter, counter_before + 1);
}

#[test]
fn a_second_pull_right_away_finds_the_floor_and_only_pays() {
    let (mut pad, trader) = traded(SOL, 4 * SOL);
    pad.dlmm_pull();
    let position = pad.dlmm_position();
    let a = pad.dlmm_addresses();
    let pool_sol = pad.token_amount(&a.reserve_y);

    // Nothing was traded since: nothing to take out, sell or put back.
    let again = pad.dlmm_pull();
    assert_eq!(again.trace, SHORT_PULL_TRACE);
    assert_eq!((again.owner_gained, again.bench_gained), (0, 0));
    assert_eq!(again.payer_spent, PULL_FEE);
    assert_eq!(pad.dlmm_position(), position);
    assert_eq!(pad.token_amount(&a.reserve_y), pool_sol);
    assert_on_the_floor(&pad);
    assert_supply(&pad, &[&trader]);
    let event = pulled(&again.meta);
    assert_eq!((event.pulls, event.paid, event.fees_claimed), (2, 0, 0));
    assert_eq!((event.tokens_sold, event.restart_liquidity), (0, 0));
    assert!(!event.restart_pending);
    assert!(cpi_events::<dlmm_pro::events::EvtSwap>(&again.meta).is_empty());
    assert_eq!(pad.record().unwrap().pulls, 2);
}

#[test]
fn the_token_trades_on_after_a_pull_and_every_later_pull_lands_on_the_floor() {
    let mut pad = live(&[SOL]);
    let trader = pad.trader();
    let mut pulls = 0;
    // From just above what the pull's order needs to a buy of a million SOL.
    for lamports in [3_000_000, SOL / 100, SOL, 100 * SOL, 10_000 * SOL, 1_000_000 * SOL] {
        let tokens = pad.dlmm_buy(&trader, lamports);
        assert!(tokens > 0);
        let held = position_sol(&pad);
        let a = pad.dlmm_addresses();
        let pool_sol = pad.token_amount(&a.reserve_y);
        let out = pad.dlmm_pull();
        pulls += 1;
        assert_on_the_floor(&pad);
        assert_supply(&pad, &[&trader]);
        let event = pulled(&out.meta);
        assert_eq!(event.pulls, pulls);
        assert!(!event.restart_pending);
        // The whole position came out and was paid, less the sale's cost.
        let paid_out = out.owner_gained + out.bench_gained;
        let cost = held + event.fees_claimed - paid_out;
        assert!(cost <= 3_752, "{lamports}: the sale cost {cost}");
        assert_eq!(pool_sol - pad.token_amount(&a.reserve_y), paid_out);
        assert_eq!(out.payer_spent, PULL_FEE);
        println!(
            "a buy of {lamports} lamports, then a pull: {} CU, {} calls, the owner got {}, the sale cost {cost}",
            out.meta.compute_units_consumed, out.trace, out.owner_gained
        );
        assert!(out.trace <= MAX_TRACE);

        // On the floor nobody can sell: there is no SOL in the pool to pay
        // for a sale. A buy brings it back.
        let result = pad.try_dlmm_sell(&trader, tokens.min(1_000_000));
        assert!(result.is_err(), "a sale on the floor landed");
    }
    assert_eq!(pad.record().unwrap().pulls, pulls);
}

/// From the smallest launch to a very large one, a pull right after the
/// launch pays out the trusted sale less the fee's other shares: what the
/// sale's buy left in the position, and the owner's half of the position's
/// part of its fee.
#[test]
fn every_size_of_launch_pulls_and_lands_on_the_floor() {
    for deposit in [MIN_DEPOSIT, SOL / 10, 50 * SOL, 10_000 * SOL] {
        let mut pad = live(&[deposit]);
        // The sale paid 1.5%, and the position holds the rest of it, a
        // lamport of rounding aside.
        let fee = dlmm_presale_fee(deposit);
        let held = position_sol(&pad);
        assert!(held <= deposit - fee && held + 1 >= deposit - fee, "deposit {deposit}: the position holds {held}");

        let out = pad.dlmm_pull();
        let event = pulled(&out.meta);
        // A tenth of the fee is Meteora's, and Bench gets half of the rest.
        let lp_fee = fee - fee / 10;
        assert!(event.fees_claimed <= lp_fee && event.fees_claimed + 2 >= lp_fee, "deposit {deposit}: {}", event.fees_claimed);
        assert_eq!(event.bench_fees, event.fees_claimed / 2, "deposit {deposit}");
        assert_eq!(out.bench_gained, event.bench_fees, "deposit {deposit}");
        assert_eq!((event.paid, event.kept), (out.owner_gained, pad.waiting()), "deposit {deposit}");
        assert!(!event.restart_pending, "deposit {deposit}");
        assert_eq!(out.payer_spent, PULL_FEE, "deposit {deposit}");
        let got = event.paid + event.kept;
        if held < 2 * ORDER_LAMPORTS {
            // The smallest sale's position holds less than twice the pull's
            // order: it stays where it is. The owner's half of the fees is
            // too little for their empty wallet and waits.
            assert_eq!(deposit, MIN_DEPOSIT);
            assert_eq!(position_sol(&pad), held);
            assert_eq!(event.tokens_sold, 0);
            assert_eq!((event.paid, got), (0, event.fees_claimed - event.bench_fees));
        } else {
            // The owner gets everything else, less what the pull's own sale cost.
            assert_on_the_floor(&pad);
            assert_eq!(event.tokens_sold, ORDER_SALE_TOKENS, "deposit {deposit}");
            assert_eq!(event.kept, 0, "deposit {deposit}");
            let expected = held + event.fees_claimed - event.bench_fees;
            assert!(got <= expected && got + 3_752 >= expected, "deposit {deposit}: the owner got {got} of {expected}");
        }
        println!(
            "pull after a {deposit}-lamport launch: {} compute units, {} calls, owner {got}, Bench {}",
            out.meta.compute_units_consumed, out.trace, event.bench_fees
        );
    }
}

#[test]
fn a_position_that_holds_less_than_twice_the_order_keeps_it_for_the_next_pull() {
    let (mut pad, trader) = traded(SOL, 2 * SOL);
    pad.dlmm_pull();
    let a = pad.dlmm_addresses();

    // A buy of 0.0019 SOL: after the fee the position holds less than twice
    // the order's 0.001 SOL.
    pad.dlmm_buy(&trader, 1_900_000);
    let held = position_sol(&pad);
    assert!(held > 0 && held < 2 * ORDER_LAMPORTS, "{held}");
    let (pool_before, _) = pad.dlmm_pool();
    let position = pad.dlmm_position();
    let pool_sol = pad.token_amount(&a.reserve_y);

    // The pull claims and pays the fees and leaves the position as it is.
    // (Three calls more than on the floor: there are fees to pay out.)
    let out = pad.dlmm_pull();
    assert_eq!(out.trace, SHORT_PULL_TRACE + 3);
    let event = pulled(&out.meta);
    assert!(event.fees_claimed > 0);
    assert_eq!((event.tokens_sold, event.restart_liquidity), (0, 0));
    assert_eq!(out.bench_gained, event.fees_claimed / 2);
    assert_eq!(out.owner_gained + pad.waiting(), event.fees_claimed - event.fees_claimed / 2);
    assert_eq!(pool_sol - pad.token_amount(&a.reserve_y), event.fees_claimed);
    let (pool, _) = pad.dlmm_pool();
    assert_eq!(pool.sqrt_price, pool_before.sqrt_price);
    assert_eq!(pool.liquidity, pool_before.liquidity);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, position.unlocked_liquidity);
    assert_eq!(position_sol(&pad), held);
    assert_eq!(out.payer_spent, PULL_FEE);
    assert!(cpi_events::<dlmm_pro::events::EvtRemoveLiquidity>(&out.meta).is_empty());

    // Once more is bought, the next pull takes it all, that SOL included.
    pad.dlmm_buy(&trader, SOL);
    let held = position_sol(&pad);
    let waiting = pad.waiting();
    let out = pad.dlmm_pull();
    assert_on_the_floor(&pad);
    let event = pulled(&out.meta);
    let cost = held + event.fees_claimed + waiting - out.owner_gained - out.bench_gained;
    assert!(cost <= 3_752, "{cost}");

    // The boundary: a position that holds a little more than twice the order
    // is pulled whole.
    pad.dlmm_buy(&trader, 2_100_000);
    assert!(position_sol(&pad) >= 2 * ORDER_LAMPORTS);
    let out = pad.dlmm_pull();
    assert_on_the_floor(&pad);
    assert_eq!(pulled(&out.meta).tokens_sold, ORDER_SALE_TOKENS);
}

#[test]
fn when_holders_own_all_but_a_few_base_units_a_pull_still_lands_and_the_pool_stays_empty() {
    // Buys far larger than any real one, each followed by a pull, leave the
    // pool with next to no tokens: after the last of these about 0.01 of a
    // token.
    let mut pad = live(&[SOL]);
    let trader = pad.trader();
    for lamports in [100 * SOL, 10_000 * SOL, 1_000_000 * SOL] {
        pad.dlmm_buy(&trader, lamports);
        pad.dlmm_pull();
        assert_on_the_floor(&pad);
    }
    let a = pad.dlmm_addresses();
    assert!(pad.token_amount(&a.reserve_x) < 100_000);

    // One more buy takes what is left, but for less than 15 base units:
    // too few to make any liquidity.
    pad.dlmm_buy(&trader, SOL / 3);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, pad.dlmm_pool().0.liquidity);
    let held = position_sol(&pad);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    // Everything came out and was paid; the order and the sale ran, and the
    // price is on the floor; the vault's few base units stayed where they
    // are, because DLMM Pro refuses to add nothing.
    assert!(held + event.fees_claimed - out.owner_gained - out.bench_gained <= 3_752);
    assert_eq!(event.restart_liquidity, 0);
    assert!(!event.restart_pending);
    let (pool, _) = pad.dlmm_pool();
    assert_eq!(pool.sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!(pool.liquidity, 0);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, 0);
    let vault = pad.token_amount(&token_vault_pda(&pad.mint));
    assert!(vault < 15, "{vault} base units in the vault");
    // What the pool's own token account still holds is what rounding left
    // there over all the trades and pulls: nobody's, and next to nothing.
    assert!(pad.token_amount(&a.reserve_x) < 1_000);
    assert_supply(&pad, &[&trader]);
    for (name, address) in a.future_of_a_pull(&pad.mint) {
        assert!(!pad.exists(&address), "{name} is left behind");
    }

    // The owner can still pull: there is nothing more to take.
    let again = pad.dlmm_pull();
    assert_eq!(again.trace, SHORT_PULL_TRACE);
    assert_eq!((again.owner_gained, again.bench_gained), (0, 0));
    assert_eq!(pad.record().unwrap().pulls, 5);
    // And nobody can trade in a pool that holds nothing.
    assert!(pad.try_dlmm_buy(&trader, SOL).is_err());
    assert!(pad.try_dlmm_sell(&trader, 1_000_000).is_err());
    assert_supply(&pad, &[&trader]);
}

#[test]
fn a_pull_puts_back_the_few_base_units_that_just_make_liquidity() {
    // Between too few tokens to make any liquidity (the test above) and an
    // ordinary pull: holders own all but a few dozen to a few hundred base
    // units, worth less than a lamport together. The pull's sale is then
    // half of those, for which the order pays nothing, and what goes back
    // makes a liquidity of 7, or of 1, the least there is. DLMM Pro takes
    // such a sale and such an add, and the price lands on the floor.
    for (third, last, sold, restart) in [(30_000 * SOL, 5_000_000, 106, 7), (50_000 * SOL, 9_000_000, 23, 1)] {
        let mut pad = live(&[SOL]);
        let trader = pad.trader();
        for lamports in [100 * SOL, 10_000 * SOL, third] {
            pad.dlmm_buy(&trader, lamports);
            pad.dlmm_pull();
            assert_on_the_floor(&pad);
        }
        pad.dlmm_buy(&trader, last);
        let held = position_sol(&pad);
        assert!(held >= 2 * ORDER_LAMPORTS);
        let out = pad.dlmm_pull();
        let event = pulled(&out.meta);
        // Half the vault, far less than the order could take.
        assert_eq!(event.tokens_sold, sold);
        // Everything came out and was paid. A sale that brings nothing pays
        // no fee, so this pull cost the owner nothing.
        assert_eq!(held + event.fees_claimed, out.owner_gained + out.bench_gained);
        assert_eq!(out.payer_spent, PULL_FEE);
        assert_eq!(event.restart_liquidity, restart);
        assert!(!event.restart_pending);
        assert_on_the_floor(&pad);
        assert_eq!(pad.dlmm_position().unlocked_liquidity, restart);
        // What the vault keeps is what the add had no use for.
        assert!(pad.token_amount(&token_vault_pda(&pad.mint)) < 15);
        assert_supply(&pad, &[&trader]);
        // The owner can pull again: there is nothing more to take.
        let again = pad.dlmm_pull();
        assert_eq!(again.trace, SHORT_PULL_TRACE);
        assert_eq!((again.owner_gained, again.bench_gained), (0, 0));
        eprintln!(
            "a pull that finds the floor: {} CU, {} calls",
            again.meta.compute_units_consumed, again.trace
        );
    }
}

/// A token whose holders own nearly everything: buys far larger than any
/// real one, each followed by the owner's pull.
fn nearly_sold_out(buys: &[u64]) -> (Launchpad, Trader) {
    let mut pad = live(&[SOL]);
    let trader = pad.trader();
    for lamports in buys {
        pad.dlmm_buy(&trader, *lamports);
        pad.dlmm_pull();
        assert_on_the_floor(&pad);
    }
    (pad, trader)
}

#[test]
fn with_no_vault_token_to_sell_a_pull_takes_everything_out_and_makes_no_order() {
    // The position holds 5 units of liquidity, about 73 base units of the
    // token, and the vault nothing.
    let (mut pad, trader) = nearly_sold_out(&[100 * SOL, 10_000 * SOL, 30_000 * SOL, 7_500_000]);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, 5);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), 0);
    // A buyer takes all of them, for most of what the whole range costs
    // (21.45 SOL): the position is SOL only, and the price is far up.
    pad.dlmm_buy(&trader, 21_400_000_000);
    let (before, _) = pad.dlmm_pool();
    assert!(before.sqrt_price < TOP_SQRT_PRICE && before.sqrt_price > TOP_SQRT_PRICE / 100 * 97);
    let held = position_sol(&pad);
    assert!(held > 21 * SOL);

    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    // Everything out and paid. With nothing to sell there is no order and no
    // sale, so nothing brings the price back and nothing goes back in.
    assert_eq!(held + event.fees_claimed, out.owner_gained + out.bench_gained);
    assert_eq!((event.tokens_sold, event.restart_liquidity, event.restart_pending), (0, 0, false));
    assert_eq!(out.payer_spent, PULL_FEE);
    assert!(out.trace < 30, "{} calls", out.trace);
    let (pool, _) = pad.dlmm_pool();
    assert_eq!((pool.sqrt_price, pool.liquidity), (before.sqrt_price, 0));
    assert_eq!(pad.dlmm_position().unlocked_liquidity, 0);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), 0);
    let a = pad.dlmm_addresses();
    for (name, address) in a.future_of_a_pull(&pad.mint) {
        assert!(!pad.exists(&address), "{name} is left behind");
    }
    assert_supply(&pad, &[&trader]);

    // The pool is empty from then on: the owner can still pull, there is
    // nothing more to take, and nobody can trade.
    let again = pad.dlmm_pull();
    assert_eq!(again.trace, SHORT_PULL_TRACE);
    assert_eq!((again.owner_gained, again.bench_gained), (0, 0));
    assert!(pad.try_dlmm_buy(&trader, SOL).is_err());
    assert!(pad.try_dlmm_sell(&trader, 10).is_err());
}

#[test]
fn a_pool_bought_empty_is_opened_by_dlmm_pro_and_refused_from_then_on() {
    // Decided 2026-11-20: left as it is (`docs/dlmm-pro.md`, section 2, item
    // 6). What keeps a Bench pool closed is DLMM Pro's access rule, and that
    // rule ends when a swap takes the price to its target, which sits at the
    // top of the range: someone has to buy the range empty, to the last
    // lamport. With the supply in it that takes more SOL than there is. Once
    // holders own all but a sliver it takes less: 4.36 SOL for the least a
    // position can hold, 13.7 million SOL for 46 tokens.
    let reached = |pad: &Launchpad| pad.dlmm_pool().1.slots[1].1[0];
    let cases: [(&[u64], u128, u64, u64); 2] = [
        (&[100 * SOL, 10_000 * SOL, 50_000 * SOL, 9_000_000], 1, 4_355_235_534, 80_087_622),
        (&[100 * SOL, 10_000 * SOL, 300 * SOL], 3_159_890, 13_709_842_743_745_072, 200_845_604_240_041),
    ];
    for (buys, liquidity, costs, fees) in cases {
        let (mut pad, trader) = nearly_sold_out(buys);
        assert_eq!(pad.dlmm_position().unlocked_liquidity, liquidity);
        assert_eq!(reached(&pad), 0);

        let spent = buy_the_range_empty(&mut pad, &trader);
        // The range is bought empty: the price is the top's, to the last
        // digit, and DLMM Pro has marked the target as reached.
        assert_eq!(spent, costs);
        let (pool, access) = pad.dlmm_pool();
        assert_eq!((pool.sqrt_price, pool.liquidity), (TOP_SQRT_PRICE, 0));
        assert_eq!(access.slots[1].1[0], 1);
        // The pool no longer reads as the one Bench created, closed to
        // everyone but the token state: the collection and the pull refuse
        // it. The owner's claim would pay what waits in the token's SOL
        // vault, and here nothing does (the next test has something waiting).
        fails_bench(pad.try_dlmm_collect(), 0, BenchError::UnexpectedDlmmPool);
        fails_bench(pad.try_dlmm_claim(), 0, BenchError::NothingToClaim);
        fails_bench(pad.try_dlmm_pull(), 1, BenchError::UnexpectedDlmmPool);

        // For good: the buyer sells everything back and has all but the
        // fees again, and the mark stays.
        let wsol_before = pad.token_amount(&trader.wsol);
        let mut left = pad.token_amount(&trader.tokens);
        let mut piece = left;
        while piece > 0 && left > 0 {
            match pad.try_dlmm_sell(&trader, piece.min(left)) {
                Ok(_) => left = pad.token_amount(&trader.tokens),
                Err(_) => piece /= 2,
            }
        }
        let back = pad.token_amount(&trader.wsol) - wsol_before;
        assert_eq!(spent - back, fees);
        assert_eq!(pad.dlmm_pool().0.sqrt_price, FLOOR_SQRT_PRICE);
        assert_eq!(reached(&pad), 1);
        fails_bench(pad.try_dlmm_collect(), 0, BenchError::UnexpectedDlmmPool);
        fails_bench(pad.try_dlmm_pull(), 1, BenchError::UnexpectedDlmmPool);
        assert_supply(&pad, &[&trader]);
    }
}

/// Buys `pad`'s range empty with `trader`'s SOL, which takes a buy that ends
/// exactly on the top's price: one that would go past it is refused whole,
/// and one that stops short leaves the pool closed. The largest pieces that
/// land, each a power of two so that any amount can be made up, down to two
/// lamports (one lamport is all fee). Returns what was spent.
fn buy_the_range_empty(pad: &mut Launchpad, trader: &Trader) -> u64 {
    let mut spent = 0u64;
    let mut piece = 1u64 << 54;
    while piece > 1 {
        let price = pad.dlmm_pool().0.sqrt_price;
        match pad.try_dlmm_buy(trader, piece) {
            Ok(_) => {
                spent += piece;
                if pad.dlmm_pool().0.sqrt_price == price {
                    piece /= 2;
                }
            }
            Err(_) => piece /= 2,
        }
    }
    spent
}

/// What an opened pool keeps for good isn't only the SOL of whoever bought it
/// empty (the outside audit's F-04, 2026-11-29; left as it is since
/// 2026-11-20: `docs/dlmm-pro.md`, section 2, item 6). That buyer sells
/// straight back and has all but the fees again. What stays in the position
/// is the SOL earlier buyers paid and the owner hadn't pulled yet, with the
/// fees nobody claimed: a twin pool pulled at that moment pays its owner
/// exactly that. Opening it cost the buyer about a hundred times as much.
#[test]
fn an_opened_pool_keeps_the_sol_its_owner_hadn_t_pulled() {
    // Two pulls from a pool sold almost out leave 46 tokens in the range,
    // which costs 13.7 million SOL. A holder then buys for 1,000 SOL.
    let bought_into = || {
        let (mut pad, holder) = nearly_sold_out(&[100 * SOL, 10_000 * SOL, 300 * SOL]);
        pad.dlmm_buy(&holder, 1_000 * SOL);
        (pad, holder)
    };

    // The twin: its owner pulls now, and is paid what the position holds.
    let (mut twin, _) = bought_into();
    let held = position_sol(&twin);
    assert!(held > 980 * SOL && held < 1_000 * SOL);
    let out = twin.dlmm_pull();
    let fees = pulled(&out.meta).fees_claimed;
    assert!(fees > 0);
    assert_eq!(out.owner_gained + out.bench_gained, held + fees);
    assert!(out.owner_gained >= held + fees / 2);

    // The pool itself: someone else buys the rest of the range empty, which
    // opens it, and sells everything straight back.
    let (mut pad, holder) = bought_into();
    assert_eq!(position_sol(&pad), held);
    let opener = pad.trader();
    let spent = buy_the_range_empty(&mut pad, &opener);
    assert_eq!(pad.dlmm_pool().1.slots[1].1[0], 1);
    let wsol_before = pad.token_amount(&opener.wsol);
    let mut left = pad.token_amount(&opener.tokens);
    let mut piece = left;
    while piece > 0 && left > 0 {
        match pad.try_dlmm_sell(&opener, piece.min(left)) {
            Ok(_) => left = pad.token_amount(&opener.tokens),
            Err(_) => piece /= 2,
        }
    }
    let back = pad.token_amount(&opener.wsol) - wsol_before;
    eprintln!(
        "opening a pool that holds {held} lamports: {spent} spent, {back} back, {left} base units unsold, the position holds {} afterwards",
        position_sol(&pad)
    );

    // The opener has all but the fees of both ways again (and what the
    // rounding of so thin a pool kept): under 2% of what the range cost,
    // which is still far more than the pool holds for its owner.
    let lost = spent - back;
    assert!(back < spent && lost < spent / 50);
    assert!(lost > held);
    // The mark stays, and the position holds at least what it held before
    // the pool was opened: the SOL the holder paid, which was the owner's to
    // pull (the little more is the opener's, left there by that rounding).
    assert_eq!(pad.dlmm_pool().1.slots[1].1[0], 1);
    let kept = position_sol(&pad);
    assert!(kept >= held && kept - held < lost);
    // No instruction of Bench's takes it out again: the pull and the
    // collection refuse the pool for good, and the owner's claim has nothing
    // that waited to pay.
    fails_bench(pad.try_dlmm_pull(), 1, BenchError::UnexpectedDlmmPool);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::UnexpectedDlmmPool);
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::NothingToClaim);
    assert_supply(&pad, &[&holder, &opener]);
}

#[test]
fn an_opened_pool_pays_its_owner_what_waits_and_calls_nothing_in_dlmm_pro() {
    // What waits for the owner in the token's SOL vault (their half of the
    // fees Bench collected, and any payout their wallet couldn't take) isn't
    // stuck once DLMM Pro opens the pool (part 10, before any audit): the
    // owner's claim pays it, claims nothing more and calls nothing in DLMM
    // Pro. Bench's collection and the pull still refuse the pool, for good.
    let (mut pad, trader) = nearly_sold_out(&[100 * SOL, 10_000 * SOL, 50_000 * SOL, 9_000_000]);
    // Bench collects the fees of those trades: the owner's half waits.
    pad.dlmm_buy(&trader, SOL);
    let collected = pad.dlmm_collect();
    let waiting = pad.waiting();
    assert!(waiting > 0);
    assert_eq!(waiting, collected.pool_paid - collected.bench_gained);
    buy_the_range_empty(&mut pad, &trader);
    assert_eq!(pad.dlmm_pool().1.slots[1].1[0], 1);

    let a = pad.dlmm_addresses();
    let accounts_before: Vec<_> = [a.pool, a.position, a.reserve_x, a.reserve_y]
        .iter()
        .map(|address| pad.env.svm.get_account(address).unwrap())
        .collect();
    let claimed = pad.dlmm_claim();

    // Exactly what waited, and nothing claimed: nothing for Bench either.
    assert_eq!(claimed.owner_gained, waiting);
    assert_eq!((claimed.bench_gained, claimed.pool_paid), (0, 0));
    assert_eq!(claimed.vault_after, pad.env.rent_exempt(0));
    let events = cpi_events::<FeesClaimed>(&claimed.meta);
    assert_eq!(events.len(), 1);
    let event = &events[0];
    assert_eq!((event.mint, event.owner), (pad.mint, pad.owner.pubkey()));
    assert_eq!((event.fees_claimed, event.bench_fees, event.paid), (0, 0, waiting));
    // Nothing in DLMM Pro was called: no call of it in the log, and the
    // pool, the position and its two token accounts are as they were.
    let dlmm = dlmm_pro::ID.to_string();
    assert!(!claimed.meta.logs.iter().any(|line| line.contains(&dlmm)));
    for (address, before) in [a.pool, a.position, a.reserve_x, a.reserve_y].iter().zip(&accounts_before) {
        assert_eq!(&pad.env.svm.get_account(address).unwrap(), before);
    }
    // The wrapped-SOL account came and went, and Bench's payer has its rent
    // back: it paid the fee only.
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(claimed.payer_spent, CLAIM_FEE);

    // Nothing waits now, so a second claim is refused; the collection and
    // the pull refuse the opened pool as before.
    fails_bench(pad.try_dlmm_claim(), 0, BenchError::NothingToClaim);
    fails_bench(pad.try_dlmm_collect(), 0, BenchError::UnexpectedDlmmPool);
    fails_bench(pad.try_dlmm_pull(), 1, BenchError::UnexpectedDlmmPool);
    assert_supply(&pad, &[&trader]);
}

#[test]
fn a_pull_pays_what_waits_for_the_owner_too() {
    let (mut pad, _) = traded(SOL, 5 * SOL);
    // Bench collects: the owner's half of those fees waits in the SOL vault.
    let collected = pad.dlmm_collect();
    let waiting = pad.waiting();
    assert!(waiting > 0);
    assert_eq!(waiting, collected.pool_paid - collected.bench_gained);
    let held = position_sol(&pad);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    assert_eq!(event.fees_claimed, 0);
    let cost = held + waiting - out.owner_gained;
    assert!(cost <= 3_752, "{cost}");
    assert_eq!(out.bench_gained, 0);
    assert_eq!(pad.waiting(), 0);
}

#[test]
fn a_payout_an_empty_wallet_can_t_take_waits_for_the_next_pull() {
    let (mut pad, trader) = traded(SOL, SOL);
    pad.dlmm_pull();
    // A buy so small that the pull only pays its fees: less than the rent
    // minimum an empty wallet has to end with.
    pad.set_owner_balance(0);
    pad.dlmm_buy(&trader, 1_000_000);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    assert_eq!((event.paid, out.owner_gained), (0, 0));
    assert!(event.kept > 0 && event.kept < pad.env.rent_exempt(0));
    assert_eq!(pad.waiting(), event.kept);

    // The next pull that brings enough pays it with the rest.
    pad.dlmm_buy(&trader, SOL);
    let waiting = pad.waiting();
    let held = position_sol(&pad);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    assert_eq!(event.kept, 0);
    let cost = held + event.fees_claimed + waiting - out.owner_gained - out.bench_gained;
    assert!(cost <= 3_752, "{cost}");
    assert_eq!(pad.waiting(), 0);
}

/// The audit's finding S003: one signature can make the owner's wallet
/// something another program, or a nonce's authority, takes SOL out of. The
/// pull then pays it nothing: the payout waits in the token's SOL vault,
/// Bench's share is paid as always, and a fee claim, which would pay that
/// wallet too, is refused.
#[test]
fn a_payout_to_a_wallet_that_isn_t_plain_stays_in_the_vault() {
    for how in NOT_PLAIN {
        let (mut pad, trader) = traded(SOL, SOL);
        let owner = pad.owner.insecure_clone();
        make_not_plain(&mut pad.env, &owner, how);
        let wallet = pad.env.svm.get_account(&owner.pubkey()).unwrap();
        let out = pad.dlmm_pull();
        let event = pulled(&out.meta);
        assert_eq!((event.paid, out.owner_gained), (0, 0), "{how:?}");
        assert!(event.kept > 0, "{how:?}");
        assert_eq!(pad.waiting(), event.kept, "{how:?}");
        assert_eq!(out.bench_gained, event.bench_fees, "{how:?}");
        assert_eq!(pad.env.svm.get_account(&owner.pubkey()).unwrap(), wallet, "{how:?}");

        pad.dlmm_buy(&trader, SOL / 10);
        let refused = match how {
            NotPlain::HandedAway => BenchError::OwnerNotSystemOwned,
            NotPlain::WithData | NotPlain::NonceAccount => BenchError::OwnerHasData,
        };
        fails_bench(pad.try_dlmm_claim(), 0, refused);
        assert_eq!(pad.waiting(), event.kept, "{how:?}");
        assert_eq!(pad.env.svm.get_account(&owner.pubkey()).unwrap(), wallet, "{how:?}");
    }
}

// ------------------------------------------------------------------ who may pull

#[test]
fn a_pull_needs_the_owner_s_wallet_and_their_passkey() {
    let (mut pad, _) = traded(SOL, SOL);
    let payer = pad.env.payer.insecure_clone();

    // With another wallet as "owner", the accounts don't belong together.
    let other = stranger(&mut pad);
    let (check, approval) = pad.pull_approval(&Opts::default());
    let mut ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    ix.accounts[1].pubkey = other.pubkey();
    fails_with(
        send_v1_signed(&mut pad, &payer, &[&other], &[check, ix]),
        1,
        anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds),
    );

    // The wallet alone, with a passkey that isn't registered.
    let unknown = SoftPasskey::from_seed("someone else's passkey");
    let owner = pad.owner.insecure_clone();
    let counter = pad.env.pull_keys(&owner.pubkey()).unwrap().counter;
    let (check, approval) = pad.pull_approval_at(&unknown, &pad.mint, counter, &Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]), 1, BenchError::UnknownPasskey);

    // No passkey check before it at all.
    let (_, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[ix]), 0, BenchError::MissingPasskeySignature);

    assert_eq!(pad.record().unwrap().pulls, 0);
}

#[test]
fn an_approval_works_once_and_only_for_this_pull() {
    let (mut pad, _) = traded(SOL, SOL);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let passkey = SoftPasskey::from_seed(OWNER_PASSKEY);
    let counter = pad.env.pull_keys(&owner.pubkey()).unwrap().counter;

    // The next pull's approval, and one for another token.
    let (check, approval) = pad.pull_approval_at(&passkey, &pad.mint, counter + 1, &Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]), 1, BenchError::WrongPasskeyChallenge);
    let (check, approval) = pad.pull_approval_at(&passkey, &Pubkey::new_unique(), counter, &Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]), 1, BenchError::WrongPasskeyChallenge);

    // Expired, valid for too long, without user verification, from another site.
    fails_bench(pad.try_dlmm_pull_with(&Opts { expires_in: -1, ..Opts::default() }), 1, BenchError::ApprovalExpired);
    fails_bench(pad.try_dlmm_pull_with(&Opts { expires_in: 301, ..Opts::default() }), 1, BenchError::ApprovalTooLong);
    fails_bench(pad.try_dlmm_pull_with(&Opts { flags: 0x01, ..Opts::default() }), 1, BenchError::PasskeyNotVerified);
    fails_bench(
        pad.try_dlmm_pull_with(&Opts { origin: "https://evil.example".into(), ..Opts::default() }),
        1,
        BenchError::WrongPasskeyChallenge,
    );
    // A format code that doesn't match what was signed.
    fails_bench(
        pad.try_dlmm_pull_with(&Opts { client_data: Some(ClientData::ChromeExtra), ..Opts::default() }),
        1,
        BenchError::WrongPasskeyChallenge,
    );

    // Two signatures in the check, or a high S (the precompile's refusal).
    fails_bench(pad.try_dlmm_pull_with(&Opts { count: 2, ..Opts::default() }), 1, BenchError::BadPasskeySignature);
    fails_at(pad.try_dlmm_pull_with(&Opts { high_s: true, ..Opts::default() }), 0);

    // The check must sit directly before the pull.
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    fails_bench(
        send_v1_signed(&mut pad, &payer, &[&owner], &[check, filler_ix(), ix]),
        2,
        BenchError::MissingPasskeySignature,
    );

    // A good one lands; the same approval again doesn't.
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval.clone());
    ok(send_v1_signed(&mut pad, &payer, &[&owner], &[check.clone(), ix]));
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]), 1, BenchError::WrongPasskeyChallenge);
    assert_eq!(pad.record().unwrap().pulls, 1);
}

/// A replacement of the owner's key (`start_pull_key_recovery`) takes over
/// the pull after 7 days, applied by the pull itself (`approve_pull` settles
/// first): until then the old key pulls and the replacement can't; from then
/// on the replacement pulls and the old key can't. Since 2026-11-28 this is
/// the only way an owner's new passkey becomes their pull key.
#[test]
fn a_replacement_takes_over_the_pull_after_seven_days() {
    let (mut pad, _) = traded(SOL, SOL);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let o = owner.pubkey();
    let old = SoftPasskey::from_seed(OWNER_PASSKEY);
    let new = SoftPasskey::from_seed("the owner's new phone's passkey");
    ok(pad.env.start_recovery(&owner, &new));
    let started = pad.env.now();
    let pull_by = |pad: &mut Launchpad, passkey: &SoftPasskey| {
        let counter = pad.env.pull_keys(&o).unwrap().counter;
        let (check, approval) = pad.pull_approval_at(passkey, &pad.mint, counter, &Opts::default());
        let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
        send_v1_signed(pad, &payer, &[&owner], &[check, ix])
    };

    // A second before: the replacement can't pull yet; the old key can.
    pad.env.set_time(started + RECOVERY_DELAY - 1);
    fails_bench(pull_by(&mut pad, &new), 1, BenchError::UnknownPasskey);
    ok(pull_by(&mut pad, &old));
    assert!(pad.env.pull_keys(&o).unwrap().recovery_pending());

    // At 7 days: the old key can't any more, and the replacement pulls.
    pad.env.set_time(started + RECOVERY_DELAY);
    fails_bench(pull_by(&mut pad, &old), 1, BenchError::UnknownPasskey);
    ok(pull_by(&mut pad, &new));
    let pull_keys = pad.env.pull_keys(&o).unwrap();
    assert_eq!(pull_keys.registered(), &[new.key()]);
    assert!(!pull_keys.recovery_pending());
    assert_eq!(pad.record().unwrap().pulls, 2);
}

#[test]
fn chrome_s_extra_member_is_accepted() {
    let (mut pad, _) = traded(SOL, SOL);
    ok(pad.try_dlmm_pull_with(&Opts { extra: CHROME_EXTRA_MEMBER.into(), ..Opts::default() }));
    assert_eq!(pad.record().unwrap().pulls, 1);
}

#[test]
fn a_pull_runs_only_at_the_top_of_a_transaction() {
    let (mut pad, _) = traded(SOL, SOL);
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    // Through another program the instruction before it isn't the owner's.
    fails_bench(
        send_v1_signed(&mut pad, &payer, &[&owner], &[check, through_cpi(&ix)]),
        1,
        BenchError::NotTopLevel,
    );
    assert_eq!(pad.record().unwrap().pulls, 0);
}

#[test]
fn the_owner_can_pay_for_their_own_pull() {
    // Since step 10 the owner's wallet pays a pull's fee. Bench's payer signs
    // only to lend rent, and ends with exactly what it had.
    let (mut pad, _) = traded(SOL, 3 * SOL);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    pad.set_owner_balance(SOL / 100);
    let payer_before = pad.env.balance(&payer.pubkey());
    let owner_before = pad.env.balance(&owner.pubkey());
    let held = position_sol(&pad);
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    let meta = ok(send_v1_signed(&mut pad, &owner, &[&payer], &[check, ix]));
    assert_eq!(pad.env.balance(&payer.pubkey()), payer_before);
    let event = pulled(&meta);
    assert_eq!(pad.env.balance(&owner.pubkey()), owner_before + event.paid - PULL_FEE);
    assert!(held + event.fees_claimed - event.paid - event.bench_fees <= 3_752);
    assert_on_the_floor(&pad);
}

/// The program doesn't ask who pays or who lends the rent: an owner pulls
/// with their wallet as both accounts and its one signature, without Bench.
#[test]
fn an_owner_can_pull_alone_with_their_wallet_as_both_accounts() {
    let (mut pad, _) = traded(SOL, 3 * SOL);
    let owner = pad.owner.insecure_clone();
    pad.set_owner_balance(SOL);
    let before = pad.env.balance(&owner.pubkey());
    let bench_payer_before = pad.env.balance(&pad.env.payer.pubkey());
    let held = position_sol(&pad);

    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&owner.pubkey(), approval);
    let meta = ok(send_v1_signed(&mut pad, &owner, &[], &[check, ix]));

    // One signature and the passkey check: 10,000 lamports, out of what the
    // pull paid them. Every lamport of rent they lent came back.
    let event = pulled(&meta);
    assert_eq!(event.kept, 0);
    assert_eq!(pad.env.balance(&owner.pubkey()), before + event.paid - 10_000);
    assert!(held + event.fees_claimed - event.paid - event.bench_fees <= 3_752);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer_before);
    assert_eq!(pad.record().unwrap().pulls, 1);
    assert_on_the_floor(&pad);
}

/// Bench's half goes to `["bench_fees"]` and nowhere else: the pull doesn't
/// take another account in its place.
#[test]
fn another_account_in_place_of_bench_s_fee_account_is_refused() {
    let (mut pad, _) = traded(SOL, SOL);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let someone = Keypair::new().pubkey();
    for target in [someone, owner.pubkey(), payer.pubkey()] {
        let (check, approval) = pad.pull_approval(&Opts::default());
        let mut ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
        let at = ix.accounts.iter().position(|meta| meta.pubkey == bench_fees_pda()).unwrap();
        ix.accounts[at].pubkey = target;
        fails_on_account(
            send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]),
            1,
            anchor_lang::error::ErrorCode::ConstraintSeeds,
            "bench_fees",
        );
    }
    assert_eq!(pad.record().unwrap().pulls, 0);
}

/// Without a treasury ever set, the account Bench's share collects in doesn't
/// exist. A share too small to create it goes to the owner instead of failing
/// the pull; a larger one creates it. Launches open only with a treasury, so
/// this is the state of a deployment that opened them earlier, as devnet did.
#[test]
fn a_pull_never_depends_on_bench_s_fee_account() {
    // A sale of 0.003 SOL: small, yet its position holds more than twice the
    // pull's order, so the pull takes it out. Bench's half of the fees is
    // 18,000 lamports.
    let (mut pad, _) = Launchpad::live_without_treasury(&[3 * MIN_DEPOSIT]);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
    let held = position_sol(&pad);
    assert!(held >= 2 * ORDER_LAMPORTS);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    assert_eq!(event.bench_fees, 0);
    assert_eq!(out.bench_gained, 0);
    assert!(event.fees_claimed > 0);
    assert_eq!(event.paid, out.owner_gained);
    // Everything the position held and all of its fees, less the sale's cost.
    assert!(held + event.fees_claimed - out.owner_gained <= 3_752);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
    assert_on_the_floor(&pad);

    // A launch whose fees are worth an account: it comes to exist.
    let (mut pad, _) = Launchpad::live_without_treasury(&[SOL]);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    assert_eq!(event.bench_fees, event.fees_claimed / 2);
    assert_eq!(pad.env.balance(&bench_fees_pda()), event.bench_fees);
}

#[test]
fn what_whoever_lends_a_pull_s_rent_has_to_hold() {
    // The owner pays the fee. Whoever stands as `payer` lends the rent of the
    // wrapped-SOL account and of the temporary order's three accounts (its
    // NFT's mint, the account that holds the NFT, the order itself), and
    // has all of it back when the instruction ends. Found by trying: the
    // least a lender can hold for the pull to land, on copies of the world.
    let (mut pad, _) = traded(SOL, 3 * SOL);
    let owner = pad.owner.insecure_clone();
    pad.set_owner_balance(SOL / 100);
    let lender = Keypair::new();
    let lands_with = |pad: &mut Launchpad, lamports: u64| -> bool {
        let world = pad.env.svm.clone();
        pad.env.svm.airdrop(&lender.pubkey(), lamports).unwrap();
        let (check, approval) = pad.pull_approval(&Opts::default());
        let ix = pad.dlmm_withdraw_all_ix(&lender.pubkey(), approval);
        let result = send_v1_signed(pad, &owner, &[&lender], &[check, ix]);
        let ended_with = pad.env.balance(&lender.pubkey());
        pad.env.svm = world;
        if result.is_ok() {
            assert_eq!(ended_with, lamports, "the lender has back what it lent");
        }
        result.is_ok()
    };
    let (mut low, mut high) = (0u64, SOL);
    assert!(lands_with(&mut pad, high));
    while low + 1 < high {
        let middle = low + (high - low) / 2;
        if lands_with(&mut pad, middle) {
            high = middle;
        } else {
            low = middle;
        }
    }
    println!("a pull's lender has to hold {high} lamports, and has them back afterwards");
    // The wrapped-SOL account's rent, and nearly five times as much for the
    // order's accounts: 0.0118 SOL in all (11,755,440 lamports when this was
    // written; DLMM Pro sizes the order's accounts).
    let wsol_rent = pad.env.rent_exempt(TOKEN_ACCOUNT_LEN);
    assert!(high > wsol_rent && high < SOL / 50, "{high}");
    // The dust path and a pull on the floor open no order: the wrapped-SOL
    // account's rent is all they borrow.
    pad.dlmm_pull();
    let (mut low, mut short) = (0u64, SOL);
    while low + 1 < short {
        let middle = low + (short - low) / 2;
        if lands_with(&mut pad, middle) {
            short = middle;
        } else {
            low = middle;
        }
    }
    println!("on the floor it has to hold {short} lamports");
    assert_eq!(short, wsol_rent);
}

#[test]
fn a_token_that_isn_t_live_or_isn_t_on_dlmm_pro_can_t_be_pulled_here() {
    // Closed, its pool created, not launched: there is no launch record.
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    fails_on_account(
        pad.try_dlmm_pull(),
        1,
        anchor_lang::error::ErrorCode::AccountNotInitialized,
        "launch_record",
    );

    // A token that launched on DAMM v2 (one of devnet's retired tokens) has
    // no DLMM Pro record: nothing for the pull to take its accounts from.
    let mut pad = live(&[SOL]);
    pad.retire_to_damm_v2(false);
    fails_on_account(
        pad.try_dlmm_pull(),
        1,
        anchor_lang::error::ErrorCode::AccountNotInitialized,
        "dlmm_pool",
    );

    // A token whose DLMM Pro pool was created, and which then launched on
    // DAMM v2 because the previous build's switch had moved back: it has a
    // DLMM Pro record, but its launch record names DAMM v2, and it can't be
    // pulled here (`retired_tokens.rs` holds that nothing moves).
    let mut pad = live(&[SOL]);
    pad.retire_to_damm_v2(true);
    fails_bench(pad.try_dlmm_pull(), 1, BenchError::WrongAmm);
    assert_eq!(pad.record().unwrap().pulls, 0);
}

// ------------------------------------------------------------------ what others can do to it

#[test]
fn a_bitmap_extension_someone_else_paid_for_changes_nothing() {
    let (mut pad, trader) = traded(SOL, 6 * SOL);
    let a = pad.dlmm_addresses();
    let someone = stranger(&mut pad);
    let create = Instruction {
        program_id: DLMM_PRO,
        accounts: anchor_lang::ToAccountMetas::to_account_metas(
            &dlmm_pro::client::accounts::InitializeTickBitmapExtension {
                pool: a.pool,
                pool_authority: DLMM_POOL_AUTHORITY,
                tick_array_bitmap_extension: a.bitmap_extension,
                funder: someone.pubkey(),
                system_program: SYSTEM_PROGRAM_ID,
            },
            None,
        ),
        data: anchor_lang::InstructionData::data(&dlmm_pro::client::args::InitializeTickBitmapExtension {}),
    };
    ok(common::payouts::send_v1(&mut pad, &someone, &[create]));
    assert_eq!(pad.dlmm_pool().0.is_bitmap_extension_initialized, 1);

    // Every call of the pull that takes it now names it.
    let held = position_sol(&pad);
    let out = pad.dlmm_pull();
    assert_on_the_floor(&pad);
    let event = pulled(&out.meta);
    assert!(held + event.fees_claimed - out.owner_gained - out.bench_gained <= 3_752);
    println!(
        "a pull with a bitmap extension: {} CU, {} calls",
        out.meta.compute_units_consumed, out.trace
    );
    assert!(out.trace <= MAX_TRACE);

    // And the claims, which don't take it, and trades, which do.
    pad.dlmm_buy(&trader, SOL);
    pad.dlmm_collect();
    pad.dlmm_buy(&trader, SOL);
    pad.dlmm_pull();
    assert_on_the_floor(&pad);
}

/// The pool and the position are the ones in the token's DLMM Pro record:
/// another token's can't be passed in.
#[test]
fn another_token_s_pool_or_position_is_refused() {
    let (mut pad, _) = traded(SOL, SOL);
    let (other, _) = pad.other_live_token(32, &[SOL]);
    let theirs = pad.as_token(&other, |pad| pad.dlmm_addresses());
    let a = pad.dlmm_addresses();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    for (mine, other) in [(a.pool, theirs.pool), (a.position, theirs.position)] {
        let (check, approval) = pad.pull_approval(&Opts::default());
        let mut ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
        let at = ix.accounts.iter().position(|meta| meta.pubkey == mine).unwrap();
        ix.accounts[at].pubkey = other;
        fails_bench(send_v1_signed(&mut pad, &payer, &[&owner], &[check, ix]), 1, BenchError::WrongDlmmAccount);
    }
    assert_eq!(pad.record().unwrap().pulls, 0);
}

/// Lamports someone sent beforehand to the accounts a pull pays through
/// change nothing for Bench's payer and can't block it: what the token's SOL
/// vault holds above its rent is the owner's, whoever sent it.
#[test]
fn lamports_sent_beforehand_can_t_block_a_pull() {
    let (mut pad, trader) = traded(SOL, 6 * SOL);
    let rent = pad.env.rent_exempt(0);
    let wsol = pull_wsol_pda(&pad.mint);
    let sale_vault = sale_vault_pda(&pad.mint);
    pad.env.send_lamports(&wsol, rent);
    pad.env.send_lamports(&sale_vault, 12_345);
    pad.env.send_lamports(&token_vault_pda(&pad.mint), 777);

    let held = position_sol(&pad);
    let out = pad.dlmm_pull();
    let event = pulled(&out.meta);
    assert_on_the_floor(&pad);
    assert!(!pad.exists(&wsol));
    assert_eq!(pad.env.balance(&sale_vault), rent);
    // The owner got what a pull pays, and the 12,345 lamports on top.
    assert_eq!(out.bench_gained, event.fees_claimed / 2);
    let cost = held + event.fees_claimed + 12_345 - out.owner_gained - out.bench_gained;
    assert!(cost <= 3_752, "{cost}");
    // Bench's payer is never out of pocket for it.
    assert!(out.payer_spent <= PULL_FEE, "payer spent {}", out.payer_spent);

    // A much larger gift than the wrapped-SOL account's rent ends up with the owner.
    pad.dlmm_buy(&trader, SOL);
    pad.env.send_lamports(&wsol, 5 * SOL);
    let out = pad.dlmm_pull();
    assert!(out.owner_gained > 5 * SOL);
    assert!(out.payer_spent <= PULL_FEE);
    assert_on_the_floor(&pad);
}

#[test]
fn lamports_sent_to_the_addresses_a_pull_creates_can_t_block_it() {
    // More than each account's rent, and the least an address can be sent.
    for sent in [SOL / 5, 890_880] {
        let (mut pad, _) = traded(SOL, 6 * SOL);
        let a = pad.dlmm_addresses();
        for (_, address) in a.future_of_a_pull(&pad.mint) {
            pad.env.send_lamports(&address, sent);
        }
        let held = position_sol(&pad);
        let payer = pad.env.payer.pubkey();
        let payer_before = pad.env.balance(&payer);
        let out = pad.dlmm_pull();
        assert_on_the_floor(&pad);
        println!(
            "every address of a pull funded with {sent} lamports: {} CU, {} of {MAX_TRACE} calls",
            out.meta.compute_units_consumed, out.trace
        );
        assert!(out.trace <= MAX_TRACE);
        // The pull paid what it pays without them, and what was sent to the
        // wrapped-SOL account on top: that account's whole balance is
        // unwrapped for the owner. Bench's payer never ends with less than
        // the fee would leave it.
        let event = pulled(&out.meta);
        let paid_out = out.owner_gained + out.bench_gained;
        assert!(paid_out + 3_752 >= held + event.fees_claimed, "{paid_out}");
        assert!(pad.env.balance(&payer) + PULL_FEE >= payer_before);
    }
}

// ------------------------------------------------------------------ limits

#[test]
fn the_pull_fits_one_transaction() {
    let (mut pad, _) = traded(10 * SOL, 50 * SOL);
    let payer = pad.env.payer.pubkey();
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.dlmm_withdraw_all_ix(&payer, approval);
    let accounts = ix.accounts.len();
    // Paid by the owner, signed by Bench's payer and the passkey check.
    let size = v1_size(&pad.owner.pubkey(), &[check, ix]);
    let out = pad.dlmm_pull();
    println!(
        "the pull: {accounts} accounts, {size} of {MAX_V1_BYTES} bytes as a version 1 transaction, {} CU, {} of {MAX_TRACE} calls",
        out.meta.compute_units_consumed, out.trace
    );
    assert!(size <= MAX_V1_BYTES);
    assert!(out.trace <= MAX_TRACE);
    assert!(out.meta.compute_units_consumed < 400_000, "{} CU", out.meta.compute_units_consumed);
}

/// A live token in a world whose DLMM Pro template names `order` lamports
/// for a pull's temporary order.
fn live_with_order(order: u64, deposits: &[u64]) -> Launchpad {
    let mut pad = Launchpad::before_launches(31);
    let admin = pad.env.admin.pubkey();
    pad.open_launches_with(dlmm_template_100_ix(&admin, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, order));
    for amount in deposits {
        pad.deposit(*amount);
    }
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    pad
}

#[test]
fn a_pull_lands_on_the_floor_with_every_size_of_order() {
    // The order's size is the template's: from one lamport to the most the
    // program takes (0.01 SOL). A pull's own sale fills half its order, and
    // Meteora keeps half the fee on that fill: 0.375% of the order.
    println!("order (lamports) | the pull's sale (base units) | what the sale costs the owner | compute units");
    for order in [1u64, 2, 10, 100, 1_000, 10_000, 100_000, 1_000_000, bench::MAX_DLMM_ORDER_LAMPORTS] {
        let mut pad = live_with_order(order, &[SOL]);
        let sale = pad.dlmm_record().unwrap().order_sale_tokens;
        let most = order * 375 / 100_000 + 2;
        let trader = pad.trader();
        let mut costs = Vec::new();
        let mut compute = Vec::new();
        // A normal position, then one of 0.000985 SOL (a pull leaves it
        // alone if it holds less than twice the order), then a large one.
        for lamports in [3 * SOL, SOL / 1000, 40 * SOL] {
            pad.dlmm_buy(&trader, lamports);
            let held = position_sol(&pad);
            let price = pad.dlmm_pool().0.sqrt_price;
            let out = pad.dlmm_pull();
            let event = pulled(&out.meta);
            let paid = out.owner_gained + out.bench_gained;
            if held >= 2 * order {
                assert_on_the_floor(&pad);
                assert_eq!(event.tokens_sold, sale, "order {order}");
                let cost = held + event.fees_claimed - paid;
                assert!(cost <= most, "order {order}: the sale cost {cost}");
                costs.push(cost);
                compute.push(out.meta.compute_units_consumed);
            } else {
                // The dust stays, with the price where it was.
                assert_eq!(pad.dlmm_pool().0.sqrt_price, price, "order {order}");
                assert_eq!(event.tokens_sold, 0);
                assert_eq!(paid, event.fees_claimed);
            }
            assert_eq!(out.payer_spent, PULL_FEE);
        }
        println!("{order} | {sale} | {costs:?} | {compute:?}");
    }
}
