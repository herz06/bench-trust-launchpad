//! Devnet's own accounts as the previous build left them (dumped on
//! 2026-11-24; `fixtures/README.md`), under this build. Release B upgrades
//! devnet's program in place, so its accounts must read and work as they are.
//! The tests' program ID is devnet's, so each account goes in at its own
//! address; every dump's bump is the canonical one there.
//!
//! - `Global`, twice: before and after the previous build's switch moved new
//!   launches to DLMM Pro (byte 345, now `retired_switch`). Launches open,
//!   the template not frozen, DAMM v2's config and its template for 100 SOL
//!   in what are now the retired bytes.
//! - The template (`DlmmSettings`): 100 SOL at tick spacing 32, the planned
//!   template.
//! - TT 16, launched on DAMM v2: its token state and its launch record
//!   (`amm = 0`).
//! - TT 35, launched on DLMM Pro by the previous build: its DLMM Pro record
//!   and its launch record (`amm = 1`).

mod common;

use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::pubkey;
use anchor_lang::{AccountDeserialize, AccountSerialize};
use bench::{BenchError, DlmmPool, DlmmSettings, Global, LaunchRecord, SalePhase, TokenState, AMM_DLMM_PRO};
use common::dlmm::*;
use common::launchpad::*;
use common::*;
use solana_sdk::{
    account::Account,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

const GLOBAL_SWITCH_ON_DLMM_PRO: &[u8] = include_bytes!("fixtures/devnet_global_old_switch_dlmm_pro.bin");
const GLOBAL_SWITCH_ON_DAMM_V2: &[u8] = include_bytes!("fixtures/devnet_global_old_switch_damm_v2.bin");
const TEMPLATE: &[u8] = include_bytes!("fixtures/devnet_dlmm_settings.bin");
const TT16_TOKEN_STATE: &[u8] = include_bytes!("fixtures/devnet_tt16_token_state.bin");
const TT16_LAUNCH_RECORD: &[u8] = include_bytes!("fixtures/devnet_tt16_launch_record.bin");
const TT35_DLMM_POOL: &[u8] = include_bytes!("fixtures/devnet_tt35_dlmm_pool.bin");
const TT35_LAUNCH_RECORD: &[u8] = include_bytes!("fixtures/devnet_tt35_launch_record.bin");

/// Devnet's settings: the admin, Bench's payer, the approval signer, the
/// treasury, and the DAMM v2 config the previous builds launched through.
const ADMIN: Pubkey = pubkey!("Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B");
const BENCH_PAYER: Pubkey = pubkey!("HdT5Z6JmwJ17bnQQDCGVZYVbUeBAJDcCywTjSEe9Rooc");
const APPROVAL_SIGNER: Pubkey = pubkey!("asN4RHZshdwfviqx3pW2FhugX5xF8MAhZGtsReZZ1cm");
const TREASURY: Pubkey = pubkey!("EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR");
const DAMM_CONFIG: Pubkey = pubkey!("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
/// The origin devnet's passkey approvals come from.
const DEVNET_ORIGIN: &str = "http://localhost:3002";
/// What DAMM v2's template held for 100 SOL: the starting price and the
/// launch liquidity it worked out, and M0's own fee step.
const DAMM_LAUNCH_LIQUIDITY: u128 = 26_731_871_811_695_747_898_606_900_914_454;

/// TT 16.
const TT16_OWNER: Pubkey = pubkey!("DsjxnSSQcKgx7xU5JmM7eEijz32uo5q4RbaKdrhxYzj9");
const TT16_MINT: Pubkey = pubkey!("Q2NwkHV8ygL2WyPdSMFEQAEpsS9SWNW5LotbYhYE9Hb");
/// TT 35.
const TT35_MINT: Pubkey = pubkey!("14458VC4ipnNrgFLH2q96ezoggQX23pUUPgBuC7RXiHS");

/// The bytes where `Global.retired` and `Global.retired_switch` lie.
const RETIRED: std::ops::Range<usize> = 172..248;
const RETIRED_SWITCH: usize = 345;

fn decode<T: AccountDeserialize>(bytes: &[u8]) -> T {
    T::try_deserialize(&mut &bytes[..]).unwrap()
}

/// `value` written back as the program writes it.
fn encode<T: AccountSerialize>(value: &T) -> Vec<u8> {
    let mut out = Vec::new();
    value.try_serialize(&mut out).unwrap();
    out
}

/// Places `data` at `address`, the program's, rent-exempt.
fn place(env: &mut Env, address: Pubkey, data: &[u8]) {
    let lamports = env.rent_exempt(data.len());
    let account = Account { lamports, data: data.to_vec(), owner: PROGRAM_ID, executable: false, rent_epoch: u64::MAX };
    env.svm.set_account(address, account).unwrap();
}

fn bytes(env: &Env, address: &Pubkey) -> Vec<u8> {
    env.svm.get_account(address).unwrap().data
}

/// The program without settings, and devnet's `Global` (`dump`) at its
/// address with this test's admin in devnet's admin's place: the test holds
/// no key of devnet's. Returns the bytes the account then has.
fn world(dump: &[u8]) -> (Env, Vec<u8>) {
    let mut env = Env::bare();
    let mut global = dump.to_vec();
    global[8..40].copy_from_slice(env.admin.pubkey().as_ref());
    place(&mut env, global_pda(), &global);
    add_native_mint(&mut env);
    (env, global)
}

// ------------------------------------------------------------------ reading

#[test]
fn each_account_reads_with_this_build_s_types_as_devnet_has_it() {
    // Each at its own address: the stored bump is the canonical one.
    let bump = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &PROGRAM_ID).1;

    // `Global`, both dumps: every field as the dump has it.
    for (dump, switch) in [(GLOBAL_SWITCH_ON_DLMM_PRO, 1), (GLOBAL_SWITCH_ON_DAMM_V2, 0)] {
        assert_eq!(dump.len(), Global::SPACE);
        let global: Global = decode(dump);
        assert_eq!(global.admin, ADMIN);
        assert_eq!(global.origin(), DEVNET_ORIGIN.as_bytes());
        assert_eq!(global.passkey_origin_len, 21);
        assert_eq!(global.bump, 255);
        assert_eq!(global.bump, bump(&[b"global"]));
        assert_eq!(global.bench_payer, BENCH_PAYER);
        assert_eq!(global.approval_signer, APPROVAL_SIGNER);
        assert!(global.launches_open);
        assert!(!global.template_frozen);
        assert_eq!(global.treasury, TREASURY);
        assert_eq!(global.bench_fees_bump, 254);
        assert_eq!(global.bench_fees_bump, bump(&[bench::BENCH_FEES_SEED]));
        assert_eq!((global.pending_bench_payer, global.pending_admin), (Pubkey::default(), Pubkey::default()));
        assert_eq!(global.retired_switch, switch);
        assert_eq!(global.reserved, [0u8; 16]);
        // The retired bytes hold what DAMM v2's settings were: its config,
        // M0 = 100 SOL, its starting price, its launch liquidity and M0's own
        // fee step.
        let mut retired = Vec::new();
        retired.extend_from_slice(DAMM_CONFIG.as_ref());
        retired.extend_from_slice(&M0_100.to_le_bytes());
        retired.extend_from_slice(&STARTING_SQRT_PRICE_100.to_le_bytes());
        retired.extend_from_slice(&DAMM_LAUNCH_LIQUIDITY.to_le_bytes());
        retired.extend_from_slice(&FEE_STEP_100.to_le_bytes());
        assert_eq!(global.retired.as_slice(), retired.as_slice());
        // Written back, every byte is the dump's.
        assert_eq!(encode(&global), dump);
    }
    // The two dumps differ in that one byte.
    let differ: Vec<usize> =
        (0..Global::SPACE).filter(|i| GLOBAL_SWITCH_ON_DLMM_PRO[*i] != GLOBAL_SWITCH_ON_DAMM_V2[*i]).collect();
    assert_eq!(differ, vec![RETIRED_SWITCH]);

    // The template: the planned one, as every test here sets it.
    assert_eq!(TEMPLATE.len(), DlmmSettings::SPACE);
    let template: DlmmSettings = decode(TEMPLATE);
    assert_eq!(template.starting_market_cap, M0_100);
    assert_eq!(template.tick_spacing, TICK_SPACING);
    assert_eq!((template.floor_tick, template.top_tick), (FLOOR_TICK, TOP_TICK));
    assert_eq!(template.floor_sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!(template.target_increase_bps, TARGET_BPS);
    assert_eq!(template.fee_sqrt_price_step_bps, DLMM_FEE_STEP);
    assert_eq!((template.order_lamports, template.order_sale_tokens), (ORDER_LAMPORTS, ORDER_SALE_TOKENS));
    assert_eq!((template.floor_array_index, template.top_array_index), (FLOOR_ARRAY, TOP_ARRAY));
    assert_eq!(template.bump, 254);
    assert_eq!(template.bump, bump(&[bench::DLMM_SETTINGS_SEED]));
    // Devnet's settings name no config: this build's `set_dlmm_config` sets
    // it in what were spare bytes.
    assert_eq!(template.pool_config, Pubkey::default());
    assert!(!template.has_config());
    assert_eq!(template.reserved, [0u8; 32]);
    assert!(template.has_template());
    assert_eq!(encode(&template), TEMPLATE);

    // TT 16, launched on DAMM v2.
    let state: TokenState = decode(TT16_TOKEN_STATE);
    assert_eq!((state.owner, state.mint, state.number), (TT16_OWNER, TT16_MINT, 16));
    assert_eq!(state.phase, SalePhase::Live);
    assert_eq!(state.created_at, 1_794_243_971);
    assert_eq!((state.bump, state.token_vault_bump, state.sale_vault_bump), (254, 255, 254));
    assert_eq!(state.bump, bump(&[b"token_state", TT16_OWNER.as_ref()]));
    assert_eq!((state.presale_total, state.depositors), (10_000_000, 1));
    assert_eq!((state.closed_at, state.reopened_at), (1_794_605_417, 0));
    assert_eq!(state.reserved, [0u8; 36]);
    assert_eq!(encode(&state), TT16_TOKEN_STATE);

    let record: LaunchRecord = decode(TT16_LAUNCH_RECORD);
    assert_eq!(record.mint, TT16_MINT);
    assert_eq!(record.pool, pubkey!("8hyRiHkm83f5WywHRFnvKY3xuc7Gr1yqffnu97QuYpDp"));
    assert_eq!(record.position, pubkey!("97gGQaJ6a6NRaD1bwADAUA2sV7AX2q3UXfH9RXaEQpvA"));
    assert_eq!(record.launched_at, 1_794_605_422);
    assert_eq!((record.tokens_bought, record.unpaid_tickets), (4_136_185_171, 0));
    assert_eq!((record.bump, record.payout_vault_bump, record.position_nft_mint_bump), (255, 254, 254));
    assert_eq!(record.bump, bump(&[b"launch", TT16_MINT.as_ref()]));
    assert!(!record.restart_pending);
    assert_eq!((record.pulls, record.last_pull_at), (2, 1_795_442_664));
    assert_eq!(record.amm, 0, "launched on DAMM v2");
    // From before step 15: no fill's total, and the spare bytes zero, so no
    // tokens wait (the second review's H-04 took `parked_tokens` from them).
    assert_eq!(record.filled_total, 0);
    assert_eq!(record.parked_tokens, 0);
    assert_eq!(record.reserved, [0u8; 34]);
    assert_eq!(encode(&record), TT16_LAUNCH_RECORD);

    // TT 35, launched on DLMM Pro by a previous build, in the pair's launch
    // pool: its DLMM Pro record names the accounts of that pool, and no
    // config (`DlmmPool.config` was spare bytes then).
    let pool: DlmmPool = decode(TT35_DLMM_POOL);
    let a = DlmmAddresses::in_launch_pool(&TT35_MINT, &Pubkey::default());
    assert_eq!(pool.mint, TT35_MINT);
    assert_eq!(pool.pool, pubkey!("G7RqA3yf4eWU1WyaNKMftyBHGJcAqPmquXr52SQTcKPx"));
    assert_eq!(pool.oracle, pubkey!("87yaCqeQdihPHcZHQJTZBvN4unMEcE1W1rmzvXDKMqfi"));
    assert_eq!(pool.reserve_x, pubkey!("7swWFiHUHELDnZLzAnFXBw77oQeqDod1H54iz4qMqW4u"));
    assert_eq!(pool.reserve_y, pubkey!("9mvztu49Rj6ih3gkhPQbbd6tdoayZKR1DRAguBAQPfKE"));
    assert_eq!(pool.position, pubkey!("355i2XniZi7EQQqiwEDCQm58EYzHBvNbCQDGc8kdprco"));
    assert_eq!(pool.position_nft_account, pubkey!("BSyD8uGaV6iJkvqa6zfdcrzYHPePBt88bK3V1TsiHa1J"));
    assert_eq!(pool.tick_array_lower, pubkey!("3qZ2psh9LvkBWWeQa9fzjhcUTZS3pMMAn8CREYvUn3bY"));
    assert_eq!(pool.tick_array_upper, pubkey!("Eqkc17AzLdtmbsspkQA7PngYG8tMnnjZCtWjUKb78ax6"));
    assert_eq!(
        (pool.pool, pool.oracle, pool.reserve_x, pool.reserve_y, pool.position),
        (a.pool, a.oracle, a.reserve_x, a.reserve_y, a.position)
    );
    assert_eq!((pool.tick_array_lower, pool.tick_array_upper), (a.tick_array_lower, a.tick_array_upper));
    assert_eq!(pool.floor_sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!((pool.floor_tick, pool.top_tick, pool.tick_spacing), (FLOOR_TICK, TOP_TICK, TICK_SPACING));
    assert_eq!((pool.order_lamports, pool.order_sale_tokens), (ORDER_LAMPORTS, ORDER_SALE_TOKENS));
    assert_eq!(pool.created_at, 1_795_554_389);
    assert_eq!((pool.bump, pool.position_nft_mint_bump, pool.order_nft_mint_bump), (255, 251, 253));
    assert_eq!(pool.bump, bump(&[b"dlmm_pool", TT35_MINT.as_ref()]));
    assert_eq!(pool.position_nft_mint_bump, bump(&[b"dlmm_position_nft_mint", TT35_MINT.as_ref()]));
    assert_eq!(pool.order_nft_mint_bump, bump(&[b"dlmm_order_nft_mint", TT35_MINT.as_ref()]));
    assert_eq!(pool.config, Pubkey::default());
    assert_eq!(pool.reserved, [0u8; 32]);
    assert_eq!(encode(&pool), TT35_DLMM_POOL);

    let record: LaunchRecord = decode(TT35_LAUNCH_RECORD);
    assert_eq!(record.mint, TT35_MINT);
    assert_eq!((record.pool, record.position), (pool.pool, pool.position));
    assert_eq!(record.launched_at, 1_795_554_389);
    assert_eq!((record.tokens_bought, record.unpaid_tickets), (4_135_462_070, 0));
    assert_eq!((record.bump, record.payout_vault_bump, record.position_nft_mint_bump), (253, 255, 251));
    assert_eq!(record.bump, bump(&[b"launch", TT35_MINT.as_ref()]));
    assert!(!record.restart_pending);
    assert_eq!((record.pulls, record.last_pull_at), (4, 1_795_554_621));
    assert_eq!(record.amm, AMM_DLMM_PRO);
    assert_eq!(record.filled_total, 0);
    assert_eq!(record.parked_tokens, 0);
    assert_eq!(record.reserved, [0u8; 34]);
    assert_eq!(encode(&record), TT35_LAUNCH_RECORD);
}

// ------------------------------------------------------------------ writing

/// Every admin instruction that writes `Global`, on each of devnet's two
/// dumps, writes only its own fields: the 76 retired bytes and the retired
/// switch stay as the dump has them, and so does every other byte.
#[test]
fn an_admin_write_of_global_leaves_the_retired_bytes_as_they_were() {
    for dump in [GLOBAL_SWITCH_ON_DLMM_PRO, GLOBAL_SWITCH_ON_DAMM_V2] {
        let (mut env, mut expected) = world(dump);
        let admin = env.admin.insecure_clone();
        let a = admin.pubkey();
        let sent = |env: &mut Env, ixs: &[solana_sdk::instruction::Instruction], signers: &[&Keypair]| {
            ok(env.send(ixs, signers));
        };

        // The treasury.
        let treasury = Pubkey::new_unique();
        sent(&mut env, &[set_treasury_ix(&a, &treasury)], &[&admin]);
        expected[248..280].copy_from_slice(treasury.as_ref());
        assert_eq!(bytes(&env, &global_pda()), expected, "set_treasury");

        // A payer change: named, then confirmed.
        let payer = Keypair::new();
        env.svm.airdrop(&payer.pubkey(), LAMPORTS_PER_SOL).unwrap();
        sent(&mut env, &[set_bench_payer_ix(&a, &payer.pubkey())], &[&admin]);
        expected[281..313].copy_from_slice(payer.pubkey().as_ref());
        assert_eq!(bytes(&env, &global_pda()), expected, "set_bench_payer");
        sent(&mut env, &[accept_bench_payer_ix(&payer.pubkey())], &[&payer]);
        expected[106..138].copy_from_slice(payer.pubkey().as_ref());
        expected[281..313].fill(0);
        assert_eq!(bytes(&env, &global_pda()), expected, "accept_bench_payer");

        // The approval signer and the origin.
        let signer = Pubkey::new_unique();
        sent(&mut env, &[set_approval_signer_ix(&a, &signer)], &[&admin]);
        expected[138..170].copy_from_slice(signer.as_ref());
        assert_eq!(bytes(&env, &global_pda()), expected, "set_approval_signer");
        let origin = b"https://bench.markets";
        sent(&mut env, &[set_origin_ix(&a, origin)], &[&admin]);
        expected[40] = origin.len() as u8;
        expected[41..105].fill(0);
        expected[41..41 + origin.len()].copy_from_slice(origin);
        assert_eq!(bytes(&env, &global_pda()), expected, "set_passkey_origin");

        // An admin change: named, then confirmed.
        let next = Keypair::new();
        env.svm.airdrop(&next.pubkey(), LAMPORTS_PER_SOL).unwrap();
        sent(&mut env, &[set_admin_ix(&a, &next.pubkey())], &[&admin]);
        expected[313..345].copy_from_slice(next.pubkey().as_ref());
        assert_eq!(bytes(&env, &global_pda()), expected, "set_admin");
        sent(&mut env, &[accept_admin_ix(&next.pubkey())], &[&next]);
        expected[8..40].copy_from_slice(next.pubkey().as_ref());
        expected[313..345].fill(0);
        assert_eq!(bytes(&env, &global_pda()), expected, "accept_admin");

        // Through all of it, the retired bytes are the dump's.
        let now = bytes(&env, &global_pda());
        assert_eq!(&now[RETIRED], &dump[RETIRED]);
        assert_eq!(now[RETIRED_SWITCH], dump[RETIRED_SWITCH]);
        let global = env.global();
        assert_eq!(global.retired.as_slice(), &dump[RETIRED]);
        assert_eq!(global.retired_switch, dump[RETIRED_SWITCH]);
    }
}

/// The template set again with the values devnet's account holds: the
/// account's bytes stay as they were. And it can be frozen, on either dump of
/// `Global`; launches are open already.
#[test]
fn devnet_s_template_sets_again_as_it_is_and_freezes() {
    for dump in [GLOBAL_SWITCH_ON_DLMM_PRO, GLOBAL_SWITCH_ON_DAMM_V2] {
        let (mut env, mut expected) = world(dump);
        place(&mut env, dlmm_settings_pda(), TEMPLATE);
        let admin = env.admin.insecure_clone();
        let a = admin.pubkey();

        ok(env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));
        assert_eq!(bytes(&env, &dlmm_settings_pda()), TEMPLATE);
        assert_eq!(bytes(&env, &global_pda()), expected, "set_dlmm_template doesn't write Global");

        fails_bench(env.send(&[open_launches_ix(&a)], &[&admin]), 0, BenchError::LaunchesAlreadyOpen);
        ok(env.send(&[freeze_template_ix(&a)], &[&admin]));
        expected[171] = 1;
        assert_eq!(bytes(&env, &global_pda()), expected, "freeze_template");
        assert!(env.global().template_frozen);
        assert_eq!(bytes(&env, &dlmm_settings_pda()), TEMPLATE);
        fails_bench(env.send(&[planned_dlmm_template_ix(&a)], &[&admin]), 0, BenchError::TemplateIsFrozen);
        assert_eq!(&bytes(&env, &global_pda())[RETIRED], &dump[RETIRED]);
        assert_eq!(bytes(&env, &global_pda())[RETIRED_SWITCH], dump[RETIRED_SWITCH]);
    }
}

// ------------------------------------------------------------------ TT 16

/// TT 16 launched on DAMM v2 and has no DLMM Pro record. Its launch record
/// as devnet has it is refused by every instruction that touches a pool, and
/// nothing moves: Anchor finds no DLMM Pro record for the mint before the
/// program's own check (`WrongAmm`, which the hybrid meets:
/// `retired_tokens.rs`) can run.
#[test]
fn devnet_s_tt16_is_refused_by_every_instruction_that_touches_a_pool() {
    let (mut env, _) = world(GLOBAL_SWITCH_ON_DLMM_PRO);
    load_dlmm_program(&mut env);
    place(&mut env, dlmm_settings_pda(), TEMPLATE);
    place(&mut env, launch_record_pda(&TT16_MINT), TT16_LAUNCH_RECORD);

    // The collection: anyone sends it, for the token state as devnet has it.
    place(&mut env, token_state_pda(&TT16_OWNER), TT16_TOKEN_STATE);
    // The test's owner: see the pull and the claim below.
    let mut pad = Launchpad { env, approver: Keypair::new(), owner: Keypair::new(), mint: TT16_MINT, orders: Default::default() };
    let collect = {
        let payer = pad.env.payer.insecure_clone();
        let mut ix = pad.dlmm_collect_fees_ix(&payer.pubkey());
        // The instruction names the token state of devnet's owner.
        ix.accounts[1].pubkey = token_state_pda(&TT16_OWNER);
        common::payouts::send_v1(&mut pad, &payer, &[ix])
    };
    fails_on_account(collect, 0, ErrorCode::AccountNotInitialized, "dlmm_pool");

    // The pull and the claim need the owner's signature, and the test holds
    // no key of devnet's: the same token state, with the test's owner (and
    // that owner's bump) in its owner's place, at that owner's address. The
    // owner registers a passkey from devnet's origin.
    let owner = pad.owner.insecure_clone();
    let mut state: TokenState = decode(TT16_TOKEN_STATE);
    state.owner = owner.pubkey();
    state.bump = Pubkey::find_program_address(&[b"token_state", owner.pubkey().as_ref()], &PROGRAM_ID).1;
    place(&mut pad.env, token_state_pda(&owner.pubkey()), &encode(&state));
    pad.env.svm.airdrop(&owner.pubkey(), LAMPORTS_PER_SOL).unwrap();
    let passkey = SoftPasskey::from_seed(common::pulls::OWNER_PASSKEY);
    let opts = Opts { origin: DEVNET_ORIGIN.to_string(), ..Opts::default() };
    // Devnet's settings name devnet's approval key, which the test doesn't hold.
    pad.env.set_test_approver();
    let approval_ix = pad.env.key_approval_ix(&owner.pubkey(), &passkey.key(), FIRST_KEY);
    let (proof_ix, proof) = pad.env.proof(&passkey, &owner.pubkey(), &passkey.key(), &opts);
    let register = register_ix(&pad.env.payer.pubkey(), &owner.pubkey(), passkey.key(), proof);
    ok(pad.env.send(&[approval_ix, proof_ix, register], &[&owner]));

    let watched = [
        owner.pubkey(),
        bench_fees_pda(),
        global_pda(),
        pull_keys_pda(&owner.pubkey()),
        token_state_pda(&owner.pubkey()),
        token_state_pda(&TT16_OWNER),
        launch_record_pda(&TT16_MINT),
        dlmm_pool_pda(&TT16_MINT),
    ];
    let before: Vec<Option<Account>> = watched.iter().map(|address| pad.env.svm.get_account(address)).collect();
    fails_on_account(pad.try_dlmm_pull(), 1, ErrorCode::AccountNotInitialized, "dlmm_pool");
    fails_on_account(pad.try_dlmm_claim(), 0, ErrorCode::AccountNotInitialized, "dlmm_pool");
    let after: Vec<Option<Account>> = watched.iter().map(|address| pad.env.svm.get_account(address)).collect();
    assert_eq!(after, before);
    assert_eq!(bytes(&pad.env, &launch_record_pda(&TT16_MINT)), TT16_LAUNCH_RECORD);
    assert_eq!(bytes(&pad.env, &token_state_pda(&TT16_OWNER)), TT16_TOKEN_STATE);
}
