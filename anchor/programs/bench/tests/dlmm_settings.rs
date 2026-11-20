//! Bench's settings for Meteora DLMM Pro (`docs/dlmm-pro.md`, section 2,
//! item 1): its dedicated config, the DLMM Pro template and the switch that
//! says which AMM new launches go to.
//!
//! The config is a real one: DLMM Pro's own `create_dynamic_config` creates
//! it in mainnet's build (`common/dlmm.rs`). The template's expected values
//! are Meteora's SDK's (`fixtures/dlmm_math.vectors.json`).

mod common;

use anchor_lang::Discriminator;
use bench::{dlmm_pro, BenchError, DlmmConfigSet, DlmmTemplateSet, LaunchAmmSet};
use common::dlmm::*;
use common::launchpad::*;
use common::*;
use serde_json::Value;
use solana_sdk::{
    account::Account,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

/// Positions of `set_launch_amm`'s accounts.
const SWITCH_DLMM_SETTINGS: usize = 2;
/// The size of the DLMM Pro settings account.
const SETTINGS_LEN: usize = 175;
/// `MAX_DLMM_ORDER_LAMPORTS`: the most a pull's temporary order may be.
const MAX_ORDER: u64 = 10_000_000;

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/dlmm_math.vectors.json")).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

/// A world whose launches are open on DAMM v2 at M0 = 100 SOL, with DLMM Pro
/// loaded and Bench's config created, and nothing of DLMM Pro set yet.
fn world() -> (Launchpad, Keypair, Pubkey) {
    let mut pad = Launchpad::before_launches(31);
    pad.open_launches_at_100_sol();
    let config = load_dlmm(&mut pad.env);
    let admin = pad.env.admin.insecure_clone();
    (pad, admin, config)
}

/// The step DAMM v2's template takes for `m0`: the largest with
/// `(10_000 + 19 * step)^2 * m0 <= 98_240 SOL * 10^8` (`docs/fee-schedule.md`).
fn damm_fee_step(m0: u64) -> u32 {
    const LIMIT: u128 = 98_240_000_000_000 * 10_000 * 10_000;
    let fits = |step: u128| (10_000 + 19 * step).pow(2) * u128::from(m0) <= LIMIT;
    let (mut low, mut high) = (0u128, 1u128 << 31);
    while high - low > 1 {
        let middle = (low + high) / 2;
        if fits(middle) {
            low = middle;
        } else {
            high = middle;
        }
    }
    low as u32
}

/// An account of `owner` holding `data`, at a new address.
fn planted(pad: &mut Launchpad, owner: Pubkey, data: Vec<u8>) -> Pubkey {
    let address = Pubkey::new_unique();
    let lamports = pad.env.rent_exempt(data.len());
    pad.env
        .svm
        .set_account(address, Account { lamports, data, owner, executable: false, rent_epoch: u64::MAX })
        .unwrap();
    address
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
    assert_eq!(text(&planned["exactSqrtPrice"]), SQRT_MIN_PRICE_100.to_string());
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
    assert_eq!(damm_fee_step(M0_100), FEE_STEP_100);
    assert_eq!(damm_fee_step(M0), FEE_STEP_BPS);

    // The pull's temporary order in the tests, and half of what it takes.
    let order = v["orderCapacities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["tickSpacing"] == u64::from(TICK_SPACING) && text(&o["orderLamports"]) == ORDER_LAMPORTS.to_string())
        .expect("the tests' order");
    assert_eq!(text(&order["halfCapacity"]), ORDER_SALE_TOKENS.to_string());
}

// ------------------------------------------------------------------ the config

#[test]
fn the_admin_sets_bench_s_config() {
    let (mut pad, admin, config) = world();
    assert!(pad.dlmm_settings().is_none());

    // The config DLMM Pro created: this program's address its only pool
    // creator, no permission bits, no partner share.
    let stored: dlmm_pro::accounts::DynamicConfig = read_dlmm(&pad.env, &config);
    assert_eq!(stored.pool_creator_authority, dlmm_pool_creator());
    assert_eq!((stored.index, stored.permission, stored.partner_fee_bps), (0, 0, 0));

    let before = pad.env.balance(&admin.pubkey());
    let meta = ok(pad.env.send(&[set_dlmm_config_ix(&admin.pubkey(), &config)], &[&admin]));
    logged(&meta.logs, &DlmmConfigSet { dlmm_config: config });
    let settings = pad.dlmm_settings().expect("the settings account");
    assert_eq!(settings.config, config);
    assert!(settings.has_config() && !settings.has_template());
    assert_eq!(settings.reserved, [0u8; 64]);
    // The admin paid the settings account's rent, once.
    let account = pad.env.svm.get_account(&dlmm_settings_pda()).unwrap();
    assert_eq!(account.data.len(), SETTINGS_LEN);
    assert_eq!(before - pad.env.balance(&admin.pubkey()), pad.env.rent_exempt(SETTINGS_LEN));

    // Another config of Bench's replaces it and leaves the template alone.
    ok(pad.env.send(&[planned_dlmm_template_ix(&admin.pubkey())], &[&admin]));
    let template = pad.dlmm_settings().unwrap();
    let second = create_dynamic_config(&mut pad.env, &dlmm_pool_creator(), 1);
    let before = pad.env.balance(&admin.pubkey());
    ok(pad.env.send(&[set_dlmm_config_ix(&admin.pubkey(), &second)], &[&admin]));
    assert_eq!(pad.env.balance(&admin.pubkey()), before);
    let settings = pad.dlmm_settings().unwrap();
    assert_eq!(settings.config, second);
    assert_eq!(settings.floor_sqrt_price, template.floor_sqrt_price);
    assert_eq!(settings.floor_tick, template.floor_tick);
    assert_eq!(settings.order_sale_tokens, template.order_sale_tokens);
}

#[test]
fn only_a_dynamic_config_of_dlmm_pro_for_this_program_is_taken() {
    let (mut pad, admin, config) = world();
    let a = admin.pubkey();
    let real = pad.env.svm.get_account(&config).unwrap();

    // Not DLMM Pro's: DAMM v2's config, a wallet, and a copy of Bench's
    // config under another program.
    let copy_elsewhere = planted(&mut pad, CP_AMM, real.data.clone());
    for other in [CONFIG, a, copy_elsewhere] {
        fails_bench(pad.env.send(&[set_dlmm_config_ix(&a, &other)], &[&admin]), 0, BenchError::InvalidDlmmConfig);
    }

    // DLMM Pro's, but not a dynamic config: the same bytes under a pool's
    // discriminator, and Bench's config cut short.
    let mut as_pool = real.data.clone();
    as_pool[..8].copy_from_slice(dlmm_pro::accounts::Pool::DISCRIMINATOR);
    let not_a_config = planted(&mut pad, DLMM_PRO, as_pool);
    let cut_short = planted(&mut pad, DLMM_PRO, real.data[..real.data.len() - 1].to_vec());
    let empty = planted(&mut pad, DLMM_PRO, Vec::new());
    for other in [not_a_config, cut_short, empty] {
        fails_bench(pad.env.send(&[set_dlmm_config_ix(&a, &other)], &[&admin]), 0, BenchError::InvalidDlmmConfig);
    }

    // A dynamic config of DLMM Pro whose pool creator is someone else: no
    // launch could create a pool through it.
    let someone = Pubkey::new_unique();
    let theirs = create_dynamic_config(&mut pad.env, &someone, 0);
    fails_bench(pad.env.send(&[set_dlmm_config_ix(&a, &theirs)], &[&admin]), 0, BenchError::InvalidDlmmConfig);

    // Only the admin sets it.
    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    fails_bench(
        pad.env.send(&[set_dlmm_config_ix(&stranger.pubkey(), &config)], &[&stranger]),
        0,
        BenchError::NotAdmin,
    );
    assert!(pad.dlmm_settings().is_none());
}

// ------------------------------------------------------------------ the template

#[test]
fn the_admin_sets_the_template_and_the_program_works_out_the_rest() {
    let (mut pad, admin, _) = world();
    // The template comes before the config here: either creates the account.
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
    assert!(settings.has_template() && !settings.has_config());
    assert_eq!(settings.config, Pubkey::default());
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
    ok(pad.env.send(&[set_dlmm_template_ix(&a, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, MAX_ORDER)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().order_sale_tokens, 1_049_816_399);
    ok(pad.env.send(&[set_dlmm_template_ix(&a, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, 1)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().order_sale_tokens, 104);
}

#[test]
fn a_template_that_doesn_t_follow_from_the_starting_market_cap_is_refused() {
    let (mut pad, admin, _) = world();
    let a = admin.pubkey();
    let spacing = i32::from(TICK_SPACING);
    for (what, tick_spacing, floor_tick, step, order) in [
        ("no tick spacing", 0, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a tick spacing DLMM Pro doesn't take", 257, -53_456, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the usable tick below the nearest", TICK_SPACING, FLOOR_TICK - spacing, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the usable tick above the nearest", TICK_SPACING, FLOOR_TICK + spacing, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a tick off the grid", TICK_SPACING, FLOOR_TICK + 1, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the exact price's own tick, off the grid", TICK_SPACING, -53_474, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("the nearest tick of another spacing", 64, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS),
        ("a step too small", TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP - 1, ORDER_LAMPORTS),
        ("a step too large", TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP + 1, ORDER_LAMPORTS),
        ("DAMM v2's step, worked out for 100 SOL exactly", TICK_SPACING, FLOOR_TICK, FEE_STEP_100, ORDER_LAMPORTS),
        ("no step", TICK_SPACING, FLOOR_TICK, 0, ORDER_LAMPORTS),
        ("no order", TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, 0),
        ("an order above the most allowed", TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, MAX_ORDER + 1),
    ] {
        let result = pad.env.send(&[set_dlmm_template_ix(&a, tick_spacing, floor_tick, step, order)], &[&admin]);
        match result {
            Ok(_) => panic!("{what}: accepted"),
            Err(failed) => assert_eq!(
                failed.err,
                solana_sdk::transaction::TransactionError::InstructionError(
                    0,
                    solana_sdk::instruction::InstructionError::Custom(bench_code(BenchError::InvalidDlmmTemplate))
                ),
                "{what}"
            ),
        }
    }
    assert!(pad.dlmm_settings().is_none());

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
fn the_template_needs_a_starting_market_cap_and_ends_with_the_freeze() {
    // Before the admin has set the starting market cap, there is nothing to
    // work the DLMM Pro template out from.
    let mut pad = Launchpad::before_launches(31);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    fails_bench(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]), 0, BenchError::LaunchSettingsNotSet);

    // Once the template is frozen, the DLMM Pro template is too: as it
    // stands, or unset for good.
    let (mut pad, admin, _) = world();
    let a = admin.pubkey();
    ok(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));
    ok(pad.env.send(&[freeze_template_ix(&a)], &[&admin]));
    fails_bench(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]), 0, BenchError::TemplateIsFrozen);
    fails_bench(
        pad.env.send(&[set_dlmm_template_ix(&a, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, 2_000_000)], &[&admin]),
        0,
        BenchError::TemplateIsFrozen,
    );
    assert_eq!(pad.dlmm_settings().unwrap().order_lamports, ORDER_LAMPORTS);
    // The config isn't part of the template: it can still be set.
    ok(pad.env.send(&[set_dlmm_config_ix(&a, &dlmm_config())], &[&admin]));
    assert!(pad.dlmm_settings().unwrap().has_config());
}

#[test]
fn the_program_s_template_is_the_sdk_s_for_every_starting_market_cap() {
    let v = vectors();
    let templates = v["templates"].as_array().unwrap();
    assert!(templates.len() >= 20);
    let (mut pad, admin, _) = world();
    let a = admin.pubkey();
    let mut taken = 0;
    for template in templates {
        let m0: u64 = text(&template["startingMarketCap"]).parse().unwrap();
        let exact: u128 = text(&template["exactSqrtPrice"]).parse().unwrap();
        let tick_spacing = template["tickSpacing"].as_u64().unwrap() as u16;
        let floor_tick = template["floorTick"].as_i64().unwrap() as i32;
        let step = template["feeSqrtPriceStepBps"].as_u64().unwrap() as u32;
        let label = format!("{m0} lamports at tick spacing {tick_spacing}");

        // The starting market cap as DAMM v2's template takes it.
        ok(pad.env.send(&[set_template_ix(&a, m0, exact, damm_fee_step(m0))], &[&admin]));

        let result = pad.env.send(
            &[set_dlmm_template_ix(&a, tick_spacing, floor_tick, step, ORDER_LAMPORTS)],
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
                pad.env.send(&[set_dlmm_template_ix(&a, tick_spacing, neighbour, step, ORDER_LAMPORTS)], &[&admin]),
                0,
                BenchError::InvalidDlmmTemplate,
            );
        }
    }
    assert!(taken >= 20, "{taken} templates taken");
}

// ------------------------------------------------------------------ the switch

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
    let (mut pad, admin, _) = world();
    let a = admin.pubkey();
    ok(pad.env.send(&[set_template_ix(&a, M0, EXACT, damm_fee_step(M0))], &[&admin]));
    for order in [1, 2, 4] {
        fails_bench(
            pad.env.send(&[set_dlmm_template_ix(&a, 32, FLOOR, STEP, order)], &[&admin]),
            0,
            BenchError::InvalidDlmmTemplate,
        );
    }
    assert!(pad.dlmm_settings().is_none_or(|settings| !settings.has_template()));
    // 5 lamports take two base units: the sale is one.
    ok(pad.env.send(&[set_dlmm_template_ix(&a, 32, FLOOR, STEP, 5)], &[&admin]));
    let settings = pad.dlmm_settings().unwrap();
    assert_eq!((settings.order_lamports, settings.order_sale_tokens), (5, 1));
    assert_eq!(settings.floor_tick, FLOOR);
    // The neighbours of that floor aren't the nearest usable tick, and the
    // steps beside 211 aren't the step: the template above is the one.
    for (floor, step) in [(FLOOR - 32, STEP), (FLOOR + 32, STEP), (FLOOR, STEP - 1), (FLOOR, STEP + 1)] {
        fails_bench(
            pad.env.send(&[set_dlmm_template_ix(&a, 32, floor, step, 5)], &[&admin]),
            0,
            BenchError::InvalidDlmmTemplate,
        );
    }
    // The order the tests use is far from that edge here too.
    ok(pad.env.send(&[set_dlmm_template_ix(&a, 32, FLOOR, STEP, ORDER_LAMPORTS)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().order_sale_tokens, 210_072);
}

#[test]
fn the_switch_moves_to_dlmm_pro_only_once_it_can_launch_there() {
    let (mut pad, admin, config) = world();
    let a = admin.pubkey();
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DAMM_V2);
    let not_ready = |pad: &mut Launchpad| {
        fails_bench(
            pad.env.send(&[set_launch_amm_ix(&a, bench::AMM_DLMM_PRO)], &[&admin]),
            0,
            BenchError::LaunchAmmNotReady,
        );
        assert_eq!(pad.env.global().launch_amm, bench::AMM_DAMM_V2);
    };

    // No DLMM Pro settings at all; then the config alone.
    not_ready(&mut pad);
    ok(pad.env.send(&[set_dlmm_config_ix(&a, &config)], &[&admin]));
    not_ready(&mut pad);

    // With the template too, it moves.
    ok(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));
    let meta = ok(pad.env.send(&[set_launch_amm_ix(&a, bench::AMM_DLMM_PRO)], &[&admin]));
    logged(&meta.logs, &LaunchAmmSet { launch_amm: bench::AMM_DLMM_PRO });
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DLMM_PRO);
    // Nothing else in the settings moved.
    let global = pad.env.global();
    assert_eq!(global.starting_market_cap, M0_100);
    assert_eq!(global.damm_config, CONFIG);
    assert!(global.launches_open);
    assert_eq!(global.reserved, [0u8; 16]);

    // Back to DAMM v2, always.
    let meta = ok(pad.env.send(&[set_launch_amm_ix(&a, bench::AMM_DAMM_V2)], &[&admin]));
    logged(&meta.logs, &LaunchAmmSet { launch_amm: bench::AMM_DAMM_V2 });
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DAMM_V2);

    // The template alone, in another world.
    let (mut pad, admin, _) = world();
    ok(pad.env.send(&[planned_dlmm_template_ix(&admin.pubkey())], &[&admin]));
    fails_bench(
        pad.env.send(&[set_launch_amm_ix(&admin.pubkey(), bench::AMM_DLMM_PRO)], &[&admin]),
        0,
        BenchError::LaunchAmmNotReady,
    );
}

#[test]
fn the_switch_knows_two_amms_and_one_admin() {
    let mut pad = Launchpad::dlmm();
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    for unknown in [2u8, 3, 255] {
        fails_bench(pad.env.send(&[set_launch_amm_ix(&a, unknown)], &[&admin]), 0, BenchError::InvalidLaunchAmm);
    }
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DLMM_PRO);

    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    for amm in [bench::AMM_DAMM_V2, bench::AMM_DLMM_PRO] {
        fails_bench(
            pad.env.send(&[set_launch_amm_ix(&stranger.pubkey(), amm)], &[&stranger]),
            0,
            BenchError::NotAdmin,
        );
    }
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DLMM_PRO);

    // The settings it reads are the program's own account, nothing passed in
    // its place: a copy of them at another address isn't taken.
    pad.set_launch_amm(bench::AMM_DAMM_V2);
    let settings = pad.env.svm.get_account(&dlmm_settings_pda()).unwrap();
    let copy = planted(&mut pad, PROGRAM_ID, settings.data);
    let mut ix = set_launch_amm_ix(&a, bench::AMM_DLMM_PRO);
    ix.accounts[SWITCH_DLMM_SETTINGS].pubkey = copy;
    fails_on_account(
        pad.env.send(&[ix], &[&admin]),
        0,
        anchor_lang::error::ErrorCode::ConstraintSeeds,
        "dlmm_settings",
    );
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DAMM_V2);
}

#[test]
fn the_switch_doesn_t_move_to_dlmm_pro_on_a_template_for_another_starting_market_cap() {
    let (mut pad, admin, config) = world();
    let a = admin.pubkey();
    ok(pad.env.send(&[set_dlmm_config_ix(&a, &config)], &[&admin]));
    ok(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));
    // The admin moves the starting market cap to 50 SOL: the DLMM Pro
    // template still stands for 100.
    ok(pad.env.send(&[set_template_ix(&a, M0, SQRT_MIN_PRICE, FEE_STEP_BPS)], &[&admin]));
    fails_bench(
        pad.env.send(&[set_launch_amm_ix(&a, bench::AMM_DLMM_PRO)], &[&admin]),
        0,
        BenchError::LaunchAmmNotReady,
    );
    // Worked out again for 50 SOL, the switch moves.
    let v = vectors();
    let template = v["templates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["startingMarketCap"] == "50000000000" && t["tickSpacing"] == 32)
        .unwrap()
        .clone();
    let floor_tick = template["floorTick"].as_i64().unwrap() as i32;
    let step = template["feeSqrtPriceStepBps"].as_u64().unwrap() as u32;
    ok(pad.env.send(&[set_dlmm_template_ix(&a, 32, floor_tick, step, ORDER_LAMPORTS)], &[&admin]));
    ok(pad.env.send(&[set_launch_amm_ix(&a, bench::AMM_DLMM_PRO)], &[&admin]));
    assert_eq!(pad.env.global().launch_amm, bench::AMM_DLMM_PRO);
}
