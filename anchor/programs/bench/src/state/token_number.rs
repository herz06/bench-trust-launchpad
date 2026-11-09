use anchor_lang::prelude::*;

/// One token per number (`["token_number", number as u32 LE]`): which mint
/// carries the name `TT <number>`.
#[account]
pub struct TokenNumber {
    pub mint: Pubkey,
    pub bump: u8,
}

impl TokenNumber {
    /// 41 bytes.
    pub const SPACE: usize = 8 + 32 + 1;
}

const _: () = assert!(TokenNumber::SPACE == 41);
