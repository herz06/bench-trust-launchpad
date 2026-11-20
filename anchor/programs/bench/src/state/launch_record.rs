use anchor_lang::prelude::*;

/// A launched token's pool and position, one per mint (`["launch", mint]`),
/// created by `launch`. Later steps (the pull, fee claims) pin the pool and
/// the position against it.
#[account]
pub struct LaunchRecord {
    /// The token's mint.
    pub mint: Pubkey,
    /// The token's DAMM v2 pool, created through Bench's config.
    pub pool: Pubkey,
    /// The program-owned position (its NFT belongs to the token state).
    pub position: Pubkey,
    /// Unix time of the launch.
    pub launched_at: i64,
    /// Tokens the presale swap bought: the depositors' tokens, paid out as
    /// `floor(deposit * tokens_bought / presale_total)` each.
    pub tokens_bought: u64,
    /// Tickets not paid out yet.
    pub unpaid_tickets: u32,
    pub bump: u8,
    /// Bump of the payout vault `["payout_vault", mint]`.
    pub payout_vault_bump: u8,
    /// Bump of the position NFT mint `["position_nft_mint", mint]`.
    pub position_nft_mint_bump: u8,
    /// A pull's price drop didn't reach the pool's minimum price, so its
    /// restart is still owed: `reseed` does it, and until then `withdraw_all`
    /// is refused. A record from before this field existed reads as false.
    pub restart_pending: bool,
    /// Pulls so far.
    pub pulls: u32,
    /// Unix time of the last pull; 0 before the first.
    pub last_pull_at: i64,
    /// The AMM the token's pool is on: `AMM_DAMM_V2` or `AMM_DLMM_PRO`
    /// (`docs/dlmm-pro.md`). Taken from the reserved room, so a record from
    /// before reads as DAMM v2.
    pub amm: u8,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 50],
}

impl LaunchRecord {
    /// 191 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 8 + 8 + 4 + 1 + 1 + 1 + 1 + 4 + 8 + 1 + 50;
}

const _: () = assert!(LaunchRecord::SPACE == 191);
