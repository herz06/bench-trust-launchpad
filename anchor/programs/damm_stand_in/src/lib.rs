//! Test only, never deployed. Stands in for Meteora's DAMM v2, at DAMM v2's
//! own address, in Bench's tests (`programs/bench/tests/damm_stand_in.rs`).
//!
//! Bench's token state signs every call Bench makes into DAMM v2, and it is
//! the authority of Bench's token vault and of the wrapped-SOL account the SOL
//! passes through, so DAMM v2 could move anything out of either. After each
//! call Bench checks what left them (`instructions/damm.rs`). This program
//! takes more than it should, so the tests can show Bench refusing.
//!
//! It answers the four calls Bench makes into a launched pool. Which rule it
//! breaks is the first byte of the pool's `padding_0`, which the test writes
//! and which neither Bench nor DAMM v2 reads:
//! - 0: nothing moves;
//! - 1: the fee claim takes 1 token from Bench's vault;
//! - 2: the removal takes 1 token from Bench's vault;
//! - 3: the sale takes 1 token more than it was offered;
//! - 4: the removal pays 1,000 lamports of wrapped SOL in, and the sale takes
//!   1 back;
//! - 5: the removal pays 1,000 lamports of wrapped SOL in, and the restart
//!   takes 1 back.
//!
//! It must run at DAMM v2's address, so it declares it: Anchor refuses to run
//! a program at an address other than its own.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};

declare_id!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");

/// DAMM v2's discriminators of the four calls (`anchor/idls/cp_amm.json`).
const CLAIM_POSITION_FEE: [u8; 8] = [180, 38, 154, 17, 133, 33, 162, 211];
const REMOVE_ALL_LIQUIDITY: [u8; 8] = [10, 51, 61, 35, 112, 105, 24, 85];
const SWAP2: [u8; 8] = [65, 75, 63, 76, 235, 91, 91, 136];
const ADD_LIQUIDITY: [u8; 8] = [181, 157, 89, 67, 143, 182, 52, 72];

/// Where the pool's `padding_0` starts (after the 8-byte discriminator).
pub const MODE_OFFSET: usize = 328;
/// What mode 4 and 5's removal pays in.
pub const PAID_IN: u64 = 1_000;

/// SPL Token's address and its `Transfer` instruction.
const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_TRANSFER: u8 = 3;

#[program]
pub mod damm_stand_in {
    use super::*;

    /// Never called: Bench's calls arrive through the fallback.
    pub fn unused(_ctx: Context<Unused>) -> Result<()> {
        Ok(())
    }

    /// Every call Bench makes, by DAMM v2's discriminators.
    pub fn fallback<'info>(
        program_id: &Pubkey,
        accounts: &'info [AccountInfo<'info>],
        data: &[u8],
    ) -> Result<()> {
        let tag: [u8; 8] = data
            .get(..8)
            .and_then(|tag| tag.try_into().ok())
            .ok_or(ProgramError::InvalidInstructionData)?;
        let account = |index: usize| -> Result<&'info AccountInfo<'info>> {
            accounts.get(index).ok_or_else(|| ProgramError::NotEnoughAccountKeys.into())
        };
        // SPL Token, which every call passes on.
        let token = accounts
            .iter()
            .find(|account| account.key() == TOKEN_PROGRAM)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        match tag {
            // pool_authority, pool, position, Bench's vault, Bench's wSOL,
            // the pool's two vaults, the mints, the NFT account, the token
            // state, the token programs, ...
            CLAIM_POSITION_FEE | REMOVE_ALL_LIQUIDITY => {
                let mode = mode(account(1)?)?;
                let token_state = account(10)?;
                if (tag == CLAIM_POSITION_FEE && mode == 1) || (tag == REMOVE_ALL_LIQUIDITY && mode == 2) {
                    transfer(token, account(3)?, account(5)?, token_state, 1)?;
                }
                if tag == REMOVE_ALL_LIQUIDITY && (mode == 4 || mode == 5) {
                    pay_in(program_id, token, account(0)?, account(6)?, account(4)?)?;
                }
                Ok(())
            }
            // pool_authority, pool, input (Bench's vault), output (Bench's
            // wSOL), the pool's two vaults, the mints, the payer (the token
            // state), ...
            SWAP2 => {
                let mode = mode(account(1)?)?;
                let offered = data
                    .get(8..16)
                    .and_then(|bytes| bytes.try_into().ok())
                    .map(u64::from_le_bytes)
                    .ok_or(ProgramError::InvalidInstructionData)?;
                let token_state = account(8)?;
                if mode == 3 {
                    let more = offered.checked_add(1).ok_or(ProgramError::ArithmeticOverflow)?;
                    transfer(token, account(2)?, account(4)?, token_state, more)?;
                }
                if mode == 4 {
                    transfer(token, account(3)?, account(5)?, token_state, 1)?;
                }
                Ok(())
            }
            // pool, position, Bench's vault, Bench's wSOL, the pool's two
            // vaults, the mints, the NFT account, the token state, ...
            ADD_LIQUIDITY => {
                if mode(account(0)?)? == 5 {
                    transfer(token, account(3)?, account(5)?, account(9)?, 1)?;
                }
                Ok(())
            }
            _ => Err(ProgramError::InvalidInstructionData.into()),
        }
    }
}

#[derive(Accounts)]
pub struct Unused {}

/// The rule to break, from the pool's padding.
fn mode(pool: &AccountInfo) -> Result<u8> {
    let data = pool.try_borrow_data()?;
    Ok(data.get(MODE_OFFSET).copied().unwrap_or(0))
}

/// Moves `amount` with SPL Token, `authority` signing. When it is Bench's
/// token state, its signature comes from Bench's own call into this program.
fn transfer<'info>(
    token: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    let mut data = vec![TOKEN_TRANSFER];
    data.extend_from_slice(&amount.to_le_bytes());
    let instruction = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(from.key(), false),
            AccountMeta::new(to.key(), false),
            AccountMeta::new_readonly(authority.key(), true),
        ],
        data,
    };
    invoke(&instruction, &[from.clone(), to.clone(), authority.clone(), token.clone()])?;
    Ok(())
}

/// Pays `PAID_IN` lamports of wrapped SOL from the pool's SOL vault into
/// Bench's wrapped-SOL account, signed as DAMM v2's pool authority.
fn pay_in<'info>(
    program_id: &Pubkey,
    token: &AccountInfo<'info>,
    pool_authority: &AccountInfo<'info>,
    pool_sol_vault: &AccountInfo<'info>,
    bench_wsol: &AccountInfo<'info>,
) -> Result<()> {
    let (_, bump) = Pubkey::find_program_address(&[b"pool_authority"], program_id);
    let mut data = vec![TOKEN_TRANSFER];
    data.extend_from_slice(&PAID_IN.to_le_bytes());
    let instruction = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(pool_sol_vault.key(), false),
            AccountMeta::new(bench_wsol.key(), false),
            AccountMeta::new_readonly(pool_authority.key(), true),
        ],
        data,
    };
    invoke_signed(
        &instruction,
        &[pool_sol_vault.clone(), bench_wsol.clone(), pool_authority.clone(), token.clone()],
        &[&[b"pool_authority", &[bump]]],
    )?;
    Ok(())
}
