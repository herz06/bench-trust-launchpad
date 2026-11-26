//! Instructions that read the instruction before them (a passkey or an
//! approval check) run only at the top level of a transaction, never when
//! another program calls them (`passkey::require_top_level`;
//! `docs/creator-withdrawal-model.md`, Connections 3 and Pull without warning
//! 1). `programs/cpi_probe` is that other program here: it passes the
//! instruction on unchanged, with the same signers.

mod common;

use bench::BenchError;
use common::dlmm::send_v1_signed;
use common::launchpad::*;
use common::*;
use solana_sdk::signature::{Keypair, Signer};

fn with_probe(mut pad: Launchpad) -> Launchpad {
    pad.env.svm.add_program(CPI_PROBE, &cpi_probe_bytes()).unwrap();
    pad
}

#[test]
fn a_pull_through_another_program_is_refused() {
    let (pad, _) = Launchpad::live(&[LAMPORTS_PER_SOL]);
    let mut pad = with_probe(pad);
    pad.set_treasury();
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.insecure_clone();
    let (check, approval) = pad.pull_approval(&Opts::default());
    let pull = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);

    // The same pull, valid in every other respect, called by the probe. (A
    // pull on DLMM Pro is larger than the 1,232 bytes of a legacy
    // transaction, so both go out as version 1 transactions, as Bench sends
    // them.)
    fails_bench(
        send_v1_signed(&mut pad, &payer, &[&owner], &[check.clone(), through_cpi(&pull)]),
        1,
        BenchError::NotTopLevel,
    );
    assert_eq!(pad.record().unwrap().pulls, 0);

    // Directly, it lands.
    ok(send_v1_signed(&mut pad, &payer, &[&owner], &[check, pull]));
    assert_eq!(pad.record().unwrap().pulls, 1);
}

#[test]
fn a_deposit_through_another_program_is_refused() {
    let mut pad = with_probe(Launchpad::new());
    let wallet = solana_sdk::signature::Keypair::new();
    pad.env.svm.airdrop(&wallet.pubkey(), 2 * LAMPORTS_PER_SOL).unwrap();
    let expires_at = pad.env.now() + 600;
    let approval = signed_ed25519_ix(
        &pad.approver,
        &approval_preimage(&PROGRAM_ID, &wallet.pubkey(), &pad.mint, expires_at),
    );
    let deposit = deposit_ix(&pad.env.payer.pubkey(), &wallet.pubkey(), &pad.owner.pubkey(), &pad.mint, LAMPORTS_PER_SOL);

    fails_bench(
        pad.env.send(&[approval.clone(), through_cpi(&deposit)], &[&wallet]),
        1,
        BenchError::NotTopLevel,
    );
    assert_eq!(pad.state().presale_total, 0);

    ok(pad.env.send(&[approval, deposit], &[&wallet]));
    assert_eq!(pad.state().presale_total, LAMPORTS_PER_SOL);
}

#[test]
fn a_key_registration_through_another_program_is_refused() {
    let mut pad = with_probe(Launchpad::new());
    let owner = pad.owner.insecure_clone();
    let passkey = SoftPasskey::from_seed("a member's passkey");
    let approval_ix = pad.env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
    let (proof_ix, proof) = pad.env.proof(&passkey, &owner.pubkey(), &passkey.key(), &Opts::default());
    let register = register_ix(&pad.env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);

    fails_bench(
        pad.env.send(&[approval_ix.clone(), proof_ix.clone(), through_cpi(&register)], &[&owner]),
        2,
        BenchError::NotTopLevel,
    );
    assert!(pad.env.pull_keys(&owner.pubkey()).is_none());

    ok(pad.env.send(&[approval_ix, proof_ix, register], &[&owner]));
    assert!(pad.env.pull_keys(&owner.pubkey()).is_some());
}

/// A member with `k1` registered, as Bench's site registers a first key.
fn registered(pad: &mut Launchpad) -> (Keypair, SoftPasskey) {
    let owner = Keypair::new();
    let k1 = SoftPasskey::from_seed("k1");
    ok(pad.env.register(&owner, &k1));
    (owner, k1)
}

#[test]
fn a_key_addition_through_another_program_is_refused() {
    let mut pad = with_probe(Launchpad::new());
    let (owner, k1) = registered(&mut pad);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    let (approval_ix, approval) = pad.env.approval(&k1, &o, ADD, &k2.key(), &Opts::default());
    let (proof_ix, proof) = pad.env.proof(&k2, &o, &k2.key(), &Opts::default());
    let add = add_ix(&o, k2.key(), approval, proof);

    fails_bench(
        pad.env.send(&[approval_ix.clone(), proof_ix.clone(), through_cpi(&add)], &[&owner]),
        2,
        BenchError::NotTopLevel,
    );
    assert_eq!(pad.env.pull_keys(&o).unwrap().registered(), &[k1.key()]);

    ok(pad.env.send(&[approval_ix, proof_ix, add], &[&owner]));
    assert_eq!(pad.env.pull_keys(&o).unwrap().registered(), &[k1.key(), k2.key()]);
}

#[test]
fn a_key_removal_through_another_program_is_refused() {
    let mut pad = with_probe(Launchpad::new());
    let (owner, k1) = registered(&mut pad);
    let o = owner.pubkey();
    let k2 = SoftPasskey::from_seed("k2");
    ok(pad.env.add(&owner, &k1, &k2));
    let (approval_ix, approval) = pad.env.approval(&k1, &o, REMOVE, &k2.key(), &Opts::default());
    let remove = remove_ix(&o, k2.key(), approval);

    fails_bench(
        pad.env.send(&[approval_ix.clone(), through_cpi(&remove)], &[&owner]),
        1,
        BenchError::NotTopLevel,
    );
    assert_eq!(pad.env.pull_keys(&o).unwrap().registered(), &[k1.key(), k2.key()]);

    ok(pad.env.send(&[approval_ix, remove], &[&owner]));
    assert_eq!(pad.env.pull_keys(&o).unwrap().registered(), &[k1.key()]);
}

#[test]
fn a_recovery_start_through_another_program_is_refused() {
    let mut pad = with_probe(Launchpad::new());
    let (owner, _k1) = registered(&mut pad);
    let o = owner.pubkey();
    let new = SoftPasskey::from_seed("a new phone's passkey");
    let approval_ix = pad.env.key_approval_ix(&o, &new.key(), REPLACEMENT);
    let (proof_ix, proof) = pad.env.proof(&new, &o, &new.key(), &Opts::default());
    let start = start_recovery_ix(&o, new.key(), proof);

    fails_bench(
        pad.env.send(&[approval_ix.clone(), proof_ix.clone(), through_cpi(&start)], &[&owner]),
        2,
        BenchError::NotTopLevel,
    );
    assert_eq!(pad.env.pull_keys(&o).unwrap().recovery_started_at, 0);

    ok(pad.env.send(&[approval_ix, proof_ix, start], &[&owner]));
    let pull_keys = pad.env.pull_keys(&o).unwrap();
    assert_ne!(pull_keys.recovery_started_at, 0);
    assert_eq!(pull_keys.recovery_key, new.key());
}

#[test]
fn a_recovery_cancel_through_another_program_is_refused() {
    let mut pad = with_probe(Launchpad::new());
    let (owner, k1) = registered(&mut pad);
    let o = owner.pubkey();
    let new = SoftPasskey::from_seed("a new phone's passkey");
    ok(pad.env.start_recovery(&owner, &new));
    let (approval_ix, approval) = pad.env.approval(&k1, &o, CANCEL, &new.key(), &Opts::default());
    let cancel = cancel_recovery_ix(&o, approval);

    // Only Bench's payer signs a cancel, as `Env::cancel_recovery` sends it.
    fails_bench(pad.env.send(&[approval_ix.clone(), through_cpi(&cancel)], &[]), 1, BenchError::NotTopLevel);
    assert_eq!(pad.env.pull_keys(&o).unwrap().recovery_key, new.key());

    ok(pad.env.send(&[approval_ix, cancel], &[]));
    assert_eq!(pad.env.pull_keys(&o).unwrap().recovery_started_at, 0);
}
