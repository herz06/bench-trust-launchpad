//! The launch settings (`docs/creator-withdrawal-model.md`, Template and
//! Closing the trusted sale, rule 6): Bench's DAMM v2 config, the template
//! (the starting market cap M0 and what follows from it), and the two one-way
//! switches: freezing the template and opening launches.
//!
//! M0 is the template's only free value. The admin passes the two numbers
//! that follow from it, the program checks them, and it computes the launch
//! liquidity itself, so the settings can't disagree with each other.
//!
//! A handler can't carry its instruction's name: `#[program]` re-exports those
//! at the crate root, and the clash is a warning that crashes the SBF compiler.

use anchor_lang::prelude::*;
use anchor_lang::Discriminator;

use crate::cp_amm;
use crate::error::BenchError;
use crate::events::{DammConfigSet, LaunchesOpened, TemplateFrozen, TemplateSet};
use crate::math::{token_only_liquidity, U256};
use crate::state::Global;
use crate::{
    DAMM_MAX_SQRT_PRICE, DAMM_POOL_CREATOR_SEED, FEE_NUMBER_OF_PERIODS, GLOBAL_SEED, TOTAL_SUPPLY,
};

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
/// Where DAMM v2's config account names its pool creator authority: after the
/// 8-byte discriminator and the 32-byte vault config key.
const CONFIG_POOL_CREATOR_START: usize = 40;
const CONFIG_POOL_CREATOR_END: usize = CONFIG_POOL_CREATOR_START + 32;
/// Where it says what kind of config it is: 0 for static, 1 for dynamic.
/// `launch` creates the pool with `initialize_pool_with_dynamic_config`, which
/// takes only a dynamic one.
const CONFIG_TYPE_OFFSET: usize = 202;
const CONFIG_TYPE_DYNAMIC: u8 = 1;
// Both offsets are those of DAMM v2's own layout (`anchor/idls/cp_amm.json`).
const _: () = assert!(
    8 + core::mem::offset_of!(cp_amm::accounts::Config, pool_creator_authority)
        == CONFIG_POOL_CREATOR_START
);
const _: () =
    assert!(8 + core::mem::offset_of!(cp_amm::accounts::Config, config_type) == CONFIG_TYPE_OFFSET);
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
fn is_starting_sqrt_price(m0: u64, sqrt_min_price: u128) -> bool {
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

/// Liquidity of the token-only launch position: the full supply between
/// `sqrt_min_price` and DAMM v2's maximum price (`math::token_only_liquidity`).
/// `None` if the price isn't below the maximum or the result leaves 128 bits.
fn template_liquidity(sqrt_min_price: u128) -> Option<u128> {
    token_only_liquidity(TOTAL_SUPPLY, sqrt_min_price, DAMM_MAX_SQRT_PRICE)
}

/// Sets `global.damm_config`. The account must be a dynamic DAMM v2 config
/// (owned by DAMM v2, with its discriminator, of the dynamic kind: byte 202)
/// that names this program's PDA `["damm_pool_creator"]` as its pool creator
/// authority (bytes 40..72 of the account), else `InvalidDammConfig`. So a
/// config no launch could use is refused here, not by the first launch.
/// Emits `DammConfigSet`.
pub fn handle_set_damm_config(ctx: Context<SetDammConfig>) -> Result<()> {
    let damm_config = ctx.accounts.damm_config.key();
    let (pool_creator, _) = Pubkey::find_program_address(&[DAMM_POOL_CREATOR_SEED], &crate::ID);
    {
        let data = ctx.accounts.damm_config.try_borrow_data()?;
        require!(
            data.len() > CONFIG_TYPE_OFFSET
                && data.starts_with(cp_amm::accounts::Config::DISCRIMINATOR)
                && data[CONFIG_POOL_CREATOR_START..CONFIG_POOL_CREATOR_END]
                    == pool_creator.to_bytes()
                && data[CONFIG_TYPE_OFFSET] == CONFIG_TYPE_DYNAMIC,
            BenchError::InvalidDammConfig
        );
    }
    ctx.accounts.global.damm_config = damm_config;
    emit!(DammConfigSet { damm_config });
    Ok(())
}

/// Sets the template. Refused once frozen (`TemplateIsFrozen`). Checks both
/// derived numbers against `starting_market_cap` (M0, lamports), else
/// `InvalidTemplate`:
/// - `sqrt_min_price` is `floor(sqrt(M0 * 2^128 / TOTAL_SUPPLY))`, i.e.
///   `s^2 <= floor(M0 * 2^128 / TOTAL_SUPPLY) < (s + 1)^2`;
/// - `fee_sqrt_price_step_bps` is the largest step with
///   `(10_000 + 19 * step)^2 * M0 <= 98_240 SOL * 10^8` (`docs/fee-schedule.md`),
///   and at least 1.
///
/// Computes and stores `launch_liquidity = floor(TOTAL_SUPPLY * sqrt_min_price
/// * DAMM_MAX_SQRT_PRICE / (DAMM_MAX_SQRT_PRICE - sqrt_min_price))`.
/// Emits `TemplateSet`.
pub fn handle_set_template(
    ctx: Context<ChangeLaunchSettings>,
    starting_market_cap: u64,
    sqrt_min_price: u128,
    fee_sqrt_price_step_bps: u32,
) -> Result<()> {
    let global = &mut ctx.accounts.global;
    require!(!global.template_frozen, BenchError::TemplateIsFrozen);
    require!(
        is_starting_sqrt_price(starting_market_cap, sqrt_min_price)
            && is_fee_step(starting_market_cap, fee_sqrt_price_step_bps),
        BenchError::InvalidTemplate
    );
    let launch_liquidity =
        template_liquidity(sqrt_min_price).ok_or(BenchError::InvalidTemplate)?;
    require!(launch_liquidity > 0, BenchError::InvalidTemplate);

    global.starting_market_cap = starting_market_cap;
    global.sqrt_min_price = sqrt_min_price;
    global.launch_liquidity = launch_liquidity;
    global.fee_sqrt_price_step_bps = fee_sqrt_price_step_bps;
    emit!(TemplateSet {
        starting_market_cap,
        sqrt_min_price,
        launch_liquidity,
        fee_sqrt_price_step_bps,
    });
    Ok(())
}

/// Freezes the template for good. Needs a template (`LaunchSettingsNotSet`);
/// a second call fails with `TemplateIsFrozen`. Emits `TemplateFrozen`.
pub fn handle_freeze_template(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    require!(!global.template_frozen, BenchError::TemplateIsFrozen);
    require!(global.has_template(), BenchError::LaunchSettingsNotSet);
    global.template_frozen = true;
    emit!(TemplateFrozen {});
    Ok(())
}

/// Opens launches for good. Needs the DAMM v2 config and the template
/// (`LaunchSettingsNotSet`) and the treasury (`TreasuryNotSet`); a second call
/// fails with `LaunchesAlreadyOpen`. Emits `LaunchesOpened`. Nothing in the
/// program sets the switch back.
///
/// The treasury, because setting it creates `["bench_fees"]`: no token can
/// then go live before the account Bench's half of the fees collects in
/// exists. Without it a half below the rent minimum goes to the owner, which
/// an owner could repeat with small claims.
pub fn handle_open_launches(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
    let global = &mut ctx.accounts.global;
    require!(!global.launches_open, BenchError::LaunchesAlreadyOpen);
    require!(
        global.has_damm_config() && global.has_template(),
        BenchError::LaunchSettingsNotSet
    );
    require!(global.has_treasury(), BenchError::TreasuryNotSet);
    global.launches_open = true;
    emit!(LaunchesOpened {});
    Ok(())
}

#[derive(Accounts)]
pub struct SetDammConfig<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
    /// CHECK: owned by DAMM v2 (checked here); its pool creator authority is
    /// checked by the instruction.
    #[account(owner = cp_amm::ID @ BenchError::InvalidDammConfig)]
    pub damm_config: UncheckedAccount<'info>,
}

/// Accounts of `set_template`, `freeze_template` and `open_launches`.
#[derive(Accounts)]
pub struct ChangeLaunchSettings<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

#[cfg(test)]
mod tests {
    //! The expected values come from Python's integers (`isqrt` and plain
    //! arithmetic), computed apart from this code.

    use super::*;

    const SOL: u64 = 1_000_000_000;

    /// (M0 in lamports, sqrt_min_price, fee step, launch liquidity).
    const TEMPLATES: &[(u64, u128, u32, u128)] = &[
        // 1 SOL
        (1_000_000_000, 127_294_627_672_696_395, 164_438, 2_673_187_181_130_919_343_016_006_900_862),
        // 5 SOL
        (5_000_000_000, 284_639_440_646_674_991, 73_248, 5_977_428_253_601_650_051_080_077_154_550),
        // 49.999999999 SOL
        (49_999_999_999, 900_108_944_350_802_587, 22_803, 18_902_287_831_581_606_727_798_144_793_747),
        // 50 SOL, the template: the SDK gives the same three numbers.
        (50_000_000_000, 900_108_944_359_803_676, 22_803, 18_902_287_831_770_629_596_802_439_841_552),
        // 50.000000001 SOL
        (50_000_000_001, 900_108_944_368_804_766, 22_803, 18_902_287_831_959_652_486_806_734_889_833),
        // 1,000 SOL
        (1_000_000_000_000, 4_025_409_573_488_193_887, 4_690, 84_533_601_047_547_119_643_218_226_092_629),
        // 10,000 SOL
        (10_000_000_000_000, 12_729_462_767_269_639_577, 1_123, 267_318_718_155_612_911_283_900_914_974_821),
        // 97,000 SOL
        (97_000_000_000_000, 39_645_686_483_273_928_714, 3, 832_559_416_565_372_160_754_479_942_420_621),
        // 2 lamports
        (2, 5_692_788_812_933, 3_688_718_519, 119_548_565_071_593_008_590_096_031),
        // 0.001 SOL
        (1_000_000, 4_025_409_573_488_193, 5_216_110, 84_533_601_043_256_348_048_016_000_216),
    ];

    #[test]
    fn the_derived_numbers_match_python() {
        for &(m0, sqrt, step, liquidity) in TEMPLATES {
            assert!(is_starting_sqrt_price(m0, sqrt), "sqrt for {m0}");
            assert!(is_fee_step(m0, step), "step for {m0}");
            assert_eq!(template_liquidity(sqrt), Some(liquidity), "liquidity for {m0}");
        }
    }

    #[test]
    fn a_neighbour_of_a_derived_number_is_refused() {
        for &(m0, sqrt, step, _) in TEMPLATES {
            assert!(!is_starting_sqrt_price(m0, sqrt - 1), "sqrt - 1 for {m0}");
            assert!(!is_starting_sqrt_price(m0, sqrt + 1), "sqrt + 1 for {m0}");
            assert!(!is_fee_step(m0, step - 1), "step - 1 for {m0}");
            assert!(!is_fee_step(m0, step + 1), "step + 1 for {m0}");
        }
    }

    #[test]
    fn another_market_cap_s_numbers_are_refused() {
        let (_, sqrt_50, step_50, _) = TEMPLATES[3];
        let (m0_1000, sqrt_1000, step_1000, _) = TEMPLATES[5];
        assert!(!is_starting_sqrt_price(m0_1000, sqrt_50));
        assert!(!is_fee_step(m0_1000, step_50));
        assert!(!is_starting_sqrt_price(50 * SOL, sqrt_1000));
        assert!(!is_fee_step(50 * SOL, step_1000));
    }

    #[test]
    fn zero_and_absurd_values_are_refused() {
        let (m0, sqrt, step, _) = TEMPLATES[3];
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
        assert!(template_liquidity(sqrt).is_some());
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
    fn the_liquidity_needs_a_price_below_damm_s_maximum() {
        assert_eq!(template_liquidity(DAMM_MAX_SQRT_PRICE), None);
        assert_eq!(template_liquidity(DAMM_MAX_SQRT_PRICE + 1), None);
        assert_eq!(template_liquidity(u128::MAX), None);
        assert_eq!(template_liquidity(0), Some(0));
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

        #[test]
        fn the_launch_liquidity_is_the_formula_s(m0 in 1_000_000_000u64..=10_000_000_000_000) {
            let price = ts_sqrt_min_price(m0);
            let expected = Big::from_u128(u128::from(TOTAL_SUPPLY))
                .mul(&Big::from_u128(price))
                .mul(&Big::from_u128(DAMM_MAX_SQRT_PRICE))
                .div_u128(DAMM_MAX_SQRT_PRICE - price)
                .0
                .to_u128();
            prop_assert_eq!(template_liquidity(price), expected);
        }
    }
}
