//! The launch settings: the template (`set_dlmm_template`: the starting
//! market cap M0 with its exact starting price, and what follows from it on
//! DLMM Pro's grid) and the two one-way switches, `freeze_template` and
//! `open_launches` (`docs/creator-withdrawal-model.md`, Template and Closing
//! the trusted sale, rule 6; `docs/fee-schedule.md`).
//!
//! The starting prices are Python's (`isqrt` and plain integers), computed
//! apart from the program, so the tests check the program against the
//! formula, not against itself. The floor ticks and the floors' fee steps
//! at tick spacing 32 are the app's arithmetic
//! (`app/lib/dlmm/launch-template.ts`, which its tests hold to Meteora's
//! SDK); for 1, 50, 1,000 and 10,000 SOL they are also the SDK's own
//! (`fixtures/dlmm_math.vectors.json`). The grid itself is
//! `dlmm_settings.rs`'s.

mod common;

use anchor_lang::error::ErrorCode;
use anchor_lang::AccountDeserialize;
use bench::{BenchError, DlmmSettings, DlmmTemplateSet, Global, LaunchesOpened, TemplateFrozen};
use common::dlmm::*;
use common::launchpad::*;
use common::*;
use solana_sdk::{
    account::Account,
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

/// A starting market cap M0 in lamports, its exact starting price
/// `floor(sqrt(M0 * 2^128 / supply))` (Python), and at tick spacing 32 the
/// floor tick, the floor's own price and the floor's fee step.
#[derive(Clone, Copy, Debug)]
struct Template {
    m0: u64,
    price: u128,
    floor_tick: i32,
    floor_price: u128,
    step: u32,
}

const fn template(m0: u64, price: u128, floor_tick: i32, floor_price: u128, step: u32) -> Template {
    Template { m0, price, floor_tick, floor_price, step }
}

const SOL_1: Template = template(1_000_000_000, 127_294_627_672_696_395, -99_520, 127_343_981_952_414_608, 164_374);
const SOL_5: Template = template(5_000_000_000, 284_639_440_646_674_991, -83_424, 284_761_420_041_059_447, 73_216);
const SOL_49_999999999: Template =
    template(49_999_999_999, 900_108_944_350_802_587, -60_416, 899_639_556_976_228_346, 22_815);
const SOL_50: Template = template(50_000_000_000, 900_108_944_359_803_676, -60_416, 899_639_556_976_228_346, 22_815);
const SOL_50_000000001: Template =
    template(50_000_000_001, 900_108_944_368_804_766, -60_416, 899_639_556_976_228_346, 22_815);
const SOL_1000: Template =
    template(1_000_000_000_000, 4_025_409_573_488_193_887, -30_432, 4_028_378_577_348_861_298, 4_686);
const SOL_10000: Template =
    template(10_000_000_000_000, 12_729_462_767_269_639_577, -7_424, 12_726_754_621_943_186_941, 1_123);
const SOL_97000: Template =
    template(97_000_000_000_000, 39_645_686_483_273_928_714, 15_296, 39_632_506_173_062_525_550, 3);
const SOL_0_001: Template = template(1_000_000, 4_025_409_573_488_193, -168_608, 4_025_562_500_674_706, 5_215_914);

const TEMPLATES: [Template; 9] = [
    SOL_1,
    SOL_5,
    SOL_49_999999999,
    SOL_50,
    SOL_50_000000001,
    SOL_1000,
    SOL_10000,
    SOL_97000,
    SOL_0_001,
];

/// Where the step-5 settings start in `Global`: after the discriminator, the
/// admin, the origin (length and 64 bytes), the bump, Bench's payer and the
/// approval signer. Before step 5 these 192 bytes were reserved, all zero.
const STEP_5_SETTINGS_OFFSET: usize = 8 + 32 + 1 + 64 + 1 + 32 + 32;
const GLOBAL_SPACE: usize = 362;
/// Anchor's error for an account that doesn't exist yet.
const ACCOUNT_NOT_INITIALIZED: u32 = 3012;

/// `set_dlmm_template` for `t` at tick spacing 32, with the tests' order.
fn template_ix(admin: &Pubkey, t: Template) -> Instruction {
    set_dlmm_template_ix(admin, t.m0, t.price, 32, t.floor_tick, t.step, ORDER_LAMPORTS)
}

/// The program with its global settings as `initialize_global` leaves them,
/// and DLMM Pro loaded: no launch setting yet.
fn unset() -> Env {
    let mut env = Env::tokens();
    add_native_mint(&mut env);
    load_dlmm_program(&mut env);
    env
}

fn admin(env: &Env) -> Keypair {
    env.admin.insecure_clone()
}

fn set_template(env: &mut Env, t: Template) -> TxResult {
    let admin = admin(env);
    env.send(&[template_ix(&admin.pubkey(), t)], &[&admin])
}

fn freeze(env: &mut Env) -> TxResult {
    let admin = admin(env);
    env.send(&[freeze_template_ix(&admin.pubkey())], &[&admin])
}

fn open(env: &mut Env) -> TxResult {
    let admin = admin(env);
    env.send(&[open_launches_ix(&admin.pubkey())], &[&admin])
}

/// The admin sets a treasury, which `open_launches` needs since step 7.
fn set_treasury(env: &mut Env) -> TxResult {
    let admin = admin(env);
    env.send(&[set_treasury_ix(&admin.pubkey(), &Pubkey::new_unique())], &[&admin])
}

/// The template account, if it exists.
fn settings(env: &Env) -> Option<DlmmSettings> {
    let account = env.svm.get_account(&dlmm_settings_pda())?;
    if account.data.is_empty() || account.owner != PROGRAM_ID {
        return None;
    }
    Some(DlmmSettings::try_deserialize(&mut account.data.as_slice()).unwrap())
}

/// What the template account holds of `t`: M0, the floor tick, its price and
/// its step.
fn stored(env: &Env) -> Option<(u64, i32, u128, u32)> {
    settings(env).map(|s| (s.starting_market_cap, s.floor_tick, s.floor_sqrt_price, s.fee_sqrt_price_step_bps))
}

fn expected(t: Template) -> Option<(u64, i32, u128, u32)> {
    Some((t.m0, t.floor_tick, t.floor_price, t.step))
}

/// Places `data` at a fresh address, owned by `owner`.
fn place(env: &mut Env, owner: &Pubkey, data: Vec<u8>) -> Pubkey {
    let address = Pubkey::new_unique();
    let lamports = env.rent_exempt(data.len());
    env.svm
        .set_account(address, Account { lamports, data, owner: *owner, executable: false, rent_epoch: u64::MAX })
        .unwrap();
    address
}

// ------------------------------------------------------------------ unset

#[test]
fn a_fresh_global_has_no_launch_settings() {
    let env = unset();
    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);
    assert!(settings(&env).is_none());
    assert!(!global.has_pending_bench_payer());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);
}

/// A Global written before step 5: the same 362 bytes, with 192 reserved
/// bytes (all zero) where the launch settings are now. It reads as unset,
/// unfrozen and closed, and the settings instructions work on it as on a
/// fresh one.
#[test]
fn a_global_from_before_step_5_reads_as_unset_unfrozen_and_closed() {
    let mut env = unset();
    let admin = admin(&env);
    let address = global_pda();
    let mut account = env.svm.get_account(&address).unwrap();
    assert_eq!(account.data.len(), GLOBAL_SPACE);
    let before = env.global();

    // The step-4 layout, byte for byte: the fields up to the approval signer,
    // then 192 zero bytes.
    let mut old = Vec::with_capacity(GLOBAL_SPACE);
    old.extend_from_slice(&account.data[..8]);
    old.extend_from_slice(before.admin.as_ref());
    old.push(before.passkey_origin_len);
    old.extend_from_slice(&before.passkey_origin);
    old.push(before.bump);
    old.extend_from_slice(before.bench_payer.as_ref());
    old.extend_from_slice(before.approval_signer.as_ref());
    assert_eq!(old.len(), STEP_5_SETTINGS_OFFSET);
    old.resize(GLOBAL_SPACE, 0);
    account.data = old;
    env.svm.set_account(address, account).unwrap();

    let global = env.global();
    assert_eq!(global.admin, admin.pubkey());
    assert_eq!(global.origin(), ORIGIN.as_bytes());
    assert_eq!(global.bench_payer, env.payer.pubkey());
    assert!(!global.launches_open);
    assert!(!global.template_frozen);
    assert!(!global.has_treasury());

    // Nothing is set, so nothing can be frozen or opened yet: there is no
    // template account for either switch to read.
    fails_on_account(freeze(&mut env), 0, ErrorCode::AccountNotInitialized, "dlmm_settings");
    fails_on_account(open(&mut env), 0, ErrorCode::AccountNotInitialized, "dlmm_settings");
    ok(set_template(&mut env, SOL_50));
    ok(set_treasury(&mut env));
    // Launches open only on a frozen template (the first review's H017).
    fails_bench(open(&mut env), 0, BenchError::TemplateNotFrozen);
    ok(freeze(&mut env));
    ok(open(&mut env));
    let global = env.global();
    assert!(global.launches_open);
    assert_eq!(stored(&env), expected(SOL_50));
    // The older settings are untouched.
    assert_eq!(global.admin, admin.pubkey());
    assert_eq!(global.origin(), ORIGIN.as_bytes());
    assert_eq!(global.bench_payer, env.payer.pubkey());
    assert!(!global.has_pending_bench_payer());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);
}

// ------------------------------------------------------------------ the admin

#[test]
fn only_the_admin_changes_the_launch_settings() {
    let mut env = unset();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    let s = stranger.pubkey();
    fails_bench(env.send(&[template_ix(&s, SOL_50)], &[&stranger]), 0, BenchError::NotAdmin);
    assert!(settings(&env).is_none());

    // Not even with everything in place.
    ok(set_template(&mut env, SOL_50));
    fails_bench(env.send(&[freeze_template_ix(&s)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[open_launches_ix(&s)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[template_ix(&s, SOL_1000)], &[&stranger]), 0, BenchError::NotAdmin);

    // Bench's payer isn't the admin either.
    let payer = env.payer.insecure_clone();
    fails_bench(env.send(&[open_launches_ix(&payer.pubkey())], &[]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[freeze_template_ix(&payer.pubkey())], &[]), 0, BenchError::NotAdmin);

    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);
    assert_eq!(stored(&env), expected(SOL_50));

    // The admin's signature is needed, not just its address.
    let admin = admin(&env);
    let ix = unsigned(open_launches_ix(&admin.pubkey()), &admin.pubkey());
    fails_with(env.send(&[ix], &[]), 0, anchor_code(ErrorCode::AccountNotSigner));
    assert!(!env.global().launches_open);
}

/// Before any template, the switches have no template account to read, and
/// Anchor refuses that before the program's own code runs: the admin check
/// included, so a stranger gets the same error as the admin.
#[test]
fn before_any_template_both_switches_fail_on_the_missing_account_for_anyone() {
    let mut env = unset();
    assert_eq!(anchor_code(ErrorCode::AccountNotInitialized), ACCOUNT_NOT_INITIALIZED);
    let admin = admin(&env);
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    ok(set_treasury(&mut env));
    for (who, signer) in [("the admin", &admin), ("a stranger", &stranger)] {
        let key = signer.pubkey();
        for (name, ix) in [("freeze_template", freeze_template_ix(&key)), ("open_launches", open_launches_ix(&key))] {
            let result = env.send(&[ix], &[signer]);
            let failed = result.as_ref().expect_err(name);
            assert_eq!(
                failed.err,
                solana_sdk::transaction::TransactionError::InstructionError(
                    0,
                    solana_sdk::instruction::InstructionError::Custom(ACCOUNT_NOT_INITIALIZED)
                ),
                "{who}, {name}"
            );
            fails_on_account(result, 0, ErrorCode::AccountNotInitialized, "dlmm_settings");
        }
    }
    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);

    // SOL someone sent to the template's address beforehand makes it an
    // account of the System Program's: the switches then fail on its owner
    // (3007), and it doesn't stop the admin from setting the template.
    env.send_lamports(&dlmm_settings_pda(), 5_000_000);
    fails_with(freeze(&mut env), 0, anchor_code(ErrorCode::AccountOwnedByWrongProgram));
    fails_with(open(&mut env), 0, anchor_code(ErrorCode::AccountOwnedByWrongProgram));
    ok(set_template(&mut env, SOL_50));
    assert_eq!(stored(&env), expected(SOL_50));
    ok(freeze(&mut env));
    ok(open(&mut env));
}

/// The template the switches read is the program's own account at its own
/// address: nothing passed in its place is taken.
#[test]
fn the_switches_read_only_the_program_s_own_template() {
    let mut env = unset();
    ok(set_template(&mut env, SOL_50));
    ok(set_treasury(&mut env));
    let admin = admin(&env);
    let a = admin.pubkey();
    let template = env.svm.get_account(&dlmm_settings_pda()).unwrap();
    // A copy of it at another address, the program's: the seeds refuse it.
    let copy = place(&mut env, &PROGRAM_ID, template.data.clone());
    // The same bytes under another owner.
    let foreign = place(&mut env, &SYSTEM_PROGRAM_ID, template.data.clone());
    for (ix, position) in [(freeze_template_ix(&a), 2), (open_launches_ix(&a), 2)] {
        let mut with_copy = ix.clone();
        with_copy.accounts[position].pubkey = copy;
        fails_on_account(env.send(&[with_copy], &[&admin]), 0, ErrorCode::ConstraintSeeds, "dlmm_settings");
        let mut with_foreign = ix.clone();
        with_foreign.accounts[position].pubkey = foreign;
        fails_with(env.send(&[with_foreign], &[&admin]), 0, anchor_code(ErrorCode::AccountOwnedByWrongProgram));
        // Another of the program's accounts: the settings themselves.
        let mut with_global = ix;
        with_global.accounts[position].pubkey = global_pda();
        fails_with(env.send(&[with_global], &[&admin]), 0, anchor_code(ErrorCode::AccountDiscriminatorMismatch));
    }
    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);
}

// ------------------------------------------------------------------ the template

#[test]
fn the_template_follows_from_the_starting_market_cap() {
    let mut env = unset();
    for t in TEMPLATES {
        let meta = ok(set_template(&mut env, t));
        assert_eq!(stored(&env), expected(t), "M0 {}", t.m0);
        let s = settings(&env).unwrap();
        assert!(s.has_template());
        assert_eq!((s.tick_spacing, s.order_lamports), (32, ORDER_LAMPORTS));
        logged(
            &meta.logs,
            &DlmmTemplateSet {
                starting_market_cap: t.m0,
                tick_spacing: 32,
                floor_tick: t.floor_tick,
                top_tick: s.top_tick,
                floor_sqrt_price: t.floor_price,
                target_increase_bps: s.target_increase_bps,
                fee_sqrt_price_step_bps: t.step,
                order_lamports: ORDER_LAMPORTS,
                order_sale_tokens: s.order_sale_tokens,
            },
        );
        // The starting price is checked, not kept: the account holds it
        // nowhere.
        let account = env.svm.get_account(&dlmm_settings_pda()).unwrap();
        assert!(!account.data.windows(16).any(|bytes| bytes == t.price.to_le_bytes()), "M0 {}", t.m0);
        println!("set_dlmm_template, M0 {} lamports: {} compute units", t.m0, meta.compute_units_consumed);
    }
    // The docs' 50 SOL, with the SDK's numbers.
    assert_eq!(SOL_50.m0, 50 * LAMPORTS_PER_SOL);
    assert_eq!(SOL_50.price, 900_108_944_359_803_676);
    // Setting it changes nothing else.
    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);

    // The old template took 2 lamports; on DLMM Pro's grid that is no
    // template: its floor at tick spacing 32, tick -299,840, is worth one
    // lamport, and the step for a lamport doesn't fit 32 bits (the app's
    // arithmetic). M0's own step (3,688,718,519) would.
    let two = template(2, 5_692_788_812_933, -299_840, 5_692_491_296_075, 0);
    let admin = admin(&env);
    for step in [1, 3_688_718_519, u32::MAX] {
        let ix = set_dlmm_template_ix(&admin.pubkey(), two.m0, two.price, 32, two.floor_tick, step, ORDER_LAMPORTS);
        fails_bench(env.send(&[ix], &[&admin]), 0, BenchError::InvalidDlmmTemplate);
    }
    assert_eq!(stored(&env), expected(SOL_0_001));
}

#[test]
fn a_starting_price_or_fee_step_that_doesn_t_follow_is_refused() {
    let mut env = unset();
    let admin = admin(&env);
    let a = admin.pubkey();
    let send = |env: &mut Env, m0: u64, price: u128, floor_tick: i32, step: u32| {
        let ix = set_dlmm_template_ix(&a, m0, price, 32, floor_tick, step, ORDER_LAMPORTS);
        env.send(&[ix], &[&admin])
    };
    let mut otherwise = Vec::new();
    for t in TEMPLATES {
        let Template { m0, price, floor_tick, floor_price, step } = t;
        for (what, m0, price, step) in [
            // The starting price one above and one below.
            ("the price one above", m0, price + 1, step),
            ("the price one below", m0, price - 1, step),
            // The floor's price, a tick's, in its place.
            ("the floor's price", m0, floor_price, step),
            // The fee step one above and one below.
            ("the step one above", m0, price, step + 1),
            ("the step one below", m0, price, step - 1),
            // No starting market cap.
            ("no M0", 0, price, step),
            ("no M0 and no price", 0, 0, step),
            // The numbers of a market cap one lamport higher or lower.
            ("M0 one lamport higher", m0 + 1, price, step),
            ("M0 one lamport lower", m0 - 1, price, step),
        ] {
            let result = send(&mut env, m0, price, floor_tick, step);
            if let Some(how) = refused_otherwise(result, 0, BenchError::InvalidDlmmTemplate) {
                otherwise.push(format!("M0 {}: {what}: {how}", t.m0));
            }
        }
    }
    assert!(otherwise.is_empty(), "not refused with InvalidDlmmTemplate:\n{}", otherwise.join("\n"));
    // Zero and absurd values.
    let Template { m0, price, floor_tick, step, .. } = SOL_50;
    for (m0, price, step) in [
        (0, 0, 0),
        (m0, 0, step),
        (m0, u128::MAX, step),
        (m0, 1 << 74, step),
        (m0, price, 0),
        (m0, price, u32::MAX),
        (u64::MAX, price, step),
        // Another market cap's numbers.
        (m0, SOL_1000.price, SOL_1000.step),
        (m0, price, SOL_1000.step),
        (m0, SOL_1000.price, step),
    ] {
        fails_bench(send(&mut env, m0, price, floor_tick, step), 0, BenchError::InvalidDlmmTemplate);
    }
    assert!(settings(&env).is_none());
    // Each template above is accepted with its own numbers.
    for t in TEMPLATES {
        ok(send(&mut env, t.m0, t.price, t.floor_tick, t.step));
    }
}

/// The fee reaches its floor at a market cap of 98,240 SOL, and M0 itself
/// must leave the schedule room to fall: a step of 1 or more must exist for
/// it, which holds up to 97,867.749250274 SOL (Python). The floor's step
/// alone isn't enough: at tick spacing 256 and 128 every M0 from there to
/// about 98,800 SOL has the floor of tick 15,360 (97,557.86 SOL), whose step
/// is 1, and only M0's own check refuses them (the review's case). At tick
/// spacing 32 the largest M0 has no template at all: its floor rounds up,
/// above the limit. (The floors and steps are the app's arithmetic.)
#[test]
fn the_starting_market_cap_stays_below_the_fee_floor_s() {
    const LAST: u64 = 97_867_749_250_274;
    const LAST_PRICE: u128 = 39_822_624_199_070_401_032;
    const NEXT_PRICE: u128 = 39_822_624_199_070_604_483;
    const SOL_98000: u64 = 98_000_000_000_000;
    const PRICE_98000: u128 = 39_849_521_690_534_498_762;
    const FLOOR: i32 = 15_360;
    const FLOOR_PRICE: u128 = 39_759_526_966_766_772_979;
    // Python's limit: (10,000 + 19)^2 * M0 <= 98,240 SOL * 10^8.
    assert_eq!(fee_step_for(LAST), 1);
    assert_eq!(fee_step_for(LAST + 1), 0);
    assert_eq!(fee_step_for(SOL_98000), 0);

    let mut env = unset();
    let admin = admin(&env);
    let a = admin.pubkey();
    for spacing in [256u16, 128] {
        // The largest M0 with a step of its own: accepted, on the floor at
        // tick 15,360 with a step of 1.
        let ix = set_dlmm_template_ix(&a, LAST, LAST_PRICE, spacing, FLOOR, 1, ORDER_LAMPORTS);
        ok(env.send(&[ix], &[&admin]));
        let s = settings(&env).unwrap();
        assert_eq!((s.starting_market_cap, s.tick_spacing), (LAST, spacing));
        assert_eq!((s.floor_tick, s.floor_sqrt_price, s.fee_sqrt_price_step_bps), (FLOOR, FLOOR_PRICE, 1));
        let before = env.svm.get_account(&dlmm_settings_pda()).unwrap();

        // One lamport more, and 98,000 SOL: the same floor and the same step,
        // which the floor's check takes, and refused all the same.
        for (m0, price) in [(LAST + 1, NEXT_PRICE), (SOL_98000, PRICE_98000)] {
            for step in [1, 0, 2] {
                let ix = set_dlmm_template_ix(&a, m0, price, spacing, FLOOR, step, ORDER_LAMPORTS);
                fails_bench(env.send(&[ix], &[&admin]), 0, BenchError::InvalidDlmmTemplate);
            }
        }
        assert_eq!(env.svm.get_account(&dlmm_settings_pda()).unwrap(), before);
    }

    // At tick spacing 32 the largest M0's floor is tick 15,392, above the
    // limit: no step there either.
    for step in [0, 1] {
        let ix = set_dlmm_template_ix(&a, LAST, LAST_PRICE, 32, 15_392, step, ORDER_LAMPORTS);
        fails_bench(env.send(&[ix], &[&admin]), 0, BenchError::InvalidDlmmTemplate);
    }
    // The fee floor's own market cap, and beyond.
    let beyond = [
        (98_240_000_000_000, 39_898_287_185_048_668_363),
        (98_240_000_000_001, 39_898_287_185_048_871_428),
    ];
    for (m0, price) in beyond {
        for spacing in [256u16, 32] {
            let ix = set_dlmm_template_ix(&a, m0, price, spacing, FLOOR, 1, ORDER_LAMPORTS);
            fails_bench(env.send(&[ix], &[&admin]), 0, BenchError::InvalidDlmmTemplate);
        }
    }
    assert_eq!(settings(&env).unwrap().starting_market_cap, LAST);
}

#[test]
fn the_template_can_change_until_it_s_frozen_and_never_after() {
    let mut env = unset();
    ok(set_template(&mut env, SOL_50));
    assert_eq!(stored(&env), expected(SOL_50));
    // Calibration during the closed beta: another M0, and back.
    ok(set_template(&mut env, SOL_1000));
    assert_eq!(stored(&env), expected(SOL_1000));
    ok(set_template(&mut env, SOL_5));
    ok(set_template(&mut env, SOL_50));
    assert_eq!(stored(&env), expected(SOL_50));
    assert!(!env.global().template_frozen);

    let meta = ok(freeze(&mut env));
    logged(&meta.logs, &TemplateFrozen {});
    println!("freeze_template: {} compute units", meta.compute_units_consumed);
    let global = env.global();
    assert!(global.template_frozen);
    assert_eq!(stored(&env), expected(SOL_50));
    let frozen = env.svm.get_account(&dlmm_settings_pda()).unwrap();

    // Frozen: not another M0, not even the same numbers again, and no second freeze.
    fails_bench(set_template(&mut env, SOL_1000), 0, BenchError::TemplateIsFrozen);
    fails_bench(set_template(&mut env, SOL_50), 0, BenchError::TemplateIsFrozen);
    fails_bench(freeze(&mut env), 0, BenchError::TemplateIsFrozen);
    // A frozen template is refused before its numbers are even looked at.
    let admin = admin(&env);
    fails_bench(
        env.send(&[set_dlmm_template_ix(&admin.pubkey(), 0, 0, 0, 0, 0, 0)], &[&admin]),
        0,
        BenchError::TemplateIsFrozen,
    );
    assert!(env.global().template_frozen);
    assert_eq!(env.svm.get_account(&dlmm_settings_pda()).unwrap(), frozen);
}

#[test]
fn freezing_needs_a_template() {
    let mut env = unset();
    fails_on_account(freeze(&mut env), 0, ErrorCode::AccountNotInitialized, "dlmm_settings");
    assert!(!env.global().template_frozen);
    ok(set_template(&mut env, SOL_50));
    // An account that holds no template: no instruction leads there (only
    // `set_dlmm_template` creates the account, and it writes one), so the
    // test writes it.
    let account = env.svm.get_account(&dlmm_settings_pda()).unwrap();
    let mut empty = account.clone();
    let mut value = DlmmSettings::try_deserialize(&mut account.data.as_slice()).unwrap();
    value.starting_market_cap = 0;
    empty.data.clear();
    anchor_lang::AccountSerialize::try_serialize(&value, &mut empty.data).unwrap();
    env.svm.set_account(dlmm_settings_pda(), empty.clone()).unwrap();
    fails_bench(freeze(&mut env), 0, BenchError::LaunchSettingsNotSet);
    ok(set_treasury(&mut env));
    // Opening needs the template frozen first, which it can't be.
    fails_bench(open(&mut env), 0, BenchError::TemplateNotFrozen);
    // Frozen with a template, then emptied: opening still needs one.
    env.svm.set_account(dlmm_settings_pda(), account.clone()).unwrap();
    ok(freeze(&mut env));
    assert!(env.global().template_frozen);
    let mut empty_again = account.clone();
    empty_again.data = empty.data.clone();
    env.svm.set_account(dlmm_settings_pda(), empty_again).unwrap();
    fails_bench(open(&mut env), 0, BenchError::LaunchSettingsNotSet);
    env.svm.set_account(dlmm_settings_pda(), account).unwrap();
    ok(open(&mut env));
    assert!(env.global().launches_open);
}

// ------------------------------------------------------------------ the launch switch

#[test]
fn launches_open_once_the_template_is_frozen_and_the_treasury_set() {
    // Nothing set: no template account.
    let mut env = unset();
    fails_on_account(open(&mut env), 0, ErrorCode::AccountNotInitialized, "dlmm_settings");

    // The treasury alone.
    let mut alone = unset();
    ok(set_treasury(&mut alone));
    fails_on_account(open(&mut alone), 0, ErrorCode::AccountNotInitialized, "dlmm_settings");
    assert!(!alone.global().launches_open);

    // The template, not frozen: while the admin can still change it, a sale
    // closed under one template could launch under another, set between its
    // close and its launch (the first review's H017, 2026-11-27).
    ok(set_template(&mut env, SOL_50));
    fails_bench(open(&mut env), 0, BenchError::TemplateNotFrozen);
    assert!(!env.global().launches_open);

    // Frozen, but no treasury: the account Bench's half of the fees collects
    // in wouldn't exist when the first token goes live.
    ok(freeze(&mut env));
    fails_bench(open(&mut env), 0, BenchError::TreasuryNotSet);
    assert!(!env.global().launches_open);
    assert_eq!(env.balance(&bench_fees_pda()), 0);

    // All three: open.
    ok(set_treasury(&mut env));
    assert_eq!(env.balance(&bench_fees_pda()), env.rent_exempt(0));
    let meta = ok(open(&mut env));
    logged(&meta.logs, &LaunchesOpened {});
    println!("open_launches: {} compute units", meta.compute_units_consumed);
    let global = env.global();
    assert!(global.launches_open);
    assert!(global.template_frozen);
    assert_eq!(stored(&env), expected(SOL_50));
}

#[test]
fn launches_can_t_be_closed_again() {
    let mut env = unset();
    ok(set_template(&mut env, SOL_50));
    ok(set_treasury(&mut env));
    ok(freeze(&mut env));
    ok(open(&mut env));
    assert!(env.global().launches_open);

    // A second call is refused, and changes nothing.
    fails_bench(open(&mut env), 0, BenchError::LaunchesAlreadyOpen);
    assert!(env.global().launches_open);

    // Every other settings instruction leaves the switch on.
    let admin = admin(&env);
    let a = admin.pubkey();
    // The template is frozen, so it can't change, and a second freeze is
    // refused; neither touches the switch.
    fails_bench(set_template(&mut env, SOL_1000), 0, BenchError::TemplateIsFrozen);
    assert!(env.global().launches_open);
    fails_bench(freeze(&mut env), 0, BenchError::TemplateIsFrozen);
    assert!(env.global().launches_open);
    let payer_key = Keypair::new();
    let payer = payer_key.pubkey();
    ok(env.send(&[set_bench_payer_ix(&a, &payer)], &[&admin]));
    ok(env.send(&[accept_bench_payer_ix(&payer)], &[&payer_key]));
    ok(env.send(&[set_approval_signer_ix(&a, &Keypair::new().pubkey())], &[&admin]));
    ok(env.send(&[set_origin_ix(&a, b"https://bench.markets")], &[&admin]));
    ok(set_treasury(&mut env));
    let global = env.global();
    assert!(global.launches_open);
    assert!(global.template_frozen);
    assert_eq!(stored(&env), expected(SOL_50));
    assert_eq!(global.bench_payer, payer);
    fails_bench(open(&mut env), 0, BenchError::LaunchesAlreadyOpen);

    // The account's bytes say the same: the two switches are single 1 bytes
    // right after the approval signer, and the retired bytes after them are
    // still zero.
    let account = env.svm.get_account(&global_pda()).unwrap();
    assert_eq!(account.data[STEP_5_SETTINGS_OFFSET], 1, "launches_open");
    assert_eq!(account.data[STEP_5_SETTINGS_OFFSET + 1], 1, "template_frozen");
    assert_eq!(&account.data[STEP_5_SETTINGS_OFFSET + 2..STEP_5_SETTINGS_OFFSET + 78], [0u8; 76].as_slice());
    let global = Global::try_deserialize(&mut account.data.as_slice()).unwrap();
    assert!(global.launches_open);
}
