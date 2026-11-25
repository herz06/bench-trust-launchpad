//! Bench's template on Meteora DLMM Pro (`docs/dlmm-pro.md`, section 2,
//! item 1): `set_dlmm_template`, the one instruction that sets it, on DLMM
//! Pro's price grid. There is no config to set: Bench's pools are launch
//! pools. The starting market cap's own checks, with Python's numbers, and
//! the two switches are in `settings.rs`.
//!
//! The template's expected values are Meteora's SDK's
//! (`fixtures/dlmm_math.vectors.json`).

mod common;

use bench::{BenchError, DlmmTemplateSet};
use common::dlmm::*;
use common::launchpad::*;
use common::*;
use serde_json::Value;
use solana_sdk::signature::{Keypair, Signer};

/// The size of the DLMM Pro settings account.
const SETTINGS_LEN: usize = 143;
/// `MAX_DLMM_ORDER_LAMPORTS`: the most a pull's temporary order may be.
const MAX_ORDER: u64 = 10_000_000;

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/dlmm_math.vectors.json")).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

/// A world at go-live with DLMM Pro loaded: no template yet, so launches
/// can't be open.
fn world() -> (Launchpad, Keypair) {
    let mut pad = Launchpad::before_launches(31);
    load_dlmm_program(&mut pad.env);
    let admin = pad.env.admin.insecure_clone();
    (pad, admin)
}

// ------------------------------------------------------------------ the harness

#[test]
fn the_tests_template_is_the_sdk_s() {
    let v = vectors();
    let planned = v["templates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["note"] == "planned: 100 SOL at tick spacing 32")
        .expect("the planned template");
    assert_eq!(text(&planned["startingMarketCap"]), M0_100.to_string());
    assert_eq!(planned["tickSpacing"], u64::from(TICK_SPACING));
    assert_eq!(text(&planned["exactSqrtPrice"]), STARTING_SQRT_PRICE_100.to_string());
    assert_eq!(planned["floorTick"], i64::from(FLOOR_TICK));
    assert_eq!(text(&planned["floorSqrtPrice"]), FLOOR_SQRT_PRICE.to_string());
    assert_eq!(planned["topTick"], i64::from(TOP_TICK));
    assert_eq!(text(&planned["topSqrtPrice"]), TOP_SQRT_PRICE.to_string());
    assert_eq!(text(&planned["snappedStartingMarketCap"]), DLMM_M0.to_string());
    assert_eq!(text(&planned["targetIncreaseBps"]), TARGET_BPS.to_string());
    assert_eq!(planned["feeSqrtPriceStepBps"], u64::from(DLMM_FEE_STEP));
    assert_eq!(text(&planned["launchLiquidity"]), DLMM_LIQUIDITY.to_string());
    assert_eq!(planned["floorTickArrayIndex"], i64::from(FLOOR_ARRAY));
    assert_eq!(planned["topTickArrayIndex"], i64::from(TOP_ARRAY));
    // The fee step is the floor's, worked out from the market cap on the
    // grid; M0's own would be one more.
    assert_eq!(fee_step_for(DLMM_M0), DLMM_FEE_STEP);
    assert_eq!(fee_step_for(M0_100), FEE_STEP_100);

    // The pull's temporary order in the tests, and half of what it takes.
    let order = v["orderCapacities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["tickSpacing"] == u64::from(TICK_SPACING) && text(&o["orderLamports"]) == ORDER_LAMPORTS.to_string())
        .expect("the tests' order");
    assert_eq!(text(&order["halfCapacity"]), ORDER_SALE_TOKENS.to_string());
}

// ------------------------------------------------------------------ the template

#[test]
fn the_admin_sets_the_template_and_the_program_works_out_the_rest() {
    let (mut pad, admin) = world();
    // The template's first setting creates the settings account.
    let meta = ok(pad.env.send(&[planned_dlmm_template_ix(&admin.pubkey())], &[&admin]));
    logged(
        &meta.logs,
        &DlmmTemplateSet {
            starting_market_cap: M0_100,
            tick_spacing: TICK_SPACING,
            floor_tick: FLOOR_TICK,
            top_tick: TOP_TICK,
            floor_sqrt_price: FLOOR_SQRT_PRICE,
            target_increase_bps: TARGET_BPS,
            fee_sqrt_price_step_bps: DLMM_FEE_STEP,
            order_lamports: ORDER_LAMPORTS,
            order_sale_tokens: ORDER_SALE_TOKENS,
        },
    );
    let settings = pad.dlmm_settings().unwrap();
    assert!(settings.has_template());
    assert_eq!(settings.starting_market_cap, M0_100);
    assert_eq!(settings.tick_spacing, TICK_SPACING);
    assert_eq!((settings.floor_tick, settings.top_tick), (FLOOR_TICK, TOP_TICK));
    assert_eq!(settings.floor_sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!(settings.target_increase_bps, TARGET_BPS);
    assert_eq!(settings.fee_sqrt_price_step_bps, DLMM_FEE_STEP);
    assert_eq!((settings.order_lamports, settings.order_sale_tokens), (ORDER_LAMPORTS, ORDER_SALE_TOKENS));
    assert_eq!((settings.floor_array_index, settings.top_array_index), (FLOOR_ARRAY, TOP_ARRAY));
    assert_eq!(pad.env.svm.get_account(&dlmm_settings_pda()).unwrap().data.len(), SETTINGS_LEN);

    // The largest order, and the smallest that still leaves something to sell.
    let a = admin.pubkey();
    ok(pad.env.send(&[dlmm_template_100_ix(&a, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, MAX_ORDER)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().order_sale_tokens, 1_049_816_399);
    ok(pad.env.send(&[dlmm_template_100_ix(&a, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, 1)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().order_sale_tokens, 104);
}

#[test]
fn a_template_that_doesn_t_follow_from_the_starting_market_cap_is_refused() {
    let (mut pad, admin) = world();
    let a = admin.pubkey();
    let spacing = i32::from(TICK_SPACING);
    let (m0, price) = (M0_100, STARTING_SQRT_PRICE_100);
    let mut otherwise = Vec::new();
    for (what, m0, price, tick_spacing, floor_tick, step, order) in [
        ("no tick spacing", m0, price, 0, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a tick spacing DLMM Pro doesn't take", m0, price, 257, -53_456, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the usable tick below the nearest", m0, price, TICK_SPACING, FLOOR_TICK - spacing, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the usable tick above the nearest", m0, price, TICK_SPACING, FLOOR_TICK + spacing, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a tick off the grid", m0, price, TICK_SPACING, FLOOR_TICK + 1, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the exact price's own tick, off the grid", m0, price, TICK_SPACING, -53_474, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the nearest tick of another spacing", m0, price, 64, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a step too small", m0, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP - 1, ORDER_LAMPORTS),
        ("a step too large", m0, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP + 1, ORDER_LAMPORTS),
        ("the step for M0 itself, not the floor's", m0, price, TICK_SPACING, FLOOR_TICK, FEE_STEP_100, ORDER_LAMPORTS),
        ("no step", m0, price, TICK_SPACING, FLOOR_TICK, 0, ORDER_LAMPORTS),
        ("no order", m0, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, 0),
        ("an order above the most allowed", m0, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, MAX_ORDER + 1),
        // The starting price is M0's own, exactly: not a unit off, and not the
        // floor's price, which is a tick's (`settings.rs` holds the same for
        // other market caps).
        ("the starting price one below", m0, price - 1, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the starting price one above", m0, price + 1, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the floor's price in its place", m0, FLOOR_SQRT_PRICE, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("no starting market cap", 0, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a starting market cap a lamport lower", m0 - 1, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a starting market cap a lamport higher", m0 + 1, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the market cap on the grid as M0", DLMM_M0, price, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
    ] {
        let ix = set_dlmm_template_ix(&a, m0, price, tick_spacing, floor_tick, step, order);
        let result = pad.env.send(&[ix], &[&admin]);
        if let Some(how) = refused_otherwise(result, 0, BenchError::InvalidDlmmTemplate) {
            otherwise.push(format!("{what}: {how}"));
        }
    }
    assert!(otherwise.is_empty(), "not refused with InvalidDlmmTemplate:\n{}", otherwise.join("\n"));
    assert!(pad.dlmm_settings().is_none());
    // The floor's price is a different number: the name says which one the
    // instruction takes.
    assert_ne!(FLOOR_SQRT_PRICE, STARTING_SQRT_PRICE_100);
    ok(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));

    // Only the admin sets it.
    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    fails_bench(
        pad.env.send(&[planned_dlmm_template_ix(&stranger.pubkey())], &[&stranger]),
        0,
        BenchError::NotAdmin,
    );
}

#[test]
fn the_template_ends_with_the_freeze() {
    // Once frozen, the template stays as it stands: not the same numbers
    // again, not another order.
    let (mut pad, admin) = world();
    let a = admin.pubkey();
    ok(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));
    let before = pad.env.svm.get_account(&dlmm_settings_pda()).unwrap();
    ok(pad.env.send(&[freeze_template_ix(&a)], &[&admin]));
    fails_bench(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]), 0, BenchError::TemplateIsFrozen);
    fails_bench(
        pad.env.send(&[dlmm_template_100_ix(&a, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, 2_000_000)], &[&admin]),
        0,
        BenchError::TemplateIsFrozen,
    );
    assert_eq!(pad.env.svm.get_account(&dlmm_settings_pda()).unwrap(), before);
}

#[test]
fn the_program_s_template_is_the_sdk_s_for_every_starting_market_cap() {
    let v = vectors();
    let templates = v["templates"].as_array().unwrap();
    assert!(templates.len() >= 20);
    let (mut pad, admin) = world();
    let a = admin.pubkey();
    let mut taken = 0;
    for template in templates {
        let m0: u64 = text(&template["startingMarketCap"]).parse().unwrap();
        let exact: u128 = text(&template["exactSqrtPrice"]).parse().unwrap();
        let tick_spacing = template["tickSpacing"].as_u64().unwrap() as u16;
        let floor_tick = template["floorTick"].as_i64().unwrap() as i32;
        let step = template["feeSqrtPriceStepBps"].as_u64().unwrap() as u32;
        let label = format!("{m0} lamports at tick spacing {tick_spacing}");

        let result = pad.env.send(
            &[set_dlmm_template_ix(&a, m0, exact, tick_spacing, floor_tick, step, ORDER_LAMPORTS)],
            &[&admin],
        );
        if !template["tickArraysInsidePoolBitmap"].as_bool().unwrap() {
            // A launch would need a bitmap extension: not a template.
            fails_bench(result, 0, BenchError::InvalidDlmmTemplate);
            continue;
        }
        if let Err(failed) = &result {
            panic!("{label}: {:?}\n{}", failed.err, failed.meta.logs.join("\n"));
        }
        taken += 1;
        let settings = pad.dlmm_settings().unwrap();
        assert_eq!(settings.starting_market_cap, m0, "{label}");
        assert_eq!(settings.tick_spacing, tick_spacing, "{label}");
        assert_eq!(settings.floor_tick, floor_tick, "{label}");
        assert_eq!(i64::from(settings.top_tick), template["topTick"].as_i64().unwrap(), "{label}");
        assert_eq!(settings.floor_sqrt_price.to_string(), text(&template["floorSqrtPrice"]), "{label}");
        assert_eq!(settings.target_increase_bps.to_string(), text(&template["targetIncreaseBps"]), "{label}");
        assert_eq!(settings.fee_sqrt_price_step_bps, step, "{label}");
        assert_eq!(
            i64::from(settings.floor_array_index),
            template["floorTickArrayIndex"].as_i64().unwrap(),
            "{label}"
        );
        assert_eq!(i64::from(settings.top_array_index), template["topTickArrayIndex"].as_i64().unwrap(), "{label}");

        // The usable ticks next to the SDK's floor aren't the nearest.
        let spacing = i32::from(tick_spacing);
        for neighbour in [floor_tick - spacing, floor_tick + spacing] {
            fails_bench(
                pad.env.send(
                    &[set_dlmm_template_ix(&a, m0, exact, tick_spacing, neighbour, step, ORDER_LAMPORTS)],
                    &[&admin],
                ),
                0,
                BenchError::InvalidDlmmTemplate,
            );
        }
    }
    assert!(taken >= 20, "{taken} templates taken");
}

#[test]
fn an_order_too_small_to_sell_into_is_refused() {
    // A pull sells half of what its order can take into it, and without that
    // sale it couldn't put the tokens back: the half must be a base unit at
    // least. At the tests' starting market cap a lamport takes 209 base
    // units. At 50,000 SOL it takes less than half of one, so an order
    // under 5 lamports can't take two.
    //
    // The template for 50,000 SOL at tick spacing 32, worked out as the
    // vectors' are: the exact price `isqrt(M0 * 2^128 / supply)`, in tick
    // 8,675, whose nearest usable tick is 8,672; from that floor's market cap
    // (49,982.8 SOL) the fee step is 211.
    const M0: u64 = 50_000 * LAMPORTS_PER_SOL;
    const EXACT: u128 = 28_463_944_064_667_499_116;
    const FLOOR: i32 = 8_672;
    const STEP: u32 = 211;
    let (mut pad, admin) = world();
    let a = admin.pubkey();
    let template = |floor, step, order| set_dlmm_template_ix(&a, M0, EXACT, 32, floor, step, order);
    for order in [1, 2, 4] {
        fails_bench(
            pad.env.send(&[template(FLOOR, STEP, order)], &[&admin]),
            0,
            BenchError::InvalidDlmmTemplate,
        );
    }
    assert!(pad.dlmm_settings().is_none_or(|settings| !settings.has_template()));
    // 5 lamports take two base units: the sale is one.
    ok(pad.env.send(&[template(FLOOR, STEP, 5)], &[&admin]));
    let settings = pad.dlmm_settings().unwrap();
    assert_eq!((settings.order_lamports, settings.order_sale_tokens), (5, 1));
    assert_eq!(settings.floor_tick, FLOOR);
    // The neighbours of that floor aren't the nearest usable tick, and the
    // steps beside 211 aren't the step: the template above is the one.
    for (floor, step) in [(FLOOR - 32, STEP), (FLOOR + 32, STEP), (FLOOR, STEP - 1), (FLOOR, STEP + 1)] {
        fails_bench(
            pad.env.send(&[template(floor, step, 5)], &[&admin]),
            0,
            BenchError::InvalidDlmmTemplate,
        );
    }
    // The order the tests use is far from that edge here too.
    ok(pad.env.send(&[template(FLOOR, STEP, ORDER_LAMPORTS)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().order_sale_tokens, 210_072);
}
