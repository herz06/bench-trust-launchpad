//! The data layout Solana's signature precompiles share (Ed25519 and
//! secp256r1), read the one way Bench accepts it: exactly one signature,
//! whose signature, public key and message all sit inside the precompile's own
//! instruction (each offset's instruction index `0xFFFF`). The bytes Bench
//! reads afterwards are then exactly the ones the precompile verified.
//!
//! The data: the number of signatures (1 byte), padding (1 byte), then per
//! signature 14 bytes of little-endian u16s: the signature's offset and
//! instruction index, the public key's offset and instruction index, and the
//! message's offset, length and instruction index.
//!
//! One function for both readers (`approval.rs`, `passkey.rs`; step 10,
//! part 2): they differ only in the precompile, the lengths and the error.

/// Offsets' instruction index meaning "this instruction".
pub const THIS_INSTRUCTION: usize = 0xFFFF;

/// Where the one signature's public key and message lie in the data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OwnSignature {
    pub key_offset: usize,
    pub message_offset: usize,
    pub message_len: usize,
}

/// `data` read as a precompile instruction that verifies exactly one
/// signature of `signature_len` bytes, with a public key of `key_len` bytes,
/// all inside this instruction and within its data. `None` for anything else.
pub fn own_signature(data: &[u8], signature_len: usize, key_len: usize) -> Option<OwnSignature> {
    // The header and one offsets struct.
    if data.len() < 16 || data[0] != 1 {
        return None;
    }
    let field = |at: usize| usize::from(u16::from_le_bytes([data[at], data[at + 1]]));
    let (signature_offset, signature_ix) = (field(2), field(4));
    let (key_offset, key_ix) = (field(6), field(8));
    let (message_offset, message_len, message_ix) = (field(10), field(12), field(14));
    if signature_ix != THIS_INSTRUCTION || key_ix != THIS_INSTRUCTION || message_ix != THIS_INSTRUCTION {
        return None;
    }
    let fits = |offset: usize, len: usize| offset.checked_add(len).is_some_and(|end| end <= data.len());
    if !(fits(signature_offset, signature_len) && fits(key_offset, key_len) && fits(message_offset, message_len)) {
        return None;
    }
    Some(OwnSignature { key_offset, message_offset, message_len })
}
