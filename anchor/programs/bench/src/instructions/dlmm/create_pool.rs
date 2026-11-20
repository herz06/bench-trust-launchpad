//! The first step of a launch on Meteora DLMM Pro (`docs/dlmm-pro.md`,
//! section 2, item 2; `docs/creator-withdrawal-model.md`, Presale and launch
//! 3): the token's pool through Bench's dedicated config, empty and closed to
//! everyone but the token state, with the program's empty position from the
//! floor to the top. For anyone who pays the fee, with no parameter that
//! changes the outcome: the program builds every parameter of the pool itself
//! from Bench's DLMM Pro settings.
//!
//! Nothing can happen in the pool until the second step (`dlmm_launch`) puts
//! the supply in and makes the trusted sale's buy: only the token state may
//! add liquidity or place an order there, and DLMM Pro refuses a swap into a
//! pool without liquidity.
//!
//! How DLMM Pro's calls are fed, as in DAMM v2's launch:
//! - `launch_payer`, a program address without data, pays the rent of DLMM
//!   Pro's accounts. The fee payer lends it `rent_budget` lamports and gets
//!   back what's left.
//! - The token state is the pool's `creator` and the position's owner.
//! - The position NFT's mint is a program address, so the position's address
//!   follows from the token's mint and the launch needs one signature.
//!
//! Lamports someone sent to a future address beforehand can't block this:
//! DLMM Pro creates each account whatever it already holds (tested
//! 2026-11-20). They can make it cost more calls, which is why the launch is
//! two instructions.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{Mint, Token};
use anchor_spl::token_2022::Token2022;

use super::cpi::{Pool, Position};
use super::layout::{
    check_nft_account, check_oracle, check_position, check_tick_array, tick_price, BenchPool,
    ACTIVATION_BONDING_CURVE, ACTIVATION_OPEN, ACTIVATION_TIMESTAMP, BASE_FEE_MARKET_CAP_LINEAR,
    COLLECT_FEE_ONLY_Y, DLMM_EVENT_AUTHORITY, DLMM_POOL_AUTHORITY, EXTENSION_ACTIVATION_ACCESS,
};
use super::math::base_fee_data;
use crate::dlmm_pro::{
    self,
    types::{
        BaseFeeConfigParameters, InitializePoolWithDynamicParameters, PoolActivationInfoParameters,
        PoolActivationParameters, PoolFeeParameters, TickRange,
    },
};
use crate::error::BenchError;
use crate::events::DlmmPoolCreated;
use crate::state::{DlmmPool, DlmmSettings, Global, SalePhase, TokenState};
use crate::{
    AMM_DLMM_PRO, ASSOCIATED_TOKEN_PROGRAM, DLMM_ORDER_NFT_MINT_SEED, DLMM_POOL_CREATOR_SEED,
    DLMM_POOL_SEED, DLMM_POSITION_NFT_MINT_SEED, DLMM_SETTINGS_SEED, GLOBAL_SEED,
    LAUNCH_PAYER_SEED, TOKEN_STATE_SEED, WSOL_MINT,
};

/// The parameters of a Bench pool on DLMM Pro, every one of them:
/// - Bench's fee schedule in DLMM Pro's market-cap scheduler, with no
///   dynamic fee, and fees in wrapped SOL only;
/// - the floor's price as the starting price;
/// - activation by timestamp, from the pool's creation;
/// - the access extension: `token_state` the only address that may add and
///   remove liquidity (and place orders), nobody named for swaps, swaps open
///   from the start (an open slot), and everything else only once a swap
///   takes the price to `target_increase_bps` (a bonding-curve slot, whose
///   15 bytes are a "reached" byte, six of padding and the target).
pub(super) fn pool_parameters(
    token_state: Pubkey,
    tick_spacing: u16,
    floor_sqrt_price: u128,
    target_increase_bps: u64,
    fee_sqrt_price_step_bps: u32,
) -> InitializePoolWithDynamicParameters {
    let mut curve = [0u8; 15];
    curve[7..15].copy_from_slice(&target_increase_bps.to_le_bytes());
    InitializePoolWithDynamicParameters {
        pool_fees: PoolFeeParameters {
            base_fee_parameter: BaseFeeConfigParameters {
                base_fee_mode: BASE_FEE_MARKET_CAP_LINEAR,
                data: base_fee_data(fee_sqrt_price_step_bps),
            },
            dynamic_fee_parameter: None,
        },
        tick_spacing,
        collect_fee_mode: COLLECT_FEE_ONLY_Y,
        initial_sqrt_price: floor_sqrt_price,
        activation_type: ACTIVATION_TIMESTAMP,
        activation_point: None,
        extensions: EXTENSION_ACTIVATION_ACCESS,
        pool_activation: Some(PoolActivationParameters {
            whitelisted_swap: Pubkey::default(),
            whitelisted_add_liquidity: token_state,
            whitelisted_remove_liquidity: token_state,
            activations: [
                PoolActivationInfoParameters {
                    activation_mode: ACTIVATION_OPEN,
                    data: [0u8; 15],
                },
                PoolActivationInfoParameters {
                    activation_mode: ACTIVATION_BONDING_CURVE,
                    data: curve,
                },
            ],
        }),
    }
}

pub fn handle_dlmm_create_pool(ctx: Context<DlmmCreatePool>, rent_budget: u64) -> Result<()> {
    let payer_bump = [ctx.bumps.launch_payer];
    let creator_bump = [ctx.bumps.dlmm_pool_creator];
    let nft_bump = [ctx.bumps.position_nft_mint];
    let record_bump = ctx.bumps.dlmm_pool;
    let now = Clock::get()?.unix_timestamp;
    let a = &mut *ctx.accounts;

    // New launches go to DLMM Pro, the sale is closed and its close hasn't
    // lapsed, and the DLMM Pro settings are in place for the starting market
    // cap the global settings hold now.
    require!(a.global.launch_amm == AMM_DLMM_PRO, BenchError::WrongLaunchAmm);
    require!(a.token_state.phase == SalePhase::Closed, BenchError::SaleNotClosed);
    require!(!a.token_state.close_lapsed(now), BenchError::CloseLapsed);
    require!(
        a.dlmm_settings.has_config() && a.dlmm_settings.has_template(),
        BenchError::DlmmSettingsNotSet
    );
    require!(
        a.dlmm_settings.starting_market_cap == a.global.starting_market_cap,
        BenchError::DlmmTemplateStale
    );
    require!(a.token_state.presale_total > 0, BenchError::EmptySale);

    let mint = a.token_state.mint;
    let token_state_key = a.token_state.key();
    let pool_key = a.pool.key();
    let nft_mint_key = a.position_nft_mint.key();
    let payer_seeds: &[&[u8]] = &[LAUNCH_PAYER_SEED, mint.as_ref(), &payer_bump];
    let creator_seeds: &[&[u8]] = &[DLMM_POOL_CREATOR_SEED, &creator_bump];
    let nft_seeds: &[&[u8]] = &[DLMM_POSITION_NFT_MINT_SEED, mint.as_ref(), &nft_bump];

    let tick_spacing = a.dlmm_settings.tick_spacing;
    let floor_tick = a.dlmm_settings.floor_tick;
    let top_tick = a.dlmm_settings.top_tick;
    let floor_sqrt_price = a.dlmm_settings.floor_sqrt_price;
    let target = a.dlmm_settings.target_increase_bps;
    let floor_array_index = a.dlmm_settings.floor_array_index;
    let top_array_index = a.dlmm_settings.top_array_index;
    let order_lamports = a.dlmm_settings.order_lamports;
    let order_sale_tokens = a.dlmm_settings.order_sale_tokens;
    let parameters = pool_parameters(
        token_state_key,
        tick_spacing,
        floor_sqrt_price,
        target,
        a.dlmm_settings.fee_sqrt_price_step_bps,
    );

    // 1. The fee payer lends DLMM Pro's rent; the rest comes back in step 5.
    system_program::transfer(
        CpiContext::new(
            a.system_program.key(),
            system_program::Transfer {
                from: a.payer.to_account_info(),
                to: a.launch_payer.to_account_info(),
            },
        ),
        rent_budget,
    )?;

    let payer = a.payer.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let launch_payer = a.launch_payer.to_account_info();
    let pool_creator = a.dlmm_pool_creator.to_account_info();
    let config = a.dlmm_config.to_account_info();
    let position_nft_mint = a.position_nft_mint.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let position_info = a.position.to_account_info();
    let pool_info = a.pool.to_account_info();
    let oracle = a.oracle.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let dlmm_event_authority = a.dlmm_event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let token_2022 = a.token_2022_program.to_account_info();
    let associated_token_program = a.associated_token_program.to_account_info();
    let system = a.system_program.to_account_info();
    let pool = Pool {
        program: &dlmm_program,
        event_authority: &dlmm_event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        // A pool that doesn't exist yet has no bitmap extension.
        bitmap_extension: None,
    };
    let position = Position {
        position: &position_info,
        nft_account: &nft_account,
    };

    // 2. The pool, through Bench's config: the token state its creator, the
    //    program's PDA the config's pool creator authority.
    pool.initialize_pool_with_config(
        &config,
        &oracle,
        &token_state,
        &launch_payer,
        &pool_creator,
        &system,
        parameters,
        &[payer_seeds, creator_seeds],
    )?;

    // 3. The position, owned by the token state, from the floor to the top.
    //    Empty: the supply goes in with the trusted sale's buy.
    pool.open_position(
        &position_nft_mint,
        &position,
        &token_state,
        &launch_payer,
        &token_2022,
        &system,
        &associated_token_program,
        [&lower, &upper],
        TickRange {
            tick_lower_id: floor_tick,
            tick_upper_id: top_tick,
        },
        &[payer_seeds, nft_seeds],
    )?;

    // 4. What DLMM Pro created, read back before it is recorded: the pool is
    //    this token's, at the floor, empty, and closed to everyone but the
    //    token state; the position, its NFT, the tick arrays and the oracle
    //    are this pool's.
    let created = BenchPool::read(&pool_info)?;
    require!(
        created.token_x_mint == mint
            && created.token_y_mint == WSOL_MINT
            && created.reserve_x == reserve_x.key()
            && created.reserve_y == reserve_y.key()
            && created.creator == token_state_key
            && created.init_sqrt_price == floor_sqrt_price
            && created.sqrt_price == floor_sqrt_price
            && created.liquidity == 0
            && created.tick_spacing == tick_spacing
            && created.collect_fee_mode == COLLECT_FEE_ONLY_Y
            && !created.has_bitmap_extension
            && created.is_closed_to(&token_state_key)
            && created.target == target,
        BenchError::UnexpectedDlmmPool
    );
    check_position(&position_info, &pool_key, &nft_mint_key)?;
    check_nft_account(&nft_account, &nft_mint_key, &token_state_key)?;
    check_tick_array(&lower, &pool_key, floor_array_index)?;
    check_tick_array(&upper, &pool_key, top_array_index)?;
    check_oracle(&oracle, &pool_key)?;
    // The floor is where every pull must land, to the last digit: opening
    // the position wrote the floor tick into its tick array, and the price
    // DLMM Pro keeps for it there is the one Bench worked out.
    require!(
        tick_price(&lower, floor_tick)? == Some(floor_sqrt_price),
        BenchError::UnexpectedDlmmPool
    );

    // 5. Every lamport `launch_payer` still holds goes back to the fee payer.
    let rest = launch_payer.lamports();
    if rest > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                system.key(),
                system_program::Transfer {
                    from: launch_payer.clone(),
                    to: payer.clone(),
                },
                &[payer_seeds],
            ),
            rest,
        )?;
    }

    // 6. The token's DLMM Pro record: from here on these are its accounts.
    let record = &mut a.dlmm_pool;
    record.mint = mint;
    record.pool = pool_key;
    record.oracle = oracle.key();
    record.reserve_x = reserve_x.key();
    record.reserve_y = reserve_y.key();
    record.position = position_info.key();
    record.position_nft_account = nft_account.key();
    record.tick_array_lower = lower.key();
    record.tick_array_upper = upper.key();
    record.floor_sqrt_price = floor_sqrt_price;
    record.floor_tick = floor_tick;
    record.top_tick = top_tick;
    record.tick_spacing = tick_spacing;
    record.order_lamports = order_lamports;
    record.order_sale_tokens = order_sale_tokens;
    record.created_at = now;
    record.bump = record_bump;
    record.position_nft_mint_bump = nft_bump[0];
    // Found once here, so that no pull has to search for it.
    record.order_nft_mint_bump =
        Pubkey::find_program_address(&[DLMM_ORDER_NFT_MINT_SEED, mint.as_ref()], &crate::ID).1;
    record.reserved = [0u8; 64];

    emit_cpi!(DlmmPoolCreated {
        mint,
        pool: pool_key,
        position: position_info.key(),
        tick_spacing,
        floor_tick,
        top_tick,
        floor_sqrt_price,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct DlmmCreatePool<'info> {
    /// Pays the fee and the record's rent, and lends `rent_budget` for DLMM
    /// Pro's accounts. Anyone; Bench's payer in practice.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    #[account(seeds = [DLMM_SETTINGS_SEED], bump = dlmm_settings.bump)]
    pub dlmm_settings: Box<Account<'info, DlmmSettings>>,
    #[account(
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The token's DLMM Pro record: created here, so this step runs once.
    #[account(
        init,
        payer = payer,
        space = DlmmPool::SPACE,
        seeds = [DLMM_POOL_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub dlmm_pool: Box<Account<'info, DlmmPool>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// Pays DLMM Pro's rent; holds lamports only inside this instruction.
    #[account(
        mut,
        seeds = [LAUNCH_PAYER_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_payer: SystemAccount<'info>,
    /// CHECK: the pool creator authority of Bench's DLMM Pro config. It only
    /// signs. (Not named `pool_creator`, which is DAMM v2's in `launch`: a
    /// generated client makes one address helper per account name.)
    #[account(seeds = [DLMM_POOL_CREATOR_SEED], bump)]
    pub dlmm_pool_creator: UncheckedAccount<'info>,
    /// CHECK: Bench's DLMM Pro config (address checked); DLMM Pro reads it.
    #[account(address = dlmm_settings.config @ BenchError::WrongDlmmConfig)]
    pub dlmm_config: UncheckedAccount<'info>,
    /// CHECK: the position NFT's mint, a program address: created by DLMM
    /// Pro, signed for by seeds.
    #[account(
        mut,
        seeds = [DLMM_POSITION_NFT_MINT_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub position_nft_mint: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; read back by the instruction.
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; read back by the instruction.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; read back by the instruction.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; read back by the instruction.
    #[account(mut)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; the pool names it.
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; the pool names it.
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; read back by the instruction.
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: created by DLMM Pro; read back by the instruction.
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's pool authority (address checked).
    #[account(address = DLMM_POOL_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's event authority (address checked).
    #[account(address = DLMM_EVENT_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub dlmm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DLMM Pro program (address checked).
    #[account(address = dlmm_pro::ID @ BenchError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    /// CHECK: the Associated Token program (address checked).
    #[account(address = ASSOCIATED_TOKEN_PROGRAM @ BenchError::WrongDlmmAccount)]
    pub associated_token_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::InstructionData;
    use core::str::FromStr;
    use serde_json::Value;

    /// The pool's parameters, as the instruction data of
    /// `initialize_pool_with_dynamic_config`, are byte for byte what Meteora's
    /// SDK builds for the same pool (`spike/scripts/22-dlmm-vectors.ts`).
    #[test]
    fn the_pool_s_parameters_are_the_sdk_s_bytes() {
        let v: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/dlmm_math.vectors.json")).unwrap();
        let pools = v["pools"].as_array().unwrap();
        assert!(!pools.is_empty());
        for pool in pools {
            let closed_to = Pubkey::from_str(pool["closedTo"].as_str().unwrap()).unwrap();
            let parameters = pool_parameters(
                closed_to,
                pool["tickSpacing"].as_u64().unwrap() as u16,
                pool["floorSqrtPrice"].as_str().unwrap().parse().unwrap(),
                pool["targetIncreaseBps"].as_str().unwrap().parse().unwrap(),
                pool["feeSqrtPriceStepBps"].as_u64().unwrap() as u32,
            );
            let data = dlmm_pro::client::args::InitializePoolWithDynamicConfig { parameters }.data();
            let hex: String = data.iter().map(|byte| format!("{byte:02x}")).collect();
            assert_eq!(hex, pool["instructionData"].as_str().unwrap());
        }
    }
}
