//! The calls into Meteora DLMM Pro (`docs/dlmm-pro.md`).
//!
//! Every instruction's data comes from the types `declare_program!(dlmm_pro)`
//! generates from Meteora's own interface file (SDK 0.2.0-rc.0,
//! `anchor/idls/dlmm_pro.json`): discriminator and Borsh-encoded arguments.
//! The accounts are listed here in that file's order. Anchor's generated
//! `cpi` functions are not used: they grow each call's account list one push
//! at a time, and a program's heap is a fixed 32 KB that never frees, which a
//! pull's eight calls don't survive (measured with the test program of
//! 2026-11-20, `spike/dlmm-program`, which this file comes from). Here each
//! list is allocated at its final size once. A script holds every call
//! against the instruction the SDK builds for the same step
//! (`spike/lib/sdkCompare.ts`).
//!
//! Optional accounts that are left out are passed as DLMM Pro's own address,
//! as Anchor expects. One optional account is passed when the pool has it:
//! its tick array bitmap extension, which anyone can create for a pool
//! (`initialize_tick_bitmap_extension` takes only a payer). Once the pool
//! says it exists the SDK names it in every swap, and in the other calls
//! only for a tick array outside the pool's own bitmap, which Bench's never
//! are. Bench names it in all of them, and DLMM Pro takes it
//! (`tests/dlmm_vectors.rs` records those calls).

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::InstructionData;

use crate::dlmm_pro::{
    self,
    client::args,
    types::{
        AddLiquidityImbalanceParameters, AddLiquidityImbalanceSlippage, CancelLimitOrderParameters,
        FeeLimit, InitializePoolWithDynamicParameters, OpenLimitOrderParameters,
        OpenPositionParameters, RemainingAccountsInfo, RemoveLiquidityByBpsParameters,
        SwapExactInParameters, SwapPartialFillParameters, TickLimitOrderAmount, TickRange,
    },
};

/// The accounts of one pool that most calls share.
pub(super) struct Pool<'a, 'info> {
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
    /// The pool's tick array bitmap extension, if the pool has one
    /// (`layout::bitmap_extension_of`); `None` otherwise.
    pub bitmap_extension: Option<&'a AccountInfo<'info>>,
}

/// The position's two accounts.
pub(super) struct Position<'a, 'info> {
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
/// the interface file's order, then the tick arrays; `infos` names every
/// account once.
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
    /// The pool's bitmap extension where a call takes it: writable if the
    /// pool has one, left out otherwise.
    fn bitmap_meta(&self) -> AccountMeta {
        match self.bitmap_extension {
            Some(extension) => w(extension),
            None => none(),
        }
    }

    /// `initialize_pool_with_dynamic_config`: the pair's pool through Bench's
    /// config, at an address that follows from the config and the two mints.
    /// The config's pool creator authority must sign: nobody else can create
    /// a pool through it. `payer` pays the rent of the pool, its oracle and
    /// its two reserves. A new pool has no bitmap extension.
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
        let metas = vec![
            w(self.pool),
            r(self.mint_x),
            r(self.mint_y),
            r(config),
            none(), // tick_array_bitmap_extension
            w(oracle),
            r(self.pool_authority),
            w(self.reserve_x),
            w(self.reserve_y),
            none(), // token_badge_x
            none(), // token_badge_y
            r(creator),
            ws(payer),
            rs(pool_creator_authority),
            r(self.token_program),
            r(self.token_program),
            r(system_program),
            r(self.event_authority),
            r(self.program),
        ];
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
        let metas = vec![
            r(self.pool),
            r(self.pool_authority),
            ws(nft_mint),
            w(pos.nft_account),
            w(pos.position),
            r(owner),
            ws(payer),
            r(token_2022_program),
            r(system_program),
            r(associated_token_program),
            r(self.event_authority),
            r(self.program),
            w(tick_arrays[0]),
            w(tick_arrays[1]),
        ];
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
        let metas = vec![
            w(self.pool),
            r(self.pool_authority),
            w(pos.position),
            r(pos.nft_account),
            self.bitmap_meta(),
            w(user_token_x),
            w(user_token_y),
            w(self.reserve_x),
            w(self.reserve_y),
            r(self.mint_x),
            r(self.mint_y),
            rs(signer),
            r(self.token_program),
            r(self.token_program),
            r(self.event_authority),
            r(self.program),
            w(tick_arrays[0]),
            w(tick_arrays[1]),
        ];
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
        let mut infos = Vec::with_capacity(17);
        infos.extend_from_slice(&[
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
            self.event_authority.clone(),
            self.program.clone(),
            tick_arrays[0].clone(),
            tick_arrays[1].clone(),
        ]);
        if let Some(extension) = self.bitmap_extension {
            infos.push(extension.clone());
        }
        call(metas, data, &infos, seeds)
    }

    /// The accounts of `swap` and of `swap_partial_fill`, one list in the
    /// interface file, then `tick_arrays` in the order the swap passes them;
    /// and every account of the call once.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    fn swap_accounts(
        &self,
        oracle: &AccountInfo<'info>,
        memo_program: &AccountInfo<'info>,
        user_token_in: &AccountInfo<'info>,
        user_token_out: &AccountInfo<'info>,
        user: &AccountInfo<'info>,
        tick_arrays: &[&AccountInfo<'info>],
    ) -> (Vec<AccountMeta>, Vec<AccountInfo<'info>>) {
        let mut metas = Vec::with_capacity(17 + tick_arrays.len());
        metas.push(w(self.pool));
        metas.push(r(self.pool_authority));
        metas.push(self.bitmap_meta());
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
        metas.push(r(memo_program));
        metas.push(r(self.event_authority));
        metas.push(r(self.program));
        for array in tick_arrays {
            metas.push(w(array));
        }
        let mut infos = Vec::with_capacity(15 + tick_arrays.len());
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
            memo_program.clone(),
            self.event_authority.clone(),
            self.program.clone(),
        ]);
        for array in tick_arrays {
            infos.push((*array).clone());
        }
        if let Some(extension) = self.bitmap_extension {
            infos.push(extension.clone());
        }
        (metas, infos)
    }

    /// `swap`, exact in: `input` from `user_token_in`; the direction follows
    /// `user_token_out`'s mint. `tick_arrays` in the order the swap passes
    /// them.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn swap(
        &self,
        oracle: &AccountInfo<'info>,
        memo_program: &AccountInfo<'info>,
        user_token_in: &AccountInfo<'info>,
        user_token_out: &AccountInfo<'info>,
        user: &AccountInfo<'info>,
        tick_arrays: &[&AccountInfo<'info>],
        input: u64,
        minimum_output: u64,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let (metas, infos) =
            self.swap_accounts(oracle, memo_program, user_token_in, user_token_out, user, tick_arrays);
        let data = args::Swap {
            parameters: SwapExactInParameters {
                input_amount: input,
                minimum_output_amount: minimum_output,
            },
            remaining_accounts_info: no_hooks(),
        }
        .data();
        call(metas, data, &infos, seeds)
    }

    /// `swap_partial_fill` (DLMM Pro 0.2.0) with a tick limit, one base unit
    /// of `user_token_in` offered and no tick array: through a stretch that
    /// holds no liquidity it moves the pool's price to the price of
    /// `tick_limit` and takes and pays nothing. The direction follows
    /// `user_token_out`'s mint, as for `swap`. After a move down the pool
    /// counts its price in the tick below `tick_limit`, after a move up in
    /// `tick_limit` itself; where the pool's tick is already past the limit
    /// in that direction, nothing moves (the SDK's `quotePartialFill`).
    ///
    /// That the stretch is empty is the caller's to know, and where the
    /// price ended and that nothing left its accounts the caller's to check:
    /// with liquidity on the way and its tick arrays named, this call would
    /// be a trade of one base unit.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn move_price(
        &self,
        oracle: &AccountInfo<'info>,
        memo_program: &AccountInfo<'info>,
        user_token_in: &AccountInfo<'info>,
        user_token_out: &AccountInfo<'info>,
        user: &AccountInfo<'info>,
        tick_limit: i32,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let (metas, infos) = self.swap_accounts(oracle, memo_program, user_token_in, user_token_out, user, &[]);
        let data = args::SwapPartialFill {
            parameters: SwapPartialFillParameters {
                input_amount: 1,
                minimum_output_amount: 0,
                tick_id_limit: Some(tick_limit),
                fee_limit: FeeLimit {
                    max_transfer_fee_input_mint_bps: None,
                    max_transfer_fee_output_mint_bps: None,
                    max_trading_fee_numerator: None,
                },
            },
            remaining_accounts_info: no_hooks(),
        }
        .data();
        call(metas, data, &infos, seeds)
    }

    /// `refresh_fees_and_rewards` of slot 0, so that the position's fees are
    /// pending before a claim. It writes the pool and the position; the tick
    /// arrays are only read.
    #[inline(never)]
    pub fn refresh(
        &self,
        pos: &Position<'a, 'info>,
        signer: &AccountInfo<'info>,
        tick_arrays: [&AccountInfo<'info>; 2],
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let metas = vec![
            w(self.pool),
            r(self.pool_authority),
            w(pos.position),
            r(pos.nft_account),
            rs(signer),
            r(self.event_authority),
            r(self.program),
            r(tick_arrays[0]),
            r(tick_arrays[1]),
        ];
        let data = args::RefreshFeesAndRewards { bitmap: 1 }.data();
        call(
            metas,
            data,
            &[
                self.pool.clone(),
                self.pool_authority.clone(),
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

    /// `claim_fee`: the position's pending fees into `user_token_x` and
    /// `user_token_y`. The pool is only read.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn claim_fee(
        &self,
        pos: &Position<'a, 'info>,
        memo_program: &AccountInfo<'info>,
        signer: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let metas = vec![
            r(self.pool),
            r(self.pool_authority),
            w(pos.position),
            r(pos.nft_account),
            rs(signer),
            w(self.reserve_x),
            w(self.reserve_y),
            w(user_token_x),
            w(user_token_y),
            r(self.mint_x),
            r(self.mint_y),
            r(self.token_program),
            r(self.token_program),
            r(memo_program),
            r(self.event_authority),
            r(self.program),
        ];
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
                memo_program.clone(),
                self.event_authority.clone(),
                self.program.clone(),
            ],
            seeds,
        )
    }

    /// `remove_liquidity_by_bps`: everything in slot 0 (10,000 bps), the
    /// tokens into `user_token_x`, the SOL into `user_token_y`.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    pub fn remove_all(
        &self,
        pos: &Position<'a, 'info>,
        memo_program: &AccountInfo<'info>,
        signer: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        tick_arrays: [&AccountInfo<'info>; 2],
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let metas = vec![
            w(self.pool),
            r(self.pool_authority),
            w(pos.position),
            r(pos.nft_account),
            self.bitmap_meta(),
            w(user_token_x),
            w(user_token_y),
            w(self.reserve_x),
            w(self.reserve_y),
            r(self.mint_x),
            r(self.mint_y),
            rs(signer),
            r(self.token_program),
            r(self.token_program),
            r(memo_program),
            r(self.event_authority),
            r(self.program),
            w(tick_arrays[0]),
            w(tick_arrays[1]),
        ];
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
        let mut infos = Vec::with_capacity(18);
        infos.extend_from_slice(&[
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
            memo_program.clone(),
            self.event_authority.clone(),
            self.program.clone(),
            tick_arrays[0].clone(),
            tick_arrays[1].clone(),
        ]);
        if let Some(extension) = self.bitmap_extension {
            infos.push(extension.clone());
        }
        call(metas, data, &infos, seeds)
    }

    /// `open_limit_order`: a buy order of `lamports` wrapped SOL at one tick,
    /// paid from `user_token` by `owner`. `payer` pays the rent of the order,
    /// of its NFT's mint (`nft_mint`, which signs) and of the NFT's account.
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
        let metas = vec![
            w(self.pool),
            r(self.pool_authority),
            ws(nft_mint),
            w(nft_account),
            self.bitmap_meta(),
            w(self.reserve_y),
            r(self.mint_y),
            w(limit_order),
            w(user_token),
            none(), // referral
            ws(payer),
            rs(owner),
            r(self.token_program),
            r(token_2022_program),
            r(system_program),
            r(associated_token_program),
            r(self.event_authority),
            r(self.program),
            w(tick_array),
        ];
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
        let mut infos = Vec::with_capacity(18);
        infos.extend_from_slice(&[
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
        ]);
        if let Some(extension) = self.bitmap_extension {
            infos.push(extension.clone());
        }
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
        memo_program: &AccountInfo<'info>,
        user_token_x: &AccountInfo<'info>,
        user_token_y: &AccountInfo<'info>,
        signer: &AccountInfo<'info>,
        tick_array: &AccountInfo<'info>,
        tick: i32,
        seeds: &[&[&[u8]]],
    ) -> Result<()> {
        let metas = vec![
            w(self.pool),
            r(self.pool_authority),
            self.bitmap_meta(),
            w(self.reserve_x),
            w(self.reserve_y),
            r(self.mint_x),
            r(self.mint_y),
            w(limit_order),
            r(nft_account),
            w(user_token_x),
            w(user_token_y),
            none(), // referral_token
            rs(signer),
            r(self.token_program),
            r(self.token_program),
            r(memo_program),
            r(self.event_authority),
            r(self.program),
            w(tick_array),
        ];
        let data = args::CancelLimitOrder {
            parameters: CancelLimitOrderParameters {
                tick_ids: vec![tick],
                min_amount_x: 0,
                min_amount_y: 0,
            },
            remaining_account_info: no_hooks(),
        }
        .data();
        let mut infos = Vec::with_capacity(17);
        infos.extend_from_slice(&[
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
            memo_program.clone(),
            self.event_authority.clone(),
            self.program.clone(),
            tick_array.clone(),
        ]);
        if let Some(extension) = self.bitmap_extension {
            infos.push(extension.clone());
        }
        call(metas, data, &infos, seeds)
    }

    /// `close_limit_order`: the emptied order, its NFT's mint and the NFT's
    /// account closed, their rent to `rent_receiver`.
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
        let metas = vec![
            r(self.pool),
            r(self.pool_authority),
            w(limit_order),
            w(nft_mint),
            w(nft_account),
            rs(owner),
            w(rent_receiver),
            r(token_2022_program),
            r(self.event_authority),
            r(self.program),
            w(tick_array),
        ];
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
