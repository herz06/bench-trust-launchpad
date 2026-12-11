//! Meteora DLMM Pro's price grid, and what Bench's template takes from it
//! (`docs/dlmm-pro.md`, section 2, item 1).
//!
//! A tick `t` is the price `1.0001^t`. DLMM Pro stores a price as its square
//! root in Q64.64; here it is lamports per base unit, because the token is
//! the pool's token X and wrapped SOL its token Y. A range begins and ends on
//! a "usable" tick, a multiple of the pool's tick spacing.
//!
//! Nothing here is from memory. `sqrt_price_at_tick` is a port of
//! `getSqrtPriceFromTickId` in Meteora's SDK (`@meteora-ag/dlmm-pro-sdk`
//! 0.2.0-rc.0, `src/math/tick_math.ts`), constant for constant; the grid's limits
//! are the SDK's and the interface file's constants. The tests below hold
//! every function against the SDK's own results
//! (`tests/fixtures/dlmm_math.vectors.json`, written by
//! `spike/scripts/22-dlmm-vectors.ts` with the SDK's functions).

use crate::fee_schedule::{FEE_CLIFF_NUMERATOR, FEE_NUMBER_OF_PERIODS, FEE_REDUCTION_FACTOR, FEE_SCHEDULER_EXPIRATION};
use crate::math::{mul_div_floor, U256};
use crate::TOTAL_SUPPLY;

/// The grid's ends (the SDK's `MIN_TICK_ID`, `MAX_TICK_ID`).
pub const MIN_TICK: i32 = -443_636;
pub const MAX_TICK: i32 = 443_636;
/// The widest tick spacing a pool can have (`MAX_TICK_SPACING`).
pub const MAX_TICK_SPACING: u16 = 256;
/// Ticks, at the pool's spacing, in one tick array (`MAX_TICKS_PER_ARRAY`).
pub const TICKS_PER_ARRAY: i32 = 128;
/// A pool's own bitmap covers tick array indexes `-BITMAP_SIZE` to
/// `BITMAP_SIZE - 1`; beyond that it needs its bitmap extension.
pub const BITMAP_SIZE: i32 = 512;
/// 100% in basis points.
const BPS: u128 = 10_000;

/// 1.0 in Q96 and in Q64.64.
const Q96: u128 = 1 << 96;
const Q64: u128 = 1 << 64;

/// For a tick above 0: `sqrt(1.0001)^(2^i)` in Q96, for bit `i` of the tick.
const POSITIVE: [u128; 19] = [
    79232123823359799118286999567,
    79236085330515764027303304731,
    79244008939048815603706035061,
    79259858533276714757314932305,
    79291567232598584799939703904,
    79355022692464371645785046466,
    79482085999252804386437311141,
    79736823300114093921829183326,
    80248749790819932309965073892,
    81282483887344747381513967011,
    83390072131320151908154831281,
    87770609709833776024991924138,
    97234110755111693312479820773,
    119332217159966728226237229890,
    179736315981702064433883588727,
    407748233172238350107850275304,
    2098478828474011932436660412517,
    55581415166113811149459800483533,
    38992368544603139932233054999993551,
];

/// For a tick below 0: `sqrt(1.0001)^-(2^i)` in Q64.64, for bit `i` of the
/// tick's absolute value.
const NEGATIVE: [u128; 19] = [
    18445821805675392311,
    18444899583751176498,
    18443055278223354162,
    18439367220385604838,
    18431993317065449817,
    18417254355718160513,
    18387811781193591352,
    18329067761203520168,
    18212142134806087854,
    17980523815641551639,
    17526086738831147013,
    16651378430235024244,
    15030750278693429944,
    12247334978882834399,
    8131365268884726200,
    3584323654723342297,
    696457651847595233,
    26294789957452057,
    37481735321082,
];

/// `floor(a * b / 2^96)`, or `None` if it leaves 128 bits.
fn mul_shift_96(a: u128, b: u128) -> Option<u128> {
    let product = U256::mul_u128(a, b);
    if product.hi >> 96 != 0 {
        return None;
    }
    Some((product.hi << 32) | (product.lo >> 96))
}

/// The price of `tick` as DLMM Pro stores it: `sqrt(1.0001^tick)` in Q64.64,
/// by DLMM Pro's own steps (the SDK's `getSqrtPriceFromTickId`). `None`
/// outside the grid.
pub fn sqrt_price_at_tick(tick: i32) -> Option<u128> {
    if !(MIN_TICK..=MAX_TICK).contains(&tick) {
        return None;
    }
    let bits = tick.unsigned_abs();
    if tick >= 0 {
        // In Q96, one factor per set bit, then down to Q64.64.
        let mut ratio = if bits & 1 != 0 { POSITIVE[0] } else { Q96 };
        for (bit, factor) in POSITIVE.iter().enumerate().skip(1) {
            if bits & (1 << bit) != 0 {
                ratio = mul_shift_96(ratio, *factor)?;
            }
        }
        Some(ratio >> 32)
    } else {
        // In Q64.64 throughout: every factor is below 1, so no product
        // leaves 128 bits.
        let mut ratio = if bits & 1 != 0 { NEGATIVE[0] } else { Q64 };
        for (bit, factor) in NEGATIVE.iter().enumerate().skip(1) {
            if bits & (1 << bit) != 0 {
                ratio = ratio.checked_mul(*factor)? >> 64;
            }
        }
        Some(ratio)
    }
}

/// Whether `tick` can begin or end a range at `tick_spacing`: on the grid,
/// and a multiple of the spacing.
pub fn is_usable_tick(tick: i32, tick_spacing: u16) -> bool {
    (1..=MAX_TICK_SPACING).contains(&tick_spacing)
        && (MIN_TICK..=MAX_TICK).contains(&tick)
        && tick % i32::from(tick_spacing) == 0
}

/// The index of the tick array that holds `tick` (the SDK's
/// `tickIndexFromId`): arrays of `TICKS_PER_ARRAY` usable ticks, counted from
/// tick 0, rounded towards minus infinity. `tick_spacing` isn't 0: the
/// template's check (`is_floor_tick`) comes before any call.
pub fn tick_array_index(tick: i32, tick_spacing: u16) -> i32 {
    tick.div_euclid(i32::from(tick_spacing)).div_euclid(TICKS_PER_ARRAY)
}

/// Whether the pool's own bitmap covers a tick array index, so that no
/// bitmap extension is needed for it.
pub fn in_pool_bitmap(index: i32) -> bool {
    (-BITMAP_SIZE..BITMAP_SIZE).contains(&index)
}

/// The highest usable tick at `tick_spacing`: the top of every Bench range.
/// `tick_spacing` isn't 0, as for `tick_array_index`.
pub fn top_tick(tick_spacing: u16) -> i32 {
    let spacing = i32::from(tick_spacing);
    MAX_TICK / spacing * spacing
}

/// Whether `floor_tick` is the usable tick whose price is nearest the exact
/// starting price `exact_sqrt_price` (Q64.64), ties going to the lower tick:
/// the rule of the tests' template (`spike/lib/dlmmPro.ts`, `dlmmTemplate`).
///
/// The exact price lies in some tick `e` (`price(e) <= exact < price(e + 1)`).
/// `floor_tick` is nearest to it exactly when
/// `floor_tick - (spacing - spacing / 2 - 1) <= e <= floor_tick + spacing / 2`,
/// which two prices decide, with no logarithm:
/// `price(lowest e) <= exact < price(highest e + 1)`.
pub fn is_floor_tick(exact_sqrt_price: u128, tick_spacing: u16, floor_tick: i32) -> bool {
    if !is_usable_tick(floor_tick, tick_spacing) {
        return false;
    }
    let spacing = i32::from(tick_spacing);
    let lowest = floor_tick - (spacing - spacing / 2 - 1);
    let above = floor_tick + spacing / 2 + 1;
    match (sqrt_price_at_tick(lowest), sqrt_price_at_tick(above)) {
        (Some(from), Some(below)) => from <= exact_sqrt_price && exact_sqrt_price < below,
        _ => false,
    }
}

/// The market cap, in lamports, of the whole supply at a price:
/// `floor(sqrt_price^2 * TOTAL_SUPPLY / 2^128)`. A DLMM Pro token's starting
/// market cap is this at its floor: the template's M0 moved onto the grid.
pub fn market_cap_at(sqrt_price: u128) -> Option<u64> {
    let scaled = U256::mul_u128(sqrt_price, sqrt_price).checked_mul_u64(TOTAL_SUPPLY)?;
    u64::try_from(scaled.hi).ok()
}

/// The access rule's target for a pool that stays closed: the top tick's
/// price over the floor's, as a sqrt price in basis points, rounded down
/// (`closedPoolTarget` in `spike/lib/dlmmPro.ts`; the highest target the
/// SDK's own check accepts). A swap reaches it only by buying the range
/// empty. `None` unless it is above 100% and fits 64 bits.
pub fn target_increase_bps(floor_sqrt_price: u128, top_tick: i32) -> Option<u64> {
    let top = sqrt_price_at_tick(top_tick)?;
    let target = u64::try_from(mul_div_floor(top, BPS, floor_sqrt_price)?).ok()?;
    (u128::from(target) > BPS).then_some(target)
}

/// The tokens (base units) a buy order of `lamports` takes at a price:
/// `floor(lamports * 2^128 / sqrt_price^2)`, exactly. Dividing by the price
/// twice, each time rounded down, gives the same number as dividing by its
/// square once (`floor(floor(a / p) / p) == floor(a / p^2)` for whole
/// numbers), and the first division is a 256-bit one. The SDK's quote fills
/// such an order with one base unit more than this, or with exactly this
/// when the division leaves nothing (the vectors' `tokensThatFillTheOrder`).
/// `None` for a price of 0, or if a step doesn't fit.
pub fn order_capacity(lamports: u64, sqrt_price: u128) -> Option<u64> {
    let first = U256::new(u128::from(lamports), 0).checked_div_u128(sqrt_price)?;
    u64::try_from(first / sqrt_price).ok()
}

/// The SOL (lamports) a position of `liquidity` holds between the floor and
/// a price at or above it: `floor(liquidity * (sqrt_price - floor) / 2^64)`,
/// which is what DLMM Pro pays for taking all of it out (the SDK's
/// `getAmountsFromLiquidity` for a removal, rounded down; the vectors'
/// `positionLamports`). `None` if the price is below the floor or the amount
/// leaves 64 bits, where the SDK refuses too.
pub fn position_lamports(liquidity: u128, sqrt_price: u128, floor_sqrt_price: u128) -> Option<u64> {
    let product = U256::mul_u128(liquidity, sqrt_price.checked_sub(floor_sqrt_price)?);
    if product.hi >> 64 != 0 {
        return None;
    }
    u64::try_from((product.hi << 64) | (product.lo >> 64)).ok()
}

/// The liquidity that `tokens` base units make from the floor up to the top,
/// tokens only: `floor(tokens * floor * top / (top - floor) / 2^64)`, each
/// division rounded down (the SDK's `getLiquidityFromAmounts` for a range
/// above the price; the vectors' `launchLiquidity` for the whole supply and
/// `tokenOnlyLiquidity` for other amounts). 0 for too few tokens to make
/// any, where the SDK refuses: at Bench's floor that is under 15 base units.
/// `None` if the top isn't above the floor or a step doesn't fit.
pub fn token_only_liquidity(tokens: u64, floor_sqrt_price: u128, top_sqrt_price: u128) -> Option<u128> {
    let width = top_sqrt_price.checked_sub(floor_sqrt_price)?;
    let scaled = U256::mul_u128(floor_sqrt_price, top_sqrt_price)
        .checked_mul_u64(tokens)?
        .checked_div_u128(width)?;
    Some(scaled >> 64)
}

/// DLMM Pro's 31 bytes of base-fee data for its market-cap scheduler (the
/// SDK's `encodeMarketCapSchedulerBaseFeeData`): the cliff fee (u64), the
/// reduction per step (u64), the step in sqrt-price basis points (u32), the
/// expiry (u32), the number of steps (u16), then five zero bytes, all
/// little-endian. Bench's schedule (`docs/fee-schedule.md`) with `step`.
pub fn base_fee_data(sqrt_price_step_bps: u32) -> [u8; 31] {
    let mut data = [0u8; 31];
    data[0..8].copy_from_slice(&FEE_CLIFF_NUMERATOR.to_le_bytes());
    data[8..16].copy_from_slice(&FEE_REDUCTION_FACTOR.to_le_bytes());
    data[16..20].copy_from_slice(&sqrt_price_step_bps.to_le_bytes());
    data[20..24].copy_from_slice(&FEE_SCHEDULER_EXPIRATION.to_le_bytes());
    data[24..26].copy_from_slice(&FEE_NUMBER_OF_PERIODS.to_le_bytes());
    data
}

#[cfg(test)]
mod tests {
    //! Every expected value is the SDK's (`spike/scripts/22-dlmm-vectors.ts`).

    use super::*;
    use crate::dlmm_pro;
    use crate::LAUNCH_GUARD_TOKENS;
    use super::super::layout::BASE_FEE_MARKET_CAP_LINEAR;
    use crate::fee_schedule::{is_fee_step, FEE_FLOOR_MARKET_CAP};
    use serde_json::Value;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../../tests/fixtures/dlmm_math.vectors.json")).unwrap()
    }

    fn number(value: &Value) -> i64 {
        value.as_i64().unwrap()
    }

    fn big(value: &Value) -> u128 {
        value.as_str().unwrap().parse().unwrap()
    }

    #[test]
    fn the_vectors_are_for_the_interface_file_the_program_is_built_from() {
        let v = vectors();
        assert_eq!(v["sdk"], "@meteora-ag/dlmm-pro-sdk 0.2.0-rc.0");
        assert_eq!(v["program"].as_str().unwrap(), dlmm_pro::ID.to_string());
        let c = &v["constants"];
        assert_eq!(number(&c["minTickId"]), i64::from(MIN_TICK));
        assert_eq!(number(&c["maxTickId"]), i64::from(MAX_TICK));
        assert_eq!(number(&c["maxTicksPerArray"]), i64::from(TICKS_PER_ARRAY));
        assert_eq!(number(&c["bitmapSize"]), i64::from(BITMAP_SIZE));
        assert_eq!(number(&c["maxTickSpacing"]), i64::from(MAX_TICK_SPACING));
        assert_eq!(number(&c["maxBasisPoint"]) as u128, BPS);
        assert_eq!(big(&c["supply"]), u128::from(TOTAL_SUPPLY));
        assert_eq!(big(&c["feeFloorMarketCap"]), u128::from(FEE_FLOOR_MARKET_CAP));
        // The grid's two ends are DLMM Pro's lowest and highest price.
        assert_eq!(sqrt_price_at_tick(MIN_TICK), Some(big(&c["minSqrtPrice"])));
        assert_eq!(sqrt_price_at_tick(MAX_TICK), Some(big(&c["maxSqrtPrice"])));
    }

    #[test]
    fn a_tick_s_price_is_the_sdk_s() {
        let v = vectors();
        let prices = v["tickPrices"].as_array().unwrap();
        assert!(prices.len() > 600);
        for entry in prices {
            let tick = number(&entry["tick"]) as i32;
            assert_eq!(sqrt_price_at_tick(tick), Some(big(&entry["sqrtPrice"])), "tick {tick}");
        }
        assert_eq!(sqrt_price_at_tick(0), Some(Q64));
        assert_eq!(sqrt_price_at_tick(MIN_TICK - 1), None);
        assert_eq!(sqrt_price_at_tick(MAX_TICK + 1), None);
    }

    #[test]
    fn prices_rise_with_the_tick() {
        let mut last = sqrt_price_at_tick(MIN_TICK).unwrap();
        for tick in (MIN_TICK + 1..=MAX_TICK).step_by(997).chain([-1, 0, 1, MAX_TICK]) {
            let price = sqrt_price_at_tick(tick).unwrap();
            if tick > MIN_TICK + 1 && tick != -1 && tick != 0 && tick != 1 && tick != MAX_TICK {
                assert!(price > last, "tick {tick}");
            }
            last = price;
        }
        assert!(sqrt_price_at_tick(-1).unwrap() < sqrt_price_at_tick(0).unwrap());
        assert!(sqrt_price_at_tick(0).unwrap() < sqrt_price_at_tick(1).unwrap());
    }

    #[test]
    fn a_tick_s_array_is_the_sdk_s() {
        let v = vectors();
        let cases = v["tickArrayIndexes"].as_array().unwrap();
        assert!(cases.len() > 600);
        for entry in cases {
            let tick = number(&entry["tick"]) as i32;
            let spacing = number(&entry["tickSpacing"]) as u16;
            assert_eq!(
                i64::from(tick_array_index(tick, spacing)),
                number(&entry["index"]),
                "tick {tick} at spacing {spacing}"
            );
        }
    }

    #[test]
    fn the_template_is_the_sdk_s() {
        let v = vectors();
        let templates = v["templates"].as_array().unwrap();
        assert!(templates.len() >= 20);
        for t in templates {
            let note = t["note"].as_str().unwrap();
            let spacing = number(&t["tickSpacing"]) as u16;
            let exact = big(&t["exactSqrtPrice"]);
            let floor = number(&t["floorTick"]) as i32;
            let floor_sqrt = big(&t["floorSqrtPrice"]);
            let top = number(&t["topTick"]) as i32;

            // The floor: this tick, and neither usable neighbour.
            assert!(is_floor_tick(exact, spacing, floor), "{note}");
            assert!(!is_floor_tick(exact, spacing, floor - i32::from(spacing)), "{note}: the tick below");
            assert!(!is_floor_tick(exact, spacing, floor + i32::from(spacing)), "{note}: the tick above");
            assert!(!is_floor_tick(exact, spacing, floor + 1) || spacing == 1, "{note}: not usable");
            // The two prices the rule compares are the SDK's.
            let rule = &t["floorRule"];
            let lowest = number(&rule["lowestExactTick"]) as i32;
            let above = number(&rule["firstTickAbove"]) as i32;
            let s = i32::from(spacing);
            assert_eq!(lowest, floor - (s - s / 2 - 1), "{note}");
            assert_eq!(above, floor + s / 2 + 1, "{note}");
            assert_eq!(sqrt_price_at_tick(lowest), Some(big(&rule["lowestExactSqrtPrice"])), "{note}");
            assert_eq!(sqrt_price_at_tick(above), Some(big(&rule["firstSqrtPriceAbove"])), "{note}");

            assert_eq!(sqrt_price_at_tick(floor), Some(floor_sqrt), "{note}");
            assert_eq!(top_tick(spacing), top, "{note}");
            assert_eq!(sqrt_price_at_tick(top), Some(big(&t["topSqrtPrice"])), "{note}");
            let snapped = market_cap_at(floor_sqrt).unwrap();
            assert_eq!(u128::from(snapped), big(&t["snappedStartingMarketCap"]), "{note}");
            assert_eq!(
                target_increase_bps(floor_sqrt, top).map(u128::from),
                Some(big(&t["targetIncreaseBps"])),
                "{note}"
            );
            let step = number(&t["feeSqrtPriceStepBps"]) as u32;
            assert!(is_fee_step(snapped, step), "{note}");
            assert!(!is_fee_step(snapped, step + 1), "{note}");
            assert_eq!(
                i64::from(tick_array_index(floor, spacing)),
                number(&t["floorTickArrayIndex"]),
                "{note}"
            );
            assert_eq!(i64::from(tick_array_index(top, spacing)), number(&t["topTickArrayIndex"]), "{note}");
            assert_eq!(
                in_pool_bitmap(tick_array_index(floor, spacing)) && in_pool_bitmap(tick_array_index(top, spacing)),
                t["tickArraysInsidePoolBitmap"].as_bool().unwrap(),
                "{note}"
            );
        }
    }

    #[test]
    fn the_planned_template_is_100_sol_at_spacing_32() {
        // `docs/dlmm-pro.md`, section 2, item 1.
        let exact = 1_272_946_276_726_963_957; // the exact starting price for 100 SOL
        assert!(is_floor_tick(exact, 32, -53_472));
        assert!(is_floor_tick(exact, 64, -53_504));
        let floor = sqrt_price_at_tick(-53_472).unwrap();
        assert_eq!(floor, 1_273_057_583_493_198_633);
        assert_eq!(market_cap_at(floor), Some(100_017_488_818));
        assert_eq!(top_tick(32), 443_616);
        assert!(is_fee_step(100_017_488_818, 15_968));
        assert_eq!(market_cap_at(sqrt_price_at_tick(-53_504).unwrap()), Some(99_697_960_348));
    }

    #[test]
    fn unusable_ticks_are_no_floor() {
        let exact = 1_272_946_276_726_963_957;
        assert!(!is_floor_tick(exact, 0, -53_472));
        assert!(!is_floor_tick(exact, 257, -53_456));
        assert!(!is_floor_tick(exact, 32, -53_471));
        assert!(!is_floor_tick(exact, 32, MIN_TICK));
        assert!(!is_floor_tick(0, 32, -53_472));
        assert!(!is_floor_tick(u128::MAX, 32, 443_616));
    }

    #[test]
    fn an_order_s_capacity_is_the_tests_and_half_of_it_fills_on_the_floor() {
        let v = vectors();
        let cases = v["orderCapacities"].as_array().unwrap();
        assert!(cases.len() >= 10);
        for entry in cases {
            let lamports = big(&entry["orderLamports"]) as u64;
            let floor_sqrt = big(&entry["floorSqrtPrice"]);
            let capacity = order_capacity(lamports, floor_sqrt).unwrap();
            assert_eq!(u128::from(capacity), big(&entry["capacity"]), "{lamports} lamports");
            assert_eq!(u128::from(capacity / 2), big(&entry["halfCapacity"]), "{lamports} lamports");
        }
        assert_eq!(order_capacity(1, 0), None);
    }

    #[test]
    fn the_supply_s_liquidity_is_the_sdk_s_and_a_few_base_units_make_none() {
        let v = vectors();
        let templates = v["templates"].as_array().unwrap();
        assert!(templates.len() >= 20);
        for t in templates {
            let floor = big(&t["floorSqrtPrice"]);
            let top = big(&t["topSqrtPrice"]);
            assert_eq!(
                token_only_liquidity(TOTAL_SUPPLY, floor, top),
                Some(big(&t["launchLiquidity"])),
                "{}",
                t["startingMarketCap"]
            );
            // The launch's guard: the liquidity the first step must find in
            // the pool, and the supply's once the guard has been in and out
            // (what its rounding left in the pool is all that is missing).
            assert_eq!(
                token_only_liquidity(LAUNCH_GUARD_TOKENS, floor, top),
                Some(big(&t["guardLiquidity"])),
                "{}",
                t["startingMarketCap"]
            );
            let left_in_pool = (big(&t["guardTokensIn"]) - big(&t["guardTokensOut"])) as u64;
            assert!(left_in_pool <= 1 && big(&t["guardTokensIn"]) <= u128::from(LAUNCH_GUARD_TOKENS));
            assert_eq!(
                token_only_liquidity(TOTAL_SUPPLY - left_in_pool, floor, top),
                Some(big(&t["launchLiquidityAfterGuard"])),
                "{}",
                t["startingMarketCap"]
            );
        }
        assert_eq!(big(&v["constants"]["launchGuardTokens"]), u128::from(LAUNCH_GUARD_TOKENS));
        // Any number of tokens, on the floor. Where they are too few to make
        // any liquidity the SDK refuses; here that is 0.
        let cases = v["tokenOnlyLiquidity"].as_array().unwrap();
        assert!(cases.len() >= 30);
        let mut too_few = 0;
        for entry in cases {
            let floor = big(&entry["floorSqrtPrice"]);
            let top = big(&entry["topSqrtPrice"]);
            let tokens = big(&entry["tokens"]) as u64;
            let expected = if entry["refused"].is_null() {
                big(&entry["liquidity"])
            } else {
                assert_eq!(entry["refused"], "LiquidityIsZero");
                too_few += 1;
                0
            };
            assert_eq!(token_only_liquidity(tokens, floor, top), Some(expected), "{tokens} base units");
        }
        assert!(too_few >= 4);
        // At the planned floor one unit of liquidity takes 15 base units.
        let floor = sqrt_price_at_tick(-53_472).unwrap();
        let top = sqrt_price_at_tick(443_616).unwrap();
        assert_eq!(token_only_liquidity(14, floor, top), Some(0));
        assert_eq!(token_only_liquidity(15, floor, top), Some(1));
        assert_eq!(token_only_liquidity(0, floor, top), Some(0));
        assert_eq!(token_only_liquidity(1, top, floor), None);
        assert_eq!(token_only_liquidity(1, floor, floor), None);
    }

    #[test]
    fn a_position_s_sol_is_what_the_sdk_says_a_removal_pays() {
        let v = vectors();
        let cases = v["positionLamports"].as_array().unwrap();
        assert!(cases.len() >= 500);
        let (mut paid, mut refused) = (0, 0);
        for entry in cases {
            let floor = big(&entry["floorSqrtPrice"]);
            let top = big(&entry["topSqrtPrice"]);
            let price = big(&entry["sqrtPrice"]);
            let liquidity = big(&entry["liquidity"]);
            // An amount that doesn't fit 64 bits the SDK refuses.
            let expected = if entry["refused"].is_null() {
                let lamports = big(&entry["lamports"]);
                paid += usize::from(lamports > 0);
                Some(u64::try_from(lamports).unwrap())
            } else {
                assert_eq!(entry["refused"], "TypeCastFailed");
                refused += 1;
                None
            };
            // From the top's tick on DLMM Pro pays the whole range, so the
            // pull takes a price above the top as the top's.
            assert_eq!(
                position_lamports(liquidity, price.min(top), floor),
                expected,
                "liquidity {liquidity} at {price}"
            );
        }
        assert!(paid >= 300 && refused >= 10, "{paid} paid, {refused} refused");

        let floor = sqrt_price_at_tick(-53_472).unwrap();
        // The whole supply's position after a buy that moved the price: the
        // SOL in it is the buy's, after the fee, less what rounding keeps.
        let liquidity = 1_449_264_387_631u128;
        let bought = 2_955_000_000u64;
        let price = floor + (u128::from(bought) << 64) / liquidity;
        let held = position_lamports(liquidity, price, floor).unwrap();
        assert!(held <= bought && bought - held <= 1, "{held}");
        assert_eq!(position_lamports(liquidity, floor, floor), Some(0));
        assert_eq!(position_lamports(liquidity, floor - 1, floor), None);
        assert_eq!(position_lamports(u128::MAX, u128::MAX, 0), None);
    }

    #[test]
    fn the_fee_bytes_are_the_sdk_s() {
        let v = vectors();
        let cases = v["feeData"].as_array().unwrap();
        assert!(!cases.is_empty());
        for entry in cases {
            assert_eq!(number(&entry["baseFeeMode"]), i64::from(BASE_FEE_MARKET_CAP_LINEAR));
            assert_eq!(big(&entry["cliffFeeNumerator"]), u128::from(FEE_CLIFF_NUMERATOR));
            assert_eq!(big(&entry["reductionFactor"]), u128::from(FEE_REDUCTION_FACTOR));
            assert_eq!(number(&entry["schedulerExpirationDuration"]), i64::from(FEE_SCHEDULER_EXPIRATION));
            assert_eq!(number(&entry["numberOfPeriod"]), i64::from(FEE_NUMBER_OF_PERIODS));
            let step = number(&entry["sqrtPriceStepBps"]) as u32;
            let hex: String = base_fee_data(step).iter().map(|byte| format!("{byte:02x}")).collect();
            assert_eq!(hex, entry["data"].as_str().unwrap(), "step {step}");
        }
    }
}

#[cfg(test)]
mod properties {
    //! The liquidity a token amount makes, against its formula in exact
    //! integers of any size (step 10, part 2; the settings and the
    //! reference integer are in `crate::properties`).

    use super::*;
    use crate::properties::{settings, wide, Big};
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(settings(1_000))]

        /// `floor(floor(tokens * floor * top / (top - floor)) / 2^64)`
        /// wherever the product stays inside 256 bits and the first
        /// quotient inside 128, and `None` only where one of them doesn't.
        #[test]
        fn the_liquidity_of_a_token_amount_is_the_formula_s(
            tokens in prop_oneof![0u64..=TOTAL_SUPPLY, any::<u64>()],
            // DLMM Pro's prices lie between about 2^32 and 2^96; wider ones too.
            floor in prop_oneof![(1u128 << 32)..(1u128 << 96), 1u128..(1u128 << 70), 1u128..=u128::MAX / 2],
            width in prop_oneof![1u128..(1u128 << 96), 1u128..1_000_000, 1u128..=u128::MAX / 2],
        ) {
            let top = floor + width;
            let product = Big::from_u128(floor)
                .mul(&Big::from_u128(top))
                .mul(&Big::from_u128(u128::from(tokens)));
            let (quotient, _) = product.div_u128(width);
            let expected = (product.bits() <= 256)
                .then(|| quotient.to_u128())
                .flatten()
                .map(|scaled| scaled >> 64);
            prop_assert_eq!(token_only_liquidity(tokens, floor, top), expected);
        }

        #[test]
        fn an_empty_or_upside_down_range_has_no_liquidity(tokens in any::<u64>(), a in wide(), b in wide()) {
            let (high, low) = if a >= b { (a, b) } else { (b, a) };
            prop_assert_eq!(token_only_liquidity(tokens, high, low), None);
        }
    }
}
