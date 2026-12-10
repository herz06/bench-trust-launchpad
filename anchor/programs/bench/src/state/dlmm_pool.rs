use anchor_lang::prelude::*;

/// A token's pool on Meteora DLMM Pro, one per mint (`["dlmm_pool", mint]`;
/// `docs/dlmm-pro.md`, section 2, item 2), written by `dlmm_create_pool`, the
/// first step of a DLMM Pro launch. From then on the token's lasting DLMM Pro
/// accounts are the ones named here: the second step, the fee claims and the
/// pull take no other pool, position, tick array or oracle. Two kinds of
/// account aren't named: the pool's bitmap extension, which anyone may create
/// later and which is checked against the pool when it exists, and the three
/// accounts of a pull's temporary order, which exist only inside the pull
/// and whose addresses the pull works out itself.
///
/// It also keeps the template values the pool was created with, so a token
/// keeps its own floor and order size whatever the settings say later.
#[account]
pub struct DlmmPool {
    /// The token's mint.
    pub mint: Pubkey,
    /// The token's DLMM Pro pool: the pool of the token and wrapped SOL made
    /// through `config`, or, for a token whose pool was created before Bench
    /// had a config (`config` all zeros), the pair's launch pool.
    pub pool: Pubkey,
    /// The pool's oracle account.
    pub oracle: Pubkey,
    /// The pool's token account for the token (token X).
    pub reserve_x: Pubkey,
    /// The pool's token account for wrapped SOL (token Y).
    pub reserve_y: Pubkey,
    /// The program's position (its NFT belongs to the token state).
    pub position: Pubkey,
    /// The Token-2022 account that holds the position's NFT.
    pub position_nft_account: Pubkey,
    /// The tick array that holds the floor tick.
    pub tick_array_lower: Pubkey,
    /// The tick array that holds the top tick.
    pub tick_array_upper: Pubkey,
    /// The floor tick's price (Q64.64 sqrt): the pool's starting price, and
    /// the price every pull lands on.
    pub floor_sqrt_price: u128,
    /// The position's range: from the floor tick to the top tick.
    pub floor_tick: i32,
    pub top_tick: i32,
    pub tick_spacing: u16,
    /// The pull's temporary buy order, in lamports, and the tokens (base
    /// units) a pull sells into it.
    pub order_lamports: u64,
    pub order_sale_tokens: u64,
    /// Unix time of the pool's creation.
    pub created_at: i64,
    pub bump: u8,
    /// Bump of the position NFT's mint `["dlmm_position_nft_mint", mint]`.
    pub position_nft_mint_bump: u8,
    /// Bump of the mint of the NFT of a pull's temporary buy order,
    /// `["dlmm_order_nft_mint", mint]`.
    pub order_nft_mint_bump: u8,
    /// The DLMM Pro config the pool was created through (`DlmmSettings`'s
    /// `pool_config` at the time). All zeros in the record of a launch pool,
    /// created before Bench had a config. Out of the room the record kept for
    /// later steps, so the record is as long as before.
    pub config: Pubkey,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 32],
}

impl DlmmPool {
    /// 413 bytes.
    pub const SPACE: usize = 8 + 9 * 32 + 16 + 4 + 4 + 2 + 8 + 8 + 8 + 1 + 1 + 1 + 32 + 32;
}

const _: () = assert!(DlmmPool::SPACE == 413);
