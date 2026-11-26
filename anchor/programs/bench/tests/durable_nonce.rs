//! Signatures that can't be kept for later (the audit's finding S001,
//! 2026-11-26). A durable-nonce transaction can be signed now and sent at
//! any time later, so a copied signing session could collect the owner's
//! signature on one and use it after the session has ended. The steps the
//! owner's wallet authorizes refuse it: `close_sale`, and the two key steps
//! Bench approves, `register_pull_key` and `start_pull_key_recovery`. The
//! runtime treats a transaction as a durable-nonce one exactly when its first
//! instruction is the System Program's `AdvanceNonceAccount`, and that's
//! what they refuse.

mod common;

use bench::{BenchError, SalePhase};
use common::launchpad::*;
use common::*;
use solana_sdk::{
    instruction::InstructionError,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::TransactionError,
};

const SOL: u64 = LAMPORTS_PER_SOL;

/// A nonce account that Bench's payer advances (any key could be its
/// authority: an attacker would use their own).
fn nonce_account(env: &mut Env) -> Pubkey {
    let nonce = Keypair::new();
    let authority = env.payer.pubkey();
    create_nonce_account(env, &nonce, &authority);
    nonce.pubkey()
}

/// A token whose owner has a pull key and one deposit: all a close needs.
fn closable() -> Launchpad {
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.register_pull_key();
    pad
}

/// The control: the test chain runs durable-nonce transactions, so the
/// refusals below are the program's own.
#[test]
fn a_durable_nonce_transaction_lands_otherwise() {
    let mut env = Env::new();
    let nonce = nonce_account(&mut env);
    let before = stored_nonce(&env, &nonce);
    let to = Pubkey::new_unique();
    let payer = env.payer.pubkey();
    ok(send_on_nonce(&mut env, &nonce, &[transfer_ix(&payer, &to, SOL)], &[]));
    assert_eq!(env.balance(&to), SOL);
    // The nonce moved on, so the same transaction can't land twice.
    assert_ne!(stored_nonce(&env, &nonce), before);
}

#[test]
fn a_close_signed_on_a_nonce_is_refused() {
    let mut pad = closable();
    let owner = pad.owner.insecure_clone();
    let nonce = nonce_account(&mut pad.env);
    fails_bench(
        send_on_nonce(&mut pad.env, &nonce, &[close_sale_ix(&owner.pubkey())], &[&owner]),
        1,
        BenchError::DurableNonceRefused,
    );
    assert_eq!(pad.state().phase, SalePhase::Open);
    // The same close, with a recent blockhash, lands.
    ok(pad.try_close());
    assert_eq!(pad.state().phase, SalePhase::Closed);
}

#[test]
fn a_first_key_signed_on_a_nonce_is_refused() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let nonce = nonce_account(&mut env);
    let approval_ix = env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
    let (proof_ix, proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    let register = register_ix(&env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
    fails_bench(
        send_on_nonce(&mut env, &nonce, &[approval_ix, proof_ix, register], &[&owner]),
        3,
        BenchError::DurableNonceRefused,
    );
    assert!(env.pull_keys(&owner.pubkey()).is_none());
    ok(env.register(&owner, &passkey));
}

#[test]
fn a_replacement_signed_on_a_nonce_is_refused() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let k1 = SoftPasskey::from_seed("k1");
    ok(env.register(&owner, &k1));
    let o = owner.pubkey();
    let replacement = SoftPasskey::from_seed("replacement");
    let nonce = nonce_account(&mut env);
    let approval_ix = env.key_approval_ix(&o, &replacement.key(), REPLACEMENT);
    let (proof_ix, proof) = env.proof(&replacement, &o, &replacement.key(), &Opts::default());
    let start = start_recovery_ix(&o, replacement.key(), proof);
    fails_bench(
        send_on_nonce(&mut env, &nonce, &[approval_ix, proof_ix, start], &[&owner]),
        3,
        BenchError::DurableNonceRefused,
    );
    assert!(!env.pull_keys(&o).unwrap().recovery_pending());
    ok(env.start_recovery(&owner, &replacement));
}

/// What's refused is the nonce instruction in first place, however the
/// transaction's blockhash was chosen.
#[test]
fn the_nonce_instruction_first_is_refused_with_a_recent_blockhash_too() {
    let mut pad = closable();
    let owner = pad.owner.insecure_clone();
    let nonce = nonce_account(&mut pad.env);
    let payer = pad.env.payer.pubkey();
    fails_bench(
        pad.env.send(&[advance_nonce_ix(&nonce, &payer), close_sale_ix(&owner.pubkey())], &[&owner]),
        1,
        BenchError::DurableNonceRefused,
    );
    // With bytes after the instruction's tag, which the runtime still reads
    // as the nonce instruction: refused by the System Program or by the
    // close, but never a close.
    let mut longer = advance_nonce_ix(&nonce, &payer);
    longer.data.push(0xFF);
    match pad.env.send(&[longer, close_sale_ix(&owner.pubkey())], &[&owner]) {
        Ok(meta) => panic!("closed: {}", meta.logs.join("\n")),
        Err(failed) => match failed.err {
            TransactionError::InstructionError(0, _) => {}
            TransactionError::InstructionError(1, InstructionError::Custom(code))
                if code == bench_code(BenchError::DurableNonceRefused) => {}
            other => panic!("unexpected {other:?}"),
        },
    }
    assert_eq!(pad.state().phase, SalePhase::Open);
}

/// Anything else first leaves the steps alone.
#[test]
fn other_first_instructions_are_fine() {
    let mut pad = closable();
    let owner = pad.owner.insecure_clone();
    ok(pad.env.send(&[filler_ix(), close_sale_ix(&owner.pubkey())], &[&owner]));
    assert_eq!(pad.state().phase, SalePhase::Closed);

    // A System Program transfer first, before a first key.
    let mut env = Env::new();
    let owner = Keypair::new();
    let passkey = SoftPasskey::from_seed("k1");
    let payer = env.payer.pubkey();
    let transfer = transfer_ix(&payer, &Pubkey::new_unique(), SOL);
    let approval_ix = env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
    let (proof_ix, proof) = env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    let register = register_ix(&payer, &owner.pubkey(), passkey.key(), proof);
    ok(env.send(&[transfer, approval_ix, proof_ix, register], &[&owner]));
    assert!(env.pull_keys(&owner.pubkey()).is_some());
}
