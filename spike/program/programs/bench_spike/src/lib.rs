//! Devnet test harness for Bench's DAMM v2 launch. NOT Bench's program.
//!
//! It exists so scripts can create pools through Bench's devnet dynamic config,
//! whose pool creator authority is this program's PDA `[b"damm_pool_creator"]`.
//! One instruction does what Bench's `launch` will do on DAMM v2: create the
//! pool through the config (signed by the PDA), swap the presale in, and
//! permanently lock the anchor slice. The `owner` signer stands in for Bench's
//! vault and position PDAs. Only the spike payer may call it.

use anchor_lang::prelude::*;

declare_id!("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");

// CPI helpers generated from DAMM v2's IDL (idls/cp_amm.json, cp_amm 0.2.5).
declare_program!(cp_amm);

use cp_amm::types::{
    BaseFeeParameters, InitializeCustomizablePoolParameters, PoolFeeParameters, SwapParameters2,
};

/// The spike's payer wallet: the only signer allowed to use this harness.
pub const TEST_ADMIN: Pubkey = pubkey!("HnbaK9jQPW4SJ5iHxAZ5fkLQ6ZvdCxWo6iVd6eam6eHN");
/// Bench's devnet DAMM v2 dynamic config (created by Meteora 2026-11-08).
pub const BENCH_DEVNET_CONFIG: Pubkey = pubkey!("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/// Seed of the PDA that is the config's pool creator authority.
pub const POOL_CREATOR_SEED: &[u8] = b"damm_pool_creator";

/// DAMM v2 activation type: timestamp.
const ACTIVATION_TIMESTAMP: u8 = 1;
/// DAMM v2 collect fee mode: fees in token B (SOL) only.
const COLLECT_FEE_ONLY_B: u8 = 1;
/// DAMM v2 swap mode: exact in.
const SWAP_EXACT_IN: u8 = 0;

#[program]
pub mod bench_spike {
    use super::*;

    /// Creates a DAMM v2 pool through Bench's dynamic config, signed by the
    /// pool-creator PDA; then, if asked, swaps the presale in and permanently
    /// locks an anchor slice of the position. All in this one instruction.
    pub fn launch_test(ctx: Context<LaunchTest>, params: LaunchTestParams) -> Result<()> {
        let a = &ctx.accounts;
        let bump = [ctx.bumps.pool_creator];
        let signer_seeds: &[&[&[u8]]] = &[&[POOL_CREATOR_SEED, &bump]];

        // 1. The pool, through the config: the PDA signs as pool creator authority.
        cp_amm::cpi::initialize_pool_with_dynamic_config(
            CpiContext::new_with_signer(
                cp_amm::ID,
                cp_amm::cpi::accounts::InitializePoolWithDynamicConfig {
                    creator: a.owner.to_account_info(),
                    position_nft_mint: a.position_nft_mint.to_account_info(),
                    position_nft_account: a.position_nft_account.to_account_info(),
                    payer: a.owner.to_account_info(),
                    pool_creator_authority: a.pool_creator.to_account_info(),
                    config: a.config.to_account_info(),
                    pool_authority: a.pool_authority.to_account_info(),
                    pool: a.pool.to_account_info(),
                    position: a.position.to_account_info(),
                    token_a_mint: a.token_a_mint.to_account_info(),
                    token_b_mint: a.token_b_mint.to_account_info(),
                    token_a_vault: a.token_a_vault.to_account_info(),
                    token_b_vault: a.token_b_vault.to_account_info(),
                    payer_token_a: a.owner_token_a.to_account_info(),
                    payer_token_b: a.owner_token_b.to_account_info(),
                    token_a_program: a.token_a_program.to_account_info(),
                    token_b_program: a.token_b_program.to_account_info(),
                    token_2022_program: a.token_2022_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
                signer_seeds,
            ),
            InitializeCustomizablePoolParameters {
                pool_fees: PoolFeeParameters {
                    base_fee: BaseFeeParameters {
                        data: params.base_fee,
                    },
                    compounding_fee_bps: 0,
                    padding: 0,
                    dynamic_fee: None,
                },
                sqrt_min_price: params.sqrt_min_price,
                sqrt_max_price: params.sqrt_max_price,
                has_alpha_vault: false,
                liquidity: params.liquidity,
                // Token-only position: the price starts at the bottom of the range.
                sqrt_price: params.sqrt_min_price,
                activation_type: ACTIVATION_TIMESTAMP,
                collect_fee_mode: COLLECT_FEE_ONLY_B,
                activation_point: None,
            },
        )?;

        // 2. The presale buy, in the same instruction (owner's WSOL in, tokens out).
        if params.presale_amount > 0 {
            cp_amm::cpi::swap2(
                CpiContext::new(
                    cp_amm::ID,
                    cp_amm::cpi::accounts::Swap2 {
                        pool_authority: a.pool_authority.to_account_info(),
                        pool: a.pool.to_account_info(),
                        input_token_account: a.owner_token_b.to_account_info(),
                        output_token_account: a.owner_token_a.to_account_info(),
                        token_a_vault: a.token_a_vault.to_account_info(),
                        token_b_vault: a.token_b_vault.to_account_info(),
                        token_a_mint: a.token_a_mint.to_account_info(),
                        token_b_mint: a.token_b_mint.to_account_info(),
                        payer: a.owner.to_account_info(),
                        token_a_program: a.token_a_program.to_account_info(),
                        token_b_program: a.token_b_program.to_account_info(),
                        referral_token_account: None,
                        event_authority: a.event_authority.to_account_info(),
                        program: a.damm_program.to_account_info(),
                    },
                ),
                SwapParameters2 {
                    amount_0: params.presale_amount,
                    amount_1: params.presale_min_out,
                    swap_mode: SWAP_EXACT_IN,
                },
            )?;
        }

        // 3. The anchor: a permanently locked slice of the position.
        if params.anchor_liquidity > 0 {
            cp_amm::cpi::permanent_lock_position(
                CpiContext::new(
                    cp_amm::ID,
                    cp_amm::cpi::accounts::PermanentLockPosition {
                        pool: a.pool.to_account_info(),
                        position: a.position.to_account_info(),
                        position_nft_account: a.position_nft_account.to_account_info(),
                        signer: a.owner.to_account_info(),
                        event_authority: a.event_authority.to_account_info(),
                        program: a.damm_program.to_account_info(),
                    },
                ),
                params.anchor_liquidity,
            )?;
        }
        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LaunchTestParams {
    /// The 27-byte DAMM v2 base fee (market-cap scheduler) as encoded by the SDK.
    pub base_fee: [u8; 27],
    pub sqrt_min_price: u128,
    pub sqrt_max_price: u128,
    /// Liquidity of the token-only position (from the SDK's single-side quote).
    pub liquidity: u128,
    /// Lamports of WSOL to swap in as the presale (0 = no presale).
    pub presale_amount: u64,
    pub presale_min_out: u64,
    /// Liquidity to lock permanently (0 = no anchor).
    pub anchor_liquidity: u128,
}

#[derive(Accounts)]
pub struct LaunchTest<'info> {
    /// Fee payer; must be the spike payer (test harness guard).
    #[account(mut, address = TEST_ADMIN @ SpikeError::NotTestAdmin)]
    pub payer: Signer<'info>,
    /// Stands in for Bench's vault and position PDAs: supplies the tokens,
    /// owns the position and pays the presale.
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: PDA that signs as the config's pool creator authority; holds nothing.
    #[account(seeds = [POOL_CREATOR_SEED], bump)]
    pub pool_creator: UncheckedAccount<'info>,
    /// Fresh keypair for the position NFT mint (DAMM v2 requires it to sign).
    #[account(mut)]
    pub position_nft_mint: Signer<'info>,
    /// CHECK: created and validated by DAMM v2.
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: Bench's devnet config; DAMM v2 checks its pool creator authority.
    #[account(address = BENCH_DEVNET_CONFIG @ SpikeError::WrongConfig)]
    pub config: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's pool authority, validated by DAMM v2.
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the config pool's PDA, created and validated by DAMM v2.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the position PDA, created and validated by DAMM v2.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: token A (Bench's mint), validated by DAMM v2.
    pub token_a_mint: UncheckedAccount<'info>,
    /// CHECK: token B (WSOL), validated by DAMM v2.
    pub token_b_mint: UncheckedAccount<'info>,
    /// CHECK: created and validated by DAMM v2.
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: created and validated by DAMM v2.
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: the owner's token A account (pool deposit and presale output).
    #[account(mut)]
    pub owner_token_a: UncheckedAccount<'info>,
    /// CHECK: the owner's WSOL account (1-lamport pool minimum and presale input).
    #[account(mut)]
    pub owner_token_b: UncheckedAccount<'info>,
    /// CHECK: token program for token A, validated by DAMM v2.
    pub token_a_program: UncheckedAccount<'info>,
    /// CHECK: token program for token B, validated by DAMM v2.
    pub token_b_program: UncheckedAccount<'info>,
    /// CHECK: Token-2022 program (position NFT), validated by DAMM v2.
    pub token_2022_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: DAMM v2's event authority, validated by DAMM v2.
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program itself.
    #[account(address = cp_amm::ID @ SpikeError::WrongDammProgram)]
    pub damm_program: UncheckedAccount<'info>,
}

#[error_code]
pub enum SpikeError {
    #[msg("Only the spike payer may call this test instruction")]
    NotTestAdmin,
    #[msg("Not Bench's devnet DAMM v2 config")]
    WrongConfig,
    #[msg("Not the DAMM v2 program")]
    WrongDammProgram,
}
