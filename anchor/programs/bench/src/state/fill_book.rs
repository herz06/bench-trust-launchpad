use anchor_lang::prelude::*;

/// Where a close's fill stands.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum FillPhase {
    /// The orders are being revealed into the book.
    Revealing,
    /// `fill_orders` has started: no more reveals.
    Filling,
    /// Done: `total` is what the launch buys with.
    Filled,
    /// The launch ran: the refunds wait in this account until the payouts.
    Launched,
}

/// A close's fill (`["fill_book", mint, closed_at]`; `docs/creator-withdrawal-
/// model.md`, Presale and launch): the header of the orders revealed after
/// the close, which are in `FillOrders` (`fill.rs`), where the fill stands,
/// and its outcome. After the launch it also holds the refunds, until
/// `payout` has paid them; it closes, its rent going to Bench's payer, with
/// the last payout. A book whose close lapsed closes with
/// `close_stale_fill_book`.
///
/// It is small and the same size for every sale: the launch reads only this,
/// so the launch costs the same with 1 or 10,000 orders.
#[account]
pub struct FillBook {
    /// The token's mint.
    pub mint: Pubkey,
    /// The close this book belongs to: the token state's `closed_at` then.
    pub closed_at: i64,
    /// Orders in the sale at the close (`depositors`): one entry each.
    pub capacity: u32,
    /// Orders revealed so far.
    pub count: u32,
    pub phase: FillPhase,
    /// The curve's start on the lamports buyers pay (`fill::fill_curve_m`),
    /// set when the fill starts.
    pub curve_m: u64,
    /// Where the fill is in the amount-sorted and the level-sorted arrays.
    pub next_by_amount: u32,
    pub next_by_level: u32,
    /// Orders still active.
    pub active: u32,
    /// Whether the fill is stopping the orders whose level the sale
    /// reached, `group_level`.
    pub in_group: bool,
    pub group_level: u64,
    /// Lamports of the orders that have stopped.
    pub stopped_total: u64,
    /// Every active order's share so far.
    pub level: u64,
    /// The sale so far: `stopped_total + active * level`.
    pub pool: u64,
    /// The weight every active order has so far (scaled by 2^32).
    pub weight_sum: u128,
    /// The sale's total once filled: what the launch buys with.
    pub total: u64,
    /// The sum of all orders' weights.
    pub total_weight: u128,
    /// Refunds not paid out yet, in this account's lamports since the launch.
    pub refunds: u64,
    pub bump: u8,
    /// Bump of the orders account `["fill_orders", mint, closed_at]`.
    pub orders_bump: u8,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 32],
}

impl FillBook {
    /// 192 bytes.
    pub const SPACE: usize =
        8 + 32 + 8 + 4 + 4 + 1 + 8 + 4 + 4 + 4 + 1 + 8 + 8 + 8 + 8 + 16 + 8 + 16 + 8 + 1 + 1 + 32;
}

const _: () = assert!(FillBook::SPACE == 192);
