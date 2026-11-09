//! The launch, against the real DAMM v2 program (mainnet's build, see
//! `tests/fixtures/README.md`) and a copy of Bench's devnet config account
//! (`docs/creator-withdrawal-model.md`, Presale and launch 3–5 and Closing the
//! trusted sale; `docs/damm-v2.md`).
//!
//! Until `close_sale` and the settings instructions exist, the harness
//! (`common/launchpad.rs`) writes the closed phase and the launch settings
//! into the accounts directly.

mod common;

use bench::SalePhase;
use common::launchpad::*;
use common::*;
use solana_sdk::signature::{Keypair, Signer};

#[test]
fn the_launch_creates_the_pool_locks_the_anchor_and_buys_in_one_instruction() {
    let mut pad = Launchpad::new();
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
    let mut pad = Launchpad::new();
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
    let mut pad = Launchpad::new();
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
