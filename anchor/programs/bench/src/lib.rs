//! Bench's on-chain program.
//!
//! Build step 2: the global settings and the owners' pull keys, the passkeys
//! that approve a pull (`docs/connections-and-approvals.md`, Wallet authority).
//! Build step 3: token creation, which opens the owner's trusted sale
//! (`docs/creator-withdrawal-model.md`, Token creation). Build step 4: the
//! trusted sale's deposits and withdrawals (Connections; Presale and launch).
//! Build step 5: the close, the launch and the payout (Closing the trusted
//! sale). Build steps 6 and 7: the pull and the fee claims (Pull and restart;
//! Pull without warning; Fees; Requirement 5). Build steps 11 and 12: every
//! token this program launches has its pool on Meteora DLMM Pro
//! (`docs/dlmm-pro.md`), the only AMM it knows; devnet's tokens launched on
//! DAMM v2 before are retired (`AMM_DLMM_PRO`). The instructions that touch
//! a pool carry `dlmm_` in their names, and their code is in
//! `instructions/dlmm/`.
//!
//! - `dlmm_claim_fees` (the owner): the position's fees, without touching the
//!   liquidity. Bench's half goes to Bench; the owner gets theirs, and
//!   everything else of theirs that waits in the token's SOL vault.
//! - `dlmm_collect_fees` (anyone): Bench's half of the position's fees,
//!   without the owner. The owner's half waits in the token's SOL vault.
//! - `dlmm_withdraw_all` (the owner, with their passkey): the pull. Fees,
//!   removal, the sale that takes the price onto the floor, the tokens back
//!   into the position and the payout, in one instruction.
//! - `set_treasury` (admin) and `sweep_treasury` (anyone): Bench's share of
//!   the fees collects in a program account and is forwarded to the treasury.
//! - `set_dlmm_template`, `freeze_template` and `open_launches` (admin): the
//!   launch settings. The template, which follows from the starting market
//!   cap; and two one-way switches: freezing the template, and opening
//!   launches for every token.
//! - `close_sale` (the owner): closes their trusted sale once launches are
//!   open. The amount freezes and the launch may run; a close lapses if the
//!   token hasn't launched 7 days later, and the owner can close again one
//!   day after that.
//! - `dlmm_create_pool` and `dlmm_launch` (anyone): the two steps of the
//!   launch of a closed trusted sale. The first creates the token's launch
//!   pool on DLMM Pro, closed to everyone but the program, with the
//!   program's empty position. The second puts the whole supply into that
//!   position and buys with the whole presale.
//! - `payout` (anyone): pays depositors their tokens after the launch, in
//!   batches; each paid ticket closes, refunding Bench's payer.
//! - `initialize_global` (the program's upgrade authority, who becomes the
//!   admin; `set_admin` and `accept_admin` hand it on in two steps) and
//!   `set_passkey_origin` (admin): Bench's site, which every passkey approval
//!   must come from. `set_bench_payer` (admin) names the payer `create_token`
//!   and deposits require, and `accept_bench_payer` (that payer) confirms it.
//!   `set_approval_signer` (admin): the key whose Ed25519 approvals deposits,
//!   an owner's first pull key and a replacement of their key require. The
//!   payer and the approval key are never the same key, and neither is a
//!   published test key.
//! - `presale_deposit`: a connection deposits SOL into an open trusted sale,
//!   with a Bench approval for their wallet and this token directly before
//!   (an Ed25519 check), signed by them and Bench's payer, which pays the
//!   fee and the ticket's rent. At least 0.001 SOL; never the owner.
//! - `presale_withdraw`: the depositor takes their whole deposit back while
//!   the sale is open. Only the depositor signs: Bench pays the fee by policy
//!   but can't block it. `close_ticket` (anyone): closes an empty ticket once
//!   its last approval has expired, refunding Bench's payer.
//! - `create_token`: signed only by Bench's payer and the new mint. Creates
//!   the mint (classic SPL Token, 6 decimals, no freeze authority), its
//!   unchangeable Metaplex metadata (`TT <n>`), mints the full supply into the
//!   program's vault and revokes the mint authority, then opens the trusted
//!   sale: the token state, one-token-per-number record and SOL vault.
//! - One pull key per owner (since 2026-11-28: adding and removing keys were
//!   removed, as each member has one sign-in passkey). `register_pull_key`:
//!   the owner's first passkey. Needs the wallet's signature, Bench's
//!   approval of that passkey (an Ed25519 check) and a proof signed by the
//!   new passkey.
//! - `start_pull_key_recovery`: a new pull key, for a lost passkey or a new
//!   device. The wallet, with Bench's approval of the replacement and the
//!   replacement's proof, sets a replacement that takes effect after 7 days;
//!   the old key keeps working until then, and a new start restarts the
//!   clock.
//! - `cancel_pull_key_recovery`: the registered passkey stops a pending
//!   recovery, without the wallet, so an owner who lost their X account can
//!   still stop a hostile one.
//!
//! Bench's approval key co-signs both changes that give a key: an owner's
//! first key and a replacement (since 2026-11-26, the audit's findings H003
//! and H002). Bench's backend signs that approval only for the member's
//! sign-in passkey, so a wallet signature alone, such as one from a copied
//! signing session, can't give anyone a pull key. Bench can therefore refuse
//! those two, and with a first key the owner's close, which needs one.
//! Cancelling never needs Bench: a registered key approves it, and Bench pays
//! its fee by policy but can't block it.
//!
//! Signatures that can't be kept for later, and SOL only to plain wallets
//! (the audit's findings S001 and S003, 2026-11-26): `close_sale`, the pull
//! and every key step the wallet signs refuse a durable-nonce transaction,
//! which could be sent long after its signatures were made. And the program
//! pays SOL only into a plain wallet, an account of the System Program
//! without data: a pull's payout for a wallet that isn't one stays in the
//! token's SOL vault, a refund waits in its ticket, and a fee claim,
//! `claim_refund` or a withdrawal to one is refused.
//!
//! Layout: this file holds the constants and the instructions' entry points
//! with their rules. Their bodies and accounts are in `instructions/`, the
//! program's own accounts in `state/`.

use anchor_lang::prelude::*;

pub mod approval;
mod error;
mod events;
mod fee_schedule;
pub mod fill;
mod instructions;
pub mod math;
pub mod passkey;
pub mod precompile;
#[cfg(test)]
mod properties;
mod state;
pub mod token_rules;
mod wallet;

pub use approval::ED25519_PROGRAM_ID;
pub use error::BenchError;
pub use events::*;
pub use fee_schedule::*;
pub use instructions::*;
pub use passkey::{ClientData, PasskeyApproval, INSTRUCTIONS_SYSVAR_ID, SECP256R1_PROGRAM_ID};
pub use state::{
    DlmmPool, DlmmSettings, FillBook, FillPhase, Global, LaunchRecord, PullKeys, SalePhase, Ticket,
    TokenNumber, TokenState,
};
pub use token_rules::WSOL_MINT;

declare_id!("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");

// Types, instruction data and account layouts of Meteora DLMM Pro, generated
// from its interface file (`anchor/idls/dlmm_pro.json`: the file of Meteora's
// SDK `@meteora-ag/dlmm-pro-sdk` 0.2.0-rc.0, unchanged). The calls themselves are
// built in `instructions/dlmm/cpi.rs`.
declare_program!(dlmm_pro);

/// Seed of the global settings PDA.
#[constant]
pub const GLOBAL_SEED: &[u8] = b"global";
/// Seed of an owner's pull-keys PDA, followed by the owner's wallet.
#[constant]
pub const PULL_KEYS_SEED: &[u8] = b"pull_keys";
/// Domain of a new key's proof (see `passkey::pull_key_challenge`).
#[constant]
pub const PULL_KEY_DOMAIN: &[u8] = b"bench-pullkey-v1";
/// Domain of a registered key's approval of a key change (see `passkey::key_change_challenge`).
#[constant]
pub const KEY_CHANGE_DOMAIN: &[u8] = b"bench-keychange-v1";
/// The one key change a registered key approves, as signed in the approval's
/// challenge: cancelling a pending recovery. (Actions 1 and 2 were adding and
/// removing a key, removed on 2026-11-28; an approval of either can't cancel.)
#[constant]
pub const KEY_CHANGE_CANCEL_RECOVERY: u8 = 3;
/// A passkey approval may be valid for at most this long (seconds).
#[constant]
pub const MAX_APPROVAL_LIFETIME: i64 = 300;
/// A recovery replaces the keys this long after it starts: 7 days, in seconds.
/// (A plain literal, because the IDL carries the constant's source text.)
#[constant]
pub const RECOVERY_DELAY: i64 = 604800;
const _: () = assert!(RECOVERY_DELAY == 7 * 24 * 60 * 60);

/// Room for pull keys in an owner's account. An owner has one key since
/// 2026-11-28 (adding keys was removed); the account keeps room for 4 so its
/// layout stays as it was, and an account that holds more from before keeps
/// them until a replacement takes over.
pub const MAX_PULL_KEYS: usize = 4;
/// The published test keys: the golden vectors' approval key, whose seed is in
/// the repository (`tests/vectors.rs`). `set_approval_signer` and
/// `set_bench_payer` refuse them, since anyone can sign with them.
pub const PUBLISHED_TEST_KEYS: [Pubkey; 1] =
    [pubkey!("4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2")];
/// A compressed P-256 public key.
pub const PASSKEY_LEN: usize = 33;
/// Maximum length of the passkey origin.
pub const MAX_ORIGIN_LEN: usize = 64;

/// Seed of an owner's token-state PDA, followed by the owner's wallet.
#[constant]
pub const TOKEN_STATE_SEED: &[u8] = b"token_state";
/// Seed of a token number's PDA, followed by the number (u32, little-endian).
#[constant]
pub const TOKEN_NUMBER_SEED: &[u8] = b"token_number";
/// Seed of a token's vault (the full supply until launch), followed by the mint.
#[constant]
pub const TOKEN_VAULT_SEED: &[u8] = b"token_vault";
/// Seed of a token's trusted-sale SOL vault, followed by the mint.
#[constant]
pub const SALE_VAULT_SEED: &[u8] = b"sale_vault";
/// Seed of Metaplex's metadata PDA (under the Token Metadata program).
pub const METADATA_SEED: &[u8] = b"metadata";
/// Decimals of every Bench token.
#[constant]
pub const TOKEN_DECIMALS: u8 = 6;
/// Every token's fixed supply in base units: 21,000,000 tokens with 6 decimals.
#[constant]
pub const TOTAL_SUPPLY: u64 = 21_000_000 * 10u64.pow(TOKEN_DECIMALS as u32);
/// The highest token number: the symbol `TT<n>` must fit Metaplex's 10 characters.
#[constant]
pub const MAX_TOKEN_NUMBER: u32 = 99_999_999;
/// A token's metadata link is this prefix followed by an Arweave id.
#[constant]
pub const METADATA_URI_PREFIX: &[u8] = b"https://arweave.net/";
/// An Arweave id: 32 bytes in base64url, without padding.
pub const ARWEAVE_ID_LEN: usize = 43;

/// Seed of a depositor's ticket, followed by the mint and the depositor's wallet.
#[constant]
pub const TICKET_SEED: &[u8] = b"ticket";
/// The smallest single deposit, in lamports (0.001 SOL): not a trust
/// threshold, only enough that the presale swap always produces tokens.
#[constant]
pub const MIN_DEPOSIT_LAMPORTS: u64 = 1_000_000;
/// A deposit approval may be valid for at most this long (seconds). Bench's
/// backend issues them about 10 minutes ahead.
#[constant]
pub const MAX_DEPOSIT_APPROVAL_LIFETIME: i64 = 900;
/// Domain of a deposit approval (see `approval::approval_message`): v2 since
/// step 15, when the approval also names the order's seal.
#[constant]
pub const APPROVAL_DOMAIN: &[u8] = b"bench-approval-v2";
/// A deposit approval's message: the domain (17), program id, wallet and
/// mint (32 each), `expires_at` (8), and the seal of the order's trust
/// level (32).
pub const APPROVAL_MESSAGE_LEN: usize = 153;
/// Domain of Bench's approval of a pull key (see
/// `approval::key_approval_message`), since 2026-11-26.
#[constant]
pub const KEY_APPROVAL_DOMAIN: &[u8] = b"bench-keyapproval-v1";
/// The steps Bench approves a pull key for, as signed in the approval: the
/// owner's first key (`register_pull_key`) and a replacement of their keys
/// (`start_pull_key_recovery`).
#[constant]
pub const KEY_APPROVAL_FIRST_KEY: u8 = 1;
#[constant]
pub const KEY_APPROVAL_REPLACEMENT: u8 = 2;
/// A key approval's message: the domain (20), program id and owner (32
/// each), the key (33), the step (1) and `expires_at` (8).
pub const KEY_APPROVAL_MESSAGE_LEN: usize = 126;
/// A key approval may be valid for at most this long (seconds). Bench's
/// backend issues them 240 s ahead.
#[constant]
pub const MAX_KEY_APPROVAL_LIFETIME: i64 = 300;
/// Domain of an order's seal (see `fill::seal_of`).
#[constant]
pub const SEAL_DOMAIN: &[u8] = b"bench-trust-level-v1";
/// A ticket's seal once its payout has paid its tokens and its refund waits
/// in it, for `claim_refund`.
pub const REFUND_WAITING: [u8; 32] = [0xFF; 32];
/// The first 24 bytes of a ticket's seal once its payout has worked out its
/// tokens but its token account couldn't take them; the last 8 hold the
/// tokens, little-endian (`Ticket::tokens_waiting`), for `claim_tokens`.
/// A deposit's seal never starts so (`BadSeal`).
pub const TOKENS_WAITING_PREFIX: [u8; 24] = [0xFE; 24];
/// After a close, the orders' trust levels may take this long to be
/// revealed: 24 hours, in seconds (decided 2026-11-26, step 15). Until then
/// the fill waits for every order; after it, anyone can fill with the
/// orders revealed by then, and the others are refunded in full.
#[constant]
pub const REVEAL_DEADLINE: i64 = 86400;
const _: () = assert!(REVEAL_DEADLINE == 24 * 60 * 60);
const _: () = assert!(REVEAL_DEADLINE < CLOSE_LAPSE);
/// Seed of a close's fill book, followed by the mint and the close's time
/// (`closed_at`, i64, little-endian).
#[constant]
pub const FILL_BOOK_SEED: &[u8] = b"fill_book";
/// Seed of a close's orders, followed by the mint and the close's time.
#[constant]
pub const FILL_ORDERS_SEED: &[u8] = b"fill_orders";

/// Seed of a launched token's record, followed by the mint.
#[constant]
pub const LAUNCH_SEED: &[u8] = b"launch";
/// Seed of the vault holding the depositors' tokens until they're paid out,
/// followed by the mint.
#[constant]
pub const PAYOUT_VAULT_SEED: &[u8] = b"payout_vault";
/// Seed of the account that pays the rent of DLMM Pro's accounts during the
/// launch, followed by the mint. It holds lamports only inside the launch's
/// two instructions.
#[constant]
pub const LAUNCH_PAYER_SEED: &[u8] = b"launch_payer";
/// Seed of the wrapped-SOL account of the launch, followed by the mint: the
/// presale SOL passes through it in `dlmm_launch`. `dlmm_create_pool` creates
/// it, empty, because DLMM Pro's add names a wrapped-SOL account even when it
/// takes none; `dlmm_launch` closes it. Between the two it holds its rent and
/// nothing Bench counts on.
#[constant]
pub const LAUNCH_WSOL_SEED: &[u8] = b"launch_wsol";
/// What `dlmm_create_pool` leaves in the pool's position until `dlmm_launch`
/// takes it out again: 10 tokens, in base units, of the 21 million.
///
/// A pool must never stand empty between the launch's two steps. Since DLMM
/// Pro 0.2.0 a swap moves the price for free through any stretch that holds
/// no liquidity, and a pool whose price reaches the top of Bench's range is
/// opened to everyone for good, which `dlmm_launch` refuses: one free swap
/// would leave a member's only token unlaunchable. With these tokens in the
/// range, the price reaches the top only by buying them all, which costs
/// their number times the square root of the floor's price times the top's:
/// about 3 million SOL for a starting market cap of 100 SOL
/// (`tests/dlmm_outsiders.rs` works it out from the pool). They are few, so
/// that what anyone can buy of them before the launch, below the trusted
/// sale's price, and sell after it is worth little (decided 2026-12-12; 1,000
/// tokens until then). (A plain literal, as for `CLOSE_LAPSE`.)
#[constant]
pub const LAUNCH_GUARD_TOKENS: u64 = 10_000_000;
const _: () = assert!(LAUNCH_GUARD_TOKENS == 10 * 10u64.pow(TOKEN_DECIMALS as u32));
const _: () = assert!(LAUNCH_GUARD_TOKENS < TOTAL_SUPPLY);
/// A close lapses this long after it if the token hasn't launched: 7 days, in
/// seconds. (A plain literal, because the IDL carries the constant's source text.)
#[constant]
pub const CLOSE_LAPSE: i64 = 604800;
const _: () = assert!(CLOSE_LAPSE == 7 * 24 * 60 * 60);
/// After a lapse reopens a sale, its owner can't close it again for this
/// long, so depositors get a day to withdraw: 1 day, in seconds (decided
/// 2026-11-13, step 10).
#[constant]
pub const REOPEN_WAIT: i64 = 86400;
const _: () = assert!(REOPEN_WAIT == 24 * 60 * 60);
/// The launch may leave at most this many lamports of the presale unused.
#[constant]
pub const PRESALE_DUST_LAMPORTS: u64 = 10;
/// The pool may leave at most this many base units of the supply in the vault
/// (rounding in the AMM's liquidity math).
pub const SUPPLY_DUST: u64 = 1_000;

/// Domain of a registered key's approval of a pull (see `passkey::pull_challenge`).
#[constant]
pub const PULL_DOMAIN: &[u8] = b"bench-pull-v1";
/// Seed of the wrapped-SOL account the SOL of a pull or a fee claim passes
/// through, followed by the mint. It exists only inside those instructions.
#[constant]
pub const PULL_WSOL_SEED: &[u8] = b"pull_wsol";
/// A pull's sale offers at most the vault's tokens divided by this: half, so
/// there is always something left to put back into the position.
#[constant]
pub const DROP_DIVISOR: u64 = 2;
/// Seed of the account Bench's share of the fees collects in, until
/// `sweep_treasury` forwards it. A System Program account without data.
#[constant]
pub const BENCH_FEES_SEED: &[u8] = b"bench_fees";
/// The AMM a token's pool is on, as its launch record says (`LaunchRecord.amm`):
/// Meteora DLMM Pro (`docs/dlmm-pro.md`), in every record this program
/// writes. A record that holds 0 here is from the time the program also
/// launched on Meteora DAMM v2; no instruction that touches a pool takes it.
#[constant]
pub const AMM_DLMM_PRO: u8 = 1;
/// Seed of the template's account (`DlmmSettings`).
#[constant]
pub const DLMM_SETTINGS_SEED: &[u8] = b"dlmm_settings";
/// Seed of a token's DLMM Pro record, followed by the mint: the pool's
/// accounts, its floor and its ticks, written by `dlmm_create_pool`.
#[constant]
pub const DLMM_POOL_SEED: &[u8] = b"dlmm_pool";
/// Seed of the PDA that is the pool creator authority of Bench's DLMM Pro
/// config: it signs every pool's creation, and only it can create a pool
/// through that config.
#[constant]
pub const DLMM_POOL_CREATOR_SEED: &[u8] = b"dlmm_pool_creator";
/// DLMM Pro's own seed of the address of a pool made through a config, which
/// the config, then the larger and the smaller of the pair's two mints follow
/// (its SDK's `derivePool`). Not a seed of this program.
pub const DLMM_CONFIG_POOL_SEED: &[u8] = b"pool";
/// Seed of the mint of the position's NFT (DLMM Pro creates it), followed by
/// the token's mint. A program address, so the position's address follows
/// from the token and the launch needs no extra keypair.
#[constant]
pub const DLMM_POSITION_NFT_MINT_SEED: &[u8] = b"dlmm_position_nft_mint";
/// Seed of the mint of the NFT of a pull's temporary buy order, followed by
/// the token's mint. The order exists only inside a pull, so
/// every pull of a token finds the address free. Its bump is in the token's
/// DLMM Pro record from the pool's creation on.
#[constant]
pub const DLMM_ORDER_NFT_MINT_SEED: &[u8] = b"dlmm_order_nft_mint";

#[program]
pub mod bench {
    use super::*;

    /// Creates the global settings. Only the program's upgrade authority can,
    /// so nobody can initialize a freshly deployed program first.
    pub fn initialize_global(ctx: Context<InitializeGlobal>, passkey_origin: Vec<u8>) -> Result<()> {
        instructions::handle_initialize_global(ctx, passkey_origin)
    }

    /// Changes the origin passkey approvals must come from.
    pub fn set_passkey_origin(ctx: Context<SetPasskeyOrigin>, passkey_origin: Vec<u8>) -> Result<()> {
        instructions::handle_set_passkey_origin(ctx, passkey_origin)
    }

    /// Names a new Bench's payer, the signer `create_token` requires (so a
    /// token can't appear any other way). It takes over once its own key
    /// confirms with `accept_bench_payer`, so only a key someone holds can
    /// become the payer: the admin can't name an address that withdrawals and
    /// payouts couldn't refund rent to. Refuses this program's own address,
    /// the approval signer and the published test keys.
    pub fn set_bench_payer(ctx: Context<SetBenchPayer>, bench_payer: Pubkey) -> Result<()> {
        instructions::handle_set_bench_payer(ctx, bench_payer)
    }

    /// The payer the admin named confirms, signing as a plain wallet, and
    /// becomes Bench's payer.
    pub fn accept_bench_payer(ctx: Context<AcceptBenchPayer>) -> Result<()> {
        instructions::handle_accept_bench_payer(ctx)
    }

    /// Names a new admin, who takes over once their own key confirms with
    /// `accept_admin` (a multisig's vault signs through its program). Naming
    /// the current admin again withdraws a proposal. Refuses the zero address
    /// and this program's own address.
    pub fn set_admin(ctx: Context<SetAdmin>, new_admin: Pubkey) -> Result<()> {
        instructions::handle_set_admin(ctx, new_admin)
    }

    /// The admin the current one named confirms, and becomes the admin.
    pub fn accept_admin(ctx: Context<AcceptAdmin>) -> Result<()> {
        instructions::handle_accept_admin(ctx)
    }

    /// Sets the approval signer: the key whose Ed25519 approvals
    /// `presale_deposit` requires (Bench's backend signs one per deposit, for
    /// a connection's own wallet and one token), and `register_pull_key` and
    /// `start_pull_key_recovery` too (one per key, which Bench's backend signs
    /// only for the member's sign-in passkey). The admin can rotate it.
    /// Refuses the all-zero key, this program's own address, Bench's payer
    /// (the current one and one named but not confirmed yet) and the
    /// published test keys: the payer signs every transaction it pays for,
    /// so an approval key it shared would make each approval its own.
    pub fn set_approval_signer(
        ctx: Context<SetApprovalSigner>,
        approval_signer: Pubkey,
    ) -> Result<()> {
        instructions::handle_set_approval_signer(ctx, approval_signer)
    }

    /// Creates a member's token and opens their trusted sale, in one
    /// transaction signed only by Bench's payer and the new mint; the owner's
    /// wallet is an argument, not a signer. The program builds the name
    /// `TT <number>` and symbol `TT<number>` itself, and accepts only a
    /// permanent Arweave link to the token's metadata JSON.
    pub fn create_token(ctx: Context<CreateToken>, number: u32, uri: String) -> Result<()> {
        instructions::handle_create_token(ctx, number, uri)
    }

    /// A connection deposits `amount` lamports into an open trusted sale
    /// (`docs/creator-withdrawal-model.md`, Connections and Presale and
    /// launch). The Ed25519 instruction directly before must be a Bench
    /// approval for exactly this wallet and this token, current, and newer
    /// than the last one the depositor's ticket used. The depositor and Bench's
    /// payer sign; the payer pays the fee and the ticket's rent.
    pub fn presale_deposit(ctx: Context<PresaleDeposit>, amount: u64) -> Result<()> {
        instructions::handle_presale_deposit(ctx, amount)
    }

    /// The depositor takes their whole deposit back while the sale is open.
    /// The ticket closes (refunding its rent to Bench's payer) only if its last
    /// approval has expired; otherwise it stays, empty, so that approval can't
    /// be used again, and `close_ticket` closes it later. A new deposit reuses
    /// it with a fresh approval, with no waiting. Bench's payer can't stop it:
    /// it doesn't sign, and what kind of account it is isn't checked. Refused
    /// if the depositor's account isn't a plain wallet any more: the deposit
    /// then stays in the sale.
    pub fn presale_withdraw(ctx: Context<PresaleWithdraw>) -> Result<()> {
        instructions::handle_presale_withdraw(ctx)
    }

    /// Closes an empty ticket whose last approval has expired, refunding its
    /// rent to Bench's payer. Anyone can send it; Bench's backend does.
    pub fn close_ticket(ctx: Context<CloseTicket>) -> Result<()> {
        instructions::handle_close_ticket(ctx)
    }

    /// Freezes the template for good: `set_dlmm_template` is refused from
    /// then on. Admin only. Needs a template.
    pub fn freeze_template(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
        instructions::handle_freeze_template(ctx)
    }

    /// Opens launches for every token, once and for good: from then on owners
    /// can close their trusted sales. No instruction turns it off again.
    /// Admin only. Needs the template set and frozen, and the treasury set.
    pub fn open_launches(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
        instructions::handle_open_launches(ctx)
    }

    /// The owner closes their trusted sale: the amount freezes, and the
    /// launch may run (`dlmm_create_pool`, then `dlmm_launch`). Needs launches
    /// open, an open sale holding more than 0 SOL, and a registered pull key;
    /// not within a day of a lapse that reopened the sale. Only the owner
    /// signs, and not in a durable-nonce transaction.
    pub fn close_sale(ctx: Context<CloseSale>) -> Result<()> {
        instructions::handle_close_sale(ctx)
    }

    /// Pays depositors after the launch, for anyone who pays the fee.
    /// Remaining accounts come in threes: a ticket, its depositor's wallet and
    /// the depositor's associated token account; the wallet needs to be
    /// writable only when its refund goes into it. A revealed order gets
    /// `floor(weight * tokens_bought / total weight)` tokens and the part of
    /// it the fill didn't take back in SOL; an order nobody revealed gets all
    /// of it back. The ticket closes, refunding its rent to Bench's payer. A
    /// refund the wallet can't take yet (it would hold less than its rent
    /// minimum, or it isn't a plain wallet any more) waits in the ticket for
    /// `claim_refund`. Tokens the account can't take safely (it isn't there,
    /// is held by another wallet, or has a delegate or a close authority)
    /// wait in the payout vault, owed by the ticket, for `claim_tokens`.
    pub fn payout<'info>(ctx: Context<'info, Payout<'info>>) -> Result<()> {
        instructions::handle_payout(ctx)
    }

    /// Registers the owner's first pull key. Directly before come Bench's
    /// approval of the key, an Ed25519 instruction signed by the approval
    /// signer over `"bench-keyapproval-v1" ‖ program id ‖ owner ‖ key ‖
    /// KEY_APPROVAL_FIRST_KEY ‖ expires_at`, and then the new passkey's proof,
    /// a secp256r1 instruction: a WebAuthn assertion by that key over
    /// `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`.
    /// Not in a durable-nonce transaction.
    pub fn register_pull_key(
        ctx: Context<RegisterPullKey>,
        key: [u8; PASSKEY_LEN],
        proof: PasskeyApproval,
    ) -> Result<()> {
        instructions::handle_register_pull_key(ctx, key, proof)
    }

    /// A new pull key, for a lost passkey or a new device: sets a
    /// replacement, with the wallet and Bench's approval. It takes effect
    /// `RECOVERY_DELAY` (7 days) later, at the keys' next use; the old key
    /// keeps working until then, and can cancel it. A new start replaces a
    /// pending one and restarts the clock. Directly before come Bench's
    /// approval of the replacement (an Ed25519 instruction, step
    /// `KEY_APPROVAL_REPLACEMENT`) and the replacement's proof (a secp256r1
    /// instruction). Not in a durable-nonce transaction.
    pub fn start_pull_key_recovery(
        ctx: Context<StartPullKeyRecovery>,
        new_key: [u8; PASSKEY_LEN],
        proof: PasskeyApproval,
    ) -> Result<()> {
        instructions::handle_start_pull_key_recovery(ctx, new_key, proof)
    }

    /// Cancels a pending recovery. The secp256r1 instruction directly before is
    /// an approval by a registered key (action `KEY_CHANGE_CANCEL_RECOVERY`,
    /// naming the pending recovery key). The owner's wallet doesn't sign.
    pub fn cancel_pull_key_recovery(
        ctx: Context<CancelPullKeyRecovery>,
        approval: PasskeyApproval,
    ) -> Result<()> {
        instructions::handle_cancel_pull_key_recovery(ctx, approval)
    }

    /// Sets the treasury: where `sweep_treasury` sends Bench's share of the
    /// fees (`docs/creator-withdrawal-model.md`, Fees). The admin can change
    /// it. Also brings `["bench_fees"]`, the account that share collects in,
    /// up to its rent minimum, paid by the admin, so a pull or a fee claim
    /// never pays into an account that holds nothing.
    pub fn set_treasury(ctx: Context<SetTreasury>, treasury: Pubkey) -> Result<()> {
        instructions::handle_set_treasury(ctx, treasury)
    }

    /// Forwards Bench's share of the fees, everything in `["bench_fees"]`
    /// above its rent minimum, to the treasury in the settings. Anyone can
    /// send it; Bench's backend does.
    pub fn sweep_treasury(ctx: Context<SweepTreasury>) -> Result<()> {
        instructions::handle_sweep_treasury(ctx)
    }

    /// Sets the template every new token's pool is created with
    /// (`docs/creator-withdrawal-model.md`, Template; `docs/dlmm-pro.md`,
    /// section 2, item 1): the starting market cap M0 (lamports) with its
    /// exact starting price, the tick spacing, the floor tick, the fee step
    /// and the size of the pull's temporary buy order. Admin only; refused
    /// once the template is frozen. The program checks the starting price,
    /// that M0 leaves the fee schedule room to fall, the floor tick and the
    /// fee step against M0, and works out the rest (the floor's price, the
    /// top tick, the access rule's target, the pull's sale) with DLMM Pro's
    /// own price formula. Every pool created from then on takes it, closed
    /// sales whose pool doesn't exist yet included; a token whose pool
    /// exists keeps the template it was created with.
    pub fn set_dlmm_template(
        ctx: Context<SetDlmmTemplate>,
        starting_market_cap: u64,
        starting_sqrt_price: u128,
        tick_spacing: u16,
        floor_tick: i32,
        fee_sqrt_price_step_bps: u32,
        order_lamports: u64,
    ) -> Result<()> {
        instructions::handle_set_dlmm_template(
            ctx,
            starting_market_cap,
            starting_sqrt_price,
            tick_spacing,
            floor_tick,
            fee_sqrt_price_step_bps,
            order_lamports,
        )
    }

    /// Sets Bench's DLMM Pro config: the dynamic config of Meteora's that
    /// every new token's pool is created through. Admin only; it can be set
    /// again, also after the template's freeze. The account must be DLMM
    /// Pro's, a dynamic config that names this program's PDA
    /// `["dlmm_pool_creator"]` as its pool creator authority, with no
    /// permission and no partner share. A pool that exists keeps the config
    /// it was created through.
    pub fn set_dlmm_config(ctx: Context<SetDlmmConfig>) -> Result<()> {
        instructions::handle_set_dlmm_config(ctx)
    }

    /// The first step of a launch (`docs/creator-withdrawal-model.md`,
    /// Presale and launch; `docs/dlmm-pro.md`, section 2, item 2). Anyone can
    /// send it, for a sale its owner has closed. Creates the token's pool on
    /// DLMM Pro through Bench's config, which the program's PDA
    /// `["dlmm_pool_creator"]` signs for, with parameters the program builds
    /// itself from the template, closed to everyone but the token state, and
    /// the program's empty position from the floor to the top; reads both
    /// back and records them. `rent_budget` is what the fee payer lends for
    /// DLMM Pro's accounts; the unused part comes back before the instruction
    /// ends. Runs once per token.
    pub fn dlmm_create_pool(ctx: Context<DlmmCreatePool>, rent_budget: u64) -> Result<()> {
        instructions::handle_dlmm_create_pool(ctx, rent_budget)
    }

    /// The second step of a launch. Anyone can send it once the token's pool
    /// exists and its orders are filled. Puts the whole supply into the
    /// program's position, tokens only, and buys with the fill's total into
    /// the payout vault, in this one instruction, so nobody trades in
    /// between; moves the refunds (the rest of the trusted sale) into the
    /// fill book; writes the launch record and sets the token live. `payout`
    /// then pays the depositors. Reads the fill book's header only, never a
    /// ticket or an order.
    pub fn dlmm_launch(ctx: Context<DlmmLaunch>) -> Result<()> {
        instructions::handle_dlmm_launch(ctx)
    }

    /// Opens or grows the fill book of a closed trusted sale whose close
    /// hasn't lapsed: its header, and its orders account, whose full size
    /// follows from the orders in the sale (`depositors`). An account grows
    /// by at most 10,240 bytes per instruction, so a large sale takes
    /// several. Anyone can send it, paying the rent, which goes to Bench's
    /// payer when the book closes.
    pub fn open_fill_book(ctx: Context<OpenFillBook>) -> Result<()> {
        instructions::handle_open_fill_book(ctx)
    }

    /// Reveals orders of a closed trusted sale into its fill book. Remaining
    /// accounts are the tickets (read-only), each with the level and the
    /// secret its seal was made from, in the same order. A ticket from before
    /// levels existed (an all-zero seal) goes in without a limit, whatever is
    /// given for it. Anyone who knows them can send it; Bench's backend
    /// reveals every order right after the close. A ticket that is in
    /// already, closed, or empty is skipped. Refused once the fill has
    /// started, or before the book is at its full size.
    pub fn reveal_orders(
        ctx: Context<RevealOrders>,
        levels: Vec<u64>,
        secrets: Vec<[u8; 32]>,
    ) -> Result<()> {
        instructions::handle_reveal_orders(ctx, levels, secrets)
    }

    /// Fills the revealed orders from 0 upward, every new lamport split
    /// equally between the orders still active (`fill.rs`). Anyone can send
    /// it once every order is revealed, or once `REVEAL_DEADLINE` has passed
    /// since the close, with the orders revealed by then. Needs the token's
    /// pool record, whose floor gives the curve. Stops after `max_orders`
    /// orders have stopped, keeping its place, so a large sale fills over
    /// several calls; the last one sets the total `dlmm_launch` buys with.
    pub fn fill_orders(ctx: Context<FillSale>, max_orders: u32) -> Result<()> {
        instructions::handle_fill_orders(ctx, max_orders)
    }

    /// Pays a refund that waited in a ticket because the depositor's wallet
    /// couldn't take it at the payout, once it can: a plain wallet that ends
    /// at or above its rent minimum. The ticket closes, refunding its rent to
    /// Bench's payer. Anyone can send it.
    pub fn claim_refund(ctx: Context<ClaimRefund>) -> Result<()> {
        instructions::handle_claim_refund(ctx)
    }

    /// Pays the tokens that wait in a ticket, because the depositor's token
    /// account couldn't take them at the payout, into a token account of the
    /// mint the depositor holds with no delegate and no close authority:
    /// their associated one for anyone who sends it, any other only with the
    /// depositor's signature. The ticket closes, refunding its rent to
    /// Bench's payer, unless a refund still waits in it. The last claim after
    /// the last payout closes the payout vault.
    pub fn claim_tokens(ctx: Context<ClaimTokens>) -> Result<()> {
        instructions::handle_claim_tokens(ctx)
    }

    /// Closes the fill book of a close that lapsed or was replaced by a newer
    /// one, and its orders account; their rent goes to Bench's payer. Anyone
    /// can send it. Refused for the book of the token's current close.
    pub fn close_stale_fill_book(ctx: Context<CloseStaleFillBook>) -> Result<()> {
        instructions::handle_close_stale_fill_book(ctx)
    }

    /// The owner's pull (`docs/creator-withdrawal-model.md`, Requirement 2,
    /// Pull and restart, Pull without warning; `docs/dlmm-pro.md`, section 2,
    /// item 4). One instruction, top-level only, signed by the owner's
    /// wallet, not in a durable-nonce transaction; the secp256r1 instruction
    /// directly before must be an approval of exactly this pull by one of the
    /// owner's registered passkeys, made on Bench's site, current and unused.
    /// Then: claims the position's fees and splits them 50/50 with Bench,
    /// takes everything out of the position, sells a little of it into a buy
    /// order of its own at the floor so that the price ends exactly there,
    /// takes the order back, puts the unsold tokens back, and pays the owner.
    /// Nothing is left owed for a later instruction. A payout the owner's
    /// wallet can't take (it isn't a plain wallet any more, or would stay
    /// below its rent minimum) waits in the token's SOL vault. A position
    /// that holds less SOL than twice the order keeps it for the next pull;
    /// the fees are paid all the same. No signature of Bench's is needed:
    /// `payer` is whoever pays the fee.
    pub fn dlmm_withdraw_all(ctx: Context<DlmmWithdrawAll>, approval: PasskeyApproval) -> Result<()> {
        instructions::handle_dlmm_withdraw_all(ctx, approval)
    }

    /// The owner claims their token's trading fees
    /// (`docs/creator-withdrawal-model.md`, Requirement 5; `docs/dlmm-pro.md`,
    /// section 2, item 3). Signed by the owner's wallet, with no passkey;
    /// `payer` is whoever pays the fee. Claims the position's fees without
    /// touching its liquidity and splits them 50/50 with Bench, as the pull
    /// does. The owner gets their half and everything else of theirs that
    /// waits in the token's SOL vault: their half of fees Bench collected,
    /// and a pull's payout that waited. Refused, with nothing moved, if
    /// there is nothing to pay the owner, if their wallet isn't a plain
    /// wallet any more, or if it would end up below its rent minimum.
    pub fn dlmm_claim_fees(ctx: Context<DlmmClaimFees>) -> Result<()> {
        instructions::handle_dlmm_claim_fees(ctx)
    }

    /// Bench's half of a token's trading fees, without the owner (Requirement
    /// 5; Fees). Anyone can send it; Bench's backend does. Claims the
    /// position's fees without touching its liquidity: Bench's half goes to
    /// `["bench_fees"]`, and the owner's half stays in the token's SOL vault
    /// for their next claim or pull. Refused if it would bring Bench nothing.
    pub fn dlmm_collect_fees(ctx: Context<DlmmCollectFees>) -> Result<()> {
        instructions::handle_dlmm_collect_fees(ctx)
    }
}
