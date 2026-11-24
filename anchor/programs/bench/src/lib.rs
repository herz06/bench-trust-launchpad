//! Bench's on-chain program.
//!
//! Build step 2: the global settings and the owners' pull keys, the passkeys
//! that approve a pull (`docs/connections-and-approvals.md`, Wallet authority).
//! Build step 3: token creation, which opens the owner's trusted sale
//! (`docs/creator-withdrawal-model.md`, Token creation). Build step 4: the
//! trusted sale's deposits and withdrawals (Connections; Presale and launch).
//! Build step 5: the close, the launch and the payout (Closing the trusted
//! sale). Build step 6: the pull, `reseed` and Bench's share of the fees (Pull
//! and restart; Pull without warning; Fees). Build step 7: the fee claims
//! outside a pull (Requirement 5; Fees). Build step 11: Meteora DLMM Pro
//! beside DAMM v2 (`docs/dlmm-pro.md`). Its first part is here: the settings
//! say which AMM new launches go to and each launch record which AMM its
//! token is on (`AMM_DAMM_V2`, `AMM_DLMM_PRO`), and the instructions below
//! that touch a pool are DAMM v2's: they run only for DAMM v2.
//!
//! - `claim_fees` (the owner): the position's fees, without touching the
//!   liquidity. Bench's half goes to Bench; the owner gets theirs, and
//!   everything else of theirs that waits in the token's SOL vault.
//! - `collect_fees` (anyone): Bench's half of the position's fees, without
//!   the owner. The owner's half waits in the token's SOL vault.
//! - `withdraw_all` (the owner, with their passkey): the pull. Fees, removal,
//!   price drop, restart and payout in one instruction.
//! - `reseed` (anyone): the restart of a pull whose price drop stopped above
//!   the pool's minimum price.
//! - `set_treasury` (admin) and `sweep_treasury` (anyone): Bench's share of
//!   the fees collects in a program account and is forwarded to the treasury.
//! - `set_damm_config`, `set_template`, `freeze_template` and `open_launches`
//!   (admin): the launch settings. Bench's dedicated DAMM v2 config; the
//!   template, which follows from the starting market cap; and two one-way
//!   switches: freezing the template, and opening launches for every token.
//! - `close_sale` (the owner): closes their trusted sale once launches are
//!   open. The amount freezes and `launch` may run; a close lapses if the
//!   token hasn't launched 7 days later, and the owner can close again one
//!   day after that.
//! - `launch` (anyone): launches a closed trusted sale in one instruction: the
//!   token's DAMM v2 pool through Bench's config with the program-owned,
//!   token-only position, the anchor lock, and the presale buy.
//! - `payout` (anyone): pays depositors their tokens after the launch, in
//!   batches; each paid ticket closes, refunding Bench's payer.
//! - `initialize_global` (the program's upgrade authority, who becomes the
//!   admin; `set_admin` and `accept_admin` hand it on in two steps) and
//!   `set_passkey_origin` (admin): Bench's site, which every passkey approval
//!   must come from. `set_bench_payer` (admin) names the payer `create_token`
//!   and deposits require, and `accept_bench_payer` (that payer) confirms it.
//!   `set_approval_signer` (admin): the key whose Ed25519 approvals deposits
//!   require.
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
//! - `register_pull_key`: the owner's first passkey. Needs the wallet's
//!   signature and a proof signed by the new passkey.
//! - `add_pull_key` / `remove_pull_key`: need the wallet's signature and an
//!   approval by one of the registered passkeys (adding also needs the new
//!   passkey's proof). At most 4 keys; the last one can't be removed.
//! - `start_pull_key_recovery`: every passkey lost. The wallet alone (plus the
//!   replacement's proof) sets a replacement that takes effect after 7 days;
//!   the old keys keep working until then, and a new start restarts the clock.
//! - `cancel_pull_key_recovery`: any registered passkey stops a pending
//!   recovery, without the wallet, so an owner who lost their X account can
//!   still stop a hostile one.
//!
//! Key changes never require Bench's signature: Bench pays fees and rent by
//! policy, but can't block them.
//!
//! Layout: this file holds the constants and the instructions' entry points
//! with their rules. Their bodies and accounts are in `instructions/`, the
//! program's own accounts in `state/`.

use anchor_lang::prelude::*;

pub mod approval;
mod error;
mod events;
mod fee_schedule;
mod instructions;
pub mod math;
pub mod passkey;
pub mod precompile;
#[cfg(test)]
mod properties;
mod state;
pub mod token_rules;

pub use approval::ED25519_PROGRAM_ID;
pub use error::BenchError;
pub use events::*;
pub use fee_schedule::*;
pub use instructions::*;
pub use passkey::{ClientData, PasskeyApproval, INSTRUCTIONS_SYSVAR_ID, SECP256R1_PROGRAM_ID};
pub use state::{
    DlmmPool, DlmmSettings, Global, LaunchRecord, PullKeys, SalePhase, Ticket, TokenNumber,
    TokenState,
};
pub use token_rules::WSOL_MINT;

declare_id!("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");

// CPI helpers for Meteora DAMM v2, generated from its IDL (`anchor/idls/cp_amm.json`).
declare_program!(cp_amm);
// Types, instruction data and account layouts of Meteora DLMM Pro, generated
// from its interface file (`anchor/idls/dlmm_pro.json`: the file of Meteora's
// SDK `@meteora-ag/dlmm-pro-sdk` 0.1.3, unchanged). The calls themselves are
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
/// Key-change actions, as signed in the approval's challenge.
#[constant]
pub const KEY_CHANGE_ADD: u8 = 1;
#[constant]
pub const KEY_CHANGE_REMOVE: u8 = 2;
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

/// Maximum number of pull keys per owner.
pub const MAX_PULL_KEYS: usize = 4;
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
/// Domain of a deposit approval (see `approval::approval_message`).
#[constant]
pub const APPROVAL_DOMAIN: &[u8] = b"bench-approval-v1";
/// A deposit approval's message: the domain (17), program id, wallet and
/// mint (32 each), and `expires_at` (8).
pub const APPROVAL_MESSAGE_LEN: usize = 121;

/// Seed of a launched token's record, followed by the mint.
#[constant]
pub const LAUNCH_SEED: &[u8] = b"launch";
/// Seed of the vault holding the depositors' tokens until they're paid out,
/// followed by the mint.
#[constant]
pub const PAYOUT_VAULT_SEED: &[u8] = b"payout_vault";
/// Seed of the mint of the position NFT (DAMM v2 creates it), followed by the
/// token's mint. A program address, so the position's address follows from the
/// token and the launch needs no extra keypair.
#[constant]
pub const POSITION_NFT_MINT_SEED: &[u8] = b"position_nft_mint";
/// Seed of the account that pays DAMM v2's rent during the launch, followed by
/// the mint. It holds lamports only inside `launch`.
#[constant]
pub const LAUNCH_PAYER_SEED: &[u8] = b"launch_payer";
/// Seed of the wrapped-SOL account the presale SOL passes through during the
/// launch, followed by the mint. It exists only inside `launch`.
#[constant]
pub const LAUNCH_WSOL_SEED: &[u8] = b"launch_wsol";
/// Seed of the PDA that is the pool creator authority of Bench's DAMM v2 config.
#[constant]
pub const DAMM_POOL_CREATOR_SEED: &[u8] = b"damm_pool_creator";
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
/// Seed of the wrapped-SOL account the SOL of a pull, a reseed or a fee claim
/// passes through, followed by the mint. It exists only inside those
/// instructions.
#[constant]
pub const PULL_WSOL_SEED: &[u8] = b"pull_wsol";
/// The price drop of a pull offers at most the vault's tokens divided by this:
/// half, so there is always something left to restart with.
#[constant]
pub const DROP_DIVISOR: u64 = 2;
/// `reseed`'s finishing sell offers at most the vault's tokens divided by this:
/// 0.1%, so nobody can call it early to sell vault tokens into outside liquidity.
#[constant]
pub const RESEED_DIVISOR: u64 = 1000;
/// A restart puts in all of the vault's tokens but this many base units (five
/// millionths of a token). DAMM v2 rounds up the tokens a liquidity needs,
/// today to exactly the vault, so a change in that rounding could otherwise
/// make every restart ask for more than the vault holds (decided 2026-11-13,
/// step 10). What stays goes in with the next restart.
#[constant]
pub const RESTART_MARGIN: u64 = 5;
/// Seed of the account Bench's share of the fees collects in, until
/// `sweep_treasury` forwards it. A System Program account without data.
#[constant]
pub const BENCH_FEES_SEED: &[u8] = b"bench_fees";
/// The AMM a token's pool is on (`LaunchRecord.amm`) and the one new launches
/// go to (`Global.launch_amm`): Meteora DAMM v2. Zero, so every account from
/// before those fields existed reads as DAMM v2.
#[constant]
pub const AMM_DAMM_V2: u8 = 0;
/// Meteora DLMM Pro (`docs/dlmm-pro.md`).
#[constant]
pub const AMM_DLMM_PRO: u8 = 1;
/// Seed of Bench's DLMM Pro settings: the DLMM Pro template.
#[constant]
pub const DLMM_SETTINGS_SEED: &[u8] = b"dlmm_settings";
/// Seed of a token's DLMM Pro record, followed by the mint: the pool's
/// accounts, its floor and its ticks, written by `dlmm_create_pool`.
#[constant]
pub const DLMM_POOL_SEED: &[u8] = b"dlmm_pool";
/// Seed of the token account that holds one base unit of the token in
/// `launch_payer`'s name while `dlmm_create_pool` has DLMM Pro create the
/// launch pool, followed by the mint. It exists only inside that instruction.
#[constant]
pub const LAUNCH_TOKENS_SEED: &[u8] = b"launch_tokens";
/// DLMM Pro's own seed of a launch pool's address, which the larger and then
/// the smaller of the pair's two mints follow (its SDK's `deriveLaunchPool`).
/// Not a seed of this program.
pub const DLMM_LAUNCH_POOL_SEED: &[u8] = b"l_pool";
/// Seed of the mint of a DLMM Pro position's NFT (DLMM Pro creates it),
/// followed by the token's mint. Not DAMM v2's `position_nft_mint`: a token
/// whose DLMM Pro pool exists can still launch on DAMM v2 if the settings
/// change before its second step, and must find that address free.
#[constant]
pub const DLMM_POSITION_NFT_MINT_SEED: &[u8] = b"dlmm_position_nft_mint";
/// Seed of the mint of the NFT of a pull's temporary buy order on DLMM Pro,
/// followed by the token's mint. The order exists only inside a pull, so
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
    /// payouts couldn't refund rent to. Refuses this program's own address.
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
    /// a connection's own wallet and one token). The admin can rotate it.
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
    /// it doesn't sign, and what kind of account it is isn't checked.
    pub fn presale_withdraw(ctx: Context<PresaleWithdraw>) -> Result<()> {
        instructions::handle_presale_withdraw(ctx)
    }

    /// Closes an empty ticket whose last approval has expired, refunding its
    /// rent to Bench's payer. Anyone can send it; Bench's backend does.
    pub fn close_ticket(ctx: Context<CloseTicket>) -> Result<()> {
        instructions::handle_close_ticket(ctx)
    }

    /// Sets Bench's dedicated DAMM v2 config: a dynamic config of DAMM v2 whose
    /// pool creator authority is this program's PDA `["damm_pool_creator"]`.
    pub fn set_damm_config(ctx: Context<SetDammConfig>) -> Result<()> {
        instructions::handle_set_damm_config(ctx)
    }

    /// Sets the template: the starting market cap M0 (lamports) and the two
    /// numbers that follow from it, which the program checks: the starting
    /// price `sqrt_min_price` and the fee scheduler's step. It computes the
    /// launch liquidity itself. Refused once the template is frozen.
    pub fn set_template(
        ctx: Context<ChangeLaunchSettings>,
        starting_market_cap: u64,
        sqrt_min_price: u128,
        fee_sqrt_price_step_bps: u32,
    ) -> Result<()> {
        instructions::handle_set_template(
            ctx,
            starting_market_cap,
            sqrt_min_price,
            fee_sqrt_price_step_bps,
        )
    }

    /// Freezes the template for good.
    pub fn freeze_template(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
        instructions::handle_freeze_template(ctx)
    }

    /// Opens launches for every token, once and for good: from then on owners
    /// can close their trusted sales. No instruction turns it off again. Needs
    /// the DAMM v2 config, the template and the treasury to be set.
    pub fn open_launches(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
        instructions::handle_open_launches(ctx)
    }

    /// The owner closes their trusted sale: the amount freezes, and `launch`
    /// may run. Needs launches open, an open sale holding more than 0 SOL, and
    /// a registered pull key; not within a day of a lapse that reopened the
    /// sale. Only the owner signs.
    pub fn close_sale(ctx: Context<CloseSale>) -> Result<()> {
        instructions::handle_close_sale(ctx)
    }

    /// Pays depositors their tokens after the launch, for anyone who pays the
    /// fee. Remaining accounts are pairs: a ticket and the associated token
    /// account of the ticket's depositor. Each gets `floor(deposit * tokens_bought /
    /// presale_total)`; the ticket closes, refunding its rent to Bench's payer.
    pub fn payout<'info>(ctx: Context<'info, Payout<'info>>) -> Result<()> {
        instructions::handle_payout(ctx)
    }

    /// Launches a closed trusted sale, for anyone who pays the fee: creates the
    /// token's DAMM v2 pool through Bench's config with the program-owned,
    /// token-only position holding the full supply, locks its anchor slice for
    /// good, and buys with the whole presale, all in this one instruction.
    /// The tokens bought wait in the payout vault for `payout`.
    /// `rent_budget` is what the payer lends for DAMM v2's new accounts; the
    /// unused part comes back at the end.
    pub fn launch(ctx: Context<LaunchToken>, rent_budget: u64) -> Result<()> {
        instructions::handle_launch(ctx, rent_budget)
    }

    /// Registers the owner's first pull key. The secp256r1 instruction directly
    /// before must be the new passkey's proof: a WebAuthn assertion by that key
    /// over `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`.
    pub fn register_pull_key(
        ctx: Context<RegisterPullKey>,
        key: [u8; PASSKEY_LEN],
        proof: PasskeyApproval,
    ) -> Result<()> {
        instructions::handle_register_pull_key(ctx, key, proof)
    }

    /// Adds a pull key. The two secp256r1 instructions directly before are an
    /// approval by a registered key (action `KEY_CHANGE_ADD`), then the new
    /// key's proof.
    pub fn add_pull_key(
        ctx: Context<ChangePullKeys>,
        new_key: [u8; PASSKEY_LEN],
        approval: PasskeyApproval,
        proof: PasskeyApproval,
    ) -> Result<()> {
        instructions::handle_add_pull_key(ctx, new_key, approval, proof)
    }

    /// Removes a pull key. The secp256r1 instruction directly before is an
    /// approval by a registered key (any of them, the removed one included).
    pub fn remove_pull_key(
        ctx: Context<ChangePullKeys>,
        key: [u8; PASSKEY_LEN],
        approval: PasskeyApproval,
    ) -> Result<()> {
        instructions::handle_remove_pull_key(ctx, key, approval)
    }

    /// Every passkey lost: sets a replacement with the wallet alone. It takes
    /// effect `RECOVERY_DELAY` (7 days) later; the old keys keep working until
    /// then, and any of them can cancel it. A new start replaces a pending one
    /// and restarts the clock. The secp256r1 instruction directly before is the
    /// replacement's proof.
    pub fn start_pull_key_recovery(
        ctx: Context<ChangePullKeys>,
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

    /// The owner's pull (`docs/creator-withdrawal-model.md`, Requirements 2,
    /// Pull and restart, Pull without warning). One instruction, top-level
    /// only, signed by the owner's wallet; the secp256r1 instruction directly
    /// before must be an approval of exactly this pull by one of the owner's
    /// registered passkeys, made on Bench's site, current and unused. Then:
    /// claims the position's fees and splits them 50/50 with Bench, removes
    /// all unlocked liquidity, sells at most half the vault's tokens down to
    /// the pool's minimum price, pays every lamport to the owner, and, if the
    /// price reached the minimum, restarts the position with the vault's
    /// remaining tokens. If it didn't, the restart stays owed to `reseed`, and
    /// no further pull runs until then. No signature of Bench's is needed:
    /// `payer` is whoever pays the fee.
    pub fn withdraw_all(ctx: Context<WithdrawAll>, approval: PasskeyApproval) -> Result<()> {
        instructions::handle_withdraw_all(ctx, approval)
    }

    /// Finishes the restart a pull couldn't (Pull and restart, item 4). Anyone
    /// can send it. It sells at most 0.1% of the vault's tokens to land exactly
    /// on the pool's minimum price, and fails unless that is enough; then it
    /// adds the vault's remaining tokens to the owner's position. The SOL from
    /// that sell is the owner's and waits in the token's SOL vault for their
    /// next claim or pull.
    pub fn reseed(ctx: Context<Reseed>) -> Result<()> {
        instructions::handle_reseed(ctx)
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

    /// The owner claims their token's trading fees
    /// (`docs/creator-withdrawal-model.md`, Requirement 5). Signed by the
    /// owner's wallet, with no passkey; `payer` is whoever pays the fee.
    /// Claims the position's fees without touching its liquidity and splits
    /// them 50/50 with Bench, as the pull does. The owner gets their half and
    /// everything else of theirs that waits in the token's SOL vault: their
    /// half of fees Bench collected, what a `reseed` sold, a pull's payout
    /// that waited. Refused, with nothing moved, if there is nothing to pay
    /// the owner or their wallet would end up below its rent minimum.
    pub fn claim_fees(ctx: Context<ClaimFees>) -> Result<()> {
        instructions::handle_claim_fees(ctx)
    }

    /// Bench's half of a token's trading fees, without the owner (Requirement
    /// 5; Fees). Anyone can send it; Bench's backend does. Claims the
    /// position's fees without touching its liquidity: Bench's half goes to
    /// `["bench_fees"]`, and the owner's half stays in the token's SOL vault
    /// for their next claim or pull. Refused if it would bring Bench nothing.
    pub fn collect_fees(ctx: Context<CollectFees>) -> Result<()> {
        instructions::handle_collect_fees(ctx)
    }

    /// Sets which AMM new launches go to: `AMM_DAMM_V2` or `AMM_DLMM_PRO`
    /// (`docs/dlmm-pro.md`, section 2, item 1). Admin only. DLMM Pro only
    /// once its template is set for the current starting market cap. Tokens
    /// already live stay on the AMM their launch record names.
    pub fn set_launch_amm(ctx: Context<SetLaunchAmm>, launch_amm: u8) -> Result<()> {
        instructions::handle_set_launch_amm(ctx, launch_amm)
    }

    /// Sets the DLMM Pro template for the starting market cap in the global
    /// settings: the tick spacing, the floor tick, the fee step and the size
    /// of the pull's temporary buy order. Admin only; refused once the
    /// template is frozen. The program checks the four values and works out
    /// the rest (the floor's price, the top tick, the access rule's target,
    /// the pull's sale) with DLMM Pro's own price formula.
    pub fn set_dlmm_template(
        ctx: Context<SetDlmmTemplate>,
        tick_spacing: u16,
        floor_tick: i32,
        fee_sqrt_price_step_bps: u32,
        order_lamports: u64,
    ) -> Result<()> {
        instructions::handle_set_dlmm_template(
            ctx,
            tick_spacing,
            floor_tick,
            fee_sqrt_price_step_bps,
            order_lamports,
        )
    }

    /// The first step of a launch on DLMM Pro (`docs/dlmm-pro.md`, section 2,
    /// item 2). Anyone can send it, for a sale its owner has closed, while
    /// new launches go to DLMM Pro. Creates the token's launch pool, with
    /// parameters the program builds itself, closed to everyone but the token
    /// state, and the program's empty position from the floor to the top;
    /// reads both back and records them. DLMM Pro creates a launch pool only
    /// for a payer who holds both tokens: one base unit of the supply and one
    /// lamport of wrapped SOL are shown to it and taken back inside the
    /// instruction. `rent_budget` is what the fee payer lends for DLMM Pro's
    /// accounts; the unused part comes back before the instruction ends.
    /// Runs once per token.
    pub fn dlmm_create_pool(ctx: Context<DlmmCreatePool>, rent_budget: u64) -> Result<()> {
        instructions::handle_dlmm_create_pool(ctx, rent_budget)
    }

    /// The second step of a launch on DLMM Pro. Anyone can send it once the
    /// token's pool exists. Puts the whole supply into the program's
    /// position, tokens only, and buys with the whole trusted sale into the
    /// payout vault, in this one instruction; writes the launch record and
    /// sets the token live. `payout` then pays the depositors, as after a
    /// DAMM v2 launch.
    pub fn dlmm_launch(ctx: Context<DlmmLaunch>) -> Result<()> {
        instructions::handle_dlmm_launch(ctx)
    }

    /// The pull of a token on DLMM Pro (`docs/dlmm-pro.md`, section 2, item
    /// 4). As `withdraw_all`: signed by the owner, directly after the
    /// secp256r1 instruction that carries their passkey's approval of exactly
    /// this pull, at the top level of the transaction. Claims the fees, takes
    /// everything out of the position, sells a little of it into a buy order
    /// of its own at the floor so that the price ends exactly there, takes
    /// the order back, puts the unsold tokens back, and pays the owner. No
    /// restart is ever left owed. A position that holds less SOL than twice
    /// the order keeps it for the next pull; the fees are paid all the same.
    pub fn dlmm_withdraw_all(ctx: Context<DlmmWithdrawAll>, approval: PasskeyApproval) -> Result<()> {
        instructions::handle_dlmm_withdraw_all(ctx, approval)
    }

    /// The owner's fee claim on DLMM Pro: `claim_fees` for a token there,
    /// with the same split and the same payout of everything that waits for
    /// them in the token's SOL vault.
    pub fn dlmm_claim_fees(ctx: Context<DlmmClaimFees>) -> Result<()> {
        instructions::handle_dlmm_claim_fees(ctx)
    }

    /// Bench's fee collection on DLMM Pro: `collect_fees` for a token there.
    /// Anyone can send it; Bench's half goes to `bench_fees`, the owner's
    /// half waits in the token's SOL vault.
    pub fn dlmm_collect_fees(ctx: Context<DlmmCollectFees>) -> Result<()> {
        instructions::handle_dlmm_collect_fees(ctx)
    }
}
