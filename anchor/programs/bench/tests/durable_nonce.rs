//! Signatures that can't be kept for later (the audit's finding S001,
//! 2026-11-26). A durable-nonce transaction can be signed now and sent at
//! any time later, so a copied signing session could collect the owner's
//! signature on one and use it after the session has ended. The steps the
//! owner's wallet authorizes refuse it: `close_sale`, the pull
//! (`dlmm_withdraw_all`, since the independent review of 2026-11-27) and
//! every key step the wallet signs: `register_pull_key`, `add_pull_key`,
//! `remove_pull_key` and `start_pull_key_recovery`. The runtime treats a
//! transaction as a durable-nonce one only when its first instruction is the
//! System Program's `AdvanceNonceAccount` (with a writable nonce account),
//! and any such first instruction is what they refuse.

mod common;

use bench::{BenchError, SalePhase};
use common::dlmm::{send_v1_on_nonce, send_v1_signed};
use common::launchpad::*;
use common::*;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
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

/// Adding and removing need a registered key's approval, current for at
/// most 300 s, but the wallet signs them too (since the independent review
/// of 2026-11-27).
#[test]
fn an_added_or_removed_key_signed_on_a_nonce_is_refused() {
    let mut env = Env::new();
    let owner = Keypair::new();
    let o = owner.pubkey();
    let k1 = SoftPasskey::from_seed("k1");
    ok(env.register(&owner, &k1));
    let k2 = SoftPasskey::from_seed("k2");
    let nonce = nonce_account(&mut env);

    let (approval_ix, approval) = env.approval(&k1, &o, ADD, &k2.key(), &Opts::default());
    let (proof_ix, proof) = env.proof(&k2, &o, &k2.key(), &Opts::default());
    let add = add_ix(&o, k2.key(), approval, proof);
    fails_bench(
        send_on_nonce(&mut env, &nonce, &[approval_ix, proof_ix, add], &[&owner]),
        3,
        BenchError::DurableNonceRefused,
    );
    assert_eq!(env.pull_keys(&o).unwrap().key_count, 1);
    ok(env.add(&owner, &k1, &k2));

    let (approval_ix, approval) = env.approval(&k2, &o, REMOVE, &k1.key(), &Opts::default());
    let remove = remove_ix(&o, k1.key(), approval);
    fails_bench(
        send_on_nonce(&mut env, &nonce, &[approval_ix, remove], &[&owner]),
        2,
        BenchError::DurableNonceRefused,
    );
    assert_eq!(env.pull_keys(&o).unwrap().key_count, 2);
    ok(env.remove(&owner, &k2, &k1.key()));
    assert_eq!(env.pull_keys(&o).unwrap().key_count, 1);
}

/// The pull, whose passkey approval the owner's device could be made to
/// sign for a time weeks ahead: on a nonce, it couldn't wait until then
/// (since the independent review of 2026-11-27).
#[test]
fn a_pull_signed_on_a_nonce_is_refused() {
    let (mut pad, _) = Launchpad::live(&[SOL]);
    pad.set_treasury();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let nonce = nonce_account(&mut pad.env);
    let (check, approval) = pad.pull_approval(&Opts::default());
    let pull = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
    // Version 1 transactions, as Bench sends a pull (a legacy one is too small).
    fails_bench(
        send_v1_on_nonce(&mut pad, &nonce, &payer, &[&owner], &[check.clone(), pull.clone()]),
        2,
        BenchError::DurableNonceRefused,
    );
    assert_eq!(pad.record().unwrap().pulls, 0);
    // The same approval, with a recent blockhash: the pull lands.
    ok(send_v1_signed(&mut pad, &payer, &[&owner], &[check, pull]));
    assert_eq!(pad.record().unwrap().pulls, 1);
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
    // as the nonce instruction: the System Program advances the nonce all the
    // same, and the close refuses it.
    let mut longer = advance_nonce_ix(&nonce, &payer);
    longer.data.push(0xFF);
    fails_bench(
        pad.env.send(&[longer, close_sale_ix(&owner.pubkey())], &[&owner]),
        1,
        BenchError::DurableNonceRefused,
    );
    assert_eq!(pad.state().phase, SalePhase::Open);
}

/// The close has no rule against being called by another program, so the
/// transaction's own first instruction is what's read: through a program
/// that calls it, on a nonce, it's refused all the same.
#[test]
fn a_close_through_another_program_on_a_nonce_is_refused() {
    let mut pad = closable();
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    let owner = pad.owner.insecure_clone();
    let nonce = nonce_account(&mut pad.env);
    let close = through_cpi(&close_sale_ix(&owner.pubkey()));
    fails_bench(
        send_on_nonce(&mut pad.env, &nonce, &[close.clone()], &[&owner]),
        1,
        BenchError::DurableNonceRefused,
    );
    assert_eq!(pad.state().phase, SalePhase::Open);
    // With a recent blockhash, the same call closes.
    ok(pad.env.send(&[close], &[&owner]));
    assert_eq!(pad.state().phase, SalePhase::Closed);
}

/// Anything else first leaves the steps alone.
#[test]
fn other_first_instructions_are_fine() {
    let mut pad = closable();
    let owner = pad.owner.insecure_clone();
    ok(pad.env.send(&[filler_ix(), close_sale_ix(&owner.pubkey())], &[&owner]));
    assert_eq!(pad.state().phase, SalePhase::Closed);

    // Another program's first instruction whose data starts as
    // `AdvanceNonceAccount`'s does: the compute budget's
    // SetLoadedAccountsDataSizeLimit (tag 4) of 64 MiB is 4, 0, 0, 0, 4. Only
    // the System Program's makes a durable nonce.
    let mut pad = closable();
    let owner = pad.owner.insecure_clone();
    let lookalike = Instruction {
        program_id: anchor_lang::prelude::pubkey!("ComputeBudget111111111111111111111111111111"),
        accounts: vec![],
        data: [vec![4u8], (64u32 * 1024 * 1024).to_le_bytes().to_vec()].concat(),
    };
    assert_eq!(&lookalike.data[..4], &[4, 0, 0, 0]);
    ok(pad.env.send(&[lookalike, close_sale_ix(&owner.pubkey())], &[&owner]));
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
