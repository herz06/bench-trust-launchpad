//! Golden vectors for the browser's passkey encoders (fork D's TS port of
//! spike/lib/passkey.ts): challenges, clientDataJSON, signature encodings and
//! the secp256r1 instruction, from fixed inputs and deterministic (RFC 6979)
//! signatures.
//!
//! The test checks that the program's own challenge functions agree, that the
//! precompile accepts the vector's instruction, and that the committed
//! `tests/fixtures/vectors.json` is current. Regenerate it with
//! `BENCH_WRITE_VECTORS=1 cargo test --test vectors`.

mod common;

use anchor_lang::prelude::borsh;
use bench::{ClientData, PasskeyApproval};
use common::*;
use serde_json::{json, Value};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/vectors.json");
const EXPIRES_AT: i64 = 1_800_000_120;
const COUNTER: u64 = 7;

fn borsh_hex<T: borsh::BorshSerialize>(value: &T) -> String {
    hex(&borsh::to_vec(value).unwrap())
}

fn vectors() -> Value {
    let owner = Pubkey::new_from_array(sha256(b"bench-golden-vector-owner"));
    let passkey = SoftPasskey::from_seed("bench-golden-vector-passkey");
    let key = passkey.key();
    let other_key = SoftPasskey::from_seed("bench-golden-vector-passkey-2").key();

    // The new key's proof.
    let proof_preimage = pull_key_preimage(&owner, &key, EXPIRES_AT);
    let proof_challenge = sha256(&proof_preimage);
    assert_eq!(
        bench::passkey::pull_key_challenge(&PROGRAM_ID, &owner, &key, EXPIRES_AT),
        proof_challenge,
        "program and vector disagree on the pull-key challenge"
    );
    assert_eq!(
        bench::passkey::base64url_32(&proof_challenge).as_slice(),
        base64url(&proof_challenge).as_bytes()
    );

    // The key-change approval: since 2026-11-28 only a recovery's cancel
    // (adding and removing keys were removed).
    let mut key_change = serde_json::Map::new();
    {
        let (name, action) = ("cancelRecovery", CANCEL);
        let preimage = key_change_preimage(&owner, action, &other_key, COUNTER, EXPIRES_AT);
        let challenge = sha256(&preimage);
        assert_eq!(
            bench::passkey::key_change_challenge(&PROGRAM_ID, &owner, action, &other_key, COUNTER, EXPIRES_AT),
            challenge,
            "program and vector disagree on the key-change challenge"
        );
        key_change.insert(
            name.to_string(),
            json!({
                "action": action,
                "keyHex": hex(&other_key),
                "counter": COUNTER,
                "expiresAt": EXPIRES_AT,
                "preimageHex": hex(&preimage),
                "challengeHex": hex(&challenge),
                "challengeBase64url": base64url(&challenge),
            }),
        );
    }

    // A pull's approval.
    let mint = Pubkey::new_from_array(sha256(b"bench-golden-vector-mint"));
    let pull_preimage = common::pulls::pull_preimage(&mint, COUNTER, EXPIRES_AT);
    let pull_challenge = sha256(&pull_preimage);
    assert_eq!(
        bench::passkey::pull_challenge(&PROGRAM_ID, &mint, COUNTER, EXPIRES_AT),
        pull_challenge,
        "program and vector disagree on the pull challenge"
    );
    let pull = json!({
        "mint": mint.to_string(),
        "counter": COUNTER,
        "expiresAt": EXPIRES_AT,
        "preimageHex": hex(&pull_preimage),
        "challengeHex": hex(&pull_challenge),
        "challengeBase64url": base64url(&pull_challenge),
    });

    // One assertion over the proof challenge, in each clientDataJSON format.
    let standard = client_data_json(&proof_challenge, ORIGIN, "");
    let chrome = client_data_json(&proof_challenge, ORIGIN, CHROME_EXTRA_MEMBER);
    let other = client_data_json(&proof_challenge, ORIGIN, ",\"topOrigin\":\"http://localhost:3000\"");
    let codes = [
        client_data_for(&standard, &proof_challenge, ORIGIN),
        client_data_for(&chrome, &proof_challenge, ORIGIN),
        client_data_for(&other, &proof_challenge, ORIGIN),
    ];
    assert_eq!(codes[0], ClientData::Standard);
    assert_eq!(codes[1], ClientData::ChromeExtra);
    let ClientData::Raw(raw_suffix) = &codes[2] else {
        panic!("expected the Raw format");
    };

    let a = assertion(&passkey, &proof_challenge, &Opts::default());
    assert_eq!(a.client_data_json, standard);
    let high_s = flip_s(&a.signature);
    let data = secp256r1_data(&key, &a.signature, &a.message, 1, 0xFFFF);
    let approval = PasskeyApproval {
        expires_at: EXPIRES_AT,
        client_data: ClientData::Standard,
    };

    // A trusted-sale deposit approval, signed with a test approval key whose
    // Ed25519 secret is SHA-256 of a public seed (test data, not a secret).
    let approval_secret = sha256(b"bench-golden-vector-approval-key");
    let approver = Keypair::new_from_array(approval_secret);
    // Its seed is published here, so the program refuses it as the approval
    // signer or Bench's payer.
    assert_eq!(bench::PUBLISHED_TEST_KEYS, [approver.pubkey()]);
    let depositor = Pubkey::new_from_array(sha256(b"bench-golden-vector-depositor"));
    let mint = Pubkey::new_from_array(sha256(b"bench-golden-vector-mint"));
    // The order's seal: no limit, with a secret from a public seed (test data).
    let level = common::fill::NO_LIMIT;
    let order_secret = sha256(b"bench-golden-vector-order-secret");
    let seal = common::fill::seal(&mint, &depositor, level, &order_secret);
    assert_eq!(seal, bench::fill::seal_of(&mint, &depositor, level, &order_secret), "program and vector disagree on the seal");
    let approval_message = approval_preimage_sealed(&PROGRAM_ID, &depositor, &mint, EXPIRES_AT, &seal);
    assert_eq!(
        bench::approval::approval_message(&PROGRAM_ID, &depositor, &mint, EXPIRES_AT, &seal).as_slice(),
        approval_message.as_slice(),
        "program and vector disagree on the deposit approval message"
    );
    let approval_signature: [u8; 64] = approver.sign_message(&approval_message).as_ref().try_into().unwrap();
    let ed25519 = ed25519_data(
        &approver.pubkey().to_bytes(),
        &approval_signature,
        &approval_message,
        1,
        0xFFFF,
    );

    // Bench's approval of a pull key (since 2026-11-26): the vector's passkey
    // as the owner's first key, signed with the same test approval key.
    let key_approval_message = key_approval_preimage(&PROGRAM_ID, &owner, &key, FIRST_KEY, EXPIRES_AT);
    assert_eq!(
        bench::approval::key_approval_message(&PROGRAM_ID, &owner, &key, FIRST_KEY, EXPIRES_AT).as_slice(),
        key_approval_message.as_slice(),
        "program and vector disagree on the key approval message"
    );
    let replacement_message = key_approval_preimage(&PROGRAM_ID, &owner, &key, REPLACEMENT, EXPIRES_AT);
    let key_approval_signature: [u8; 64] = approver.sign_message(&key_approval_message).as_ref().try_into().unwrap();
    let key_approval_ed25519 = ed25519_data(
        &approver.pubkey().to_bytes(),
        &key_approval_signature,
        &key_approval_message,
        1,
        0xFFFF,
    );

    json!({
        "about": "Golden vectors for Bench's pull-key passkey encoders. Generated by anchor/programs/bench/tests/vectors.rs; regenerate with BENCH_WRITE_VECTORS=1 cargo test --test vectors. The test passkey's private key is SHA-256 of a public seed string: test data, not a secret.",
        "programId": PROGRAM_ID.to_string(),
        "owner": owner.to_string(),
        "origin": ORIGIN,
        "rpId": RP_ID,
        "passkey": {
            "seed": "bench-golden-vector-passkey",
            "testPrivateKeyHex": hex(&passkey.secret()),
            "publicKeyHex": hex(&key),
            "uncompressedHex": hex(&passkey.uncompressed()),
            "spkiHex": hex(&passkey.spki()),
        },
        "pullKeyProof": {
            "keyHex": hex(&key),
            "expiresAt": EXPIRES_AT,
            "preimageHex": hex(&proof_preimage),
            "challengeHex": hex(&proof_challenge),
            "challengeBase64url": base64url(&proof_challenge),
        },
        "pull": pull,
        "keyChange": key_change,
        "assertion": {
            "of": "pullKeyProof",
            "flags": FLAGS_UP_UV,
            "authenticatorDataHex": hex(&a.authenticator_data),
            "clientDataJSON": {
                "standard": standard,
                "chromeExtra": chrome,
                "other": other,
            },
            "clientDataBorshHex": {
                "standard": borsh_hex(&codes[0]),
                "chromeExtra": borsh_hex(&codes[1]),
                "other": borsh_hex(&codes[2]),
            },
            "otherSuffix": String::from_utf8(raw_suffix.clone()).unwrap(),
            "messageHex": hex(&a.message),
            "signatureHex": hex(&a.signature),
            "signatureDerHex": hex(&der_signature(&a.signature)),
            "highSSignatureHex": hex(&high_s),
            "highSSignatureDerHex": hex(&der_signature(&high_s)),
            "secp256r1InstructionDataHex": hex(&data),
        },
        "passkeyApprovalBorshHex": borsh_hex(&approval),
        "depositApproval": {
            "approvalKeySeed": "bench-golden-vector-approval-key",
            "testApprovalSecretHex": hex(&approval_secret),
            "approvalPublicKey": approver.pubkey().to_string(),
            "wallet": depositor.to_string(),
            "mint": mint.to_string(),
            "expiresAt": EXPIRES_AT,
            "levelLamports": level.to_string(),
            "orderSecretHex": hex(&order_secret),
            "sealHex": hex(&seal),
            "messageHex": hex(&approval_message),
            "signatureHex": hex(&approval_signature),
            "ed25519InstructionDataHex": hex(&ed25519),
        },
        "keyApproval": {
            "of": "depositApproval's approval key, the vector's owner and passkey",
            "owner": owner.to_string(),
            "keyHex": hex(&key),
            "expiresAt": EXPIRES_AT,
            "firstKey": {
                "step": FIRST_KEY,
                "messageHex": hex(&key_approval_message),
                "signatureHex": hex(&key_approval_signature),
                "ed25519InstructionDataHex": hex(&key_approval_ed25519),
            },
            "replacement": {
                "step": REPLACEMENT,
                "messageHex": hex(&replacement_message),
            },
        },
    })
}

#[test]
fn golden_vectors_are_current() {
    let vectors = vectors();
    if std::env::var("BENCH_WRITE_VECTORS").as_deref() == Ok("1") {
        std::fs::create_dir_all(std::path::Path::new(FIXTURE).parent().unwrap()).unwrap();
        std::fs::write(FIXTURE, serde_json::to_string_pretty(&vectors).unwrap() + "\n").unwrap();
        return;
    }
    let committed: Value = serde_json::from_str(
        &std::fs::read_to_string(FIXTURE).expect("tests/fixtures/vectors.json missing: run with BENCH_WRITE_VECTORS=1"),
    )
    .unwrap();
    assert_eq!(
        committed, vectors,
        "tests/fixtures/vectors.json is stale: regenerate with BENCH_WRITE_VECTORS=1"
    );
}

#[test]
fn the_precompile_accepts_the_vector_instruction() {
    let mut env = Env::bare();
    let vectors = vectors();
    let data = hex_decode(vectors["assertion"]["secp256r1InstructionDataHex"].as_str().unwrap());
    ok(env.send(&[secp256r1_ix(data.clone())], &[]));
    // And refuses it with the high S.
    let high_s = hex_decode(vectors["assertion"]["highSSignatureHex"].as_str().unwrap());
    let mut bad = data;
    bad[16..80].copy_from_slice(&high_s);
    fails_at(env.send(&[secp256r1_ix(bad)], &[]), 0);
}

#[test]
fn the_precompile_accepts_the_key_approval_vector() {
    let mut env = Env::bare();
    let vectors = vectors();
    let data = hex_decode(vectors["keyApproval"]["firstKey"]["ed25519InstructionDataHex"].as_str().unwrap());
    ok(env.send(&[ed25519_ix(data.clone())], &[]));
    let mut bad = data;
    let last = bad.len() - 1;
    bad[last] ^= 1;
    fails_at(env.send(&[ed25519_ix(bad)], &[]), 0);
}

#[test]
fn the_precompile_accepts_the_deposit_approval_vector() {
    let mut env = Env::bare();
    let vectors = vectors();
    let data = hex_decode(vectors["depositApproval"]["ed25519InstructionDataHex"].as_str().unwrap());
    ok(env.send(&[ed25519_ix(data.clone())], &[]));
    // And refuses it once a message byte changes.
    let mut bad = data;
    let last = bad.len() - 1;
    bad[last] ^= 1;
    fails_at(env.send(&[ed25519_ix(bad)], &[]), 0);
}
