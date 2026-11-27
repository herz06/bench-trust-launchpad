//! Which AMM a token is on (`docs/dlmm-pro.md`, section 2, item 1). Since
//! release B the program knows one AMM, Meteora DLMM Pro, and every launch
//! record it creates says so (`amm`, `AMM_DLMM_PRO`). A record that holds 0
//! there is one of devnet's retired tokens, which launched on DAMM v2; no
//! instruction that touches a pool takes it (`retired_tokens.rs`).
//!
//! The settings' byte that said which AMM new launches went to is retired
//! (`Global.retired_switch`), and so are the 76 bytes that held DAMM v2's
//! config and template (`Global.retired`): nothing reads them, and every
//! write of the settings carries them back as they were. Both AMM bytes came
//! out of spare room, so the accounts keep their sizes, and these tests hold
//! the layout: no instruction leads to the retired states, so the tests write
//! them into the accounts.

mod common;

use bench::{Global, LaunchRecord, SalePhase, AMM_DLMM_PRO};
use common::dlmm::*;
use common::launchpad::*;
use common::*;
use solana_sdk::pubkey::Pubkey;

const SOL: u64 = LAMPORTS_PER_SOL;

/// Where `Global.retired_switch` sits in the settings account: the byte that
/// was `launch_amm`, the first of what was spare room, after the 8-byte
/// discriminator and 337 bytes of fields.
const GLOBAL_RETIRED_SWITCH: usize = 345;
/// Where `Global.retired` sits: the 76 bytes after the two switches, where
/// DAMM v2's config, the starting market cap, its price, the launch liquidity
/// and the fee step were.
const GLOBAL_RETIRED: std::ops::Range<usize> = 172..248;
/// Where `LaunchRecord.amm` sits in a launch record: the first byte of what
/// was spare room, after the 8-byte discriminator and 132 bytes of fields.
const RECORD_AMM: usize = 140;

fn set_byte(pad: &mut Launchpad, address: Pubkey, offset: usize, value: u8) {
    let mut account = pad.env.svm.get_account(&address).unwrap();
    account.data[offset] = value;
    pad.env.svm.set_account(address, account).unwrap();
}

fn bytes(pad: &Launchpad, address: &Pubkey) -> Vec<u8> {
    pad.env.svm.get_account(address).unwrap().data
}

#[test]
fn accounts_keep_their_size_and_a_new_record_says_dlmm_pro() {
    let (pad, _) = Launchpad::live(&[SOL]);
    assert_eq!(AMM_DLMM_PRO, 1);

    // The settings: 362 bytes as before; the retired bytes all zero in an
    // account created since.
    let global = bytes(&pad, &global_pda());
    assert_eq!(global.len(), 362);
    assert_eq!(global[GLOBAL_RETIRED_SWITCH], 0);
    assert!(global[GLOBAL_RETIRED].iter().all(|byte| *byte == 0));
    let settings = pad.env.global();
    assert_eq!((settings.retired, settings.retired_switch), ([0u8; 76], 0));
    assert_eq!(settings.reserved, [0u8; 16]);

    // The launch record: 191 bytes as before, written as DLMM Pro's by the
    // launch.
    let raw = bytes(&pad, &launch_record_pda(&pad.mint));
    assert_eq!(raw.len(), 191);
    assert_eq!(raw[RECORD_AMM], AMM_DLMM_PRO);
    let record = pad.record().unwrap();
    assert_eq!(record.amm, AMM_DLMM_PRO);
    assert_eq!(record.filled_total, pad.state().presale_total);
    assert_eq!(record.parked_tokens, 0);
    assert_eq!(record.reserved, [0u8; 34]);
}

#[test]
fn the_bytes_are_where_the_layout_puts_them() {
    let (mut pad, _) = Launchpad::live(&[SOL]);

    // Written into the account, read as the fields ...
    set_byte(&mut pad, global_pda(), GLOBAL_RETIRED_SWITCH, 1);
    for offset in GLOBAL_RETIRED {
        set_byte(&mut pad, global_pda(), offset, (offset - GLOBAL_RETIRED.start) as u8 + 1);
    }
    let settings = pad.env.global();
    assert_eq!(settings.retired_switch, 1);
    assert_eq!(settings.retired, core::array::from_fn::<u8, 76, _>(|i| i as u8 + 1));
    // ... and nothing else of the settings moved.
    assert!(settings.launches_open);
    // Frozen: launches open only on a frozen template (the first review's H017).
    assert!(settings.template_frozen);
    assert!(settings.has_treasury());
    assert_eq!(settings.reserved, [0u8; 16]);

    // The other way round: the fields, written as the program writes them,
    // land on those bytes.
    pad.rewrite::<Global>(global_pda(), |global| {
        global.retired = [0xab; 76];
        global.retired_switch = 7;
    });
    let global = bytes(&pad, &global_pda());
    assert!(global[GLOBAL_RETIRED].iter().all(|byte| *byte == 0xab));
    assert_eq!(global[GLOBAL_RETIRED_SWITCH], 7);
    assert_eq!(global[GLOBAL_RETIRED.start - 1], 1, "template_frozen");
    assert_eq!(global[GLOBAL_RETIRED.start - 2], 1, "launches_open");
    assert_eq!(&global[GLOBAL_RETIRED.end..GLOBAL_RETIRED.end + 32], settings.treasury.as_ref());

    // The launch record's byte.
    let record_address = launch_record_pda(&pad.mint);
    let before = pad.record().unwrap();
    set_byte(&mut pad, record_address, RECORD_AMM, 0);
    let after = pad.record().unwrap();
    assert_eq!(after.amm, 0);
    assert_eq!((after.pool, after.position), (before.pool, before.position));
    assert_eq!((after.pulls, after.last_pull_at), (before.pulls, before.last_pull_at));
    assert_eq!(after.filled_total, before.filled_total);
    assert_eq!(after.parked_tokens, before.parked_tokens);
    assert_eq!(after.reserved, [0u8; 34]);
    pad.rewrite::<LaunchRecord>(record_address, |record| record.amm = AMM_DLMM_PRO);
    assert_eq!(bytes(&pad, &record_address)[RECORD_AMM], AMM_DLMM_PRO);
}

#[test]
fn nothing_reads_the_retired_bytes() {
    // The settings as an upgraded deployment has them: DAMM v2's config and
    // template in the retired bytes, the old switch on DLMM Pro (devnet's
    // own bytes are in `devnet_accounts.rs`). A token closes, launches on
    // DLMM Pro, and is claimed and pulled as anywhere else.
    let mut pad = Launchpad::new();
    pad.rewrite::<Global>(global_pda(), |global| {
        global.retired = [0x5a; 76];
        global.retired_switch = 1;
    });
    pad.deposit(SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);
    assert_eq!(pad.record().unwrap().amm, AMM_DLMM_PRO);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 2 * SOL);
    assert!(pad.dlmm_collect().bench_gained > 0);
    pad.set_owner_balance(SOL);
    assert!(pad.dlmm_claim().owner_gained > 0);
    assert!(pad.dlmm_pull().owner_gained > 0);

    let global = pad.env.global();
    assert_eq!((global.retired, global.retired_switch), ([0x5a; 76], 1));

    // The old switch at any other value, DAMM v2's (0) included: the same.
    for switch in [0u8, 2, 255] {
        let mut other = Launchpad::new();
        set_byte(&mut other, global_pda(), GLOBAL_RETIRED_SWITCH, switch);
        other.deposit(SOL);
        other.close();
        let payer = other.env.payer.insecure_clone();
        send_dlmm_launch(&mut other, &payer);
        assert_eq!(other.record().unwrap().amm, AMM_DLMM_PRO, "switch byte {switch}");
        let trader = other.trader();
        other.dlmm_buy(&trader, SOL);
        assert!(other.dlmm_pull().owner_gained > 0, "switch byte {switch}");
        assert_eq!(other.env.global().retired_switch, switch);
    }
}
