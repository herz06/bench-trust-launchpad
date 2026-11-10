//! Passkey checks, as verified on devnet with a real passkey
//! (`spike/scripts/13-pull-passkey.ts`, 2026-11-08).
//!
//! A passkey signature reaches the program as a secp256r1 precompile
//! instruction (Solana's P-256 check, SIMD-0075) placed right before the
//! program's instruction. The precompile verifies the signature; the program
//! then reads that instruction through the Instructions sysvar and checks that
//! it verified exactly one signature whose signature, public key and message
//! all sit inside it, that the key is the right one, and that the message is a
//! WebAuthn assertion over the expected challenge, made on Bench's site.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT};
use solana_instructions_sysvar as instructions_sysvar;
use solana_sha256_hasher::hashv;

use crate::error::BenchError;
use crate::{
    KEY_CHANGE_DOMAIN, MAX_APPROVAL_LIFETIME, PASSKEY_LEN, PULL_DOMAIN, PULL_KEY_DOMAIN,
};

/// Solana's secp256r1 (P-256) signature-verification precompile (SIMD-0075).
pub const SECP256R1_PROGRAM_ID: Pubkey = pubkey!("Secp256r1SigVerify1111111111111111111111111");
/// The Instructions sysvar, read to find the precompile instruction.
pub const INSTRUCTIONS_SYSVAR_ID: Pubkey = pubkey!("Sysvar1nstructions1111111111111111111111111");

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
/// Authenticator data before any extensions: rpIdHash (32), flags (1), signCount (4).
const AUTHENTICATOR_DATA_MIN: usize = 37;
/// Offsets' instruction index meaning "this instruction".
const THIS_INSTRUCTION: usize = 0xFFFF;

/// How the assertion's clientDataJSON looked, so the program can rebuild it:
/// one byte for the formats browsers produce, the bytes only for anything else.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum ClientData {
    /// `{"type":"webauthn.get","challenge":"…","origin":"<origin>","crossOrigin":false}`
    Standard,
    /// The same with Chrome's extra member before the closing brace.
    ChromeExtra,
    /// Anything else: clientDataJSON from the challenge's closing quote on. It
    /// must continue with `","origin":"<origin>"`.
    Raw(Vec<u8>),
}

/// One passkey signature as the program receives it: when it expires and how
/// its clientDataJSON looked. The signature itself sits in the secp256r1
/// instruction before the program's instruction.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub struct PasskeyApproval {
    /// Unix seconds; valid until then, and at most 300 s ahead.
    pub expires_at: i64,
    /// The assertion's clientDataJSON, as a format code (see `ClientData`).
    pub client_data: ClientData,
}

/// The current instruction must be a top-level instruction of this program,
/// so the instructions before it are the ones the passkey checks read.
///
/// Two checks. The stack height says the program wasn't called by another
/// program, or by itself. The sysvar's current instruction is the transaction's
/// top-level one, so it must be this program's: that also ties the sysvar
/// account the later checks read to this instruction.
pub fn require_top_level(instructions: &AccountInfo) -> Result<()> {
    require!(
        get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT,
        BenchError::NotTopLevel
    );
    let current = instructions_sysvar::load_current_index_checked(instructions)? as usize;
    let ix = instructions_sysvar::load_instruction_at_checked(current, instructions)?;
    require!(
        ix.program_id.to_bytes() == crate::ID.to_bytes(),
        BenchError::NotTopLevel
    );
    Ok(())
}

/// The passkey signature `back` instructions before the current one (1 =
/// directly before): the signing key and the signed message.
pub fn passkey_signature_before(
    instructions: &AccountInfo,
    back: usize,
) -> Result<([u8; PASSKEY_LEN], Vec<u8>)> {
    let current = instructions_sysvar::load_current_index_checked(instructions)? as usize;
    require!(current >= back, BenchError::MissingPasskeySignature);
    load_passkey_signature(instructions, current - back)
}

/// Reads the secp256r1 instruction at `index`. It must verify exactly one
/// signature whose signature, public key and message all sit inside that
/// instruction (offsets' instruction index 0xFFFF), so the bytes returned here
/// are exactly the ones the precompile verified.
pub fn load_passkey_signature(
    instructions: &AccountInfo,
    index: usize,
) -> Result<([u8; PASSKEY_LEN], Vec<u8>)> {
    let ix = instructions_sysvar::load_instruction_at_checked(index, instructions)?;
    require!(
        ix.program_id.to_bytes() == SECP256R1_PROGRAM_ID.to_bytes(),
        BenchError::MissingPasskeySignature
    );
    let data = &ix.data;
    // Header: num_signatures (1), padding (1), then one 14-byte offsets struct.
    require!(data.len() >= 16 && data[0] == 1, BenchError::BadPasskeySignature);
    let field = |at: usize| usize::from(u16::from_le_bytes([data[at], data[at + 1]]));
    let (sig_offset, sig_ix) = (field(2), field(4));
    let (key_offset, key_ix) = (field(6), field(8));
    let (msg_offset, msg_len, msg_ix) = (field(10), field(12), field(14));
    require!(
        sig_ix == THIS_INSTRUCTION && key_ix == THIS_INSTRUCTION && msg_ix == THIS_INSTRUCTION,
        BenchError::BadPasskeySignature
    );
    let fits = |offset: usize, len: usize| offset.checked_add(len).is_some_and(|end| end <= data.len());
    require!(
        fits(sig_offset, 64) && fits(key_offset, PASSKEY_LEN) && fits(msg_offset, msg_len),
        BenchError::BadPasskeySignature
    );
    let mut key = [0u8; PASSKEY_LEN];
    key.copy_from_slice(&data[key_offset..key_offset + PASSKEY_LEN]);
    Ok((key, data[msg_offset..msg_offset + msg_len].to_vec()))
}

/// Checks a WebAuthn assertion's signed message, `authenticatorData ‖
/// SHA-256(clientDataJSON)`: user presence and verification flags, and that
/// the clientDataJSON is a `webauthn.get` over exactly `challenge`, made on
/// `origin`. The program rebuilds clientDataJSON from the challenge, the
/// origin and the format code, and compares its hash with the signed one.
pub fn verify_webauthn(
    message: &[u8],
    challenge: &[u8; 32],
    client_data: &ClientData,
    origin: &[u8],
) -> Result<()> {
    require!(
        message.len() >= AUTHENTICATOR_DATA_MIN + 32,
        BenchError::BadPasskeyMessage
    );
    let flags = message[32];
    require!(
        flags & FLAG_USER_PRESENT != 0 && flags & FLAG_USER_VERIFIED != 0,
        BenchError::PasskeyNotVerified
    );
    let encoded = base64url_32(challenge);
    let client_data_hash = match client_data {
        ClientData::Standard => hashv(&[
            CLIENT_DATA_PREFIX,
            &encoded,
            CLIENT_DATA_ORIGIN,
            origin,
            CLIENT_DATA_STANDARD_TAIL,
            CLIENT_DATA_END,
        ]),
        ClientData::ChromeExtra => hashv(&[
            CLIENT_DATA_PREFIX,
            &encoded,
            CLIENT_DATA_ORIGIN,
            origin,
            CLIENT_DATA_STANDARD_TAIL,
            CHROME_EXTRA_MEMBER,
            CLIENT_DATA_END,
        ]),
        ClientData::Raw(suffix) => {
            // Any other serialization must still name the origin right after the challenge.
            let origin_end = CLIENT_DATA_ORIGIN.len() + origin.len();
            require!(
                suffix.len() > origin_end
                    && suffix.starts_with(CLIENT_DATA_ORIGIN)
                    && &suffix[CLIENT_DATA_ORIGIN.len()..origin_end] == origin
                    && suffix[origin_end] == b'"',
                BenchError::WrongClientData
            );
            hashv(&[CLIENT_DATA_PREFIX, &encoded, suffix])
        }
    };
    let signed_hash = &message[message.len() - 32..];
    require!(
        client_data_hash.to_bytes().as_slice() == signed_hash,
        BenchError::WrongPasskeyChallenge
    );
    Ok(())
}

/// The approval is current and short-lived.
pub fn check_expiry(expires_at: i64, now: i64) -> Result<()> {
    require!(expires_at >= now, BenchError::ApprovalExpired);
    require!(
        expires_at <= now.saturating_add(MAX_APPROVAL_LIFETIME),
        BenchError::ApprovalTooLong
    );
    Ok(())
}

/// A new key's proof that the passkey exists and the key is encoded right:
/// `SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at)`.
pub fn pull_key_challenge(
    program_id: &Pubkey,
    owner: &Pubkey,
    key: &[u8; PASSKEY_LEN],
    expires_at: i64,
) -> [u8; 32] {
    hashv(&[
        PULL_KEY_DOMAIN,
        program_id.as_ref(),
        owner.as_ref(),
        key,
        &expires_at.to_le_bytes(),
    ])
    .to_bytes()
}

/// A registered key's approval of one key change:
/// `SHA-256("bench-keychange-v1" ‖ program id ‖ owner ‖ action ‖ key ‖ counter ‖ expires_at)`.
/// `key` is the key added or removed, or the pending recovery key being cancelled.
pub fn key_change_challenge(
    program_id: &Pubkey,
    owner: &Pubkey,
    action: u8,
    key: &[u8; PASSKEY_LEN],
    counter: u64,
    expires_at: i64,
) -> [u8; 32] {
    hashv(&[
        KEY_CHANGE_DOMAIN,
        program_id.as_ref(),
        owner.as_ref(),
        &[action],
        key,
        &counter.to_le_bytes(),
        &expires_at.to_le_bytes(),
    ])
    .to_bytes()
}

/// A registered key's approval of one pull
/// (`docs/creator-withdrawal-model.md`, Pull without warning, item 1):
/// `SHA-256("bench-pull-v1" ‖ program id ‖ mint ‖ counter ‖ expires_at)`.
/// `counter` is the owner's `pull_keys.counter`, which every pull and every
/// key change increases, so an approval works once.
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

/// Base64url (no padding) of 32 bytes: 43 characters, as WebAuthn encodes the challenge.
pub fn base64url_32(input: &[u8; 32]) -> [u8; 43] {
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
