//! The template (`docs/creator-withdrawal-model.md`, Template;
//! `docs/dlmm-pro.md`, section 2, item 1): what every new token's pool on
//! Meteora DLMM Pro is created with. Bench's pools there are launch pools,
//! which need no config of Meteora's, so the template is all there is to
//! set.
//!
//! Its free values are the starting market cap M0, the tick spacing and the
//! size of the pull's temporary order. The admin also passes what follows
//! from them (M0's exact starting price, the floor tick, the fee step); the
//! program checks each against M0 and works out the rest (`math.rs`), so the
//! template can't disagree with itself or with DLMM Pro's price grid.
//!
//! The template applies to every pool created from then on: a sale that is
//! closed, and whose pool doesn't exist yet, launches with the template as
//! it is when its first step runs. A pool keeps the template it was created
//! with (`DlmmPool`). Freezing the template ends the admin's say over it.

use anchor_lang::prelude::*;

use super::math::{
    in_pool_bitmap, is_floor_tick, market_cap_at, order_capacity, sqrt_price_at_tick,
    target_increase_bps, tick_array_index, top_tick,
};
use crate::error::BenchError;
use crate::events::DlmmTemplateSet;
use crate::fee_schedule::{has_fee_step, is_fee_step, is_starting_sqrt_price};
use crate::state::{DlmmSettings, Global};
use crate::{DLMM_SETTINGS_SEED, GLOBAL_SEED};

/// The most a pull's temporary buy order may be: 0.01 SOL. A pull leaves a
/// position that holds less than twice the order as it is (`docs/dlmm-pro.md`,
/// section 2, item 4), so the order has to stay small. The tests of
/// 2026-11-20 used 0.001 SOL.
#[constant]
pub const MAX_DLMM_ORDER_LAMPORTS: u64 = 10_000_000;

/// Sets the template for a starting market cap of `starting_market_cap`
/// lamports (M0). Refused once the template is frozen (`TemplateIsFrozen`).
/// Anything that doesn't follow from M0 is `InvalidDlmmTemplate`:
/// - `starting_sqrt_price` is M0's exact starting price,
///   `floor(sqrt(M0 * 2^128 / TOTAL_SUPPLY))`: the price at which the whole
///   supply is worth M0 (`fee_schedule::is_starting_sqrt_price`). It is
///   checked and used here and not stored: a pool starts on a tick's price.
///   Not the floor's price (`floor_sqrt_price`), which is a tick's;
/// - M0 leaves the fee schedule room to fall: a fee step of 1 or more exists
///   for it, so M0 is at most 97,867.749250274 SOL
///   (`fee_schedule::has_fee_step`; `docs/creator-withdrawal-model.md`,
///   Template);
/// - `floor_tick` is the usable tick at `tick_spacing` whose price is nearest
///   that starting price: the floor, where every pool starts;
/// - the top is the highest usable tick, and the two tick arrays that hold
///   the floor and the top are different ones inside a pool's own bitmap, so
///   no launch needs a bitmap extension;
/// - `fee_sqrt_price_step_bps` is the fee step for the floor's own market
///   cap: the largest with `(10_000 + 19 * step)^2 * cap <= 98_240 SOL * 10^8`,
///   and at least 1 (`fee_schedule::is_fee_step`, `docs/fee-schedule.md`);
/// - `order_lamports` is above 0 and at most `MAX_DLMM_ORDER_LAMPORTS`, and
///   half of what such an order takes at the floor is at least one base unit.
///
/// The program works out the floor's price, the access rule's target and
/// the pull's sale itself. Emits `DlmmTemplateSet`.
pub fn handle_set_dlmm_template(
    ctx: Context<SetDlmmTemplate>,
    starting_market_cap: u64,
    starting_sqrt_price: u128,
    tick_spacing: u16,
    floor_tick: i32,
    fee_sqrt_price_step_bps: u32,
    order_lamports: u64,
) -> Result<()> {
    require!(!ctx.accounts.global.template_frozen, BenchError::TemplateIsFrozen);
    require!(
        is_starting_sqrt_price(starting_market_cap, starting_sqrt_price),
        BenchError::InvalidDlmmTemplate
    );
    require!(has_fee_step(starting_market_cap), BenchError::InvalidDlmmTemplate);
    require!(
        is_floor_tick(starting_sqrt_price, tick_spacing, floor_tick),
        BenchError::InvalidDlmmTemplate
    );
    let floor_sqrt_price = sqrt_price_at_tick(floor_tick).ok_or(BenchError::InvalidDlmmTemplate)?;
    let top = top_tick(tick_spacing);
    let floor_array_index = tick_array_index(floor_tick, tick_spacing);
    let top_array_index = tick_array_index(top, tick_spacing);
    require!(
        top > floor_tick
            && floor_array_index != top_array_index
            && in_pool_bitmap(floor_array_index)
            && in_pool_bitmap(top_array_index),
        BenchError::InvalidDlmmTemplate
    );
    let floor_market_cap = market_cap_at(floor_sqrt_price).ok_or(BenchError::InvalidDlmmTemplate)?;
    require!(
        is_fee_step(floor_market_cap, fee_sqrt_price_step_bps),
        BenchError::InvalidDlmmTemplate
    );
    let target = target_increase_bps(floor_sqrt_price, top).ok_or(BenchError::InvalidDlmmTemplate)?;
    require!(
        order_lamports > 0 && order_lamports <= MAX_DLMM_ORDER_LAMPORTS,
        BenchError::InvalidDlmmTemplate
    );
    let order_sale_tokens =
        order_capacity(order_lamports, floor_sqrt_price).ok_or(BenchError::InvalidDlmmTemplate)? / 2;
    require!(order_sale_tokens > 0, BenchError::InvalidDlmmTemplate);

    let settings = &mut ctx.accounts.dlmm_settings;
    settings.starting_market_cap = starting_market_cap;
    settings.tick_spacing = tick_spacing;
    settings.floor_tick = floor_tick;
    settings.top_tick = top;
    settings.floor_sqrt_price = floor_sqrt_price;
    settings.target_increase_bps = target;
    settings.fee_sqrt_price_step_bps = fee_sqrt_price_step_bps;
    settings.order_lamports = order_lamports;
    settings.order_sale_tokens = order_sale_tokens;
    settings.floor_array_index = floor_array_index;
    settings.top_array_index = top_array_index;
    settings.bump = ctx.bumps.dlmm_settings;
    emit!(DlmmTemplateSet {
        starting_market_cap,
        tick_spacing,
        floor_tick,
        top_tick: top,
        floor_sqrt_price,
        target_increase_bps: target,
        fee_sqrt_price_step_bps,
        order_lamports,
        order_sale_tokens,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SetDlmmTemplate<'info> {
    /// The admin; pays the settings account's rent the first time.
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
    #[account(
        init_if_needed,
        payer = admin,
        space = DlmmSettings::SPACE,
        seeds = [DLMM_SETTINGS_SEED],
        bump
    )]
    pub dlmm_settings: Account<'info, DlmmSettings>,
    pub system_program: Program<'info, System>,
}
