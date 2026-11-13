//! The pull (`docs/creator-withdrawal-model.md`, Requirements 2, Pull and
//! restart, Pull without warning; `docs/damm-v2.md`, section 2).
//!
//! One instruction, and nothing on-chain before it:
//! 1. the owner's passkey approval of exactly this pull, read from the
//!    secp256r1 instruction directly before;
//! 2. the position's fees, claimed and split 50/50 with Bench;
//! 3. all unlocked liquidity removed: tokens into the token vault, SOL out;
//! 4. the price drop: at most half the vault's tokens, sold down to the
//!    pool's minimum price;
//! 5. the restart, if the price got there: the vault's remaining tokens as
//!    the owner's new token-only position, but for `RESTART_MARGIN` base
//!    units. Otherwise it is owed to `reseed`;
//! 6. every lamport to the owner.
//!
//! How the SOL moves: DAMM v2 pays wrapped SOL into `pull_wsol`, which exists
//! only inside this instruction (the fee payer lends its rent). Closing it
//! unwraps everything into the token's SOL vault, which also holds what is
//! the owner's from before: the presale's dust and what a `reseed` sold. From
//! there the rent goes back to the fee payer, Bench's half of the fees to
//! `bench_fees`, and the rest to the owner.
//!
//! Two payments can't always be made, because Solana refuses one that leaves
//! an account below its rent minimum, and neither may fail a pull:
//! - the owner's, if their wallet holds no SOL and the pull brings less than
//!   the minimum: it stays in the SOL vault for their next claim or pull;
//! - Bench's, if `bench_fees` doesn't exist yet (no treasury was ever set) and
//!   its half is below the minimum: the owner gets it.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount};

use super::damm::{Damm, PoolPrices};
use super::pull_keys::{settle, verify_registered_approval};
use super::treasury::bench_share;
use crate::cp_amm;
use crate::error::BenchError;
use crate::events::Pulled;
use crate::math::token_only_liquidity;
use crate::passkey::{pull_challenge, require_top_level, PasskeyApproval, INSTRUCTIONS_SYSVAR_ID};
use crate::state::{Global, LaunchRecord, PullKeys, SalePhase, TokenState};
use crate::{
    BENCH_FEES_SEED, DAMM_EVENT_AUTHORITY, DAMM_POOL_AUTHORITY, DROP_DIVISOR, GLOBAL_SEED,
    LAUNCH_SEED, PULL_KEYS_SEED, PULL_WSOL_SEED, RESTART_MARGIN, SALE_VAULT_SEED,
    TOKEN_STATE_SEED, TOKEN_VAULT_SEED, WSOL_MINT,
};

pub fn handle_withdraw_all<'c, 'info>(
    ctx: Context<'c, WithdrawAll<'info>>,
    approval: PasskeyApproval,
) -> Result<()> {
    let a = ctx.accounts;
    let now = Clock::get()?.unix_timestamp;
    let rent = Rent::get()?;

    // Top-level only: the instruction before is then the one the transaction
    // carries, and no program stands between the owner and the pull.
    let instructions = a.instructions.to_account_info();
    require_top_level(&instructions)?;
    require!(a.token_state.phase == SalePhase::Live, BenchError::NotLive);
    require!(!a.launch_record.restart_pending, BenchError::RestartPending);

    // 1. The passkey: one of the owner's registered keys approved this pull of
    //    this token, on Bench's site, with the current counter. The counter
    //    then moves on, so the approval works once.
    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    settle(&mut a.pull_keys, now);
    let challenge = pull_challenge(&crate::ID, &mint, a.pull_keys.counter, approval.expires_at);
    verify_registered_approval(
        &instructions,
        1,
        &a.pull_keys,
        &challenge,
        &approval,
        a.global.origin(),
        now,
    )?;
    a.pull_keys.bump_counter()?;

    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];

    let pool_authority = a.pool_authority.to_account_info();
    let pool = a.pool.to_account_info();
    let position = a.position.to_account_info();
    let position_nft_account = a.position_nft_account.to_account_info();
    let token_a_vault = a.damm_token_a_vault.to_account_info();
    let token_b_vault = a.damm_token_b_vault.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let wsol = a.pull_wsol.to_account_info();
    let token_state = a.token_state.to_account_info();
    let token_program = a.token_program.to_account_info();
    let event_authority = a.damm_event_authority.to_account_info();
    let damm_program = a.damm_program.to_account_info();
    let damm = Damm {
        pool_authority: &pool_authority,
        pool: &pool,
        position: &position,
        position_nft_account: &position_nft_account,
        token_a_vault: &token_a_vault,
        token_b_vault: &token_b_vault,
        mint: &mint_info,
        wsol_mint: &wsol_mint,
        token_vault: &token_vault,
        wsol: &wsol,
        token_state: &token_state,
        token_program: &token_program,
        event_authority: &event_authority,
        program: &damm_program,
        state_seeds,
    };

    // The accounts DAMM v2 checks, checked by Bench too. After each call,
    // Bench also checks what DAMM v2 took (`Damm`).
    damm.check_accounts()?;

    // 2. The fees, so there's never a reason to claim right before a pull.
    //    Measured as a difference; token fees, if any, stay in the vault.
    let wsol_before = a.pull_wsol.amount;
    damm.claim_fees()?;
    a.pull_wsol.reload()?;
    let fees_claimed = a
        .pull_wsol
        .amount
        .checked_sub(wsol_before)
        .ok_or(BenchError::Overflow)?;

    // 3. Everything that isn't the anchor.
    damm.remove_all()?;

    // 4. The price drop: at most half of the unsold tokens, down to the
    //    pool's minimum price. With only the anchor left it takes a few
    //    tokens; outside liquidity may absorb the whole half before the bottom.
    a.token_vault.reload()?;
    let vault_before_drop = a.token_vault.amount;
    let offered = vault_before_drop / DROP_DIVISOR;
    if offered > 0 && !PoolPrices::read(&pool)?.at_minimum() {
        damm.sell_down(offered)?;
        a.token_vault.reload()?;
    }
    let tokens_sold = vault_before_drop
        .checked_sub(a.token_vault.amount)
        .ok_or(BenchError::Overflow)?;

    // 5. The restart, where DAMM v2 allows it: at the minimum price, the
    //    vault's remaining tokens go in without any SOL, but for
    //    `RESTART_MARGIN` base units. The range is the pool's own, set at its
    //    launch.
    let prices = PoolPrices::read(&pool)?;
    let restart_pending = !prices.at_minimum();
    let mut restart_liquidity = 0u128;
    if !restart_pending {
        let remaining = a.token_vault.amount;
        restart_liquidity = token_only_liquidity(
            remaining.saturating_sub(RESTART_MARGIN),
            prices.sqrt_min,
            prices.sqrt_max,
        )
        .ok_or(BenchError::Overflow)?;
        if restart_liquidity > 0 {
            damm.add_token_only(restart_liquidity, remaining)?;
        }
    }

    // 6. Unwrap: everything the pull brought lands in the token's SOL vault.
    token::close_account(CpiContext::new_with_signer(
        a.token_program.key(),
        CloseAccount {
            account: a.pull_wsol.to_account_info(),
            destination: a.sale_vault.to_account_info(),
            authority: a.token_state.to_account_info(),
        },
        &[state_seeds],
    ))?;

    // The SOL vault keeps its own rent minimum; the wrapped-SOL account's rent
    // goes back to whoever lent it.
    let system_program = a.system_program.key();
    let sale_vault = a.sale_vault.to_account_info();
    let pay = |to: AccountInfo<'info>, lamports: u64| -> Result<()> {
        system_program::transfer(
            CpiContext::new_with_signer(
                system_program,
                system_program::Transfer {
                    from: sale_vault.clone(),
                    to,
                },
                &[sale_seeds],
            ),
            lamports,
        )
    };
    let wallet_minimum = rent.minimum_balance(0);
    let lent = rent.minimum_balance(TokenAccount::LEN);
    let mut owed = a
        .sale_vault
        .lamports()
        .checked_sub(wallet_minimum)
        .and_then(|above| above.checked_sub(lent))
        .ok_or(BenchError::Overflow)?;
    pay(a.payer.to_account_info(), lent)?;

    // Bench's half of the fees, by the rule `claim_fees` and `collect_fees`
    // share; the odd lamport is the owner's.
    let bench_fees = bench_share(fees_claimed, a.bench_fees.lamports(), wallet_minimum);
    if bench_fees > 0 {
        pay(a.bench_fees.to_account_info(), bench_fees)?;
        owed = owed.checked_sub(bench_fees).ok_or(BenchError::Overflow)?;
    }

    // The rest is the owner's, if their wallet can take it: it must end up
    // at or above its own rent minimum.
    let owner_minimum = rent.minimum_balance(a.owner.to_account_info().data_len());
    let (paid, kept) = if owed > 0 && a.owner.lamports().saturating_add(owed) >= owner_minimum {
        pay(a.owner.to_account_info(), owed)?;
        (owed, 0)
    } else {
        (0, owed)
    };

    let record = &mut a.launch_record;
    record.restart_pending = restart_pending;
    record.pulls = record.pulls.checked_add(1).ok_or(BenchError::Overflow)?;
    record.last_pull_at = now;
    emit!(Pulled {
        mint,
        owner,
        pulls: record.pulls,
        paid,
        kept,
        fees_claimed,
        bench_fees,
        tokens_sold,
        restart_liquidity,
        restart_pending,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct WithdrawAll<'info> {
    /// Lends the wrapped-SOL account's rent, which comes back before the
    /// instruction ends. Bench's payer in practice, which since step 10 signs
    /// only for that: the owner pays the transaction's fee. The program
    /// doesn't ask who.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The owner's wallet: signs, and receives the SOL.
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Box<Account<'info, Global>>,
    /// The owner's pull keys; their counter moves on with every pull.
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub pull_keys: Box<Account<'info, PullKeys>>,
    /// The owner's token: owns the position's NFT and signs for the vaults.
    #[account(
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump = token_state.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// Pins the pool and the position.
    #[account(
        mut,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump,
        has_one = pool @ BenchError::WrongPool,
        has_one = position @ BenchError::WrongPosition
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// The unsold tokens between the removal and the restart.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The token's SOL vault: what is the owner's from before, and where the
    /// pull's SOL is unwrapped.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The pull's SOL as wrapped SOL; closed again before the instruction ends.
    #[account(
        init,
        payer = payer,
        seeds = [PULL_WSOL_SEED, token_state.mint.as_ref()],
        bump,
        token::mint = wsol_mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub pull_wsol: Box<Account<'info, TokenAccount>>,
    /// Where Bench's half of the fees collects.
    #[account(mut, seeds = [BENCH_FEES_SEED], bump)]
    pub bench_fees: SystemAccount<'info>,
    /// CHECK: DAMM v2's pool authority (address checked).
    #[account(address = DAMM_POOL_AUTHORITY @ BenchError::WrongPoolAuthority)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the token's pool (pinned by the launch record), owned by DAMM v2.
    #[account(mut, owner = cp_amm::ID @ BenchError::InvalidPool)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the program-owned position (pinned by the launch record).
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// The position NFT's account: a Token-2022 account holding this
    /// position's NFT for the token state (`Damm::check_accounts`).
    /// CHECK: checked by Bench, and again by DAMM v2.
    pub position_nft_account: UncheckedAccount<'info>,
    /// The pool's token vault: the one the pool names (`Damm::check_accounts`).
    /// CHECK: checked by Bench, and again by DAMM v2.
    #[account(mut)]
    pub damm_token_a_vault: UncheckedAccount<'info>,
    /// The pool's SOL vault: the one the pool names (`Damm::check_accounts`).
    /// CHECK: checked by Bench, and again by DAMM v2.
    #[account(mut)]
    pub damm_token_b_vault: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: DAMM v2's event authority (address checked).
    #[account(address = DAMM_EVENT_AUTHORITY @ BenchError::WrongEventAuthority)]
    pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program (address checked).
    #[account(address = cp_amm::ID @ BenchError::WrongDammProgram)]
    pub damm_program: UncheckedAccount<'info>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}
