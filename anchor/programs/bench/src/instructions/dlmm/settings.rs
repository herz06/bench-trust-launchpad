//! Bench's settings for Meteora DLMM Pro (`docs/dlmm-pro.md`, section 2,
//! item 1): its dedicated config, the DLMM Pro template, and the switch that
//! says which AMM new launches go to.
//!
//! The template's free values are the tick spacing, the floor tick, the fee
//! step and the size of the pull's temporary order. The admin passes them,
//! the program checks them against the starting market cap M0 in the global
//! settings and works out the rest (`math.rs`), so the settings can't
//! disagree with each other or with DLMM Pro's price grid.

use anchor_lang::prelude::*;
use anchor_lang::Discriminator;
use core::mem::{offset_of, size_of};

use super::math::{
    in_pool_bitmap, is_floor_tick, market_cap_at, order_capacity, sqrt_price_at_tick,
    target_increase_bps, tick_array_index, top_tick,
};
use crate::dlmm_pro::{self, accounts::DynamicConfig};
use crate::error::BenchError;
use crate::events::{DlmmConfigSet, DlmmTemplateSet, LaunchAmmSet};
use crate::instructions::is_fee_step;
use crate::state::{DlmmSettings, Global};
use crate::{AMM_DAMM_V2, AMM_DLMM_PRO, DLMM_POOL_CREATOR_SEED, DLMM_SETTINGS_SEED, GLOBAL_SEED};

/// Where a DLMM Pro dynamic config names its pool creator authority
/// (discriminator included), and how long the account is, both from the
/// interface file's `DynamicConfig`.
const CONFIG_POOL_CREATOR: usize = 8 + offset_of!(DynamicConfig, pool_creator_authority);
const CONFIG_LEN: usize = 8 + size_of::<DynamicConfig>();
const _: () = assert!(CONFIG_POOL_CREATOR == 24);
const _: () = assert!(CONFIG_LEN == 88);

/// The most a pull's temporary buy order may be: 0.01 SOL. A pull leaves a
/// position that holds less than twice the order as it is (`docs/dlmm-pro.md`,
/// section 2, item 4), so the order has to stay small. The tests of
/// 2026-11-20 used 0.001 SOL.
#[constant]
pub const MAX_DLMM_ORDER_LAMPORTS: u64 = 10_000_000;

/// Sets Bench's DLMM Pro config. The account must be DLMM Pro's, a dynamic
/// config (its discriminator says so: static configs are another account
/// type), and name this program's PDA `["dlmm_pool_creator"]` as its pool
/// creator authority, else `InvalidDlmmConfig`. So a config no launch could
/// use is refused here, not by the first launch. Creates the DLMM Pro
/// settings if this is the first of the two instructions that write them.
/// Emits `DlmmConfigSet`.
pub fn handle_set_dlmm_config(ctx: Context<SetDlmmConfig>) -> Result<()> {
    let dlmm_config = ctx.accounts.dlmm_config.key();
    let (pool_creator, _) = Pubkey::find_program_address(&[DLMM_POOL_CREATOR_SEED], &crate::ID);
    {
        let data = ctx.accounts.dlmm_config.try_borrow_data()?;
        require!(
            data.len() >= CONFIG_LEN
                && data.starts_with(DynamicConfig::DISCRIMINATOR)
                && data[CONFIG_POOL_CREATOR..CONFIG_POOL_CREATOR + 32] == pool_creator.to_bytes(),
            BenchError::InvalidDlmmConfig
        );
    }
    let settings = &mut ctx.accounts.dlmm_settings;
    settings.config = dlmm_config;
    settings.bump = ctx.bumps.dlmm_settings;
    emit!(DlmmConfigSet { dlmm_config });
    Ok(())
}

/// Sets the DLMM Pro template for the starting market cap M0 in the global
/// settings. Refused once the template is frozen (`TemplateIsFrozen`) and
/// before M0 is set (`LaunchSettingsNotSet`). Anything that doesn't follow
/// from M0 is `InvalidDlmmTemplate`:
/// - `floor_tick` is the usable tick at `tick_spacing` whose price is nearest
///   M0's exact starting price (the global settings' `sqrt_min_price`);
/// - the top is the highest usable tick, and the two tick arrays that hold
///   the floor and the top are different ones inside a pool's own bitmap, so
///   no launch needs a bitmap extension;
/// - `fee_sqrt_price_step_bps` is the fee step for the floor's own market
///   cap, by the rule DAMM v2's step follows (`is_fee_step`);
/// - `order_lamports` is above 0 and at most `MAX_DLMM_ORDER_LAMPORTS`, and
///   half of what such an order takes at the floor is at least one base unit.
///
/// The program works out the floor's price, the access rule's target and
/// the pull's sale itself. Emits `DlmmTemplateSet`.
pub fn handle_set_dlmm_template(
    ctx: Context<SetDlmmTemplate>,
    tick_spacing: u16,
    floor_tick: i32,
    fee_sqrt_price_step_bps: u32,
    order_lamports: u64,
) -> Result<()> {
    let global = &ctx.accounts.global;
    require!(!global.template_frozen, BenchError::TemplateIsFrozen);
    require!(global.has_template(), BenchError::LaunchSettingsNotSet);
    let starting_market_cap = global.starting_market_cap;

    require!(
        is_floor_tick(global.sqrt_min_price, tick_spacing, floor_tick),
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

/// Sets which AMM new launches go to: `AMM_DAMM_V2` or `AMM_DLMM_PRO`,
/// anything else is `InvalidLaunchAmm`. DLMM Pro only once its config and its
/// template are set, the template for the starting market cap the global
/// settings hold now (`LaunchAmmNotReady`). Tokens already live aren't
/// touched: each launch record says which AMM its token is on. Emits
/// `LaunchAmmSet`.
pub fn handle_set_launch_amm(ctx: Context<SetLaunchAmm>, launch_amm: u8) -> Result<()> {
    match launch_amm {
        AMM_DAMM_V2 => {}
        AMM_DLMM_PRO => {
            // The settings account may not exist yet: read it only here. It
            // is this program's (its address is checked, and so is its
            // owner) and carries the settings' discriminator.
            let account = &ctx.accounts.dlmm_settings;
            let starting_market_cap = ctx.accounts.global.starting_market_cap;
            let ready = *account.owner == crate::ID && {
                let data = account.try_borrow_data()?;
                DlmmSettings::try_deserialize(&mut &data[..])
                    .map(|settings| {
                        settings.has_config()
                            && settings.has_template()
                            && settings.starting_market_cap == starting_market_cap
                    })
                    .unwrap_or(false)
            };
            require!(ready, BenchError::LaunchAmmNotReady);
        }
        _ => return err!(BenchError::InvalidLaunchAmm),
    }
    ctx.accounts.global.launch_amm = launch_amm;
    emit!(LaunchAmmSet { launch_amm });
    Ok(())
}

#[derive(Accounts)]
pub struct SetDlmmConfig<'info> {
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
    /// CHECK: owned by DLMM Pro (checked here); its kind and its pool creator
    /// authority are checked by the instruction.
    #[account(owner = dlmm_pro::ID @ BenchError::InvalidDlmmConfig)]
    pub dlmm_config: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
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

#[derive(Accounts)]
pub struct SetLaunchAmm<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
    /// CHECK: the DLMM Pro settings' address (checked here). The account may
    /// not exist yet; the instruction reads it only when DLMM Pro is chosen.
    #[account(seeds = [DLMM_SETTINGS_SEED], bump)]
    pub dlmm_settings: UncheckedAccount<'info>,
}
