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
use anchor_lang::system_program;
use solana_instructions_sysvar as instructions_sysvar;
use solana_sha256_hasher::hashv;

use crate::error::BenchError;
use crate::precompile::own_signature;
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
/// What a browser writes after the origin for a page shown inside another
/// site's frame. Refused in any serialization (decided 2026-11-13, step 10):
/// Bench's site refuses to be framed, and the program refuses such an
/// approval too.
const CROSS_ORIGIN_TRUE: &[u8] = b",\"crossOrigin\":true";
/// Authenticator data flags: user present, user verified.
const FLAG_USER_PRESENT: u8 = 0x01;
const FLAG_USER_VERIFIED: u8 = 0x04;
/// Authenticator data before any extensions: rpIdHash (32), flags (1), signCount (4).
const AUTHENTICATOR_DATA_MIN: usize = 37;
/// A P-256 signature as the precompile takes it: r and s, 32 bytes each.
const SIGNATURE_LEN: usize = 64;

/// How the assertion's clientDataJSON looked, so the program can rebuild it:
/// one byte for the formats browsers produce, the bytes only for anything else.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, PartialEq, Eq)]
pub enum ClientData {
    /// `{"type":"webauthn.get","challenge":"…","origin":"<origin>","crossOrigin":false}`
    Standard,
    /// The same with Chrome's extra member before the closing brace.
    ChromeExtra,
    /// Anything else: clientDataJSON from the challenge's closing quote on. It
    /// must continue with `","origin":"<origin>"`, and not then with
    /// `,"crossOrigin":true` (made inside another site's frame).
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

/// `SystemInstruction::AdvanceNonceAccount`'s tag: 4, a little-endian u32.
const ADVANCE_NONCE_ACCOUNT: [u8; 4] = [4, 0, 0, 0];

/// The transaction must not be a durable-nonce one (the audit's finding
/// S001, 2026-11-26). Such a transaction can be signed now and sent at any
/// time later, so a step the owner's wallet authorizes could land long after
/// the signing session that signed it has ended. `close_sale`, the pull
/// (`dlmm_withdraw_all`) and every key step the wallet signs
/// (`register_pull_key`, `start_pull_key_recovery`) refuse it.
///
/// The runtime treats a transaction as a durable-nonce one only when its
/// first instruction is the System Program's `AdvanceNonceAccount`, whose
/// data starts with the instruction's tag, whatever follows, in every version
/// of transaction (and its nonce account is a writable account of the
/// transaction's own). Any such first instruction is refused here, read
/// through the Instructions sysvar: a little more than the runtime's rule.
pub fn refuse_durable_nonce(instructions: &AccountInfo) -> Result<()> {
    let first = instructions_sysvar::load_instruction_at_checked(0, instructions)?;
    let advances_nonce = first.program_id.to_bytes() == system_program::ID.to_bytes()
        && first.data.get(..ADVANCE_NONCE_ACCOUNT.len()) == Some(&ADVANCE_NONCE_ACCOUNT[..]);
    require!(!advances_nonce, BenchError::DurableNonceRefused);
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
    let signature =
        own_signature(data, SIGNATURE_LEN, PASSKEY_LEN).ok_or_else(|| error!(BenchError::BadPasskeySignature))?;
    let mut key = [0u8; PASSKEY_LEN];
    key.copy_from_slice(&data[signature.key_offset..signature.key_offset + PASSKEY_LEN]);
    let message = &data[signature.message_offset..signature.message_offset + signature.message_len];
    Ok((key, message.to_vec()))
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
            // Any other serialization must still name the origin right after
            // the challenge, and not say it was made inside another site's
            // frame.
            let origin_end = CLIENT_DATA_ORIGIN.len() + origin.len();
            require!(
                suffix.len() > origin_end
                    && suffix.starts_with(CLIENT_DATA_ORIGIN)
                    && &suffix[CLIENT_DATA_ORIGIN.len()..origin_end] == origin
                    && suffix[origin_end] == b'"',
                BenchError::WrongClientData
            );
            require!(
                !suffix[origin_end + 1..].starts_with(CROSS_ORIGIN_TRUE),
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
/// `key` is the pending recovery key being cancelled (the only key change a
/// registered key approves since 2026-11-28).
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
