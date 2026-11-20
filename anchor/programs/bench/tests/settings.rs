//! The launch settings: Bench's DAMM v2 config, the template (the starting
//! market cap M0 and what follows from it) and the two one-way switches
//! (`docs/creator-withdrawal-model.md`, Template and Closing the trusted sale,
//! rule 6; `docs/fee-schedule.md`).
//!
//! The template's numbers are Python's (`isqrt` and plain integers), computed
//! apart from the program, so the tests check the program against the
//! formulas, not against itself. For 50 SOL they are also the SDK's.

mod common;

use anchor_lang::AccountDeserialize;
use bench::{BenchError, DammConfigSet, Global, LaunchesOpened, TemplateFrozen, TemplateSet};
use common::launchpad::*;
use common::*;
use solana_sdk::{
    account::Account,
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

/// (M0 in lamports, sqrt_min_price, fee step, launch liquidity).
type Template = (u64, u128, u32, u128);

const SOL_1: Template =
    (1_000_000_000, 127_294_627_672_696_395, 164_438, 2_673_187_181_130_919_343_016_006_900_862);
const SOL_5: Template =
    (5_000_000_000, 284_639_440_646_674_991, 73_248, 5_977_428_253_601_650_051_080_077_154_550);
const SOL_49_999999999: Template =
    (49_999_999_999, 900_108_944_350_802_587, 22_803, 18_902_287_831_581_606_727_798_144_793_747);
/// The template of `docs/creator-withdrawal-model.md`.
const SOL_50: Template = (M0, SQRT_MIN_PRICE, FEE_STEP_BPS, LAUNCH_LIQUIDITY);
const SOL_50_000000001: Template =
    (50_000_000_001, 900_108_944_368_804_766, 22_803, 18_902_287_831_959_652_486_806_734_889_833);
const SOL_1000: Template =
    (1_000_000_000_000, 4_025_409_573_488_193_887, 4_690, 84_533_601_047_547_119_643_218_226_092_629);
const SOL_10000: Template =
    (10_000_000_000_000, 12_729_462_767_269_639_577, 1_123, 267_318_718_155_612_911_283_900_914_974_821);
const SOL_97000: Template =
    (97_000_000_000_000, 39_645_686_483_273_928_714, 3, 832_559_416_565_372_160_754_479_942_420_621);
const SOL_0_001: Template =
    (1_000_000, 4_025_409_573_488_193, 5_216_110, 84_533_601_043_256_348_048_016_000_216);
const LAMPORTS_2: Template = (2, 5_692_788_812_933, 3_688_718_519, 119_548_565_071_593_008_590_096_031);

const TEMPLATES: [Template; 10] = [
    SOL_1,
    SOL_5,
    SOL_49_999999999,
    SOL_50,
    SOL_50_000000001,
    SOL_1000,
    SOL_10000,
    SOL_97000,
    SOL_0_001,
    LAMPORTS_2,
];

/// Where the step-5 settings start in `Global`: after the discriminator, the
/// admin, the origin (length and 64 bytes), the bump, Bench's payer and the
/// approval signer. Before step 5 these 192 bytes were reserved, all zero.
const STEP_5_SETTINGS_OFFSET: usize = 8 + 32 + 1 + 64 + 1 + 32 + 32;
const GLOBAL_SPACE: usize = 362;

/// `set_template` with `template`'s three arguments; the liquidity is the
/// program's to compute.
fn template_ix(admin: &Pubkey, (m0, sqrt_min_price, step, _): Template) -> Instruction {
    set_template_ix(admin, m0, sqrt_min_price, step)
}

/// The program with its global settings as `initialize_global` leaves them,
/// DAMM v2 loaded and Bench's config account in place: no launch setting yet.
fn unset() -> Env {
    let mut env = Env::tokens();
    load_damm(&mut env);
    env
}

fn admin(env: &Env) -> Keypair {
    env.admin.insecure_clone()
}

fn set_config(env: &mut Env) -> TxResult {
    let admin = admin(env);
    env.send(&[set_damm_config_ix(&admin.pubkey(), &CONFIG)], &[&admin])
}

fn set_template(env: &mut Env, template: Template) -> TxResult {
    let admin = admin(env);
    env.send(&[template_ix(&admin.pubkey(), template)], &[&admin])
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

/// What `Global` holds of `template`.
fn stored(global: &Global) -> Template {
    (
        global.starting_market_cap,
        global.sqrt_min_price,
        global.fee_sqrt_price_step_bps,
        global.launch_liquidity,
    )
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
    assert_eq!(global.damm_config, Pubkey::default());
    assert!(!global.has_damm_config());
    assert!(!global.has_template());
    assert_eq!(stored(&global), (0, 0, 0, 0));
    assert!(!global.has_pending_bench_payer());
    assert_eq!(global.launch_amm, 0);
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
    assert!(!global.has_damm_config());
    assert!(!global.has_template());
    assert_eq!(stored(&global), (0, 0, 0, 0));

    // Nothing is set, so nothing can be frozen or opened yet.
    fails_bench(freeze(&mut env), 0, BenchError::LaunchSettingsNotSet);
    fails_bench(open(&mut env), 0, BenchError::LaunchSettingsNotSet);
    ok(set_config(&mut env));
    ok(set_template(&mut env, SOL_50));
    ok(set_treasury(&mut env));
    ok(open(&mut env));
    let global = env.global();
    assert!(global.launches_open);
    assert_eq!(global.damm_config, CONFIG);
    assert_eq!(stored(&global), SOL_50);
    // The older settings are untouched.
    assert_eq!(global.admin, admin.pubkey());
    assert_eq!(global.origin(), ORIGIN.as_bytes());
    assert_eq!(global.bench_payer, env.payer.pubkey());
    assert!(!global.has_pending_bench_payer());
    assert_eq!(global.launch_amm, 0);
    assert_eq!(global.reserved, [0u8; 16]);
}

// ------------------------------------------------------------------ the admin

#[test]
fn only_the_admin_changes_the_launch_settings() {
    let mut env = unset();
    let stranger = Keypair::new();
    let s = stranger.pubkey();
    fails_bench(env.send(&[set_damm_config_ix(&s, &CONFIG)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[template_ix(&s, SOL_50)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[freeze_template_ix(&s)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[open_launches_ix(&s)], &[&stranger]), 0, BenchError::NotAdmin);

    // Not even with everything in place.
    ok(set_config(&mut env));
    ok(set_template(&mut env, SOL_50));
    fails_bench(env.send(&[freeze_template_ix(&s)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[open_launches_ix(&s)], &[&stranger]), 0, BenchError::NotAdmin);
    fails_bench(env.send(&[template_ix(&s, SOL_1000)], &[&stranger]), 0, BenchError::NotAdmin);

    // Bench's payer isn't the admin either.
    let payer = env.payer.insecure_clone();
    fails_bench(env.send(&[open_launches_ix(&payer.pubkey())], &[]), 0, BenchError::NotAdmin);

    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);
    assert_eq!(stored(&global), SOL_50);

    // The admin's signature is needed, not just its address.
    let admin = admin(&env);
    let ix = unsigned(open_launches_ix(&admin.pubkey()), &admin.pubkey());
    fails_with(
        env.send(&[ix], &[]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::AccountNotSigner),
    );
    assert!(!env.global().launches_open);
}

// ------------------------------------------------------------------ the config

#[test]
fn the_damm_config_is_bench_s_dedicated_config() {
    let mut env = unset();
    let meta = ok(set_config(&mut env));
    logged(&meta.logs, &DammConfigSet { damm_config: CONFIG });
    let global = env.global();
    assert_eq!(global.damm_config, CONFIG);
    assert!(global.has_damm_config());
    // Nothing else moved.
    assert!(!global.launches_open);
    assert!(!global.has_template());
    println!("set_damm_config: {} compute units", meta.compute_units_consumed);

    // Another config with the same authority (as the mainnet one will be) can replace it.
    let other = place(&mut env, &CP_AMM, config_bytes().to_vec());
    let admin = admin(&env);
    let meta = ok(env.send(&[set_damm_config_ix(&admin.pubkey(), &other)], &[&admin]));
    logged(&meta.logs, &DammConfigSet { damm_config: other });
    assert_eq!(env.global().damm_config, other);
}

#[test]
fn the_damm_config_must_be_damm_v2_s_and_name_our_pda() {
    let mut env = unset();
    let admin = admin(&env);
    let a = admin.pubkey();
    let good = config_bytes().to_vec();
    let pool_creator = pda(&[b"damm_pool_creator"], &PROGRAM_ID);
    assert_eq!(&good[40..72], pool_creator.as_ref(), "the fixture names Bench's PDA");

    // The right bytes under another owner: the System Program, the Token
    // program, Bench's own program.
    for owner in [SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID, PROGRAM_ID] {
        let fake = place(&mut env, &owner, good.clone());
        fails_bench(
            env.send(&[set_damm_config_ix(&a, &fake)], &[&admin]),
            0,
            BenchError::InvalidDammConfig,
        );
    }

    // An address nothing lives at.
    fails_bench(
        env.send(&[set_damm_config_ix(&a, &Pubkey::new_unique())], &[&admin]),
        0,
        BenchError::InvalidDammConfig,
    );

    // A DAMM v2 config with another pool creator authority: someone else's
    // key, the all-zero key, and our PDA off by one byte.
    let mut others = vec![Pubkey::new_unique().to_bytes(), [0u8; 32], pool_creator.to_bytes()];
    others[2][31] ^= 1;
    for authority in others {
        let mut data = good.clone();
        data[40..72].copy_from_slice(&authority);
        let foreign = place(&mut env, &CP_AMM, data);
        fails_bench(
            env.send(&[set_damm_config_ix(&a, &foreign)], &[&admin]),
            0,
            BenchError::InvalidDammConfig,
        );
    }

    // Our PDA in the vault-config-key slot (bytes 8..40) instead doesn't count.
    let mut data = good.clone();
    data[8..40].copy_from_slice(pool_creator.as_ref());
    data[40..72].copy_from_slice(Pubkey::new_unique().as_ref());
    let shifted = place(&mut env, &CP_AMM, data);
    fails_bench(
        env.send(&[set_damm_config_ix(&a, &shifted)], &[&admin]),
        0,
        BenchError::InvalidDammConfig,
    );

    // A DAMM v2 account of another kind (not the config's discriminator),
    // even with our PDA in the same place.
    let mut data = good.clone();
    data[0] ^= 0xff;
    let other_kind = place(&mut env, &CP_AMM, data);
    fails_bench(
        env.send(&[set_damm_config_ix(&a, &other_kind)], &[&admin]),
        0,
        BenchError::InvalidDammConfig,
    );

    // Bench's config, but of the static kind (byte 202): the launch creates
    // its pool with dynamic settings, which DAMM v2 refuses through a static
    // config (`launch.rs`, `damm_v2_takes_only_a_dynamic_config`).
    for kind in [0, 2, 255] {
        let mut data = good.clone();
        assert_eq!(data[202], 1, "the fixture is a dynamic config");
        data[202] = kind;
        let other_kind = place(&mut env, &CP_AMM, data);
        fails_bench(
            env.send(&[set_damm_config_ix(&a, &other_kind)], &[&admin]),
            0,
            BenchError::InvalidDammConfig,
        );
    }

    // DAMM v2 accounts too short to say all that, down to no data.
    for len in [202, 71, 40, 8, 0] {
        let short = place(&mut env, &CP_AMM, good[..len].to_vec());
        fails_bench(
            env.send(&[set_damm_config_ix(&a, &short)], &[&admin]),
            0,
            BenchError::InvalidDammConfig,
        );
    }

    // The DAMM v2 program itself isn't a config.
    fails_bench(
        env.send(&[set_damm_config_ix(&a, &CP_AMM)], &[&admin]),
        0,
        BenchError::InvalidDammConfig,
    );

    // Nothing was set by any of these; the real config still is accepted.
    assert!(!env.global().has_damm_config());
    ok(set_config(&mut env));
    assert_eq!(env.global().damm_config, CONFIG);
}

// ------------------------------------------------------------------ the template

#[test]
fn the_template_follows_from_the_starting_market_cap() {
    let mut env = unset();
    for template in TEMPLATES {
        let (m0, sqrt_min_price, step, liquidity) = template;
        let meta = ok(set_template(&mut env, template));
        let global = env.global();
        assert_eq!(stored(&global), template, "M0 {m0}");
        assert!(global.has_template());
        logged(
            &meta.logs,
            &TemplateSet {
                starting_market_cap: m0,
                sqrt_min_price,
                launch_liquidity: liquidity,
                fee_sqrt_price_step_bps: step,
            },
        );
        println!("set_template, M0 {m0} lamports: {} compute units", meta.compute_units_consumed);
    }
    // The docs' template: 50 SOL, with the SDK's numbers.
    assert_eq!(SOL_50.0, 50 * LAMPORTS_PER_SOL);
    assert_eq!(SOL_50.1, 900_108_944_359_803_676);
    assert_eq!(SOL_50.2, 22_803);
    assert_eq!(SOL_50.3, 18_902_287_831_770_629_596_802_439_841_552);
    // Setting it changes nothing else.
    let global = env.global();
    assert!(!global.launches_open);
    assert!(!global.template_frozen);
    assert!(!global.has_damm_config());
}

#[test]
fn a_starting_price_or_fee_step_that_doesn_t_follow_is_refused() {
    let mut env = unset();
    for (m0, sqrt_min_price, step, liquidity) in TEMPLATES {
        let wrong = [
            // The starting price one above and one below.
            (m0, sqrt_min_price + 1, step, liquidity),
            (m0, sqrt_min_price - 1, step, liquidity),
            // The fee step one above and one below.
            (m0, sqrt_min_price, step + 1, liquidity),
            (m0, sqrt_min_price, step - 1, liquidity),
            // No starting market cap.
            (0, sqrt_min_price, step, liquidity),
            // The numbers of a market cap one lamport higher or lower. (The
            // step alone often still fits: it changes far more slowly.)
            (m0 + 1, sqrt_min_price, step, liquidity),
            (m0 - 1, sqrt_min_price, step, liquidity),
        ];
        for template in wrong {
            fails_bench(set_template(&mut env, template), 0, BenchError::InvalidTemplate);
        }
    }
    // Zero and absurd values.
    let (m0, sqrt_min_price, step, liquidity) = SOL_50;
    for template in [
        (0, 0, 0, liquidity),
        (m0, 0, step, liquidity),
        (m0, u128::MAX, step, liquidity),
        (m0, 1 << 74, step, liquidity),
        (m0, sqrt_min_price, 0, liquidity),
        (m0, sqrt_min_price, u32::MAX, liquidity),
        (u64::MAX, sqrt_min_price, step, liquidity),
        // Another market cap's numbers.
        (m0, SOL_1000.1, SOL_1000.2, liquidity),
        (m0, sqrt_min_price, SOL_1000.2, liquidity),
        (m0, SOL_1000.1, step, liquidity),
    ] {
        fails_bench(set_template(&mut env, template), 0, BenchError::InvalidTemplate);
    }
    assert!(!env.global().has_template());
    assert_eq!(stored(&env.global()), (0, 0, 0, 0));
}

/// The fee reaches its floor at a market cap of 98,240 SOL, so a template
/// can't start there: from 97,867.749250275 SOL on the step would be 0, and
/// above 98,240 SOL no step fits (Python).
#[test]
fn the_starting_market_cap_stays_below_the_fee_floor_s() {
    let mut env = unset();
    // The last market cap with a step of 1.
    let last: Template =
        (97_867_749_250_274, 39_822_624_199_070_401_032, 1, 836_275_108_600_825_104_131_058_572_154_500);
    ok(set_template(&mut env, last));
    assert_eq!(stored(&env.global()), last);

    // One lamport more: the step would be 0.
    let next = (97_867_749_250_275, 39_822_624_199_070_604_483, 0, 0);
    fails_bench(set_template(&mut env, next), 0, BenchError::InvalidTemplate);
    fails_bench(set_template(&mut env, (next.0, next.1, 1, 0)), 0, BenchError::InvalidTemplate);
    // The floor's market cap itself, and beyond.
    let floor = (98_240_000_000_000, 39_898_287_185_048_668_363, 0, 0);
    fails_bench(set_template(&mut env, floor), 0, BenchError::InvalidTemplate);
    fails_bench(set_template(&mut env, (floor.0, floor.1, 1, 0)), 0, BenchError::InvalidTemplate);
    let beyond = (98_240_000_000_001, 39_898_287_185_048_871_428, 0, 0);
    fails_bench(set_template(&mut env, beyond), 0, BenchError::InvalidTemplate);
    assert_eq!(stored(&env.global()), last);
}

#[test]
fn the_template_can_change_until_it_s_frozen_and_never_after() {
    let mut env = unset();
    ok(set_template(&mut env, SOL_50));
    assert_eq!(stored(&env.global()), SOL_50);
    // Calibration during the closed beta: another M0, and back.
    ok(set_template(&mut env, SOL_1000));
    assert_eq!(stored(&env.global()), SOL_1000);
    ok(set_template(&mut env, SOL_5));
    ok(set_template(&mut env, SOL_50));
    assert_eq!(stored(&env.global()), SOL_50);
    assert!(!env.global().template_frozen);

    let meta = ok(freeze(&mut env));
    logged(&meta.logs, &TemplateFrozen {});
    println!("freeze_template: {} compute units", meta.compute_units_consumed);
    let global = env.global();
    assert!(global.template_frozen);
    assert_eq!(stored(&global), SOL_50);

    // Frozen: not another M0, not even the same numbers again, and no second freeze.
    fails_bench(set_template(&mut env, SOL_1000), 0, BenchError::TemplateIsFrozen);
    fails_bench(set_template(&mut env, SOL_50), 0, BenchError::TemplateIsFrozen);
    fails_bench(freeze(&mut env), 0, BenchError::TemplateIsFrozen);
    // A frozen template is refused before its numbers are even looked at.
    fails_bench(
        set_template(&mut env, (0, 0, 0, 0)),
        0,
        BenchError::TemplateIsFrozen,
    );
    let global = env.global();
    assert!(global.template_frozen);
    assert_eq!(stored(&global), SOL_50);

    // The config isn't part of the template: it can still be set.
    ok(set_config(&mut env));
    assert_eq!(env.global().damm_config, CONFIG);
    assert!(env.global().template_frozen);
}

#[test]
fn freezing_needs_a_template() {
    let mut env = unset();
    fails_bench(freeze(&mut env), 0, BenchError::LaunchSettingsNotSet);
    assert!(!env.global().template_frozen);
    // The config alone isn't one.
    ok(set_config(&mut env));
    fails_bench(freeze(&mut env), 0, BenchError::LaunchSettingsNotSet);
    assert!(!env.global().template_frozen);
    ok(set_template(&mut env, SOL_50));
    ok(freeze(&mut env));
    assert!(env.global().template_frozen);
}

// ------------------------------------------------------------------ the launch switch

#[test]
fn launches_open_once_the_config_the_template_and_the_treasury_are_set() {
    // Nothing set.
    let mut env = unset();
    fails_bench(open(&mut env), 0, BenchError::LaunchSettingsNotSet);
    // The config alone.
    ok(set_config(&mut env));
    fails_bench(open(&mut env), 0, BenchError::LaunchSettingsNotSet);
    assert!(!env.global().launches_open);

    // The template alone.
    let mut env = unset();
    ok(set_template(&mut env, SOL_50));
    fails_bench(open(&mut env), 0, BenchError::LaunchSettingsNotSet);
    assert!(!env.global().launches_open);

    // The treasury alone.
    let mut alone = unset();
    ok(set_treasury(&mut alone));
    fails_bench(open(&mut alone), 0, BenchError::LaunchSettingsNotSet);
    assert!(!alone.global().launches_open);

    // The config and the template, but no treasury: the account Bench's half
    // of the fees collects in wouldn't exist when the first token goes live.
    ok(set_config(&mut env));
    fails_bench(open(&mut env), 0, BenchError::TreasuryNotSet);
    assert!(!env.global().launches_open);
    assert_eq!(env.balance(&bench_fees_pda()), 0);

    // All three: open, whether or not the template is frozen yet.
    ok(set_treasury(&mut env));
    assert_eq!(env.balance(&bench_fees_pda()), env.rent_exempt(0));
    let meta = ok(open(&mut env));
    logged(&meta.logs, &LaunchesOpened {});
    println!("open_launches: {} compute units", meta.compute_units_consumed);
    let global = env.global();
    assert!(global.launches_open);
    assert!(!global.template_frozen);
    assert_eq!(global.damm_config, CONFIG);
    assert_eq!(stored(&global), SOL_50);
}

#[test]
fn launches_can_t_be_closed_again() {
    let mut env = unset();
    ok(set_config(&mut env));
    ok(set_template(&mut env, SOL_50));
    ok(set_treasury(&mut env));
    ok(open(&mut env));
    assert!(env.global().launches_open);

    // A second call is refused, and changes nothing.
    fails_bench(open(&mut env), 0, BenchError::LaunchesAlreadyOpen);
    assert!(env.global().launches_open);

    // Every other settings instruction leaves the switch on.
    let admin = admin(&env);
    let a = admin.pubkey();
    ok(set_template(&mut env, SOL_1000));
    assert!(env.global().launches_open);
    ok(set_config(&mut env));
    assert!(env.global().launches_open);
    ok(freeze(&mut env));
    assert!(env.global().launches_open);
    let payer_key = Keypair::new();
    let payer = payer_key.pubkey();
    ok(env.send(&[set_bench_payer_ix(&a, &payer)], &[&admin]));
    ok(env.send(&[accept_bench_payer_ix(&payer)], &[&payer_key]));
    ok(env.send(&[set_approval_signer_ix(&a, &Keypair::new().pubkey())], &[&admin]));
    ok(env.send(&[set_origin_ix(&a, b"https://bench.markets")], &[&admin]));
    let global = env.global();
    assert!(global.launches_open);
    assert!(global.template_frozen);
    assert_eq!(stored(&global), SOL_1000);
    assert_eq!(global.bench_payer, payer);
    fails_bench(open(&mut env), 0, BenchError::LaunchesAlreadyOpen);

    // The account's bytes say the same: the two switches are single 1 bytes
    // right after the approval signer.
    let account = env.svm.get_account(&global_pda()).unwrap();
    assert_eq!(account.data[STEP_5_SETTINGS_OFFSET], 1, "launches_open");
    assert_eq!(account.data[STEP_5_SETTINGS_OFFSET + 1], 1, "template_frozen");
    assert_eq!(&account.data[STEP_5_SETTINGS_OFFSET + 2..STEP_5_SETTINGS_OFFSET + 34], CONFIG.as_ref());
    let global = Global::try_deserialize(&mut account.data.as_slice()).unwrap();
    assert!(global.launches_open);
}
