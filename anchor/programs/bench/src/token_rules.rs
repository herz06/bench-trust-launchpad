//! Token creation rules that don't need accounts: the name and symbol the
//! program builds from the token number, the metadata link it accepts, and
//! the mint order against wrapped SOL (`docs/creator-withdrawal-model.md`,
//! Token creation; `docs/token-order-requirement.md`).

use anchor_lang::prelude::*;

use crate::{ARWEAVE_ID_LEN, MAX_TOKEN_NUMBER, METADATA_URI_PREFIX};

/// Wrapped SOL, the other token of every Bench pool (token Y on DLMM Pro).
pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

/// Token numbers run from 1 to `MAX_TOKEN_NUMBER`, so the symbol `TT<n>`
/// fits Metaplex's 10 characters.
pub fn is_valid_token_number(number: u32) -> bool {
    (1..=MAX_TOKEN_NUMBER).contains(&number)
}

/// `https://arweave.net/` followed by exactly 43 base64url characters (an
/// Arweave id), so a token's metadata can never point somewhere changeable,
/// such as Bench's own server.
pub fn is_metadata_uri(uri: &[u8]) -> bool {
    uri.len() == METADATA_URI_PREFIX.len() + ARWEAVE_ID_LEN
        && uri.starts_with(METADATA_URI_PREFIX)
        && uri[METADATA_URI_PREFIX.len()..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The address is a wallet key: a point on the ed25519 curve, as every
/// keypair's public key is. Program addresses (PDAs) are off the curve by
/// construction, so no private key exists for them: another token's sale
/// vault, for example, can never be a member's wallet. On-chain this is the
/// curve25519 validate-point syscall (159 CU); off-chain, the same check
/// (Edwards point decompression) runs in curve25519-dalek.
// solana-curve25519 3.1 marks its API deprecated because 4.0 moves it behind
// the `agave-unstable-api` feature; the syscall itself is stable, and the
// crate is pinned.
#[allow(deprecated)]
pub fn is_wallet_key(key: &Pubkey) -> bool {
    use solana_curve25519::edwards::{validate_edwards, PodEdwardsPoint};
    validate_edwards(&PodEdwardsPoint(key.to_bytes()))
}

/// The mint's raw 32 bytes sort before wrapped SOL's, so every pool has its
/// two tokens in the same order (`docs/token-order-requirement.md`). Raw
/// bytes, not base58 text: the two orders differ.
pub fn sorts_before_wsol(mint: &Pubkey) -> bool {
    mint.to_bytes() < WSOL_MINT.to_bytes()
}

/// `n` in decimal, without leading zeros.
fn decimal(mut n: u32) -> String {
    let mut digits = [0u8; 10];
    let mut start = digits.len();
    loop {
        start -= 1;
        digits[start] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    digits[start..].iter().map(|&d| char::from(d)).collect()
}

/// The token's name: `TT <n>`.
pub fn token_name(number: u32) -> String {
    let mut name = String::from("TT ");
    name.push_str(&decimal(number));
    name
}

/// The token's symbol: `TT<n>`.
pub fn token_symbol(number: u32) -> String {
    let mut symbol = String::from("TT");
    symbol.push_str(&decimal(number));
    symbol
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_symbols() {
        assert_eq!(token_name(1), "TT 1");
        assert_eq!(token_symbol(1), "TT1");
        assert_eq!(token_name(31), "TT 31");
        assert_eq!(token_symbol(31), "TT31");
        assert_eq!(token_name(10), "TT 10");
        assert_eq!(token_symbol(99_999_999), "TT99999999");
        assert_eq!(token_symbol(99_999_999).len(), 10);
        assert_eq!(decimal(0), "0");
        assert_eq!(decimal(u32::MAX), "4294967295");
    }

    #[test]
    fn token_numbers() {
        assert!(!is_valid_token_number(0));
        assert!(is_valid_token_number(1));
        assert!(is_valid_token_number(99_999_999));
        assert!(!is_valid_token_number(100_000_000));
    }

    #[test]
    fn metadata_uris() {
        let id = "A".repeat(43);
        assert!(is_metadata_uri(format!("https://arweave.net/{id}").as_bytes()));
        assert!(is_metadata_uri(
            b"https://arweave.net/abcdefghijklmnopqrstuvwxyzABCDEFGHIJ-_01234"
        ));
        assert!(!is_metadata_uri(format!("https://arweave.net/{}", "A".repeat(42)).as_bytes()));
        assert!(!is_metadata_uri(format!("https://arweave.net/{}", "A".repeat(44)).as_bytes()));
        assert!(!is_metadata_uri(format!("http://arweave.net/{id}A").as_bytes()));
        assert!(!is_metadata_uri(format!("https://bench.markets/{}", "A".repeat(41)).as_bytes()));
        assert!(!is_metadata_uri(format!("https://arweave.net/{}=", "A".repeat(42)).as_bytes()));
        assert!(!is_metadata_uri(format!("https://arweave.net/{}/", "A".repeat(42)).as_bytes()));
        assert!(!is_metadata_uri(b""));
    }

    #[test]
    fn wallet_keys() {
        // The ed25519 base point (compressed: 0x58, then 0x66 repeated).
        let mut base = [0x66u8; 32];
        base[0] = 0x58;
        assert!(is_wallet_key(&Pubkey::new_from_array(base)));
        for _ in 0..32 {
            use solana_sdk::signer::{keypair::Keypair, Signer};
            assert!(is_wallet_key(&Keypair::new().pubkey()));
        }
        // Program addresses never are.
        for seed in 0u8..32 {
            let (pda, _) = Pubkey::find_program_address(&[b"sale_vault", &[seed; 32]], &crate::ID);
            assert!(!is_wallet_key(&pda));
        }
        // y = 2 has no x on the curve.
        let mut off = [0u8; 32];
        off[0] = 2;
        assert!(!is_wallet_key(&Pubkey::new_from_array(off)));
    }

    #[test]
    fn wsol_order() {
        assert!(sorts_before_wsol(&Pubkey::new_from_array([0u8; 32])));
        assert!(!sorts_before_wsol(&WSOL_MINT));
        // Wrapped SOL's bytes start 0x06 0x9b.
        assert_eq!(&WSOL_MINT.to_bytes()[..2], &[0x06, 0x9b]);
        let mut after = WSOL_MINT.to_bytes();
        after[1] = 0x9c;
        assert!(!sorts_before_wsol(&Pubkey::new_from_array(after)));
        let mut before = WSOL_MINT.to_bytes();
        before[1] = 0x9a;
        assert!(sorts_before_wsol(&Pubkey::new_from_array(before)));
    }
}
