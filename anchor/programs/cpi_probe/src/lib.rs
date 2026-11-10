//! Test only, never deployed. Bench's program refuses to run some of its
//! instructions when another program calls them (`passkey::require_top_level`):
//! the pull, the pull-key changes and `presale_deposit`. This program is that
//! other program in the tests (`programs/bench/tests/top_level.rs`): it passes
//! one instruction on, unchanged, through CPI.
//!
//! Its address is a throwaway: no keypair for it is kept anywhere.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke;

declare_id!("D4tVFbuMXHZm58YeQBzqZY3rijKTCzocSs6Cs24Y6fem");

#[program]
pub mod cpi_probe {
    use super::*;

    /// Calls the program in the first remaining account with `data` and the
    /// other remaining accounts, each as writable and as signing as it came.
    pub fn forward(ctx: Context<Forward>, data: Vec<u8>) -> Result<()> {
        let (program, accounts) = ctx
            .remaining_accounts
            .split_first()
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        let instruction = Instruction {
            program_id: program.key(),
            accounts: accounts
                .iter()
                .map(|account| AccountMeta {
                    pubkey: account.key(),
                    is_signer: account.is_signer,
                    is_writable: account.is_writable,
                })
                .collect(),
            data,
        };
        invoke(&instruction, accounts)?;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Forward {}
