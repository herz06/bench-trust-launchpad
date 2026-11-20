//! The pull's passkey check, copied from the DAMM v2 test program
//! (`spike/program/programs/bench_spike/src/lib.rs`, verified on devnet with a
//! real passkey on 2026-11-08) and `require_top_level` from Bench's program
//! (`anchor/programs/bench/src/passkey.rs`), so the pull here carries the same
//! work as Bench's.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT};
use solana_instructions_sysvar as instructions_sysvar;
use solana_sha256_hasher::hashv;

use crate::SpikeError;

/// Solana's secp256r1 (P-256) signature-verification precompile (SIMD-0075).
pub const SECP256R1_PROGRAM_ID: Pubkey = pubkey!("Secp256r1SigVerify1111111111111111111111111");
/// The Instructions sysvar, read to find the precompile instruction.
pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");

/// Domain tags of the two challenges a passkey signs.
pub const PULL_DOMAIN: &[u8] = b"bench-pull-v1";
pub const PULL_KEY_DOMAIN: &[u8] = b"bench-pullkey-v1";
/// An approval may be valid for at most this long (seconds).
pub const MAX_APPROVAL_LIFETIME: i64 = 300;
/// The site passkey approvals must come from: Bench's origin in the real
/// program (global settings); the spike's local page here.
pub const PASSKEY_ORIGIN: &[u8] = b"http://localhost:8787";

/// clientDataJSON as browsers serialize it (W3C WebAuthn, CollectedClientData):
/// `{"type":"webauthn.get","challenge":"<b64url>","origin":"<origin>","crossOrigin":false}`.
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

/// The current instruction must be a top-level instruction of this program,
/// so the instruction before it is the one the transaction carries.
pub fn require_top_level(instructions: &AccountInfo) -> Result<()> {
    require!(
        get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT,
        SpikeError::NotTopLevel
    );
    let current = instructions_sysvar::load_current_index_checked(instructions)? as usize;
    let ix = instructions_sysvar::load_instruction_at_checked(current, instructions)?;
    require!(
        ix.program_id.to_bytes() == crate::ID.to_bytes(),
        SpikeError::NotTopLevel
    );
    Ok(())
}

/// Reads the secp256r1 instruction directly before the current one. It must
/// verify exactly one signature whose signature, public key and message all
/// sit inside that instruction (offsets' instruction index 0xFFFF), so the
/// bytes returned here are exactly the ones the precompile verified.
pub fn load_passkey_signature(instructions: &AccountInfo) -> Result<([u8; 33], Vec<u8>)> {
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
/// `PASSKEY_ORIGIN`.
pub fn verify_webauthn(message: &[u8], challenge: &[u8; 32], client_data: &ClientData) -> Result<()> {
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
pub fn check_expiry(expires_at: i64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(expires_at >= now, SpikeError::ApprovalExpired);
    require!(
        expires_at <= now.saturating_add(MAX_APPROVAL_LIFETIME),
        SpikeError::ApprovalTooLong
    );
    Ok(())
}

/// `SHA-256("bench-pull-v1" ‖ program id ‖ mint ‖ pull counter ‖ expires_at)`.
pub fn pull_challenge(program_id: &Pubkey, mint: &Pubkey, counter: u64, expires_at: i64) -> [u8; 32] {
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
pub fn pull_key_challenge(program_id: &Pubkey, owner: &Pubkey, key: &[u8; 33], expires_at: i64) -> [u8; 32] {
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
