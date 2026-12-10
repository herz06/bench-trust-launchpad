use anchor_lang::prelude::*;

/// The template (`["dlmm_settings"]`; `docs/creator-withdrawal-model.md`,
/// Template; `docs/dlmm-pro.md`, section 2, item 1): what every new token's
/// pool on Meteora DLMM Pro is created with. An account of its own, beside
/// the global settings, created by `set_dlmm_template`. It also names the
/// dynamic config of Meteora's that every pool is created through
/// (`set_dlmm_config`, `dlmm_create_pool`).
///
/// The admin passes the starting market cap, the tick spacing, the size of
/// the pull's temporary order, and what follows from them (the exact
/// starting price, the floor tick, the fee step). The program checks each
/// against the starting market cap and works out everything else here
/// itself, so the template can't disagree with itself or with DLMM Pro's
/// price grid.
#[account]
pub struct DlmmSettings {
    /// The starting market cap M0, in lamports: what the whole supply is
    /// worth at the price the template was checked against. Above 0 in every
    /// template the program accepts.
    pub starting_market_cap: u64,
    /// DLMM Pro's tick spacing: ranges begin and end on its multiples.
    pub tick_spacing: u16,
    /// The floor: the usable tick whose price is nearest M0's. The position's
    /// range, and the pool's price, start there.
    pub floor_tick: i32,
    /// The top of the position's range: the highest usable tick.
    pub top_tick: i32,
    /// The floor tick's price as DLMM Pro stores prices: sqrt(lamports per
    /// base unit) in Q64.64, by DLMM Pro's own formula.
    pub floor_sqrt_price: u128,
    /// The access rule's target: how far, as a sqrt price in basis points of
    /// the floor's, a swap would have to take the price before anyone but the
    /// token state could add liquidity, withdraw or place an order. The top
    /// tick's price over the floor's, so only buying the range empty gets
    /// there.
    pub target_increase_bps: u64,
    /// The fee scheduler's step (`docs/fee-schedule.md`, section 6), from
    /// the floor's own market cap (`fee_schedule::is_fee_step`).
    pub fee_sqrt_price_step_bps: u32,
    /// Lamports of the buy order a pull places at the floor for the length
    /// of its transaction.
    pub order_lamports: u64,
    /// Tokens (base units) a pull sells into that order: half of what the
    /// order can take at the floor's price.
    pub order_sale_tokens: u64,
    /// The index of the tick array that holds the floor tick, and of the one
    /// that holds the top tick. Both inside the pool's own bitmap.
    pub floor_array_index: i32,
    pub top_array_index: i32,
    pub bump: u8,
    /// Bench's DLMM Pro config (`set_dlmm_config`): a dynamic config of
    /// Meteora's whose pool creator authority is this program's PDA
    /// `["dlmm_pool_creator"]`. All zeros until it is set, and no pool can be
    /// created until then. Out of the room the account kept for later
    /// settings, so the account is as long as before.
    pub pool_config: Pubkey,
    /// Room for later settings. All zero for now.
    pub reserved: [u8; 32],
}

impl DlmmSettings {
    /// 143 bytes.
    pub const SPACE: usize = 8 + 8 + 2 + 4 + 4 + 16 + 8 + 4 + 8 + 8 + 4 + 4 + 1 + 32 + 32;

    /// Whether the account holds a template. Always, today: the instruction
    /// that creates the account writes one.
    pub fn has_template(&self) -> bool {
        self.starting_market_cap != 0 && self.floor_sqrt_price != 0
    }

    /// Whether Bench's DLMM Pro config is set.
    pub fn has_config(&self) -> bool {
        self.pool_config != Pubkey::default()
    }
}

const _: () = assert!(DlmmSettings::SPACE == 143);
