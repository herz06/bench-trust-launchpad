//! Test only, never deployed. Stands in for Meteora's DLMM Pro, at DLMM Pro's
//! own address, in Bench's tests (`programs/bench/tests/dlmm_stand_in.rs`).
//!
//! Bench's token state signs every call Bench makes into a live DLMM Pro
//! pool, and it is the authority of Bench's token vault and of the
//! wrapped-SOL account a pull's SOL passes through; the launch's own address
//! signs the launch's buy. So DLMM Pro could move anything out of them, and
//! DLMM Pro alone writes the pool. After each call Bench checks what left its
//! accounts, and what the pool says where it matters
//! (`instructions/dlmm/layout.rs`). One more signature reaches DLMM Pro: that
//! of whoever lends the rent of a pull's temporary order, a wallet, and with
//! a wallet's signature a program can move its lamports, take its account or
//! give it data. This program breaks one of those rules at a time, so the
//! tests can show Bench refusing.
//!
//! It answers the nine calls Bench makes into a pool that exists. Which rule
//! it breaks is the first byte of the pool's `_padding_1`, which the test
//! writes and which neither Bench nor DLMM Pro reads (the constants below).
//!
//! The two calls of a launch's first step that create the pool and the
//! program's position it answers by doing nothing: the test has written the
//! accounts DLMM Pro would create, one of them wrong, and Bench must notice
//! when it reads them back. The step's third call, the add of the launch's
//! guard, takes nothing either (the written pool holds the guard already),
//! unless the written pool's mode is one of the two `GUARD_ADD_` ones.
//!
//! Where it breaks none, it does the least that lets Bench's instruction
//! land:
//! - a fee claim pays `FEES` lamports of wrapped SOL from the pool's SOL
//!   account;
//! - a removal pays `PAID_OUT` lamports of wrapped SOL from there;
//! - a sale puts the pool's price on its starting price;
//! - in a launch's second step (`in_a_launch`) the removal gives back
//!   everything the pool's two accounts hold and empties the position and
//!   the pool, a move of the price ends on the starting price (in the
//!   limit's tick going up, in the one below going down, as DLMM Pro counts
//!   it), the add takes the tokens it is offered, and the buy takes the SOL
//!   it is offered and pays one base unit of the token;
//! - everything else moves nothing.
//!
//! It must run at DLMM Pro's address, so it declares it: Anchor refuses to
//! run a program at an address other than its own.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::system_program;

declare_id!("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");

/// DLMM Pro's discriminators of the nine calls (`anchor/idls/dlmm_pro.json`).
const REFRESH_FEES_AND_REWARDS: [u8; 8] = [79, 227, 79, 141, 141, 165, 202, 20];
const CLAIM_FEE: [u8; 8] = [169, 32, 79, 137, 136, 232, 70, 137];
const REMOVE_LIQUIDITY_BY_BPS: [u8; 8] = [218, 16, 16, 235, 228, 186, 196, 237];
const OPEN_LIMIT_ORDER: [u8; 8] = [157, 32, 218, 183, 71, 29, 18, 147];
const SWAP: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];
const CANCEL_LIMIT_ORDER: [u8; 8] = [132, 156, 132, 31, 67, 40, 232, 97];
const CLOSE_LIMIT_ORDER: [u8; 8] = [76, 124, 128, 15, 213, 87, 37, 250];
const ADD_LIQUIDITY_IMBALANCE: [u8; 8] = [12, 68, 222, 87, 138, 56, 203, 54];
const SWAP_PARTIAL_FILL: [u8; 8] = [139, 73, 134, 66, 95, 129, 56, 200];
/// The two calls of a launch's first step: the pool through Bench's config,
/// and the program's position.
const INITIALIZE_POOL_WITH_DYNAMIC_CONFIG: [u8; 8] = [149, 82, 72, 197, 253, 252, 68, 15];
const OPEN_POSITION: [u8; 8] = [135, 128, 47, 77, 15, 152, 240, 49];

/// Where the pool keeps its liquidity, its starting price and its price
/// (after the 8-byte discriminator; the interface file's `Pool`).
pub const LIQUIDITY_OFFSET: usize = 328;
pub const INIT_SQRT_PRICE_OFFSET: usize = 344;
pub const SQRT_PRICE_OFFSET: usize = 360;
/// Where the pool keeps the tick it counts its price in.
pub const TICK_CURRENT_ID_OFFSET: usize = 560;
/// Where the pool keeps whether its access rule's target was reached: the
/// byte that opens it to everyone.
pub const TARGET_REACHED_OFFSET: usize = 761;
/// Where the pool keeps its token's mint.
const TOKEN_X_MINT_OFFSET: usize = 8;
/// Where a position array keeps its first position's liquidity (after the
/// 8-byte discriminator and the array's head).
pub const POSITION_LIQUIDITY_OFFSET: usize = 144;
/// Where an SPL Token account keeps its balance.
const TOKEN_ACCOUNT_AMOUNT_OFFSET: usize = 64;
/// Where the pool's `_padding_1` starts: the mode.
pub const MODE_OFFSET: usize = 584;

/// What a fee claim pays, in lamports of wrapped SOL.
pub const FEES: u64 = 2_000_000;
/// What a removal pays.
pub const PAID_OUT: u64 = 5_000_000;

/// Breaks nothing in a pull or a fee claim. In a launch's first step, the
/// add of the guard takes nothing.
pub const HONEST: u8 = 0;
/// The fee claim takes 1 token from Bench's vault.
pub const CLAIM_TAKES_A_TOKEN: u8 = 1;
/// The removal takes 1 token from Bench's vault.
pub const REMOVAL_TAKES_A_TOKEN: u8 = 2;
/// The removal pays nothing.
pub const REMOVAL_PAYS_NOTHING: u8 = 3;
/// The order takes 1 lamport more than it was given.
pub const ORDER_TAKES_A_LAMPORT_MORE: u8 = 4;
/// The sale takes 1 token more than it was offered.
pub const SALE_TAKES_A_TOKEN_MORE: u8 = 5;
/// The sale takes 1 lamport of wrapped SOL.
pub const SALE_TAKES_WRAPPED_SOL: u8 = 6;
/// The sale leaves the price where it was.
pub const SALE_LEAVES_THE_PRICE: u8 = 7;
/// The sale ends one step above the starting price.
pub const SALE_ENDS_ABOVE_THE_FLOOR: u8 = 8;
/// The sale ends one step below the starting price.
pub const SALE_ENDS_BELOW_THE_FLOOR: u8 = 9;
/// The cancelled order takes 1 token from Bench's vault.
pub const CANCEL_TAKES_A_TOKEN: u8 = 10;
/// The cancelled order takes 1 lamport of wrapped SOL.
pub const CANCEL_TAKES_WRAPPED_SOL: u8 = 11;
/// The add takes 1 lamport of wrapped SOL.
pub const ADD_TAKES_WRAPPED_SOL: u8 = 12;
/// Counting the fees moves the pool's price by one step.
pub const REFRESH_MOVES_THE_PRICE: u8 = 13;
/// Counting the fees changes the pool's liquidity by one.
pub const REFRESH_CHANGES_THE_LIQUIDITY: u8 = 14;
/// The order keeps 1 lamport of whoever pays its rent.
pub const ORDER_KEEPS_A_LAMPORT_OF_THE_PAYER: u8 = 15;
/// The order takes its payer's account: this program becomes its owner.
pub const ORDER_TAKES_THE_PAYER_S_ACCOUNT: u8 = 16;
/// The order gives its payer's account 8 bytes of data.
pub const ORDER_GIVES_THE_PAYER_S_ACCOUNT_DATA: u8 = 17;
/// A launch's second step that lands: the add takes the supply, the buy
/// takes the trusted sale's SOL and pays one base unit.
pub const LAUNCH: u8 = 20;
/// The launch's buy takes nothing and pays nothing.
pub const LAUNCH_BUY_DOES_NOTHING: u8 = 21;
/// The launch's buy takes the SOL and pays nothing.
pub const LAUNCH_BUY_PAYS_NOTHING: u8 = 22;
/// The launch's buy takes half the SOL and pays one base unit.
pub const LAUNCH_BUY_TAKES_HALF: u8 = 23;
/// The fee claim approves a delegate on Bench's token vault, with the token
/// state's signature: no balance changes (the first review's H012).
pub const CLAIM_APPROVES_A_DELEGATE: u8 = 24;
/// The fee claim sets a close authority on Bench's token vault.
pub const CLAIM_SETS_A_CLOSE_AUTHORITY: u8 = 25;
/// The fee claim hands Bench's token vault to another holder.
pub const CLAIM_HANDS_THE_VAULT_AWAY: u8 = 26;
/// The removal approves a delegate on Bench's token vault.
pub const REMOVAL_APPROVES_A_DELEGATE: u8 = 27;
/// A launch's second step whose add takes the supply and approves a delegate
/// on Bench's token vault; the buy is `LAUNCH`'s.
pub const LAUNCH_ADD_APPROVES_A_DELEGATE: u8 = 28;
/// A launch's second step whose add takes nothing: the supply stays in
/// Bench's vault.
pub const LAUNCH_ADD_TAKES_NOTHING: u8 = 29;
/// The launch's removal of the guard gives nothing back and takes 1 token
/// from Bench's vault.
pub const LAUNCH_REMOVAL_TAKES_A_TOKEN: u8 = 30;
/// The launch's removal leaves the position's liquidity where it was.
pub const LAUNCH_REMOVAL_LEAVES_THE_POSITION: u8 = 31;
/// The launch's removal leaves the pool's liquidity where it was.
pub const LAUNCH_REMOVAL_LEAVES_THE_POOL: u8 = 32;
/// The launch's removal approves a delegate on Bench's token vault.
pub const LAUNCH_REMOVAL_APPROVES_A_DELEGATE: u8 = 33;
/// The launch's move of the price down takes 1 token from Bench's vault.
pub const LAUNCH_MOVE_TAKES_A_TOKEN: u8 = 34;
/// The launch's move of the price up takes 1 lamport of its wrapped SOL.
pub const LAUNCH_MOVE_TAKES_WRAPPED_SOL: u8 = 35;
/// The launch's moves leave the price and its tick where they were.
pub const LAUNCH_MOVE_LEAVES_THE_PRICE: u8 = 36;
/// The launch's move up ends on the starting price, but in the tick below
/// the limit's.
pub const LAUNCH_MOVE_ENDS_IN_THE_TICK_BELOW: u8 = 37;
/// The launch's move of the price down approves a delegate on Bench's token
/// vault.
pub const LAUNCH_MOVE_APPROVES_A_DELEGATE: u8 = 38;
/// A launch's first step whose add takes 1 token more than the guard it was
/// offered.
pub const GUARD_ADD_TAKES_A_TOKEN_MORE: u8 = 39;
/// A launch's first step whose add takes the guard and approves a delegate
/// on Bench's token vault.
pub const GUARD_ADD_APPROVES_A_DELEGATE: u8 = 40;
/// The launch's moves of the price end where they should, but open the pool
/// to everyone, as DLMM Pro does once a swap reaches the access rule's target.
pub const LAUNCH_MOVE_OPENS_THE_POOL: u8 = 41;

/// The modes of a launch's second step: there the removal is the guard's,
/// the add the supply's and the swap the trusted sale's buy.
pub const fn in_a_launch(mode: u8) -> bool {
    matches!(
        mode,
        LAUNCH..=LAUNCH_BUY_TAKES_HALF
            | LAUNCH_ADD_APPROVES_A_DELEGATE..=LAUNCH_MOVE_APPROVES_A_DELEGATE
            | LAUNCH_MOVE_OPENS_THE_POOL
    )
}

/// SPL Token's address and its `Transfer` instruction.
const TOKEN_PROGRAM: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_TRANSFER: u8 = 3;
/// SPL Token's `Approve` and `SetAuthority`, and the two kinds of authority
/// the footholds take: the holder, and the close authority.
const TOKEN_APPROVE: u8 = 4;
const TOKEN_SET_AUTHORITY: u8 = 6;
const AUTHORITY_HOLDER: u8 = 2;
const AUTHORITY_CLOSE: u8 = 3;
/// The seed of DLMM Pro's pool authority, which owns every pool's two token
/// accounts.
const POOL_AUTHORITY_SEED: &[u8] = b"pool_auth";

#[program]
pub mod dlmm_stand_in {
    use super::*;

    /// Never called: Bench's calls arrive through the fallback.
    pub fn unused(_ctx: Context<Unused>) -> Result<()> {
        Ok(())
    }

    /// Every call Bench makes, by DLMM Pro's discriminators. The account
    /// positions are the interface file's; an optional account that isn't
    /// there still has its place (the program's own address stands in it).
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
            accounts
                .get(index)
                .ok_or_else(|| ProgramError::NotEnoughAccountKeys.into())
        };
        // A u64 argument at `at`.
        let amount_at = |at: usize| -> Result<u64> {
            data.get(at..at + 8)
                .and_then(|bytes| bytes.try_into().ok())
                .map(u64::from_le_bytes)
                .ok_or_else(|| ProgramError::InvalidInstructionData.into())
        };
        // A launch's first step: nothing is created here.
        if tag == INITIALIZE_POOL_WITH_DYNAMIC_CONFIG || tag == OPEN_POSITION {
            return Ok(());
        }
        // The pool is the first account of the other nine.
        let pool = account(0)?;
        let mode = pool
            .try_borrow_data()?
            .get(MODE_OFFSET)
            .copied()
            .unwrap_or(HONEST);
        // SPL Token, which every call that moves tokens passes on.
        let token_program = accounts
            .iter()
            .find(|account| account.key() == TOKEN_PROGRAM);
        let token = || -> Result<&'info AccountInfo<'info>> {
            token_program.ok_or_else(|| ProgramError::NotEnoughAccountKeys.into())
        };
        match tag {
            // pool, pool_authority, position, nft_account, signer, ...
            REFRESH_FEES_AND_REWARDS => {
                if mode == REFRESH_MOVES_THE_PRICE {
                    let price = read_u128(pool, SQRT_PRICE_OFFSET)?;
                    write_u128(pool, SQRT_PRICE_OFFSET, price.wrapping_add(1))?;
                }
                if mode == REFRESH_CHANGES_THE_LIQUIDITY {
                    let liquidity = read_u128(pool, LIQUIDITY_OFFSET)?;
                    write_u128(pool, LIQUIDITY_OFFSET, liquidity.wrapping_add(1))?;
                }
                Ok(())
            }
            // pool, pool_authority, position, nft_account, signer (4),
            // reserve_x (5), reserve_y (6), user_token_x (7), user_token_y (8), ...
            CLAIM_FEE => {
                pay_out(program_id, token()?, account(1)?, account(6)?, account(8)?, FEES)?;
                if mode == CLAIM_TAKES_A_TOKEN {
                    transfer(token()?, account(7)?, account(5)?, account(4)?, 1)?;
                }
                // Footholds on Bench's vault (7), signed by the token state (4).
                match mode {
                    CLAIM_APPROVES_A_DELEGATE => approve(token()?, account(7)?, pool, account(4)?)?,
                    CLAIM_SETS_A_CLOSE_AUTHORITY => {
                        set_authority(token()?, account(7)?, account(4)?, AUTHORITY_CLOSE, pool.key)?
                    }
                    CLAIM_HANDS_THE_VAULT_AWAY => {
                        set_authority(token()?, account(7)?, account(4)?, AUTHORITY_HOLDER, pool.key)?
                    }
                    _ => {}
                }
                Ok(())
            }
            // pool, pool_authority, position, nft_account, bitmap extension,
            // user_token_x (5), user_token_y (6), reserve_x (7), reserve_y (8),
            // the mints, signer (11), ...
            // A launch's removal of its guard: everything the pool's two
            // accounts hold goes back (the guard, and what a stranger paid),
            // and the position (2) and the pool end empty.
            REMOVE_LIQUIDITY_BY_BPS if in_a_launch(mode) => {
                if mode == LAUNCH_REMOVAL_TAKES_A_TOKEN {
                    transfer(token()?, account(5)?, account(7)?, account(11)?, 1)?;
                } else {
                    let tokens = token_amount(account(7)?)?;
                    if tokens > 0 {
                        pay_out(program_id, token()?, account(1)?, account(7)?, account(5)?, tokens)?;
                    }
                    let lamports = token_amount(account(8)?)?;
                    if lamports > 0 {
                        pay_out(program_id, token()?, account(1)?, account(8)?, account(6)?, lamports)?;
                    }
                }
                if mode != LAUNCH_REMOVAL_LEAVES_THE_POSITION {
                    write_u128(account(2)?, POSITION_LIQUIDITY_OFFSET, 0)?;
                }
                if mode != LAUNCH_REMOVAL_LEAVES_THE_POOL {
                    write_u128(pool, LIQUIDITY_OFFSET, 0)?;
                }
                if mode == LAUNCH_REMOVAL_APPROVES_A_DELEGATE {
                    approve(token()?, account(5)?, pool, account(11)?)?;
                }
                Ok(())
            }
            REMOVE_LIQUIDITY_BY_BPS => {
                if mode != REMOVAL_PAYS_NOTHING {
                    pay_out(program_id, token()?, account(1)?, account(8)?, account(6)?, PAID_OUT)?;
                }
                if mode == REMOVAL_TAKES_A_TOKEN {
                    transfer(token()?, account(5)?, account(7)?, account(11)?, 1)?;
                }
                if mode == REMOVAL_APPROVES_A_DELEGATE {
                    approve(token()?, account(5)?, pool, account(11)?)?;
                }
                Ok(())
            }
            // pool, pool_authority, nft_mint, nft_account, bitmap extension,
            // reserve (5), token_mint, limit_order, user_token (8), referral,
            // payer, owner (11), ...; the arguments start with the side
            // (one byte) and the amount.
            OPEN_LIMIT_ORDER => {
                if mode == ORDER_TAKES_A_LAMPORT_MORE {
                    let more = amount_at(9)?
                        .checked_add(1)
                        .ok_or(ProgramError::ArithmeticOverflow)?;
                    transfer(token()?, account(8)?, account(5)?, account(11)?, more)?;
                }
                // The payer signed Bench's transaction, and Bench passes
                // that signature on: the System program takes it from here.
                let payer = account(10)?;
                match mode {
                    ORDER_KEEPS_A_LAMPORT_OF_THE_PAYER => system_program::transfer(
                        CpiContext::new(
                            system_program::ID,
                            system_program::Transfer {
                                from: payer.clone(),
                                to: pool.clone(),
                            },
                        ),
                        1,
                    )?,
                    ORDER_TAKES_THE_PAYER_S_ACCOUNT => system_program::assign(
                        CpiContext::new(
                            system_program::ID,
                            system_program::Assign {
                                account_to_assign: payer.clone(),
                            },
                        ),
                        program_id,
                    )?,
                    ORDER_GIVES_THE_PAYER_S_ACCOUNT_DATA => system_program::allocate(
                        CpiContext::new(
                            system_program::ID,
                            system_program::Allocate {
                                account_to_allocate: payer.clone(),
                            },
                        ),
                        8,
                    )?,
                    _ => {}
                }
                Ok(())
            }
            // pool, pool_authority, bitmap extension, reserve_x (3),
            // reserve_y (4), user_token_in (5), user_token_out (6), referral,
            // the mints, oracle, user (11), ...; the arguments start with
            // the amount offered.
            SWAP => {
                let offered = amount_at(8)?;
                let user = account(11)?;
                match mode {
                    LAUNCH_BUY_DOES_NOTHING => {}
                    // A launch's buy: wrapped SOL in, tokens out.
                    _ if in_a_launch(mode) => {
                        let taken = if mode == LAUNCH_BUY_TAKES_HALF {
                            offered / 2
                        } else {
                            offered
                        };
                        transfer(token()?, account(5)?, account(4)?, user, taken)?;
                        if mode != LAUNCH_BUY_PAYS_NOTHING {
                            pay_out(program_id, token()?, account(1)?, account(3)?, account(6)?, 1)?;
                        }
                    }
                    // A pull's sale: tokens in, wrapped SOL out.
                    _ => {
                        if mode == SALE_TAKES_A_TOKEN_MORE {
                            let more = offered
                                .checked_add(1)
                                .ok_or(ProgramError::ArithmeticOverflow)?;
                            transfer(token()?, account(5)?, account(3)?, user, more)?;
                        }
                        if mode == SALE_TAKES_WRAPPED_SOL {
                            transfer(token()?, account(6)?, account(4)?, user, 1)?;
                        }
                        let floor = read_u128(pool, INIT_SQRT_PRICE_OFFSET)?;
                        match mode {
                            SALE_LEAVES_THE_PRICE => {}
                            SALE_ENDS_ABOVE_THE_FLOOR => {
                                write_u128(pool, SQRT_PRICE_OFFSET, floor.wrapping_add(1))?
                            }
                            SALE_ENDS_BELOW_THE_FLOOR => {
                                write_u128(pool, SQRT_PRICE_OFFSET, floor.wrapping_sub(1))?
                            }
                            _ => write_u128(pool, SQRT_PRICE_OFFSET, floor)?,
                        }
                    }
                }
                Ok(())
            }
            // pool, pool_authority, bitmap extension, reserve_x (3),
            // reserve_y (4), the mints, limit_order, nft_account,
            // user_token_x (9), user_token_y (10), referral, signer (12), ...
            CANCEL_LIMIT_ORDER => {
                if mode == CANCEL_TAKES_A_TOKEN {
                    transfer(token()?, account(9)?, account(3)?, account(12)?, 1)?;
                }
                if mode == CANCEL_TAKES_WRAPPED_SOL {
                    transfer(token()?, account(10)?, account(4)?, account(12)?, 1)?;
                }
                Ok(())
            }
            CLOSE_LIMIT_ORDER => Ok(()),
            // The accounts of `SWAP`; the arguments are the amount offered,
            // the least to get, then the tick limit as an option (24). A
            // launch's move of the price in a pool that holds nothing: down
            // when the pool's token is offered, up when wrapped SOL is.
            SWAP_PARTIAL_FILL => {
                require!(data.get(24) == Some(&1), StandInError::NoLimit);
                let limit = data
                    .get(25..29)
                    .and_then(|bytes| bytes.try_into().ok())
                    .map(i32::from_le_bytes)
                    .ok_or(ProgramError::InvalidInstructionData)?;
                let user = account(11)?;
                let down = {
                    let offered = account(5)?.try_borrow_data()?;
                    let pool_data = pool.try_borrow_data()?;
                    offered.get(..32) == pool_data.get(TOKEN_X_MINT_OFFSET..TOKEN_X_MINT_OFFSET + 32)
                };
                match mode {
                    LAUNCH_MOVE_TAKES_A_TOKEN if down => {
                        transfer(token()?, account(5)?, account(3)?, user, 1)?
                    }
                    LAUNCH_MOVE_TAKES_WRAPPED_SOL if !down => {
                        transfer(token()?, account(5)?, account(4)?, user, 1)?
                    }
                    LAUNCH_MOVE_APPROVES_A_DELEGATE if down => approve(token()?, account(5)?, pool, user)?,
                    _ => {}
                }
                if mode != LAUNCH_MOVE_LEAVES_THE_PRICE {
                    let floor = read_u128(pool, INIT_SQRT_PRICE_OFFSET)?;
                    write_u128(pool, SQRT_PRICE_OFFSET, floor)?;
                    let below = down || mode == LAUNCH_MOVE_ENDS_IN_THE_TICK_BELOW;
                    let tick = if below { limit.wrapping_sub(1) } else { limit };
                    write_i32(pool, TICK_CURRENT_ID_OFFSET, tick)?;
                }
                if mode == LAUNCH_MOVE_OPENS_THE_POOL {
                    write_byte(pool, TARGET_REACHED_OFFSET, 1)?;
                }
                Ok(())
            }
            // pool, pool_authority, position, nft_account, bitmap extension,
            // user_token_x (5), user_token_y (6), reserve_x (7), reserve_y (8),
            // the mints, signer (11), ...; the arguments start with the
            // tokens offered, as an option.
            ADD_LIQUIDITY_IMBALANCE => {
                if mode == ADD_TAKES_WRAPPED_SOL {
                    transfer(token()?, account(6)?, account(8)?, account(11)?, 1)?;
                }
                // A launch's add takes the tokens it is offered: the supply in
                // the second step, the guard (and one more) in the first.
                let takes = match mode {
                    LAUNCH_ADD_TAKES_NOTHING => None,
                    GUARD_ADD_TAKES_A_TOKEN_MORE => Some(1),
                    GUARD_ADD_APPROVES_A_DELEGATE => Some(0),
                    _ if in_a_launch(mode) => Some(0),
                    _ => None,
                };
                if let Some(more) = takes {
                    require!(data.get(8) == Some(&1), StandInError::NoAmount);
                    let amount = amount_at(9)?
                        .checked_add(more)
                        .ok_or(ProgramError::ArithmeticOverflow)?;
                    transfer(token()?, account(5)?, account(7)?, account(11)?, amount)?;
                }
                if mode == LAUNCH_ADD_APPROVES_A_DELEGATE || mode == GUARD_ADD_APPROVES_A_DELEGATE {
                    approve(token()?, account(5)?, pool, account(11)?)?;
                }
                Ok(())
            }
            _ => Err(ProgramError::InvalidInstructionData.into()),
        }
    }
}

#[derive(Accounts)]
pub struct Unused {}

#[error_code]
pub enum StandInError {
    #[msg("The add names no token amount")]
    NoAmount,
    #[msg("The move names no tick limit")]
    NoLimit,
}

/// What an SPL Token account holds.
fn token_amount(account: &AccountInfo) -> Result<u64> {
    let data = account.try_borrow_data()?;
    let bytes: [u8; 8] = data
        .get(TOKEN_ACCOUNT_AMOUNT_OFFSET..TOKEN_ACCOUNT_AMOUNT_OFFSET + 8)
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(ProgramError::AccountDataTooSmall)?;
    Ok(u64::from_le_bytes(bytes))
}

fn read_u128(pool: &AccountInfo, offset: usize) -> Result<u128> {
    let data = pool.try_borrow_data()?;
    let bytes: [u8; 16] = data
        .get(offset..offset + 16)
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or(ProgramError::AccountDataTooSmall)?;
    Ok(u128::from_le_bytes(bytes))
}

/// Writes into the pool or a position, which are this program's accounts:
/// it runs at DLMM Pro's address.
fn write_u128(pool: &AccountInfo, offset: usize, value: u128) -> Result<()> {
    let mut data = pool.try_borrow_mut_data()?;
    data.get_mut(offset..offset + 16)
        .ok_or(ProgramError::AccountDataTooSmall)?
        .copy_from_slice(&value.to_le_bytes());
    Ok(())
}

/// Writes the pool's tick, as `write_u128` its prices.
fn write_i32(pool: &AccountInfo, offset: usize, value: i32) -> Result<()> {
    let mut data = pool.try_borrow_mut_data()?;
    data.get_mut(offset..offset + 4)
        .ok_or(ProgramError::AccountDataTooSmall)?
        .copy_from_slice(&value.to_le_bytes());
    Ok(())
}

/// Writes one byte of the pool, as `write_u128` its prices.
fn write_byte(pool: &AccountInfo, offset: usize, value: u8) -> Result<()> {
    let mut data = pool.try_borrow_mut_data()?;
    *data.get_mut(offset).ok_or(ProgramError::AccountDataTooSmall)? = value;
    Ok(())
}

/// Moves `amount` with SPL Token, `authority` signing. When it is Bench's
/// token state or the launch's own address, its signature comes from Bench's
/// own call into this program.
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
    invoke(
        &instruction,
        &[from.clone(), to.clone(), authority.clone(), token.clone()],
    )?;
    Ok(())
}

/// Approves `delegate` for everything in `account`, `authority` (its holder)
/// signing through Bench's own call into this program.
fn approve<'info>(
    token: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    delegate: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
) -> Result<()> {
    let mut data = vec![TOKEN_APPROVE];
    data.extend_from_slice(&u64::MAX.to_le_bytes());
    let instruction = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(account.key(), false),
            AccountMeta::new_readonly(delegate.key(), false),
            AccountMeta::new_readonly(authority.key(), true),
        ],
        data,
    };
    invoke(
        &instruction,
        &[account.clone(), delegate.clone(), authority.clone(), token.clone()],
    )?;
    Ok(())
}

/// Sets `account`'s authority of `kind` to `new`, `authority` (its current
/// one) signing through Bench's own call into this program.
fn set_authority<'info>(
    token: &AccountInfo<'info>,
    account: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    kind: u8,
    new: &Pubkey,
) -> Result<()> {
    let mut data = vec![TOKEN_SET_AUTHORITY, kind, 1];
    data.extend_from_slice(new.as_ref());
    let instruction = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(account.key(), false),
            AccountMeta::new_readonly(authority.key(), true),
        ],
        data,
    };
    invoke(&instruction, &[account.clone(), authority.clone(), token.clone()])?;
    Ok(())
}

/// Pays `amount` from one of the pool's two token accounts, signed as DLMM
/// Pro's pool authority.
fn pay_out<'info>(
    program_id: &Pubkey,
    token: &AccountInfo<'info>,
    pool_authority: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    to: &AccountInfo<'info>,
    amount: u64,
) -> Result<()> {
    let (_, bump) = Pubkey::find_program_address(&[POOL_AUTHORITY_SEED], program_id);
    let mut data = vec![TOKEN_TRANSFER];
    data.extend_from_slice(&amount.to_le_bytes());
    let instruction = Instruction {
        program_id: TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(from.key(), false),
            AccountMeta::new(to.key(), false),
            AccountMeta::new_readonly(pool_authority.key(), true),
        ],
        data,
    };
    invoke_signed(
        &instruction,
        &[from.clone(), to.clone(), pool_authority.clone(), token.clone()],
        &[&[POOL_AUTHORITY_SEED, &[bump]]],
    )?;
    Ok(())
}
