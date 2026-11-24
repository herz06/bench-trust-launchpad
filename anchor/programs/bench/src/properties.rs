//! Property tests of the program's pure code (step 10, part 2), with proptest.
//!
//! Each property runs from a fixed seed in `cargo test` (`settings`), so CI
//! never fails by chance. `PROPTEST_CASES=<n>` and `PROPTEST_RNG_SEED=<u64>`
//! (or `random`) give longer or other runs. A failure prints its case shrunk
//! to its smallest form, which then becomes a plain test.
//!
//! The references here are written apart from the code they check: limbs of
//! 32 bits instead of 64, division bit by bit, SHA-256 from the `sha2` crate
//! rather than Solana's, base64 from a bit buffer, and a JSON parser
//! (`serde_json`) for what a browser's clientDataJSON says.
//!
//! The payout's share, the template checks and the launch liquidity have
//! their properties beside them, at the end of `instructions/payout.rs`,
//! `fee_schedule.rs` and `instructions/settings.rs`.

use std::cmp::Ordering;

use anchor_lang::prelude::Pubkey;
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed};
use sha2::{Digest, Sha256};

use crate::math::{mul_div_floor, token_only_liquidity, U256};
use crate::passkey::{base64url_32, key_change_challenge, pull_challenge, pull_key_challenge, verify_webauthn, ClientData};
use crate::precompile::{own_signature, OwnSignature, THIS_INSTRUCTION};
use crate::{bench_share, PASSKEY_LEN};

/// The seed of every property's cases, unless `PROPTEST_RNG_SEED` says otherwise.
pub(crate) const SEED: u64 = 20_261_113;

/// `cases` cases from the fixed seed (see the module's comment for other runs),
/// and no file of past failures: a failure is turned into a plain test instead.
pub(crate) fn settings(cases: u32) -> Config {
    let cases = std::env::var("PROPTEST_CASES").ok().and_then(|v| v.parse().ok()).unwrap_or(cases);
    let rng_seed = match std::env::var("PROPTEST_RNG_SEED").ok().as_deref() {
        Some("random") => RngSeed::Random,
        Some(seed) => seed.parse().map(RngSeed::Fixed).unwrap_or(RngSeed::Fixed(SEED)),
        None => RngSeed::Fixed(SEED),
    };
    Config { cases, rng_seed, failure_persistence: None, ..Config::default() }
}

// ------------------------------------------------------------------ a reference integer

/// An unsigned integer of any size: little-endian 32-bit limbs, none of them
/// a leading zero.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Big(pub(crate) Vec<u32>);

impl Big {
    pub(crate) fn from_u128(n: u128) -> Self {
        Big((0..4).map(|i| (n >> (32 * i)) as u32).collect()).trimmed()
    }

    fn trimmed(mut self) -> Self {
        while self.0.last() == Some(&0) {
            self.0.pop();
        }
        self
    }

    pub(crate) fn mul(&self, other: &Big) -> Big {
        let mut out = vec![0u64; self.0.len() + other.0.len() + 1];
        for (i, &a) in self.0.iter().enumerate() {
            let mut carry = 0u64;
            for (j, &b) in other.0.iter().enumerate() {
                // At most (2^32 - 1)^2 + 2 * (2^32 - 1) = 2^64 - 1.
                let t = out[i + j] + u64::from(a) * u64::from(b) + carry;
                out[i + j] = t & 0xFFFF_FFFF;
                carry = t >> 32;
            }
            let mut k = i + other.0.len();
            while carry > 0 {
                let t = out[k] + carry;
                out[k] = t & 0xFFFF_FFFF;
                carry = t >> 32;
                k += 1;
            }
        }
        Big(out.into_iter().map(|limb| limb as u32).collect()).trimmed()
    }

    fn bits(&self) -> usize {
        self.0.last().map_or(0, |top| self.0.len() * 32 - top.leading_zeros() as usize)
    }

    fn bit(&self, i: usize) -> bool {
        self.0.get(i / 32).is_some_and(|limb| limb >> (i % 32) & 1 == 1)
    }

    /// `floor(self / d)` as bits, and the remainder; `d` must not be 0.
    pub(crate) fn div_u128(&self, d: u128) -> (Big, u128) {
        let mut quotient = vec![0u32; self.0.len().max(1)];
        let mut rest: u128 = 0;
        for i in (0..self.bits()).rev() {
            let carry = rest >> 127;
            rest = (rest << 1) | u128::from(self.bit(i));
            // With the bit shifted out, the true remainder is 2^128 more,
            // and so above any divisor.
            if carry == 1 || rest >= d {
                rest = rest.wrapping_sub(d);
                quotient[i / 32] |= 1 << (i % 32);
            }
        }
        (Big(quotient).trimmed(), rest)
    }

    pub(crate) fn to_u128(&self) -> Option<u128> {
        (self.bits() <= 128).then(|| self.0.iter().rev().fold(0u128, |n, &limb| (n << 32) | u128::from(limb)))
    }

    /// The 256-bit integer as the program's `U256`, if it fits.
    fn to_u256(&self) -> Option<U256> {
        if self.bits() > 256 {
            return None;
        }
        let limb = |i: usize| u128::from(self.0.get(i).copied().unwrap_or(0));
        let lo = limb(0) | limb(1) << 32 | limb(2) << 64 | limb(3) << 96;
        let hi = limb(4) | limb(5) << 32 | limb(6) << 64 | limb(7) << 96;
        Some(U256::new(hi, lo))
    }
}

impl Ord for Big {
    fn cmp(&self, other: &Self) -> Ordering {
        self.0.len().cmp(&other.0.len()).then_with(|| self.0.iter().rev().cmp(other.0.iter().rev()))
    }
}

impl PartialOrd for Big {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// u128s from every part of the range: small, around 2^64, and near the top.
fn wide() -> impl Strategy<Value = u128> {
    prop_oneof![
        any::<u128>(),
        0u128..1_000,
        (0u128..=u128::from(u64::MAX)),
        (u128::MAX - 1_000..=u128::MAX),
        (0u32..128).prop_map(|shift| 1u128 << shift),
        (1u32..128, any::<bool>()).prop_map(|(shift, up)| if up { (1u128 << shift) + 1 } else { (1u128 << shift) - 1 }),
    ]
}

proptest! {
    #![proptest_config(settings(2_000))]

    // ------------------------------------------------------------------ the wide math

    #[test]
    fn a_product_of_two_u128s_is_the_reference_product(a in wide(), b in wide()) {
        let product = Big::from_u128(a).mul(&Big::from_u128(b));
        prop_assert_eq!(Some(U256::mul_u128(a, b)), product.to_u256());
    }

    #[test]
    fn a_256_bit_product_by_a_u64_overflows_exactly_past_256_bits(a in wide(), b in wide(), m in any::<u64>()) {
        let product = Big::from_u128(a).mul(&Big::from_u128(b)).mul(&Big::from_u128(u128::from(m)));
        prop_assert_eq!(U256::mul_u128(a, b).checked_mul_u64(m), product.to_u256());
    }

    #[test]
    fn a_256_bit_quotient_is_the_reference_quotient_or_none(a in wide(), b in wide(), d in wide()) {
        let got = U256::mul_u128(a, b).checked_div_u128(d);
        if d == 0 {
            prop_assert_eq!(got, None);
        } else {
            let (quotient, _) = Big::from_u128(a).mul(&Big::from_u128(b)).div_u128(d);
            prop_assert_eq!(got, quotient.to_u128());
            prop_assert_eq!(mul_div_floor(a, b, d), quotient.to_u128());
        }
    }

    #[test]
    fn the_order_of_u256_is_the_order_of_their_values(a in wide(), b in wide(), c in wide(), d in wide()) {
        let (x, y) = (Big::from_u128(a).mul(&Big::from_u128(b)), Big::from_u128(c).mul(&Big::from_u128(d)));
        prop_assert_eq!(U256::mul_u128(a, b).cmp(&U256::mul_u128(c, d)), x.cmp(&y));
    }

    /// The launch's position never claims more tokens than it is given: DAMM
    /// v2 asks `L * (sqrt_max - sqrt_min) / (sqrt_min * sqrt_max)` tokens for
    /// liquidity L, rounded up, and the liquidity is the largest whole L that
    /// asks no more than `amount`.
    #[test]
    fn token_only_liquidity_never_backs_more_tokens_than_it_has(
        amount in prop_oneof![0u64..=crate::TOTAL_SUPPLY, any::<u64>()],
        // DAMM v2's prices lie between about 2^32 and 2^96; wider ones too.
        sqrt_min in prop_oneof![(1u128 << 32)..(1u128 << 96), 1u128..(1u128 << 70), 1u128..=u128::MAX / 2],
        width in prop_oneof![1u128..(1u128 << 96), 1u128..1_000_000, 1u128..=u128::MAX / 2],
    ) {
        let sqrt_max = sqrt_min + width;
        let have = Big::from_u128(u128::from(amount)).mul(&Big::from_u128(sqrt_min)).mul(&Big::from_u128(sqrt_max));
        let width_big = Big::from_u128(width);
        match token_only_liquidity(amount, sqrt_min, sqrt_max) {
            Some(liquidity) => {
                prop_assert!(Big::from_u128(liquidity).mul(&width_big) <= have, "the liquidity asks for more than the amount");
                if let Some(next) = liquidity.checked_add(1) {
                    prop_assert!(Big::from_u128(next).mul(&width_big) > have, "a larger liquidity would fit as well");
                }
            }
            None => {
                // Only where the product of amount and sqrt_min leaves 128
                // bits, or the result does.
                let fits_first = u128::from(amount).checked_mul(sqrt_min).is_some();
                let (quotient, _) = have.div_u128(width);
                prop_assert!(!fits_first || quotient.bits() > 128, "refused a liquidity that fits");
            }
        }
    }

    #[test]
    fn an_empty_or_upside_down_range_has_no_liquidity(amount in any::<u64>(), a in wide(), b in wide()) {
        let (high, low) = if a >= b { (a, b) } else { (b, a) };
        prop_assert_eq!(token_only_liquidity(amount, high, low), None);
    }

    // ------------------------------------------------------------------ the fee split

    #[test]
    fn bench_s_share_is_the_floor_of_half_and_the_owner_gets_the_rest(
        fees in prop_oneof![0u64..4_000_000, 0u64..100, any::<u64>()],
        bench_fees in prop_oneof![Just(0u64), 0u64..2_000_000, any::<u64>()],
        rent_minimum in prop_oneof![Just(890_880u64), 0u64..2_000_000],
    ) {
        let bench = bench_share(fees, bench_fees, rent_minimum);
        let owner = fees - bench;
        prop_assert!(bench == fees / 2 || bench == 0);
        prop_assert!(bench <= owner, "Bench never gets the odd lamport");
        prop_assert_eq!(bench + owner, fees);
        // Nothing for Bench only when there is no half, or its account
        // couldn't take it without staying below its rent minimum.
        let takes = fees / 2 > 0 && bench_fees.saturating_add(fees / 2) >= rent_minimum;
        prop_assert_eq!(bench == fees / 2 && fees / 2 > 0, takes);
    }
}

// ------------------------------------------------------------------ the precompiles' layout

/// A precompile instruction verifying one signature, with every part inside
/// it: the 16-byte header, then the signature, the key and the message, each
/// at its own place in a buffer of `len` bytes.
fn layout(signature: usize, key: usize, message: usize, message_len: usize, len: usize) -> Vec<u8> {
    let mut data = vec![0u8; len];
    data[0] = 1;
    let put = |data: &mut Vec<u8>, at: usize, value: usize| data[at..at + 2].copy_from_slice(&(value as u16).to_le_bytes());
    for (at, value) in [
        (2, signature),
        (4, THIS_INSTRUCTION),
        (6, key),
        (8, THIS_INSTRUCTION),
        (10, message),
        (12, message_len),
        (14, THIS_INSTRUCTION),
    ] {
        put(&mut data, at, value);
    }
    data
}

/// What the layout says, read the plain way: the reference for `own_signature`.
fn by_the_spec(data: &[u8], signature_len: usize, key_len: usize) -> Option<OwnSignature> {
    if data.len() < 16 || data[0] != 1 {
        return None;
    }
    let u16_at = |at: usize| data[at] as usize + 256 * data[at + 1] as usize;
    let inside = |offset: usize, len: usize| offset + len <= data.len();
    let own = [4, 8, 14].iter().all(|&at| u16_at(at) == 0xFFFF);
    let fits = inside(u16_at(2), signature_len) && inside(u16_at(6), key_len) && inside(u16_at(10), u16_at(12));
    (own && fits).then(|| OwnSignature { key_offset: u16_at(6), message_offset: u16_at(10), message_len: u16_at(12) })
}

/// The readers as they were before `own_signature` (part 1's tip, `33c5898`:
/// `load_approval_signature` and `load_passkey_signature`, the same lines with
/// 32 or 33 for the key): `Some((key, message))` where they returned the key
/// and the message, `None` where they refused.
fn old_reader(data: &[u8], key_len: usize) -> Option<(Vec<u8>, Vec<u8>)> {
    // Header: num_signatures (1), padding (1), then one 14-byte offsets struct.
    if !(data.len() >= 16 && data[0] == 1) {
        return None;
    }
    let field = |at: usize| usize::from(u16::from_le_bytes([data[at], data[at + 1]]));
    let (sig_offset, sig_ix) = (field(2), field(4));
    let (key_offset, key_ix) = (field(6), field(8));
    let (msg_offset, msg_len, msg_ix) = (field(10), field(12), field(14));
    if !(sig_ix == THIS_INSTRUCTION && key_ix == THIS_INSTRUCTION && msg_ix == THIS_INSTRUCTION) {
        return None;
    }
    let fits = |offset: usize, len: usize| offset.checked_add(len).is_some_and(|end| end <= data.len());
    if !(fits(sig_offset, 64) && fits(key_offset, key_len) && fits(msg_offset, msg_len)) {
        return None;
    }
    Some((data[key_offset..key_offset + key_len].to_vec(), data[msg_offset..msg_offset + msg_len].to_vec()))
}

/// What the readers return now, through `own_signature`.
fn new_reader(data: &[u8], key_len: usize) -> Option<(Vec<u8>, Vec<u8>)> {
    let signature = own_signature(data, 64, key_len)?;
    let message = &data[signature.message_offset..signature.message_offset + signature.message_len];
    Some((data[signature.key_offset..signature.key_offset + key_len].to_vec(), message.to_vec()))
}

/// Instruction data near the one layout: a valid one, then up to two bytes
/// changed, cut short or lengthened.
fn near_valid() -> impl Strategy<Value = (Vec<u8>, usize)> {
    (
        prop_oneof![Just(32usize), Just(PASSKEY_LEN)],
        0usize..64,
        0usize..40,
        prop::collection::vec((0usize..64, any::<u8>()), 0..3),
        -20isize..20,
    )
        .prop_map(|(key_len, extra, message_len, changes, resize)| {
            let len = 16 + 64 + key_len + message_len + extra;
            let mut data = layout(16, 16 + 64, 16 + 64 + key_len, message_len, len);
            for (at, byte) in changes {
                if let Some(slot) = data.get_mut(at) {
                    *slot = byte;
                }
            }
            data.resize((len as isize + resize).max(0) as usize, 0);
            (data, key_len)
        })
}

proptest! {
    #![proptest_config(settings(3_000))]

    #[test]
    fn any_bytes_are_read_by_the_layout_alone_and_never_panic(
        data in prop::collection::vec(any::<u8>(), 0..200),
        key_len in prop_oneof![Just(32usize), Just(PASSKEY_LEN)],
    ) {
        prop_assert_eq!(own_signature(&data, 64, key_len), by_the_spec(&data, 64, key_len));
        prop_assert_eq!(new_reader(&data, key_len), old_reader(&data, key_len));
    }

    /// The refactor changes nothing: the readers return what the old ones
    /// returned, and refuse what they refused.
    #[test]
    fn bytes_near_the_layout_are_read_as_the_old_readers_read_them((data, key_len) in near_valid()) {
        prop_assert_eq!(own_signature(&data, 64, key_len), by_the_spec(&data, 64, key_len));
        prop_assert_eq!(new_reader(&data, key_len), old_reader(&data, key_len));
    }

    #[test]
    fn a_valid_layout_is_read_back_exactly(
        key_len in prop_oneof![Just(32usize), Just(PASSKEY_LEN)],
        signature_at in 0usize..300,
        key_at in 0usize..300,
        message_at in 0usize..300,
        message_len in 0usize..300,
        slack in 0usize..10,
    ) {
        let end = (signature_at + 64).max(key_at + key_len).max(message_at + message_len).max(16) + slack;
        let data = layout(signature_at, key_at, message_at, message_len, end);
        // The parts may overlap the header or each other: the precompile reads
        // them where they are, and so does Bench.
        prop_assert_eq!(
            own_signature(&data, 64, key_len),
            Some(OwnSignature { key_offset: key_at, message_offset: message_at, message_len })
        );
        // One byte short, and the last part doesn't fit.
        if end - slack == data.len() {
            prop_assert_eq!(own_signature(&data[..data.len() - 1], 64, key_len), None);
        }
    }
}

// ------------------------------------------------------------------ passkeys: the challenges and WebAuthn

/// Base64url without padding, from a bit buffer.
fn base64url(bytes: &[u8]) -> String {
    let alphabet: Vec<char> = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".chars().collect();
    let mut out = String::new();
    let (mut buffer, mut held) = (0u32, 0u32);
    for &byte in bytes {
        buffer = (buffer << 8) | u32::from(byte);
        held += 8;
        while held >= 6 {
            held -= 6;
            out.push(alphabet[((buffer >> held) & 63) as usize]);
        }
    }
    if held > 0 {
        out.push(alphabet[((buffer << (6 - held)) & 63) as usize]);
    }
    out
}

fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

/// What a browser signs: authenticator data (the RP ID hash, the flags, the
/// signature counter, then `extra` bytes), followed by SHA-256 of the
/// clientDataJSON.
fn webauthn_message(flags: u8, extra: &[u8], client_data_json: &[u8]) -> Vec<u8> {
    let mut message = vec![7u8; 32];
    message.push(flags);
    message.extend_from_slice(&[0, 0, 0, 9]);
    message.extend_from_slice(extra);
    message.extend_from_slice(&sha256(&[client_data_json]));
    message
}

/// clientDataJSON from the challenge's closing quote on, as a format code
/// stands for it.
fn standard_tail(origin: &str) -> String {
    format!(r#"","origin":"{origin}","crossOrigin":false}}"#)
}

const CHROME: &str = r#","other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex""#;

/// What follows the origin in a clientDataJSON a browser (or anything else)
/// may write, one member at a time.
fn members() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            Just(r#","crossOrigin":false"#.to_string()),
            Just(r#","crossOrigin":true"#.to_string()),
            Just(r#","topOrigin":"https://elsewhere.example""#.to_string()),
            Just(r#","origin":"https://elsewhere.example""#.to_string()),
            Just(r#","type":"webauthn.create""#.to_string()),
            Just(CHROME.to_string()),
            "[a-z]{1,8}".prop_map(|key| format!(r#","{key}":1"#)),
        ],
        0..4,
    )
    .prop_map(|members| members.concat())
}

fn origins() -> impl Strategy<Value = String> {
    prop_oneof![Just("https://bench.markets".to_string()), "https://[a-z]{1,12}\\.[a-z]{2,4}"]
}

proptest! {
    #![proptest_config(settings(1_000))]

    #[test]
    fn the_challenge_is_encoded_as_base64url_without_padding(challenge in any::<[u8; 32]>()) {
        let encoded = base64url_32(&challenge);
        prop_assert_eq!(std::str::from_utf8(&encoded).unwrap(), base64url(&challenge));
    }

    #[test]
    fn each_challenge_is_sha256_of_its_documented_preimage(
        program in any::<[u8; 32]>(),
        wallet in any::<[u8; 32]>(),
        key in any::<[u8; PASSKEY_LEN]>(),
        action in any::<u8>(),
        counter in any::<u64>(),
        expires_at in any::<i64>(),
    ) {
        let (program_id, account) = (Pubkey::new_from_array(program), Pubkey::new_from_array(wallet));
        let (counter_le, expiry_le) = (counter.to_le_bytes(), expires_at.to_le_bytes());
        prop_assert_eq!(
            pull_challenge(&program_id, &account, counter, expires_at),
            sha256(&[b"bench-pull-v1", &program, &wallet, &counter_le, &expiry_le])
        );
        prop_assert_eq!(
            key_change_challenge(&program_id, &account, action, &key, counter, expires_at),
            sha256(&[b"bench-keychange-v1", &program, &wallet, &[action], &key, &counter_le, &expiry_le])
        );
        prop_assert_eq!(
            pull_key_challenge(&program_id, &account, &key, expires_at),
            sha256(&[b"bench-pullkey-v1", &program, &wallet, &key, &expiry_le])
        );
    }

    /// Whatever it is given, the check never panics.
    #[test]
    fn any_message_and_client_data_are_answered_without_panicking(
        message in prop::collection::vec(any::<u8>(), 0..120),
        challenge in any::<[u8; 32]>(),
        raw in prop::option::of(prop::collection::vec(any::<u8>(), 0..80)),
        chrome in any::<bool>(),
        origin in prop::collection::vec(any::<u8>(), 0..70),
    ) {
        let client_data = match raw {
            Some(bytes) => ClientData::Raw(bytes),
            None if chrome => ClientData::ChromeExtra,
            None => ClientData::Standard,
        };
        let _ = verify_webauthn(&message, &challenge, &client_data, &origin);
    }

    /// The check accepts a WebAuthn message over exactly the challenge, made
    /// on Bench's origin, with user presence and verification: whatever the
    /// format, and nothing else.
    #[test]
    fn webauthn_is_accepted_exactly_for_the_challenge_the_origin_and_both_flags(
        challenge in any::<[u8; 32]>(),
        other_challenge in any::<[u8; 32]>(),
        origin in origins(),
        other_origin in origins(),
        // An origin that starts as Bench's and goes on: refused all the same.
        longer in prop::option::of(prop_oneof![Just(".evil.example".to_string()), Just(":8443".to_string()), "[a-z0-9.]{1,6}"]),
        signs_other_origin in any::<bool>(),
        // The "anything else" format with another member before the origin, or
        // with Bench's origin where it belongs under another key.
        origin_not_first in prop::bool::weighted(0.15),
        other_key in prop::bool::weighted(0.15),
        flags in any::<u8>(),
        extra in prop::collection::vec(any::<u8>(), 0..40),
        format in 0u8..3,
        tail in members(),
        signs_other_challenge in prop::bool::weighted(0.2),
        cut in prop::option::weighted(0.1, 0usize..69),
    ) {
        let signed_challenge = if signs_other_challenge { other_challenge } else { challenge };
        let signed_origin = match (&longer, signs_other_origin) {
            (Some(rest), _) => format!("{origin}{rest}"),
            (None, true) => other_origin,
            (None, false) => origin.clone(),
        };
        let prefix = format!(r#"{{"type":"webauthn.get","challenge":"{}"#, base64url(&signed_challenge));
        let (client_data, signed_json) = match format {
            0 => (ClientData::Standard, format!("{prefix}{}", standard_tail(&signed_origin))),
            1 => {
                let json = format!(r#"{prefix}","origin":"{signed_origin}","crossOrigin":false{CHROME}}}"#);
                (ClientData::ChromeExtra, json)
            }
            _ => {
                let suffix = if origin_not_first {
                    format!(r#"","crossOrigin":false,"origin":"{signed_origin}"{tail}}}"#)
                } else if other_key {
                    format!(r#"","Origin":"{signed_origin}"{tail}}}"#)
                } else {
                    format!(r#"","origin":"{signed_origin}"{tail}}}"#)
                };
                (ClientData::Raw(suffix.as_bytes().to_vec()), format!("{prefix}{suffix}"))
            }
        };
        let mut message = webauthn_message(flags, &extra, signed_json.as_bytes());
        if let Some(len) = cut {
            message.truncate(len);
        }
        let accepted = verify_webauthn(&message, &challenge, &client_data, origin.as_bytes()).is_ok();
        // What a browser writes right after the origin for a page framed by
        // another site: refused since step 10, part 6.
        let framed = format == 2 && tail.starts_with(r#","crossOrigin":true"#);
        let expected = cut.is_none()
            && flags & 0x01 != 0
            && flags & 0x04 != 0
            && signed_challenge == challenge
            && signed_origin == origin
            && !(format == 2 && (origin_not_first || other_key))
            && !framed;
        prop_assert_eq!(accepted, expected);
    }

    /// What a JSON parser reads in the "anything else" format the program
    /// accepts (`ClientData::Raw`): a `webauthn.get` over the challenge with
    /// Bench's origin, unless a member after the origin repeats `type`,
    /// `challenge` or `origin`, which a parser that keeps the last value of a
    /// repeated key then reads instead. The program reads the bytes, not the
    /// JSON, so members after the origin are let through: a `topOrigin`, even
    /// a second `origin` (step 10, part 2: for the audit). All but
    /// `crossOrigin: true` right after the origin, which a browser writes when
    /// Bench's page is framed by another site: refused since step 10, part 6
    /// (decided 2026-11-13), as Bench's site refuses to be framed.
    #[test]
    fn what_the_anything_else_format_lets_through_reads_as_json(
        challenge in any::<[u8; 32]>(),
        tail in members(),
    ) {
        let origin = "https://bench.markets";
        let encoded = base64url(&challenge);
        let suffix = format!(r#"","origin":"{origin}"{tail}}}"#);
        let json = format!(r#"{{"type":"webauthn.get","challenge":"{encoded}{suffix}"#);
        let message = webauthn_message(0x05, &[], json.as_bytes());
        let checked = verify_webauthn(&message, &challenge, &ClientData::Raw(suffix.into_bytes()), origin.as_bytes());
        if tail.starts_with(r#","crossOrigin":true"#) {
            prop_assert!(checked.is_err());
            return Ok(());
        }
        prop_assert!(checked.is_ok());
        let value: serde_json::Value = serde_json::from_str(&json).expect("the members written here are JSON");
        let repeated = |key: &str| tail.contains(&format!(r#","{key}":"#));
        if !repeated("type") {
            prop_assert_eq!(value["type"].as_str(), Some("webauthn.get"));
        }
        if !repeated("challenge") {
            prop_assert_eq!(value["challenge"].as_str(), Some(encoded.as_str()));
        }
        if !repeated("origin") {
            prop_assert_eq!(value["origin"].as_str(), Some(origin));
        }
    }
}

/// The program never reads the authenticator data's RP ID hash: a passkey
/// can sign only on the domain it was made for (the browser holds it to
/// that), and the origin in the clientDataJSON is checked instead. Recorded
/// for the audit (step 10, part 2).
#[test]
fn the_rp_id_hash_is_not_read() {
    let challenge = [3u8; 32];
    let origin = "https://bench.markets";
    let json = format!(r#"{{"type":"webauthn.get","challenge":"{}{}"#, base64url(&challenge), standard_tail(origin));
    for rp_id_hash in [[7u8; 32], [0u8; 32], sha256(&[b"elsewhere.example"])] {
        let mut message = webauthn_message(0x05, &[], json.as_bytes());
        message[..32].copy_from_slice(&rp_id_hash);
        assert!(verify_webauthn(&message, &challenge, &ClientData::Standard, origin.as_bytes()).is_ok());
    }
}

/// What the "anything else" format lets through, as plain cases for the
/// audit: whether the program accepts it, and what a JSON parser then reads.
/// `crossOrigin: true` right after the origin, as a browser writes it for a
/// page framed by another site, is refused (step 10, part 6); written later,
/// as no browser writes it, it is let through like any other member.
#[test]
fn the_anything_else_format_takes_members_after_the_origin_but_not_a_framed_page() {
    let challenge = [5u8; 32];
    let origin = "https://bench.markets";
    let encoded = base64url(&challenge);
    for (tail, accepted, parsed_origin, cross_origin) in [
        (r#","crossOrigin":true"#, false, origin, Some(true)),
        (r#","crossOrigin":true,"topOrigin":"https://elsewhere.example""#, false, origin, Some(true)),
        (r#","crossOrigin":false,"topOrigin":"https://elsewhere.example""#, true, origin, Some(false)),
        (r#","topOrigin":"https://elsewhere.example","crossOrigin":true"#, true, origin, Some(true)),
        (r#","origin":"https://elsewhere.example""#, true, "https://elsewhere.example", None),
    ] {
        let suffix = format!(r#"","origin":"{origin}"{tail}}}"#);
        let json = format!(r#"{{"type":"webauthn.get","challenge":"{encoded}{suffix}"#);
        let message = webauthn_message(0x05, &[], json.as_bytes());
        let checked = verify_webauthn(&message, &challenge, &ClientData::Raw(suffix.into_bytes()), origin.as_bytes());
        assert_eq!(checked.is_ok(), accepted, "{json}");
        let value: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(value["origin"].as_str(), Some(parsed_origin), "{json}");
        assert_eq!(value["crossOrigin"].as_bool(), cross_origin);
    }
}
