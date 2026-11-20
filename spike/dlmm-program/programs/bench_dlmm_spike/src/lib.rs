//! Test harness for Bench's launch, fee claim and pull on Meteora DLMM Pro,
//! made by CPI from a program. NOT Bench's program.
//!
//! It is laid out like Bench's program (`anchor/programs/bench`), so what it
//! measures is what Bench's program would meet: `token_state` (a data
//! account per owner) signs every pool call, owns the position and is the
//! only address the pool lets add or remove liquidity; `token_vault` holds
//! the supply; `sale_vault` the SOL; `launch_payer` (no data) pays DLMM Pro's
//! rent at the launch; `pull_wsol` is the wrapped-SOL account made and closed
//! inside each pull; `bench_fees` collects Bench's half of the fees.
//!
//! - `launch`: the closed pool (a launch pool, or one through Bench's config),
//!   the position, the whole supply and the trusted sale's buy. In one
//!   instruction, or in two stages: the pool and position (closed and empty),
//!   then the supply and the buy together.
//! - `pull`: behind the owner's passkey, in one instruction: claim and split
//!   the fees, remove everything, a buy order at the floor, a small sale into
//!   it, the order cancelled and closed, the tokens back, the SOL to the owner.
//! - `claim_fees`: claim and split the fees.
//! - `rescue` (test only): everything out of a test pool to its admin.
//!
//! Only the wallet that set a test token up (`set_up`) may launch or rescue it.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, InitializeAccount3, Mint, SyncNative, Token, TokenAccount, TransferChecked};
use anchor_spl::token_2022::Token2022;

mod dlmm;
mod passkey;

use dlmm_pro::types::{InitializePoolWithDynamicParameters, TickRange};
use passkey::{
    check_expiry, load_passkey_signature, pull_challenge, pull_key_challenge, require_top_level,
    verify_webauthn, ClientData, INSTRUCTIONS_SYSVAR_ID,
};

declare_id!("6hxrECu8UVpLSQGrnRHkN3VSrUjKQAjLC1Gou5fbagyw");

// CPI types from Meteora's own interface file (SDK 0.1.3, idls/dlmm_pro.json).
declare_program!(dlmm_pro);

pub const TOKEN_STATE_SEED: &[u8] = b"token_state";
pub const TOKEN_VAULT_SEED: &[u8] = b"token_vault";
pub const SALE_VAULT_SEED: &[u8] = b"sale_vault";
pub const LAUNCH_SEED: &[u8] = b"launch";
pub const LAUNCH_PAYER_SEED: &[u8] = b"launch_payer";
pub const LAUNCH_WSOL_SEED: &[u8] = b"launch_wsol";
/// The token account that proves to DLMM Pro that `launch_payer` holds the token.
pub const LAUNCH_TOKENS_SEED: &[u8] = b"launch_tokens";
pub const PAYOUT_VAULT_SEED: &[u8] = b"payout_vault";
pub const POSITION_NFT_MINT_SEED: &[u8] = b"position_nft_mint";
pub const ORDER_NFT_MINT_SEED: &[u8] = b"order_nft_mint";
pub const PULL_WSOL_SEED: &[u8] = b"pull_wsol";
pub const BENCH_FEES_SEED: &[u8] = b"bench_fees";
/// DLMM Pro's activation slots (the SDK's `ActivationMode`): open, and open
/// once a swap reaches a target price.
const ACTIVATION_OPEN: u8 = 0;
const ACTIVATION_BONDING_CURVE: u8 = 1;
/// floor(sqrt(1.0001) * 2^32).
const SQRT_TICK_Q32: u128 = 4_295_182_038;
pub const PULL_KEYS_SEED: &[u8] = b"pull_keys";
/// The PDA a Bench config of DLMM Pro would name as its pool creator authority.
pub const DLMM_POOL_CREATOR_SEED: &[u8] = b"dlmm_pool_creator";
pub const MAX_PULL_KEYS: usize = 4;

pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const DLMM_POOL_AUTHORITY: Pubkey = pubkey!("FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru");
/// DLMM Pro's `["__event_authority"]`.
pub const DLMM_EVENT_AUTHORITY: Pubkey = pubkey!("6D8NF9HL6eTrheURXz9fLvrL1L7Uzfy5JAA2bCAUEN13");
pub const MEMO_PROGRAM_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Pubkey = pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
/// DLMM Pro's `PoolExtension.ActivationAccess` bit.
const EXTENSION_ACTIVATION_ACCESS: u8 = 1 << 1;
/// A token account's size.
const TOKEN_ACCOUNT_LEN: usize = 165;
/// Base units of rounding the supply may leave in the vault (as Bench's `SUPPLY_DUST`).
const SUPPLY_DUST: u64 = 1_000;

#[program]
pub mod bench_dlmm_spike {
    use super::*;

    /// A test token's addresses: its state (owner, mint, admin) and its
    /// vault, into which the script then mints the supply.
    pub fn set_up(ctx: Context<SetUp>) -> Result<()> {
        let state = &mut ctx.accounts.token_state;
        state.owner = ctx.accounts.owner.key();
        state.mint = ctx.accounts.mint.key();
        state.admin = ctx.accounts.payer.key();
        state.bump = ctx.bumps.token_state;
        state.vault_bump = ctx.bumps.token_vault;
        state.sale_vault_bump = ctx.bumps.sale_vault;
        state.live = false;
        Ok(())
    }

    /// The owner's first pull key, proven by a WebAuthn assertion of that key
    /// in the secp256r1 instruction directly before (as Bench's program).
    pub fn register_pull_key(
        ctx: Context<RegisterPullKey>,
        key: [u8; 33],
        expires_at: i64,
        client_data: ClientData,
    ) -> Result<()> {
        check_expiry(expires_at)?;
        let (signer_key, message) = load_passkey_signature(&ctx.accounts.instructions.to_account_info())?;
        require!(signer_key == key, SpikeError::WrongPasskey);
        let challenge = pull_key_challenge(ctx.program_id, ctx.accounts.owner.key, &key, expires_at);
        verify_webauthn(&message, &challenge, &client_data)?;
        let pull_keys = &mut ctx.accounts.pull_keys;
        pull_keys.owner = ctx.accounts.owner.key();
        pull_keys.keys = [[0u8; 33]; MAX_PULL_KEYS];
        pull_keys.keys[0] = key;
        pull_keys.key_count = 1;
        pull_keys.pull_counter = 0;
        pull_keys.bump = ctx.bumps.pull_keys;
        Ok(())
    }

    pub fn launch<'info>(ctx: Context<'info, Launch<'info>>, params: LaunchParams) -> Result<()> {
        handle_launch(ctx, params)
    }

    pub fn pull(ctx: Context<Pull>, params: PullParams) -> Result<()> {
        handle_pull(ctx, params)
    }

    pub fn claim_fees(ctx: Context<ClaimFees>) -> Result<()> {
        handle_claim_fees(ctx)
    }

    pub fn rescue(ctx: Context<Rescue>) -> Result<()> {
        handle_rescue(ctx)
    }
}

// ------------------------------------------------------------------- launch

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum LaunchStage {
    /// Pool, position, supply and the sale's buy in this one instruction.
    All,
    /// The pool and the position: closed and empty, nothing anyone can do with it.
    CreatePool,
    /// The supply and the sale's buy, together.
    FillAndBuy,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum PoolKind {
    /// A launch pool: no config; its payer must hold both tokens.
    LaunchPool,
    /// Through Bench's dynamic config, signed by `["dlmm_pool_creator"]`.
    Config,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LaunchParams {
    pub stage: LaunchStage,
    pub kind: PoolKind,
    /// Lent to `launch_payer` for DLMM Pro's accounts; what is left comes back.
    pub rent_budget: u64,
    /// The trusted sale's SOL, in `sale_vault`, bought with at the launch.
    pub presale_total: u64,
    /// DLMM Pro's pool parameters as the SDK encodes them (Borsh). The
    /// program checks that they close the pool to everyone but `token_state`.
    pub pool_parameters: Vec<u8>,
    /// The floor tick and the top tick: the position's one range.
    pub tick_lower: i32,
    pub tick_upper: i32,
    /// The pull's temporary buy order at the floor, in lamports (per template).
    pub order_lamports: u64,
}

#[derive(Accounts)]
pub struct Launch<'info> {
    /// The test token's admin: pays the fee and the rent, lends `rent_budget`.
    #[account(mut, address = token_state.admin @ SpikeError::NotAdmin)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()], bump = token_state.bump)]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + LaunchRecord::INIT_SPACE,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ SpikeError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ SpikeError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.vault_bump)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.sale_vault_bump)]
    pub sale_vault: SystemAccount<'info>,
    /// CHECK: the sale's tokens: a token account of `token_state`, created by
    /// `launch` where the sale's buy is made (as Bench creates it there).
    #[account(mut, seeds = [PAYOUT_VAULT_SEED, token_state.mint.as_ref()], bump)]
    pub payout_vault: UncheckedAccount<'info>,
    #[account(mut, seeds = [LAUNCH_PAYER_SEED, token_state.mint.as_ref()], bump)]
    pub launch_payer: SystemAccount<'info>,
    /// CHECK: wrapped SOL of `launch_payer`, created and closed by `launch`
    /// where it is needed: for the sale's buy, and as a launch pool's proof
    /// of holding SOL (a config pool's first part needs none).
    #[account(mut, seeds = [LAUNCH_WSOL_SEED, token_state.mint.as_ref()], bump)]
    pub launch_wsol: UncheckedAccount<'info>,
    /// CHECK: the proof account (a PDA token account of `launch_payer`),
    /// created and closed by `launch` when it creates a launch pool.
    #[account(mut, seeds = [LAUNCH_TOKENS_SEED, token_state.mint.as_ref()], bump)]
    pub launch_tokens: UncheckedAccount<'info>,
    /// CHECK: the PDA a Bench config names as pool creator authority; signs only.
    #[account(seeds = [DLMM_POOL_CREATOR_SEED], bump)]
    pub pool_creator: UncheckedAccount<'info>,
    /// CHECK: Bench's dynamic config (config pools); DLMM Pro checks its authority.
    pub config: UncheckedAccount<'info>,
    /// CHECK: the position NFT's mint: this program's address, or a one-time key that signed.
    #[account(mut)]
    pub position_nft_mint: UncheckedAccount<'info>,
    /// CHECK: created and checked by DLMM Pro.
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: created and checked by DLMM Pro.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: created and checked by DLMM Pro.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: created and checked by DLMM Pro.
    #[account(mut)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: created and checked by DLMM Pro.
    #[account(mut)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: created and checked by DLMM Pro.
    #[account(mut)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the tick array of the floor; created and checked by DLMM Pro.
    #[account(mut)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the tick array of the top; created and checked by DLMM Pro.
    #[account(mut)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_POOL_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_EVENT_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = dlmm_pro::ID @ SpikeError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = MEMO_PROGRAM_ID @ SpikeError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    /// CHECK: address checked.
    #[account(address = ASSOCIATED_TOKEN_PROGRAM_ID @ SpikeError::WrongDlmmAccount)]
    pub associated_token_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

fn handle_launch<'info>(ctx: Context<'info, Launch<'info>>, p: LaunchParams) -> Result<()> {
    let payer_bump = [ctx.bumps.launch_payer];
    let creator_bump = [ctx.bumps.pool_creator];
    let tokens_bump = [ctx.bumps.launch_tokens];
    let wsol_bump = [ctx.bumps.launch_wsol];
    let payout_bump = [ctx.bumps.payout_vault];
    let record_bump = ctx.bumps.launch_record;
    let program_id = *ctx.program_id;
    let remaining = ctx.remaining_accounts;
    let a = ctx.accounts;
    require!(!a.token_state.live, SpikeError::AlreadyLive);
    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_key = a.token_state.key();
    let decimals = a.mint.decimals;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let payer_seeds: &[&[u8]] = &[LAUNCH_PAYER_SEED, mint.as_ref(), &payer_bump];
    let creator_seeds: &[&[u8]] = &[DLMM_POOL_CREATOR_SEED, &creator_bump];
    let tokens_seeds: &[&[u8]] = &[LAUNCH_TOKENS_SEED, mint.as_ref(), &tokens_bump];
    let wsol_seeds: &[&[u8]] = &[LAUNCH_WSOL_SEED, mint.as_ref(), &wsol_bump];
    let payout_seeds: &[&[u8]] = &[PAYOUT_VAULT_SEED, mint.as_ref(), &payout_bump];
    let creates = p.stage != LaunchStage::FillAndBuy;
    let fills = p.stage != LaunchStage::CreatePool;
    // Wrapped SOL is needed for the sale's buy, and as a launch pool's proof.
    let wraps = fills || p.kind == PoolKind::LaunchPool;

    // Account handles, cloned once, so no call below holds a borrow of `a`.
    let payer = a.payer.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let sale_vault = a.sale_vault.to_account_info();
    let payout_vault = a.payout_vault.to_account_info();
    let launch_payer = a.launch_payer.to_account_info();
    let launch_wsol = a.launch_wsol.to_account_info();
    let launch_tokens = a.launch_tokens.to_account_info();
    let position_nft_mint = a.position_nft_mint.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let oracle = a.oracle.to_account_info();
    let token_program = a.token_program.to_account_info();
    let system = a.system_program.to_account_info();
    let pool_info = a.pool.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let event_authority = a.event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let memo_program = a.memo_program.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let position_info = a.position.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let pool = dlmm::Pool {
        program: &dlmm_program,
        event_authority: &event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        memo_program: &memo_program,
    };
    let position = dlmm::Position {
        position: &position_info,
        nft_account: &nft_account,
    };

    // 1. The fee payer lends DLMM Pro's rent to `launch_payer`.
    if p.rent_budget > 0 {
        system_transfer(&system, &payer, &launch_payer, p.rent_budget, &[])?;
    }
    // 2. Wrapped SOL in `launch_payer`'s name: the sale's SOL, or one lamport
    //    when only a launch pool is created (DLMM Pro's proof of holding SOL).
    if wraps {
        create_token_account(&system, &token_program, &payer, &launch_wsol, &wsol_mint, &launch_payer, wsol_seeds)?;
        if fills {
            require!(p.presale_total > 0, SpikeError::EmptySale);
            system_transfer(&system, &sale_vault, &launch_wsol, p.presale_total, &[sale_seeds])?;
        } else {
            system_transfer(&system, &launch_payer, &launch_wsol, 1, &[payer_seeds])?;
        }
        token::sync_native(CpiContext::new(
            token_program.key(),
            SyncNative { account: launch_wsol.clone() },
        ))?;
    }

    if creates {
        let parameters = InitializePoolWithDynamicParameters::try_from_slice(&p.pool_parameters)
            .map_err(|_| error!(SpikeError::BadPoolParameters))?;
        check_closed_to(&parameters, &state_key, p.tick_lower, p.tick_upper)?;
        let floor_sqrt_price = parameters.initial_sqrt_price;

        // 3. The pool.
        match p.kind {
            PoolKind::LaunchPool => {
                // DLMM Pro wants its payer to own an account holding the token
                // (an approval doesn't count): one base unit, there and back.
                create_token_account(&system, &token_program, &payer, &launch_tokens, &mint_info, &launch_payer, tokens_seeds)?;
                token_transfer(&token_program, &token_vault, &mint_info, &launch_tokens, &token_state, 1, decimals, &[state_seeds])?;
                pool.initialize_launch_pool(
                    &oracle,
                    &token_state,
                    &launch_payer,
                    &launch_tokens,
                    &launch_wsol,
                    &system,
                    parameters,
                    &[payer_seeds],
                )?;
                token_transfer(&token_program, &launch_tokens, &mint_info, &token_vault, &launch_payer, 1, decimals, &[payer_seeds])?;
                token::close_account(CpiContext::new_with_signer(
                    token_program.key(),
                    CloseAccount {
                        account: launch_tokens.clone(),
                        destination: payer.clone(),
                        authority: launch_payer.clone(),
                    },
                    &[payer_seeds],
                ))?;
            }
            PoolKind::Config => {
                let config = a.config.to_account_info();
                let pool_creator = a.pool_creator.to_account_info();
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
            }
        }

        // 4. The position, owned by `token_state`, from the floor to the top.
        let (nft_bump, nft_is_pda) = nft_mint_seeds(&position_nft_mint, POSITION_NFT_MINT_SEED, &mint, &program_id)?;
        let nft_bump = [nft_bump];
        let nft_seeds: &[&[u8]] = &[POSITION_NFT_MINT_SEED, mint.as_ref(), &nft_bump];
        let with_nft = [payer_seeds, nft_seeds];
        let without_nft = [payer_seeds];
        let open_seeds: &[&[&[u8]]] = if nft_is_pda { &with_nft } else { &without_nft };
        let token_2022 = a.token_2022_program.to_account_info();
        let ata_program = a.associated_token_program.to_account_info();
        pool.open_position(
            &position_nft_mint,
            &position,
            &token_state,
            &launch_payer,
            &token_2022,
            &system,
            &ata_program,
            [&lower, &upper],
            TickRange { tick_lower_id: p.tick_lower, tick_upper_id: p.tick_upper },
            open_seeds,
        )?;

        let record = &mut a.launch_record;
        record.pool = pool_info.key();
        record.position = position_info.key();
        record.position_nft_mint = position_nft_mint.key();
        record.position_nft_account = nft_account.key();
        record.oracle = oracle.key();
        record.reserve_x = reserve_x.key();
        record.reserve_y = reserve_y.key();
        record.tick_array_lower = lower.key();
        record.tick_array_upper = upper.key();
        record.floor_sqrt_price = floor_sqrt_price;
        record.tick_lower = p.tick_lower;
        record.tick_upper = p.tick_upper;
        record.order_lamports = p.order_lamports;
        record.kind = p.kind as u8;
        record.bump = record_bump;
        record.pool_created = true;
    } else {
        // Stage two: the pool and position this record names.
        let record = &a.launch_record;
        require!(record.pool_created, SpikeError::NoPool);
        require!(
            record.pool == pool_info.key()
                && record.position == position_info.key()
                && record.position_nft_account == nft_account.key()
                && record.oracle == oracle.key()
                && record.reserve_x == reserve_x.key()
                && record.reserve_y == reserve_y.key()
                && record.tick_array_lower == lower.key()
                && record.tick_array_upper == upper.key(),
            SpikeError::WrongDlmmAccount
        );
    }

    if fills {
        // 5. The whole supply, tokens only, from the floor up.
        a.token_vault.reload()?;
        let supply = a.token_vault.amount;
        pool.add_tokens_only(&position, &token_vault, &launch_wsol, &token_state, [&lower, &upper], supply, &[state_seeds])?;
        a.token_vault.reload()?;
        // DLMM Pro deposits the largest liquidity the supply funds, so a few
        // base units of rounding can stay (Bench's DAMM v2 launch allows 1,000).
        msg!("supply left in the vault: {}", a.token_vault.amount);
        require!(a.token_vault.amount <= SUPPLY_DUST, SpikeError::SupplyLeft);

        // 6. The trusted sale's buy, before anyone else can trade: the same
        //    instruction that put the supply in.
        create_token_account(&system, &token_program, &payer, &payout_vault, &mint_info, &token_state, payout_seeds)?;
        let wsol_before = token_amount(&launch_wsol)?;
        pool.swap(&oracle, &launch_wsol, &payout_vault, &launch_payer, remaining, p.presale_total, 1, &[payer_seeds])?;
        let wsol_spent = wsol_before.saturating_sub(token_amount(&launch_wsol)?);
        let bought = token_amount(&payout_vault)?;
        require!(wsol_spent == p.presale_total && bought > 0, SpikeError::SaleNotBought);
        a.token_state.live = true;
        msg!("sale bought {} tokens", bought);
    }

    // 7. Unwrap; every lamport `launch_payer` holds goes back to the payer.
    if wraps {
        token::close_account(CpiContext::new_with_signer(
            token_program.key(),
            CloseAccount {
                account: launch_wsol.clone(),
                destination: launch_payer.clone(),
                authority: launch_payer.clone(),
            },
            &[payer_seeds],
        ))?;
    }
    let left = launch_payer.lamports();
    if left > 0 {
        system_transfer(&system, &launch_payer, &payer, left, &[payer_seeds])?;
    }
    msg!("heap used {} of 32768 bytes", heap_used());
    Ok(())
}

/// The pool's parameters must close it to everyone but `token_state`: the
/// ActivationAccess extension, with `token_state` the only address that may
/// add and remove liquidity, nobody named for swaps, swaps open from the start
/// (an Open slot) and the rest only once a swap takes the price to a target at
/// the top of the range (a BondingCurve slot), so never while tokens are left.
fn check_closed_to(parameters: &InitializePoolWithDynamicParameters, token_state: &Pubkey, tick_lower: i32, tick_upper: i32) -> Result<()> {
    let activation = parameters
        .pool_activation
        .as_ref()
        .ok_or(error!(SpikeError::PoolNotClosed))?;
    let [open, curve] = &activation.activations;
    let mut target = [0u8; 8];
    target.copy_from_slice(&curve.data[7..15]);
    let target = u64::from_le_bytes(target);
    let ticks = u32::try_from(i64::from(tick_upper) - i64::from(tick_lower)).map_err(|_| error!(SpikeError::BadPoolParameters))?;
    let top = sqrt_ratio_bps(ticks).ok_or(error!(SpikeError::BadPoolParameters))?;
    require!(
        parameters.extensions & EXTENSION_ACTIVATION_ACCESS != 0
            && activation.whitelisted_add_liquidity == *token_state
            && activation.whitelisted_remove_liquidity == *token_state
            && activation.whitelisted_swap == Pubkey::default()
            && open.activation_mode == ACTIVATION_OPEN
            && open.data == [0u8; 15]
            && curve.activation_mode == ACTIVATION_BONDING_CURVE
            && curve.data[..7] == [0u8; 7]
            && target >= top,
        SpikeError::PoolNotClosed
    );
    Ok(())
}

/// sqrt(1.0001)^ticks in basis points, rounded down: how far above the floor,
/// as a sqrt price, the top of a range `ticks` wide lies (DLMM Pro's ticks are
/// 1 bp of price apart). Q32.32 by squaring: at most about 0.03% under the
/// exact value for Bench's ranges, so a lower bound; None past a u64.
fn sqrt_ratio_bps(ticks: u32) -> Option<u64> {
    let mut result: u128 = 1 << 32;
    let mut base: u128 = SQRT_TICK_Q32;
    let mut n = ticks;
    while n > 0 {
        if n & 1 == 1 {
            result = result.checked_mul(base)? >> 32;
        }
        n >>= 1;
        if n > 0 {
            base = base.checked_mul(base)? >> 32;
        }
    }
    u64::try_from(result.checked_mul(10_000)? >> 32).ok()
}

/// An NFT mint is this program's address (then it signs with its seeds), or
/// a one-time key that signed the transaction.
fn nft_mint_seeds(nft_mint: &AccountInfo, seed: &[u8], mint: &Pubkey, program_id: &Pubkey) -> Result<(u8, bool)> {
    if nft_mint.is_signer {
        return Ok((0, false));
    }
    let (address, bump) = Pubkey::find_program_address(&[seed, mint.as_ref()], program_id);
    require_keys_eq!(*nft_mint.key, address, SpikeError::WrongNftMint);
    Ok((bump, true))
}

// --------------------------------------------------------------------- pull

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct PullParams {
    /// Unix seconds; the passkey approval is valid until then (at most 300 s ahead).
    pub expires_at: i64,
    pub client_data: ClientData,
}

#[derive(Accounts)]
pub struct Pull<'info> {
    /// Bench's payer: lends `pull_wsol`'s rent and the buy order's, both repaid.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The token's owner: signs, and receives the SOL.
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump,
        has_one = owner @ SpikeError::WrongOwner
    )]
    pub pull_keys: Box<Account<'info, PullKeys>>,
    #[account(
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump = token_state.bump,
        has_one = owner @ SpikeError::WrongOwner
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(mut, seeds = [LAUNCH_SEED, token_state.mint.as_ref()], bump = launch_record.bump)]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ SpikeError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ SpikeError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.vault_bump)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.sale_vault_bump)]
    pub sale_vault: SystemAccount<'info>,
    #[account(
        init,
        payer = payer,
        seeds = [PULL_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub pull_wsol: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: the record's pool.
    #[account(mut, address = launch_record.pool @ SpikeError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_POOL_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the record's oracle.
    #[account(mut, address = launch_record.oracle @ SpikeError::WrongDlmmAccount)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: the record's reserve.
    #[account(mut, address = launch_record.reserve_x @ SpikeError::WrongDlmmAccount)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: the record's reserve.
    #[account(mut, address = launch_record.reserve_y @ SpikeError::WrongDlmmAccount)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the record's position.
    #[account(mut, address = launch_record.position @ SpikeError::WrongDlmmAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the record's NFT account.
    #[account(address = launch_record.position_nft_account @ SpikeError::WrongDlmmAccount)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: the record's floor tick array (it also holds the buy order's tick).
    #[account(mut, address = launch_record.tick_array_lower @ SpikeError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the record's top tick array.
    #[account(mut, address = launch_record.tick_array_upper @ SpikeError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: the buy order's NFT mint: this program's address or a one-time key.
    #[account(mut)]
    pub order_nft_mint: UncheckedAccount<'info>,
    /// CHECK: created and closed by DLMM Pro.
    #[account(mut)]
    pub order_nft_account: UncheckedAccount<'info>,
    /// CHECK: created and closed by DLMM Pro.
    #[account(mut)]
    pub limit_order: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_EVENT_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = dlmm_pro::ID @ SpikeError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = MEMO_PROGRAM_ID @ SpikeError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    /// CHECK: address checked.
    #[account(address = ASSOCIATED_TOKEN_PROGRAM_ID @ SpikeError::WrongDlmmAccount)]
    pub associated_token_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ SpikeError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}

fn handle_pull(ctx: Context<Pull>, p: PullParams) -> Result<()> {
    let program_id = *ctx.program_id;
    let a = ctx.accounts;

    // 1. Top level, and the owner's passkey approval of exactly this pull.
    let instructions = a.instructions.to_account_info();
    require_top_level(&instructions)?;
    require!(a.token_state.live, SpikeError::NotLive);
    check_expiry(p.expires_at)?;
    let (signer_key, message) = load_passkey_signature(&instructions)?;
    require!(a.pull_keys.is_registered(&signer_key), SpikeError::UnknownPasskey);
    let challenge = pull_challenge(&program_id, &a.token_state.mint, a.pull_keys.pull_counter, p.expires_at);
    verify_webauthn(&message, &challenge, &p.client_data)?;
    a.pull_keys.pull_counter = a.pull_keys.pull_counter.checked_add(1).ok_or(SpikeError::Overflow)?;

    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let floor = a.launch_record.tick_lower;
    let floor_sqrt_price = a.launch_record.floor_sqrt_price;
    let order_lamports = a.launch_record.order_lamports;

    let payer = a.payer.to_account_info();
    let owner_info = a.owner.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let sale_vault = a.sale_vault.to_account_info();
    let pull_wsol = a.pull_wsol.to_account_info();
    let bench_fees = a.bench_fees.to_account_info();
    let pool_info = a.pool.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let oracle = a.oracle.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let position_info = a.position.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let order_nft_mint = a.order_nft_mint.to_account_info();
    let order_nft_account = a.order_nft_account.to_account_info();
    let limit_order = a.limit_order.to_account_info();
    let event_authority = a.event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let memo_program = a.memo_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let token_2022 = a.token_2022_program.to_account_info();
    let ata_program = a.associated_token_program.to_account_info();
    let system = a.system_program.to_account_info();
    let pool = dlmm::Pool {
        program: &dlmm_program,
        event_authority: &event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        memo_program: &memo_program,
    };
    let position = dlmm::Position {
        position: &position_info,
        nft_account: &nft_account,
    };

    // 2. The fees, measured as a difference.
    pool.refresh(&position, &token_state, [&lower, &upper], &[state_seeds])?;
    let before = balances(&mut a.token_vault, &mut a.pull_wsol)?;
    pool.claim_fee(&position, &token_state, &token_vault, &pull_wsol, &[state_seeds])?;
    let after_claim = balances(&mut a.token_vault, &mut a.pull_wsol)?;
    took_at_most(before, after_claim, 0, 0)?;
    let fees_claimed = after_claim.1 - before.1;

    // 3. Already exactly on the floor (no trade since the last pull, or holders
    //    sold it back down): the position holds only tokens from the floor up,
    //    so there is nothing to take out, sell or put back; the fees are paid.
    let at_floor = dlmm::pool_sqrt_price(&pool_info)? == floor_sqrt_price;
    let mut sale = 0u64;
    let mut tokens_back = 0u64;
    let mut order_lent = 0u64;
    if !at_floor {
        // 4. Everything out of the position.
        pool.remove_all(&position, &token_state, &token_vault, &pull_wsol, [&lower, &upper], &[state_seeds])?;
        let after_remove = balances(&mut a.token_vault, &mut a.pull_wsol)?;
        took_at_most(after_claim, after_remove, 0, 0)?;

        // 5. The temporary buy order at the floor, from the pull's own SOL. If
        //    the position freed less than the order (only a dust buy since the
        //    last pull), Bench's payer lends the rest and gets it back below.
        order_lent = order_lamports.saturating_sub(after_remove.1);
        if order_lent > 0 {
            system_transfer(&system, &payer, &pull_wsol, order_lent, &[])?;
            token::sync_native(CpiContext::new(token_program.key(), SyncNative { account: pull_wsol.clone() }))?;
        }
        let (order_bump, order_is_pda) = nft_mint_seeds(&order_nft_mint, ORDER_NFT_MINT_SEED, &mint, &program_id)?;
        let order_bump = [order_bump];
        let order_seeds: &[&[u8]] = &[ORDER_NFT_MINT_SEED, mint.as_ref(), &order_bump];
        let with_nft = [state_seeds, order_seeds];
        let without_nft = [state_seeds];
        let open_seeds: &[&[&[u8]]] = if order_is_pda { &with_nft } else { &without_nft };
        let before_order = balances(&mut a.token_vault, &mut a.pull_wsol)?;
        pool.open_buy_order(
            &order_nft_mint,
            &order_nft_account,
            &limit_order,
            &pull_wsol,
            &payer,
            &token_state,
            &token_2022,
            &system,
            &ata_program,
            &lower,
            floor,
            order_lamports,
            open_seeds,
        )?;
        let after_order = balances(&mut a.token_vault, &mut a.pull_wsol)?;
        took_at_most(before_order, after_order, 0, order_lamports)?;

        // 6. The sale: half of what the order can take at the floor, at most
        //    half the vault. Nothing else can stand in a closed pool, so it
        //    ends in the order: exactly on the floor.
        sale = order_capacity(order_lamports, floor_sqrt_price)
            .ok_or(SpikeError::Overflow)?
            .checked_div(2)
            .ok_or(SpikeError::Overflow)?
            .min(after_order.0 / 2);
        require!(sale > 0, SpikeError::NothingToSell);
        pool.swap(&oracle, &token_vault, &pull_wsol, &token_state, std::slice::from_ref(&lower), sale, 0, &[state_seeds])?;
        let after_sale = balances(&mut a.token_vault, &mut a.pull_wsol)?;
        took_at_most(after_order, after_sale, sale, 0)?;
        let price = dlmm::pool_sqrt_price(&pool_info)?;
        require!(price == floor_sqrt_price, SpikeError::NotOnTheFloor);

        // 7. The order back: what it bought, and what is left of its SOL.
        pool.cancel_order(&limit_order, &order_nft_account, &token_vault, &pull_wsol, &token_state, &lower, floor, &[state_seeds])?;
        pool.close_order(&limit_order, &order_nft_mint, &order_nft_account, &token_state, &payer, &token_2022, &lower, &[state_seeds])?;
        let after_cancel = balances(&mut a.token_vault, &mut a.pull_wsol)?;
        took_at_most(after_sale, after_cancel, 0, 0)?;

        // 8. The tokens back, tokens only, from the floor up.
        tokens_back = after_cancel.0;
        pool.add_tokens_only(&position, &token_vault, &pull_wsol, &token_state, [&lower, &upper], tokens_back, &[state_seeds])?;
        let after_add = balances(&mut a.token_vault, &mut a.pull_wsol)?;
        took_at_most(after_cancel, after_add, tokens_back, 0)?;
    }

    // 9. Unwrap and pay, as Bench's pull: what the payer lent back to it,
    //    Bench's half of the fees (the odd lamport to the owner), the rest to
    //    the owner.
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: pull_wsol.clone(),
            destination: sale_vault.clone(),
            authority: token_state.clone(),
        },
        &[state_seeds],
    ))?;
    let paid = pay_out(&system, &sale_vault, &payer, &bench_fees, &owner_info, fees_claimed, order_lent, sale_seeds)?;
    a.launch_record.pulls = a.launch_record.pulls.checked_add(1).ok_or(SpikeError::Overflow)?;
    msg!(
        "pulled: at the floor already {}, fees {}, sold {} tokens, payer lent {} to the order, owner paid {}, bench {}, tokens back {}",
        at_floor,
        fees_claimed,
        sale,
        order_lent,
        paid.0,
        paid.1,
        tokens_back
    );
    msg!("heap used {} of 32768 bytes", heap_used());
    Ok(())
}

/// The tokens a buy order of `lamports` takes at a sqrt price (Q64.64):
/// `lamports * 2^128 / sqrt^2`, in two steps that stay within a u128.
fn order_capacity(lamports: u64, sqrt_price: u128) -> Option<u64> {
    if sqrt_price == 0 {
        return None;
    }
    let step = (lamports as u128).checked_mul(1u128 << 64)? / sqrt_price;
    let tokens = step.checked_mul(1u128 << 64)? / sqrt_price;
    u64::try_from(tokens).ok()
}

fn balances(vault: &mut Account<TokenAccount>, wsol: &mut Account<TokenAccount>) -> Result<(u64, u64)> {
    vault.reload()?;
    wsol.reload()?;
    Ok((vault.amount, wsol.amount))
}

/// After a call into DLMM Pro: at most `tokens` left the vault and at most
/// `lamports` left the wrapped-SOL account (`token_state` signs every call
/// and has authority over both).
fn took_at_most(before: (u64, u64), after: (u64, u64), tokens: u64, lamports: u64) -> Result<()> {
    require!(
        after.0.saturating_add(tokens) >= before.0 && after.1.saturating_add(lamports) >= before.1,
        SpikeError::DlmmTookTooMuch
    );
    Ok(())
}

/// From `sale_vault`: the payer's lent `pull_wsol` rent back, and what it
/// lent to the buy order (as far as the pull freed it: the order's fee is
/// lost on a dust pull), Bench's half of `fees` to `bench_fees`, everything
/// else above the vault's own rent to the owner. Returns (owner, bench).
#[allow(clippy::too_many_arguments)]
fn pay_out<'info>(
    system: &AccountInfo<'info>,
    sale_vault: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    bench_fees: &AccountInfo<'info>,
    owner: &AccountInfo<'info>,
    fees: u64,
    order_lent: u64,
    sale_seeds: &[&[u8]],
) -> Result<(u64, u64)> {
    let rent = Rent::get()?;
    let keep = rent.minimum_balance(0);
    let lent = rent.minimum_balance(TOKEN_ACCOUNT_LEN);
    let mut available = sale_vault
        .lamports()
        .checked_sub(keep)
        .and_then(|v| v.checked_sub(lent))
        .ok_or(SpikeError::Overflow)?;
    let repaid = order_lent.min(available);
    available -= repaid;
    let back = lent.checked_add(repaid).ok_or(SpikeError::Overflow)?;
    system_transfer(system, sale_vault, payer, back, &[sale_seeds])?;
    let mut bench = (fees / 2).min(available);
    if bench_fees.lamports().saturating_add(bench) < keep {
        bench = 0;
    }
    if bench > 0 {
        system_transfer(system, sale_vault, bench_fees, bench, &[sale_seeds])?;
    }
    let owed = available.checked_sub(bench).ok_or(SpikeError::Overflow)?;
    if owed > 0 {
        system_transfer(system, sale_vault, owner, owed, &[sale_seeds])?;
    }
    Ok((owed, bench))
}

// --------------------------------------------------------------- claim fees

#[derive(Accounts)]
pub struct ClaimFees<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump = token_state.bump,
        has_one = owner @ SpikeError::WrongOwner
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(seeds = [LAUNCH_SEED, token_state.mint.as_ref()], bump = launch_record.bump)]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ SpikeError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ SpikeError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.vault_bump)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.sale_vault_bump)]
    pub sale_vault: SystemAccount<'info>,
    #[account(
        init,
        payer = payer,
        seeds = [PULL_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub pull_wsol: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: the record's pool.
    #[account(mut, address = launch_record.pool @ SpikeError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_POOL_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the record's reserve.
    #[account(mut, address = launch_record.reserve_x @ SpikeError::WrongDlmmAccount)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: the record's reserve.
    #[account(mut, address = launch_record.reserve_y @ SpikeError::WrongDlmmAccount)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the record's position.
    #[account(mut, address = launch_record.position @ SpikeError::WrongDlmmAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the record's NFT account.
    #[account(address = launch_record.position_nft_account @ SpikeError::WrongDlmmAccount)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: the record's floor tick array.
    #[account(address = launch_record.tick_array_lower @ SpikeError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the record's top tick array.
    #[account(address = launch_record.tick_array_upper @ SpikeError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_EVENT_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = dlmm_pro::ID @ SpikeError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = MEMO_PROGRAM_ID @ SpikeError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

fn handle_claim_fees(ctx: Context<ClaimFees>) -> Result<()> {
    let a = ctx.accounts;
    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let payer = a.payer.to_account_info();
    let owner_info = a.owner.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let sale_vault = a.sale_vault.to_account_info();
    let pull_wsol = a.pull_wsol.to_account_info();
    let bench_fees = a.bench_fees.to_account_info();
    let pool_info = a.pool.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let position_info = a.position.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let event_authority = a.event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let memo_program = a.memo_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let system = a.system_program.to_account_info();
    let pool = dlmm::Pool {
        program: &dlmm_program,
        event_authority: &event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        memo_program: &memo_program,
    };
    let position = dlmm::Position {
        position: &position_info,
        nft_account: &nft_account,
    };
    pool.refresh(&position, &token_state, [&lower, &upper], &[state_seeds])?;
    let before = balances(&mut a.token_vault, &mut a.pull_wsol)?;
    pool.claim_fee(&position, &token_state, &token_vault, &pull_wsol, &[state_seeds])?;
    let after = balances(&mut a.token_vault, &mut a.pull_wsol)?;
    took_at_most(before, after, 0, 0)?;
    let claimed = after.1 - before.1;
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: pull_wsol.clone(),
            destination: sale_vault.clone(),
            authority: token_state.clone(),
        },
        &[state_seeds],
    ))?;
    let paid = pay_out(&system, &sale_vault, &payer, &bench_fees, &owner_info, claimed, 0, sale_seeds)?;
    msg!("claimed {}: owner {}, bench {}", claimed, paid.0, paid.1);
    msg!("heap used {} of 32768 bytes", heap_used());
    Ok(())
}

// ------------------------------------------------------------------- rescue

#[derive(Accounts)]
pub struct Rescue<'info> {
    #[account(mut, address = token_state.admin @ SpikeError::NotAdmin)]
    pub payer: Signer<'info>,
    #[account(seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()], bump = token_state.bump)]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(seeds = [LAUNCH_SEED, token_state.mint.as_ref()], bump = launch_record.bump)]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ SpikeError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ SpikeError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.vault_bump)]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()], bump = token_state.sale_vault_bump)]
    pub sale_vault: SystemAccount<'info>,
    #[account(
        init,
        payer = payer,
        seeds = [PULL_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub pull_wsol: Box<Account<'info, TokenAccount>>,
    /// Bench's half of the test fees, all of it back to the admin.
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: the record's pool.
    #[account(mut, address = launch_record.pool @ SpikeError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_POOL_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the record's reserve.
    #[account(mut, address = launch_record.reserve_x @ SpikeError::WrongDlmmAccount)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: the record's reserve.
    #[account(mut, address = launch_record.reserve_y @ SpikeError::WrongDlmmAccount)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the record's position.
    #[account(mut, address = launch_record.position @ SpikeError::WrongDlmmAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the record's NFT account.
    #[account(address = launch_record.position_nft_account @ SpikeError::WrongDlmmAccount)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: the record's floor tick array.
    #[account(mut, address = launch_record.tick_array_lower @ SpikeError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the record's top tick array.
    #[account(mut, address = launch_record.tick_array_upper @ SpikeError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = DLMM_EVENT_AUTHORITY @ SpikeError::WrongDlmmAccount)]
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = dlmm_pro::ID @ SpikeError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: address checked.
    #[account(address = MEMO_PROGRAM_ID @ SpikeError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// Test only: everything in a test pool's position (its fees first), and the
/// SOL, to the admin; and what `bench_fees` holds, so a test run leaves
/// nothing behind.
fn handle_rescue(ctx: Context<Rescue>) -> Result<()> {
    let fees_bump = [ctx.bumps.bench_fees];
    let a = ctx.accounts;
    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let payer = a.payer.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let sale_vault = a.sale_vault.to_account_info();
    let pull_wsol = a.pull_wsol.to_account_info();
    let pool_info = a.pool.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let position_info = a.position.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let event_authority = a.event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let memo_program = a.memo_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let system = a.system_program.to_account_info();
    let pool = dlmm::Pool {
        program: &dlmm_program,
        event_authority: &event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        memo_program: &memo_program,
    };
    let position = dlmm::Position {
        position: &position_info,
        nft_account: &nft_account,
    };
    pool.refresh(&position, &token_state, [&lower, &upper], &[state_seeds])?;
    pool.claim_fee(&position, &token_state, &token_vault, &pull_wsol, &[state_seeds])?;
    pool.remove_all(&position, &token_state, &token_vault, &pull_wsol, [&lower, &upper], &[state_seeds])?;
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: pull_wsol.clone(),
            destination: sale_vault.clone(),
            authority: token_state.clone(),
        },
        &[state_seeds],
    ))?;
    let all = sale_vault.lamports();
    if all > 0 {
        system_transfer(&system, &sale_vault, &payer, all, &[sale_seeds])?;
    }
    let bench_fees = a.bench_fees.to_account_info();
    let fees = bench_fees.lamports();
    if fees > 0 {
        let fees_seeds: &[&[u8]] = &[BENCH_FEES_SEED, &fees_bump];
        system_transfer(&system, &bench_fees, &payer, fees, &[fees_seeds])?;
    }
    Ok(())
}

// ------------------------------------------------------------------ helpers

/// A token account's amount, read from its data (bytes 64..72).
fn token_amount(account: &AccountInfo) -> Result<u64> {
    require_keys_eq!(*account.owner, token::ID, SpikeError::NotATokenAccount);
    let data = account.try_borrow_data()?;
    require!(data.len() == TOKEN_ACCOUNT_LEN, SpikeError::NotATokenAccount);
    let mut amount = [0u8; 8];
    amount.copy_from_slice(&data[64..72]);
    Ok(u64::from_le_bytes(amount))
}

fn system_transfer<'info>(
    system: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    lamports: u64,
    seeds: &[&[&[u8]]],
) -> Result<()> {
    system_program::transfer(
        CpiContext::new_with_signer(
            system.key(),
            system_program::Transfer {
                from: from.clone(),
                to: to.clone(),
            },
            seeds,
        ),
        lamports,
    )
}

#[allow(clippy::too_many_arguments)]
fn token_transfer<'info>(
    token_program: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    amount: u64,
    decimals: u8,
    seeds: &[&[&[u8]]],
) -> Result<()> {
    token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from: from.clone(),
                mint: mint.clone(),
                to: to.clone(),
                authority: authority.clone(),
            },
            seeds,
        ),
        amount,
        decimals,
    )
}

/// A token account at a program address (`seeds`), rent paid by `payer`. An
/// address someone already sent SOL to is created anyway, topped up to rent,
/// as Anchor's `init` does, so nobody can block it that way.
fn create_token_account<'info>(
    system: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    seeds: &[&[u8]],
) -> Result<()> {
    let rent = Rent::get()?.minimum_balance(TOKEN_ACCOUNT_LEN);
    let held = account.lamports();
    if held == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                system.key(),
                system_program::CreateAccount {
                    from: payer.clone(),
                    to: account.clone(),
                },
                &[seeds],
            ),
            rent,
            TOKEN_ACCOUNT_LEN as u64,
            &token_program.key(),
        )?;
    } else {
        // SOL sent to the address beforehand: one call as Anchor's own `init`
        // makes it (SIMD-0312, active on mainnet and devnet), topped up to rent.
        system_program::create_account_allow_prefund(
            CpiContext::new_with_signer(
                system.key(),
                system_program::CreateAccountAllowPrefund {
                    from: payer.clone(),
                    to: account.clone(),
                },
                &[seeds],
            ),
            rent.saturating_sub(held),
            TOKEN_ACCOUNT_LEN as u64,
            &token_program.key(),
        )?;
    }
    token::initialize_account3(CpiContext::new(
        token_program.key(),
        InitializeAccount3 {
            account: account.clone(),
            mint: mint.clone(),
            authority: authority.clone(),
        },
    ))
}

/// Heap the program has used so far: the default allocator counts down from
/// the top of the 32 KB region and keeps its position at the region's start.
fn heap_used() -> usize {
    #[cfg(target_os = "solana")]
    {
        const START: usize = 0x3_0000_0000;
        const LEN: usize = 32 * 1024;
        // SAFETY: the runtime maps this region for every program; the default
        // allocator stores its current position in its first word.
        let pos = unsafe { core::ptr::read_volatile(START as *const usize) };
        if pos == 0 {
            0
        } else {
            START + LEN - pos
        }
    }
    #[cfg(not(target_os = "solana"))]
    {
        0
    }
}

// -------------------------------------------------------------------- state

#[derive(Accounts)]
pub struct SetUp<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(
        init,
        payer = payer,
        space = 8 + TokenState::INIT_SPACE,
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        init,
        payer = payer,
        seeds = [TOKEN_VAULT_SEED, mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [SALE_VAULT_SEED, mint.key().as_ref()], bump)]
    pub sale_vault: SystemAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RegisterPullKey<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + PullKeys::INIT_SPACE,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump
    )]
    pub pull_keys: Box<Account<'info, PullKeys>>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ SpikeError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
#[derive(InitSpace)]
pub struct TokenState {
    pub owner: Pubkey,
    pub mint: Pubkey,
    /// The wallet that set the test token up; it alone may launch and rescue.
    pub admin: Pubkey,
    pub bump: u8,
    pub vault_bump: u8,
    pub sale_vault_bump: u8,
    pub live: bool,
}

#[account]
#[derive(InitSpace)]
pub struct LaunchRecord {
    pub pool: Pubkey,
    pub position: Pubkey,
    pub position_nft_mint: Pubkey,
    pub position_nft_account: Pubkey,
    pub oracle: Pubkey,
    pub reserve_x: Pubkey,
    pub reserve_y: Pubkey,
    pub tick_array_lower: Pubkey,
    pub tick_array_upper: Pubkey,
    /// The pool's starting sqrt price (Q64.64): the floor every pull returns to.
    pub floor_sqrt_price: u128,
    pub tick_lower: i32,
    pub tick_upper: i32,
    pub order_lamports: u64,
    pub kind: u8,
    pub pulls: u32,
    pub bump: u8,
    pub pool_created: bool,
}

#[account]
#[derive(InitSpace)]
pub struct PullKeys {
    pub owner: Pubkey,
    pub keys: [[u8; 33]; MAX_PULL_KEYS],
    pub key_count: u8,
    /// Increases with every pull, so each approval works once.
    pub pull_counter: u64,
    pub bump: u8,
}

impl PullKeys {
    fn is_registered(&self, key: &[u8; 33]) -> bool {
        let count = usize::from(self.key_count).min(MAX_PULL_KEYS);
        self.keys[..count].iter().any(|k| k == key)
    }
}

#[error_code]
pub enum SpikeError {
    #[msg("Only the test token's admin may do this")]
    NotAdmin,
    #[msg("Not the test token's mint")]
    WrongMint,
    #[msg("Not the DLMM Pro account this needs")]
    WrongDlmmAccount,
    #[msg("Not a DLMM Pro pool")]
    WrongPool,
    #[msg("The NFT mint is neither this program's address nor a signer")]
    WrongNftMint,
    #[msg("The token is already live")]
    AlreadyLive,
    #[msg("The token is not live")]
    NotLive,
    #[msg("The sale holds no SOL")]
    EmptySale,
    #[msg("The pool parameters don't decode")]
    BadPoolParameters,
    #[msg("The pool parameters don't close the pool to everyone but the token state")]
    PoolNotClosed,
    #[msg("Stage two needs the pool of stage one")]
    NoPool,
    #[msg("Tokens are left in the vault after the supply went in")]
    SupplyLeft,
    #[msg("The sale's buy didn't spend the sale or bought nothing")]
    SaleNotBought,
    #[msg("DLMM Pro took more than the call may take")]
    DlmmTookTooMuch,
    #[msg("The pull's sale didn't end exactly on the floor")]
    NotOnTheFloor,
    #[msg("Not a top-level instruction of this program")]
    NotTopLevel,
    #[msg("No secp256r1 instruction directly before this one")]
    MissingPasskeySignature,
    #[msg("The secp256r1 instruction must verify exactly one signature, all inside itself")]
    BadPasskeySignature,
    #[msg("The signed message is not WebAuthn authenticator data plus a client data hash")]
    BadPasskeyMessage,
    #[msg("The passkey approval lacks user presence or user verification")]
    PasskeyNotVerified,
    #[msg("The passkey approval is not for this challenge")]
    WrongPasskeyChallenge,
    #[msg("The passkey is not one of the owner's pull keys")]
    UnknownPasskey,
    #[msg("The proof is not signed by the key being registered")]
    WrongPasskey,
    #[msg("The passkey approval has expired")]
    ApprovalExpired,
    #[msg("The passkey approval is valid for too long")]
    ApprovalTooLong,
    #[msg("Not the Instructions sysvar")]
    WrongSysvar,
    #[msg("Pull keys or state belong to another owner")]
    WrongOwner,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The passkey's client data is not from Bench's site")]
    WrongClientData,
    #[msg("The pull has no tokens to sell down to the floor")]
    NothingToSell,
    #[msg("Not a token account")]
    NotATokenAccount,
}
