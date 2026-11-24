//! The launch settings (`docs/creator-withdrawal-model.md`, Template and
//! Closing the trusted sale, rule 6): Bench's DAMM v2 config, the template
//! (the starting market cap M0 and what follows from it), and the two one-way
//! switches: freezing the template and opening launches.
//!
//! M0 is the template's only free value. The admin passes the two numbers
//! that follow from it, the program checks them (`fee_schedule.rs`), and it
//! computes the launch liquidity itself, so the settings can't disagree with
//! each other.
//!
//! A handler can't carry its instruction's name: `#[program]` re-exports those
//! at the crate root, and the clash is a warning that crashes the SBF compiler.

use anchor_lang::prelude::*;
use anchor_lang::Discriminator;

use crate::cp_amm;
use crate::error::BenchError;
use crate::events::{DammConfigSet, LaunchesOpened, TemplateFrozen, TemplateSet};
use crate::fee_schedule::{is_fee_step, is_starting_sqrt_price};
use crate::math::token_only_liquidity;
use crate::state::Global;
use crate::{DAMM_MAX_SQRT_PRICE, DAMM_POOL_CREATOR_SEED, GLOBAL_SEED, TOTAL_SUPPLY};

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
    fn the_launch_liquidity_matches_python() {
        for &(m0, sqrt, _, liquidity) in TEMPLATES {
            assert_eq!(template_liquidity(sqrt), Some(liquidity), "liquidity for {m0}");
        }
    }

    /// The starting price of the largest M0 lamports can express (Python:
    /// 17,289,002,471,137,101,386,520) still has a launch liquidity.
    #[test]
    fn the_largest_market_cap_has_a_launch_liquidity() {
        assert!(template_liquidity(17_289_002_471_137_101_386_520).is_some());
    }

    #[test]
    fn the_liquidity_needs_a_price_below_damm_s_maximum() {
        assert_eq!(template_liquidity(DAMM_MAX_SQRT_PRICE), None);
        assert_eq!(template_liquidity(DAMM_MAX_SQRT_PRICE + 1), None);
        assert_eq!(template_liquidity(u128::MAX), None);
        assert_eq!(template_liquidity(0), Some(0));
    }
}

#[cfg(test)]
mod properties {
    //! The launch liquidity against the formula the app and the admin's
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

    proptest! {
        #![proptest_config(settings(1_000))]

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
