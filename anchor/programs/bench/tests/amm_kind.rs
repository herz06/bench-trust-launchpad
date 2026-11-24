//! Two AMMs side by side (`docs/dlmm-pro.md`, section 2, item 1;
//! `docs/docs-index.md`, step 11, part 1): the settings say which AMM new
//! launches go to, and each launch record says which AMM its token is on.
//! Both are one byte out of spare room, 0 for DAMM v2, so every account from
//! before reads as DAMM v2. DAMM v2's five pool instructions refuse the other
//! AMM by name.
//!
//! No instruction can set either byte to DLMM Pro yet, so the tests write the
//! byte into the account, at the offset the layout gives it.

mod common;

use bench::{BenchError, AMM_DAMM_V2, AMM_DLMM_PRO};
use common::launchpad::*;
use common::*;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::Signer;

const SOL: u64 = LAMPORTS_PER_SOL;

/// Where `Global.launch_amm` sits in the settings account: the first byte of
/// what was spare room, after the 8-byte discriminator and 337 bytes of
/// fields.
const GLOBAL_LAUNCH_AMM: usize = 345;
/// Where `LaunchRecord.amm` sits in a launch record: the first byte of what
/// was spare room, after the 8-byte discriminator and 132 bytes of fields.
const RECORD_AMM: usize = 140;

fn set_byte(pad: &mut Launchpad, address: Pubkey, offset: usize, value: u8) {
    let mut account = pad.env.svm.get_account(&address).unwrap();
    account.data[offset] = value;
    pad.env.svm.set_account(address, account).unwrap();
}

#[test]
fn accounts_keep_their_size_and_read_as_damm_v2() {
    let (pad, _) = Launchpad::damm_live(&[SOL]);
    assert_eq!(AMM_DAMM_V2, 0);
    assert_eq!(AMM_DLMM_PRO, 1);

    // The settings: 362 bytes as before, the byte zero, read as DAMM v2.
    let global = pad.env.svm.get_account(&global_pda()).unwrap();
    assert_eq!(global.data.len(), 362);
    assert_eq!(global.data[GLOBAL_LAUNCH_AMM], 0);
    assert_eq!(pad.env.global().launch_amm, AMM_DAMM_V2);
    assert_eq!(pad.env.global().reserved, [0u8; 16]);

    // The launch record: 191 bytes as before, written as DAMM v2 by `launch`.
    let record_address = pad.addresses().launch_record;
    let raw = pad.env.svm.get_account(&record_address).unwrap();
    assert_eq!(raw.data.len(), 191);
    assert_eq!(raw.data[RECORD_AMM], 0);
    let record = pad.record().unwrap();
    assert_eq!(record.amm, AMM_DAMM_V2);
    assert_eq!(record.reserved, [0u8; 50]);
}

#[test]
fn the_bytes_are_where_the_layout_puts_them() {
    let (mut pad, _) = Launchpad::damm_live(&[SOL]);
    set_byte(&mut pad, global_pda(), GLOBAL_LAUNCH_AMM, AMM_DLMM_PRO);
    assert_eq!(pad.env.global().launch_amm, AMM_DLMM_PRO);
    // Nothing else of the settings moved.
    assert!(pad.env.global().launches_open);
    assert_eq!(pad.env.global().starting_market_cap, M0);
    assert_eq!(pad.env.global().reserved, [0u8; 16]);

    let record_address = pad.addresses().launch_record;
    let before = pad.record().unwrap();
    set_byte(&mut pad, record_address, RECORD_AMM, AMM_DLMM_PRO);
    let after = pad.record().unwrap();
    assert_eq!(after.amm, AMM_DLMM_PRO);
    assert_eq!(after.pool, before.pool);
    assert_eq!(after.pulls, before.pulls);
    assert_eq!(after.last_pull_at, before.last_pull_at);
    assert_eq!(after.reserved, [0u8; 50]);
}

#[test]
fn a_launch_runs_only_while_new_launches_go_to_damm_v2() {
    let mut pad = Launchpad::damm_new();
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();

    // The settings name the other AMM: `launch` is refused, and nothing is
    // created.
    set_byte(&mut pad, global_pda(), GLOBAL_LAUNCH_AMM, AMM_DLMM_PRO);
    fails_bench(try_launch(&mut pad, &payer, RENT_BUDGET), 1, BenchError::WrongLaunchAmm);
    assert!(pad.record().is_none());
    assert_eq!(pad.state().phase, bench::SalePhase::Closed);

    // Back to DAMM v2: the same launch lands.
    set_byte(&mut pad, global_pda(), GLOBAL_LAUNCH_AMM, AMM_DAMM_V2);
    send_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, bench::SalePhase::Live);
    assert_eq!(pad.record().unwrap().amm, AMM_DAMM_V2);
}

#[test]
fn a_live_token_isnt_touched_by_the_switch() {
    // The switch is about new launches: a token already live on DAMM v2
    // keeps pulling and claiming whatever the settings say.
    let (mut pad, _) = Launchpad::damm_live(&[SOL]);
    let holder = pad.trader();
    pad.buy(&holder, 2 * SOL);
    set_byte(&mut pad, global_pda(), GLOBAL_LAUNCH_AMM, AMM_DLMM_PRO);
    let collected = pad.collect();
    assert!(collected.bench_gained > 0);
    let claimed = pad.claim();
    assert!(claimed.owner_gained > 0);
    let pulled = pad.pull();
    assert!(pulled.owner_gained > SOL);
}

#[test]
fn damm_v2_instructions_take_only_a_token_on_damm_v2() {
    let (mut pad, _) = Launchpad::damm_live(&[SOL]);
    let holder = pad.trader();
    pad.buy(&holder, 2 * SOL);
    let record_address = pad.addresses().launch_record;
    let owner_before = pad.env.balance(&pad.owner.pubkey());
    let bench_before = pad.env.balance(&bench_fees_pda());

    // A record that names the other AMM: each of the four is refused before
    // it touches anything. (`withdraw_all` is instruction 1, after the
    // passkey check; the others are instruction 0.)
    set_byte(&mut pad, record_address, RECORD_AMM, AMM_DLMM_PRO);
    fails_bench(pad.try_pull(), 1, BenchError::WrongAmm);
    fails_bench(pad.try_claim(), 0, BenchError::WrongAmm);
    fails_bench(pad.try_collect(), 0, BenchError::WrongAmm);
    fails_bench(pad.try_reseed(), 0, BenchError::WrongAmm);
    assert_eq!(pad.env.balance(&pad.owner.pubkey()), owner_before);
    assert_eq!(pad.env.balance(&bench_fees_pda()), bench_before);
    assert_eq!(pad.record().unwrap().pulls, 0);

    // Back on DAMM v2, the same token claims and pulls as ever.
    set_byte(&mut pad, record_address, RECORD_AMM, AMM_DAMM_V2);
    let claimed = pad.claim();
    assert!(claimed.owner_gained > 0);
    let pulled = pad.pull();
    assert!(pulled.owner_gained > SOL);
    assert_eq!(pad.record().unwrap().pulls, 1);
}
