//! The pull of a token on Meteora DLMM Pro (`docs/dlmm-pro.md`, section 2,
//! item 4; `docs/creator-withdrawal-model.md`, Requirement 2, Pull and
//! restart, Pull without warning).
//!
//! One instruction, and no transaction before it: the passkey's approval is
//! the instruction directly before this one, in the same transaction
//! (`pull_keys::approve_pull`). Between the passkey step and the payout:
//! 1. the position's fees, claimed and split 50/50 with Bench;
//! 2. everything out of the position: tokens into the token vault, SOL out;
//! 3. a buy order at the floor, for the length of this instruction, paid
//!    from the SOL the pull just took out;
//! 4. a sale of vault tokens into that order: half of what it can take, and
//!    never more than half the vault. Nothing else stands in a pool closed
//!    to everyone but the token state, so the sale ends in the order;
//! 5. the check that the pool's price is exactly the floor's, else the whole
//!    pull fails;
//! 6. the order cancelled and closed: DLMM Pro gives back what it bought and
//!    the rest of its SOL;
//! 7. the vault's tokens back into the position, tokens only;
//! 8. the payout (`sol::pay_out_pull`): the rent back to whoever lent it,
//!    Bench's half of the fees to Bench, everything else to the owner.
//!
//! So a pull leaves nothing owed: it ends on the floor with the tokens back
//! in the position, or it fails whole. No later instruction finishes one.
//!
//! What Bench holds DLMM Pro to, and what it leaves to it. After each call
//! nothing has left the token vault or the wrapped-SOL account beyond what
//! the call was offered (`layout::took_at_most`); the removal pays at least
//! the order; the sale ends exactly on the floor; and whoever lent the
//! order's rent has every lamport back and their account as it was. How
//! much DLMM Pro pays is its own: what a removal returns for the liquidity,
//! what the sale pays, and what a cancelled order gives back. At stake in
//! the last two are the sale's tokens and the order's SOL (0.01 SOL at
//! most, `MAX_DLMM_ORDER_LAMPORTS`).
//!
//! It doesn't fail for lack of tokens or SOL: `tests/dlmm_pull.rs` runs each
//! case below against mainnet's DLMM Pro. It then does less:
//! - **on the floor already** (nothing traded since the last pull, or holders
//!   sold it back down), or **nothing in the position** (an earlier pull
//!   found nothing to sell): the fees, and what waits for the owner. A price
//!   below the floor is treated the same (decided 2026-11-20): the position
//!   holds no SOL there, and the owner is never blocked by where the price
//!   stands. Today's DLMM Pro lets nobody bring that about: it refuses a
//!   sale it can't take whole (`tests/dlmm_outsiders.rs`);
//! - **the position holds less SOL than twice the order:** the same, and
//!   that SOL stays in the position for the next pull (decided 2026-11-20).
//!   So nobody lends the order anything. Whoever pays lends rent only: the
//!   wrapped-SOL account's, which the payout returns, and the order's three
//!   accounts', which DLMM Pro returns when the order closes, or the pull
//!   fails;
//! - **no vault token to sell** (holders own every token): everything out
//!   and paid, no order, no sale. The pool is then empty, its price where
//!   the last buy left it;
//! - **too few tokens left after the sale to make any liquidity** (under 15
//!   base units at Bench's floor): they stay in the vault, what the sale
//!   sold of them in the pool's own token account, and the pool is empty.
//!
//! One state does stop it, and Bench's collection, for good (decided
//! 2026-11-20: left as it is): a pool whose whole range someone bought
//! empty, to the last lamport. DLMM Pro then marks the access rule's target
//! as reached and opens the pool to everyone, and a pool that isn't closed
//! is refused below. It takes as much SOL as the range costs: more than
//! there is, unless holders already own all but a sliver of the supply
//! (`docs/dlmm-pro.md`, section 2, item 6).
//!
//! Two payments can't always be made, and neither stops a pull
//! (`sol::pay_out_pull`): Bench's half when it wouldn't bring `bench_fees` to
//! its rent minimum, and the owner's payout when their wallet would end
//! below its own.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount};
use anchor_spl::token_2022::Token2022;

use super::super::pull_keys::approve_pull;
use super::super::sol::{pay_out_pull, PullPayout};
use super::cpi::{Pool, Position};
use super::layout::{
    balances, bitmap_extension_of, order_addresses, position_liquidity, took_at_most, BenchPool,
    DLMM_EVENT_AUTHORITY, DLMM_POOL_AUTHORITY, MEMO_PROGRAM,
};
use super::math::{position_lamports, sqrt_price_at_tick, token_only_liquidity};
use crate::dlmm_pro;
use crate::error::BenchError;
use crate::events::Pulled;
use crate::passkey::{
    refuse_durable_nonce, require_top_level, PasskeyApproval, INSTRUCTIONS_SYSVAR_ID,
};
use crate::state::{DlmmPool, Global, LaunchRecord, PullKeys, SalePhase, TokenState};
use crate::{
    AMM_DLMM_PRO, ASSOCIATED_TOKEN_PROGRAM, BENCH_FEES_SEED, DLMM_ORDER_NFT_MINT_SEED, DLMM_POOL_SEED,
    DROP_DIVISOR, GLOBAL_SEED, LAUNCH_SEED, PULL_KEYS_SEED, PULL_WSOL_SEED, SALE_VAULT_SEED,
    TOKEN_STATE_SEED, TOKEN_VAULT_SEED, WSOL_MINT,
};

pub fn handle_dlmm_withdraw_all<'c, 'info>(
    ctx: Context<'c, DlmmWithdrawAll<'info>>,
    approval: PasskeyApproval,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let rent = Rent::get()?;
    let a = &mut *ctx.accounts;

    // Top-level only: the instruction before is then the one the transaction
    // carries, and no program stands between the owner and the pull. And not
    // in a durable-nonce transaction (the audit's finding S001): a pull lands
    // while the blockhash its signatures name is recent, or never.
    let instructions = a.instructions.to_account_info();
    require_top_level(&instructions)?;
    refuse_durable_nonce(&instructions)?;
    require!(a.token_state.phase == SalePhase::Live, BenchError::NotLive);
    require!(a.launch_record.amm == AMM_DLMM_PRO, BenchError::WrongAmm);

    // 1. The passkey: one of the owner's registered keys approved this pull of
    //    this token, on Bench's site, with the current counter. The counter
    //    then moves on, so the approval works once.
    let mint = a.token_state.mint;
    let owner = a.token_state.owner;
    approve_pull(
        &instructions,
        &mut a.pull_keys,
        &mint,
        &approval,
        a.global.origin(),
        now,
    )?;

    let token_state_key = a.token_state.key();
    let pool_key = a.pool.key();
    let state_bump = [a.token_state.bump];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let sale_bump = [a.token_state.sale_vault_bump];
    let sale_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &sale_bump];
    let order_bump = [a.dlmm_pool.order_nft_mint_bump];
    let order_seeds: &[&[u8]] = &[DLMM_ORDER_NFT_MINT_SEED, mint.as_ref(), &order_bump];
    let floor_tick = a.dlmm_pool.floor_tick;
    let top_tick = a.dlmm_pool.top_tick;
    let floor_sqrt_price = a.dlmm_pool.floor_sqrt_price;
    let order_lamports = a.dlmm_pool.order_lamports;
    let order_sale_tokens = a.dlmm_pool.order_sale_tokens;

    let payer = a.payer.to_account_info();
    let token_state = a.token_state.to_account_info();
    let mint_info = a.mint.to_account_info();
    let wsol_mint = a.wsol_mint.to_account_info();
    let token_vault = a.token_vault.to_account_info();
    let pull_wsol = a.pull_wsol.to_account_info();
    let pool_info = a.pool.to_account_info();
    let oracle = a.oracle.to_account_info();
    let reserve_x = a.reserve_x.to_account_info();
    let reserve_y = a.reserve_y.to_account_info();
    let position_info = a.position.to_account_info();
    let nft_account = a.position_nft_account.to_account_info();
    let lower = a.tick_array_lower.to_account_info();
    let upper = a.tick_array_upper.to_account_info();
    let bitmap_extension = a.bitmap_extension.to_account_info();
    let order_nft_mint = a.order_nft_mint.to_account_info();
    let order_nft_account = a.order_nft_account.to_account_info();
    let limit_order = a.limit_order.to_account_info();
    let pool_authority = a.pool_authority.to_account_info();
    let dlmm_event_authority = a.dlmm_event_authority.to_account_info();
    let dlmm_program = a.dlmm_program.to_account_info();
    let memo_program = a.memo_program.to_account_info();
    let token_program = a.token_program.to_account_info();
    let token_2022 = a.token_2022_program.to_account_info();
    let associated_token_program = a.associated_token_program.to_account_info();
    let system = a.system_program.to_account_info();

    // The temporary order's two accounts are the ones DLMM Pro derives from
    // the order NFT's mint, and no other account may stand in their places.
    // The token state signs the calls that take them, and it has authority
    // over more than the two accounts measured after each call (the payout
    // vault, for one); the payer signs one of those calls too. Every other
    // writable account DLMM Pro is handed is the record's, an address of this
    // program's, the payer, or the pool's bitmap extension, checked below.
    let (order_nft_account_address, limit_order_address) = order_addresses(&token_state_key, order_nft_mint.key);
    require!(
        order_nft_account.key() == order_nft_account_address && limit_order.key() == limit_order_address,
        BenchError::WrongDlmmAccount
    );

    // The pool before anything is called: this token's, still closed to
    // everyone but the token state, with the recorded floor. Meteora can
    // upgrade DLMM Pro at any time; a pool that reads otherwise isn't the
    // one Bench's arithmetic is for. (A swap can end the access rule too,
    // by buying the range empty: the header.) Where its price stands isn't
    // asked:
    // on the floor or below it the position holds no SOL, and a position
    // that holds less than twice the order is left alone (below).
    let pool_before = BenchPool::read(&pool_info)?;
    require!(
        pool_before.token_x_mint == mint
            && pool_before.token_y_mint == WSOL_MINT
            && pool_before.reserve_x == reserve_x.key()
            && pool_before.reserve_y == reserve_y.key()
            && pool_before.is_closed_to(&token_state_key)
            && pool_before.init_sqrt_price == floor_sqrt_price,
        BenchError::UnexpectedDlmmPool
    );
    let extension = bitmap_extension_of(pool_before.has_bitmap_extension, &bitmap_extension, &pool_key)?;
    let pool = Pool {
        program: &dlmm_program,
        event_authority: &dlmm_event_authority,
        pool_authority: &pool_authority,
        pool: &pool_info,
        reserve_x: &reserve_x,
        reserve_y: &reserve_y,
        mint_x: &mint_info,
        mint_y: &wsol_mint,
        token_program: &token_program,
        bitmap_extension: extension,
    };
    let position = Position {
        position: &position_info,
        nft_account: &nft_account,
    };

    // 2. The fees, so there's never a reason to claim right before a pull.
    //    Measured as a difference; token fees, if any, stay in the vault.
    pool.refresh(&position, &token_state, [&lower, &upper], &[state_seeds])?;
    let before_claim = balances(&token_vault, &pull_wsol, &token_state_key)?;
    pool.claim_fee(
        &position,
        &memo_program,
        &token_state,
        &token_vault,
        &pull_wsol,
        &[state_seeds],
    )?;
    let after_claim = balances(&token_vault, &pull_wsol, &token_state_key)?;
    took_at_most(before_claim, after_claim, 0, 0)?;
    let fees_claimed = after_claim
        .1
        .checked_sub(before_claim.1)
        .ok_or(BenchError::Overflow)?;

    // 3. What there is to take out: the SOL the position holds at the pool's
    //    price, by the formula of DLMM Pro's SDK for a removal
    //    (`math::position_lamports`). It only decides whether the pull takes
    //    the position out; what comes out is measured. Nothing on the floor
    //    or below it, where the position is all tokens, and nothing in an
    //    empty position.
    let price = pool_before.sqrt_price;
    let liquidity = if price > floor_sqrt_price {
        position_liquidity(&position_info)?
    } else {
        0
    };
    let top_sqrt_price = sqrt_price_at_tick(top_tick).ok_or(BenchError::Overflow)?;
    let held = if liquidity > 0 {
        // A price at the top or above it holds what the whole range holds.
        position_lamports(liquidity, price.min(top_sqrt_price), floor_sqrt_price).ok_or(BenchError::Overflow)?
    } else {
        0
    };
    // The order is paid from that SOL. A position that holds less than twice
    // the order keeps it for the next pull. A pool's order is a lamport at
    // least and its sale a base unit at least (`set_dlmm_template` takes no
    // other, and a pool keeps the template it was created with). So a
    // position that holds nothing is never touched. And a pull that takes
    // everything out has a sale to bring the price back with, which is what
    // lets it put the tokens back, unless the vault then holds under two
    // base units: nothing to put back.
    let enough = order_lamports.checked_mul(2).ok_or(BenchError::Overflow)?;

    let mut tokens_sold = 0u64;
    let mut restart_liquidity = 0u128;
    if held >= enough {
        // 4. Everything out of the position.
        pool.remove_all(
            &position,
            &memo_program,
            &token_state,
            &token_vault,
            &pull_wsol,
            [&lower, &upper],
            &[state_seeds],
        )?;
        let after_remove = balances(&token_vault, &pull_wsol, &token_state_key)?;
        took_at_most(after_claim, after_remove, 0, 0)?;
        // The removal paid the order at least, so the order is paid from the
        // position's SOL and not from the fees just claimed. (Bench worked
        // out twice the order or more; what a removal pays for the liquidity
        // is DLMM Pro's to say.)
        let removed = after_remove
            .1
            .checked_sub(after_claim.1)
            .ok_or(BenchError::Overflow)?;
        require!(removed >= order_lamports, BenchError::UnexpectedDlmmPool);

        // 5. The sale: half of what the order can take at the floor, at most
        //    half the vault. With no vault token to sell there is no order
        //    and no sale, and the pool stays empty.
        let sale = order_sale_tokens.min(after_remove.0 / DROP_DIVISOR);
        if sale > 0 {
            // The order at the floor, from the pull's own SOL. Its three
            // accounts' rent is the payer's, who signs DLMM Pro's call for
            // it. With a signature a program can do more than take rent, so
            // the payer's account is read here and held to it once the order
            // is closed (below).
            let lender_before = (payer.lamports(), *payer.owner, payer.data_len());
            pool.open_buy_order(
                &order_nft_mint,
                &order_nft_account,
                &limit_order,
                &pull_wsol,
                &payer,
                &token_state,
                &token_2022,
                &system,
                &associated_token_program,
                &lower,
                floor_tick,
                order_lamports,
                &[state_seeds, order_seeds],
            )?;
            let after_order = balances(&token_vault, &pull_wsol, &token_state_key)?;
            took_at_most(after_remove, after_order, 0, order_lamports)?;

            // Nothing else stands in the pool, so the sale ends in the order.
            pool.swap(
                &oracle,
                &memo_program,
                &token_vault,
                &pull_wsol,
                &token_state,
                &[&lower],
                sale,
                0,
                &[state_seeds],
            )?;
            let after_sale = balances(&token_vault, &pull_wsol, &token_state_key)?;
            took_at_most(after_order, after_sale, sale, 0)?;
            tokens_sold = after_order
                .0
                .checked_sub(after_sale.0)
                .ok_or(BenchError::Overflow)?;

            // 6. Exactly on the floor, or the whole pull fails: nothing
            //    could finish it later.
            require!(
                BenchPool::read(&pool_info)?.sqrt_price == floor_sqrt_price,
                BenchError::DlmmNotOnFloor
            );

            // 7. The order back: DLMM Pro returns what it bought and what is
            //    left of its SOL, and Bench checks that nothing more left its
            //    two accounts.
            pool.cancel_order(
                &limit_order,
                &order_nft_account,
                &memo_program,
                &token_vault,
                &pull_wsol,
                &token_state,
                &lower,
                floor_tick,
                &[state_seeds],
            )?;
            pool.close_order(
                &limit_order,
                &order_nft_mint,
                &order_nft_account,
                &token_state,
                &payer,
                &token_2022,
                &lower,
                &[state_seeds],
            )?;
            let after_cancel = balances(&token_vault, &pull_wsol, &token_state_key)?;
            took_at_most(after_sale, after_cancel, 0, 0)?;
            // Whoever lent the order's rent has it back: every lamport (more,
            // if someone had funded the order's addresses), in an account
            // with the owner and the size it had.
            require!(
                payer.lamports() >= lender_before.0
                    && *payer.owner == lender_before.1
                    && payer.data_len() == lender_before.2,
                BenchError::DlmmTookTooMuch
            );

            // 8. The vault's tokens back, tokens only, from the floor up.
            //    Too few to make any liquidity (holders own all but a few
            //    base units) stay in the vault: DLMM Pro refuses to add
            //    nothing, and a pull must not fail for it.
            let back = after_cancel.0;
            let makes = token_only_liquidity(back, floor_sqrt_price, top_sqrt_price).ok_or(BenchError::Overflow)?;
            if makes > 0 {
                pool.add_tokens_only(
                    &position,
                    &token_vault,
                    &pull_wsol,
                    &token_state,
                    [&lower, &upper],
                    back,
                    &[state_seeds],
                )?;
                let after_add = balances(&token_vault, &pull_wsol, &token_state_key)?;
                took_at_most(after_cancel, after_add, back, 0)?;
                restart_liquidity = BenchPool::read(&pool_info)?.liquidity;
            }
        }
    }

    // 9. Unwrap: everything the pull brought lands in the token's SOL vault.
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: pull_wsol.clone(),
            destination: a.sale_vault.to_account_info(),
            authority: token_state.clone(),
        },
        &[state_seeds],
    ))?;

    // The SOL vault keeps its own rent minimum; the wrapped-SOL account's rent
    // goes back to whoever lent it, Bench's half of the fees to `bench_fees`
    // (the odd lamport is the owner's), and the rest to the owner, if their
    // wallet can take it (`sol::pay_out_pull`).
    let PullPayout {
        bench_fees,
        paid,
        kept,
    } = pay_out_pull(
        &a.sale_vault,
        sale_seeds,
        &a.system_program,
        payer,
        a.bench_fees.to_account_info(),
        a.owner.to_account_info(),
        fees_claimed,
        &rent,
    )?;

    let record = &mut a.launch_record;
    record.pulls = record.pulls.checked_add(1).ok_or(BenchError::Overflow)?;
    record.last_pull_at = now;
    let pulls = record.pulls;
    emit_cpi!(Pulled {
        mint,
        owner,
        pulls,
        paid,
        kept,
        fees_claimed,
        bench_fees,
        // What the pull's sale sold into its own order. DLMM Pro gives back
        // what the order bought when it is cancelled (all but a rounding;
        // nothing of a sale worth less than a lamport), and that goes back
        // into the position unless it is too little to make any liquidity.
        tokens_sold,
        // The pool's liquidity once the vault's tokens are back in it; 0
        // where the pull put nothing back: it left the position as it was,
        // found nothing to sell, or had too few tokens to add.
        restart_liquidity,
        // Nothing is ever owed on DLMM Pro.
        restart_pending: false,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct DlmmWithdrawAll<'info> {
    /// Lends rent: the wrapped-SOL account's, which the payout returns, and
    /// the temporary order's three accounts', which DLMM Pro returns when
    /// the order closes. It signs DLMM Pro's `open_limit_order` for that, so
    /// the pull fails unless the account is then what it was. Bench's payer
    /// in practice; the program asks neither who it is nor who pays the
    /// transaction's fee.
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
    /// Says which AMM the token is on, and counts its pulls.
    #[account(
        mut,
        seeds = [LAUNCH_SEED, token_state.mint.as_ref()],
        bump = launch_record.bump
    )]
    pub launch_record: Box<Account<'info, LaunchRecord>>,
    /// The token's DLMM Pro record: it names the pool and the token's other
    /// lasting DLMM Pro accounts below. The bitmap extension and the order's
    /// accounts aren't in it; their own notes say how each is checked.
    #[account(
        seeds = [DLMM_POOL_SEED, token_state.mint.as_ref()],
        bump = dlmm_pool.bump
    )]
    pub dlmm_pool: Box<Account<'info, DlmmPool>>,
    #[account(address = token_state.mint @ BenchError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(address = WSOL_MINT @ BenchError::WrongMint)]
    pub wsol_mint: Box<Account<'info, Mint>>,
    /// The unsold tokens between the removal and their way back.
    #[account(
        mut,
        seeds = [TOKEN_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.token_vault_bump,
        // Whole: the token state's, with no delegate and no close authority
        // (the first review's H012; `dlmm::layout::token_vault_intact` checks
        // the same after every call into DLMM Pro).
        constraint = token_vault.owner == token_state.key()
            && token_vault.delegate.is_none()
            && token_vault.close_authority.is_none() @ BenchError::VaultNotIntact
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
    /// CHECK: the token's pool (the record's); read by the instruction.
    #[account(mut, address = dlmm_pool.pool @ BenchError::WrongDlmmAccount)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the pool's oracle (the record's).
    #[account(mut, address = dlmm_pool.oracle @ BenchError::WrongDlmmAccount)]
    pub oracle: UncheckedAccount<'info>,
    /// CHECK: the pool's token account for the token (the record's).
    #[account(mut, address = dlmm_pool.reserve_x @ BenchError::WrongDlmmAccount)]
    pub reserve_x: UncheckedAccount<'info>,
    /// CHECK: the pool's wrapped-SOL account (the record's).
    #[account(mut, address = dlmm_pool.reserve_y @ BenchError::WrongDlmmAccount)]
    pub reserve_y: UncheckedAccount<'info>,
    /// CHECK: the program's position (the record's).
    #[account(mut, address = dlmm_pool.position @ BenchError::WrongDlmmAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the account holding the position's NFT (the record's).
    #[account(address = dlmm_pool.position_nft_account @ BenchError::WrongDlmmAccount)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: the tick array of the floor (the record's).
    #[account(mut, address = dlmm_pool.tick_array_lower @ BenchError::WrongDlmmAccount)]
    pub tick_array_lower: UncheckedAccount<'info>,
    /// CHECK: the tick array of the top (the record's).
    #[account(mut, address = dlmm_pool.tick_array_upper @ BenchError::WrongDlmmAccount)]
    pub tick_array_upper: UncheckedAccount<'info>,
    /// The pool's tick array bitmap extension, which may not exist: passed
    /// on only if the pool says it has one, and checked then
    /// (`layout::bitmap_extension_of`).
    /// CHECK: held to the pool's own when it is passed on.
    #[account(mut)]
    pub bitmap_extension: UncheckedAccount<'info>,
    /// The mint of the temporary order's NFT, a program address: DLMM Pro
    /// creates it inside the pull and closes it again, signed for by seeds.
    /// CHECK: its address is held to its seeds.
    #[account(
        mut,
        seeds = [DLMM_ORDER_NFT_MINT_SEED, token_state.mint.as_ref()],
        bump = dlmm_pool.order_nft_mint_bump
    )]
    pub order_nft_mint: UncheckedAccount<'info>,
    /// The account that holds that NFT for the token state, which DLMM Pro
    /// creates and closes inside the pull. The instruction takes only the
    /// address DLMM Pro derives for it (`layout::order_addresses`).
    /// CHECK: its address is held to that one by the instruction.
    #[account(mut)]
    pub order_nft_account: UncheckedAccount<'info>,
    /// The temporary order, which DLMM Pro creates and closes inside the
    /// pull. The instruction takes only the address DLMM Pro derives for it
    /// from the NFT's mint (`layout::order_addresses`).
    /// CHECK: its address is held to that one by the instruction.
    #[account(mut)]
    pub limit_order: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's pool authority (address checked).
    #[account(address = DLMM_POOL_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: DLMM Pro's event authority (address checked).
    #[account(address = DLMM_EVENT_AUTHORITY @ BenchError::WrongDlmmAccount)]
    pub dlmm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DLMM Pro program (address checked).
    #[account(address = dlmm_pro::ID @ BenchError::WrongDlmmAccount)]
    pub dlmm_program: UncheckedAccount<'info>,
    /// CHECK: the SPL Memo program (address checked), which DLMM Pro names.
    #[account(address = MEMO_PROGRAM @ BenchError::WrongDlmmAccount)]
    pub memo_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub token_2022_program: Program<'info, Token2022>,
    /// CHECK: the Associated Token program (address checked).
    #[account(address = ASSOCIATED_TOKEN_PROGRAM @ BenchError::WrongDlmmAccount)]
    pub associated_token_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}
