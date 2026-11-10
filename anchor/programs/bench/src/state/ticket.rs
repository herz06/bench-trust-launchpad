use anchor_lang::prelude::*;

/// A connection's deposit in one token's trusted sale (`["ticket", mint,
/// depositor]`). Created by their first deposit (Bench's payer pays the rent),
/// added to by later ones, emptied by `presale_withdraw`. It also remembers
/// the last approval used, so no approval works twice; it closes (refunding
/// the rent to Bench's payer) once it's empty and that approval has expired.
#[account]
pub struct Ticket {
    /// The depositing connection's wallet.
    pub depositor: Pubkey,
    /// The token whose trusted sale this is.
    pub mint: Pubkey,
    /// Lamports deposited and not taken back.
    pub amount: u64,
    /// Expiry of the last approval a deposit used; the next must expire later.
    pub last_approval_expires_at: i64,
    pub bump: u8,
    /// Room for the payout (step 5). All zero for now.
    pub reserved: [u8; 32],
}

impl Ticket {
    /// 121 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 8 + 1 + 32;
}

const _: () = assert!(Ticket::SPACE == 121);
