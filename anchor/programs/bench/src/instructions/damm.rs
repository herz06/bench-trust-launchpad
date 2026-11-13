//! The calls into DAMM v2 that the pull and `reseed` share
//! (`docs/damm-v2.md`, section 2), and reading a pool's prices.
//!
//! The token state signs all of them: it owns the position's NFT and is the
//! authority of the token vault and of the wrapped-SOL account the SOL passes
//! through. Tokens always move between the pool and the token vault, SOL
//! between the pool and that wrapped-SOL account.

use anchor_lang::prelude::*;
use anchor_lang::Discriminator;

use crate::cp_amm::{
    self,
    types::{AddLiquidityParameters, SwapParameters2},
};
use crate::error::BenchError;
use crate::DAMM_MAX_SQRT_PRICE;

/// DAMM v2 swap mode: sell up to the amount offered, stopping at the end of
/// the pool's range and taking only what it needs to get there.
const DAMM_SWAP_PARTIAL_FILL: u8 = 1;

/// Where a pool keeps its range and its price (after the 8-byte discriminator).
const POOL_SQRT_MIN_PRICE: usize = 8 + core::mem::offset_of!(cp_amm::accounts::Pool, sqrt_min_price);
const POOL_SQRT_MAX_PRICE: usize = 8 + core::mem::offset_of!(cp_amm::accounts::Pool, sqrt_max_price);
const POOL_SQRT_PRICE: usize = 8 + core::mem::offset_of!(cp_amm::accounts::Pool, sqrt_price);
// DAMM v2's own layout (`anchor/idls/cp_amm.json`): the three sit side by side.
const _: () = assert!(POOL_SQRT_MIN_PRICE == 424);
const _: () = assert!(POOL_SQRT_MAX_PRICE == 440);
const _: () = assert!(POOL_SQRT_PRICE == 456);

/// Where a pool names its two vaults, and a position the mint of its NFT.
const POOL_TOKEN_A_VAULT: usize = 8 + core::mem::offset_of!(cp_amm::accounts::Pool, token_a_vault);
const POOL_TOKEN_B_VAULT: usize = 8 + core::mem::offset_of!(cp_amm::accounts::Pool, token_b_vault);
const POSITION_NFT_MINT: usize = 8 + core::mem::offset_of!(cp_amm::accounts::Position, nft_mint);
const _: () = assert!(POOL_TOKEN_A_VAULT == 232);
const _: () = assert!(POOL_TOKEN_B_VAULT == 264);
const _: () = assert!(POSITION_NFT_MINT == 40);

/// A token account's mint, holder and amount: the same first 72 bytes in SPL
/// Token and Token-2022.
const TOKEN_ACCOUNT_MINT: usize = 0;
const TOKEN_ACCOUNT_HOLDER: usize = 32;
const TOKEN_ACCOUNT_AMOUNT: usize = 64;

/// The 32 bytes at `offset`, if the data reaches that far.
fn key_at(data: &[u8], offset: usize) -> Option<&[u8]> {
    data.get(offset..offset + 32)
}

/// A token account's amount, if the data reaches that far.
fn amount_in(data: &[u8]) -> Option<u64> {
    let bytes = data.get(TOKEN_ACCOUNT_AMOUNT..TOKEN_ACCOUNT_AMOUNT + 8)?;
    Some(u64::from_le_bytes(bytes.try_into().ok()?))
}

/// What a token account holds, read from its data as it is now (after a call
/// that may have changed it).
fn token_amount(account: &AccountInfo) -> Result<u64> {
    amount_in(&account.try_borrow_data()?)
        .ok_or_else(|| error!(anchor_lang::error::ErrorCode::AccountDidNotDeserialize))
}

/// A pool's range and current price, all Q64.64 square roots.
pub struct PoolPrices {
    pub sqrt_min: u128,
    pub sqrt_max: u128,
    pub sqrt_price: u128,
}

impl PoolPrices {
    /// Reads them from a DAMM v2 pool account (owner and discriminator checked).
    pub fn read(pool: &AccountInfo) -> Result<Self> {
        require!(*pool.owner == cp_amm::ID, BenchError::InvalidPool);
        let data = pool.try_borrow_data()?;
        require!(
            data.len() >= POOL_SQRT_PRICE + 16
                && data.starts_with(cp_amm::accounts::Pool::DISCRIMINATOR),
            BenchError::InvalidPool
        );
        let at = |offset: usize| {
            let mut bytes = [0u8; 16];
            bytes.copy_from_slice(&data[offset..offset + 16]);
            u128::from_le_bytes(bytes)
        };
        let prices = Self {
            sqrt_min: at(POOL_SQRT_MIN_PRICE),
            sqrt_max: at(POOL_SQRT_MAX_PRICE),
            sqrt_price: at(POOL_SQRT_PRICE),
        };
        // DAMM v2 keeps the price inside the range, and every pool Bench
        // launches reaches up to DAMM v2's maximum price. Anything else means
        // DAMM v2's layout or rules have changed: refuse rather than act on it
        // (a pull that misread the minimum would skip the restart).
        require!(
            prices.sqrt_min > 0
                && prices.sqrt_min <= prices.sqrt_price
                && prices.sqrt_price <= prices.sqrt_max
                && prices.sqrt_min < prices.sqrt_max
                && prices.sqrt_max == DAMM_MAX_SQRT_PRICE,
            BenchError::UnexpectedPoolPrices
        );
        Ok(prices)
    }

    /// Whether the price sits at the bottom of the range, the only place where
    /// DAMM v2 takes token-only liquidity.
    pub fn at_minimum(&self) -> bool {
        self.sqrt_price == self.sqrt_min
    }
}

/// The accounts of a token's pool as the pull and `reseed` pass them on.
pub struct Damm<'a, 'info> {
    pub pool_authority: &'a AccountInfo<'info>,
    pub pool: &'a AccountInfo<'info>,
    pub position: &'a AccountInfo<'info>,
    pub position_nft_account: &'a AccountInfo<'info>,
    /// The pool's token and SOL vaults.
    pub token_a_vault: &'a AccountInfo<'info>,
    pub token_b_vault: &'a AccountInfo<'info>,
    pub mint: &'a AccountInfo<'info>,
    pub wsol_mint: &'a AccountInfo<'info>,
    /// Bench's token vault, and the wrapped-SOL account of this instruction.
    pub token_vault: &'a AccountInfo<'info>,
    pub wsol: &'a AccountInfo<'info>,
    /// Signs every call (`state_seeds`).
    pub token_state: &'a AccountInfo<'info>,
    pub token_program: &'a AccountInfo<'info>,
    pub event_authority: &'a AccountInfo<'info>,
    pub program: &'a AccountInfo<'info>,
    pub state_seeds: &'a [&'a [u8]],
}

impl<'a, 'info> Damm<'a, 'info> {
    /// Bench's own check of the accounts DAMM v2 checks too, so an upgrade of
    /// DAMM v2 that stopped checking them couldn't make Bench pass on wrong
    /// ones (the token state signs every call): the pool's two vaults must be
    /// the ones the pool names, and the NFT account must be a Token-2022
    /// account holding this position's NFT for the token state. The pool and
    /// the position are the launch record's; the event authority's address is
    /// checked in each instruction's accounts.
    pub fn check_accounts(&self) -> Result<()> {
        require!(*self.pool.owner == cp_amm::ID, BenchError::InvalidPool);
        let pool = self.pool.try_borrow_data()?;
        require!(
            pool.starts_with(cp_amm::accounts::Pool::DISCRIMINATOR),
            BenchError::InvalidPool
        );
        require!(
            key_at(&pool, POOL_TOKEN_A_VAULT) == Some(self.token_a_vault.key.as_ref())
                && key_at(&pool, POOL_TOKEN_B_VAULT) == Some(self.token_b_vault.key.as_ref()),
            BenchError::WrongPoolVault
        );

        require!(*self.position.owner == cp_amm::ID, BenchError::WrongPosition);
        let position = self.position.try_borrow_data()?;
        require!(
            position.starts_with(cp_amm::accounts::Position::DISCRIMINATOR),
            BenchError::WrongPosition
        );
        let nft_mint = key_at(&position, POSITION_NFT_MINT).ok_or(BenchError::WrongPosition)?;

        require!(
            *self.position_nft_account.owner == anchor_spl::token_2022::ID,
            BenchError::WrongPositionNftAccount
        );
        let nft = self.position_nft_account.try_borrow_data()?;
        require!(
            key_at(&nft, TOKEN_ACCOUNT_MINT) == Some(nft_mint)
                && key_at(&nft, TOKEN_ACCOUNT_HOLDER) == Some(self.token_state.key.as_ref())
                && amount_in(&nft) == Some(1),
            BenchError::WrongPositionNftAccount
        );
        Ok(())
    }

    /// The token vault's tokens and the wrapped-SOL account's lamports.
    fn balances(&self) -> Result<(u64, u64)> {
        Ok((token_amount(self.token_vault)?, token_amount(self.wsol)?))
    }

    /// Bench's own check after a call into DAMM v2: at most `tokens` left the
    /// token vault, and no SOL left the wrapped-SOL account. The token state
    /// signs every call and has authority over both, so DAMM v2 could move
    /// anything out of them.
    fn took_at_most(&self, before: (u64, u64), tokens: u64) -> Result<()> {
        let (vault, wsol) = self.balances()?;
        require!(
            vault.saturating_add(tokens) >= before.0 && wsol >= before.1,
            BenchError::DammTookTooMuch
        );
        Ok(())
    }

    /// Claims the position's fees without touching its liquidity: SOL into the
    /// wrapped-SOL account, tokens (none, with `OnlyB`) into the token vault.
    pub fn claim_fees(&self) -> Result<()> {
        let before = self.balances()?;
        cp_amm::cpi::claim_position_fee(CpiContext::new_with_signer(
            cp_amm::ID,
            cp_amm::cpi::accounts::ClaimPositionFee {
                pool_authority: self.pool_authority.clone(),
                pool: self.pool.clone(),
                position: self.position.clone(),
                token_a_account: self.token_vault.clone(),
                token_b_account: self.wsol.clone(),
                token_a_vault: self.token_a_vault.clone(),
                token_b_vault: self.token_b_vault.clone(),
                token_a_mint: self.mint.clone(),
                token_b_mint: self.wsol_mint.clone(),
                position_nft_account: self.position_nft_account.clone(),
                signer: self.token_state.clone(),
                token_a_program: self.token_program.clone(),
                token_b_program: self.token_program.clone(),
                event_authority: self.event_authority.clone(),
                program: self.program.clone(),
            },
            &[self.state_seeds],
        ))?;
        // A claim only ever pays in.
        self.took_at_most(before, 0)
    }

    /// Removes all unlocked liquidity: the anchor stays. No minimums: the
    /// caller takes whatever the position holds, in the same instruction.
    pub fn remove_all(&self) -> Result<()> {
        let before = self.balances()?;
        cp_amm::cpi::remove_all_liquidity(
            CpiContext::new_with_signer(
                cp_amm::ID,
                cp_amm::cpi::accounts::RemoveAllLiquidity {
                    pool_authority: self.pool_authority.clone(),
                    pool: self.pool.clone(),
                    position: self.position.clone(),
                    token_a_account: self.token_vault.clone(),
                    token_b_account: self.wsol.clone(),
                    token_a_vault: self.token_a_vault.clone(),
                    token_b_vault: self.token_b_vault.clone(),
                    token_a_mint: self.mint.clone(),
                    token_b_mint: self.wsol_mint.clone(),
                    position_nft_account: self.position_nft_account.clone(),
                    signer: self.token_state.clone(),
                    token_a_program: self.token_program.clone(),
                    token_b_program: self.token_program.clone(),
                    event_authority: self.event_authority.clone(),
                    program: self.program.clone(),
                },
                &[self.state_seeds],
            ),
            0,
            0,
        )?;
        // A removal only ever pays in.
        self.took_at_most(before, 0)
    }

    /// Sells up to `offered` vault tokens for SOL, stopping at the pool's
    /// minimum price (PartialFill). No minimum out: this is a sale at any
    /// price, capped by what is offered.
    pub fn sell_down(&self, offered: u64) -> Result<()> {
        let before = self.balances()?;
        cp_amm::cpi::swap2(
            CpiContext::new_with_signer(
                cp_amm::ID,
                cp_amm::cpi::accounts::Swap2 {
                    pool_authority: self.pool_authority.clone(),
                    pool: self.pool.clone(),
                    input_token_account: self.token_vault.clone(),
                    output_token_account: self.wsol.clone(),
                    token_a_vault: self.token_a_vault.clone(),
                    token_b_vault: self.token_b_vault.clone(),
                    token_a_mint: self.mint.clone(),
                    token_b_mint: self.wsol_mint.clone(),
                    payer: self.token_state.clone(),
                    token_a_program: self.token_program.clone(),
                    token_b_program: self.token_program.clone(),
                    referral_token_account: None,
                    event_authority: self.event_authority.clone(),
                    program: self.program.clone(),
                },
                &[self.state_seeds],
            ),
            SwapParameters2 {
                amount_0: offered,
                amount_1: 0,
                swap_mode: DAMM_SWAP_PARTIAL_FILL,
            },
        )?;
        // At most what was offered; the SOL only comes in.
        self.took_at_most(before, offered)
    }

    /// Adds `liquidity` to the position from at most `max_tokens` vault tokens
    /// and no SOL at all, which DAMM v2 accepts only at the pool's minimum price.
    pub fn add_token_only(&self, liquidity: u128, max_tokens: u64) -> Result<()> {
        let before = self.balances()?;
        cp_amm::cpi::add_liquidity(
            CpiContext::new_with_signer(
                cp_amm::ID,
                cp_amm::cpi::accounts::AddLiquidity {
                    pool: self.pool.clone(),
                    position: self.position.clone(),
                    token_a_account: self.token_vault.clone(),
                    token_b_account: self.wsol.clone(),
                    token_a_vault: self.token_a_vault.clone(),
                    token_b_vault: self.token_b_vault.clone(),
                    token_a_mint: self.mint.clone(),
                    token_b_mint: self.wsol_mint.clone(),
                    position_nft_account: self.position_nft_account.clone(),
                    signer: self.token_state.clone(),
                    token_a_program: self.token_program.clone(),
                    token_b_program: self.token_program.clone(),
                    event_authority: self.event_authority.clone(),
                    program: self.program.clone(),
                },
                &[self.state_seeds],
            ),
            AddLiquidityParameters {
                liquidity_delta: liquidity,
                token_a_amount_threshold: max_tokens,
                token_b_amount_threshold: 0,
            },
        )?;
        // At most `max_tokens`, and no SOL.
        self.took_at_most(before, max_tokens)
    }
}
