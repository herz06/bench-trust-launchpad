use anchor_lang::prelude::*;

/// Bench's settings for Meteora DLMM Pro (`["dlmm_settings"]`;
/// `docs/dlmm-pro.md`, section 2, item 1): its dedicated config and the
/// DLMM Pro template. An account of its own, because the global settings have
/// no room for a second config address. Created by the first of
/// `set_dlmm_config` and `set_dlmm_template`.
///
/// The admin passes the template's four free values (the tick spacing, the
/// floor tick, the fee step, the size of the pull's temporary order). The
/// program checks them against the starting market cap in the global settings
/// and works out everything else here itself, so these settings can't
/// disagree with each other or with DLMM Pro's price grid.
#[account]
pub struct DlmmSettings {
    /// Bench's dedicated DLMM Pro dynamic config, whose pool creator authority
    /// is this program's PDA `["dlmm_pool_creator"]`. All zero until
    /// `set_dlmm_config`.
    pub config: Pubkey,
    /// The starting market cap M0 (`Global.starting_market_cap`, lamports)
    /// the template below was checked against. 0 until `set_dlmm_template`. A
    /// launch refuses a template whose M0 is no longer the settings'.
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
    /// The fee scheduler's step (`docs/fee-schedule.md`, section 6), by the
    /// rule DAMM v2's step follows, from the floor's own market cap.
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
    /// Room for later settings. All zero for now.
    pub reserved: [u8; 64],
}

impl DlmmSettings {
    /// 175 bytes.
    pub const SPACE: usize = 8 + 32 + 8 + 2 + 4 + 4 + 16 + 8 + 4 + 8 + 8 + 4 + 4 + 1 + 64;

    /// Whether the admin has set Bench's DLMM Pro config.
    pub fn has_config(&self) -> bool {
        self.config != Pubkey::default()
    }

    /// Whether the admin has set the DLMM Pro template.
    pub fn has_template(&self) -> bool {
        self.starting_market_cap != 0 && self.floor_sqrt_price != 0
    }
}

const _: () = assert!(DlmmSettings::SPACE == 175);
