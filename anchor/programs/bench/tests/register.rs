//! `register_pull_key`: the owner's first passkey, with the wallet's signature
//! and a proof by the new passkey. Covers the refusals of
//! spike/scripts/13-pull-passkey.ts that apply to registration.

mod common;

use anchor_lang::error::ErrorCode as AnchorError;
use bench::{BenchError, ClientData};
use common::*;
use solana_sdk::signature::{Keypair, Signer};

/// The proof and register instructions for `owner` and `key`, signed by `signer`.
fn register_ixs(
    env: &Env,
    owner: &Keypair,
    key: [u8; 33],
    signer: &SoftPasskey,
    opts: &Opts,
) -> (solana_sdk::instruction::Instruction, solana_sdk::instruction::Instruction) {
    let (proof_ix, proof) = env.proof(signer, &owner.pubkey(), &key, opts);
    (proof_ix, register_ix(&env.payer.pubkey(), &owner.pubkey(), key, proof))
}

fn try_register(env: &mut Env, owner: &Keypair, passkey: &SoftPasskey, opts: Opts) -> TxResult {
    let (proof_ix, ix) = register_ixs(env, owner, passkey.key(), passkey, &opts);
    env.send(&[proof_ix, ix], &[owner])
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
        let (proof_ix, ix) = register_ixs(&env, &owner, passkey.key(), &passkey, &opts);
        let (_, proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &opts);
        match (&proof.client_data, expected) {
            (ClientData::ChromeExtra, "chrome") | (ClientData::Raw(_), "raw") => {}
            (code, _) => panic!("unexpected format code {code:?}"),
        }
        ok(env.send(&[proof_ix, ix], &[&owner]));
        assert_eq!(env.pull_keys(&owner.pubkey()).unwrap().registered(), &[passkey.key()]);
    }
}

#[test]
fn refuses_a_proof_over_another_challenge() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let someone = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    // Signed for another owner.
    let (proof_ix, proof) = env.proof(&passkey, &someone.pubkey(), &passkey.key(), &Opts::default());
    let ix = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
    fails_bench(env.send(&[proof_ix, ix], &[&owner]), 1, BenchError::WrongPasskeyChallenge);

    // Signed with another expiry than the one sent.
    let (proof_ix, mut proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    proof.expires_at += 1;
    let ix = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
    fails_bench(env.send(&[proof_ix, ix], &[&owner]), 1, BenchError::WrongPasskeyChallenge);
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
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, expired), 1, BenchError::ApprovalExpired);
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, too_long), 1, BenchError::ApprovalTooLong);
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
        fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 1, BenchError::PasskeyNotVerified);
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
        let message = vec![FLAGS_UP_UV; len];
        let signature = passkey.sign(&message);
        let check = secp256r1_ix(secp256r1_data(&passkey.key(), &signature, &message, 1, 0xFFFF));
        let ix = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof.clone());
        env.send(&[check, ix], &[&owner])
    };
    for len in [0, 37, 68] {
        fails_bench(attempt(&mut env, len), 1, BenchError::BadPasskeyMessage);
    }
    // At 69 bytes the length is right, and it is the challenge that's wrong.
    fails_bench(attempt(&mut env, 69), 1, BenchError::WrongPasskeyChallenge);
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
        1,
        BenchError::WrongPasskeyChallenge,
    );
    // Sent in full (Raw): the origin after the challenge isn't Bench's.
    let raw = Opts {
        origin: "https://evil.example".to_string(),
        extra: ",\"x\":1".to_string(),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, raw), 1, BenchError::WrongClientData);
    // A Raw suffix that names Bench's origin only as a prefix of a longer one.
    let longer = Opts {
        origin: format!("{ORIGIN}.evil.example"),
        extra: ",\"x\":1".to_string(),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, longer), 1, BenchError::WrongClientData);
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
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 1, BenchError::WrongPasskeyChallenge);
    // The standard format signed, but the Chrome code sent.
    let opts = Opts {
        client_data: Some(ClientData::ChromeExtra),
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 1, BenchError::WrongPasskeyChallenge);
}

#[test]
fn the_check_must_be_directly_before() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");

    let owner = Keypair::new();
    let (proof_ix, ix) = register_ixs(&env, &owner, passkey.key(), &passkey, &Opts::default());
    // Something in between.
    fails_bench(
        env.send(&[proof_ix.clone(), filler_ix(), ix.clone()], &[&owner]),
        2,
        BenchError::MissingPasskeySignature,
    );
    // After instead of before.
    fails_bench(env.send(&[ix.clone(), proof_ix], &[&owner]), 0, BenchError::MissingPasskeySignature);
    // Missing.
    fails_bench(env.send(&[ix.clone()], &[&owner]), 0, BenchError::MissingPasskeySignature);
    fails_bench(env.send(&[filler_ix(), ix], &[&owner]), 1, BenchError::MissingPasskeySignature);
}

#[test]
fn refuses_two_signatures_in_one_check() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let opts = Opts {
        count: 2,
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 1, BenchError::BadPasskeySignature);
}

#[test]
fn refuses_offsets_into_other_instructions() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    // Index 0 is the check itself here, so the precompile accepts it; the program must not.
    let opts = Opts {
        index: 0,
        ..Opts::default()
    };
    fails_bench(try_register(&mut env, &Keypair::new(), &passkey, opts), 1, BenchError::BadPasskeySignature);
}

#[test]
fn the_precompile_rejects_high_s_and_bad_signatures() {
    let mut env = Env::new();
    let passkey = SoftPasskey::from_seed("k1");
    let high_s = Opts {
        high_s: true,
        ..Opts::default()
    };
    fails_at(try_register(&mut env, &Keypair::new(), &passkey, high_s), 0);
    let tampered = Opts {
        tamper: true,
        ..Opts::default()
    };
    fails_at(try_register(&mut env, &Keypair::new(), &passkey, tampered), 0);
    // And the same assertion, unchanged, passes.
    ok(try_register(&mut env, &Keypair::new(), &passkey, Opts::default()));
}

#[test]
fn refuses_a_proof_by_another_key() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let key = SoftPasskey::from_seed("k1").key();
    let other = SoftPasskey::from_seed("k2");
    let (proof_ix, ix) = register_ixs(&env, &owner, key, &other, &Opts::default());
    fails_bench(env.send(&[proof_ix, ix], &[&owner]), 1, BenchError::WrongPasskey);
}

#[test]
fn registers_only_once() {
    let mut env = Env::new();
    let owner = Keypair::new();
    ok(env.register(&owner, &SoftPasskey::from_seed("k1")));
    fails_in_use(env.register(&owner, &SoftPasskey::from_seed("k2")), 1, &pull_keys_pda(&owner.pubkey()));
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
    let (proof_ix, ix) = register_ixs(&env, &owner, passkey.key(), &passkey, &Opts::default());
    let ix = unsigned(ix, &owner.pubkey());
    fails_with(env.send(&[proof_ix, ix], &[]), 1, AnchorError::AccountNotSigner as u32);
}

#[test]
fn needs_the_global_settings() {
    let mut env = Env::bare();
    let owner = Keypair::new();
    fails_with(
        env.register(&owner, &SoftPasskey::from_seed("k1")),
        1,
        AnchorError::AccountNotInitialized as u32,
    );
}

#[test]
fn needs_the_instructions_sysvar() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let (proof_ix, mut ix) = register_ixs(&env, &owner, passkey.key(), &passkey, &Opts::default());
    let fake = Keypair::new().pubkey();
    for meta in ix.accounts.iter_mut() {
        if meta.pubkey == INSTRUCTIONS_SYSVAR_ID {
            meta.pubkey = fake;
        }
    }
    fails_bench(env.send(&[proof_ix, ix], &[&owner]), 1, BenchError::WrongSysvar);
}
