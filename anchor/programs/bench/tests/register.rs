//! `register_pull_key`: the owner's first passkey, with the wallet's signature,
//! Bench's approval of the passkey (since 2026-11-26, the audit's finding
//! H003) and a proof by the new passkey. Covers the refusals of
//! spike/scripts/13-pull-passkey.ts that apply to registration, and those of
//! Bench's approval.

mod common;

use anchor_lang::error::ErrorCode as AnchorError;
use bench::{BenchError, ClientData};
use common::*;
use solana_sdk::instruction::Instruction;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signer};

/// Bench's approval of `key`, then the proof and the register instruction for
/// `owner` and `key`, the proof signed by `signer`.
fn register_ixs(
    env: &mut Env,
    owner: &Keypair,
    key: [u8; 33],
    signer: &SoftPasskey,
    opts: &Opts,
) -> (Instruction, Instruction, Instruction) {
    let approval_ix = env.key_approval_ix(&owner.pubkey(), &key, FIRST_KEY);
    let (proof_ix, proof) = env.proof(signer, &owner.pubkey(), &key, opts);
    (approval_ix, proof_ix, register_ix(&env.payer.pubkey(), &owner.pubkey(), key, proof))
}

fn try_register(env: &mut Env, owner: &Keypair, passkey: &SoftPasskey, opts: Opts) -> TxResult {
    let (approval_ix, proof_ix, ix) = register_ixs(env, owner, passkey.key(), passkey, &opts);
    env.send(&[approval_ix, proof_ix, ix], &[owner])
}

/// The proof and register instruction alone, and Bench's approval of the key
/// as a message to sign: for the tests of the approval itself.
fn without_approval(env: &mut Env, owner: &Keypair, passkey: &SoftPasskey) -> (Instruction, Instruction) {
    let (proof_ix, proof) = env.proof(passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    (proof_ix, register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof))
}

#[test]
fn registers_the_first_key_and_bench_pays() {
    let mut env = Env::new();
    let owner = Keypair::new(); // no SOL: Bench's payer pays the fee and the rent
    let passkey = SoftPasskey::from_seed("k1");
    ok(env.register(&owner, &passkey));

    let pull_keys = env.pull_keys(&owner.pubkey()).unwrap();
    assert_eq!(pull_keys.owner, owner.pubkey());
    assert_eq!(pull_keys.registered(), &[passkey.key()]);
    assert_eq!(pull_keys.key_count, 1);
    assert_eq!(pull_keys.counter, 0);
    assert!(!pull_keys.recovery_pending());
    assert_eq!(pull_keys.recovery_key, [0u8; 33]);

    let account = env.svm.get_account(&pull_keys_pda(&owner.pubkey())).unwrap();
    assert_eq!(account.data.len(), 223);
    assert_eq!(account.lamports, env.svm.minimum_balance_for_rent_exemption(223));
    assert_eq!(env.svm.get_balance(&owner.pubkey()).unwrap_or(0), 0);
}

#[test]
fn accepts_chrome_and_other_client_data_formats() {
    let mut env = Env::new();
    let chrome = Opts {
        extra: CHROME_EXTRA_MEMBER.to_string(),
        ..Opts::default()
    };
    let other = Opts {
        extra: ",\"topOrigin\":\"http://localhost:3000\"".to_string(),
        ..Opts::default()
    };
    for (opts, expected) in [(chrome, "chrome"), (other, "raw")] {
        let owner = Keypair::new();
        let passkey = SoftPasskey::from_seed(expected);
        let (approval_ix, proof_ix, ix) = register_ixs(&mut env, &owner, passkey.key(), &passkey, &opts);
        let (_, proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &opts);
        match (&proof.client_data, expected) {
            (ClientData::ChromeExtra, "chrome") | (ClientData::Raw(_), "raw") => {}
            (code, _) => panic!("unexpected format code {code:?}"),
        }
        ok(env.send(&[approval_ix, proof_ix, ix], &[&owner]));
        assert_eq!(env.pull_keys(&owner.pubkey()).unwrap().registered(), &[passkey.key()]);
    }
}

#[test]
fn refuses_a_proof_over_another_challenge() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let someone = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let approval_ix = env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
    // Signed for another owner.
    let (proof_ix, proof) = env.proof(&passkey, &someone.pubkey(), &passkey.key(), &Opts::default());
    let ix = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
    fails_bench(
        env.send(&[approval_ix.clone(), proof_ix, ix], &[&owner]),
        2,
        BenchError::WrongPasskeyChallenge,
    );

    // Signed with another expiry than the one sent.
    let (proof_ix, mut proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    proof.expires_at += 1;
    let ix = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
    fails_bench(env.send(&[approval_ix, proof_ix, ix], &[&owner]), 2, BenchError::WrongPasskeyChallenge);
}

#[test]
fn refuses_expired_and_long_lived_proofs() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let expired = Opts {
        expires_in: -1,
        ..Opts::default()
    };
    let too_long = Opts {
        expires_in: 301,
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, expired), 2, BenchError::ApprovalExpired);
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, too_long), 2, BenchError::ApprovalTooLong);
    // The limits themselves are fine.
    for expires_in in [0, 300] {
        let opts = Opts {
            expires_in,
            ..Opts::default()
        };
        ok(try_register(&mut env, &Keypair::new(), &passkey, opts));
    }
}

#[test]
fn refuses_without_user_presence_and_verification() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    for flags in [0x01, 0x04, 0x00] {
        let opts = Opts {
            flags,
            ..Opts::default()
        };
        fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 2, BenchError::PasskeyNotVerified);
    }
}

#[test]
fn refuses_a_signed_message_shorter_than_webauthn_s() {
    // The precompile verifies whatever message the passkey signed. Bench then
    // requires WebAuthn's: at least 37 bytes of authenticator data, then the
    // 32-byte hash of the client data. Anything shorter is refused before a
    // byte of it is read.
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let owner = Keypair::new();
    let (_, proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    let attempt = |env: &mut Env, len: usize| {
        let approval_ix = env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
        let message = vec![FLAGS_UP_UV; len];
        let signature = passkey.sign(&message);
        let check = secp256r1_ix(secp256r1_data(&passkey.key(), &signature, &message, 1, 0xFFFF));
        let ix = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof.clone());
        env.send(&[approval_ix, check, ix], &[&owner])
    };
    for len in [0, 37, 68] {
        fails_bench(attempt(&mut env, len), 2, BenchError::BadPasskeyMessage);
    }
    // At 69 bytes the length is right, and it is the challenge that's wrong.
    fails_bench(attempt(&mut env, 69), 2, BenchError::WrongPasskeyChallenge);
}

#[test]
fn refuses_client_data_from_another_site() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    // Made on another origin, sent as the standard format: the rebuilt client data doesn't match.
    let standard = Opts {
        origin: "https://evil.example".to_string(),
        ..Opts::default()
    };
    fails_bench(
        try_register(&mut env, &Keypair::new(), &passkey, standard),
        2,
        BenchError::WrongPasskeyChallenge,
    );
    // Sent in full (Raw): the origin after the challenge isn't Bench's.
    let raw = Opts {
        origin: "https://evil.example".to_string(),
        extra: ",\"x\":1".to_string(),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, raw), 2, BenchError::WrongClientData);
    // A Raw suffix that names Bench's origin only as a prefix of a longer one.
    let longer = Opts {
        origin: format!("{ORIGIN}.evil.example"),
        extra: ",\"x\":1".to_string(),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, longer), 2, BenchError::WrongClientData);
}

#[test]
fn refuses_a_format_code_that_does_not_match() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    // Chrome's extra member signed, but the standard code sent.
    let opts = Opts {
        extra: CHROME_EXTRA_MEMBER.to_string(),
        client_data: Some(ClientData::Standard),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 2, BenchError::WrongPasskeyChallenge);
    // The standard format signed, but the Chrome code sent.
    let opts = Opts {
        client_data: Some(ClientData::ChromeExtra),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 2, BenchError::WrongPasskeyChallenge);
}

#[test]
fn the_check_must_be_directly_before() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");

    let owner = Keypair::new();
    let (approval_ix, proof_ix, ix) = register_ixs(&mut env, &owner, passkey.key(), &passkey, &Opts::default());
    // Something in between: the proof isn't directly before.
    fails_bench(
        env.send(&[approval_ix.clone(), filler_ix(), ix.clone()], &[&owner]),
        2,
        BenchError::MissingPasskeySignature,
    );
    // Something between Bench's approval and the proof.
    fails_bench(
        env.send(&[approval_ix.clone(), filler_ix(), proof_ix.clone(), ix.clone()], &[&owner]),
        3,
        BenchError::MissingKeyApproval,
    );
    // The two swapped.
    fails_bench(
        env.send(&[proof_ix.clone(), approval_ix.clone(), ix.clone()], &[&owner]),
        2,
        BenchError::MissingKeyApproval,
    );
    // After instead of before.
    fails_bench(
        env.send(&[ix.clone(), approval_ix.clone(), proof_ix.clone()], &[&owner]),
        0,
        BenchError::MissingKeyApproval,
    );
    // Missing.
    fails_bench(env.send(&[ix.clone()], &[&owner]), 0, BenchError::MissingKeyApproval);
    fails_bench(env.send(&[filler_ix(), proof_ix, ix], &[&owner]), 2, BenchError::MissingKeyApproval);
}

#[test]
fn refuses_two_signatures_in_one_check() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let opts = Opts {
        count: 2,
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 2, BenchError::BadPasskeySignature);
}

#[test]
fn refuses_offsets_into_other_instructions() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    // Index 1 is the check itself here, so the precompile accepts it; the program must not.
    let opts = Opts {
        index: 1,
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 2, BenchError::BadPasskeySignature);
}

#[test]
fn the_precompile_rejects_high_s_and_bad_signatures() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let high_s = Opts {
        high_s: true,
        ..Opts::default()
    };
    fails_at(try_register(&mut env, &Keypair::new(), &passkey, high_s), 1);
    let tampered = Opts {
        tamper: true,
        ..Opts::default()
    };
    fails_at(try_register(&mut env, &Keypair::new(), &passkey, tampered), 1);
    // And the same assertion, unchanged, passes.
    ok(try_register(&mut env, &Keypair::new(), &passkey, Opts::default()));
}

#[test]
fn refuses_a_proof_by_another_key() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let key = SoftPasskey::from_seed("k1").key();
    let other = SoftPasskey::from_seed("k2");
    let (approval_ix, proof_ix, ix) = register_ixs(&mut env, &owner, key, &other, &Opts::default());
    fails_bench(env.send(&[approval_ix, proof_ix, ix], &[&owner]), 2, BenchError::WrongPasskey);
}

#[test]
fn registers_only_once() {
    let mut env = Env::new();
    let owner = Keypair::new();
    ok(env.register(&owner, &SoftPasskey::from_seed("k1")));
    fails_in_use(env.register(&owner, &SoftPasskey::from_seed("k2")), 2, &pull_keys_pda(&owner.pubkey()));
    assert_eq!(
        env.pull_keys(&owner.pubkey()).unwrap().registered(),
        &[SoftPasskey::from_seed("k1").key()]
    );
}

#[test]
fn needs_the_owners_signature() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let (approval_ix, proof_ix, ix) = register_ixs(&mut env, &owner, passkey.key(), &passkey, &Opts::default());
    let ix = unsigned(ix, &owner.pubkey());
    fails_with(env.send(&[approval_ix, proof_ix, ix], &[]), 2, AnchorError::AccountNotSigner as u32);
}

#[test]
fn needs_the_global_settings() {
    let mut env = Env::bare();
    let owner = Keypair::new();
    fails_with(
        env.register(&owner, &SoftPasskey::from_seed("k1")),
        2,
        AnchorError::AccountNotInitialized as u32,
    );
}

#[test]
fn needs_the_instructions_sysvar() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let (approval_ix, proof_ix, mut ix) = register_ixs(&mut env, &owner, passkey.key(), &passkey, &Opts::default());
    let fake = Keypair::new().pubkey();
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == INSTRUCTIONS_SYSVAR_ID {
            meta.pubkey = fake;
        }
    }
    fails_bench(env.send(&[approval_ix, proof_ix, ix], &[&owner]), 2, BenchError::WrongSysvar);
}

// ------------------------------------------------------------ Bench's approval

/// The audit's finding H003: the wallet's signature and a key's own proof,
/// as a copied signing session could make for a software key of its own,
/// were enough before. Now they aren't, and with no pull key there is no
/// close and no pull.
#[test]
fn the_wallet_and_a_proof_alone_register_nothing() {
    let mut env = Env::new();
    env.ensure_test_approver();
    let owner = Keypair::new();
    let attackers_key = SoftPasskey::from_seed("a key the attacker made");
    let (proof_ix, ix) = without_approval(&mut env, &owner, &attackers_key);
    fails_bench(env.send(&[proof_ix, ix], &[&owner]), 1, BenchError::MissingKeyApproval);
    // Their own Ed25519 approval in Bench's place.
    let attacker = Keypair::new();
    let message = key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &attackers_key.key(), FIRST_KEY, env.now() + 240);
    let theirs = signed_ed25519_ix(&attacker, &message);
    let (proof_ix, ix) = without_approval(&mut env, &owner, &attackers_key);
    fails_bench(env.send(&[theirs, proof_ix, ix], &[&owner]), 2, BenchError::WrongApprovalSigner);
    assert!(env.pull_keys(&owner.pubkey()).is_none());
    // With Bench's approval, the same key registers.
    ok(env.register(&owner, &attackers_key));
}

#[test]
fn needs_the_approval_signer_set() {
    let mut env = Env::new();
    assert!(!env.global().has_approval_signer());
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let message = key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, env.now() + 240);
    let approval_ix = signed_ed25519_ix(&test_approver(), &message);
    let (proof_ix, ix) = without_approval(&mut env, &owner, &passkey);
    fails_bench(env.send(&[approval_ix, proof_ix, ix], &[&owner]), 2, BenchError::ApprovalSignerNotSet);
}

/// An approval for exactly this owner, key, step and program, and nothing else.
#[test]
fn refuses_an_approval_of_something_else() {
    let mut env = Env::new();
    env.ensure_test_approver();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let expires_at = env.now() + 240;
    let attempt = |env: &mut Env, message: Vec<u8>| {
        let approval_ix = signed_ed25519_ix(&test_approver(), &message);
        let (proof_ix, ix) = without_approval(env, &owner, &passkey);
        env.send(&[approval_ix, proof_ix, ix], &[&owner])
    };
    let other_key = SoftPasskey::from_seed("k2").key();
    let someone = Keypair::new().pubkey();
    let elsewhere = Pubkey::new_unique();
    let cases: Vec<(Vec<u8>, BenchError)> = vec![
        (
            key_approval_preimage(&PROGRAM_ID, &someone, &passkey.key(), FIRST_KEY, expires_at),
            BenchError::ApprovalNotForThisWallet,
        ),
        (
            key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &other_key, FIRST_KEY, expires_at),
            BenchError::ApprovalNotForThisKey,
        ),
        (
            key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), REPLACEMENT, expires_at),
            BenchError::BadKeyApproval,
        ),
        (
            key_approval_preimage(&elsewhere, &owner.pubkey(), &passkey.key(), FIRST_KEY, expires_at),
            BenchError::BadKeyApproval,
        ),
        (
            key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, expires_at)[..125].to_vec(),
            BenchError::BadKeyApproval,
        ),
        (
            [key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, expires_at), vec![0]].concat(),
            BenchError::BadKeyApproval,
        ),
        // A deposit approval for the owner's wallet is no key approval.
        (approval_preimage(&PROGRAM_ID, &owner.pubkey(), &elsewhere, expires_at), BenchError::BadKeyApproval),
        // The same 126 bytes under another domain: whatever else Bench's
        // approval key may sign one day at that length isn't a key approval.
        (
            {
                let mut message = key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, expires_at);
                message[0] ^= 1;
                message
            },
            BenchError::BadKeyApproval,
        ),
    ];
    for (message, error) in cases {
        fails_bench(attempt(&mut env, message), 2, error);
    }
    assert!(env.pull_keys(&owner.pubkey()).is_none());
}

#[test]
fn refuses_expired_and_long_lived_approvals() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let attempt = |env: &mut Env, expires_in: i64| {
        let owner = Keypair::new();
        let approval_ix = env.key_approval_ix_in(&owner.pubkey(), &passkey.key(), FIRST_KEY, expires_in);
        let (proof_ix, ix) = without_approval(env, &owner, &passkey);
        env.send(&[approval_ix, proof_ix, ix], &[&owner])
    };
    fails_bench(attempt(&mut env, -1), 2, BenchError::KeyApprovalExpired);
    fails_bench(attempt(&mut env, 301), 2, BenchError::KeyApprovalTooLong);
    // The limits themselves are fine.
    ok(attempt(&mut env, 0));
    ok(attempt(&mut env, 300));
}

/// The approval must verify exactly one signature, all inside its own
/// instruction, so the bytes the program reads are the ones verified.
#[test]
fn refuses_an_approval_that_verifies_something_else() {
    let mut env = Env::new();
    env.ensure_test_approver();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let approver = test_approver();
    let message = key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, env.now() + 240);
    let signature: [u8; 64] = approver.sign_message(&message).as_ref().try_into().unwrap();
    // Two signatures (the same one twice: the precompile accepts it), and
    // offsets that name instruction 0, which is this one (so does the precompile).
    for data in [
        ed25519_data(&approver.pubkey().to_bytes(), &signature, &message, 2, 0xFFFF),
        ed25519_data(&approver.pubkey().to_bytes(), &signature, &message, 1, 0),
    ] {
        let (proof_ix, ix) = without_approval(&mut env, &owner, &passkey);
        fails_bench(env.send(&[ed25519_ix(data), proof_ix, ix], &[&owner]), 2, BenchError::BadApprovalSignature);
    }
    // A signature that doesn't verify fails in the precompile.
    let mut bad = signature;
    bad[0] ^= 1;
    let (proof_ix, ix) = without_approval(&mut env, &owner, &passkey);
    let data = ed25519_data(&approver.pubkey().to_bytes(), &bad, &message, 1, 0xFFFF);
    fails_at(env.send(&[ed25519_ix(data), proof_ix, ix], &[&owner]), 0);
    assert!(env.pull_keys(&owner.pubkey()).is_none());
}

/// Each of the three instruction indices on its own (the independent review,
/// 2026-11-27): anything but `0xFFFF` is refused, even 0, which names this
/// very instruction and so passes the precompile.
#[test]
fn refuses_an_approval_with_any_one_index_elsewhere() {
    let mut env = Env::new();
    env.ensure_test_approver();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let approver = test_approver();
    let message = key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, env.now() + 240);
    let signature: [u8; 64] = approver.sign_message(&message).as_ref().try_into().unwrap();
    // The signature's, the key's and the message's instruction index sit at
    // bytes 4, 8 and 14 of the precompile's data.
    for at in [4usize, 8, 14] {
        let mut data = ed25519_data(&approver.pubkey().to_bytes(), &signature, &message, 1, 0xFFFF);
        data[at..at + 2].copy_from_slice(&0u16.to_le_bytes());
        let (proof_ix, ix) = without_approval(&mut env, &owner, &passkey);
        fails_bench(env.send(&[ed25519_ix(data), proof_ix, ix], &[&owner]), 2, BenchError::BadApprovalSignature);
    }
    assert!(env.pull_keys(&owner.pubkey()).is_none());
    ok(env.register(&owner, &passkey));
}

/// A rotated approval key: approvals by the old one stop working.
#[test]
fn follows_the_approval_signers_rotation() {
    let mut env = Env::new();
    env.ensure_test_approver();
    let next = Keypair::new();
    let admin = env.admin.insecure_clone();
    ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &next.pubkey())], &[&admin]));
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    fails_bench(env.register(&owner, &passkey), 2, BenchError::WrongApprovalSigner);
    let message = key_approval_preimage(&PROGRAM_ID, &owner.pubkey(), &passkey.key(), FIRST_KEY, env.now() + 240);
    let (proof_ix, ix) = without_approval(&mut env, &owner, &passkey);
    ok(env.send(&[signed_ed25519_ix(&next, &message), proof_ix, ix], &[&owner]));
}
