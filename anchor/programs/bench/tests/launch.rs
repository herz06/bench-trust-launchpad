//! The launch, against the real DAMM v2 program (mainnet's build, see
//! `tests/fixtures/README.md`) and a copy of Bench's devnet config account
//! (`docs/creator-withdrawal-model.md`, Presale and launch 3–5 and Closing the
//! trusted sale; `docs/damm-v2.md`).
//!
//! The harness (`common/launchpad.rs`) gets there the way Bench does: the
//! admin sets the config and the template and opens launches, connections
//! deposit, and the owner closes the sale with `close_sale`.

mod common;

use bench::{cp_amm, BenchError, Launched, SalePhase};
use common::launchpad::*;
use common::*;
use solana_sdk::{
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

/// Positions of the launch's accounts, for the tests that swap one out.
const MINT: usize = 4;
const WSOL_MINT: usize = 5;
const TOKEN_VAULT: usize = 6;
const SALE_VAULT: usize = 7;
const POSITION_NFT_MINT: usize = 12;
const DAMM_CONFIG: usize = 14;
const POOL_AUTHORITY: usize = 15;
const DAMM_PROGRAM: usize = 24;

const SOL: u64 = LAMPORTS_PER_SOL;

/// The owner closes; Bench's payer pays the fee.
fn close(pad: &mut Launchpad) -> TxResult {
    pad.try_close()
}

/// A funded wallet that has nothing to do with Bench.
fn stranger(pad: &mut Launchpad) -> Keypair {
    let wallet = Keypair::new();
    pad.env.svm.airdrop(&wallet.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    wallet
}

/// A second token, owned by someone else, in the same environment.
fn another_token(pad: &mut Launchpad) -> (Keypair, Pubkey) {
    let owner = Keypair::new();
    let (mint, result) = pad.env.create_token(&owner.pubkey(), 32);
    ok(result);
    (owner, mint.pubkey())
}

/// The launch with the account at `position` replaced by `address`.
fn launch_with(pad: &mut Launchpad, position: usize, address: Pubkey) -> TxResult {
    let payer = pad.env.payer.insecure_clone();
    let mut ix = pad.launch_ix(&payer.pubkey(), RENT_BUDGET);
    ix.accounts[position].pubkey = address;
    send_with_budget(&mut pad.env, &payer, ix)
}

#[test]
fn the_launch_creates_the_pool_locks_the_anchor_and_buys_in_one_instruction() {
    let mut pad = Launchpad::damm_new();
    let deposits = [LAMPORTS_PER_SOL / 2, LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 4];
    for amount in deposits {
        pad.deposit(amount);
    }
    let presale: u64 = deposits.iter().sum();
    assert_eq!(pad.state().presale_total, presale);
    pad.close();

    let a = pad.addresses();
    let sale_vault = sale_vault_pda(&pad.mint);
    let sale_vault_before = pad.env.balance(&sale_vault);
    // Anyone can launch: a stranger pays.
    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    let launch = pad.launch_ix(&stranger.pubkey(), RENT_BUDGET);
    let size = v1_size(&stranger.pubkey(), &[launch.clone()]);
    let sent = send_launch(&mut pad, &stranger);

    // Live, once, with its record.
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Live);
    assert_eq!(state.presale_total, presale);
    let record = pad.record().unwrap();
    assert_eq!(record.mint, pad.mint);
    assert_eq!(record.pool, a.pool);
    assert_eq!(record.position, a.position);
    assert_eq!(record.launched_at, pad.env.now());
    assert_eq!(record.unpaid_tickets, 3);

    // The depositors' tokens: the curve's amount for the presale after the 1.5% fee.
    let bought = pad.token_amount(&a.payout_vault);
    assert_eq!(record.tokens_bought, bought);
    assert_eq!(pad.token_owner(&a.payout_vault), token_state_pda(&pad.owner.pubkey()));
    let expected = curve_tokens(presale - presale_fee(presale));
    let off = bought.abs_diff(expected);
    assert!(off <= 2, "bought {bought}, the curve gives {expected}");

    // The supply is in the pool; the sale vault keeps only its rent; the
    // launch's helpers are gone again.
    let left_in_vault = pad.token_amount(&token_vault_pda(&pad.mint));
    assert_eq!(pad.token_amount(&a.damm_token_a_vault), SUPPLY - left_in_vault - bought);
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), presale);
    assert_eq!(pad.env.balance(&sale_vault), sale_vault_before - presale);
    assert_eq!(pad.env.balance(&sale_vault), pad.env.rent_exempt(0));
    assert!(!pad.exists(&a.launch_payer));
    assert!(!pad.exists(&a.launch_wsol));

    // The position belongs to the token state, a program address.
    assert_eq!(pad.env.svm.get_account(&a.pool).unwrap().owner, CP_AMM);
    assert_eq!(pad.env.svm.get_account(&a.position).unwrap().owner, CP_AMM);
    let nft_account = pad.env.svm.get_account(&a.position_nft_account).unwrap();
    assert_eq!(nft_account.owner, TOKEN_2022);
    assert_eq!(pad.token_owner(&a.position_nft_account), token_state_pda(&pad.owner.pubkey()));
    assert_eq!(pad.token_amount(&a.position_nft_account), 1);

    println!("--- launch, 3 depositors, {presale} lamports ---");
    println!("compute units: {}", sent.compute_units);
    println!("instruction trace: {} of 64", sent.trace);
    println!("size as a version 1 transaction: {size} bytes, {} accounts", launch.accounts.len() + 1);
    println!("the payer spent {} lamports (fee, rent)", sent.payer_spent);
    println!("tokens bought: {bought} (curve: {expected}, off by {off})");
    println!("left in the token vault: {left_in_vault} base units");
    for (name, address) in a.future() {
        let account = pad.env.svm.get_account(&address);
        match account {
            Some(account) if account.lamports > 0 => {
                println!("  {name}: {} bytes, {} lamports", account.data.len(), account.lamports)
            }
            _ => println!("  {name}: gone"),
        }
    }
}

#[test]
fn lamports_sent_to_every_future_address_change_nothing() {
    let mut pad = Launchpad::damm_new();
    let presale = LAMPORTS_PER_SOL;
    pad.deposit(presale);
    pad.close();

    // The cheapest way to make an address exist: the rent of an empty account.
    let a = pad.addresses();
    let gift = pad.env.rent_exempt(0);
    for (_, address) in a.future() {
        pad.env.send_lamports(&address, gift);
    }
    let sale_vault = sale_vault_pda(&pad.mint);
    let sale_vault_before = pad.env.balance(&sale_vault);

    let payer = pad.env.payer.insecure_clone();
    let sent = send_launch(&mut pad, &payer);

    assert_eq!(pad.state().phase, SalePhase::Live);
    let bought = pad.token_amount(&a.payout_vault);
    let expected = curve_tokens(presale - presale_fee(presale));
    assert!(bought.abs_diff(expected) <= 2, "bought {bought}, the curve gives {expected}");
    // The depositors' SOL went into the pool, all of it and nothing else.
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), presale);
    assert_eq!(pad.env.balance(&sale_vault), sale_vault_before - presale);
    assert!(!pad.exists(&a.launch_payer));
    assert!(!pad.exists(&a.launch_wsol));

    println!("--- launch with all {} future addresses pre-funded ---", a.future().len());
    println!("compute units: {}", sent.compute_units);
    println!("instruction trace: {} of 64", sent.trace);
    println!("the payer spent {} lamports", sent.payer_spent);
}

#[test]
fn the_smallest_trusted_sale_launches() {
    let mut pad = Launchpad::damm_new();
    pad.deposit(MIN_DEPOSIT);
    pad.close();
    let a = pad.addresses();
    let payer = pad.env.payer.insecure_clone();
    let sent = send_launch(&mut pad, &payer);
    let bought = pad.token_amount(&a.payout_vault);
    assert!(bought > 0);
    assert_eq!(pad.state().phase, SalePhase::Live);
    println!("--- launch of 0.001 SOL ---");
    println!("compute units: {}; tokens bought: {bought}", sent.compute_units);
}

#[test]
fn the_pool_carries_the_template_and_the_position_its_anchor() {
    let presale = LAMPORTS_PER_SOL;
    let (pad, _) = Launchpad::damm_live(&[presale]);
    let a = pad.addresses();
    let token_state = token_state_pda(&pad.owner.pubkey());
    let pool = pad.pool();

    // The pair, the range and the liquidity of the template.
    assert_eq!(Pubkey::new_from_array(pool.token_a_mint.to_bytes()), pad.mint);
    assert_eq!(Pubkey::new_from_array(pool.token_b_mint.to_bytes()), WSOL);
    assert_eq!(Pubkey::new_from_array(pool.token_a_vault.to_bytes()), a.damm_token_a_vault);
    assert_eq!(Pubkey::new_from_array(pool.token_b_vault.to_bytes()), a.damm_token_b_vault);
    assert_eq!(Pubkey::new_from_array(pool.creator.to_bytes()), token_state);
    assert_eq!(pool.sqrt_min_price, SQRT_MIN_PRICE);
    assert_eq!(pool.sqrt_max_price, bench::DAMM_MAX_SQRT_PRICE);
    assert_eq!(pool.liquidity, LAUNCH_LIQUIDITY);
    assert_eq!(pool.permanent_lock_liquidity, LAUNCH_LIQUIDITY / 10_000);

    // Fees in SOL only, trading open from the launch on.
    assert_eq!(pool.collect_fee_mode, 1);
    assert_eq!(pool.activation_type, 1);
    assert_eq!(pool.activation_point, pad.env.now() as u64);
    assert_eq!(pool.pool_status, 0);

    // The fee schedule, stored exactly: 1.5% falling by 0.06% over 19 steps
    // of the market cap, never expiring; Meteora's 20% and no dynamic fee.
    let fee: cp_amm::accounts::PodAlignedFeeMarketCapScheduler =
        bytemuck::pod_read_unaligned(&pool.pool_fees.base_fee.base_fee_info.data);
    assert_eq!(fee.cliff_fee_numerator, 15_000_000);
    assert_eq!(fee.base_fee_mode, 3);
    assert_eq!(fee.number_of_period, 19);
    assert_eq!(fee.sqrt_price_step_bps, FEE_STEP_BPS);
    assert_eq!(fee.scheduler_expiration_duration, u32::MAX);
    assert_eq!(fee.reduction_factor, 600_000);
    assert_eq!(pool.pool_fees.init_sqrt_price, SQRT_MIN_PRICE);
    assert_eq!(pool.pool_fees.protocol_fee_percent, 20);
    assert_eq!(pool.pool_fees.referral_fee_percent, 20);
    assert_eq!(pool.pool_fees.dynamic_fee.initialized, 0);
    assert_eq!(pool.pool_fees.compounding_fee_bps, 0);

    // The opening price is the curve's: sqrt(P_min) * (1 + S / M0), for the
    // presale after its fee.
    let net = presale - presale_fee(presale);
    let expected = SQRT_MIN_PRICE * u128::from(M0 + net) / u128::from(M0);
    let off = pool.sqrt_price.abs_diff(expected);
    assert!(off * 1_000_000_000 < expected, "sqrt price {} vs the curve's {expected}", pool.sqrt_price);
    assert!(pool.sqrt_price > SQRT_MIN_PRICE);

    // The position: all of the liquidity, its anchor slice locked for good.
    let position = pad.position();
    assert_eq!(Pubkey::new_from_array(position.pool.to_bytes()), a.pool);
    assert_eq!(Pubkey::new_from_array(position.nft_mint.to_bytes()), a.position_nft_mint);
    assert_eq!(position.permanent_locked_liquidity, LAUNCH_LIQUIDITY / 10_000);
    assert_eq!(position.unlocked_liquidity, LAUNCH_LIQUIDITY - LAUNCH_LIQUIDITY / 10_000);
    assert_eq!(position.vested_liquidity, 0);
    println!("--- pool ---");
    println!("sqrt price after the presale: {} (curve: {expected}, off by {off})", pool.sqrt_price);
}

#[test]
fn the_launch_is_logged() {
    let mut pad = Launchpad::damm_new();
    let presale = LAMPORTS_PER_SOL / 10;
    pad.deposit(presale);
    pad.close();
    let a = pad.addresses();
    let payer = pad.env.payer.insecure_clone();
    let sent = send_launch(&mut pad, &payer);
    logged(
        &sent.logs,
        &Launched {
            mint: pad.mint,
            pool: a.pool,
            position: a.position,
            presale_total: presale,
            tokens_bought: pad.token_amount(&a.payout_vault),
            liquidity: LAUNCH_LIQUIDITY,
            anchor_liquidity: LAUNCH_LIQUIDITY / 10_000,
        },
    );
}

#[test]
fn a_token_launches_once() {
    let (mut pad, _) = Launchpad::damm_live(&[LAMPORTS_PER_SOL]);
    let a = pad.addresses();
    let bought = pad.token_amount(&a.payout_vault);
    // The record exists, so a second launch stops at its creation.
    let payer = pad.env.payer.insecure_clone();
    let again = try_launch(&mut pad, &payer, RENT_BUDGET);
    fails_in_use(again, 1, &a.launch_record);
    assert_eq!(pad.state().phase, SalePhase::Live);
    assert_eq!(pad.token_amount(&a.payout_vault), bought);
}

#[test]
fn only_a_closed_sale_launches() {
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    let a = pad.addresses();
    let payer = pad.env.payer.insecure_clone();
    // Open: the owner hasn't closed it.
    fails_bench(try_launch(&mut pad, &payer, RENT_BUDGET), 1, BenchError::SaleNotClosed);
    assert_eq!(pad.state().phase, SalePhase::Open);
    assert!(!pad.exists(&a.launch_record));
    assert!(!pad.exists(&a.pool));
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);
}

#[test]
fn a_lapsed_close_doesn_t_launch() {
    // One second before the 7 days are over, the launch still runs.
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    pad.env.advance(7 * DAY - 1);
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);

    // At 7 days the close has lapsed: the owner has to close again.
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    pad.env.advance(7 * DAY);
    let payer = pad.env.payer.insecure_clone();
    fails_bench(try_launch(&mut pad, &payer, RENT_BUDGET), 1, BenchError::CloseLapsed);
    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert!(!pad.exists(&pad.addresses().pool));
}

#[test]
fn the_launch_needs_its_settings() {
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    // No template: nothing to price the pool with. No instruction leads here
    // (a close needs launches open, which need the template, and a template
    // is only ever replaced by another), so the test writes it.
    pad.rewrite::<bench::Global>(global_pda(), |global| {
        global.starting_market_cap = 0;
        global.sqrt_min_price = 0;
        global.launch_liquidity = 0;
    });
    fails_bench(try_launch(&mut pad, &payer, RENT_BUDGET), 1, BenchError::LaunchSettingsNotSet);
}

#[test]
fn the_launch_takes_only_this_token_s_accounts() {
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    let (other_owner, other_mint) = another_token(&mut pad);
    let a = pad.addresses();

    // Another config, even one of DAMM v2's with the same contents.
    let fake_config = Pubkey::new_unique();
    let config = pad.env.svm.get_account(&CONFIG).unwrap();
    pad.env.svm.set_account(fake_config, config).unwrap();
    fails_bench(launch_with(&mut pad, DAMM_CONFIG, fake_config), 1, BenchError::WrongDammConfig);

    // Another program in DAMM v2's place, or another pool authority.
    fails_bench(launch_with(&mut pad, DAMM_PROGRAM, TOKEN_PROGRAM_ID), 1, BenchError::WrongDammProgram);
    fails_bench(launch_with(&mut pad, POOL_AUTHORITY, a.pool_creator), 1, BenchError::WrongPoolAuthority);

    // Another token's mint as token A, or this token's mint as token B.
    let mint = pad.mint;
    fails_bench(launch_with(&mut pad, MINT, other_mint), 1, BenchError::WrongMint);
    fails_bench(launch_with(&mut pad, WSOL_MINT, mint), 1, BenchError::WrongMint);

    // Another token's vaults, or a position NFT mint that isn't this token's.
    let seeds = anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds);
    fails_with(launch_with(&mut pad, TOKEN_VAULT, token_vault_pda(&other_mint)), 1, seeds);
    fails_with(launch_with(&mut pad, SALE_VAULT, sale_vault_pda(&other_mint)), 1, seeds);
    let other_nft_mint = Addresses::of(&other_mint).position_nft_mint;
    fails_with(launch_with(&mut pad, POSITION_NFT_MINT, other_nft_mint), 1, seeds);

    // Nothing happened to either token.
    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert_eq!(pad.env.token_state(&other_owner.pubkey()).unwrap().phase, SalePhase::Open);
    assert!(!pad.exists(&a.pool));
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);
    assert_eq!(pad.token_amount(&token_vault_pda(&other_mint)), SUPPLY);
}

#[test]
fn the_rent_budget_is_lent_not_spent() {
    let spent_with = |budget: u64| {
        let mut pad = Launchpad::damm_new();
        pad.deposit(LAMPORTS_PER_SOL);
        pad.close();
        let payer = stranger(&mut pad);
        let before = pad.env.balance(&payer.pubkey());
        ok(try_launch(&mut pad, &payer, budget));
        before - pad.env.balance(&payer.pubkey())
    };
    // Whatever the payer lends beyond DAMM v2's rent comes back.
    let usual = spent_with(RENT_BUDGET);
    assert_eq!(spent_with(5 * LAMPORTS_PER_SOL), usual);

    // Too little, and DAMM v2 can't pay for its accounts: nothing happens.
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    let payer = stranger(&mut pad);
    let refused = try_launch(&mut pad, &payer, 0);
    let logs = refused.as_ref().err().map(|failed| failed.meta.logs.join("\n")).unwrap_or_default();
    // The System Program, called by DAMM v2 for its first account, refuses
    // for want of lamports (its error 1).
    fails_with(refused, 1, 1);
    assert!(logs.contains("insufficient lamports"), "logs:\n{logs}");
    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert!(!pad.exists(&pad.addresses().pool));
}

#[test]
fn lamports_on_the_wrapped_sol_account_stay_out_of_the_swap() {
    let presale = LAMPORTS_PER_SOL;
    let launch_after_gift = |gift: u64| {
        let mut pad = Launchpad::damm_new();
        pad.deposit(presale);
        pad.close();
        let a = pad.addresses();
        if gift > 0 {
            pad.env.send_lamports(&a.launch_wsol, gift);
        }
        let payer = stranger(&mut pad);
        let sent = send_launch(&mut pad, &payer);
        // The pool got the presale, exactly; the sale vault keeps its rent.
        assert_eq!(pad.token_amount(&a.damm_token_b_vault), presale);
        assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), pad.env.rent_exempt(0));
        assert!(!pad.exists(&a.launch_wsol));
        assert!(!pad.exists(&a.launch_payer));
        (sent.payer_spent, pad.token_amount(&a.payout_vault), pad.env.rent_exempt(165))
    };
    let (usual, bought, token_account_rent) = launch_after_gift(0);
    // Someone sends more than the account's rent beforehand: the surplus
    // counts as wrapped SOL, but the swap takes only the presale, and the
    // gift ends up with whoever pays for the launch.
    let gift = token_account_rent + 12_345;
    let (spent, bought_after_gift, _) = launch_after_gift(gift);
    assert_eq!(bought_after_gift, bought);
    assert_eq!(spent, usual - gift);
}

#[test]
fn a_large_trusted_sale_launches() {
    let presale = 10_000 * LAMPORTS_PER_SOL;
    let mut pad = Launchpad::damm_new();
    pad.deposit(presale);
    pad.close();
    let a = pad.addresses();
    let payer = pad.env.payer.insecure_clone();
    let sent = send_launch(&mut pad, &payer);
    let bought = pad.token_amount(&a.payout_vault);
    let net = presale - presale_fee(presale);
    let expected = curve_tokens(net);
    let off = bought.abs_diff(expected);
    assert!(off <= 2, "bought {bought}, the curve gives {expected}");
    // The docs' formula, supply * S / (M0 + S), is for a range without a top.
    // The pool's range ends at DAMM v2's maximum price, so this far up the
    // curve it gives 236 base units more: 1.1 parts in 10^11.
    let without_top = (u128::from(SUPPLY) * u128::from(net) / u128::from(M0 + net)) as u64;
    assert_eq!(expected - without_top, 236);
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), presale);
    // 10,000 SOL buys 99.5% of the supply; the position can't sell out.
    assert!(bought < SUPPLY);
    assert!(sent.trace <= 40, "trace {}", sent.trace);
    println!("--- launch of 10,000 SOL ---");
    println!("compute units: {}; tokens bought: {bought} (curve: {expected}, off by {off})", sent.compute_units);
    let pool = pad.pool();
    println!("sqrt price: {} ({}x the start)", pool.sqrt_price, pool.sqrt_price / SQRT_MIN_PRICE);
}

#[test]
fn the_launch_stays_within_the_transaction_limits() {
    // The instruction trace (64 entries per transaction, CPIs included) is
    // the tight one. Pre-funding an address costs up to two more entries.
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    let a = pad.addresses();
    let gift = pad.env.rent_exempt(0);
    for (_, address) in a.future() {
        pad.env.send_lamports(&address, gift);
    }
    let payer = pad.env.payer.insecure_clone();
    let launch = pad.launch_ix(&payer.pubkey(), RENT_BUDGET);
    let sent = send_launch(&mut pad, &payer);
    assert!(sent.trace <= 52, "trace {} of 64", sent.trace);
    assert!(sent.compute_units < 300_000, "{} compute units", sent.compute_units);
    assert!(v1_size(&payer.pubkey(), &[launch]) < 1_232);
}

/// Why `set_damm_config` takes only a dynamic config: turned static behind the
/// program's back, Bench's config no longer creates a pool with the launch's
/// own range and fees, and nothing launches.
#[test]
fn damm_v2_takes_only_a_dynamic_config() {
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    let mut config = pad.env.svm.get_account(&CONFIG).unwrap();
    assert_eq!(config.data[202], 1, "the fixture is a dynamic config");
    config.data[202] = 0;
    pad.env.svm.set_account(CONFIG, config).unwrap();

    let payer = pad.env.payer.insecure_clone();
    let failed = try_launch(&mut pad, &payer, RENT_BUDGET).expect_err("a static config launched");
    println!("--- launch through a static config ---");
    println!("{:?}", failed.err);
    for line in failed.meta.logs.iter().filter(|line| line.contains("Error") || line.contains("failed")) {
        println!("{line}");
    }
    assert!(
        failed.meta.logs.iter().any(|line| line.contains(&format!("Program {CP_AMM} failed"))),
        "not refused by DAMM v2; logs:\n{}",
        failed.meta.logs.join("\n")
    );
    assert_eq!(pad.state().phase, SalePhase::Closed);
    assert!(!pad.exists(&pad.addresses().pool));
}

/// The fixture is Bench's config: its pool creator authority (bytes 40..72)
/// is this program's PDA, so only this program can create pools with it.
#[test]
fn the_config_fixture_names_this_program_s_pda() {
    let config = config_bytes();
    assert_eq!(config.len(), 328);
    let pool_creator = Addresses::of(&Pubkey::new_unique()).pool_creator;
    assert_eq!(&config[40..72], pool_creator.as_ref());
}

// ------------------------------------------------------------------ with the real settings

#[test]
fn the_settings_the_close_and_the_launch_work_together() {
    let mut pad = Launchpad::before_launches(7);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    let wallet = pad.deposit(SOL);
    pad.register_pull_key();

    // Launches aren't open: nothing is even set.
    fails_bench(close(&mut pad), 0, BenchError::LaunchesNotOpen);
    ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
    ok(pad.env.send(&[set_template_ix(&a, M0, SQRT_MIN_PRICE, FEE_STEP_BPS)], &[&admin]));
    fails_bench(close(&mut pad), 0, BenchError::LaunchesNotOpen);
    // Depositors come and go meanwhile.
    ok(pad.withdraw(&wallet));
    let wallet = pad.deposit(SOL);

    // Launches also need a treasury.
    fails_bench(pad.env.send(&[open_launches_ix(&a)], &[&admin]), 0, BenchError::TreasuryNotSet);
    pad.set_treasury();
    ok(pad.env.send(&[open_launches_ix(&a)], &[&admin]));
    let global = pad.env.global();
    assert!(global.launches_open);
    // The program computed the launch liquidity itself: the SDK's number.
    assert_eq!(global.launch_liquidity, LAUNCH_LIQUIDITY);

    ok(close(&mut pad));
    assert_eq!(pad.state().phase, SalePhase::Closed);
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    assert_eq!(pad.state().phase, SalePhase::Live);
    let bought = pad.token_amount(&pad.addresses().payout_vault);
    let expected = curve_tokens(SOL - presale_fee(SOL));
    assert!(bought.abs_diff(expected) <= 2, "bought {bought}, the curve gives {expected}");
    assert_eq!(pad.record().unwrap().tokens_bought, bought);

    // Live: the trusted sale is over for good.
    fails_bench(pad.withdraw(&wallet), 0, BenchError::SaleNotOpen);
    fails_bench(close(&mut pad), 0, BenchError::SaleNotOpen);
}

/// A template the program accepts must launch: DAMM v2 takes the starting
/// price, the liquidity the program computed and the fee step, and the
/// presale buys along that template's curve, to the base unit. (Python's
/// numbers, as in `settings.rs`.)
#[test]
fn a_token_launches_on_whatever_template_the_program_accepted() {
    let templates: [(u64, u128, u32); 5] = [
        (1_000_000, 4_025_409_573_488_193, 5_216_110),            // 0.001 SOL
        (1_000_000_000, 127_294_627_672_696_395, 164_438),         // 1 SOL
        (M0, SQRT_MIN_PRICE, FEE_STEP_BPS),                        // 50 SOL
        (1_000_000_000_000, 4_025_409_573_488_193_887, 4_690),     // 1,000 SOL
        (97_000_000_000_000, 39_645_686_483_273_928_714, 3),       // 97,000 SOL
    ];
    for (number, (m0, sqrt_min_price, step)) in (1u32..).zip(templates) {
        let mut pad = Launchpad::before_launches(number);
        let admin = pad.env.admin.insecure_clone();
        let a = admin.pubkey();
        ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
        ok(pad.env.send(&[set_template_ix(&a, m0, sqrt_min_price, step)], &[&admin]));
        pad.set_treasury();
        ok(pad.env.send(&[open_launches_ix(&a)], &[&admin]));
        let presale = 2 * SOL;
        pad.deposit(presale);
        pad.register_pull_key();
        ok(close(&mut pad));
        let payer = pad.env.payer.insecure_clone();
        let sent = send_launch(&mut pad, &payer);
        assert_eq!(pad.state().phase, SalePhase::Live, "M0 {m0}");
        let a = pad.addresses();
        let bought = pad.token_amount(&a.payout_vault);
        let expected = curve_tokens_from(m0, sqrt_min_price, presale - presale_fee(presale));
        assert!(
            bought.abs_diff(expected) <= 2,
            "M0 {m0}: bought {bought}, the curve gives {expected}"
        );
        // The whole supply went into the position.
        let left = pad.token_amount(&token_vault_pda(&pad.mint));
        assert_eq!(pad.token_amount(&a.damm_token_a_vault), SUPPLY - left - bought, "M0 {m0}");
        println!(
            "M0 {m0} lamports: launched with {} compute units; bought {bought} (curve {expected}); {left} left in the vault",
            sent.compute_units
        );
    }
}
