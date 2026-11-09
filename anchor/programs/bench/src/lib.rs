//! Bench's on-chain program.
//!
//! Build step 2: the global settings and the owners' pull keys, the passkeys
//! that approve a pull (`docs/connections-and-approvals.md`, Wallet authority).
//! Build step 3: token creation, which opens the owner's trusted sale
//! (`docs/creator-withdrawal-model.md`, Token creation). Build step 4: the
//! trusted sale's deposits and withdrawals (Connections; Presale and launch).
//! Build step 5: the close, the launch and the payout (Closing the trusted
//! sale). Later steps add the pull and fees.
//!
//! - `launch` (anyone): launches a closed trusted sale in one instruction: the
//!   token's DAMM v2 pool through Bench's config with the program-owned,
//!   token-only position, the anchor lock, and the presale buy (`launch.rs`).
//! - `initialize_global` (the program's upgrade authority) and
//!   `set_passkey_origin` (admin): Bench's site, which every passkey approval
//!   must come from. `set_bench_payer` (admin): the payer `create_token` and
//!   deposits require. `set_approval_signer` (admin): the key whose Ed25519
//!   approvals deposits require.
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

use anchor_lang::prelude::*;
use anchor_lang::solana_program::bpf_loader_upgradeable;
use anchor_lang::system_program;
use anchor_lang::AccountsClose;
use anchor_spl::metadata::{
    create_metadata_accounts_v3, mpl_token_metadata::types::DataV2, CreateMetadataAccountsV3,
    Metadata,
};
use anchor_spl::token::{
    self, spl_token::instruction::AuthorityType, Mint, MintTo, SetAuthority, Token, TokenAccount,
};

pub mod approval;
pub mod close;
mod error;
mod events;
pub mod launch;
pub mod math;
pub mod passkey;
pub mod payout;
pub mod settings;
mod state;
pub mod token_rules;

pub use approval::ED25519_PROGRAM_ID;
pub use close::*;
pub use error::BenchError;
pub use events::*;
pub use launch::*;
pub use passkey::{ClientData, PasskeyApproval, INSTRUCTIONS_SYSVAR_ID, SECP256R1_PROGRAM_ID};
pub use payout::*;
pub use settings::*;
pub use state::{Global, LaunchRecord, PullKeys, SalePhase, Ticket, TokenNumber, TokenState};
pub use token_rules::WSOL_MINT;

use approval::{approval_signature_before, check_approval_message, check_deposit_approval_expiry};
use passkey::{
    check_expiry, key_change_challenge, passkey_signature_before, pull_key_challenge,
    require_top_level, verify_webauthn,
};
use token_rules::{
    is_metadata_uri, is_valid_token_number, is_wallet_key, sorts_before_wsol, token_name,
    token_symbol,
};

declare_id!("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");

// CPI helpers for Meteora DAMM v2, generated from its IDL (`anchor/idls/cp_amm.json`).
declare_program!(cp_amm);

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
/// The launch may leave at most this many lamports of the presale unused.
#[constant]
pub const PRESALE_DUST_LAMPORTS: u64 = 10;

#[program]
pub mod bench {
    use super::*;

    /// Creates the global settings. Only the program's upgrade authority can,
    /// so nobody can initialize a freshly deployed program first.
    pub fn initialize_global(ctx: Context<InitializeGlobal>, passkey_origin: Vec<u8>) -> Result<()> {
        let global = &mut ctx.accounts.global;
        global.admin = ctx.accounts.authority.key();
        global.set_origin(&passkey_origin)?;
        global.bump = ctx.bumps.global;
        global.bench_payer = Pubkey::default();
        global.approval_signer = Pubkey::default();
        global.launches_open = false;
        global.template_frozen = false;
        global.damm_config = Pubkey::default();
        global.starting_market_cap = 0;
        global.sqrt_min_price = 0;
        global.launch_liquidity = 0;
        global.fee_sqrt_price_step_bps = 0;
        global.reserved = [0u8; 114];
        emit!(PasskeyOriginSet { origin: passkey_origin });
        Ok(())
    }

    /// Changes the origin passkey approvals must come from.
    pub fn set_passkey_origin(ctx: Context<SetPasskeyOrigin>, passkey_origin: Vec<u8>) -> Result<()> {
        ctx.accounts.global.set_origin(&passkey_origin)?;
        emit!(PasskeyOriginSet { origin: passkey_origin });
        Ok(())
    }

    /// Sets Bench's payer, the signer `create_token` requires (so a token
    /// can't appear any other way). The admin can rotate it.
    pub fn set_bench_payer(ctx: Context<SetBenchPayer>, bench_payer: Pubkey) -> Result<()> {
        require!(bench_payer != Pubkey::default(), BenchError::InvalidBenchPayer);
        ctx.accounts.global.bench_payer = bench_payer;
        emit!(BenchPayerSet { bench_payer });
        Ok(())
    }

    /// Sets the approval signer: the key whose Ed25519 approvals
    /// `presale_deposit` requires (Bench's backend signs one per deposit, for
    /// a connection's own wallet and one token). The admin can rotate it.
    pub fn set_approval_signer(
        ctx: Context<SetApprovalSigner>,
        approval_signer: Pubkey,
    ) -> Result<()> {
        require!(
            approval_signer != Pubkey::default(),
            BenchError::InvalidApprovalSigner
        );
        ctx.accounts.global.approval_signer = approval_signer;
        emit!(ApprovalSignerSet { approval_signer });
        Ok(())
    }

    /// Creates a member's token and opens their trusted sale, in one
    /// transaction signed only by Bench's payer and the new mint; the owner's
    /// wallet is an argument, not a signer. The program builds the name
    /// `TT <number>` and symbol `TT<number>` itself, and accepts only a
    /// permanent Arweave link to the token's metadata JSON.
    pub fn create_token(ctx: Context<CreateToken>, number: u32, uri: String) -> Result<()> {
        require!(is_valid_token_number(number), BenchError::InvalidTokenNumber);
        require!(is_metadata_uri(uri.as_bytes()), BenchError::InvalidMetadataUri);

        let owner = ctx.accounts.owner.key();
        let mint = ctx.accounts.mint.key();
        let state_bump = [ctx.bumps.token_state];
        let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
        let signer: &[&[&[u8]]] = &[state_seeds];

        // Metadata nobody can change, Bench included: no creators, no
        // collection, no royalties; the token state is its update authority.
        create_metadata_accounts_v3(
            CpiContext::new_with_signer(
                ctx.accounts.token_metadata_program.key(),
                CreateMetadataAccountsV3 {
                    metadata: ctx.accounts.metadata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    mint_authority: ctx.accounts.token_state.to_account_info(),
                    payer: ctx.accounts.bench_payer.to_account_info(),
                    update_authority: ctx.accounts.token_state.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    rent: ctx.accounts.rent.to_account_info(),
                },
                signer,
            ),
            DataV2 {
                name: token_name(number),
                symbol: token_symbol(number),
                uri,
                seller_fee_basis_points: 0,
                creators: None,
                collection: None,
                uses: None,
            },
            false,
            true,
            None,
        )?;

        // The full supply into the program's vault; then nobody can mint again.
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.token_vault.to_account_info(),
                    authority: ctx.accounts.token_state.to_account_info(),
                },
                signer,
            ),
            TOTAL_SUPPLY,
        )?;
        token::set_authority(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                SetAuthority {
                    current_authority: ctx.accounts.token_state.to_account_info(),
                    account_or_mint: ctx.accounts.mint.to_account_info(),
                },
                signer,
            ),
            AuthorityType::MintTokens,
            None,
        )?;

        // The trusted sale's SOL vault exists from now on: topped up to the
        // rent-exempt minimum (it may already hold lamports someone sent).
        let missing = Rent::get()?
            .minimum_balance(0)
            .saturating_sub(ctx.accounts.sale_vault.lamports());
        if missing > 0 {
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.key(),
                    system_program::Transfer {
                        from: ctx.accounts.bench_payer.to_account_info(),
                        to: ctx.accounts.sale_vault.to_account_info(),
                    },
                ),
                missing,
            )?;
        }

        let token_state = &mut ctx.accounts.token_state;
        token_state.owner = owner;
        token_state.mint = mint;
        token_state.number = number;
        token_state.phase = SalePhase::Open;
        token_state.created_at = Clock::get()?.unix_timestamp;
        token_state.bump = ctx.bumps.token_state;
        token_state.token_vault_bump = ctx.bumps.token_vault;
        token_state.sale_vault_bump = ctx.bumps.sale_vault;
        token_state.presale_total = 0;
        token_state.depositors = 0;
        token_state.closed_at = 0;
        token_state.reserved = [0u8; 44];

        let token_number = &mut ctx.accounts.token_number;
        token_number.mint = mint;
        token_number.bump = ctx.bumps.token_number;

        emit!(TokenCreated { mint, owner, number });
        Ok(())
    }

    /// A connection deposits `amount` lamports into an open trusted sale
    /// (`docs/creator-withdrawal-model.md`, Connections and Presale and
    /// launch). The Ed25519 instruction directly before must be a Bench
    /// approval for exactly this wallet and this token, current, and newer
    /// than the last one the depositor's ticket used. The depositor and Bench's
    /// payer sign; the payer pays the fee and the ticket's rent.
    pub fn presale_deposit(ctx: Context<PresaleDeposit>, amount: u64) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        // Only as a top-level instruction, so the one before it is the approval.
        require_top_level(&instructions)?;
        // The approval directly before: one Ed25519 signature, all inside it.
        let (signer, message) = approval_signature_before(&instructions)?;
        // Signed with Bench's approval key.
        let global = &ctx.accounts.global;
        require!(global.has_approval_signer(), BenchError::ApprovalSignerNotSet);
        require!(
            signer == global.approval_signer,
            BenchError::WrongApprovalSigner
        );
        // For this program, this wallet and this token; current, short-lived,
        // and newer than the last approval the ticket used.
        let depositor = ctx.accounts.depositor.key();
        let mint = ctx.accounts.token_state.mint;
        let expires_at = check_approval_message(&message, &depositor, &mint)?;
        let now = Clock::get()?.unix_timestamp;
        check_deposit_approval_expiry(expires_at, now)?;
        let ticket = &mut ctx.accounts.ticket;
        if ticket.depositor == Pubkey::default() {
            // A new ticket (its first deposit, or the first since it closed).
            ticket.depositor = depositor;
            ticket.mint = mint;
            ticket.amount = 0;
            ticket.last_approval_expires_at = 0;
            ticket.bump = ctx.bumps.ticket;
            ticket.reserved = [0u8; 32];
        } else {
            require!(
                ticket.depositor == depositor && ticket.mint == mint,
                BenchError::WrongTicket
            );
        }
        require!(
            expires_at > ticket.last_approval_expires_at,
            BenchError::ApprovalAlreadyUsed
        );
        // An open sale (a lapsed close counts as open again), not the owner's
        // own, and at least the technical minimum.
        let state = &mut ctx.accounts.token_state;
        if state.settle_lapse(now) {
            emit!(SaleReopened { mint });
        }
        require!(state.phase == SalePhase::Open, BenchError::SaleNotOpen);
        require!(depositor != state.owner, BenchError::OwnerCantDeposit);
        require!(amount >= MIN_DEPOSIT_LAMPORTS, BenchError::DepositTooSmall);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.depositor.to_account_info(),
                    to: ctx.accounts.sale_vault.to_account_info(),
                },
            ),
            amount,
        )?;

        if ticket.amount == 0 {
            state.depositors = state.depositors.checked_add(1).ok_or(BenchError::Overflow)?;
        }
        ticket.amount = ticket.amount.checked_add(amount).ok_or(BenchError::Overflow)?;
        ticket.last_approval_expires_at = expires_at;
        state.presale_total = state
            .presale_total
            .checked_add(amount)
            .ok_or(BenchError::Overflow)?;
        emit!(Deposited {
            mint,
            depositor,
            amount,
            ticket_amount: ticket.amount,
            presale_total: state.presale_total,
        });
        Ok(())
    }

    /// The depositor takes their whole deposit back while the sale is open.
    /// The ticket closes (refunding its rent to Bench's payer) only if its last
    /// approval has expired; otherwise it stays, empty, so that approval can't
    /// be used again, and `close_ticket` closes it later. A new deposit reuses
    /// it with a fresh approval, with no waiting.
    pub fn presale_withdraw(ctx: Context<PresaleWithdraw>) -> Result<()> {
        let amount = ctx.accounts.ticket.amount;
        require!(amount > 0, BenchError::EmptyTicket);
        let now = Clock::get()?.unix_timestamp;
        let state = &mut ctx.accounts.token_state;
        let mint = state.mint;
        // A lapsed close counts as open again.
        if state.settle_lapse(now) {
            emit!(SaleReopened { mint });
        }
        require!(state.phase == SalePhase::Open, BenchError::SaleNotOpen);
        let vault_bump = [state.sale_vault_bump];
        let vault_seeds: &[&[u8]] = &[SALE_VAULT_SEED, mint.as_ref(), &vault_bump];

        // Only the deposit: the vault keeps its rent and anything sent to it directly.
        system_program::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.sale_vault.to_account_info(),
                    to: ctx.accounts.depositor.to_account_info(),
                },
                &[vault_seeds],
            ),
            amount,
        )?;

        state.presale_total = state
            .presale_total
            .checked_sub(amount)
            .ok_or(BenchError::Overflow)?;
        state.depositors = state.depositors.checked_sub(1).ok_or(BenchError::Overflow)?;
        let presale_total = state.presale_total;
        let depositor = ctx.accounts.depositor.key();
        let ticket = &mut ctx.accounts.ticket;
        ticket.amount = 0;
        let ticket_closed = now > ticket.last_approval_expires_at;
        if ticket_closed {
            ctx.accounts
                .ticket
                .close(ctx.accounts.bench_payer.to_account_info())?;
        }
        emit!(Withdrawn {
            mint,
            depositor,
            amount,
            presale_total,
            ticket_closed,
        });
        Ok(())
    }

    /// Closes an empty ticket whose last approval has expired, refunding its
    /// rent to Bench's payer. Anyone can send it; Bench's backend does.
    pub fn close_ticket(ctx: Context<CloseTicket>) -> Result<()> {
        let ticket = &ctx.accounts.ticket;
        require!(ticket.amount == 0, BenchError::TicketNotEmpty);
        require!(
            Clock::get()?.unix_timestamp > ticket.last_approval_expires_at,
            BenchError::TicketApprovalLive
        );
        emit!(TicketClosed {
            mint: ticket.mint,
            depositor: ticket.depositor,
        });
        Ok(())
    }

    /// Sets Bench's dedicated DAMM v2 config: an account of DAMM v2 whose pool
    /// creator authority is this program's PDA `["damm_pool_creator"]`.
    pub fn set_damm_config(ctx: Context<SetDammConfig>) -> Result<()> {
        settings::handle_set_damm_config(ctx)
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
        settings::handle_set_template(
            ctx,
            starting_market_cap,
            sqrt_min_price,
            fee_sqrt_price_step_bps,
        )
    }

    /// Freezes the template for good.
    pub fn freeze_template(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
        settings::handle_freeze_template(ctx)
    }

    /// Opens launches for every token, once and for good: from then on owners
    /// can close their trusted sales. No instruction turns it off again.
    pub fn open_launches(ctx: Context<ChangeLaunchSettings>) -> Result<()> {
        settings::handle_open_launches(ctx)
    }

    /// The owner closes their trusted sale: the amount freezes, and `launch`
    /// may run. Needs launches open, an open sale holding more than 0 SOL, and
    /// a registered pull key. Only the owner signs.
    pub fn close_sale(ctx: Context<CloseSale>) -> Result<()> {
        close::handle_close_sale(ctx)
    }

    /// Pays depositors their tokens after the launch, for anyone who pays the
    /// fee. Remaining accounts are pairs: a ticket and a token account of the
    /// ticket's depositor. Each gets `floor(deposit * tokens_bought /
    /// presale_total)`; the ticket closes, refunding its rent to Bench's payer.
    pub fn payout<'info>(ctx: Context<'info, Payout<'info>>) -> Result<()> {
        payout::handle_payout(ctx)
    }

    /// Launches a closed trusted sale, for anyone who pays the fee: creates the
    /// token's DAMM v2 pool through Bench's config with the program-owned,
    /// token-only position holding the full supply, locks its anchor slice for
    /// good, and buys with the whole presale, all in this one instruction.
    /// The tokens bought wait in the payout vault for `payout`.
    /// `rent_budget` is what the payer lends for DAMM v2's new accounts; the
    /// unused part comes back at the end.
    pub fn launch(ctx: Context<LaunchToken>, rent_budget: u64) -> Result<()> {
        launch::handle_launch(ctx, rent_budget)
    }

    /// Registers the owner's first pull key. The secp256r1 instruction directly
    /// before must be the new passkey's proof: a WebAuthn assertion by that key
    /// over `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`.
    pub fn register_pull_key(
        ctx: Context<RegisterPullKey>,
        key: [u8; PASSKEY_LEN],
        proof: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let owner = ctx.accounts.owner.key();
        verify_new_key_proof(
            &instructions,
            1,
            &owner,
            &key,
            &proof,
            ctx.accounts.global.origin(),
            now,
        )?;

        let pull_keys = &mut ctx.accounts.pull_keys;
        pull_keys.owner = owner;
        pull_keys.keys = [[0u8; PASSKEY_LEN]; MAX_PULL_KEYS];
        pull_keys.keys[0] = key;
        pull_keys.key_count = 1;
        pull_keys.counter = 0;
        pull_keys.recovery_key = [0u8; PASSKEY_LEN];
        pull_keys.recovery_started_at = 0;
        pull_keys.bump = ctx.bumps.pull_keys;
        emit!(PullKeyRegistered { owner, key });
        Ok(())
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
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let origin = ctx.accounts.global.origin();
        let pull_keys = &mut ctx.accounts.pull_keys;
        settle(pull_keys, now);

        require!(!pull_keys.is_registered(&new_key), BenchError::PullKeyAlreadyRegistered);
        require!(
            usize::from(pull_keys.key_count) < MAX_PULL_KEYS,
            BenchError::TooManyPullKeys
        );
        verify_key_change_approval(&instructions, 2, pull_keys, KEY_CHANGE_ADD, &new_key, &approval, origin, now)?;
        verify_new_key_proof(&instructions, 1, &pull_keys.owner, &new_key, &proof, origin, now)?;

        pull_keys.add(new_key)?;
        pull_keys.bump_counter()?;
        emit!(PullKeyAdded {
            owner: pull_keys.owner,
            key: new_key,
            counter: pull_keys.counter,
        });
        Ok(())
    }

    /// Removes a pull key. The secp256r1 instruction directly before is an
    /// approval by a registered key (any of them, the removed one included).
    pub fn remove_pull_key(
        ctx: Context<ChangePullKeys>,
        key: [u8; PASSKEY_LEN],
        approval: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let origin = ctx.accounts.global.origin();
        let pull_keys = &mut ctx.accounts.pull_keys;
        settle(pull_keys, now);

        require!(pull_keys.is_registered(&key), BenchError::PullKeyNotRegistered);
        require!(pull_keys.key_count > 1, BenchError::LastPullKey);
        verify_key_change_approval(&instructions, 1, pull_keys, KEY_CHANGE_REMOVE, &key, &approval, origin, now)?;

        pull_keys.remove(&key)?;
        pull_keys.bump_counter()?;
        emit!(PullKeyRemoved {
            owner: pull_keys.owner,
            key,
            counter: pull_keys.counter,
        });
        Ok(())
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
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let origin = ctx.accounts.global.origin();
        let pull_keys = &mut ctx.accounts.pull_keys;
        settle(pull_keys, now);

        require!(!pull_keys.is_registered(&new_key), BenchError::PullKeyAlreadyRegistered);
        verify_new_key_proof(&instructions, 1, &pull_keys.owner, &new_key, &proof, origin, now)?;

        pull_keys.recovery_key = new_key;
        // 0 means "no recovery pending"; a real clock is never there.
        pull_keys.recovery_started_at = now.max(1);
        pull_keys.bump_counter()?;
        emit!(PullKeyRecoveryStarted {
            owner: pull_keys.owner,
            key: new_key,
            takes_effect_at: pull_keys.recovery_takes_effect_at(),
            counter: pull_keys.counter,
        });
        Ok(())
    }

    /// Cancels a pending recovery. The secp256r1 instruction directly before is
    /// an approval by a registered key (action `KEY_CHANGE_CANCEL_RECOVERY`,
    /// naming the pending recovery key). The owner's wallet doesn't sign.
    pub fn cancel_pull_key_recovery(
        ctx: Context<CancelPullKeyRecovery>,
        approval: PasskeyApproval,
    ) -> Result<()> {
        let instructions = ctx.accounts.instructions.to_account_info();
        require_top_level(&instructions)?;
        let now = Clock::get()?.unix_timestamp;
        let origin = ctx.accounts.global.origin();
        let pull_keys = &mut ctx.accounts.pull_keys;
        settle(pull_keys, now);

        require!(pull_keys.recovery_pending(), BenchError::NoRecoveryPending);
        let key = pull_keys.recovery_key;
        verify_key_change_approval(
            &instructions,
            1,
            pull_keys,
            KEY_CHANGE_CANCEL_RECOVERY,
            &key,
            &approval,
            origin,
            now,
        )?;

        pull_keys.recovery_key = [0u8; PASSKEY_LEN];
        pull_keys.recovery_started_at = 0;
        pull_keys.bump_counter()?;
        emit!(PullKeyRecoveryCancelled {
            owner: pull_keys.owner,
            key,
            counter: pull_keys.counter,
        });
        Ok(())
    }
}

/// Applies a matured recovery before the keys are used (see `PullKeys::settle`).
fn settle(pull_keys: &mut PullKeys, now: i64) {
    if let Some(key) = pull_keys.settle(now) {
        emit!(PullKeyRecoveryCompleted {
            owner: pull_keys.owner,
            key,
        });
    }
}

/// The new key's proof, `back` instructions before: a WebAuthn assertion by
/// exactly `key` over the pull-key challenge, current and made on `origin`.
fn verify_new_key_proof(
    instructions: &AccountInfo,
    back: usize,
    owner: &Pubkey,
    key: &[u8; PASSKEY_LEN],
    proof: &PasskeyApproval,
    origin: &[u8],
    now: i64,
) -> Result<()> {
    check_expiry(proof.expires_at, now)?;
    let (signer, message) = passkey_signature_before(instructions, back)?;
    require!(signer == *key, BenchError::WrongPasskey);
    let challenge = pull_key_challenge(&crate::ID, owner, key, proof.expires_at);
    verify_webauthn(&message, &challenge, &proof.client_data, origin)
}

/// A registered key's approval of one key change, `back` instructions before:
/// a WebAuthn assertion over the key-change challenge with the current counter.
#[allow(clippy::too_many_arguments)]
fn verify_key_change_approval(
    instructions: &AccountInfo,
    back: usize,
    pull_keys: &PullKeys,
    action: u8,
    key: &[u8; PASSKEY_LEN],
    approval: &PasskeyApproval,
    origin: &[u8],
    now: i64,
) -> Result<()> {
    check_expiry(approval.expires_at, now)?;
    let (signer, message) = passkey_signature_before(instructions, back)?;
    require!(pull_keys.is_registered(&signer), BenchError::UnknownPasskey);
    let challenge = key_change_challenge(
        &crate::ID,
        &pull_keys.owner,
        action,
        key,
        pull_keys.counter,
        approval.expires_at,
    );
    verify_webauthn(&message, &challenge, &approval.client_data, origin)
}

#[derive(Accounts)]
pub struct InitializeGlobal<'info> {
    /// The program's upgrade authority; pays the rent and becomes the admin.
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = Global::SPACE,
        seeds = [GLOBAL_SEED],
        bump
    )]
    pub global: Account<'info, Global>,
    /// This program's ProgramData account, which names its upgrade authority.
    #[account(
        seeds = [crate::ID.as_ref()],
        bump,
        seeds::program = bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ BenchError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetPasskeyOrigin<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

#[derive(Accounts)]
pub struct SetBenchPayer<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

#[derive(Accounts)]
#[instruction(number: u32)]
pub struct CreateToken<'info> {
    /// Bench's payer, the only signer besides the new mint: pays the rent,
    /// Metaplex's fee and the transaction fee.
    #[account(mut)]
    pub bench_payer: Signer<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet,
        constraint = global.bench_payer == bench_payer.key() @ BenchError::NotBenchPayer
    )]
    pub global: Box<Account<'info, Global>>,
    /// The owner's wallet (the member's Turnkey wallet), not a signer: Bench
    /// created it at sign-up and knows its address. It must be a wallet: a
    /// System Program account without data, not Bench's payer, and a key on the
    /// ed25519 curve, so never a program address such as another token's vault.
    /// CHECK: the constraints below.
    #[account(
        constraint = *owner.owner == system_program::ID @ BenchError::OwnerNotSystemOwned,
        constraint = owner.data_is_empty() @ BenchError::OwnerHasData,
        constraint = owner.key() != bench_payer.key() @ BenchError::OwnerIsBenchPayer,
        constraint = is_wallet_key(&owner.key()) @ BenchError::OwnerNotWalletKey
    )]
    pub owner: UncheckedAccount<'info>,
    /// One token per owner wallet. Mint authority until it's revoked here,
    /// the vault's authority and the metadata's update authority.
    #[account(
        init,
        payer = bench_payer,
        space = TokenState::SPACE,
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// One token per number.
    #[account(
        init,
        payer = bench_payer,
        space = TokenNumber::SPACE,
        seeds = [TOKEN_NUMBER_SEED, number.to_le_bytes().as_ref()],
        bump
    )]
    pub token_number: Box<Account<'info, TokenNumber>>,
    /// The new mint: a fresh keypair whose address sorts before wrapped SOL's.
    #[account(
        init,
        payer = bench_payer,
        mint::decimals = TOKEN_DECIMALS,
        mint::authority = token_state,
        mint::token_program = token_program,
        constraint = sorts_before_wsol(&mint.key()) @ BenchError::MintNotBeforeWsol
    )]
    pub mint: Box<Account<'info, Mint>>,
    /// The full supply, held by the program until launch.
    #[account(
        init,
        payer = bench_payer,
        seeds = [TOKEN_VAULT_SEED, mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The trusted sale's SOL: a System Program account without data.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, mint.key().as_ref()],
        bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The mint's Metaplex metadata account, created by the Token Metadata program.
    /// CHECK: address checked (Metaplex's PDA for the mint).
    #[account(
        mut,
        seeds = [METADATA_SEED, token_metadata_program.key().as_ref(), mint.key().as_ref()],
        bump,
        seeds::program = token_metadata_program.key()
    )]
    pub metadata: UncheckedAccount<'info>,
    pub token_metadata_program: Program<'info, Metadata>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct SetApprovalSigner<'info> {
    pub admin: Signer<'info>,
    #[account(
        mut,
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        has_one = admin @ BenchError::NotAdmin
    )]
    pub global: Account<'info, Global>,
}

#[derive(Accounts)]
pub struct PresaleDeposit<'info> {
    /// The depositing connection's wallet: pays the deposit, signs.
    #[account(mut)]
    pub depositor: Signer<'info>,
    /// Bench's payer: pays the fee and the ticket's rent (refunded when the
    /// ticket closes), and must sign, as for every deposit.
    #[account(mut)]
    pub bench_payer: Signer<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet,
        constraint = global.bench_payer == bench_payer.key() @ BenchError::NotBenchPayer
    )]
    pub global: Box<Account<'info, Global>>,
    /// The token's state, at its owner's PDA.
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// The trusted sale's SOL vault.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The depositor's ticket in this sale: created by their first deposit.
    #[account(
        init_if_needed,
        payer = bench_payer,
        space = Ticket::SPACE,
        seeds = [TICKET_SEED, token_state.mint.as_ref(), depositor.key().as_ref()],
        bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PresaleWithdraw<'info> {
    /// The depositor: gets their whole deposit back.
    #[account(mut)]
    pub depositor: Signer<'info>,
    /// Bench's payer: gets the ticket's rent back if it closes. Not a signer:
    /// Bench pays the fee by policy (its relay is the fee payer), but can't
    /// block a withdrawal; a depositor can send one without Bench, paying
    /// their own fee, so their SOL is never stuck.
    #[account(mut)]
    pub bench_payer: SystemAccount<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet,
        constraint = global.bench_payer == bench_payer.key() @ BenchError::NotBenchPayer
    )]
    pub global: Box<Account<'info, Global>>,
    #[account(
        mut,
        seeds = [TOKEN_STATE_SEED, token_state.owner.as_ref()],
        bump = token_state.bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, token_state.mint.as_ref()],
        bump = token_state.sale_vault_bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The depositor's own ticket in this sale (seeds bind it to both).
    #[account(
        mut,
        seeds = [TICKET_SEED, token_state.mint.as_ref(), depositor.key().as_ref()],
        bump = ticket.bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
    pub system_program: Program<'info, System>,
}

/// Permissionless: any fee payer may send it.
#[derive(Accounts)]
pub struct CloseTicket<'info> {
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet
    )]
    pub global: Box<Account<'info, Global>>,
    /// Bench's payer, which paid the ticket's rent and gets it back.
    #[account(mut, address = global.bench_payer @ BenchError::NotBenchPayer)]
    pub bench_payer: SystemAccount<'info>,
    #[account(
        mut,
        close = bench_payer,
        seeds = [TICKET_SEED, ticket.mint.as_ref(), ticket.depositor.as_ref()],
        bump = ticket.bump
    )]
    pub ticket: Box<Account<'info, Ticket>>,
}

#[derive(Accounts)]
pub struct RegisterPullKey<'info> {
    /// Pays the account's rent (Bench's payer in practice).
    #[account(mut)]
    pub payer: Signer<'info>,
    /// The owner's wallet (the member's Turnkey wallet).
    pub owner: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        init,
        payer = payer,
        space = PullKeys::SPACE,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// Accounts of the key changes the owner's wallet signs: adding and removing a
/// key, and starting a recovery.
#[derive(Accounts)]
pub struct ChangePullKeys<'info> {
    /// The owner's wallet.
    pub owner: Signer<'info>,
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump,
        has_one = owner @ BenchError::WrongOwner
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}

/// Cancelling needs only a registered passkey's approval, not the wallet.
#[derive(Accounts)]
pub struct CancelPullKeyRecovery<'info> {
    #[account(seeds = [GLOBAL_SEED], bump = global.bump)]
    pub global: Account<'info, Global>,
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, pull_keys.owner.as_ref()],
        bump = pull_keys.bump
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ BenchError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
}
