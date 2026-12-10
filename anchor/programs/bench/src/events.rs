use anchor_lang::prelude::*;

use crate::PASSKEY_LEN;

#[event]
pub struct PasskeyOriginSet {
    pub origin: Vec<u8>,
}

#[event]
pub struct PullKeyRegistered {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
}

/// Bench emails the owner when one starts (`connections-and-approvals.md`, Wallet authority).
#[event]
pub struct PullKeyRecoveryStarted {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
    pub takes_effect_at: i64,
    pub counter: u64,
}

#[event]
pub struct PullKeyRecoveryCancelled {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
    pub counter: u64,
}

/// A recovery's 7 days passed and its key replaced the old ones.
#[event]
pub struct PullKeyRecoveryCompleted {
    pub owner: Pubkey,
    pub key: [u8; PASSKEY_LEN],
}

#[event]
pub struct BenchPayerSet {
    pub bench_payer: Pubkey,
}

/// The admin named a new payer, which takes over once its own key confirms
/// (`accept_bench_payer`).
#[event]
pub struct BenchPayerProposed {
    pub bench_payer: Pubkey,
}

/// The admin named a new admin, who takes over once their own key confirms
/// (`accept_admin`).
#[event]
pub struct AdminProposed {
    pub admin: Pubkey,
}

/// The new admin confirmed and took over.
#[event]
pub struct AdminSet {
    pub admin: Pubkey,
}

/// A member's token was created and its trusted sale opened.
#[event]
pub struct TokenCreated {
    pub mint: Pubkey,
    pub owner: Pubkey,
    pub number: u32,
}

#[event]
pub struct ApprovalSignerSet {
    pub approval_signer: Pubkey,
}

/// A connection deposited into a trusted sale.
#[event]
pub struct Deposited {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub amount: u64,
    /// The depositor's ticket afterwards.
    pub ticket_amount: u64,
    /// The trusted sale's total afterwards.
    pub presale_total: u64,
}

/// A depositor took their whole deposit back.
#[event]
pub struct Withdrawn {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub amount: u64,
    /// The trusted sale's total afterwards.
    pub presale_total: u64,
    /// Whether the ticket closed (its last approval had expired).
    pub ticket_closed: bool,
}

/// An empty ticket whose last approval had expired was closed.
#[event]
pub struct TicketClosed {
    pub mint: Pubkey,
    pub depositor: Pubkey,
}

/// The template can't change anymore.
#[event]
pub struct TemplateFrozen {}

/// Launches are open, for every token and for good.
#[event]
pub struct LaunchesOpened {}

/// The owner closed their trusted sale: the amount is frozen.
#[event]
pub struct SaleClosed {
    pub mint: Pubkey,
    pub owner: Pubkey,
    /// Lamports in the sale, frozen until the launch.
    pub presale_total: u64,
    pub depositors: u32,
    pub closed_at: i64,
}

/// A close lapsed (no launch within 7 days) and the sale is open again.
#[event]
pub struct SaleReopened {
    pub mint: Pubkey,
}

/// A depositor was paid: their tokens, and the part of their order the fill
/// didn't take, back in SOL. Their ticket closed, unless the refund waits
/// in it (`RefundWaiting`).
#[event]
pub struct PaidOut {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    /// Lamports they had deposited.
    pub deposit: u64,
    /// Tokens they received.
    pub tokens: u64,
    /// Lamports of the deposit the launch bought with: what the tokens cost.
    pub filled: u64,
    /// Lamports of the deposit refunded (`deposit - filled`).
    pub refund: u64,
}

/// A trusted sale's order was revealed into its close's fill book.
#[event]
pub struct OrderRevealed {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    /// The order's lamports.
    pub amount: u64,
    /// Its trust level: the biggest the sale may grow while it buys
    /// (`fill::NO_LIMIT` for none).
    pub level: u64,
}

/// A trusted sale's orders are filled: `total` is what the launch buys with.
#[event]
pub struct SaleFilled {
    pub mint: Pubkey,
    /// Lamports the fill took: the launch's buy.
    pub total: u64,
    /// Lamports refunded at the payouts: the rest of the trusted sale.
    pub refunds: u64,
    /// Orders revealed, and orders nobody revealed (refunded in full).
    pub orders: u32,
    pub unrevealed: u32,
}

/// The payout paid a depositor's tokens, but their wallet couldn't take the
/// refund yet: it waits in their ticket for `claim_refund`.
#[event]
pub struct RefundWaiting {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub refund: u64,
}

/// A refund that waited in a ticket was paid, and the ticket closed.
#[event]
pub struct RefundPaid {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub refund: u64,
}

/// The payout worked out a depositor's tokens, but their token account
/// couldn't take them safely (it isn't there, is held by another wallet, or
/// has a delegate or a close authority): they wait in the payout vault, owed
/// by their ticket, for `claim_tokens`.
#[event]
pub struct TokensWaiting {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub tokens: u64,
}

/// Tokens that waited for a ticket were paid into a clean token account of
/// the depositor's.
#[event]
pub struct TokensClaimed {
    pub mint: Pubkey,
    pub depositor: Pubkey,
    pub tokens: u64,
    pub destination: Pubkey,
}

/// The fill book of a close that lapsed or was replaced was closed.
#[event]
pub struct FillBookClosed {
    pub mint: Pubkey,
    pub closed_at: i64,
}

/// Every depositor is paid: the rounding dust went to the token vault and the
/// payout vault is closed.
#[event]
pub struct PayoutCompleted {
    pub mint: Pubkey,
    /// Base units left over from flooring each payout.
    pub dust: u64,
}

/// A closed trusted sale launched: the pool exists and the token trades.
#[event]
pub struct Launched {
    pub mint: Pubkey,
    pub pool: Pubkey,
    pub position: Pubkey,
    /// Lamports the presale swap spent: the fill's total, the part of the
    /// trusted sale its orders bought with.
    pub presale_total: u64,
    /// Tokens it bought, for the depositors.
    pub tokens_bought: u64,
    /// Liquidity of the launch position.
    pub liquidity: u128,
    /// Always 0: nothing of the position is locked. The field is from the
    /// time the program also launched on Meteora DAMM v2, and stays so that
    /// the event's bytes are what its readers know.
    pub anchor_liquidity: u128,
    /// Lamports of the trusted sale the fill didn't take, moved into the fill
    /// book for the payouts' refunds.
    pub refunds: u64,
}

/// The admin set the treasury.
#[event]
pub struct TreasurySet {
    pub treasury: Pubkey,
}

/// Bench's share of the fees went to the treasury.
#[event]
pub struct TreasurySwept {
    pub treasury: Pubkey,
    pub lamports: u64,
}

/// The owner pulled. Every lamport of the position went to them, less what
/// the pull's own sale cost, unless the position held less SOL than twice
/// the pull's order: that stays for the next pull (`docs/dlmm-pro.md`,
/// section 2, item 4).
#[event]
pub struct Pulled {
    pub mint: Pubkey,
    pub owner: Pubkey,
    /// The owner's pulls of this token so far, this one included.
    pub pulls: u32,
    /// Lamports paid into the owner's wallet.
    pub paid: u64,
    /// Lamports that are the owner's but stayed in the token's SOL vault,
    /// because their wallet couldn't take them; they go out with their next
    /// claim or pull.
    pub kept: u64,
    /// The position's fees this pull claimed, and Bench's half of them.
    pub fees_claimed: u64,
    pub bench_fees: u64,
    /// Vault tokens the pull sold into its own order at the floor, which
    /// gives back what it bought when the pull cancels it.
    pub tokens_sold: u64,
    /// The pool's liquidity once the vault's tokens are back in it, and 0
    /// where the pull put nothing back.
    pub restart_liquidity: u128,
    /// Always false: a pull leaves nothing owed. Kept for the event's bytes,
    /// as `Launched.anchor_liquidity` is.
    pub restart_pending: bool,
}

/// The owner claimed their fees.
#[event]
pub struct FeesClaimed {
    pub mint: Pubkey,
    pub owner: Pubkey,
    /// The position's fees this claim took out, and Bench's half of them.
    pub fees_claimed: u64,
    pub bench_fees: u64,
    /// Lamports paid into the owner's wallet: their half of these fees, and
    /// everything of theirs that waited in the token's SOL vault.
    pub paid: u64,
}

/// Bench's half of a position's fees was collected, without the owner.
#[event]
pub struct FeesCollected {
    pub mint: Pubkey,
    /// The position's fees this collection took out, and Bench's half of them.
    pub fees_claimed: u64,
    pub bench_fees: u64,
    /// The owner's half, left in the token's SOL vault for their next claim
    /// or pull.
    pub kept: u64,
}

/// The admin set Bench's DLMM Pro config.
#[event]
pub struct DlmmConfigSet {
    /// The config pools are created through from now on.
    pub dlmm_config: Pubkey,
    /// The one before: all zeros the first time.
    pub previous: Pubkey,
}

/// The admin set the template.
#[event]
pub struct DlmmTemplateSet {
    /// M0, in lamports.
    pub starting_market_cap: u64,
    pub tick_spacing: u16,
    pub floor_tick: i32,
    pub top_tick: i32,
    pub floor_sqrt_price: u128,
    pub target_increase_bps: u64,
    pub fee_sqrt_price_step_bps: u32,
    pub order_lamports: u64,
    pub order_sale_tokens: u64,
}

/// The first step of a DLMM Pro launch: the token's pool exists, empty and
/// closed to everyone but the token state, with the program's empty position.
/// Written by a call of the program to itself, like every event of a DLMM Pro
/// instruction (`docs/dlmm-pro.md`, section 2, item 6).
#[event]
pub struct DlmmPoolCreated {
    pub mint: Pubkey,
    pub pool: Pubkey,
    pub position: Pubkey,
    pub tick_spacing: u16,
    pub floor_tick: i32,
    pub top_tick: i32,
    pub floor_sqrt_price: u128,
}
