//! Devnet test harness for Bench's DAMM v2 launch and pull. NOT Bench's program.
//!
//! It exists so scripts can create pools through Bench's devnet dynamic config,
//! whose pool creator authority is this program's PDA `[b"damm_pool_creator"]`,
//! and so they can run the pull the way Bench's `withdraw_all` will:
//! - `launch_test`: create the pool through the config (signed by the PDA),
//!   swap the presale in and permanently lock the anchor slice, in one
//!   instruction.
//! - `register_pull_key` / `close_pull_keys`: register the owner's passkey
//!   (P-256 public key) as a pull key, with a proof signed by that passkey.
//! - `pull_test`: verify the owner's passkey approval on-chain (secp256r1
//!   precompile + WebAuthn), then claim fees, remove all liquidity, drop the
//!   price to `P_min`, restart token-only, unwrap and split the fees, in one
//!   instruction.
//!
//! The `owner` signer stands in for the member's wallet and for Bench's vault
//! and position PDAs. Only the spike payer may call it.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::program::invoke;
use anchor_lang::system_program;
use solana_instructions_sysvar as instructions_sysvar;
use solana_sha256_hasher::hashv;

declare_id!("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");

// CPI helpers generated from DAMM v2's IDL (idls/cp_amm.json, cp_amm 0.2.5).
declare_program!(cp_amm);

use cp_amm::types::{
    AddLiquidityParameters, BaseFeeParameters, InitializeCustomizablePoolParameters,
    PoolFeeParameters, SwapParameters2,
};

/// The spike's payer wallet: the only signer allowed to use this harness.
pub const TEST_ADMIN: Pubkey = pubkey!("HnbaK9jQPW4SJ5iHxAZ5fkLQ6ZvdCxWo6iVd6eam6eHN");
/// Bench's devnet DAMM v2 dynamic config (created by Meteora 2026-11-08).
pub const BENCH_DEVNET_CONFIG: Pubkey = pubkey!("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/// Stand-in for Bench's treasury: the spike's `bench` wallet.
pub const BENCH_TREASURY: Pubkey = pubkey!("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
/// Seed of the PDA that is the config's pool creator authority.
pub const POOL_CREATOR_SEED: &[u8] = b"damm_pool_creator";
/// Seed of the pull-keys PDA, per owner wallet.
pub const PULL_KEYS_SEED: &[u8] = b"pull_keys";

/// Solana's secp256r1 (P-256) signature-verification precompile (SIMD-0075).
pub const SECP256R1_PROGRAM_ID: Pubkey = pubkey!("Secp256r1SigVerify1111111111111111111111111");
/// The Instructions sysvar, read to find the precompile instruction.
pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");
/// Classic SPL Token program (the mint and WSOL both use it).
pub const SPL_TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

/// Domain tags of the two challenges a passkey signs.
pub const PULL_DOMAIN: &[u8] = b"bench-pull-v1";
pub const PULL_KEY_DOMAIN: &[u8] = b"bench-pullkey-v1";
/// Maximum number of pull keys per owner.
pub const MAX_PULL_KEYS: usize = 4;
/// An approval may be valid for at most this long (seconds).
pub const MAX_APPROVAL_LIFETIME: i64 = 300;
/// The site passkey approvals must come from: Bench's origin in the real
/// program (global settings); the spike's local page here.
pub const PASSKEY_ORIGIN: &[u8] = b"http://localhost:8787";
/// clientDataJSON as browsers serialize it (W3C WebAuthn, CollectedClientData):
/// `{"type":"webauthn.get","challenge":"<b64url>","origin":"<origin>","crossOrigin":false}`.
/// The program rebuilds it from these parts, so the browser only sends a
/// format code (see `ClientData`).
const CLIENT_DATA_PREFIX: &[u8] = b"{\"type\":\"webauthn.get\",\"challenge\":\"";
const CLIENT_DATA_ORIGIN: &[u8] = b"\",\"origin\":\"";
const CLIENT_DATA_STANDARD_TAIL: &[u8] = b"\",\"crossOrigin\":false";
/// Chrome adds this member about one time in five, to discourage template matching.
const CHROME_EXTRA_MEMBER: &[u8] = b",\"other_keys_can_be_added_here\":\"do not compare clientDataJSON against a template. See https://goo.gl/yabPex\"";
const CLIENT_DATA_END: &[u8] = b"}";
/// Authenticator data flags: user present, user verified.
const FLAG_USER_PRESENT: u8 = 0x01;
const FLAG_USER_VERIFIED: u8 = 0x04;
/// Authenticator data before the extensions: rpIdHash (32), flags (1), signCount (4).
const AUTHENTICATOR_DATA_MIN: usize = 37;

/// DAMM v2 activation type: timestamp.
const ACTIVATION_TIMESTAMP: u8 = 1;
/// DAMM v2 collect fee mode: fees in token B (SOL) only.
const COLLECT_FEE_ONLY_B: u8 = 1;
/// DAMM v2 swap modes.
const SWAP_EXACT_IN: u8 = 0;
const SWAP_PARTIAL_FILL: u8 = 1;
/// SPL Token `CloseAccount` instruction tag.
const TOKEN_CLOSE_ACCOUNT: u8 = 9;

#[program]
pub mod bench_spike {
    use super::*;

    /// Creates a DAMM v2 pool through Bench's dynamic config, signed by the
    /// pool-creator PDA; then, if asked, swaps the presale in and permanently
    /// locks an anchor slice of the position. All in this one instruction.
    pub fn launch_test(ctx: Context<LaunchTest>, params: LaunchTestParams) -> Result<()> {
        let a = &ctx.accounts;
        let bump = [ctx.bumps.pool_creator];
        let signer_seeds: &[&[&[u8]]] = &[&[POOL_CREATOR_SEED, &bump]];

        // 1. The pool, through the config: the PDA signs as pool creator authority.
        cp_amm::cpi::initialize_pool_with_dynamic_config(
            CpiContext::new_with_signer(
                cp_amm::ID,
                cp_amm::cpi::accounts::InitializePoolWithDynamicConfig {
                    creator: a.owner.to_account_info(),
                    position_nft_mint: a.position_nft_mint.to_account_info(),
                    position_nft_account: a.position_nft_account.to_account_info(),
                    payer: a.owner.to_account_info(),
                    pool_creator_authority: a.pool_creator.to_account_info(),
                    config: a.config.to_account_info(),
                    pool_authority: a.pool_authority.to_account_info(),
                    pool: a.pool.to_account_info(),
                    position: a.position.to_account_info(),
                    token_a_mint: a.token_a_mint.to_account_info(),
                    token_b_mint: a.token_b_mint.to_account_info(),
                    token_a_vault: a.token_a_vault.to_account_info(),
                    token_b_vault: a.token_b_vault.to_account_info(),
                    payer_token_a: a.owner_token_a.to_account_info(),
                    payer_token_b: a.owner_token_b.to_account_info(),
                    token_a_program: a.token_a_program.to_account_info(),
                    token_b_program: a.token_b_program.to_account_info(),
                    token_2022_program: a.token_2022_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
                signer_seeds,
            ),
            InitializeCustomizablePoolParameters {
                pool_fees: PoolFeeParameters {
                    base_fee: BaseFeeParameters {
                        data: params.base_fee,
                    },
                    compounding_fee_bps: 0,
                    padding: 0,
                    dynamic_fee: None,
                },
                sqrt_min_price: params.sqrt_min_price,
                sqrt_max_price: params.sqrt_max_price,
                has_alpha_vault: false,
                liquidity: params.liquidity,
                // Token-only position: the price starts at the bottom of the range.
                sqrt_price: params.sqrt_min_price,
                activation_type: ACTIVATION_TIMESTAMP,
                collect_fee_mode: COLLECT_FEE_ONLY_B,
                activation_point: None,
            },
        )?;

        // 2. The presale buy, in the same instruction (owner's WSOL in, tokens out).
        if params.presale_amount > 0 {
            cp_amm::cpi::swap2(
                CpiContext::new(
                    cp_amm::ID,
                    cp_amm::cpi::accounts::Swap2 {
                        pool_authority: a.pool_authority.to_account_info(),
                        pool: a.pool.to_account_info(),
                        input_token_account: a.owner_token_b.to_account_info(),
                        output_token_account: a.owner_token_a.to_account_info(),
                        token_a_vault: a.token_a_vault.to_account_info(),
                        token_b_vault: a.token_b_vault.to_account_info(),
                        token_a_mint: a.token_a_mint.to_account_info(),
                        token_b_mint: a.token_b_mint.to_account_info(),
                        payer: a.owner.to_account_info(),
                        token_a_program: a.token_a_program.to_account_info(),
                        token_b_program: a.token_b_program.to_account_info(),
                        referral_token_account: None,
                        event_authority: a.event_authority.to_account_info(),
                        program: a.damm_program.to_account_info(),
                    },
                ),
                SwapParameters2 {
                    amount_0: params.presale_amount,
                    amount_1: params.presale_min_out,
                    swap_mode: SWAP_EXACT_IN,
                },
            )?;
        }

        // 3. The anchor: a permanently locked slice of the position.
        if params.anchor_liquidity > 0 {
            cp_amm::cpi::permanent_lock_position(
                CpiContext::new(
                    cp_amm::ID,
                    cp_amm::cpi::accounts::PermanentLockPosition {
                        pool: a.pool.to_account_info(),
                        position: a.position.to_account_info(),
                        position_nft_account: a.position_nft_account.to_account_info(),
                        signer: a.owner.to_account_info(),
                        event_authority: a.event_authority.to_account_info(),
                        program: a.damm_program.to_account_info(),
                    },
                ),
                params.anchor_liquidity,
            )?;
        }
        Ok(())
    }

    /// Registers the owner's first pull key. The secp256r1 instruction directly
    /// before this one must be a WebAuthn assertion by that same key over
    /// `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`,
    /// which proves the passkey exists and the key is encoded right.
    pub fn register_pull_key(
        ctx: Context<RegisterPullKey>,
        key: [u8; 33],
        expires_at: i64,
        client_data: ClientData,
    ) -> Result<()> {
        check_expiry(expires_at)?;
        let (signer_key, message) =
            load_passkey_signature(&ctx.accounts.instructions.to_account_info())?;
        require!(signer_key == key, SpikeError::WrongPasskey);
        let challenge = pull_key_challenge(ctx.program_id, ctx.accounts.owner.key, &key, expires_at);
        verify_webauthn(&message, &challenge, &client_data)?;

        let pull_keys = &mut ctx.accounts.pull_keys;
        pull_keys.owner = ctx.accounts.owner.key();
        pull_keys.keys = [[0u8; 33]; MAX_PULL_KEYS];
        pull_keys.keys[0] = key;
        pull_keys.key_count = 1;
        pull_keys.pull_counter = 0;
        pull_keys.bump = ctx.bumps.pull_keys;
        Ok(())
    }

    /// Test-only reset, so runs can repeat with the same owner wallet.
    pub fn close_pull_keys(_ctx: Context<ClosePullKeys>) -> Result<()> {
        Ok(())
    }

    /// Bench's `withdraw_all` as one instruction, behind the owner's passkey.
    pub fn pull_test(ctx: Context<PullTest>, params: PullTestParams) -> Result<()> {
        // 1. The owner's passkey approval of exactly this pull.
        check_expiry(params.expires_at)?;
        let (signer_key, message) =
            load_passkey_signature(&ctx.accounts.instructions.to_account_info())?;
        {
            let pull_keys = &ctx.accounts.pull_keys;
            require!(pull_keys.is_registered(&signer_key), SpikeError::UnknownPasskey);
            let challenge = pull_challenge(
                ctx.program_id,
                ctx.accounts.token_a_mint.key,
                pull_keys.pull_counter,
                params.expires_at,
            );
            verify_webauthn(&message, &challenge, &params.client_data)?;
        }
        let pull_keys = &mut ctx.accounts.pull_keys;
        pull_keys.pull_counter = pull_keys
            .pull_counter
            .checked_add(1)
            .ok_or(SpikeError::Overflow)?;

        let a = &ctx.accounts;
        // 2. Claim the position's fees (SOL only, into the owner's WSOL account).
        let wsol_before = token_amount(&a.owner_token_b.to_account_info())?;
        cp_amm::cpi::claim_position_fee(CpiContext::new(
            cp_amm::ID,
            cp_amm::cpi::accounts::ClaimPositionFee {
                pool_authority: a.pool_authority.to_account_info(),
                pool: a.pool.to_account_info(),
                position: a.position.to_account_info(),
                token_a_account: a.owner_token_a.to_account_info(),
                token_b_account: a.owner_token_b.to_account_info(),
                token_a_vault: a.token_a_vault.to_account_info(),
                token_b_vault: a.token_b_vault.to_account_info(),
                token_a_mint: a.token_a_mint.to_account_info(),
                token_b_mint: a.token_b_mint.to_account_info(),
                position_nft_account: a.position_nft_account.to_account_info(),
                signer: a.owner.to_account_info(),
                token_a_program: a.token_a_program.to_account_info(),
                token_b_program: a.token_b_program.to_account_info(),
                event_authority: a.event_authority.to_account_info(),
                program: a.damm_program.to_account_info(),
            },
        ))?;
        let claimed = token_amount(&a.owner_token_b.to_account_info())?
            .checked_sub(wsol_before)
            .ok_or(SpikeError::Overflow)?;

        // 3. Remove all unlocked liquidity; the anchor stays.
        cp_amm::cpi::remove_all_liquidity(
            CpiContext::new(
                cp_amm::ID,
                cp_amm::cpi::accounts::RemoveAllLiquidity {
                    pool_authority: a.pool_authority.to_account_info(),
                    pool: a.pool.to_account_info(),
                    position: a.position.to_account_info(),
                    token_a_account: a.owner_token_a.to_account_info(),
                    token_b_account: a.owner_token_b.to_account_info(),
                    token_a_vault: a.token_a_vault.to_account_info(),
                    token_b_vault: a.token_b_vault.to_account_info(),
                    token_a_mint: a.token_a_mint.to_account_info(),
                    token_b_mint: a.token_b_mint.to_account_info(),
                    position_nft_account: a.position_nft_account.to_account_info(),
                    signer: a.owner.to_account_info(),
                    token_a_program: a.token_a_program.to_account_info(),
                    token_b_program: a.token_b_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
            ),
            params.remove_min_a,
            params.remove_min_b,
        )?;

        // 4. Price drop: PartialFill sell of at most half the vault, minimum out 0.
        let offer = token_amount(&a.owner_token_a.to_account_info())? / 2;
        cp_amm::cpi::swap2(
            CpiContext::new(
                cp_amm::ID,
                cp_amm::cpi::accounts::Swap2 {
                    pool_authority: a.pool_authority.to_account_info(),
                    pool: a.pool.to_account_info(),
                    input_token_account: a.owner_token_a.to_account_info(),
                    output_token_account: a.owner_token_b.to_account_info(),
                    token_a_vault: a.token_a_vault.to_account_info(),
                    token_b_vault: a.token_b_vault.to_account_info(),
                    token_a_mint: a.token_a_mint.to_account_info(),
                    token_b_mint: a.token_b_mint.to_account_info(),
                    payer: a.owner.to_account_info(),
                    token_a_program: a.token_a_program.to_account_info(),
                    token_b_program: a.token_b_program.to_account_info(),
                    referral_token_account: None,
                    event_authority: a.event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
            ),
            SwapParameters2 {
                amount_0: offer,
                amount_1: 0,
                swap_mode: SWAP_PARTIAL_FILL,
            },
        )?;

        // 5. Restart: the vault's remaining tokens as a token-only position at P_min.
        cp_amm::cpi::add_liquidity(
            CpiContext::new(
                cp_amm::ID,
                cp_amm::cpi::accounts::AddLiquidity {
                    pool: a.pool.to_account_info(),
                    position: a.position.to_account_info(),
                    token_a_account: a.owner_token_a.to_account_info(),
                    token_b_account: a.owner_token_b.to_account_info(),
                    token_a_vault: a.token_a_vault.to_account_info(),
                    token_b_vault: a.token_b_vault.to_account_info(),
                    token_a_mint: a.token_a_mint.to_account_info(),
                    token_b_mint: a.token_b_mint.to_account_info(),
                    position_nft_account: a.position_nft_account.to_account_info(),
                    signer: a.owner.to_account_info(),
                    token_a_program: a.token_a_program.to_account_info(),
                    token_b_program: a.token_b_program.to_account_info(),
                    event_authority: a.event_authority.to_account_info(),
                    program: a.damm_program.to_account_info(),
                },
            ),
            AddLiquidityParameters {
                liquidity_delta: params.restart_liquidity,
                token_a_amount_threshold: params.restart_max_a,
                token_b_amount_threshold: 0,
            },
        )?;

        // 6. Unwrap: close the WSOL account, so the owner receives native SOL.
        let close = Instruction {
            program_id: a.token_b_program.key(),
            accounts: vec![
                AccountMeta::new(a.owner_token_b.key(), false),
                AccountMeta::new(a.owner.key(), false),
                AccountMeta::new_readonly(a.owner.key(), true),
            ],
            data: vec![TOKEN_CLOSE_ACCOUNT],
        };
        invoke(
            &close,
            &[
                a.owner_token_b.to_account_info(),
                a.owner.to_account_info(),
                a.token_b_program.to_account_info(),
            ],
        )?;

        // 7. Bench's half of the claimed fees (the odd lamport goes to Bench).
        let bench_share = claimed - claimed / 2;
        if bench_share > 0 {
            system_program::transfer(
                CpiContext::new(
                    system_program::ID,
                    system_program::Transfer {
                        from: a.owner.to_account_info(),
                        to: a.treasury.to_account_info(),
                    },
                ),
                bench_share,
            )?;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- passkey check

/// Reads the secp256r1 instruction directly before the current one. It must
/// verify exactly one signature whose signature, public key and message all
/// sit inside that instruction (offsets' instruction index 0xFFFF), so the
/// bytes returned here are exactly the ones the precompile verified.
fn load_passkey_signature(instructions: &AccountInfo) -> Result<([u8; 33], Vec<u8>)> {
    let current = instructions_sysvar::load_current_index_checked(instructions)? as usize;
    require!(current > 0, SpikeError::MissingPasskeySignature);
    let ix = instructions_sysvar::load_instruction_at_checked(current - 1, instructions)?;
    require!(
        ix.program_id.to_bytes() == SECP256R1_PROGRAM_ID.to_bytes(),
        SpikeError::MissingPasskeySignature
    );
    let data = &ix.data;
    // Header: num_signatures (1), padding (1), then one 14-byte offsets struct.
    require!(data.len() >= 16 && data[0] == 1, SpikeError::BadPasskeySignature);
    let field = |at: usize| u16::from_le_bytes([data[at], data[at + 1]]) as usize;
    let (sig_offset, sig_ix) = (field(2), field(4));
    let (key_offset, key_ix) = (field(6), field(8));
    let (msg_offset, msg_len, msg_ix) = (field(10), field(12), field(14));
    require!(
        sig_ix == 0xFFFF && key_ix == 0xFFFF && msg_ix == 0xFFFF,
        SpikeError::BadPasskeySignature
    );
    let fits = |offset: usize, len: usize| offset.checked_add(len).is_some_and(|end| end <= data.len());
    require!(
        fits(sig_offset, 64) && fits(key_offset, 33) && fits(msg_offset, msg_len),
        SpikeError::BadPasskeySignature
    );
    let mut key = [0u8; 33];
    key.copy_from_slice(&data[key_offset..key_offset + 33]);
    Ok((key, data[msg_offset..msg_offset + msg_len].to_vec()))
}

/// Checks a WebAuthn assertion's signed message, `authenticatorData ‖
/// SHA-256(clientDataJSON)`: user presence and verification flags, and that
/// the clientDataJSON is a `webauthn.get` over exactly `challenge`, made on
/// `PASSKEY_ORIGIN`. The program rebuilds clientDataJSON from the challenge,
/// the origin and the format code, and compares its hash with the signed one.
fn verify_webauthn(message: &[u8], challenge: &[u8; 32], client_data: &ClientData) -> Result<()> {
    require!(
        message.len() >= AUTHENTICATOR_DATA_MIN + 32,
        SpikeError::BadPasskeyMessage
    );
    let flags = message[32];
    require!(
        flags & FLAG_USER_PRESENT != 0 && flags & FLAG_USER_VERIFIED != 0,
        SpikeError::PasskeyNotVerified
    );
    let encoded = base64url_32(challenge);
    let client_data_hash = match client_data {
        ClientData::Standard => hashv(&[
            CLIENT_DATA_PREFIX,
            &encoded,
            CLIENT_DATA_ORIGIN,
            PASSKEY_ORIGIN,
            CLIENT_DATA_STANDARD_TAIL,
            CLIENT_DATA_END,
        ]),
        ClientData::ChromeExtra => hashv(&[
            CLIENT_DATA_PREFIX,
            &encoded,
            CLIENT_DATA_ORIGIN,
            PASSKEY_ORIGIN,
            CLIENT_DATA_STANDARD_TAIL,
            CHROME_EXTRA_MEMBER,
            CLIENT_DATA_END,
        ]),
        ClientData::Raw(suffix) => {
            // Any other serialization must still name the origin right after the challenge.
            let origin_end = CLIENT_DATA_ORIGIN.len() + PASSKEY_ORIGIN.len();
            require!(
                suffix.len() > origin_end
                    && suffix.starts_with(CLIENT_DATA_ORIGIN)
                    && &suffix[CLIENT_DATA_ORIGIN.len()..origin_end] == PASSKEY_ORIGIN
                    && suffix[origin_end] == b'"',
                SpikeError::WrongClientData
            );
            hashv(&[CLIENT_DATA_PREFIX, &encoded, suffix])
        }
    };
    let signed_hash = &message[message.len() - 32..];
    require!(
        client_data_hash.to_bytes().as_slice() == signed_hash,
        SpikeError::WrongPasskeyChallenge
    );
    Ok(())
}

/// The approval is current and short-lived.
fn check_expiry(expires_at: i64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(expires_at >= now, SpikeError::ApprovalExpired);
    require!(
        expires_at <= now.saturating_add(MAX_APPROVAL_LIFETIME),
        SpikeError::ApprovalTooLong
    );
    Ok(())
}

/// `SHA-256("bench-pull-v1" ‖ program id ‖ mint ‖ pull counter ‖ expires_at)`.
fn pull_challenge(program_id: &Pubkey, mint: &Pubkey, counter: u64, expires_at: i64) -> [u8; 32] {
    hashv(&[
        PULL_DOMAIN,
        program_id.as_ref(),
        mint.as_ref(),
        &counter.to_le_bytes(),
        &expires_at.to_le_bytes(),
    ])
    .to_bytes()
}

/// `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`.
fn pull_key_challenge(program_id: &Pubkey, owner: &Pubkey, key: &[u8; 33], expires_at: i64) -> [u8; 32] {
    hashv(&[
        PULL_KEY_DOMAIN,
        program_id.as_ref(),
        owner.as_ref(),
        key,
        &expires_at.to_le_bytes(),
    ])
    .to_bytes()
}

/// Base64url (no padding) of 32 bytes: 43 characters, as WebAuthn encodes the challenge.
fn base64url_32(input: &[u8; 32]) -> [u8; 43] {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = [0u8; 43];
    let mut o = 0;
    for chunk in input[..30].chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        out[o] = ALPHABET[(n >> 18) as usize & 63];
        out[o + 1] = ALPHABET[(n >> 12) as usize & 63];
        out[o + 2] = ALPHABET[(n >> 6) as usize & 63];
        out[o + 3] = ALPHABET[n as usize & 63];
        o += 4;
    }
    let n = (u32::from(input[30]) << 16) | (u32::from(input[31]) << 8);
    out[40] = ALPHABET[(n >> 18) as usize & 63];
    out[41] = ALPHABET[(n >> 12) as usize & 63];
    out[42] = ALPHABET[(n >> 6) as usize & 63];
    out
}

/// Amount of a classic SPL token account, checked to be one.
fn token_amount(account: &AccountInfo) -> Result<u64> {
    require!(
        account.owner.to_bytes() == SPL_TOKEN_PROGRAM_ID.to_bytes(),
        SpikeError::BadTokenAccount
    );
    let data = account.try_borrow_data()?;
    require!(data.len() >= 72, SpikeError::BadTokenAccount);
    let mut amount = [0u8; 8];
    amount.copy_from_slice(&data[64..72]);
    Ok(u64::from_le_bytes(amount))
}

// ---------------------------------------------------------------- accounts and params

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct LaunchTestParams {
    /// The 27-byte DAMM v2 base fee (market-cap scheduler) as encoded by the SDK.
    pub base_fee: [u8; 27],
    pub sqrt_min_price: u128,
    pub sqrt_max_price: u128,
    /// Liquidity of the token-only position (from the SDK's single-side quote).
    pub liquidity: u128,
    /// Lamports of WSOL to swap in as the presale (0 = no presale).
    pub presale_amount: u64,
    pub presale_min_out: u64,
    /// Liquidity to lock permanently (0 = no anchor).
    pub anchor_liquidity: u128,
}

/// How the assertion's clientDataJSON looked, so the program can rebuild it:
/// one byte for the formats browsers produce, the bytes only for anything else.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub enum ClientData {
    /// `{"type":"webauthn.get","challenge":"…","origin":"<origin>","crossOrigin":false}`
    Standard,
    /// The same with Chrome's extra member before the closing brace.
    ChromeExtra,
    /// Anything else: clientDataJSON from the challenge's closing quote on. It
    /// must continue with `","origin":"<origin>"`.
    Raw(Vec<u8>),
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct PullTestParams {
    /// Unix seconds; the passkey approval is valid until then (at most 300 s ahead).
    pub expires_at: i64,
    /// The assertion's clientDataJSON, as a format code (see `ClientData`).
    pub client_data: ClientData,
    /// Minimum amounts out of `remove_all_liquidity`.
    pub remove_min_a: u64,
    pub remove_min_b: u64,
    /// Liquidity and maximum tokens of the token-only restart (computed off-chain
    /// in this test; Bench's program computes them on-chain).
    pub restart_liquidity: u128,
    pub restart_max_a: u64,
}

/// The owner's registered passkeys (compressed P-256 public keys).
#[account]
pub struct PullKeys {
    pub owner: Pubkey,
    pub keys: [[u8; 33]; MAX_PULL_KEYS],
    pub key_count: u8,
    /// Increases with every pull, so each approval works once.
    pub pull_counter: u64,
    pub bump: u8,
}

impl PullKeys {
    pub const SPACE: usize = 8 + 32 + 33 * MAX_PULL_KEYS + 1 + 8 + 1;

    fn is_registered(&self, key: &[u8; 33]) -> bool {
        let count = usize::from(self.key_count).min(MAX_PULL_KEYS);
        self.keys[..count].iter().any(|k| k == key)
    }
}

#[derive(Accounts)]
pub struct LaunchTest<'info> {
    /// Fee payer; must be the spike payer (test harness guard).
    #[account(mut, address = TEST_ADMIN @ SpikeError::NotTestAdmin)]
    pub payer: Signer<'info>,
    /// Stands in for Bench's vault and position PDAs: supplies the tokens,
    /// owns the position and pays the presale.
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: PDA that signs as the config's pool creator authority; holds nothing.
    #[account(seeds = [POOL_CREATOR_SEED], bump)]
    pub pool_creator: UncheckedAccount<'info>,
    /// Fresh keypair for the position NFT mint (DAMM v2 requires it to sign).
    #[account(mut)]
    pub position_nft_mint: Signer<'info>,
    /// CHECK: created and validated by DAMM v2.
    #[account(mut)]
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: Bench's devnet config; DAMM v2 checks its pool creator authority.
    #[account(address = BENCH_DEVNET_CONFIG @ SpikeError::WrongConfig)]
    pub config: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's pool authority, validated by DAMM v2.
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the config pool's PDA, created and validated by DAMM v2.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the position PDA, created and validated by DAMM v2.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: token A (Bench's mint), validated by DAMM v2.
    pub token_a_mint: UncheckedAccount<'info>,
    /// CHECK: token B (WSOL), validated by DAMM v2.
    pub token_b_mint: UncheckedAccount<'info>,
    /// CHECK: created and validated by DAMM v2.
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: created and validated by DAMM v2.
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: the owner's token A account (pool deposit and presale output).
    #[account(mut)]
    pub owner_token_a: UncheckedAccount<'info>,
    /// CHECK: the owner's WSOL account (presale input).
    #[account(mut)]
    pub owner_token_b: UncheckedAccount<'info>,
    /// CHECK: token program for token A, validated by DAMM v2.
    pub token_a_program: UncheckedAccount<'info>,
    /// CHECK: token program for token B, validated by DAMM v2.
    pub token_b_program: UncheckedAccount<'info>,
    /// CHECK: Token-2022 program (position NFT), validated by DAMM v2.
    pub token_2022_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: DAMM v2's event authority, validated by DAMM v2.
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program itself.
    #[account(address = cp_amm::ID @ SpikeError::WrongDammProgram)]
    pub damm_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RegisterPullKey<'info> {
    #[account(mut, address = TEST_ADMIN @ SpikeError::NotTestAdmin)]
    pub payer: Signer<'info>,
    /// The owner's wallet (the member's Turnkey wallet in Bench).
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = payer,
        space = PullKeys::SPACE,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ SpikeError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClosePullKeys<'info> {
    #[account(mut, address = TEST_ADMIN @ SpikeError::NotTestAdmin)]
    pub payer: Signer<'info>,
    /// CHECK: only used for the PDA seeds; the test admin resets its keys.
    pub owner: UncheckedAccount<'info>,
    #[account(
        mut,
        close = payer,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump
    )]
    pub pull_keys: Account<'info, PullKeys>,
}

#[derive(Accounts)]
pub struct PullTest<'info> {
    /// Fee payer (Bench's payer in the real program); the test harness guard.
    #[account(mut, address = TEST_ADMIN @ SpikeError::NotTestAdmin)]
    pub payer: Signer<'info>,
    /// Stands in for the member's wallet (signs, receives the SOL) and for
    /// Bench's position and vault PDAs (owns the position and the vault tokens).
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [PULL_KEYS_SEED, owner.key().as_ref()],
        bump = pull_keys.bump,
        has_one = owner @ SpikeError::WrongOwner
    )]
    pub pull_keys: Account<'info, PullKeys>,
    /// CHECK: the Instructions sysvar (address checked).
    #[account(address = INSTRUCTIONS_SYSVAR_ID @ SpikeError::WrongSysvar)]
    pub instructions: UncheckedAccount<'info>,
    /// CHECK: Bench's treasury stand-in (address checked); receives half the fees.
    #[account(mut, address = BENCH_TREASURY @ SpikeError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's pool authority, validated by DAMM v2.
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: the pool, validated by DAMM v2.
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: the owner's position, validated by DAMM v2.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the position NFT account, validated by DAMM v2.
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: validated by DAMM v2.
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: validated by DAMM v2.
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: token A (Bench's mint), validated by DAMM v2; part of the challenge.
    pub token_a_mint: UncheckedAccount<'info>,
    /// CHECK: token B (WSOL), validated by DAMM v2.
    pub token_b_mint: UncheckedAccount<'info>,
    /// CHECK: the vault stand-in (owner's token A account), checked as a token account.
    #[account(mut)]
    pub owner_token_a: UncheckedAccount<'info>,
    /// CHECK: the owner's WSOL account, checked as a token account, closed at the end.
    #[account(mut)]
    pub owner_token_b: UncheckedAccount<'info>,
    /// CHECK: classic SPL Token (address checked).
    #[account(address = SPL_TOKEN_PROGRAM_ID @ SpikeError::WrongTokenProgram)]
    pub token_a_program: UncheckedAccount<'info>,
    /// CHECK: classic SPL Token (address checked); also closes the WSOL account.
    #[account(address = SPL_TOKEN_PROGRAM_ID @ SpikeError::WrongTokenProgram)]
    pub token_b_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: DAMM v2's event authority, validated by DAMM v2.
    pub event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program itself.
    #[account(address = cp_amm::ID @ SpikeError::WrongDammProgram)]
    pub damm_program: UncheckedAccount<'info>,
}

#[error_code]
pub enum SpikeError {
    #[msg("Only the spike payer may call this test instruction")]
    NotTestAdmin,
    #[msg("Not Bench's devnet DAMM v2 config")]
    WrongConfig,
    #[msg("Not the DAMM v2 program")]
    WrongDammProgram,
    #[msg("No secp256r1 instruction directly before this one")]
    MissingPasskeySignature,
    #[msg("The secp256r1 instruction must verify exactly one signature, all inside itself")]
    BadPasskeySignature,
    #[msg("The signed message is not WebAuthn authenticator data plus a client data hash")]
    BadPasskeyMessage,
    #[msg("The passkey approval lacks user presence or user verification")]
    PasskeyNotVerified,
    #[msg("The passkey approval is not for this challenge")]
    WrongPasskeyChallenge,
    #[msg("The passkey is not one of the owner's pull keys")]
    UnknownPasskey,
    #[msg("The proof is not signed by the key being registered")]
    WrongPasskey,
    #[msg("The passkey approval has expired")]
    ApprovalExpired,
    #[msg("The passkey approval is valid for too long")]
    ApprovalTooLong,
    #[msg("Not the Instructions sysvar")]
    WrongSysvar,
    #[msg("Not the classic SPL Token program")]
    WrongTokenProgram,
    #[msg("Not Bench's treasury")]
    WrongTreasury,
    #[msg("Not a classic SPL token account")]
    BadTokenAccount,
    #[msg("Pull keys belong to another owner")]
    WrongOwner,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("The passkey's client data is not from Bench's site")]
    WrongClientData,
}
