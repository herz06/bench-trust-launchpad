//! Bench's fee schedule (`docs/fee-schedule.md`), and the two numbers a
//! template takes from its starting market cap M0, each with the check the
//! admin's value is held to: the starting price and the fee scheduler's step.
//!
//! The schedule is the same on both AMMs. Each encodes these constants its
//! own way (`instructions/launch.rs` for DAMM v2, `instructions/dlmm/math.rs`
//! for DLMM Pro), and each template takes its step by the same rule: DAMM
//! v2's from M0 itself, DLMM Pro's from M0 moved onto its price grid
//! (`instructions/settings.rs`, `instructions/dlmm/settings.rs`).

use anchor_lang::prelude::*;

use crate::math::U256;
use crate::TOTAL_SUPPLY;

/// The fee schedule (`docs/fee-schedule.md`): 1.5% at the start, 19 steps of
/// 0.06% down to 0.36%, never expiring, by market cap (linear).
pub const FEE_CLIFF_NUMERATOR: u64 = 15_000_000;
pub const FEE_NUMBER_OF_PERIODS: u16 = 19;
pub const FEE_REDUCTION_FACTOR: u64 = 600_000;
pub const FEE_SCHEDULER_EXPIRATION: u32 = u32::MAX;
pub const FEE_MODE_MARKET_CAP_LINEAR: u8 = 3;

/// The market cap at which the fee reaches its floor (`docs/fee-schedule.md`):
/// 98,240 SOL, in lamports. The fee step follows from it and M0. (The literal
/// carries its type because the IDL build evaluates the expression on its own,
/// where a bare number this large would be an `i32` out of range.)
#[constant]
pub const FEE_FLOOR_MARKET_CAP: u64 = 98_240_000_000_000_u64;
const _: () = assert!(FEE_FLOOR_MARKET_CAP == 98_240 * 1_000_000_000);

/// 100% in basis points.
const BPS: u128 = 10_000;
/// The step check's right-hand side: the floor's market cap times (100%)^2.
/// About 9.8e21, far inside 128 bits.
const FEE_STEP_LIMIT: u128 = FEE_FLOOR_MARKET_CAP as u128 * BPS * BPS;
/// Every valid starting price is below 2^74 (M0 is below 2^64 lamports and the
/// supply above 2^44 base units). The bound keeps the check's products inside
/// 256 bits.
const SQRT_MIN_PRICE_BITS: u32 = 74;

/// Whether `sqrt_min_price` is the starting price for a starting market cap
/// of `m0` lamports, as DAMM v2 stores prices:
/// `floor(sqrt(m0 * 2^128 / TOTAL_SUPPLY))`, lamports per base unit in Q64.64.
///
/// Checked without a square root or a division: with `s = sqrt_min_price`,
/// `s^2 * supply <= m0 * 2^128 < (s + 1)^2 * supply`.
pub(crate) fn is_starting_sqrt_price(m0: u64, sqrt_min_price: u128) -> bool {
    if m0 == 0 || sqrt_min_price >> SQRT_MIN_PRICE_BITS != 0 {
        return false;
    }
    let Some(next) = sqrt_min_price.checked_add(1) else {
        return false;
    };
    let target = U256::new(u128::from(m0), 0);
    let scaled = |s: u128| U256::mul_u128(s, s).checked_mul_u64(TOTAL_SUPPLY);
    match (scaled(sqrt_min_price), scaled(next)) {
        (Some(at), Some(above)) => at <= target && target < above,
        _ => false,
    }
}

/// Whether `step` is the fee scheduler's `sqrt_price_step_bps` for a starting
/// market cap of `m0` lamports (`docs/fee-schedule.md`):
/// `floor((sqrt(98,240 SOL / m0) - 1) * 10,000 / 19)`, so that the fee reaches
/// its floor after 19 steps, at a market cap of 98,240 SOL.
///
/// Checked without a square root: `step` is the largest whole number with
/// `(10,000 + 19 * step)^2 * m0 <= 98,240 SOL * 10,000^2`.
///
/// A step of 0 is refused: it would only fit an M0 within 0.4% of the floor's
/// market cap, and a scheduler that never steps.
///
/// Shared with the DLMM Pro template (`docs/dlmm-pro.md`), whose scheduler
/// takes the same step, there from its own starting market cap.
pub(crate) fn is_fee_step(m0: u64, step: u32) -> bool {
    if m0 == 0 || step == 0 {
        return false;
    }
    let periods = u128::from(FEE_NUMBER_OF_PERIODS);
    // 10,000 + 19 * step is below 2^37 for any 33-bit step, so its square is
    // below 2^74: neither line can overflow.
    let scaled = |step: u64| {
        let ratio = BPS + periods * u128::from(step);
        U256::mul_u128(ratio * ratio, u128::from(m0))
    };
    let limit = U256::from_u128(FEE_STEP_LIMIT);
    let step = u64::from(step);
    scaled(step) <= limit && limit < scaled(step + 1)
}

#[cfg(test)]
mod tests {
    //! The expected values come from Python's integers (`isqrt` and plain
    //! arithmetic), computed apart from this code.

    use super::*;

    const SOL: u64 = 1_000_000_000;

    /// (M0 in lamports, sqrt_min_price, fee step).
    const TEMPLATES: &[(u64, u128, u32)] = &[
        // 1 SOL
        (1_000_000_000, 127_294_627_672_696_395, 164_438),
        // 5 SOL
        (5_000_000_000, 284_639_440_646_674_991, 73_248),
        // 49.999999999 SOL
        (49_999_999_999, 900_108_944_350_802_587, 22_803),
        // 50 SOL, the template: the SDK gives the same two numbers.
        (50_000_000_000, 900_108_944_359_803_676, 22_803),
        // 50.000000001 SOL
        (50_000_000_001, 900_108_944_368_804_766, 22_803),
        // 1,000 SOL
        (1_000_000_000_000, 4_025_409_573_488_193_887, 4_690),
        // 10,000 SOL
        (10_000_000_000_000, 12_729_462_767_269_639_577, 1_123),
        // 97,000 SOL
        (97_000_000_000_000, 39_645_686_483_273_928_714, 3),
        // 2 lamports
        (2, 5_692_788_812_933, 3_688_718_519),
        // 0.001 SOL
        (1_000_000, 4_025_409_573_488_193, 5_216_110),
    ];

    #[test]
    fn the_derived_numbers_match_python() {
        for &(m0, sqrt, step) in TEMPLATES {
            assert!(is_starting_sqrt_price(m0, sqrt), "sqrt for {m0}");
            assert!(is_fee_step(m0, step), "step for {m0}");
        }
    }

    #[test]
    fn a_neighbour_of_a_derived_number_is_refused() {
        for &(m0, sqrt, step) in TEMPLATES {
            assert!(!is_starting_sqrt_price(m0, sqrt - 1), "sqrt - 1 for {m0}");
            assert!(!is_starting_sqrt_price(m0, sqrt + 1), "sqrt + 1 for {m0}");
            assert!(!is_fee_step(m0, step - 1), "step - 1 for {m0}");
            assert!(!is_fee_step(m0, step + 1), "step + 1 for {m0}");
        }
    }

    #[test]
    fn another_market_cap_s_numbers_are_refused() {
        let (_, sqrt_50, step_50) = TEMPLATES[3];
        let (m0_1000, sqrt_1000, step_1000) = TEMPLATES[5];
        assert!(!is_starting_sqrt_price(m0_1000, sqrt_50));
        assert!(!is_fee_step(m0_1000, step_50));
        assert!(!is_starting_sqrt_price(50 * SOL, sqrt_1000));
        assert!(!is_fee_step(50 * SOL, step_1000));
    }

    #[test]
    fn zero_and_absurd_values_are_refused() {
        let (m0, sqrt, step) = TEMPLATES[3];
        assert!(!is_starting_sqrt_price(0, sqrt));
        assert!(!is_starting_sqrt_price(0, 0));
        assert!(!is_fee_step(0, step));
        assert!(!is_fee_step(0, 0));
        assert!(!is_starting_sqrt_price(m0, 0));
        assert!(!is_starting_sqrt_price(m0, 1 << 74));
        assert!(!is_starting_sqrt_price(m0, u128::MAX));
        assert!(!is_fee_step(m0, 0));
        assert!(!is_fee_step(m0, u32::MAX));
    }

    /// The largest M0 lamports can express still has a starting price below
    /// the bound (Python: 17,289,002,471,137,101,386,520, 74 bits).
    #[test]
    fn the_largest_market_cap_stays_inside_the_bound() {
        let sqrt = 17_289_002_471_137_101_386_520;
        assert!(is_starting_sqrt_price(u64::MAX, sqrt));
        assert!(!is_starting_sqrt_price(u64::MAX, sqrt + 1));
        assert!(!is_starting_sqrt_price(u64::MAX, sqrt - 1));
    }

    /// Around the fee floor's market cap (Python): the step is 1 up to
    /// 97,867.749250274 SOL and 0 from the next lamport on; above 98,240 SOL
    /// no step fits at all. A market cap of 1 lamport would need a step past
    /// 32 bits.
    #[test]
    fn the_fee_step_ends_where_it_would_be_zero() {
        let last = 97_867_749_250_274;
        assert!(is_fee_step(last, 1));
        assert!(!is_fee_step(last + 1, 1));
        assert!(!is_fee_step(last + 1, 0));
        assert!(!is_fee_step(FEE_FLOOR_MARKET_CAP, 0));
        assert!(!is_fee_step(FEE_FLOOR_MARKET_CAP + 1, 0));
        assert!(!is_fee_step(FEE_FLOOR_MARKET_CAP + 1, 1));
        assert!(!is_fee_step(1, u32::MAX));
        assert!(is_fee_step(2, 3_688_718_519));
    }

    #[test]
    fn the_limit_is_the_floor_s_market_cap_in_bps_squared() {
        assert_eq!(FEE_STEP_LIMIT, 9_824_000_000_000_000_000_000);
        assert_eq!(FEE_NUMBER_OF_PERIODS, 19);
    }
}

#[cfg(test)]
mod properties {
    //! The template checks against the formula the app and the admin's
    //! scripts use (`app/lib/launch-template.ts`, `launchTemplate`), in exact
    //! integers (step 10, part 2; the settings are in `crate::properties`).

    use super::*;
    use crate::properties::{settings, Big};
    use proptest::prelude::*;

    /// `floor(sqrt(n))`, by bisection.
    fn isqrt(n: &Big) -> u128 {
        let (mut low, mut high) = (0u128, 1u128 << 100);
        while high - low > 1 {
            let mid = low + (high - low) / 2;
            if Big::from_u128(mid).mul(&Big::from_u128(mid)) <= *n {
                low = mid;
            } else {
                high = mid;
            }
        }
        low
    }

    /// `launchTemplate`'s starting price: `isqrt((M0 << 128) / TOTAL_SUPPLY)`.
    fn ts_sqrt_min_price(m0: u64) -> u128 {
        let shifted = Big::from_u128(u128::from(m0)).mul(&Big(vec![0, 0, 0, 0, 1]));
        isqrt(&shifted.div_u128(u128::from(TOTAL_SUPPLY)).0)
    }

    /// `launchTemplate`'s fee step: `(isqrt(98,240 SOL * 10^8 / M0) - 10,000) / 19`,
    /// or none below one step.
    fn ts_fee_step(m0: u64) -> Option<u128> {
        let top = isqrt(&Big::from_u128(u128::from(FEE_FLOOR_MARKET_CAP) * 100_000_000 / u128::from(m0)));
        let periods = u128::from(FEE_NUMBER_OF_PERIODS);
        (top >= 10_000 + periods).then(|| (top - 10_000) / periods)
    }

    proptest! {
        #![proptest_config(settings(1_000))]

        #[test]
        fn the_starting_price_check_takes_exactly_the_formula_s_price(
            m0 in prop_oneof![1_000_000_000u64..=10_000_000_000_000, 1u64..=u64::MAX],
        ) {
            let price = ts_sqrt_min_price(m0);
            prop_assert!(is_starting_sqrt_price(m0, price), "M0 {} refused its price {}", m0, price);
            prop_assert!(!is_starting_sqrt_price(m0, price + 1));
            prop_assert!(price == 0 || !is_starting_sqrt_price(m0, price - 1));
        }

        #[test]
        fn the_fee_step_check_takes_exactly_the_formula_s_step(
            // Around and above the floor's market cap too, where the formula
            // gives no step: about 97,868 SOL up.
            m0 in prop_oneof![
                1_000_000_000u64..=10_000_000_000_000,
                1u64..=FEE_FLOOR_MARKET_CAP,
                FEE_FLOOR_MARKET_CAP - 1_000_000_000_000..=FEE_FLOOR_MARKET_CAP + 1_000_000_000_000,
                FEE_FLOOR_MARKET_CAP..=u64::MAX,
            ],
        ) {
            match ts_fee_step(m0) {
                Some(step) if step >= 1 && step < u128::from(u32::MAX) => {
                    let step = step as u32;
                    prop_assert!(is_fee_step(m0, step), "M0 {} refused its step {}", m0, step);
                    prop_assert!(!is_fee_step(m0, step + 1));
                    prop_assert!(step == 1 || !is_fee_step(m0, step - 1));
                }
                // No step of the formula: the check takes none of the small ones either.
                None => {
                    for step in 0..64 {
                        prop_assert!(!is_fee_step(m0, step));
                    }
                }
                Some(_) => {}
            }
        }
    }
}
