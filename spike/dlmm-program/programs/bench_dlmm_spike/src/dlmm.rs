//! The calls into Meteora DLMM Pro.
//!
//! Every instruction's data comes from the types `declare_program!(dlmm_pro)`
//! generates from Meteora's own interface file (SDK 0.1.3,
//! `idls/dlmm_pro.json`): discriminator and Borsh-encoded arguments. The
//! accounts are listed here in that file's order. Anchor's generated `cpi`
//! functions are not used: they grow each call's account list one push at a
//! time, and a program's heap is a fixed 32 KB that never frees, which the
//! pull's eight calls would not survive. Here each list is allocated at its
//! final size once. The test script holds every call against the instruction
//! the SDK builds for the same step.
//!
//! Optional accounts that are left out are passed as DLMM Pro's own address,
//! as Anchor expects.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::InstructionData;

use crate::dlmm_pro::{
    self,
    client::args,
    types::{
        AddLiquidityImbalanceParameters, AddLiquidityImbalanceSlippage, CancelLimitOrderParameters,
        InitializePoolWithDynamicParameters, OpenLimitOrderParameters, OpenPositionParameters,
        RemainingAccountsInfo, RemoveLiquidityByBpsParameters, SwapParameters, TickLimitOrderAmount,
        TickRange,
    },
};

/// The accounts of one pool that most calls share.
pub struct Pool<'a, 'info> {
    pub program: &'a AccountInfo<'info>,
    pub event_authority: &'a AccountInfo<'info>,
    pub pool_authority: &'a AccountInfo<'info>,
    pub pool: &'a AccountInfo<'info>,
    pub reserve_x: &'a AccountInfo<'info>,
    pub reserve_y: &'a AccountInfo<'info>,
    /// Token X is the launched token, token Y wrapped SOL; both classic SPL.
    pub mint_x: &'a AccountInfo<'info>,
    pub mint_y: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub memo_program: &'a AccountInfo<'info>,
}

/// The position's two accounts.
pub struct Position<'a, 'info> {
    pub position: &'a AccountInfo<'info>,
    pub nft_account: &'a AccountInfo<'info>,
}

fn w(info: &AccountInfo) -> AccountMeta {
    AccountMeta::new(*info.key, false)
}
fn r(info: &AccountInfo) -> AccountMeta {
    AccountMeta::new_readonly(*info.key, false)
}
fn ws(info: &AccountInfo) -> AccountMeta {
    AccountMeta::new(*info.key, true)
}
fn rs(info: &AccountInfo) -> AccountMeta {
    AccountMeta::new_readonly(*info.key, true)
}
/// A left-out optional account: DLMM Pro's own address, read-only.
fn none() -> AccountMeta {
    AccountMeta::new_readonly(dlmm_pro::ID, false)
}
fn no_hooks() -> RemainingAccountsInfo {
    RemainingAccountsInfo { slices: Vec::new() }
}

/// Builds and sends one call. `metas` is the instruction's account list in
/// the IDL's order, then the tick arrays; `infos` names every account once.
fn call<'info>(
    metas: Vec<AccountMeta>,
    data: Vec<u8>,
    infos: &[AccountInfo<'info>],
    seeds: &[&[&[u8]]],
) -> Result<()> {
    let ix = Instruction {
        program_id: dlmm_pro::ID,
        accounts: metas,
        data,
    };
    invoke_signed(&ix, infos, seeds).map_err(Into::into)
}

impl<'a, 'info> Pool<'a, 'info> {
    /// `initialize_launch_pool`: the pool, keyed by its mint pair. `payer`
    /// pays the rent and must own `user_token_x` and `user_token_y`, each
    /// holding some of its token.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn initialize_launch_pool(
        &self,
        oracle: &AccountInfo<'info>,
        creator: &AccountInfo<'info>,
        payer: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        system_program: &AccountInfo<'info>,
        parameters: InitializePoolWithDynamicParameters,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(19);
        metas.push(w(self.pool));
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(none()); // tick_array_bitmap_extension: not needed at Bench's tick spacing
        metas.push(w(oracle));
        metas.push(r(self.pool_authority));
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(none()); // token_badge_x
        metas.push(none()); // token_badge_y
        metas.push(r(creator));
        metas.push(ws(payer));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(system_program));
        metas.push(r(user_token_x));
        metas.push(r(user_token_y));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        let data = args::InitializeLaunchPool { parameters }.data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.mint_x.clone(),
                self.mint_y.clone(),
                oracle.clone(),
                self.pool_authority.clone(),
                self.reserve_x.clone(),
                self.reserve_y.clone(),
                creator.clone(),
                payer.clone(),
                self.token_program.clone(),
                system_program.clone(),
                user_token_x.clone(),
                user_token_y.clone(),
                self.event_authority.clone(),
                self.program.clone(),
            ],
            seeds,
        )
    }

    /// `initialize_pool_with_dynamic_config`: the pool through a config whose
    /// pool creator authority must sign.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn initialize_pool_with_config(
        &self,
        config: &AccountInfo<'info>,
        oracle: &AccountInfo<'info>,
        creator: &AccountInfo<'info>,
        payer: &AccountInfo<'info>,
        pool_creator_authority: &AccountInfo<'info>,
        system_program: &AccountInfo<'info>,
        parameters: InitializePoolWithDynamicParameters,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(19);
        metas.push(w(self.pool));
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(r(config));
        metas.push(none()); // tick_array_bitmap_extension
        metas.push(w(oracle));
        metas.push(r(self.pool_authority));
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(none()); // token_badge_x
        metas.push(none()); // token_badge_y
        metas.push(r(creator));
        metas.push(ws(payer));
        metas.push(rs(pool_creator_authority));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(system_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        let data = args::InitializePoolWithDynamicConfig { parameters }.data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.mint_x.clone(),
                self.mint_y.clone(),
                config.clone(),
                oracle.clone(),
                self.pool_authority.clone(),
                self.reserve_x.clone(),
                self.reserve_y.clone(),
                creator.clone(),
                payer.clone(),
                pool_creator_authority.clone(),
                self.token_program.clone(),
                system_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
            ],
            seeds,
        )
    }

    /// `open_position`: the NFT (Token-2022) for `owner`, its position array,
    /// and the tick arrays of the range's two ends where they are missing.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn open_position(
        &self,
        nft_mint: &AccountInfo<'info>,
        pos: &Position<'a, 'info>,
        owner: &AccountInfo<'info>,
        payer: &AccountInfo<'info>,
        token_2022_program: &AccountInfo<'info>,
        system_program: &AccountInfo<'info>,
        associated_token_program: &AccountInfo<'info>,
        tick_arrays: [&AccountInfo<'info>; 2],
        range: TickRange,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(14);
        metas.push(r(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(ws(nft_mint));
        metas.push(w(pos.nft_account));
        metas.push(w(pos.position));
        metas.push(r(owner));
        metas.push(ws(payer));
        metas.push(r(token_2022_program));
        metas.push(r(system_program));
        metas.push(r(associated_token_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(w(tick_arrays[0]));
        metas.push(w(tick_arrays[1]));
        let data = args::OpenPosition {
            parameters: OpenPositionParameters {
                tick_ranges: vec![range],
            },
        }
        .data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
                nft_mint.clone(),
                pos.nft_account.clone(),
                pos.position.clone(),
                owner.clone(),
                payer.clone(),
                token_2022_program.clone(),
                system_program.clone(),
                associated_token_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_arrays[0].clone(),
                tick_arrays[1].clone(),
            ],
            seeds,
        )
    }

    /// `add_liquidity_imbalance` into slot 0, tokens only: DLMM Pro deposits
    /// the lesser of `max_x` and what `user_token_x` holds, and no SOL.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn add_tokens_only(
        &self,
        pos: &Position<'a, 'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        signer: &AccountInfo<'info>,
        tick_arrays: [&AccountInfo<'info>; 2],
        max_x: u64,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(17);
        metas.push(w(self.pool));
        metas.push(w(pos.position));
        metas.push(r(pos.nft_account));
        metas.push(none()); // tick_array_bitmap_extension
        metas.push(w(user_token_x));
        metas.push(w(user_token_y));
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(rs(signer));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(w(tick_arrays[0]));
        metas.push(w(tick_arrays[1]));
        let data = args::AddLiquidityImbalance {
            parameters: AddLiquidityImbalanceParameters {
                max_amount_x: Some(max_x),
                max_amount_y: None,
                slippage: AddLiquidityImbalanceSlippage {
                    sqrt_price_slippage: None,
                    min_liquidity: None,
                },
                expected_layout_version: None,
                index: 0,
            },
            remaining_account_info: no_hooks(),
        }
        .data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                pos.position.clone(),
                pos.nft_account.clone(),
                user_token_x.clone(),
                user_token_y.clone(),
                self.reserve_x.clone(),
                self.reserve_y.clone(),
                self.mint_x.clone(),
                self.mint_y.clone(),
                signer.clone(),
                self.token_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_arrays[0].clone(),
                tick_arrays[1].clone(),
            ],
            seeds,
        )
    }

    /// `refresh_fees_and_rewards` of slot 0, so its fees are pending before a claim.
    #[inline(never)]
    pub fn refresh(
        &self,
        pos: &Position<'a, 'info>,
        signer: &AccountInfo<'info>,
        tick_arrays: [&AccountInfo<'info>; 2],
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(8);
        metas.push(w(self.pool));
        metas.push(w(pos.position));
        metas.push(r(pos.nft_account));
        metas.push(rs(signer));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(r(tick_arrays[0]));
        metas.push(r(tick_arrays[1]));
        let data = args::RefreshFeesAndRewards { bitmap: 1 }.data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                pos.position.clone(),
                pos.nft_account.clone(),
                signer.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_arrays[0].clone(),
                tick_arrays[1].clone(),
            ],
            seeds,
        )
    }

    /// `claim_fee`: the position's pending fees into `user_token_x` / `user_token_y`.
    #[inline(never)]
    pub fn claim_fee(
        &self,
        pos: &Position<'a, 'info>,
        signer: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(16);
        metas.push(r(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(w(pos.position));
        metas.push(r(pos.nft_account));
        metas.push(rs(signer));
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(w(user_token_x));
        metas.push(w(user_token_y));
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(self.memo_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        let data = args::ClaimFee {
            min_amount_x: 0,
            min_amount_y: 0,
            remaining_account_info: no_hooks(),
        }
        .data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
                pos.position.clone(),
                pos.nft_account.clone(),
                signer.clone(),
                self.reserve_x.clone(),
                self.reserve_y.clone(),
                user_token_x.clone(),
                user_token_y.clone(),
                self.mint_x.clone(),
                self.mint_y.clone(),
                self.token_program.clone(),
                self.memo_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
            ],
            seeds,
        )
    }

    /// `remove_liquidity_by_bps`: everything in slot 0 (10,000 bps).
    #[inline(never)]
    pub fn remove_all(
        &self,
        pos: &Position<'a, 'info>,
        signer: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        tick_arrays: [&AccountInfo<'info>; 2],
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(19);
        metas.push(w(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(w(pos.position));
        metas.push(r(pos.nft_account));
        metas.push(none()); // tick_array_bitmap_extension
        metas.push(w(user_token_x));
        metas.push(w(user_token_y));
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(rs(signer));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(self.memo_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(w(tick_arrays[0]));
        metas.push(w(tick_arrays[1]));
        let data = args::RemoveLiquidityByBps {
            parameters: RemoveLiquidityByBpsParameters {
                min_amount_x: 0,
                min_amount_y: 0,
                expected_layout_version: None,
                bps: 10_000,
                bitmap: Some(1),
            },
            remaining_account_info: no_hooks(),
        }
        .data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
                pos.position.clone(),
                pos.nft_account.clone(),
                user_token_x.clone(),
                user_token_y.clone(),
                self.reserve_x.clone(),
                self.reserve_y.clone(),
                self.mint_x.clone(),
                self.mint_y.clone(),
                signer.clone(),
                self.token_program.clone(),
                self.memo_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_arrays[0].clone(),
                tick_arrays[1].clone(),
            ],
            seeds,
        )
    }

    /// `open_limit_order`: a buy order of `lamports` wrapped SOL at one tick,
    /// paid from `user_token` by `owner`; `payer` pays the rent of the order,
    /// its NFT (`nft_mint`) and the NFT's account.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn open_buy_order(
        &self,
        nft_mint: &AccountInfo<'info>,
        nft_account: &AccountInfo<'info>,
        limit_order: &AccountInfo<'info>,
        user_token: &AccountInfo<'info>,
        payer: &AccountInfo<'info>,
        owner: &AccountInfo<'info>,
        token_2022_program: &AccountInfo<'info>,
        system_program: &AccountInfo<'info>,
        associated_token_program: &AccountInfo<'info>,
        tick_array: &AccountInfo<'info>,
        tick: i32,
        lamports: u64,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(19);
        metas.push(w(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(ws(nft_mint));
        metas.push(w(nft_account));
        metas.push(none()); // tick_array_bitmap_extension
        metas.push(w(self.reserve_y));
        metas.push(r(self.mint_y));
        metas.push(w(limit_order));
        metas.push(w(user_token));
        metas.push(none()); // referral
        metas.push(ws(payer));
        metas.push(rs(owner));
        metas.push(r(self.token_program));
        metas.push(r(token_2022_program));
        metas.push(r(system_program));
        metas.push(r(associated_token_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(w(tick_array));
        let data = args::OpenLimitOrder {
            parameters: OpenLimitOrderParameters {
                is_ask_side: false,
                max_amount: lamports,
                relative_tick: None,
                ticks: vec![TickLimitOrderAmount {
                    id: tick,
                    amount: lamports,
                }],
            },
            remaining_account_info: no_hooks(),
        }
        .data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
                nft_mint.clone(),
                nft_account.clone(),
                self.reserve_y.clone(),
                self.mint_y.clone(),
                limit_order.clone(),
                user_token.clone(),
                payer.clone(),
                owner.clone(),
                self.token_program.clone(),
                token_2022_program.clone(),
                system_program.clone(),
                associated_token_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_array.clone(),
            ],
            seeds,
        )
    }

    /// `swap`, exact in: `input` from `user_token_in`; the direction follows
    /// `user_token_out`'s mint. `tick_arrays` in the order the swap passes them.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn swap(
        &self,
        oracle: &AccountInfo<'info>,
        user_token_in: &AccountInfo<'info>,
        user_token_out: &AccountInfo<'info>,
        user: &AccountInfo<'info>,
        tick_arrays: &[AccountInfo<'info>],
        input: u64,
        minimum_output: u64,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(17 + tick_arrays.len());
        metas.push(w(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(none()); // tick_array_bitmap_extension
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(w(user_token_in));
        metas.push(w(user_token_out));
        metas.push(none()); // referral
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(w(oracle));
        metas.push(rs(user));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(self.memo_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        for array in tick_arrays {
            metas.push(w(array));
        }
        let data = args::Swap {
            parameters: SwapParameters {
                input_amount: input,
                minimum_output_amount: minimum_output,
            },
            remaining_accounts_info: no_hooks(),
        }
        .data();
        let mut infos = Vec::with_capacity(14 + tick_arrays.len());
        infos.extend_from_slice(&[
            self.pool.clone(),
            self.pool_authority.clone(),
            self.reserve_x.clone(),
            self.reserve_y.clone(),
            user_token_in.clone(),
            user_token_out.clone(),
            self.mint_x.clone(),
            self.mint_y.clone(),
            oracle.clone(),
            user.clone(),
            self.token_program.clone(),
            self.memo_program.clone(),
            self.event_authority.clone(),
            self.program.clone(),
        ]);
        infos.extend_from_slice(tick_arrays);
        call(metas, data, &infos, seeds)
    }

    /// `cancel_limit_order` at one tick: what the order bought into
    /// `user_token_x`, what is left of its SOL into `user_token_y`.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn cancel_order(
        &self,
        limit_order: &AccountInfo<'info>,
        nft_account: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        signer: &AccountInfo<'info>,
        tick_array: &AccountInfo<'info>,
        tick: i32,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(19);
        metas.push(w(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(none()); // tick_array_bitmap_extension
        metas.push(w(self.reserve_x));
        metas.push(w(self.reserve_y));
        metas.push(r(self.mint_x));
        metas.push(r(self.mint_y));
        metas.push(w(limit_order));
        metas.push(r(nft_account));
        metas.push(w(user_token_x));
        metas.push(w(user_token_y));
        metas.push(none()); // referral_token
        metas.push(rs(signer));
        metas.push(r(self.token_program));
        metas.push(r(self.token_program));
        metas.push(r(self.memo_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(w(tick_array));
        let data = args::CancelLimitOrder {
            parameters: CancelLimitOrderParameters {
                tick_ids: vec![tick],
                min_amount_x: 0,
                min_amount_y: 0,
            },
            remaining_account_info: no_hooks(),
        }
        .data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
                self.reserve_x.clone(),
                self.reserve_y.clone(),
                self.mint_x.clone(),
                self.mint_y.clone(),
                limit_order.clone(),
                nft_account.clone(),
                user_token_x.clone(),
                user_token_y.clone(),
                signer.clone(),
                self.token_program.clone(),
                self.memo_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_array.clone(),
            ],
            seeds,
        )
    }

    /// `close_limit_order`: the emptied order, its NFT and the NFT's account
    /// closed, their rent to `rent_receiver`.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn close_order(
        &self,
        limit_order: &AccountInfo<'info>,
        nft_mint: &AccountInfo<'info>,
        nft_account: &AccountInfo<'info>,
        owner: &AccountInfo<'info>,
        rent_receiver: &AccountInfo<'info>,
        token_2022_program: &AccountInfo<'info>,
        tick_array: &AccountInfo<'info>,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let mut metas = Vec::with_capacity(11);
        metas.push(r(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(w(limit_order));
        metas.push(w(nft_mint));
        metas.push(w(nft_account));
        metas.push(rs(owner));
        metas.push(w(rent_receiver));
        metas.push(r(token_2022_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        metas.push(w(tick_array));
        let data = args::CloseLimitOrder {}.data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
                limit_order.clone(),
                nft_mint.clone(),
                nft_account.clone(),
                owner.clone(),
                rent_receiver.clone(),
                token_2022_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
                tick_array.clone(),
            ],
            seeds,
        )
    }
}

/// The pool's current sqrt price, read from its account at the offset of
/// the IDL's `Pool` layout (checked at compile time below; the test script
/// also compares this field's bytes with the SDK's decoding while the price
/// is off the floor, where it differs from `init_sqrt_price` beside it).
pub fn pool_sqrt_price(pool: &AccountInfo) -> Result<u128> {
    require_keys_eq!(*pool.owner, dlmm_pro::ID, crate::SpikeError::WrongPool);
    let data = pool.try_borrow_data()?;
    require!(
        data.len() >= POOL_SQRT_PRICE + 16
            && data[..8] == *<dlmm_pro::accounts::Pool as anchor_lang::Discriminator>::DISCRIMINATOR,
        crate::SpikeError::WrongPool
    );
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&data[POOL_SQRT_PRICE..POOL_SQRT_PRICE + 16]);
    Ok(u128::from_le_bytes(bytes))
}

/// Where `sqrt_price` sits in a pool account (discriminator included).
pub const POOL_SQRT_PRICE: usize = 8 + core::mem::offset_of!(dlmm_pro::accounts::Pool, sqrt_price);
const POOL_INIT_SQRT_PRICE: usize = 8 + core::mem::offset_of!(dlmm_pro::accounts::Pool, init_sqrt_price);
const _: () = assert!(POOL_SQRT_PRICE == 360);
const _: () = assert!(POOL_INIT_SQRT_PRICE == 344);
