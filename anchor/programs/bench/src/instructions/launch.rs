//! The launch (`docs/creator-withdrawal-model.md`, Presale and launch 3–5 and
//! Closing the trusted sale; `docs/damm-v2.md`).
//!
//! One instruction, for anyone who pays the fee, with no parameter that
//! changes the outcome:
//! 1. creates the token's DAMM v2 pool through Bench's dedicated config, with
//!    the program-owned, token-only position holding the full supply;
//! 2. locks the position's anchor slice for good;
//! 3. buys with the whole presale, into the payout vault.
//!
//! Pool creation and the presale buy can't be separated: no transaction can
//! contain one without the other, so nobody trades in between.
//!
//! How DAMM v2's pool creation is fed (its `payer` pays every new account's
//! rent and signs the token transfers):
//! - `launch_payer`, a program address without data, is that payer. The fee
//!   payer lends it `rent_budget` lamports and gets back what's left.
//! - The token state approves `launch_payer` for the supply on the token
//!   vault, so DAMM v2 pulls the tokens straight from the vault.
//! - The token state is the pool's `creator`, so it owns the position's NFT.
//! - The position NFT's mint is a program address, so the position's address
//!   follows from the token's mint and the launch needs one signature.
//!
//! Lamports someone sent to any future address beforehand can't block the
//! launch: everything is measured as a difference.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{
    self, Approve, CloseAccount, Mint, Revoke, SyncNative, Token, TokenAccount,
};
use anchor_spl::token_2022::Token2022;

use crate::cp_amm::{
    self,
    types::{
        BaseFeeParameters, InitializeCustomizablePoolParameters, PoolFeeParameters,
        SwapParameters2,
    },
};
use crate::error::BenchError;
use crate::events::Launched;
use crate::state::{Global, LaunchRecord, SalePhase, TokenState};
use crate::{
    AMM_DAMM_V2, DAMM_POOL_CREATOR_SEED, GLOBAL_SEED, LAUNCH_PAYER_SEED, LAUNCH_SEED,
    LAUNCH_WSOL_SEED, PAYOUT_VAULT_SEED, POSITION_NFT_MINT_SEED, PRESALE_DUST_LAMPORTS,
    SALE_VAULT_SEED, TOKEN_STATE_SEED, TOKEN_VAULT_SEED, TOTAL_SUPPLY, WSOL_MINT,
};

/// DAMM v2's global maximum sqrt price (Q64.64): the top of every Bench pool's range.
pub const DAMM_MAX_SQRT_PRICE: u128 = 79_226_673_521_066_979_257_578_248_091;
/// DAMM v2's pool authority (its PDA `["pool_authority"]`).
pub const DAMM_POOL_AUTHORITY: Pubkey = pubkey!("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC");
/// DAMM v2's event authority (its PDA `["__event_authority"]`), which signs
/// its event CPIs. Checked by Bench too, wherever it is passed on.
pub const DAMM_EVENT_AUTHORITY: Pubkey = pubkey!("3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet");
/// The anchor is this fraction of the launch liquidity: 1e-4, locked for good.
pub const ANCHOR_DIVISOR: u128 = 10_000;
/// The pool may leave at most this many base units of the supply in the vault
/// (rounding in DAMM v2's liquidity math).
pub const SUPPLY_DUST: u64 = 1_000;

/// The fee schedule (`docs/fee-schedule.md`): 1.5% at the start, 19 steps of
/// 0.06% down to 0.36%, never expiring, by market cap (linear).
pub const FEE_CLIFF_NUMERATOR: u64 = 15_000_000;
pub const FEE_NUMBER_OF_PERIODS: u16 = 19;
pub const FEE_REDUCTION_FACTOR: u64 = 600_000;
pub const FEE_SCHEDULER_EXPIRATION: u32 = u32::MAX;
pub const FEE_MODE_MARKET_CAP_LINEAR: u8 = 3;

/// DAMM v2 activation type: timestamp.
const DAMM_ACTIVATION_TIMESTAMP: u8 = 1;
/// DAMM v2 collect fee mode: fees in token B (SOL) only.
const DAMM_COLLECT_FEE_ONLY_B: u8 = 1;
/// DAMM v2 swap mode: exact in.
const DAMM_SWAP_EXACT_IN: u8 = 0;

/// DAMM v2's 27-byte base fee for the market-cap scheduler: cliff fee (u64),
/// number of periods (u16), sqrt price step in bps (u32), expiration (u32),
/// reduction factor (u64), mode (u8), all little-endian.
pub fn base_fee_bytes(sqrt_price_step_bps: u32) -> [u8; 27] {
    let mut data = [0u8; 27];
    data[0..8].copy_from_slice(&FEE_CLIFF_NUMERATOR.to_le_bytes());
    data[8..10].copy_from_slice(&FEE_NUMBER_OF_PERIODS.to_le_bytes());
    data[10..14].copy_from_slice(&sqrt_price_step_bps.to_le_bytes());
    data[14..18].copy_from_slice(&FEE_SCHEDULER_EXPIRATION.to_le_bytes());
    data[18..26].copy_from_slice(&FEE_REDUCTION_FACTOR.to_le_bytes());
    data[26] = FEE_MODE_MARKET_CAP_LINEAR;
    data
}

pub fn handle_launch(ctx: Context<LaunchToken>, rent_budget: u64) -> Result<()> {
    let payer_bump = [ctx.bumps.launch_payer];
    let creator_bump = [ctx.bumps.pool_creator];
    let nft_bump = [ctx.bumps.position_nft_mint];
    let record_bump = ctx.bumps.launch_record;
    let payout_vault_bump = ctx.bumps.payout_vault;
    let a = ctx.accounts;
    let now = Clock::get()?.unix_timestamp;

    // A closed sale whose close hasn't lapsed, with the settings in place.
    require!(a.token_state.phase == SalePhase::Closed, BenchError::SaleNotClosed);
    require!(!a.token_state.close_lapsed(now), BenchError::CloseLapsed);
    require!(
        a.global.has_damm_config() && a.global.has_template(),
        BenchError::LaunchSettingsNotSet
    );
    // Anyone can send a launch, so the settings say which AMM it goes to
    // (`docs/dlmm-pro.md`): this one runs only while that is DAMM v2.
    require!(a.global.launch_amm == AMM_DAMM_V2, BenchError::WrongLaunchAmm);
    let presale_total = a.token_state.presale_total;
    require!(presale_total > 0, BenchError::EmptySale);

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let payer_seeds: &[&[u8]] = &[LAUNCH_PAYER_SEED, mint.as_ref(), &payer_bump];
    let creator_seeds: &[&[u8]] = &[DAMM_POOL_CREATOR_SEED, &creator_bump];
    let nft_seeds: &[&[u8]] = &[POSITION_NFT_MINT_SEED, mint.as_ref(), &nft_bump];

    let sqrt_min_price = a.global.sqrt_min_price;
    let liquidity = a.global.launch_liquidity;
    let anchor_liquidity = liquidity / ANCHOR_DIVISOR;
    let fee_step = a.global.fee_sqrt_price_step_bps;

    // 1. The fee payer lends DAMM v2's rent; the rest comes back in step 9.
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

    // 2. DAMM v2 pulls the supply from the vault with `launch_payer` as delegate.
    token::approve(
        CpiContext::new_with_signer(
            a.token_program.key(),
            Approve {
                to: a.token_vault.to_account_info(),
                delegate: a.launch_payer.to_account_info(),
                authority: a.token_state.to_account_info(),
            },
            &[state_seeds],
        ),
        TOTAL_SUPPLY,
    )?;

    // 3. The pool, through Bench's config: only this program's PDA can create
    //    it. Token-only: the price starts at the bottom of the range.
    cp_amm::cpi::initialize_pool_with_dynamic_config(
        CpiContext::new_with_signer(
            cp_amm::ID,
            cp_amm::cpi::accounts::InitializePoolWithDynamicConfig {
                creator: a.token_state.to_account_info(),
                position_nft_mint: a.position_nft_mint.to_account_info(),
                position_nft_account: a.position_nft_account.to_account_info(),
                payer: a.launch_payer.to_account_info(),
                pool_creator_authority: a.pool_creator.to_account_info(),
                config: a.damm_config.to_account_info(),
                pool_authority: a.pool_authority.to_account_info(),
                pool: a.pool.to_account_info(),
                position: a.position.to_account_info(),
                token_a_mint: a.mint.to_account_info(),
                token_b_mint: a.wsol_mint.to_account_info(),
                token_a_vault: a.damm_token_a_vault.to_account_info(),
                token_b_vault: a.damm_token_b_vault.to_account_info(),
                payer_token_a: a.token_vault.to_account_info(),
                payer_token_b: a.launch_wsol.to_account_info(),
                token_a_program: a.token_program.to_account_info(),
                token_b_program: a.token_program.to_account_info(),
                token_2022_program: a.token_2022_program.to_account_info(),
                system_program: a.system_program.to_account_info(),
                event_authority: a.damm_event_authority.to_account_info(),
                program: a.damm_program.to_account_info(),
            },
            &[creator_seeds, payer_seeds, nft_seeds],
        ),
        InitializeCustomizablePoolParameters {
            pool_fees: PoolFeeParameters {
                base_fee: BaseFeeParameters {
                    data: base_fee_bytes(fee_step),
                },
                compounding_fee_bps: 0,
                padding: 0,
                dynamic_fee: None,
            },
            sqrt_min_price,
            sqrt_max_price: DAMM_MAX_SQRT_PRICE,
            has_alpha_vault: false,
            liquidity,
            sqrt_price: sqrt_min_price,
            activation_type: DAMM_ACTIVATION_TIMESTAMP,
            collect_fee_mode: DAMM_COLLECT_FEE_ONLY_B,
            activation_point: None,
        },
    )?;

    // 4. The whole supply is in the position now (rounding dust aside), and
    //    nothing stays approved.
    a.token_vault.reload()?;
    if a.token_vault.delegate.is_some() {
        token::revoke(CpiContext::new_with_signer(
            a.token_program.key(),
            Revoke {
                source: a.token_vault.to_account_info(),
                authority: a.token_state.to_account_info(),
            },
            &[state_seeds],
        ))?;
    }
    require!(a.token_vault.amount <= SUPPLY_DUST, BenchError::SupplyNotInPool);

    // 5. The anchor: a slice of the position locked for good, so the pool
    //    never empties and the price can still move after a pull.
    cp_amm::cpi::permanent_lock_position(
        CpiContext::new_with_signer(
            cp_amm::ID,
            cp_amm::cpi::accounts::PermanentLockPosition {
                pool: a.pool.to_account_info(),
                position: a.position.to_account_info(),
                position_nft_account: a.position_nft_account.to_account_info(),
                signer: a.token_state.to_account_info(),
                event_authority: a.damm_event_authority.to_account_info(),
                program: a.damm_program.to_account_info(),
            },
            &[state_seeds],
        ),
        anchor_liquidity,
    )?;

    // 6. Wrap the presale: exactly the deposits, never the vault's rent or
    //    lamports someone sent to it.
    system_program::transfer(
        CpiContext::new_with_signer(
            a.system_program.key(),
            system_program::Transfer {
                from: a.sale_vault.to_account_info(),
                to: a.launch_wsol.to_account_info(),
            },
            &[sale_seeds],
        ),
        presale_total,
    )?;
    token::sync_native(CpiContext::new(
        a.token_program.key(),
        SyncNative {
            account: a.launch_wsol.to_account_info(),
        },
    ))?;
    a.launch_wsol.reload()?;
    a.payout_vault.reload()?;
    let wsol_before = a.launch_wsol.amount;
    let payout_before = a.payout_vault.amount;

    // 7. The presale buy, in the same instruction as the pool's creation.
    cp_amm::cpi::swap2(
        CpiContext::new_with_signer(
            cp_amm::ID,
            cp_amm::cpi::accounts::Swap2 {
                pool_authority: a.pool_authority.to_account_info(),
                pool: a.pool.to_account_info(),
                input_token_account: a.launch_wsol.to_account_info(),
                output_token_account: a.payout_vault.to_account_info(),
                token_a_vault: a.damm_token_a_vault.to_account_info(),
                token_b_vault: a.damm_token_b_vault.to_account_info(),
                token_a_mint: a.mint.to_account_info(),
                token_b_mint: a.wsol_mint.to_account_info(),
                payer: a.launch_payer.to_account_info(),
                token_a_program: a.token_program.to_account_info(),
                token_b_program: a.token_program.to_account_info(),
                referral_token_account: None,
                event_authority: a.damm_event_authority.to_account_info(),
                program: a.damm_program.to_account_info(),
            },
            &[payer_seeds],
        ),
        SwapParameters2 {
            amount_0: presale_total,
            amount_1: 1,
            swap_mode: DAMM_SWAP_EXACT_IN,
        },
    )?;

    // 8. The swap used the whole presale (dust aside) and bought tokens. Both
    //    are differences, so lamports sent beforehand don't count.
    a.launch_wsol.reload()?;
    a.payout_vault.reload()?;
    let used = wsol_before
        .checked_sub(a.launch_wsol.amount)
        .ok_or(BenchError::Overflow)?;
    let unused = presale_total
        .checked_sub(used)
        .ok_or(BenchError::PresaleNotFullyUsed)?;
    require!(unused <= PRESALE_DUST_LAMPORTS, BenchError::PresaleNotFullyUsed);
    let tokens_bought = a
        .payout_vault
        .amount
        .checked_sub(payout_before)
        .ok_or(BenchError::Overflow)?;
    require!(tokens_bought > 0, BenchError::NothingBought);

    // 9. Unwrap what's left. The presale's dust stays in the sale vault (it
    //    goes to the owner with their first claim or pull); the rest goes
    //    back to the fee payer.
    token::close_account(CpiContext::new_with_signer(
        a.token_program.key(),
        CloseAccount {
            account: a.launch_wsol.to_account_info(),
            destination: a.launch_payer.to_account_info(),
            authority: a.launch_payer.to_account_info(),
        },
        &[payer_seeds],
    ))?;
    if unused > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                a.system_program.key(),
                system_program::Transfer {
                    from: a.launch_payer.to_account_info(),
                    to: a.sale_vault.to_account_info(),
                },
                &[payer_seeds],
            ),
            unused,
        )?;
    }
    let rest = a.launch_payer.lamports();
    if rest > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                a.system_program.key(),
                system_program::Transfer {
                    from: a.launch_payer.to_account_info(),
                    to: a.payer.to_account_info(),
                },
                &[payer_seeds],
            ),
            rest,
        )?;
    }

    // 10. Live, exactly once.
    let pool = a.pool.key();
    let position = a.position.key();
    let record = &mut a.launch_record;
    record.mint = mint;
    record.pool = pool;
    record.position = position;
    record.launched_at = now;
    record.tokens_bought = tokens_bought;
    record.unpaid_tickets = a.token_state.depositors;
    record.bump = record_bump;
    record.payout_vault_bump = payout_vault_bump;
    record.position_nft_mint_bump = nft_bump[0];
    record.restart_pending = false;
    record.pulls = 0;
    record.last_pull_at = 0;
    record.amm = AMM_DAMM_V2;
    record.reserved = [0u8; 50];
    a.token_state.phase = SalePhase::Live;

    emit!(Launched {
        mint,
        pool,
        position,
        presale_total,
        tokens_bought,
        liquidity,
        anchor_liquidity,
    });
    Ok(())
}

/// Permissionless: any fee payer may send it. No ticket is read or written, so
/// the launch costs the same with 1 or 10,000 depositors.
#[derive(Accounts)]
pub struct LaunchToken<'info> {
    /// Pays the fee and the rent, and lends `rent_budget` for DAMM v2's accounts.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    /// The token's state: the vault's authority and, from now on, the owner of
    /// the position's NFT.
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The launch's record: exists once the token is live, so `launch` runs once.
    #[account(
        init,
        payer = payer,
        space = LaunchRecord::SPACE,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    /// The token's mint: token A of the pool.
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    /// Wrapped SOL: token B of the pool.
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// The full supply, which moves into the position.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The trusted sale's SOL.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The depositors' tokens, until `payout` hands them out.
    #[account(
        init,
        payer = payer,
        seeds = [PAYOUT_VAULT_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub payout_vault: Box<Account<'info, TokenAccount>>,
    /// DAMM v2's payer: a program address without data, empty before and after.
    #[account(
        mut,
        seeds = [LAUNCH_PAYER_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_payer: SystemAccount<'info>,
    /// The presale SOL as wrapped SOL; closed again before the instruction ends.
    #[account(
        init,
        payer = payer,
        seeds = [LAUNCH_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = launch_payer,
        token::token_program = token_program
    )]
    pub launch_wsol: Box<Account<'info, TokenAccount>>,
    /// CHECK: the PDA that is the pool creator authority of Bench's config;
    /// it only signs.
    #[account(seeds = [DAMM_POOL_CREATOR_SEED], bump)]
    pub pool_creator: UncheckedAccount<'info>,
    /// CHECK: the position NFT's mint, a program address; DAMM v2 creates it.
    #[account(
        mut,
        seeds = [POSITION_NFT_MINT_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub position_nft_mint: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's PDA for the NFT mint; it creates and checks it.
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: Bench's config (address checked); DAMM v2 checks its authority.
    #[account(address = global.damm_config @ BenchError::WrongDammConfig)]
    pub damm_config: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's pool authority (address checked).
    #[account(address = DAMM_POOL_AUTHORITY @ BenchError::WrongPoolAuthority)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the pool's PDA for this config and pair; DAMM v2 creates and checks it.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's PDA for the NFT mint; it creates and checks it.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the pool's token vault; DAMM v2 creates and checks it.
    #[account(mut)]
    pub damm_token_a_vault: UncheckedAccount<'info>,
    /// CHECK: the pool's SOL vault; DAMM v2 creates and checks it.
    #[account(mut)]
    pub damm_token_b_vault: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    /// The position NFT is a Token-2022 token.
    pub token_2022_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
    /// CHECK: DAMM v2's event authority (address checked).
    #[account(address = DAMM_EVENT_AUTHORITY @ BenchError::WrongEventAuthority)]
    pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program (address checked).
    #[account(address = cp_amm::ID @ BenchError::WrongDammProgram)]
    pub damm_program: UncheckedAccount<'info>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two addresses of DAMM v2 that Bench pins are its program addresses.
    #[test]
    fn damm_s_authorities_are_its_program_addresses() {
        let pda = |seed: &[u8]| Pubkey::find_program_address(&[seed], &cp_amm::ID).0;
        assert_eq!(pda(b"pool_authority"), DAMM_POOL_AUTHORITY);
        assert_eq!(pda(b"__event_authority"), DAMM_EVENT_AUTHORITY);
    }

    /// The SDK's `encodeFeeMarketCapSchedulerParams(15_000_000, 19, 22_803,
    /// u32::MAX, 600_000, FeeMarketCapSchedulerLinear)` (cp-amm-sdk 1.5.1).
    #[test]
    fn the_base_fee_bytes_match_the_sdk_s() {
        assert_eq!(
            base_fee_bytes(22_803),
            [
                192, 225, 228, 0, 0, 0, 0, 0, 19, 0, 19, 89, 0, 0, 255, 255, 255, 255, 192, 39,
                9, 0, 0, 0, 0, 0, 3
            ]
        );
    }
}
