use anchor_lang::prelude::*;

/// A launched token's record, one per mint (`["launch", mint]`), created by
/// `dlmm_launch`. `payout` reads what the launch bought and counts the unpaid
/// tickets down; the pull and the fee claims read which AMM the token is on
/// (`amm`), and the pull counts itself here. The pool and the position they
/// take are the ones the token's DLMM Pro record names (`DlmmPool`), which
/// `dlmm_launch` copied into `pool` and `position` below.
#[account]
pub struct LaunchRecord {
    /// The token's mint.
    pub mint: Pubkey,
    /// The token's pool on Meteora DLMM Pro: the launch pool of the token
    /// and wrapped SOL.
    pub pool: Pubkey,
    /// The program's position (its NFT belongs to the token state).
    pub position: Pubkey,
    /// Unix time of the launch.
    pub launched_at: i64,
    /// Tokens the presale swap bought: the depositors' tokens, paid out as
    /// `floor(weight * tokens_bought / total weight)` each (the fill book).
    pub tokens_bought: u64,
    /// Tickets not paid out yet.
    pub unpaid_tickets: u32,
    pub bump: u8,
    /// Bump of the payout vault `["payout_vault", mint]`.
    pub payout_vault_bump: u8,
    /// Bump of the mint of the position's NFT,
    /// `["dlmm_position_nft_mint", mint]`.
    pub position_nft_mint_bump: u8,
    /// False in every record this program creates, and never read: a pull
    /// leaves no restart owed. The byte is from the time the program also
    /// launched on Meteora DAMM v2, where a pull could leave one, and a
    /// retired token's record may hold 1 here. It stays so that the fields
    /// after it keep their place.
    pub restart_pending: bool,
    /// Pulls so far.
    pub pulls: u32,
    /// Unix time of the last pull; 0 before the first.
    pub last_pull_at: i64,
    /// The AMM the token's pool is on: `AMM_DLMM_PRO` in every record this
    /// program creates. A token that launched on Meteora DAMM v2, while the
    /// program also launched there, holds 0 here. Such a token is retired
    /// (devnet has some; mainnet none): every instruction that touches a
    /// pool refuses its record (`WrongAmm`).
    pub amm: u8,
    /// Lamports the presale swap bought with: the fill's total (step 15),
    /// the part of the trusted sale its orders took. 0 in a record from
    /// before step 15, whose launch bought with the whole sale
    /// (`TokenState.presale_total`). Taken from `reserved`.
    pub filled_total: u64,
    /// Tokens the payout set aside in the payout vault for tickets whose
    /// token account couldn't take them, until `claim_tokens` pays them (the
    /// second review's H-04, 2026-11-27). The payout vault stays open while
    /// any wait. Taken from `reserved`: 0 in every record from before.
    pub parked_tokens: u64,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 34],
}

impl LaunchRecord {
    /// 191 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 8 + 8 + 4 + 1 + 1 + 1 + 1 + 4 + 8 + 1 + 8 + 8 + 34;
}

const _: () = assert!(LaunchRecord::SPACE == 191);
