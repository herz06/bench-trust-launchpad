//! The launch on Meteora DLMM Pro, against the real program (the 0.2.0 build,
//! see `tests/fixtures/README.md`): each token's pool is the pool of the
//! token and wrapped SOL through Bench's dynamic config, which only the
//! program's PDA can create pools through (`docs/dlmm-pro.md`, section 2,
//! item 2; `docs/creator-withdrawal-model.md`, Presale and launch 3).
//!
//! The harness (`common/launchpad.rs`) gets there the way Bench does: the
//! admin sets the planned template (M0 = 100 SOL at tick spacing 32), Bench's
//! config and a treasury and opens launches; connections deposit, and the
//! owner closes the sale with `close_sale`. The two steps take no global
//! settings: nothing but the token's own state decides whether they run.

mod common;

use bench::{dlmm_pro, BenchError, DlmmPoolCreated, DlmmSettings, Launched, Pulled, SalePhase, TokenState};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::{pairs_for, payout, send_v1, stranger};
use common::*;
use serde_json::Value;
use solana_sdk::{
    instruction::{Instruction, InstructionError},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::TransactionError,
};

const SOL: u64 = LAMPORTS_PER_SOL;
/// A version 1 transaction may be this large.
const MAX_V1_BYTES: usize = 4096;
/// A transaction may make this many calls, its own instructions included.
const MAX_TRACE: usize = 64;
/// A transaction's signature costs this much.
const SIGNATURE_FEE: u64 = 5_000;
/// The calls a launch makes when nothing was sent to its addresses
/// beforehand, each step's own instruction included: the first step, the
/// fill between them (step 15: no calls of its own), the second step (one
/// more when it moves refunds into the fill book), and all three in one
/// transaction. Pinned: a new build of Bench's or of Meteora's that needs
/// more must be noticed here, not on a launch. Through Bench's config the
/// first step made ten calls fewer than a launch pool's did (32 for 42).
/// Since step 58 it also creates the wrapped-SOL account and puts the guard
/// into the position (five calls more), and the second step takes the guard
/// out before it puts the supply in but no longer creates that account (one
/// more), which leaves one transaction 7 calls of room (6 with refunds).
const FIRST_STEP_CALLS: usize = 37;
const FILL_CALLS: usize = 1;
const SECOND_STEP_CALLS: usize = 19;
/// A token account's size: the wrapped-SOL account the first step creates
/// and the second closes.
const TOKEN_ACCOUNT_LEN: usize = 165;

/// Positions of the first step's accounts, for the tests that swap one out.
mod first {
    pub const DLMM_SETTINGS: usize = 1;
    pub const DLMM_CONFIG: usize = 2;
    pub const TOKEN_STATE: usize = 3;
    pub const MINT: usize = 5;
    pub const WSOL_MINT: usize = 6;
    pub const POOL_CREATOR: usize = 8;
    pub const TOKEN_VAULT: usize = 9;
    pub const POSITION_NFT_MINT: usize = 10;
    pub const POOL: usize = 13;
    pub const POOL_AUTHORITY: usize = 19;
    pub const DLMM_EVENT_AUTHORITY: usize = 20;
    pub const DLMM_PROGRAM: usize = 21;
    pub const ASSOCIATED_TOKEN_PROGRAM: usize = 24;
    pub const SYSTEM_PROGRAM: usize = 25;
    /// The last of the step's own: after the accounts it named before the
    /// guard, which keep their places.
    pub const LAUNCH_WSOL: usize = 26;
}

/// Positions of the second step's accounts.
mod second {
    pub const DLMM_POOL: usize = 2;
    pub const MINT: usize = 4;
    pub const TOKEN_VAULT: usize = 6;
    pub const SALE_VAULT: usize = 7;
    pub const POOL: usize = 11;
    pub const ORACLE: usize = 12;
    pub const RESERVE_X: usize = 13;
    pub const RESERVE_Y: usize = 14;
    pub const POSITION: usize = 15;
    pub const POSITION_NFT_ACCOUNT: usize = 16;
    pub const TICK_ARRAY_LOWER: usize = 17;
    pub const TICK_ARRAY_UPPER: usize = 18;
    pub const POOL_AUTHORITY: usize = 20;
    pub const DLMM_EVENT_AUTHORITY: usize = 21;
    pub const DLMM_PROGRAM: usize = 22;
    pub const MEMO_PROGRAM: usize = 23;
}

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/dlmm_math.vectors.json")).unwrap()
}

/// The vectors' pool for the planned template: the bytes the SDK writes.
fn planned_pool() -> Value {
    let v = vectors();
    v["pools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|pool| pool["tickSpacing"] == u64::from(TICK_SPACING))
        .expect("the planned pool")
        .clone()
}

/// A closed sale with one deposit per amount, in a world on DLMM Pro.
fn closed(deposits: &[u64]) -> (Launchpad, Vec<Keypair>) {
    let mut pad = Launchpad::new();
    let wallets = deposits.iter().map(|amount| pad.deposit(*amount)).collect();
    pad.close();
    // Bench's backend opens the fill book and reveals every order at once.
    pad.prepare_fill();
    (pad, wallets)
}

/// The rent of every account in `addresses` as it stands.
fn rent_of(pad: &Launchpad, addresses: &[Pubkey]) -> u64 {
    addresses
        .iter()
        .map(|address| {
            let account = pad.env.svm.get_account(address).expect("a created account");
            pad.env.rent_exempt(account.data.len())
        })
        .sum()
}

/// The accounts the first step creates for good and the fee payer pays the
/// rent of. It also creates the wrapped-SOL account, whose rent
/// (`wsol_rent`) its payer lends until the second step closes the account.
fn created_by_the_first_step(a: &DlmmAddresses) -> Vec<Pubkey> {
    vec![
        a.dlmm_pool,
        a.position_nft_mint,
        a.position_nft_account,
        a.position,
        a.pool,
        a.oracle,
        a.reserve_x,
        a.reserve_y,
        a.tick_array_lower,
        a.tick_array_upper,
    ]
}

/// The accounts the second step creates and keeps.
fn created_by_the_second_step(a: &DlmmAddresses) -> Vec<Pubkey> {
    vec![a.launch_record, a.payout_vault]
}

/// The rent of the wrapped-SOL account: the first step's payer pays it, the
/// second step's payer gets it.
fn wsol_rent(pad: &Launchpad) -> u64 {
    pad.env.rent_exempt(TOKEN_ACCOUNT_LEN)
}

/// The first step with the account at `position` replaced by `address`.
fn create_pool_with(pad: &mut Launchpad, position: usize, address: Pubkey) -> TxResult {
    let payer = pad.env.payer.insecure_clone();
    let mut ix = pad.dlmm_create_pool_ix(&payer.pubkey(), DLMM_RENT_BUDGET);
    ix.accounts[position].pubkey = address;
    send_v1(pad, &payer, &[ix])
}

/// The second step with the account at `position` replaced by `address`.
fn launch_with(pad: &mut Launchpad, position: usize, address: Pubkey) -> TxResult {
    let payer = pad.env.payer.insecure_clone();
    let mut ix = pad.dlmm_launch_ix(&payer.pubkey());
    ix.accounts[position].pubkey = address;
    send_v1(pad, &payer, &[ix])
}

/// What a launched token's accounts must hold, whichever way it launched.
#[track_caller]
fn assert_launched(pad: &Launchpad, presale: u64, depositors: u32) {
    let a = pad.dlmm_addresses();
    let token_state = token_state_pda(&pad.owner.pubkey());

    // Live, with the launch record naming DLMM Pro and its pool.
    assert_eq!(pad.state().phase, SalePhase::Live);
    let record = pad.record().expect("the launch record");
    assert_eq!(record.amm, bench::AMM_DLMM_PRO);
    assert_eq!(record.mint, pad.mint);
    assert_eq!(record.pool, a.pool);
    assert_eq!(record.position, a.position);
    assert_eq!(record.unpaid_tickets, depositors);
    assert!(!record.restart_pending);
    assert_eq!((record.pulls, record.last_pull_at), (0, 0));
    // Every order of the harness's deposits has no limit: the fill took the
    // whole sale.
    assert_eq!(record.filled_total, pad.state().presale_total);
    assert_eq!(record.parked_tokens, 0);
    assert_eq!(record.reserved, [0u8; 34]);

    // The whole supply went into the position, rounding aside, and the
    // trusted sale's buy took its tokens out of the pool again. The pool's
    // token account holds the position's tokens and the one base unit the
    // guard's way in and out left there.
    let dust = pad.token_amount(&token_vault_pda(&pad.mint));
    assert_eq!(dust, DLMM_VAULT_DUST, "base units in the vault");
    let bought = pad.token_amount(&a.payout_vault);
    assert!(bought > 0);
    assert_eq!(record.tokens_bought, bought);
    assert_eq!(pad.token_amount(&a.reserve_x), SUPPLY - dust - bought);
    assert_eq!(pad.token_amount(&a.reserve_x), DLMM_TOKENS_IN + GUARD_LEFT_IN_POOL - bought);
    assert_eq!(pad.token_owner(&a.payout_vault), token_state);

    // The buy is the curve's, to the base unit: 1.5% of the presale is the
    // pool's fee, the rest buys from the floor.
    let (pool, _) = pad.dlmm_pool();
    assert_eq!(pool.liquidity, DLMM_LIQUIDITY);
    assert_eq!(bought, dlmm_curve_tokens(DLMM_LIQUIDITY, presale - dlmm_presale_fee(presale)));

    // Exactly the presale is in the pool, as wrapped SOL; nothing of it is
    // left on the way.
    assert_eq!(pad.token_amount(&a.reserve_y), presale);
    assert!(!pad.exists(&a.launch_wsol));
    assert_eq!(pad.env.balance(&a.launch_payer), 0);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), pad.env.rent_exempt(0));
}

// ------------------------------------------------------------------ the launch

#[test]
fn both_steps_launch_in_one_transaction() {
    let deposits = [3 * SOL, SOL / 2, MIN_DEPOSIT];
    let presale: u64 = deposits.iter().sum();
    let (mut pad, _) = closed(&deposits);
    let a = pad.dlmm_addresses();
    let sale_before = pad.env.balance(&sale_vault_pda(&pad.mint));
    assert_eq!(sale_before, pad.env.rent_exempt(0) + presale);
    for (name, address) in a.future_of_the_pool().into_iter().chain(a.future_of_the_launch()) {
        assert!(!pad.exists(&address), "{name} exists before the launch");
    }

    let payer = pad.env.payer.insecure_clone();
    let cost = send_dlmm_launch(&mut pad, &payer);
    assert_launched(&pad, presale, 3);
    assert_eq!(pad.record().unwrap().launched_at, NOW);

    // The fee payer paid the rent of what was created and one signature; the
    // lent rent came back.
    let mut created = created_by_the_first_step(&a);
    created.extend(created_by_the_second_step(&a));
    assert_eq!(cost.payer_spent, rent_of(&pad, &created) + SIGNATURE_FEE);
    println!(
        "both steps in one transaction: {} CU, {} of {MAX_TRACE} calls, the payer spent {} lamports",
        cost.compute_units, cost.trace, cost.payer_spent
    );
    assert_eq!(cost.trace, FIRST_STEP_CALLS + FILL_CALLS + SECOND_STEP_CALLS);
    assert!(cost.trace <= MAX_TRACE);
}

#[test]
fn the_two_steps_launch_in_two_transactions() {
    let deposits = [3 * SOL, SOL / 2, MIN_DEPOSIT];
    let presale: u64 = deposits.iter().sum();
    let (mut pad, _) = closed(&deposits);
    let a = pad.dlmm_addresses();
    let token_state = token_state_pda(&pad.owner.pubkey());
    let payer = pad.env.payer.insecure_clone();

    // The first step: the pool and the program's position exist, and the
    // position holds the guard, on the floor.
    let first = send_dlmm_create_pool(&mut pad, &payer);
    assert_eq!(first.trace, FIRST_STEP_CALLS);
    // The fee payer paid the rent of what the step created and one
    // signature. The wrapped-SOL account's rent is among it, and comes back
    // with the second step.
    let wsol_rent = wsol_rent(&pad);
    assert_eq!(first.payer_spent, rent_of(&pad, &created_by_the_first_step(&a)) + wsol_rent + SIGNATURE_FEE);
    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert!(pad.record().is_none());
    assert!(!pad.exists(&a.payout_vault));
    // The guard left the vault: what DLMM Pro took of the 10 tokens the step
    // offered, and nothing else. No SOL moved: the wrapped-SOL account, which
    // DLMM Pro's add names, holds its rent and is the program's.
    assert_eq!(GUARD_TOKENS, 10 * 1_000_000);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY - GUARD_TOKENS_IN);
    assert_eq!((pad.token_amount(&a.launch_wsol), pad.env.balance(&a.launch_wsol)), (0, wsol_rent));
    assert_eq!(pad.token_owner(&a.launch_wsol), a.launch_payer);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), pad.env.rent_exempt(0) + presale);
    assert_eq!(pad.env.balance(&a.launch_payer), 0);
    let (pool, access) = pad.dlmm_pool();
    assert_eq!(
        (pool.sqrt_price, pool.tick_current_id, pool.liquidity),
        (FLOOR_SQRT_PRICE, FLOOR_TICK, GUARD_LIQUIDITY)
    );
    assert_eq!(access.whitelisted_add_liquidity, token_state);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, GUARD_LIQUIDITY);
    assert_eq!((pad.token_amount(&a.reserve_x), pad.token_amount(&a.reserve_y)), (GUARD_TOKENS_IN, 0));

    // What the program recorded: the accounts every later instruction is
    // held against, and the template the pool was created with.
    let record = pad.dlmm_record().expect("the DLMM Pro record");
    assert_eq!(record.mint, pad.mint);
    assert_eq!(record.pool, a.pool);
    assert_eq!(record.oracle, a.oracle);
    assert_eq!((record.reserve_x, record.reserve_y), (a.reserve_x, a.reserve_y));
    assert_eq!(record.position, a.position);
    assert_eq!(record.position_nft_account, a.position_nft_account);
    assert_eq!((record.tick_array_lower, record.tick_array_upper), (a.tick_array_lower, a.tick_array_upper));
    assert_eq!(record.floor_sqrt_price, FLOOR_SQRT_PRICE);
    assert_eq!((record.floor_tick, record.top_tick, record.tick_spacing), (FLOOR_TICK, TOP_TICK, TICK_SPACING));
    assert_eq!((record.order_lamports, record.order_sale_tokens), (ORDER_LAMPORTS, ORDER_SALE_TOKENS));
    assert_eq!(record.created_at, NOW);
    // The config the pool was made through: Bench's.
    assert_eq!(record.config, BENCH_CONFIG);
    assert_eq!(record.reserved, [0u8; 32]);
    // The bump of the address a pull's temporary order will use.
    assert_eq!(
        record.order_nft_mint_bump,
        Pubkey::find_program_address(&[b"dlmm_order_nft_mint", pad.mint.as_ref()], &PROGRAM_ID).1
    );
    assert_eq!(
        Pubkey::create_program_address(
            &[b"dlmm_position_nft_mint", pad.mint.as_ref(), &[record.position_nft_mint_bump]],
            &PROGRAM_ID
        )
        .unwrap(),
        a.position_nft_mint
    );

    // The second step, seconds later: its payer pays the rent of what it
    // creates and one signature, and gets the wrapped-SOL account's rent.
    pad.env.advance(7);
    let second = send_dlmm_second_step(&mut pad, &payer);
    assert_eq!(second.trace, SECOND_STEP_CALLS);
    assert_eq!(second.payer_spent + wsol_rent, rent_of(&pad, &created_by_the_second_step(&a)) + SIGNATURE_FEE);
    assert_launched(&pad, presale, 3);
    assert_eq!(pad.record().unwrap().launched_at, NOW + 7);
    assert_eq!(pad.record().unwrap().position_nft_mint_bump, record.position_nft_mint_bump);
    // The second step leaves the record as the first wrote it.
    assert_eq!(pad.dlmm_record().unwrap().created_at, NOW);

    println!(
        "first step: {} CU, {} calls, {} lamports; second step: {} CU, {} calls, {} lamports",
        first.compute_units, first.trace, first.payer_spent, second.compute_units, second.trace, second.payer_spent
    );
    assert!(first.trace + second.trace <= MAX_TRACE);
}

#[test]
fn the_pool_carries_the_template_and_is_closed_to_everyone_but_the_program() {
    let (pad, _) = Launchpad::live(&[2 * SOL]);
    let a = pad.dlmm_addresses();
    let token_state = token_state_pda(&pad.owner.pubkey());
    let planned = planned_pool();
    let (pool, access) = pad.dlmm_pool();

    // This token's pool through Bench's config, at the address the config
    // and the two mints give it (mainnet's config, the harness's too), the
    // token state its creator.
    assert_eq!(a.config, BENCH_CONFIG);
    assert_eq!(a.pool, config_pool_pda(&BENCH_CONFIG, &pad.mint, &WSOL));
    assert_eq!((pool.token_x_mint, pool.token_y_mint), (pad.mint, WSOL));
    assert_eq!((pool.reserve_x, pool.reserve_y), (a.reserve_x, a.reserve_y));
    assert_eq!(pool.creator, token_state);
    assert_eq!(pool.pool_type, 1, "a pool through a config");
    assert_eq!(pool.pool_status, 0);
    // The config's pool creator authority is the pool's partner: the
    // program's PDA, which is what every pool of Bench's has in common. Its
    // share is none: nobody gets a partner's share of Meteora's cut.
    assert_eq!(pool.pool_partner.partner, dlmm_pool_creator());
    assert_eq!(pool.partner_fee_bps, 0);
    assert_eq!((pool.pool_partner.pending_fee_x, pool.pool_partner.pending_fee_y), (0, 0));

    // Bench's fee schedule, byte for byte what the SDK encodes, no dynamic
    // fee, fees in wrapped SOL only.
    assert_eq!(pool.fee_config.base_fee.base_fee_mode, 3);
    assert_eq!(hex(&pool.fee_config.base_fee.data), planned["baseFeeData"].as_str().unwrap());
    assert_eq!(pool.fee_config.dynamic_fee.initialized, 0);
    assert_eq!(pool.collect_fee_mode, 1);

    // The range starts at the floor, on DLMM Pro's grid.
    assert_eq!(pool.tick_spacing, TICK_SPACING);
    assert_eq!(pool.init_sqrt_price, FLOOR_SQRT_PRICE);
    assert!(pool.sqrt_price > FLOOR_SQRT_PRICE, "the trusted sale's buy moved the price up");
    // Opened by timestamp, at the first step: swaps were never held back.
    assert_eq!(pool.activation_type, 1);
    assert_eq!(pool.activation_point, NOW as u64);

    // The access rule, its only extension: nobody is named for swaps and
    // they are open; only the token state may add, withdraw or place orders,
    // until a target no swap reaches short of buying the range empty.
    assert_eq!(pool.extensions, 1 << 1);
    assert_eq!(pool.is_bitmap_extension_initialized, 0);
    assert_eq!(access.whitelisted_swap, Pubkey::default());
    assert_eq!(access.whitelisted_add_liquidity, token_state);
    assert_eq!(access.whitelisted_remove_liquidity, token_state);
    assert_eq!(access.slots[0], (0, [0u8; 15]));
    assert_eq!(access.slots[1].0, 1);
    assert_eq!(hex(&access.slots[1].1), planned["bondingCurveActivationData"].as_str().unwrap());
    assert_eq!(access.slots[1].1[0], 0, "the target isn't reached");
    assert_eq!(u64::from_le_bytes(access.slots[1].1[7..15].try_into().unwrap()), TARGET_BPS);

    // The program's position: the only liquidity, from the floor to the top,
    // none of it locked; its NFT is the token state's.
    let (header, positions) = read_positions(&pad.env, &a.position);
    assert_eq!((header.pool, header.nft_mint), (a.pool, a.position_nft_mint));
    assert_eq!(positions.len(), 1);
    let position = &positions[0];
    assert_eq!(position.unlocked_liquidity, DLMM_LIQUIDITY);
    assert_eq!((position.permanent_locked_liquidity, position.vesting_liquidity), (0, 0));
    assert_eq!((position.tick_lower, position.tick_upper), (FLOOR_TICK, TOP_TICK));
    assert_eq!(pool.liquidity, DLMM_LIQUIDITY);
    let nft = pad.env.svm.get_account(&a.position_nft_account).unwrap();
    assert_eq!(nft.owner, TOKEN_2022);
    assert_eq!(Pubkey::new_from_array(nft.data[0..32].try_into().unwrap()), a.position_nft_mint);
    assert_eq!(pad.token_owner(&a.position_nft_account), token_state);
    assert_eq!(pad.token_amount(&a.position_nft_account), 1);

    // The two ends of the range are the only ticks: DLMM Pro keeps the price
    // Bench worked out for the floor.
    let (lower_header, lower) = read_ticks(&pad.env, &a.tick_array_lower);
    let (upper_header, upper) = read_ticks(&pad.env, &a.tick_array_upper);
    assert_eq!((lower_header.pool, lower_header.tick_index), (a.pool, FLOOR_ARRAY));
    assert_eq!((upper_header.pool, upper_header.tick_index), (a.pool, TOP_ARRAY));
    assert_eq!((lower.len(), upper.len()), (1, 1));
    assert_eq!((lower[0].tick_id, lower[0].sqrt_price), (FLOOR_TICK, FLOOR_SQRT_PRICE));
    assert_eq!((upper[0].tick_id, upper[0].sqrt_price), (TOP_TICK, TOP_SQRT_PRICE));
    assert_eq!(lower[0].liquidity_net, DLMM_LIQUIDITY as i128);
    assert_eq!(upper[0].liquidity_net, -(DLMM_LIQUIDITY as i128));
    assert_eq!((lower[0].open_order_amount, upper[0].open_order_amount), (0, 0));
    let oracle: dlmm_pro::accounts::Oracle = read_dlmm(&pad.env, &a.oracle);
    assert_eq!(oracle.pool, a.pool);
}

#[test]
fn the_launch_is_recorded_by_two_events_the_program_sends_to_itself() {
    let presale = SOL / 10;
    let (mut pad, _) = closed(&[presale]);
    let a = pad.dlmm_addresses();
    let payer = pad.env.payer.insecure_clone();
    let cost = send_dlmm_launch(&mut pad, &payer);
    sent(
        &cost.meta,
        &DlmmPoolCreated {
            mint: pad.mint,
            pool: a.pool,
            position: a.position,
            tick_spacing: TICK_SPACING,
            floor_tick: FLOOR_TICK,
            top_tick: TOP_TICK,
            floor_sqrt_price: FLOOR_SQRT_PRICE,
        },
    );
    sent(
        &cost.meta,
        &Launched {
            mint: pad.mint,
            pool: a.pool,
            position: a.position,
            presale_total: presale,
            tokens_bought: pad.token_amount(&a.payout_vault),
            liquidity: DLMM_LIQUIDITY,
            // Nothing is locked on DLMM Pro.
            anchor_liquidity: 0,
            // Every order of the harness's deposits has no limit: all fill.
            refunds: 0,
        },
    );
    // Neither is in the log, which a long transaction loses the end of: the
    // only event there is the fill's, sent by the instruction before.
    assert_eq!(events(&cost.meta.logs), 1);

    // DLMM Pro's own account of the buy: the whole presale in, nothing left,
    // 1.5% in fees of which Meteora keeps a tenth, no referral, no partner.
    let swaps = cpi_events::<dlmm_pro::events::EvtSwap>(&cost.meta);
    assert_eq!(swaps.len(), 1);
    let swap = &swaps[0];
    assert_eq!(swap.pool, a.pool);
    assert!(!swap.swap_for_y);
    assert_eq!((swap.amount_in, swap.amount_left), (presale, 0));
    assert_eq!(swap.amount_out, pad.token_amount(&a.payout_vault));
    assert_eq!(swap.pre_sqrt_price, FLOOR_SQRT_PRICE);
    let fee = dlmm_presale_fee(presale);
    assert_eq!(swap.mm_fee + swap.protocol_fee, fee);
    // Meteora's cut in a pool through a config: a tenth of the fee (a fifth
    // in a launch pool).
    assert_eq!(swap.protocol_fee, fee / 10);
    assert_eq!((swap.host_fee, swap.partner_fee, swap.limit_order_fee), (0, 0, 0));
    assert!(swap.fees_on_input && !swap.fees_on_token_x);
}

#[test]
fn trusted_sales_of_every_size_launch_on_the_curve() {
    // From the smallest deposit to a sale that buys most of the supply.
    for presale in [MIN_DEPOSIT, 1_234_567, SOL / 100, SOL, 77 * SOL, 1_000 * SOL, 10_000 * SOL] {
        let (mut pad, _) = closed(&[presale]);
        let payer = pad.env.payer.insecure_clone();
        let cost = send_dlmm_launch(&mut pad, &payer);
        assert_launched(&pad, presale, 1);
        let bought = pad.record().unwrap().tokens_bought;
        println!(
            "{presale} lamports: {bought} base units bought, {} CU, {} calls",
            cost.compute_units, cost.trace
        );
    }
}

/// A template the program accepts must launch: DLMM Pro takes the tick
/// spacing, the floor's price and the fee step the program worked out, makes
/// the SDK's liquidity of the guard and then of the supply, and the trusted
/// sale buys along that template's curve, to the base unit. (The SDK's
/// numbers: `fixtures/dlmm_math.vectors.json`, as in `dlmm_settings.rs`.)
#[test]
fn a_token_launches_on_whatever_template_the_program_accepted() {
    let v = vectors();
    let templates = v["templates"].as_array().unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_string();
    let mut launched = 0;
    for (number, template) in (1u32..).zip(templates) {
        // A template whose tick arrays lie outside a pool's own bitmap is
        // refused when the admin sets it (`dlmm_settings.rs`).
        if !template["tickArraysInsidePoolBitmap"].as_bool().unwrap() {
            continue;
        }
        let m0: u64 = text(&template["startingMarketCap"]).parse().unwrap();
        let exact: u128 = text(&template["exactSqrtPrice"]).parse().unwrap();
        let tick_spacing = template["tickSpacing"].as_u64().unwrap() as u16;
        let floor_tick = template["floorTick"].as_i64().unwrap() as i32;
        let step = template["feeSqrtPriceStepBps"].as_u64().unwrap() as u32;
        let floor_sqrt_price: u128 = text(&template["floorSqrtPrice"]).parse().unwrap();
        // The guard's liquidity, what its add takes and its removal gives
        // back; then the liquidity of the supply less what that left in the
        // pool (on three of these templates one less than the whole
        // supply's), and the tokens its add takes.
        let guard_liquidity: u128 = text(&template["guardLiquidity"]).parse().unwrap();
        let guard_in: u64 = text(&template["guardTokensIn"]).parse().unwrap();
        let guard_out: u64 = text(&template["guardTokensOut"]).parse().unwrap();
        let liquidity: u128 = text(&template["launchLiquidityAfterGuard"]).parse().unwrap();
        let tokens_in: u64 = text(&template["launchTokensIn"]).parse().unwrap();
        let label = format!("{m0} lamports at tick spacing {tick_spacing}");

        let mut pad = Launchpad::before_launches(number);
        let a = pad.env.admin.pubkey();
        pad.open_launches_with(set_dlmm_template_ix(&a, m0, exact, tick_spacing, floor_tick, step, ORDER_LAMPORTS));

        let presale = 2 * SOL;
        pad.deposit(presale);
        pad.close();
        // The range's two tick arrays are the template's.
        let settings = pad.dlmm_settings().unwrap();
        let addresses = DlmmAddresses::with_arrays(
            &pad.mint,
            &token_state_pda(&pad.owner.pubkey()),
            settings.floor_array_index,
            settings.top_array_index,
        );
        let payer = pad.env.payer.insecure_clone();
        pad.prepare_fill();
        let first = pad.dlmm_create_pool_ix_with(&payer.pubkey(), DLMM_RENT_BUDGET, &addresses);

        // The first step alone, on a copy of the world: DLMM Pro makes the
        // SDK's liquidity of the guard, on the floor, and takes the SDK's
        // tokens for it.
        let world = pad.env.svm.clone();
        ok(send_v1(&mut pad, &payer, std::slice::from_ref(&first)));
        let (pool, _) = read_pool(&pad.env, &addresses.pool);
        assert_eq!(
            (pool.sqrt_price, pool.tick_current_id, pool.liquidity),
            (floor_sqrt_price, floor_tick, guard_liquidity),
            "{label}"
        );
        assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY - guard_in, "{label}");
        assert_eq!(pad.token_amount(&addresses.reserve_x), guard_in, "{label}");
        pad.env.svm = world;

        // Both steps in one transaction.
        let ixs = [first, pad.fill_orders_ix(u32::MAX), pad.dlmm_launch_ix_with(&payer.pubkey(), &addresses)];
        let meta = ok(send_v1(&mut pad, &payer, &ixs));
        assert_eq!(pad.state().phase, SalePhase::Live, "{label}");

        // DLMM Pro took the template: the pool starts on the floor, at the
        // tick spacing, and made the SDK's liquidity of the supply.
        let (pool, _) = read_pool(&pad.env, &addresses.pool);
        assert_eq!(pool.tick_spacing, tick_spacing, "{label}");
        assert_eq!(pool.init_sqrt_price, floor_sqrt_price, "{label}");
        assert_eq!(pool.liquidity, liquidity, "{label}");
        // The buy is that template's curve, to the base unit.
        let bought = pad.token_amount(&addresses.payout_vault);
        let expected = dlmm_curve_tokens_from(floor_sqrt_price, liquidity, presale - dlmm_presale_fee(presale));
        assert_eq!(bought, expected, "{label}");
        assert_eq!(pad.record().unwrap().tokens_bought, bought, "{label}");
        // The whole supply went into the position, but for what the SDK
        // says its add leaves in the vault and what the guard's way in and
        // out left in the pool (a base unit at the most).
        let left = pad.token_amount(&token_vault_pda(&pad.mint));
        assert_eq!(left, SUPPLY - (guard_in - guard_out) - tokens_in, "{label}");
        assert!(left <= 1_000 && guard_in - guard_out <= 1, "{label}");
        assert_eq!(pad.token_amount(&addresses.reserve_x), SUPPLY - left - bought, "{label}");
        assert_eq!(pad.token_amount(&addresses.reserve_y), presale, "{label}");
        launched += 1;
        println!(
            "{label}: launched with {} compute units; bought {bought}; {left} left in the vault",
            meta.compute_units_consumed
        );
    }
    assert!(launched >= 20, "{launched} templates launched");
}

/// A closed sale of `presale` lamports where someone has sent `lamports` to
/// every address the launch will create, the bitmap extension's included,
/// and to the program's PDA that signs for the pool.
fn closed_with_every_future_address_funded(presale: u64, lamports: u64) -> Launchpad {
    let (mut pad, _) = closed(&[presale]);
    let a = pad.dlmm_addresses();
    let mut futures: Vec<Pubkey> = a
        .future_of_the_pool()
        .into_iter()
        .chain(a.future_of_the_launch())
        .map(|(_, address)| address)
        .chain([a.bitmap_extension, a.pool_creator])
        .collect();
    // `launch_payer` is in both steps' lists.
    futures.sort();
    futures.dedup();
    assert_eq!(futures.len(), 16);
    for address in &futures {
        pad.env.send_lamports(address, lamports);
    }
    pad
}

/// The launch came out as without the `sent` lamports each address got
/// beforehand.
#[track_caller]
fn assert_launched_despite_the_lamports(pad: &Launchpad, presale: u64, sent: u64) {
    let a = pad.dlmm_addresses();
    assert_eq!(pad.state().phase, SalePhase::Live);
    let bought = pad.token_amount(&a.payout_vault);
    assert_eq!(bought, dlmm_curve_tokens(DLMM_LIQUIDITY, presale - dlmm_presale_fee(presale)));
    assert_eq!(pad.record().unwrap().tokens_bought, bought);
    // Exactly the presale went into the pool: lamports on Bench's
    // wrapped-SOL account stayed out of the buy. What was sent to the pool's
    // own SOL account above its rent is wrapped SOL there from the moment
    // DLMM Pro creates it: a gift the pool doesn't count, and no one's to
    // take. So that account's balance isn't the pool's SOL.
    let gift = sent.saturating_sub(pad.env.rent_exempt(165));
    assert_eq!(pad.token_amount(&a.reserve_y), presale + gift);
    let (pool, _) = pad.dlmm_pool();
    assert_eq!(pool.liquidity, DLMM_LIQUIDITY);
    // What was sent to `launch_payer` and `launch_wsol` went to the fee
    // payer; the rest stays where it was sent, the PDA's lamports included.
    assert_eq!(pad.env.balance(&a.launch_payer), 0);
    assert!(!pad.exists(&a.launch_wsol));
    assert_eq!(pad.env.balance(&a.pool_creator), sent);
    // Nobody created the bitmap extension: lamports alone don't.
    assert_eq!(pad.dlmm_pool().0.is_bitmap_extension_initialized, 0);
}

#[test]
fn lamports_sent_to_every_future_address_can_t_stop_the_launch() {
    let presale = 5 * SOL;

    // A clean launch makes 57 of the 64 calls a transaction may make, the
    // fill included (`both_steps_launch_in_one_transaction`). Lamports on the
    // eight addresses DLMM Pro creates cost it a call more each when they are
    // more than the account's rent, and two more when they are less (the
    // least an address can be sent: the rent of an empty account). Either
    // way both steps no longer fit one transaction (before step 58, with six
    // calls fewer, they still did above the rent) ...
    let least = Launchpad::new().env.rent_exempt(0);
    for (sent, label) in [(SOL / 5, "above"), (least, "below")] {
        let mut pad = closed_with_every_future_address_funded(presale, sent);
        let payer = pad.env.payer.insecure_clone();
        let failed = try_dlmm_launch_in_one(&mut pad, &payer, DLMM_RENT_BUDGET).expect_err("more than 64 calls");
        assert_eq!(
            failed.err,
            TransactionError::InstructionError(2, InstructionError::MaxInstructionTraceLengthExceeded),
            "{label}: {}",
            failed.meta.logs.join("\n")
        );
        assert_eq!(pad.state().phase, SalePhase::Closed);
        assert!(pad.dlmm_record().is_none());
        assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);

        // ... and one after the other they land either way. The first step
        // alone stays under the limit, and the second makes no more calls
        // than without the lamports.
        let mut pad = closed_with_every_future_address_funded(presale, sent);
        let a = pad.dlmm_addresses();
        let payer = pad.env.payer.insecure_clone();
        let first = send_dlmm_create_pool(&mut pad, &payer);
        assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY - GUARD_TOKENS_IN);
        // The first step creates the wrapped-SOL account at its address,
        // whatever was sent there: what is above the account's rent counts
        // as wrapped SOL in it from then on, and the launch leaves it alone.
        let rent = wsol_rent(&pad);
        assert_eq!(pad.env.balance(&a.launch_wsol), sent.max(rent), "{label}");
        assert_eq!(pad.token_amount(&a.launch_wsol), sent.saturating_sub(rent), "{label}");
        let second = send_dlmm_second_step(&mut pad, &payer);
        assert_launched_despite_the_lamports(&pad, presale, sent);
        println!(
            "every address funded {label} its rent: first step {} CU, {} calls; second step {} CU, {} calls",
            first.compute_units, first.trace, second.compute_units, second.trace
        );
        assert!(first.trace <= MAX_TRACE);
        assert_eq!(second.trace, SECOND_STEP_CALLS);

        // The fee payer got what was sent to the one account that only
        // exists inside the first step (`launch_payer`), and paid no rent,
        // the wrapped-SOL account's neither, but for the two ticks the
        // position adds to its tick arrays: DLMM Pro charges for an
        // account's growth whatever the account already holds.
        if sent > pad.env.rent_exempt(TICK_ARRAY_HEADER + 2 * TICK_LEN) {
            let ticks =
                2 * (pad.env.rent_exempt(TICK_ARRAY_HEADER + TICK_LEN) - pad.env.rent_exempt(TICK_ARRAY_HEADER));
            assert_eq!(first.payer_gained, sent - SIGNATURE_FEE - ticks);
        }
    }
}

#[test]
fn lamports_on_the_wrapped_sol_account_stay_out_of_the_buy() {
    let presale = SOL;
    // Both steps, each in its own transaction and from its own payer, with
    // `gift` lamports sent to the wrapped-SOL account's address before the
    // first step, which creates the account there, or between the two.
    // Returns what each step cost its payer (less than nothing where the
    // payer ended with more) and the tokens bought. The first step's without
    // the rent of the position's NFT, whose size follows the pool's address
    // (`the_rent_budget_is_lent_not_spent`) and so differs between launches.
    let launch_after_gift = |gift: u64, before_the_first_step: bool| {
        let (mut pad, _) = closed(&[presale]);
        let a = pad.dlmm_addresses();
        let payer = pad.env.payer.insecure_clone();
        if gift > 0 && before_the_first_step {
            pad.env.send_lamports(&a.launch_wsol, gift);
        }
        let first = send_dlmm_create_pool(&mut pad, &payer);
        if gift > 0 && !before_the_first_step {
            pad.env.send_lamports(&a.launch_wsol, gift);
        }
        let someone = stranger(&mut pad);
        let second = send_dlmm_second_step(&mut pad, &someone);
        // The pool got the presale, exactly; the sale vault keeps its rent.
        assert_eq!(pad.token_amount(&a.reserve_y), presale);
        assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), pad.env.rent_exempt(0));
        assert!(!pad.exists(&a.launch_wsol));
        assert_eq!(pad.env.balance(&a.launch_payer), 0);
        let net = |cost: &Cost| i128::from(cost.payer_spent) - i128::from(cost.payer_gained);
        let nft = i128::from(rent_of(&pad, &[a.position_nft_mint]));
        (net(&first) - nft, net(&second), pad.token_amount(&a.payout_vault), wsol_rent(&pad))
    };
    let (first, second, bought, rent) = launch_after_gift(0, false);
    assert_eq!(bought, dlmm_curve_tokens(DLMM_LIQUIDITY, presale - dlmm_presale_fee(presale)));

    // Someone sends more than the account's rent between the steps: the
    // surplus counts as wrapped SOL once the second step wraps the presale,
    // but the buy takes only the presale, and the gift ends up with whoever
    // pays for the second step.
    let gift = rent + 12_345;
    let (first_after, second_after, bought_after, _) = launch_after_gift(gift, false);
    assert_eq!(bought_after, bought);
    assert_eq!((first_after, second_after), (first, second - i128::from(gift)));

    // The same sent before the first step: the first step's payer no longer
    // lends the account's rent, and the second step's payer gets the rest.
    // And less than the rent: it spares the first step's payer that much.
    for gift in [rent + 12_345, rent, rent - 1, pad_rent_of_nothing()] {
        let (first_after, second_after, bought_after, _) = launch_after_gift(gift, true);
        assert_eq!(bought_after, bought, "{gift} lamports");
        assert_eq!(first_after, first - i128::from(gift.min(rent)), "{gift} lamports");
        assert_eq!(second_after, second - i128::from(gift.saturating_sub(rent)), "{gift} lamports");
    }
}

/// The least anyone can send an address that holds nothing: the rent of an
/// account without data.
fn pad_rent_of_nothing() -> u64 {
    Launchpad::new().env.rent_exempt(0)
}

#[test]
fn anyone_can_send_both_steps_and_gets_the_lent_rent_back() {
    let presale = 2 * SOL;
    let (mut pad, _) = closed(&[presale]);
    let a = pad.dlmm_addresses();
    let someone = stranger(&mut pad);
    let bench_payer = pad.env.balance(&pad.env.payer.pubkey());
    let cost = send_dlmm_launch(&mut pad, &someone);
    assert_launched(&pad, presale, 1);
    let mut created = created_by_the_first_step(&a);
    created.extend(created_by_the_second_step(&a));
    assert_eq!(cost.payer_spent, rent_of(&pad, &created) + SIGNATURE_FEE);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer);
}

#[test]
fn the_rent_budget_is_lent_not_spent() {
    // A budget ten times as large costs the fee payer the same: the rent of
    // what the first step created (the wrapped-SOL account's comes back with
    // the second step) and one signature. Each world is held to
    // its own accounts, not to the other's: DLMM Pro names the position's
    // NFT "Meteora Pool: " and the pool's address in base 58, which is 43 or
    // 44 characters long, so the NFT's mint is a byte smaller for about one
    // token in twenty.
    for budget in [DLMM_RENT_BUDGET, 10 * DLMM_RENT_BUDGET] {
        let (mut pad, _) = closed(&[SOL]);
        let a = pad.dlmm_addresses();
        let payer = pad.env.payer.insecure_clone();
        let before = pad.env.balance(&payer.pubkey());
        ok(try_dlmm_create_pool(&mut pad, &payer, budget));
        let spent = before - pad.env.balance(&payer.pubkey());
        assert_eq!(
            spent,
            rent_of(&pad, &created_by_the_first_step(&a)) + wsol_rent(&pad) + SIGNATURE_FEE,
            "a budget of {budget}"
        );
        assert_eq!(pad.env.balance(&a.launch_payer), 0);
    }

    // One too small for DLMM Pro's accounts, and none at all: nothing is
    // created, and the supply stays in the vault.
    let (mut pad, _) = closed(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    let a = pad.dlmm_addresses();
    for budget in [1_000_000, 1, 0] {
        fails_at(try_dlmm_create_pool(&mut pad, &payer, budget), 0);
        assert!(pad.dlmm_record().is_none());
        for (name, address) in a.future_of_the_pool() {
            assert!(!pad.exists(&address), "{name} exists after a budget of {budget}");
        }
        assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);
        assert_eq!(pad.state().phase, SalePhase::Closed);
    }
    // More than the fee payer has: the loan itself fails.
    let poor = Keypair::new();
    pad.env.svm.airdrop(&poor.pubkey(), SOL / 100).unwrap();
    fails_at(try_dlmm_create_pool(&mut pad, &poor, DLMM_RENT_BUDGET), 0);
    assert!(!pad.exists(&a.pool));
}

// ------------------------------------------------------------------ between the steps

// What anyone can do in the pool between the two steps (buy from the guard,
// move the price where the pool holds nothing), and that the second step
// launches all the same: `dlmm_outsiders.rs`.

#[test]
fn a_bitmap_extension_someone_else_paid_for_changes_nothing() {
    let presale = 3 * SOL;
    let (mut pad, _) = closed(&[presale]);
    let a = pad.dlmm_addresses();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);

    // Anyone can create a pool's bitmap extension by paying its rent. Once
    // it exists, DLMM Pro wants it named in every swap and deposit.
    let someone = stranger(&mut pad);
    let create = solana_sdk::instruction::Instruction {
        program_id: DLMM_PRO,
        accounts: anchor_lang::ToAccountMetas::to_account_metas(
            &dlmm_pro::client::accounts::InitializeTickBitmapExtension {
                pool: a.pool,
                pool_authority: DLMM_POOL_AUTHORITY,
                tick_array_bitmap_extension: a.bitmap_extension,
                funder: someone.pubkey(),
                system_program: SYSTEM_PROGRAM_ID,
            },
            None,
        ),
        data: anchor_lang::InstructionData::data(&dlmm_pro::client::args::InitializeTickBitmapExtension {}),
    };
    ok(send_v1(&mut pad, &someone, &[create]));
    assert_eq!(pad.dlmm_pool().0.is_bitmap_extension_initialized, 1);
    let extension: dlmm_pro::accounts::TickArrayBitmapExtension = read_dlmm(&pad.env, &a.bitmap_extension);
    assert_eq!(extension.pool, a.pool);

    // The second step names it, as it always does, and now passes it on.
    let second = send_dlmm_second_step(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);
    let bought = pad.token_amount(&a.payout_vault);
    assert_eq!(bought, dlmm_curve_tokens(DLMM_LIQUIDITY, presale - dlmm_presale_fee(presale)));
    println!("second step with a bitmap extension: {} CU, {} calls", second.compute_units, second.trace);

    // And trading goes on, with the extension named.
    let trader = pad.trader();
    let tokens = pad.dlmm_buy(&trader, SOL);
    assert!(tokens > 0);
    assert!(pad.dlmm_sell(&trader, tokens / 2) > 0);
}

#[test]
fn a_lapsed_close_doesn_t_launch_and_the_next_close_finishes_it() {
    // One second before the 7 days are over, both steps still run.
    let (mut pad, _) = closed(&[SOL]);
    pad.env.advance(7 * DAY - 1);
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);

    // At 7 days neither does.
    let (mut pad, _) = closed(&[SOL]);
    let a = pad.dlmm_addresses();
    pad.env.advance(7 * DAY);
    let payer = pad.env.payer.insecure_clone();
    fails_bench(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, BenchError::CloseLapsed);
    assert!(!pad.exists(&a.pool));

    // The first step landed, the second didn't within the 7 days: the close
    // lapses like any other, the second step refuses, and depositors can
    // withdraw and deposit again.
    let (mut pad, wallets) = closed(&[SOL, 2 * SOL]);
    let a = pad.dlmm_addresses();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.env.advance(7 * DAY);
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::CloseLapsed);
    assert_eq!(pad.state().phase, SalePhase::Closed);
    ok(pad.withdraw(&wallets[0]));
    assert_eq!(pad.state().phase, SalePhase::Open);
    // An open sale has no fill book (the book is the close's), so the second
    // step is refused before it runs.
    fails_with(try_dlmm_launch(&mut pad, &payer), 0, anchor_code(anchor_lang::error::ErrorCode::AccountNotInitialized));
    pad.deposit(4 * SOL);

    // A day after the lapse the owner closes again. The pool exists, so the
    // first step can't run twice; the second alone launches, with the sale
    // as it stands now.
    pad.env.advance(DAY);
    ok(pad.try_close());
    assert_eq!(pad.state().phase, SalePhase::Closed);
    fails_in_use(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, &a.dlmm_pool);
    send_dlmm_second_step(&mut pad, &payer);
    assert_launched(&pad, 6 * SOL, 2);
}

// ------------------------------------------------------------------ once, on one AMM

#[test]
fn only_a_closed_sale_launches() {
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    let a = pad.dlmm_addresses();
    let payer = pad.env.payer.insecure_clone();
    // Open: the owner hasn't closed it.
    fails_bench(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, BenchError::SaleNotClosed);
    assert_eq!(pad.state().phase, SalePhase::Open);
    assert!(pad.dlmm_record().is_none());
    assert!(!pad.exists(&a.pool));
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);
}

#[test]
fn a_token_launches_once() {
    let (mut pad, _) = Launchpad::live(&[SOL]);
    let a = pad.dlmm_addresses();
    let bought = pad.token_amount(&a.payout_vault);
    let payer = pad.env.payer.insecure_clone();
    // Both records exist, so each step stops where it would create its own.
    fails_in_use(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, &a.dlmm_pool);
    fails_in_use(try_dlmm_launch(&mut pad, &payer), 0, &a.launch_record);
    assert_eq!(pad.state().phase, SalePhase::Live);
    assert_eq!(pad.token_amount(&a.payout_vault), bought);
    assert_eq!(pad.record().unwrap().amm, bench::AMM_DLMM_PRO);
}

/// The template the tests change to: 50 SOL at tick spacing 64 (the SDK's
/// vectors, `fixtures/dlmm_math.vectors.json`), with an order of 0.002 SOL.
/// Its starting market cap, tick spacing, floor, top, fee step, access
/// target and order all differ from the planned template's. The instruction
/// and the vectors' entry.
fn template_50_sol_at_64(admin: &Pubkey) -> (Instruction, Value) {
    let v = vectors();
    let template = v["templates"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["startingMarketCap"] == "50000000000" && t["tickSpacing"] == 64)
        .expect("50 SOL at tick spacing 64")
        .clone();
    let exact: u128 = template["exactSqrtPrice"].as_str().unwrap().parse().unwrap();
    let floor_tick = template["floorTick"].as_i64().unwrap() as i32;
    let step = template["feeSqrtPriceStepBps"].as_u64().unwrap() as u32;
    let ix = set_dlmm_template_ix(admin, 50 * SOL, exact, 64, floor_tick, step, 2 * ORDER_LAMPORTS);
    (ix, template)
}

/// Devnet's settings: launches open and the template not frozen. Since the
/// first review's H017 no instruction leads there.
fn unfreeze(pad: &mut Launchpad) {
    pad.rewrite::<bench::Global>(global_pda(), |global| global.template_frozen = false);
}

/// The token's DLMM Pro record, byte for byte.
fn dlmm_record_bytes(pad: &Launchpad) -> Vec<u8> {
    pad.env.svm.get_account(&dlmm_pool_pda(&pad.mint)).unwrap().data
}

#[test]
fn a_template_changed_while_a_sale_is_closed_is_the_one_its_pool_takes() {
    // The sale closed under the planned template (100 SOL at tick spacing 32).
    let (mut pad, _) = closed(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    let admin = pad.env.admin.insecure_clone();
    // Then the admin changes the template, which isn't frozen. Nothing ties a
    // closed sale to the template of its close: its first step takes the
    // template as it is when the step runs. Since the first review's H017
    // launches open only on a frozen template, so only devnet's settings
    // (opened before that, and never frozen) can still get here: the test
    // writes that state.
    unfreeze(&mut pad);
    let (ix, template) = template_50_sol_at_64(&admin.pubkey());
    ok(pad.env.send(&[ix], &[&admin]));
    let settings = pad.dlmm_settings().unwrap();
    let a = DlmmAddresses::with_arrays(
        &pad.mint,
        &token_state_pda(&pad.owner.pubkey()),
        settings.floor_array_index,
        settings.top_array_index,
    );
    let ix = pad.dlmm_create_pool_ix_with(&payer.pubkey(), DLMM_RENT_BUDGET, &a);
    ok(send_v1(&mut pad, &payer, &[ix]));

    // The record holds the new template ...
    let record = pad.dlmm_record().unwrap();
    assert_eq!(record.tick_spacing, 64);
    assert_eq!(i64::from(record.floor_tick), template["floorTick"].as_i64().unwrap());
    assert_eq!(i64::from(record.top_tick), template["topTick"].as_i64().unwrap());
    assert_eq!(record.floor_sqrt_price.to_string(), template["floorSqrtPrice"].as_str().unwrap());
    assert_eq!(record.order_lamports, 2 * ORDER_LAMPORTS);
    assert_eq!(record.order_sale_tokens, settings.order_sale_tokens);
    assert_ne!(record.order_sale_tokens, ORDER_SALE_TOKENS);
    // ... and so does DLMM Pro's pool: the grid, the floor, the fee step (at
    // bytes 16 to 20 of the fee schedule's data) and the access rule's target.
    let (pool, access) = read_pool(&pad.env, &a.pool);
    assert_eq!(pool.tick_spacing, 64);
    assert_eq!((pool.init_sqrt_price, pool.sqrt_price), (record.floor_sqrt_price, record.floor_sqrt_price));
    let step = template["feeSqrtPriceStepBps"].as_u64().unwrap() as u32;
    assert_eq!(pool.fee_config.base_fee.data[16..20], step.to_le_bytes());
    let target = u64::from_le_bytes(access.slots[1].1[7..15].try_into().unwrap());
    assert_eq!(target.to_string(), template["targetIncreaseBps"].as_str().unwrap());

    // The fill takes its curve from the record, and the second step
    // launches on that template's curve.
    pad.prepare_fill();
    pad.fill_all();
    let ix = pad.dlmm_launch_ix_with(&payer.pubkey(), &a);
    ok(send_v1(&mut pad, &payer, &[ix]));
    assert_eq!(pad.state().phase, SalePhase::Live);
    let liquidity: u128 = template["launchLiquidity"].as_str().unwrap().parse().unwrap();
    assert_eq!(read_pool(&pad.env, &a.pool).0.liquidity, liquidity);
    let bought = pad.token_amount(&a.payout_vault);
    let net = SOL - dlmm_presale_fee(SOL);
    assert_eq!(bought, dlmm_curve_tokens_from(record.floor_sqrt_price, liquidity, net));
}

#[test]
fn a_template_changed_between_the_steps_reaches_neither_the_launch_nor_a_pull() {
    // The pool is created under the planned template ...
    let (mut pad, _) = closed(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    let admin = pad.env.admin.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    let created = dlmm_record_bytes(&pad);
    // ... then the admin changes every value of the template (devnet's
    // settings only, as above).
    unfreeze(&mut pad);
    let (ix, _) = template_50_sol_at_64(&admin.pubkey());
    ok(pad.env.send(&[ix], &[&admin]));
    let changed = pad.dlmm_settings().unwrap();
    assert_ne!(changed.floor_sqrt_price, FLOOR_SQRT_PRICE);
    assert_ne!((changed.order_lamports, changed.order_sale_tokens), (ORDER_LAMPORTS, ORDER_SALE_TOKENS));

    // The second step takes the pool as it was created: the planned
    // template's floor, liquidity and curve (`assert_launched`).
    send_dlmm_second_step(&mut pad, &payer);
    assert_launched(&pad, SOL, 1);
    assert_eq!(dlmm_record_bytes(&pad), created);

    // So does every later pull: each lands on the pool's own floor and sells
    // half of what the pool's own order takes into it.
    let trader = pad.trader();
    for lamports in [3 * SOL, 5 * SOL] {
        pad.dlmm_buy(&trader, lamports);
        let out = pad.dlmm_pull();
        let events = cpi_events::<Pulled>(&out.meta);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].tokens_sold, ORDER_SALE_TOKENS);
        let (pool, _) = pad.dlmm_pool();
        assert_eq!((pool.sqrt_price, pool.tick_current_id), (FLOOR_SQRT_PRICE, FLOOR_TICK));
        assert_eq!(pad.dlmm_position().unlocked_liquidity, pool.liquidity);
        assert_eq!(dlmm_record_bytes(&pad), created);
    }
    assert_eq!(pad.record().unwrap().pulls, 2);
}

#[test]
fn neither_step_runs_for_a_sale_that_isn_t_closed_even_with_launches_never_opened() {
    // The template is set, but launches were never opened, so no sale can
    // have been closed. The two steps take no global settings: the sale's own
    // phase is all that stops them.
    let mut pad = Launchpad::before_launches(31);
    let admin = pad.env.admin.insecure_clone();
    load_dlmm_program(&mut pad.env);
    ok(pad.env.send(&[planned_dlmm_template_ix(&admin.pubkey())], &[&admin]));
    pad.set_dlmm_config();
    pad.deposit(SOL);
    pad.register_pull_key();
    assert!(!pad.env.global().launches_open);
    let a = pad.dlmm_addresses();
    let payer = pad.env.payer.insecure_clone();
    let state = token_state_pda(&pad.owner.pubkey());
    let sale_vault = pad.env.balance(&sale_vault_pda(&pad.mint));

    // The first step.
    fails_bench(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, BenchError::SaleNotClosed);
    assert!(pad.dlmm_record().is_none());
    assert!(!pad.exists(&a.pool));

    // The second, for a pool no instruction could have created here: the
    // test writes the sale closed for the first step, then open again.
    let now = pad.env.now();
    pad.rewrite::<TokenState>(state, |state| {
        state.phase = SalePhase::Closed;
        state.closed_at = now;
    });
    send_dlmm_create_pool(&mut pad, &payer);
    pad.prepare_fill();
    pad.fill_all();
    pad.rewrite::<TokenState>(state, |state| state.phase = SalePhase::Open);
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::SaleNotClosed);
    assert_eq!(pad.state().phase, SalePhase::Open);
    assert!(pad.record().is_none());
    assert!(!pad.exists(&a.payout_vault));
    // The pool still holds the guard and nothing else.
    assert_eq!(pad.dlmm_pool().0.liquidity, GUARD_LIQUIDITY);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY - GUARD_TOKENS_IN);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), sale_vault);
}

#[test]
fn the_first_step_needs_its_settings() {
    let (mut pad, _) = closed(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    // No instruction leads here: only `set_dlmm_template` creates the
    // account, and it always writes a template. So the test writes it.
    pad.rewrite::<DlmmSettings>(dlmm_settings_pda(), |settings| settings.floor_sqrt_price = 0);
    fails_bench(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, BenchError::LaunchSettingsNotSet);
    assert!(pad.dlmm_record().is_none());
}

#[test]
fn the_first_step_needs_bench_s_config() {
    let (mut pad, _) = closed(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    // A deployment whose program was upgraded and whose config isn't set
    // yet: the settings name none, which is the System Program's address, so
    // the address check alone would take it. The step refuses before any
    // call.
    pad.rewrite::<DlmmSettings>(dlmm_settings_pda(), |settings| settings.pool_config = Pubkey::default());
    let a = DlmmAddresses::with_config(&pad.mint, &token_state_pda(&pad.owner.pubkey()), Pubkey::default());
    let ix = pad.dlmm_create_pool_ix_with(&payer.pubkey(), DLMM_RENT_BUDGET, &a);
    fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::DlmmConfigNotSet);
    assert!(pad.dlmm_record().is_none());
    assert!(!pad.exists(&a.pool));

    // Once it is set, the same sale launches.
    pad.set_dlmm_config();
    send_dlmm_create_pool(&mut pad, &payer);
    send_dlmm_second_step(&mut pad, &payer);
    assert_launched(&pad, SOL, 1);
}

#[test]
fn a_config_changed_while_a_sale_is_closed_is_the_one_its_pool_takes() {
    // Two sales close under Bench's config; the first launches through it.
    let (mut pad, _) = closed(&[SOL]);
    let payer = pad.env.payer.insecure_clone();
    let admin = pad.env.admin.insecure_clone();
    let (other, _) = pad.other_token(32, &[2 * SOL]);
    pad.as_token(&other, |pad| {
        pad.close();
        pad.prepare_fill();
    });
    let first = pad.dlmm_addresses();
    send_dlmm_launch(&mut pad, &payer);
    assert_eq!(pad.dlmm_record().unwrap().config, BENCH_CONFIG);

    // Then Meteora issues another config for the program's PDA, and the
    // admin sets it. The template is frozen; the config can still change.
    assert!(pad.env.global().template_frozen);
    let new_config = create_dynamic_config(&mut pad.env, &dlmm_pool_creator(), 7, 0, 0);
    ok(pad.env.send(&[set_dlmm_config_ix(&admin.pubkey(), &new_config)], &[&admin]));
    assert_eq!(pad.dlmm_settings().unwrap().pool_config, new_config);

    // The second sale's pool is made through the new config, at the address
    // that config gives it ...
    let b = DlmmAddresses::with_config(&other.mint, &token_state_pda(&other.owner.pubkey()), new_config);
    pad.as_token(&other, |pad| {
        let ix = pad.dlmm_create_pool_ix_with(&payer.pubkey(), DLMM_RENT_BUDGET, &b);
        ok(send_v1(pad, &payer, &[ix]));
        let record = pad.dlmm_record().unwrap();
        assert_eq!((record.pool, record.config), (b.pool, new_config));
        let (pool, _) = read_pool(&pad.env, &b.pool);
        assert_eq!((pool.pool_type, pool.pool_partner.partner), (1, dlmm_pool_creator()));
        pad.prepare_fill();
        pad.fill_all();
        let ix = pad.dlmm_launch_ix_with(&payer.pubkey(), &b);
        ok(send_v1(pad, &payer, &[ix]));
        assert_eq!(pad.state().phase, SalePhase::Live);
    });

    // ... and the first token keeps its pool: trades and pulls go on there.
    assert_eq!(pad.dlmm_record().unwrap().pool, first.pool);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 3 * SOL);
    pad.dlmm_pull();
    assert_eq!(pad.record().unwrap().pulls, 1);
}

// ------------------------------------------------------------------ only this token's accounts

#[test]
fn the_first_step_takes_only_this_token_s_and_dlmm_pro_s_own_accounts() {
    let (mut pad, _) = closed(&[SOL]);
    let a = pad.dlmm_addresses();

    // 29 accounts, the global settings not among them.
    let ix = pad.dlmm_create_pool_ix(&pad.env.payer.pubkey(), DLMM_RENT_BUDGET);
    assert_eq!(ix.accounts.len(), 29);
    assert_eq!(ix.accounts[first::LAUNCH_WSOL].pubkey, a.launch_wsol);
    assert_eq!(ix.accounts[first::SYSTEM_PROGRAM].pubkey, SYSTEM_PROGRAM_ID);
    assert_eq!(ix.accounts[first::MINT].pubkey, pad.mint);
    assert!(ix.accounts.iter().all(|meta| meta.pubkey != global_pda()));

    // DLMM Pro's fixed accounts, the program itself and the associated token
    // program are checked by address.
    for position in [first::POOL_AUTHORITY, first::DLMM_EVENT_AUTHORITY, first::DLMM_PROGRAM, first::ASSOCIATED_TOKEN_PROGRAM] {
        fails_bench(create_pool_with(&mut pad, position, MPL_ID), 0, BenchError::WrongDlmmAccount);
    }

    // The mints are this token's and wrapped SOL.
    let mint = pad.mint;
    fails_bench(create_pool_with(&mut pad, first::MINT, WSOL), 0, BenchError::WrongMint);
    fails_bench(create_pool_with(&mut pad, first::WSOL_MINT, mint), 0, BenchError::WrongMint);

    // The program's own addresses are derived, not taken.
    let other = Pubkey::new_unique();
    for (position, account) in [
        (first::DLMM_SETTINGS, "dlmm_settings"),
        // The config is the one the settings name.
        (first::DLMM_CONFIG, "dlmm_config"),
        // The wrapped-SOL account DLMM Pro's add names: the token's own.
        (first::LAUNCH_WSOL, "launch_wsol"),
        (first::POOL_CREATOR, "pool_creator"),
        (first::TOKEN_VAULT, "token_vault"),
        (first::POSITION_NFT_MINT, "position_nft_mint"),
        // The pool is the pair's pool through the config, at DLMM Pro's own
        // address for it.
        (first::POOL, "pool"),
    ] {
        let failed = create_pool_with(&mut pad, position, other).expect_err(account);
        assert!(
            matches!(failed.err, TransactionError::InstructionError(0, InstructionError::Custom(_))),
            "{account}: {:?}",
            failed.err
        );
        // It is Bench's own check of the address that refuses it: DLMM Pro,
        // which would refuse a wrong pool too, is never called.
        let logs = failed.meta.logs.join("\n");
        assert!(!logs.contains(&format!("Program {DLMM_PRO} invoke")), "{account}: DLMM Pro was called\n{logs}");
    }
    // Another token's state: its mint isn't the one named.
    let (other_token, _) = pad.other_token(32, &[SOL]);
    let other_state = token_state_pda(&other_token.owner.pubkey());
    fails_at(create_pool_with(&mut pad, first::TOKEN_STATE, other_state), 0);

    assert!(pad.dlmm_record().is_none());
    assert!(!pad.exists(&a.pool));
}

#[test]
fn the_second_step_takes_only_the_accounts_the_first_recorded() {
    let (mut pad, _) = closed(&[SOL]);
    let a = pad.dlmm_addresses();
    let payer = pad.env.payer.insecure_clone();

    // 29 accounts, the global settings not among them; the fill book last
    // before the program's own two.
    let ix = pad.dlmm_launch_ix(&payer.pubkey());
    assert_eq!(ix.accounts.len(), 29);
    assert_eq!(ix.accounts[second::MINT].pubkey, pad.mint);
    assert!(ix.accounts.iter().all(|meta| meta.pubkey != global_pda()));
    send_dlmm_create_pool(&mut pad, &payer);

    // Every DLMM Pro account of the token is the one in its record: here
    // each is swapped for another of the same kind where there is one.
    for (position, other) in [
        (second::POOL, a.oracle),
        (second::ORACLE, a.pool),
        (second::RESERVE_X, a.reserve_y),
        (second::RESERVE_Y, a.reserve_x),
        (second::POSITION, a.pool),
        (second::POSITION_NFT_ACCOUNT, a.reserve_x),
        (second::TICK_ARRAY_LOWER, a.tick_array_upper),
        (second::TICK_ARRAY_UPPER, a.tick_array_lower),
        (second::POOL_AUTHORITY, a.pool),
        (second::DLMM_EVENT_AUTHORITY, bench_event_authority()),
        (second::DLMM_PROGRAM, MPL_ID),
        (second::MEMO_PROGRAM, MPL_ID),
    ] {
        fails_bench(launch_with(&mut pad, position, other), 0, BenchError::WrongDlmmAccount);
    }
    fails_bench(launch_with(&mut pad, second::MINT, WSOL), 0, BenchError::WrongMint);

    // Another token's accounts, where the address is derived from the mint.
    let (other_token, _) = pad.other_token(32, &[SOL]);
    for (position, other) in [
        (second::DLMM_POOL, dlmm_pool_pda(&other_token.mint)),
        (second::TOKEN_VAULT, token_vault_pda(&other_token.mint)),
        (second::SALE_VAULT, sale_vault_pda(&other_token.mint)),
    ] {
        fails_at(launch_with(&mut pad, position, other), 0);
    }

    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert!(pad.record().is_none());
    send_dlmm_second_step(&mut pad, &payer);
    assert_launched(&pad, SOL, 1);
}

// ------------------------------------------------------------------ after the launch

#[test]
fn depositors_are_paid_out_as_after_any_launch() {
    let deposits = [300_000_000, 700_000_000, 1_234_567_891, MIN_DEPOSIT];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let bought = pad.record().unwrap().tokens_bought;
    assert_eq!(pad.record().unwrap().unpaid_tickets, 4);
    // What the fill owes each (the book closes with the last payout).
    let owed = pad.expected_payouts();

    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let payer = pad.env.payer.insecure_clone();
    ok(payout(&mut pad, &payer, &pairs));
    let mut paid = 0;
    for (account, wallet) in accounts.iter().zip(&wallets) {
        let got = pad.token_amount(account);
        assert_eq!(got, owed[&wallet.pubkey()].0);
        // No limits: every order fills, and nothing is refunded.
        assert_eq!(owed[&wallet.pubkey()].1, 0);
        paid += got;
    }
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
    // The rounding's remainder went back to the token vault with the last
    // ticket, and the payout vault is closed.
    assert!(bought - paid < 4);
    assert!(!pad.exists(&a.payout_vault));
}

#[test]
fn the_pool_trades_once_the_token_is_live() {
    let (mut pad, _) = Launchpad::live(&[SOL]);
    let a = pad.dlmm_addresses();
    let before = pad.dlmm_pool().0.sqrt_price;
    let trader = pad.trader();
    let tokens = pad.dlmm_buy(&trader, 2 * SOL);
    assert!(tokens > 0);
    let after_buy = pad.dlmm_pool().0.sqrt_price;
    assert!(after_buy > before);
    let lamports = pad.dlmm_sell(&trader, tokens);
    // Selling everything back returns less than was paid: 1.5% each way.
    assert!(lamports < 2 * SOL && lamports > 2 * SOL * 96 / 100, "{lamports}");
    let after_sale = pad.dlmm_pool().0.sqrt_price;
    assert!(after_sale < after_buy && after_sale >= before);
    assert_eq!(pad.dlmm_position().unlocked_liquidity, DLMM_LIQUIDITY);
    assert_eq!(pad.token_owner(&a.position_nft_account), token_state_pda(&pad.owner.pubkey()));
}

// ------------------------------------------------------------------ limits

#[test]
fn the_launch_stays_within_the_transaction_limits() {
    let (mut pad, _) = closed(&[10 * SOL]);
    let payer = pad.env.payer.insecure_clone();
    let first = pad.dlmm_create_pool_ix(&payer.pubkey(), DLMM_RENT_BUDGET);
    let second = pad.dlmm_launch_ix(&payer.pubkey());
    let sizes = [
        v1_size(&payer.pubkey(), std::slice::from_ref(&first)),
        v1_size(&payer.pubkey(), std::slice::from_ref(&second)),
        v1_size(&payer.pubkey(), &[first.clone(), second.clone()]),
    ];
    println!(
        "bytes as version 1 transactions: first step {}, second step {}, both {} (of {MAX_V1_BYTES}); accounts: {} and {}",
        sizes[0],
        sizes[1],
        sizes[2],
        first.accounts.len(),
        second.accounts.len()
    );
    assert!(sizes.iter().all(|size| *size <= MAX_V1_BYTES));
    let cost = send_dlmm_launch(&mut pad, &payer);
    println!("both steps: {} CU, {} of {MAX_TRACE} calls", cost.compute_units, cost.trace);
    assert!(cost.trace <= MAX_TRACE);
    // The app sends both steps with a limit of 600,000 compute units and
    // the fill's own (`app/lib/server/dlmm-launch-chain.ts`).
    assert!(cost.compute_units < 500_000, "{} CU", cost.compute_units);
}

// ------------------------------------------------------------------ the fee schedule and the clock

/// Why Bench's quote takes no clock (`app/lib/dlmm/quote.ts`). DLMM Pro's
/// schedule ends at the pool's activation point plus its expiry, after which
/// the fee is the floor for good, and it counts the time before the
/// activation point as run out too (the SDK's `getPassedPeriod`). A Bench
/// pool is activated by timestamp at its creation and its schedule runs for
/// u32::MAX seconds, about 136 years, so neither can happen to a member's
/// trade. This holds DLMM Pro to exactly that.
#[test]
fn the_fee_follows_the_clock_only_136_years_after_the_launch() {
    let (mut pad, _) = Launchpad::live(&[MIN_DEPOSIT]);
    let trader = pad.trader();
    let created = pad.env.now();
    let (pool, _) = pad.dlmm_pool();
    assert_eq!(pool.activation_type, 1);
    assert_eq!(pool.activation_point, created as u64);
    // The schedule in the pool's fee bytes, as the SDK's
    // `encodeMarketCapSchedulerBaseFeeData` lays them out: the fee at the
    // start and what a step takes off it (both parts in 10^9), the step,
    // the expiry and the number of steps.
    let data = pool.fee_config.base_fee.data;
    let top = u64::from_le_bytes(data[..8].try_into().unwrap());
    let reduction = u64::from_le_bytes(data[8..16].try_into().unwrap());
    let expiry = u32::from_le_bytes(data[20..24].try_into().unwrap());
    let steps = u16::from_le_bytes(data[24..26].try_into().unwrap());
    let floor = top - u64::from(steps) * reduction;
    assert_eq!(expiry, u32::MAX);
    assert_eq!((top, floor), (15_000_000, 3_600_000));
    let fee_of = |lamports: u64, rate: u64| (u128::from(lamports) * u128::from(rate)).div_ceil(1_000_000_000) as u64;

    let held = pad.dlmm_buy(&trader, SOL);
    // At `time`, each on a copy of the world: the fee of a buy of 1 SOL, and
    // the fee of a sale of half the trader's tokens with the SOL the sale
    // brought before the fee. All by DLMM Pro's own account of the trade.
    let fees_at = |pad: &mut Launchpad, time: i64| {
        let world = pad.env.svm.clone();
        pad.env.set_time(time);
        let buy = cpi_events::<dlmm_pro::events::EvtSwap>(&ok(pad.try_dlmm_buy(&trader, SOL))).remove(0);
        pad.env.svm = world.clone();
        pad.env.set_time(time);
        let sale = cpi_events::<dlmm_pro::events::EvtSwap>(&ok(pad.try_dlmm_sell(&trader, held / 2))).remove(0);
        pad.env.svm = world;
        // Either way the fee is in SOL: of what a buy pays in, of what a sale pays out.
        assert!(buy.fees_on_input && !sale.fees_on_input);
        assert!(!buy.fees_on_token_x && !sale.fees_on_token_x);
        let sale_fee = sale.mm_fee + sale.protocol_fee;
        (buy.mm_fee + buy.protocol_fee, sale_fee, sale.amount_out + sale_fee)
    };

    // At the launch, a century later, and in the schedule's last second: the
    // top fee, for the price is still below the first step.
    for later in [0, 100 * 365 * DAY, i64::from(u32::MAX)] {
        let (buy, sale, sale_brought) = fees_at(&mut pad, created + later);
        assert_eq!(buy, fee_of(SOL, top), "{later} seconds after the launch");
        assert_eq!(sale, fee_of(sale_brought, top), "{later} seconds after the launch");
    }
    // One second on: the floor, at the same price, for buys and for sales.
    let (buy, sale, sale_brought) = fees_at(&mut pad, created + i64::from(u32::MAX) + 1);
    assert_eq!(buy, fee_of(SOL, floor));
    assert_eq!(sale, fee_of(sale_brought, floor));

    // Before the activation point (the clock set back, which no chain does)
    // DLMM Pro doesn't refuse a trade: it charges the floor then too.
    let (buy, sale, sale_brought) = fees_at(&mut pad, created - 1);
    assert_eq!(buy, fee_of(SOL, floor));
    assert_eq!(sale, fee_of(sale_brought, floor));
}

/// A token vault that isn't whole (no instruction leads there; the first
/// review's H012) is refused at both steps' entry, before any call into
/// DLMM Pro.
#[test]
fn a_token_vault_that_isn_t_whole_stops_both_steps_of_the_launch() {
    // Delegate tag at 72, close-authority tag at 129, holder at 32.
    for (offset, value) in [(72usize, 1u8), (129, 1), (32, 7)] {
        let (mut pad, _) = closed(&[SOL]);
        let payer = pad.env.payer.insecure_clone();
        let vault = token_vault_pda(&pad.mint);
        let whole = pad.env.svm.get_account(&vault).unwrap();
        let mut spoiled = whole.clone();
        spoiled.data[offset] = value;
        pad.env.svm.set_account(vault, spoiled.clone()).unwrap();
        fails_bench(try_dlmm_create_pool(&mut pad, &payer, DLMM_RENT_BUDGET), 0, BenchError::VaultNotIntact);
        // The first step on a whole vault, then the vault spoiled for the second.
        pad.env.svm.set_account(vault, whole).unwrap();
        send_dlmm_create_pool(&mut pad, &payer);
        let mut now = pad.env.svm.get_account(&vault).unwrap();
        now.data[offset] = value;
        pad.env.svm.set_account(vault, now).unwrap();
        fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::VaultNotIntact);
    }
}
