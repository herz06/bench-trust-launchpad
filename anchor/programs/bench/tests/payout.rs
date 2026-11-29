//! The payout: after the launch, each depositor gets their tokens and, in
//! SOL, the part of their order the fill didn't take, in permissionless
//! batches (`docs/creator-withdrawal-model.md`, Presale and launch 4 and
//! Launch reliability 5).
//!
//! Every payout here goes out as a version 1 transaction, as Bench's backend
//! sends it. What each depositor is owed comes from the model of the fill
//! written apart from the program (`common/fill.rs`, `expected_payouts`).
//! Refunds and orders nobody revealed are in `tests/fill.rs`; here every
//! order has no limit, so it fills whole.

mod common;

use anchor_lang::error::ErrorCode;
use bench::{BenchError, PaidOut, PayoutCompleted, SalePhase};
use std::collections::HashMap;
use common::dlmm::send_dlmm_launch;
use common::launchpad::*;
use common::payouts::*;
use common::pulls::TOKEN_ACCOUNT_LEN;
use common::*;
use solana_sdk::{
    instruction::{AccountMeta, Instruction, InstructionError},
    message::v1,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::TransactionError,
};

/// A transaction may name this many accounts.
const MAX_ACCOUNTS: usize = 64;
/// A version 1 transaction may be this large.
const MAX_V1_BYTES: usize = 4096;
/// Solana keeps this many bytes of a transaction's logs.
const LOG_LIMIT: usize = 10_000;
/// The payout is the only instruction of a payout transaction.
const PAYOUT: u8 = 0;

// ------------------------------------------------------------------ helpers

/// What the payout's accounts hold, to compare before and after.
#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
    payout_vault: Option<u64>,
    token_vault: u64,
    bench_payer: u64,
    unpaid: u32,
    destinations: Vec<u64>,
    tickets: Vec<u64>,
}

fn snapshot(pad: &Launchpad, pairs: &[Three]) -> Snapshot {
    let a = pad.dlmm_addresses();
    Snapshot {
        payout_vault: pad.exists(&a.payout_vault).then(|| pad.token_amount(&a.payout_vault)),
        token_vault: pad.token_amount(&token_vault_pda(&pad.mint)),
        bench_payer: pad.env.balance(&pad.env.payer.pubkey()),
        unpaid: pad.record().unwrap().unpaid_tickets,
        destinations: pairs
            .iter()
            .map(|(_, _, destination)| {
                let account = pad.env.svm.get_account(destination);
                match account {
                    Some(account) if account.owner == TOKEN_PROGRAM_ID && account.data.len() == TOKEN_ACCOUNT_LEN => {
                        u64::from_le_bytes(account.data[64..72].try_into().unwrap())
                    }
                    _ => 0,
                }
            })
            .collect(),
        tickets: pairs.iter().map(|(ticket, _, _)| pad.env.balance(ticket)).collect(),
    }
}

/// What the fill owes each wallet in tokens, read before the payouts (the
/// fill book closes with the last one).
fn owed_tokens(pad: &Launchpad) -> HashMap<Pubkey, u64> {
    pad.expected_payouts().into_iter().map(|(wallet, (tokens, refund))| {
        // No limits: every order fills whole.
        assert_eq!(refund, 0);
        (wallet, tokens)
    }).collect()
}

/// A `PaidOut` of an order without a limit: it filled whole.
fn paid_out(pad: &Launchpad, depositor: Pubkey, deposit: u64, tokens: u64) -> PaidOut {
    PaidOut { mint: pad.mint, depositor, deposit, tokens, filled: deposit, refund: 0 }
}

/// The rent the fill book and its orders hold: Bench's payer gets it back
/// with the last payout.
fn book_rent(pad: &Launchpad) -> u64 {
    pad.env.balance(&pad.fill_book_address()) + pad.env.balance(&pad.fill_orders_address())
}

// ------------------------------------------------------------------ shares

#[test]
fn each_depositor_gets_their_floored_share_and_their_ticket_closes() {
    let deposits = [300_000_000, 700_000_000, 1_234_567_891, MIN_DEPOSIT];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let total: u64 = deposits.iter().sum();
    let record = pad.record().unwrap();
    let bought = record.tokens_bought;
    assert_eq!(record.unpaid_tickets, 4);
    assert_eq!(pad.state().presale_total, total);
    assert_eq!(pad.token_amount(&a.payout_vault), bought);
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let owed = owed_tokens(&pad);
    let shares: Vec<u64> = wallets.iter().map(|wallet| owed[&wallet.pubkey()]).collect();
    let fill_rent = book_rent(&pad);

    // Anyone can send it; Bench's payer only receives.
    let sender = stranger(&mut pad);
    let bench_payer = pad.env.payer.pubkey();
    let ticket_rent = pad.env.balance(&pairs[0].0);
    assert_eq!(ticket_rent, pad.env.rent_exempt(121));
    let vault_rent = pad.env.balance(&a.payout_vault);
    let token_vault_before = pad.token_amount(&token_vault_pda(&pad.mint));
    let payer_before = pad.env.balance(&bench_payer);

    // The first two depositors.
    let meta = ok(payout(&mut pad, &sender, &pairs[..2]));
    for i in 0..2 {
        assert_eq!(pad.token_amount(&accounts[i]), shares[i]);
        assert!(pad.ticket(&wallets[i].pubkey()).is_none());
        assert!(!pad.exists(&pairs[i].0));
        logged(&meta.logs, &paid_out(&pad, wallets[i].pubkey(), deposits[i], shares[i]));
    }
    assert_eq!(events(&meta.logs), 2);
    assert_eq!(pad.env.balance(&bench_payer), payer_before + 2 * ticket_rent);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 2);
    assert_eq!(pad.token_amount(&a.payout_vault), bought - shares[0] - shares[1]);
    // The other two wait, untouched.
    for i in 2..4 {
        assert_eq!(pad.token_amount(&accounts[i]), 0);
        assert_eq!(pad.ticket(&wallets[i].pubkey()).unwrap().amount, deposits[i]);
    }
    assert_eq!(pad.state().phase, SalePhase::Live);
    assert_eq!(pad.state().presale_total, total);

    // The last two: everyone is paid, so the payout completes.
    let meta = ok(payout(&mut pad, &sender, &pairs[2..]));
    for i in 2..4 {
        assert_eq!(pad.token_amount(&accounts[i]), shares[i]);
        assert!(pad.ticket(&wallets[i].pubkey()).is_none());
        logged(&meta.logs, &paid_out(&pad, wallets[i].pubkey(), deposits[i], shares[i]));
    }
    // Every share is rounded down, so the payouts never exceed what the swap
    // bought, and less than one base unit per depositor is left over.
    let paid: u64 = shares.iter().sum();
    let dust = bought - paid;
    assert!(dust < 4, "dust {dust}");
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault_before + dust);
    assert!(!pad.exists(&a.payout_vault));
    logged(&meta.logs, &PayoutCompleted { mint: pad.mint, dust });
    assert_eq!(events(&meta.logs), 3);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
    assert_eq!(pad.env.balance(&bench_payer), payer_before + 4 * ticket_rent + vault_rent + fill_rent);
    assert!(!pad.exists(&pad.fill_book_address()) && !pad.exists(&pad.fill_orders_address()));
    // The frozen sale stays as the record of what was deposited.
    assert_eq!(pad.state().presale_total, total);
    assert_eq!(pad.state().depositors, 4);
    println!("4 depositors: bought {bought}, paid {paid}, dust {dust}");
}

#[test]
fn a_single_depositor_gets_everything_the_swap_bought() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL]);
    let a = pad.dlmm_addresses();
    let bought = pad.record().unwrap().tokens_bought;
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let token_vault_before = pad.token_amount(&token_vault_pda(&pad.mint));

    let meta = ok(payout(&mut pad, &sender, &pairs));
    assert_eq!(pad.token_amount(&accounts[0]), bought);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault_before);
    assert!(!pad.exists(&a.payout_vault));
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
    logged(&meta.logs, &PayoutCompleted { mint: pad.mint, dust: 0 });
}

#[test]
fn many_depositors_are_paid_in_several_batches_in_any_order() {
    // 23 uneven deposits, so nearly every share rounds.
    let deposits: Vec<u64> = (0..23u64).map(|i| MIN_DEPOSIT + i * 37_000_003 + (i * i) % 11).collect();
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let bought = pad.record().unwrap().tokens_bought;
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let owed = owed_tokens(&pad);
    let fill_rent = book_rent(&pad);
    let sender = stranger(&mut pad);
    let bench_payer = pad.env.payer.pubkey();
    let ticket_rent = pad.env.balance(&pairs[0].0);
    let vault_rent = pad.env.balance(&a.payout_vault);
    let token_vault_before = pad.token_amount(&token_vault_pda(&pad.mint));
    let payer_before = pad.env.balance(&bench_payer);

    // A fixed shuffle (7 is coprime to 23), cut into batches of 5, 1, 9 and 8.
    let order: Vec<usize> = (0..23).map(|i| (i * 7 + 3) % 23).collect();
    let mut completed = 0;
    let mut start = 0;
    for size in [5, 1, 9, 8] {
        let batch: Vec<Three> = order[start..start + size].iter().map(|i| pairs[*i]).collect();
        let meta = ok(payout(&mut pad, &sender, &batch));
        start += size;
        assert_eq!(pad.record().unwrap().unpaid_tickets as usize, 23 - start);
        completed += events(&meta.logs) - size;
    }
    assert_eq!(start, 23);
    // One more event than payouts, once: the completion, in the last batch.
    assert_eq!(completed, 1);

    let mut paid = 0;
    for (i, wallet) in wallets.iter().enumerate() {
        let expected = owed[&wallet.pubkey()];
        assert_eq!(pad.token_amount(&accounts[i]), expected, "depositor {i}");
        assert!(!pad.exists(&pairs[i].0));
        paid += expected;
    }
    let dust = bought - paid;
    assert!(dust < 23, "dust {dust}");
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault_before + dust);
    assert!(!pad.exists(&a.payout_vault));
    assert_eq!(pad.env.balance(&bench_payer), payer_before + 23 * ticket_rent + vault_rent + fill_rent);
    println!("23 depositors: bought {bought}, paid {paid}, dust {dust}");
}

// ------------------------------------------------------------------ resending

#[test]
fn a_resent_batch_pays_nobody_twice() {
    let deposits = [LAMPORTS_PER_SOL, 2 * LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 3];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let (_, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);

    ok(payout(&mut pad, &sender, &pairs[..2]));
    let after_first = snapshot(&pad, &pairs);
    assert_eq!(after_first.unpaid, 1);

    // The same batch again: both tickets are closed, so it does nothing.
    let meta = ok(payout(&mut pad, &sender, &pairs[..2]));
    assert_eq!(snapshot(&pad, &pairs), after_first);
    assert_eq!(events(&meta.logs), 0);

    // A closed ticket can't come back. Lamports sent to its address don't
    // make it a ticket again, and they stay where they were sent.
    let gift = pad.env.rent_exempt(121);
    pad.env.send_lamports(&pairs[0].0, gift);
    let revived = snapshot(&pad, &pairs);
    assert_eq!(revived.tickets[0], gift);
    let meta = ok(payout(&mut pad, &sender, &pairs[..2]));
    assert_eq!(snapshot(&pad, &pairs), revived);
    assert_eq!(events(&meta.logs), 0);
    // And no new deposit can open one: the sale is live for good.
    fails_bench(pad.deposit_from(&wallets[0], MIN_DEPOSIT), 1, BenchError::SaleNotOpen);
    assert!(pad.ticket(&wallets[0].pubkey()).is_none());
}

#[test]
fn a_batch_skips_a_paid_ticket_and_pays_the_rest() {
    let deposits = [LAMPORTS_PER_SOL, 2 * LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 3];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let owed = owed_tokens(&pad);
    let sender = stranger(&mut pad);

    ok(payout(&mut pad, &sender, &pairs[..1]));
    let first = pad.token_amount(&accounts[0]);
    assert_eq!(first, owed[&wallets[0].pubkey()]);

    // All three: the first is skipped, the other two are paid.
    let meta = ok(payout(&mut pad, &sender, &pairs));
    assert_eq!(pad.token_amount(&accounts[0]), first);
    assert_eq!(pad.token_amount(&accounts[1]), owed[&wallets[1].pubkey()]);
    assert_eq!(pad.token_amount(&accounts[2]), owed[&wallets[2].pubkey()]);
    assert_eq!(times_logged(&meta.logs, &paid_out(&pad, wallets[0].pubkey(), deposits[0], first)), 0);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
    assert!(!pad.exists(&a.payout_vault));
}

#[test]
fn a_ticket_named_twice_is_paid_once() {
    let deposits = [LAMPORTS_PER_SOL, 2 * LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 3];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let owed = owed_tokens(&pad);
    let sender = stranger(&mut pad);
    let bench_payer = pad.env.payer.pubkey();
    let ticket_rent = pad.env.balance(&pairs[0].0);
    let payer_before = pad.env.balance(&bench_payer);

    // The first ticket three times, around the second.
    let batch = [pairs[0], pairs[0], pairs[1], pairs[0]];
    let meta = ok(payout(&mut pad, &sender, &batch));
    assert_eq!(pad.token_amount(&accounts[0]), owed[&wallets[0].pubkey()]);
    assert_eq!(pad.token_amount(&accounts[1]), owed[&wallets[1].pubkey()]);
    logged(&meta.logs, &paid_out(&pad, wallets[0].pubkey(), deposits[0], owed[&wallets[0].pubkey()]));
    assert_eq!(events(&meta.logs), 2);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 1);
    assert_eq!(pad.env.balance(&bench_payer), payer_before + 2 * ticket_rent);

    // A second token account of the same depositor doesn't get a second share.
    let second = token_account(&mut pad, &wallets[0].pubkey());
    let again = pair(&pad, &wallets[0].pubkey(), &second);
    ok(payout(&mut pad, &sender, &[again]));
    assert_eq!(pad.token_amount(&second), 0);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 1);
}

#[test]
fn a_payout_after_completion_fails_and_moves_nothing() {
    let deposits = [LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 7];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    ok(payout(&mut pad, &sender, &pairs));
    assert!(!pad.exists(&a.payout_vault));
    let held: Vec<u64> = accounts.iter().map(|account| pad.token_amount(account)).collect();
    let token_vault = pad.token_amount(&token_vault_pda(&pad.mint));
    let bench_payer = pad.env.balance(&pad.env.payer.pubkey());

    // The payout vault is gone, so the instruction's accounts don't load.
    fails_with(payout(&mut pad, &sender, &pairs), PAYOUT, anchor_code(ErrorCode::AccountNotInitialized));
    fails_with(payout(&mut pad, &sender, &[]), PAYOUT, anchor_code(ErrorCode::AccountNotInitialized));
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer);

    // Even if someone sends lamports to the vault's old address. (The
    // harness's transfer is paid by Bench's payer, so its balance is read again.)
    pad.env.send_lamports(&a.payout_vault, LAMPORTS_PER_SOL);
    let bench_payer = pad.env.balance(&pad.env.payer.pubkey());
    fails_with(payout(&mut pad, &sender, &pairs), PAYOUT, anchor_code(ErrorCode::AccountOwnedByWrongProgram));

    assert_eq!(accounts.iter().map(|account| pad.token_amount(account)).collect::<Vec<_>>(), held);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer);
    assert_eq!(pad.env.balance(&a.payout_vault), LAMPORTS_PER_SOL);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
}

// ------------------------------------------------------------------ refusals

#[test]
fn payout_accounts_come_in_pairs() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL, LAMPORTS_PER_SOL]);
    let (_, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let before = snapshot(&pad, &pairs);

    // A ticket alone; a ticket and its wallet; a whole three plus a ticket.
    for cut in [1, 2, 4] {
        let mut ix = payout_ix(&pad, &pairs);
        ix.accounts.truncate(9 + cut);
        fails_bench(send_v1(&mut pad, &sender, &[ix]), PAYOUT, BenchError::OddPayoutAccounts);
    }
    assert_eq!(snapshot(&pad, &pairs), before);

    // No pairs at all is a payout of nothing.
    ok(payout(&mut pad, &sender, &[]));
    assert_eq!(snapshot(&pad, &pairs), before);
}

#[test]
fn the_destination_must_be_the_depositor_s_own_token_account_of_this_token() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 2]);
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let depositor = wallets[0].pubkey();
    let before = snapshot(&pad, &pairs);
    let refuse = |pad: &mut Launchpad, destination: Pubkey| {
        let wrong = pair(pad, &depositor, &destination);
        fails_bench(payout(pad, &sender, &[wrong]), PAYOUT, BenchError::WrongPayoutDestination);
        // Also behind a pair that is right: the whole batch is refused.
        fails_bench(payout(pad, &sender, &[pairs[1], wrong]), PAYOUT, BenchError::WrongPayoutDestination);
    };

    // Someone else's token account: the other depositor's, a stranger's, the
    // payout vault itself.
    refuse(&mut pad, accounts[1]);
    let thief = Keypair::new().pubkey();
    let thiefs = token_account(&mut pad, &thief);
    refuse(&mut pad, thiefs);
    let payout_vault = pad.dlmm_addresses().payout_vault;
    refuse(&mut pad, payout_vault);

    // The depositor's token account of another token.
    let other_owner = Keypair::new();
    let (other_mint, result) = pad.env.create_token(&other_owner.pubkey(), 32);
    ok(result);
    let other_tokens = token_account_of(&mut pad, &other_mint.pubkey(), &depositor);
    refuse(&mut pad, other_tokens);

    // An account of the Token program that was never initialized.
    let blank = allocate_token_account(&mut pad).pubkey();
    refuse(&mut pad, blank);

    // Not a token account: the mint, the depositor's wallet, a ticket.
    let mint = pad.mint;
    refuse(&mut pad, mint);
    refuse(&mut pad, depositor);
    refuse(&mut pad, pairs[1].0);

    // What changed is only Bench's payer's balance, by the rent and fees of
    // the accounts this test created.
    let after = snapshot(&pad, &pairs);
    assert_eq!(after.destinations, before.destinations);
    assert_eq!(after.tickets, before.tickets);
    assert_eq!(after.payout_vault, before.payout_vault);
    assert_eq!(after.unpaid, 2);

    // The right destination still works afterwards.
    ok(payout(&mut pad, &sender, &pairs));
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
}

#[test]
fn the_ticket_must_be_a_ticket_of_this_token_s_sale() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 2]);
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let before = snapshot(&pad, &pairs);
    let a = pad.dlmm_addresses();

    // A ticket of another token's trusted sale, of the same depositor.
    let other_owner = Keypair::new();
    let (other_mint, result) = pad.env.create_token(&other_owner.pubkey(), 32);
    ok(result);
    let depositor = &wallets[0];
    let expires_at = pad.env.now() + 600;
    let approval = signed_ed25519_ix(
        &pad.approver,
        &approval_preimage(&PROGRAM_ID, &depositor.pubkey(), &other_mint.pubkey(), expires_at),
    );
    let deposit = deposit_ix(
        &pad.env.payer.pubkey(),
        &depositor.pubkey(),
        &other_owner.pubkey(),
        &other_mint.pubkey(),
        MIN_DEPOSIT,
    );
    ok(pad.env.send(&[approval, deposit], &[depositor]));
    let other_ticket = ticket_pda(&other_mint.pubkey(), &depositor.pubkey());
    assert_eq!(pad.env.svm.get_account(&other_ticket).unwrap().owner, PROGRAM_ID);

    // Other accounts of this program, and an account of another program.
    let wrong_tickets = [
        ("another sale's ticket", other_ticket),
        ("the launch record", a.launch_record),
        ("the token state", token_state_pda(&pad.owner.pubkey())),
        ("the global settings", global_pda()),
        ("the token vault", token_vault_pda(&pad.mint)),
        ("a token account", accounts[0]),
        ("the mint", pad.mint),
    ];
    for (name, ticket) in wrong_tickets {
        let result = payout(&mut pad, &sender, &[(ticket, wallets[0].pubkey(), accounts[0])]);
        match &result {
            Err(failed) => assert_eq!(
                failed.err,
                TransactionError::InstructionError(
                    PAYOUT,
                    solana_sdk::instruction::InstructionError::Custom(bench_code(BenchError::WrongPayoutTicket))
                ),
                "{name}; logs:\n{}",
                failed.meta.logs.join("\n")
            ),
            Ok(_) => panic!("{name} was accepted as a ticket"),
        }
        // Also behind a pair that is right.
        fails_bench(
            payout(&mut pad, &sender, &[pairs[1], (ticket, wallets[0].pubkey(), accounts[0])]),
            PAYOUT,
            BenchError::WrongPayoutTicket,
        );
    }
    let after = snapshot(&pad, &pairs);
    assert_eq!(after.destinations, before.destinations);
    assert_eq!(after.tickets, before.tickets);
    assert_eq!(after.payout_vault, before.payout_vault);
    assert_eq!(after.unpaid, 2);
    // The other sale's ticket is untouched as well.
    assert_eq!(pad.env.balance(&other_ticket), pad.env.rent_exempt(121));

    // An account without data that the System Program owns can't be told from
    // a ticket that was paid and closed: it's skipped, like one.
    let wallet = stranger(&mut pad).pubkey();
    let meta = ok(payout(&mut pad, &sender, &[(wallet, wallet, accounts[0])]));
    assert_eq!(events(&meta.logs), 0);
    assert_eq!(snapshot(&pad, &pairs).destinations, before.destinations);
}

/// The ticket and its token account are always written. The wallet is
/// written only for a refund (`tests/fill.rs`, R-H015-V1), and here every
/// order is filled whole.
#[test]
fn a_paid_pair_must_be_writable() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 2]);
    let (_, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let before = snapshot(&pad, &pairs);
    // The ticket (account 9) or its token account (11) read-only.
    for index in [9, 11] {
        let mut ix = payout_ix(&pad, &pairs[..1]);
        ix.accounts[index].is_writable = false;
        fails_with(send_v1(&mut pad, &sender, &[ix]), PAYOUT, anchor_code(ErrorCode::ConstraintMut));
    }
    assert_eq!(snapshot(&pad, &pairs), before);
}

#[test]
fn the_payout_s_own_accounts_are_checked() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL]);
    let (_, pairs) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let before = snapshot(&pad, &pairs);

    // The tickets' rent goes to Bench's payer and nobody else.
    let mut ix = payout_ix(&pad, &pairs);
    ix.accounts[1].pubkey = sender.pubkey();
    fails_bench(send_v1(&mut pad, &sender, &[ix]), PAYOUT, BenchError::NotBenchPayer);

    // Another token's state doesn't open this token's launch record or vaults:
    // they are found from the state's own mint.
    let other_owner = Keypair::new();
    let (other_mint, result) = pad.env.create_token(&other_owner.pubkey(), 32);
    ok(result);
    let mut ix = payout_ix(&pad, &pairs);
    ix.accounts[2].pubkey = token_state_pda(&other_owner.pubkey());
    fails_with(send_v1(&mut pad, &sender, &[ix]), PAYOUT, anchor_code(ErrorCode::ConstraintSeeds));

    // The vaults must be this token's: another token's vault is refused in
    // either place, and so is one vault in both places.
    let other_vault = token_vault_pda(&other_mint.pubkey());
    for index in [4, 5] {
        let mut ix = payout_ix(&pad, &pairs);
        ix.accounts[index].pubkey = other_vault;
        fails_with(send_v1(&mut pad, &sender, &[ix]), PAYOUT, anchor_code(ErrorCode::ConstraintSeeds));
    }
    let mut ix = payout_ix(&pad, &pairs);
    ix.accounts[4].pubkey = token_vault_pda(&pad.mint);
    fails_with(
        send_v1(&mut pad, &sender, &[ix]),
        PAYOUT,
        anchor_code(ErrorCode::ConstraintDuplicateMutableAccount),
    );

    // Another program in the Token program's place.
    let mut ix = payout_ix(&pad, &pairs);
    ix.accounts[6].pubkey = TOKEN_2022;
    fails_with(send_v1(&mut pad, &sender, &[ix]), PAYOUT, anchor_code(ErrorCode::InvalidProgramId));

    // A fresh snapshot differs only by what creating the other token cost Bench's payer.
    let after = snapshot(&pad, &pairs);
    assert_eq!(after.destinations, before.destinations);
    assert_eq!(after.tickets, before.tickets);
    assert_eq!(after.payout_vault, before.payout_vault);
    assert_eq!(after.unpaid, 1);
}

// ------------------------------------------------------------------ empty tickets, timing

#[test]
fn a_ticket_emptied_before_the_close_is_skipped_and_still_closes() {
    let mut pad = Launchpad::new();
    let stays = pad.deposit(LAMPORTS_PER_SOL);
    // Deposits and takes it back at once: the approval hasn't expired, so the
    // ticket stays, empty.
    let leaves = pad.deposit(LAMPORTS_PER_SOL / 2);
    ok(pad.withdraw(&leaves));
    assert_eq!(pad.ticket(&leaves.pubkey()).unwrap().amount, 0);
    assert_eq!(pad.state().depositors, 1);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    let a = pad.dlmm_addresses();
    let bought = pad.record().unwrap().tokens_bought;
    // The empty ticket isn't counted.
    assert_eq!(pad.record().unwrap().unpaid_tickets, 1);

    let (accounts, pairs) = pairs_for(&mut pad, &[stays.insecure_clone(), leaves.insecure_clone()]);
    let sender = stranger(&mut pad);

    // Alone, the empty ticket is skipped: nothing moves and it stays.
    let before = snapshot(&pad, &pairs);
    let meta = ok(payout(&mut pad, &sender, &pairs[1..]));
    assert_eq!(snapshot(&pad, &pairs), before);
    assert_eq!(events(&meta.logs), 0);

    // With the other one, the payout completes; the empty ticket still stays.
    ok(payout(&mut pad, &sender, &[pairs[1], pairs[0]]));
    assert_eq!(pad.token_amount(&accounts[0]), bought);
    assert_eq!(pad.token_amount(&accounts[1]), 0);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
    assert!(!pad.exists(&a.payout_vault));
    assert_eq!(pad.ticket(&leaves.pubkey()).unwrap().amount, 0);

    // `close_ticket` closes it once its approval has expired, as before the launch.
    let bench_payer = pad.env.payer.pubkey();
    let close = close_ticket_ix(&bench_payer, &pairs[1].0);
    fails_bench(send_v1(&mut pad, &sender, &[close.clone()]), 0, BenchError::TicketApprovalLive);
    pad.env.advance(601);
    let rent = pad.env.balance(&pairs[1].0);
    let payer_before = pad.env.balance(&bench_payer);
    ok(send_v1(&mut pad, &sender, &[close]));
    assert!(pad.ticket(&leaves.pubkey()).is_none());
    assert_eq!(pad.env.balance(&bench_payer), payer_before + rent);
}

#[test]
fn before_the_launch_there_is_nothing_to_pay() {
    let mut pad = Launchpad::new();
    let depositor = pad.deposit(LAMPORTS_PER_SOL);
    let destination = associated_account(&mut pad, &depositor.pubkey());
    let pairs = [pair(&pad, &depositor.pubkey(), &destination)];
    let sender = stranger(&mut pad);

    // Open, then closed: the launch record doesn't exist yet.
    fails_with(payout(&mut pad, &sender, &pairs), PAYOUT, anchor_code(ErrorCode::AccountNotInitialized));
    pad.close();
    fails_with(payout(&mut pad, &sender, &pairs), PAYOUT, anchor_code(ErrorCode::AccountNotInitialized));
    assert_eq!(pad.ticket(&depositor.pubkey()).unwrap().amount, LAMPORTS_PER_SOL);
    assert_eq!(pad.token_amount(&destination), 0);

    // Launched: now it pays.
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    ok(payout(&mut pad, &sender, &pairs));
    assert_eq!(pad.token_amount(&destination), pad.record().unwrap().tokens_bought);
}

#[test]
fn bench_s_payer_can_send_it_too_into_the_associated_token_account_only() {
    let deposits = [LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 4];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let owed = owed_tokens(&pad);
    let mint = pad.mint;
    let payer = pad.env.payer.insecure_clone();

    // Another token account of the depositor's, which anyone can open for
    // them, is refused (decided 2026-11-13, step 10): a payout anyone sent
    // there would leave their tokens where Bench's pages don't look.
    let other_account = token_account(&mut pad, &wallets[1].pubkey());
    let refused = payout_ix(&pad, &[pair(&pad, &wallets[1].pubkey(), &other_account)]);
    fails_bench(send_v1(&mut pad, &payer, &[refused]), 0, BenchError::WrongPayoutDestination);
    assert_eq!(pad.ticket(&wallets[1].pubkey()).unwrap().amount, deposits[1]);

    // The associated token accounts, created in the same transaction, as
    // Bench's backend does.
    let accounts: Vec<Pubkey> = wallets.iter().map(|wallet| associated(&wallet.pubkey(), &mint)).collect();
    let pairs: Vec<Three> =
        wallets.iter().zip(&accounts).map(|(wallet, account)| pair(&pad, &wallet.pubkey(), account)).collect();
    let mut ixs: Vec<Instruction> = wallets
        .iter()
        .map(|wallet| create_associated_ix(&payer.pubkey(), &wallet.pubkey(), &mint))
        .collect();
    ixs.push(payout_ix(&pad, &pairs));
    ok(send_v1(&mut pad, &payer, &ixs));
    for (index, account) in accounts.iter().enumerate() {
        assert_eq!(pad.token_amount(account), owed[&wallets[index].pubkey()]);
        assert_eq!(pad.token_owner(account), wallets[index].pubkey());
    }
    assert_eq!(pad.token_amount(&other_account), 0);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
}

/// The associated account, once its holder handed it to another wallet
/// (classic SPL Token allows that), gets nothing: the tokens are the
/// depositor's, so they wait for `claim_tokens` (the second review's H-04
/// and the first review's H015, 2026-11-27; `tests/parked_tokens.rs`). The
/// ticket counts as paid, so it doesn't hold up the last payout any more.
#[test]
fn an_associated_account_handed_to_another_wallet_gets_nothing_and_the_tokens_wait() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL]);
    let depositor = &wallets[0];
    let account = associated_account(&mut pad, &depositor.pubkey());
    let other = Keypair::new();
    // SPL Token's SetAuthority: tag 6, the account owner (2), then the new one.
    let hand_over = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![AccountMeta::new(account, false), AccountMeta::new_readonly(depositor.pubkey(), true)],
        data: [[6u8, 2, 1].as_slice(), other.pubkey().as_ref()].concat(),
    };
    ok(pad.env.send(&[hand_over], &[depositor]));
    assert_eq!(pad.token_owner(&account), other.pubkey());
    let tokens = owed_tokens(&pad)[&depositor.pubkey()];
    let payer = pad.env.payer.insecure_clone();
    let ix = payout_ix(&pad, &[pair(&pad, &depositor.pubkey(), &account)]);
    ok(send_v1(&mut pad, &payer, &[ix]));
    assert_eq!(pad.token_amount(&account), 0);
    let ticket = pad.ticket(&depositor.pubkey()).unwrap();
    assert_eq!((ticket.tokens_waiting(), ticket.amount), (Some(tokens), 0));
    let record = pad.record().unwrap();
    assert_eq!((record.unpaid_tickets, record.parked_tokens), (0, tokens));
}

// ------------------------------------------------------------------ accounts under another program

/// A ticket's data at another address, under another program, is refused by
/// Bench itself. Without that check the payout would go on as far as closing
/// it, which Anchor refuses (`AccountOwnedByWrongProgram`), another error: removing
/// each check once (step 10, part 1) found no test that told the two apart.
#[test]
fn a_ticket_s_data_under_another_program_is_refused() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL]);
    let depositor = wallets[0].pubkey();
    let mut copy = pad.env.svm.get_account(&ticket_pda(&pad.mint, &depositor)).unwrap();
    copy.owner = TOKEN_PROGRAM_ID;
    let fake = Pubkey::new_unique();
    pad.env.svm.set_account(fake, copy).unwrap();
    let destination = associated_account(&mut pad, &depositor);
    let sender = stranger(&mut pad);
    fails_bench(payout(&mut pad, &sender, &[(fake, depositor, destination)]), PAYOUT, BenchError::WrongPayoutTicket);
    assert_eq!(pad.ticket(&depositor).unwrap().amount, LAMPORTS_PER_SOL);
    assert_eq!(pad.token_amount(&destination), 0);
}

/// A token account's data under another program, as a destination, is
/// refused by Bench itself. Without that check SPL Token's transfer into it
/// would fail instead (the runtime refuses its write to an account it doesn't
/// own), another error.
#[test]
fn a_token_account_s_data_under_another_program_is_refused_as_a_destination() {
    let (mut pad, wallets) = Launchpad::live(&[LAMPORTS_PER_SOL]);
    let depositor = wallets[0].pubkey();
    let destination = associated_account(&mut pad, &depositor);
    let mut account = pad.env.svm.get_account(&destination).unwrap();
    account.owner = TOKEN_2022;
    pad.env.svm.set_account(destination, account).unwrap();
    let sender = stranger(&mut pad);
    let pairs = [pair(&pad, &depositor, &destination)];
    fails_bench(payout(&mut pad, &sender, &pairs), PAYOUT, BenchError::WrongPayoutDestination);
    assert_eq!(pad.ticket(&depositor).unwrap().amount, LAMPORTS_PER_SOL);
}

// ------------------------------------------------------------------ measurements

/// A payout transaction's numbers.
struct Measured {
    compute_units: u64,
    bytes: usize,
    accounts: usize,
    trace: usize,
    log_bytes: usize,
    truncated: bool,
    events: usize,
}

fn measure(pad: &mut Launchpad, payer: &Keypair, ixs: &[Instruction]) -> Measured {
    let bytes = v1_size(&payer.pubkey(), ixs);
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(1_400_000)
        .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);
    let message = v1::Message::try_compile_with_config(&payer.pubkey(), ixs, pad.env.svm.latest_blockhash(), config)
        .unwrap();
    let accounts = message.account_keys.len();
    let meta = ok(send_v1(pad, payer, ixs));
    let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
    Measured {
        compute_units: meta.compute_units_consumed,
        bytes,
        accounts,
        trace: ixs.len() + inner,
        log_bytes: meta.logs.iter().map(|log| log.len()).sum(),
        truncated: meta.logs.iter().any(|log| log.contains("Log truncated")),
        events: events(&meta.logs),
    }
}

fn print(label: &str, depositors: usize, m: &Measured) {
    println!(
        "{label}: {depositors:>2} depositors | {:>7} CU ({:>6} each) | {:>4} bytes | {:>2} accounts | trace {:>2} | logs {:>5} bytes{} | {} events",
        m.compute_units,
        m.compute_units / depositors.max(1) as u64,
        m.bytes,
        m.accounts,
        m.trace,
        m.log_bytes,
        if m.truncated { " TRUNCATED" } else { "" },
        m.events,
    );
}

/// A launched token with `paid + 1` depositors, so a batch of `paid` doesn't
/// complete the payout. Returns the wallets to pay.
fn launched_with(paid: usize) -> (Launchpad, Vec<Keypair>) {
    let deposits: Vec<u64> = (0..=paid as u64).map(|i| MIN_DEPOSIT * 100 + i * 1_000_003).collect();
    let (pad, mut wallets) = Launchpad::live(&deposits);
    wallets.pop();
    (pad, wallets)
}

/// A payout into the wallets' associated token accounts as Bench's backend
/// builds it: an idempotent creation per depositor (paid by Bench's payer),
/// then the payout. Returns the token accounts and the instructions.
fn creating_payout(pad: &Launchpad, wallets: &[Keypair]) -> (Vec<Pubkey>, Vec<Instruction>) {
    let payer = pad.env.payer.pubkey();
    let destinations: Vec<Pubkey> = wallets.iter().map(|wallet| associated(&wallet.pubkey(), &pad.mint)).collect();
    let pairs: Vec<Three> =
        wallets.iter().zip(&destinations).map(|(wallet, account)| pair(pad, &wallet.pubkey(), account)).collect();
    let mut ixs: Vec<Instruction> =
        wallets.iter().map(|wallet| create_associated_ix(&payer, &wallet.pubkey(), &pad.mint)).collect();
    ixs.push(payout_ix(pad, &pairs));
    (destinations, ixs)
}

#[test]
fn what_a_payout_costs_and_how_many_depositors_fit() {
    println!("--- payout into existing token accounts, sent by a stranger (11 fixed accounts) ---");
    for n in [1, 5, 17] {
        let (mut pad, wallets) = launched_with(n);
        let (accounts, pairs) = pairs_for(&mut pad, &wallets);
        let sender = stranger(&mut pad);
        let ix = payout_ix(&pad, &pairs);
        let m = measure(&mut pad, &sender, &[ix]);
        print("existing accounts, stranger pays", n, &m);
        assert!(m.accounts <= MAX_ACCOUNTS && m.bytes <= MAX_V1_BYTES);
        assert_eq!(m.accounts, 11 + 3 * n);
        assert!(accounts.iter().all(|account| pad.token_amount(account) > 0));
        assert_eq!(pad.record().unwrap().unpaid_tickets, 1);
    }

    println!("--- the same, sent by Bench's payer (10 fixed accounts) ---");
    for n in [1, 18] {
        let (mut pad, wallets) = launched_with(n);
        let (accounts, pairs) = pairs_for(&mut pad, &wallets);
        let payer = pad.env.payer.insecure_clone();
        let ix = payout_ix(&pad, &pairs);
        let m = measure(&mut pad, &payer, &[ix]);
        print("existing accounts, Bench pays   ", n, &m);
        assert!(m.accounts <= MAX_ACCOUNTS && m.bytes <= MAX_V1_BYTES);
        assert_eq!(m.accounts, 10 + 3 * n);
        assert!(accounts.iter().all(|account| pad.token_amount(account) > 0));
    }

    // Creating an associated token account takes 5 of the transaction's 64
    // trace entries (the instruction and its 4 CPIs), and the payout's
    // transfer a sixth: 10 depositors fit (61 entries with the payout itself).
    println!("--- with an associated token account created per depositor, sent by Bench's payer (13 fixed accounts) ---");
    for n in [1, 5, 6, 7, 10] {
        let (mut pad, wallets) = launched_with(n);
        let payer = pad.env.payer.insecure_clone();
        let (destinations, ixs) = creating_payout(&pad, &wallets);
        let m = measure(&mut pad, &payer, &ixs);
        print("creating associated accounts    ", n, &m);
        assert!(m.accounts <= MAX_ACCOUNTS && m.bytes <= MAX_V1_BYTES);
        assert_eq!(m.accounts, 13 + 3 * n);
        assert_eq!(m.trace, 6 * n + 1);
        assert!(destinations.iter().all(|account| pad.token_amount(account) > 0));
        assert_eq!(pad.record().unwrap().unpaid_tickets, 1);
    }
    {
        let (mut pad, wallets) = launched_with(11);
        let payer = pad.env.payer.insecure_clone();
        let (_, ixs) = creating_payout(&pad, &wallets);
        let failed = send_v1(&mut pad, &payer, &ixs).expect_err("67 trace entries fit");
        println!("creating associated accounts    : 11 depositors | {:?}", failed.err);
        assert!(matches!(
            failed.err,
            TransactionError::InstructionError(_, InstructionError::MaxInstructionTraceLengthExceeded)
        ));
        assert_eq!(pad.record().unwrap().unpaid_tickets, 12);
    }

    // The accounts exist already (created by an earlier transaction), and the
    // idempotent creations are still in front: 2 trace entries per depositor,
    // so the 64 accounts are the limit again, at 17 depositors (13 + 3 each).
    println!("--- associated token accounts that exist already, their idempotent creations still in front ---");
    for n in [1, 17] {
        let (mut pad, wallets) = launched_with(n);
        let mint = pad.mint;
        let payer = pad.env.payer.insecure_clone();
        for chunk in wallets.chunks(10) {
            let creations: Vec<Instruction> =
                chunk.iter().map(|wallet| create_associated_ix(&payer.pubkey(), &wallet.pubkey(), &mint)).collect();
            ok(send_v1(&mut pad, &payer, &creations));
        }
        let (destinations, ixs) = creating_payout(&pad, &wallets);
        let m = measure(&mut pad, &payer, &ixs);
        print("existing associated accounts    ", n, &m);
        assert!(m.accounts <= MAX_ACCOUNTS && m.bytes <= MAX_V1_BYTES);
        assert_eq!(m.trace, 2 * n + 1);
        assert!(destinations.iter().all(|account| pad.token_amount(account) > 0));
    }

    // The creations alone, as a transaction of their own: 12 fit (60 entries).
    println!("--- associated token account creations alone (5 fixed accounts) ---");
    for n in [1, 12] {
        let (mut pad, wallets) = launched_with(n);
        let mint = pad.mint;
        let payer = pad.env.payer.insecure_clone();
        let creations: Vec<Instruction> =
            wallets.iter().map(|wallet| create_associated_ix(&payer.pubkey(), &wallet.pubkey(), &mint)).collect();
        let m = measure(&mut pad, &payer, &creations);
        print("creations only                  ", n, &m);
        assert_eq!(m.trace, 5 * n);
        assert_eq!(m.accounts, 5 + 2 * n);
    }

    println!("--- the last batch also completes the payout ---");
    for n in [1, 18] {
        let deposits: Vec<u64> = (0..n as u64).map(|i| MIN_DEPOSIT * 100 + i * 1_000_003).collect();
        let (mut pad, wallets) = Launchpad::live(&deposits);
        let (_, pairs) = pairs_for(&mut pad, &wallets);
        let payer = pad.env.payer.insecure_clone();
        let ix = payout_ix(&pad, &pairs);
        let m = measure(&mut pad, &payer, &[ix]);
        print("existing accounts, completing   ", n, &m);
        assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
        assert!(!pad.exists(&pad.dlmm_addresses().payout_vault));
    }
    println!("limits: {MAX_ACCOUNTS} accounts and {MAX_V1_BYTES} bytes per version 1 transaction; {LOG_LIMIT} bytes of logs are kept");
}

#[test]
fn a_transaction_names_at_most_64_accounts() {
    // 19 depositors with Bench's payer sending: 10 fixed accounts + 57 = 67. A
    // version 1 transaction with more than 64 accounts isn't even valid.
    let (mut pad, wallets) = launched_with(19);
    let (_, pairs) = pairs_for(&mut pad, &wallets);
    let payer = pad.env.payer.insecure_clone();
    let failed = payout(&mut pad, &payer, &pairs).expect_err("67 accounts fit");
    println!("19 depositors (67 accounts): {:?}", failed.err);
    assert_eq!(failed.err, TransactionError::SanitizeFailure);
    assert_eq!(pad.record().unwrap().unpaid_tickets, 20);

    // 18 with a stranger sending: 11 fixed accounts + 54 = 65.
    let sender = stranger(&mut pad);
    let failed = payout(&mut pad, &sender, &pairs[..18]).expect_err("65 accounts fit");
    println!("18 depositors sent by a stranger (65 accounts): {:?}", failed.err);
    assert_eq!(failed.err, TransactionError::SanitizeFailure);
    // 17 do.
    ok(payout(&mut pad, &sender, &pairs[..17]));
    assert_eq!(pad.record().unwrap().unpaid_tickets, 3);
}

// ------------------------------------------------------------------ Bench's payer can't block a payout

#[test]
fn bench_s_payer_s_own_key_can_t_block_a_payout() {
    let deposits = [300_000_000, 700_000_000];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let owed = owed_tokens(&pad);
    // Bench's payer hands its account to another program; anyone else sends
    // the payout.
    let payer = pad.env.payer.insecure_clone();
    let sender = stranger(&mut pad);
    assign_away(&mut pad.env, &sender, &payer);
    let refunds = 2 * pad.env.rent_exempt(121) + pad.env.balance(&a.payout_vault) + book_rent(&pad);
    let payer_before = pad.env.balance(&payer.pubkey());

    ok(payout(&mut pad, &sender, &pairs));
    for (i, wallet) in wallets.iter().enumerate() {
        assert_eq!(pad.token_amount(&accounts[i]), owed[&wallet.pubkey()]);
        assert!(!pad.exists(&pairs[i].0), "the ticket closed");
    }
    assert!(!pad.exists(&a.payout_vault), "the payout vault closed");
    assert_eq!(pad.env.balance(&payer.pubkey()), payer_before + refunds, "every rent to the payer's account");
}

#[test]
fn the_admin_can_t_name_a_payer_that_would_block_payouts() {
    // The payout vault, a sysvar or a program as Bench's payer would stop the
    // batch that closes the vault, or every batch. The admin can name them, but
    // none can confirm, so none takes over.
    let deposits = [300_000_000, 700_000_000];
    let (mut pad, wallets) = Launchpad::live(&deposits);
    let a = pad.dlmm_addresses();
    let (accounts, pairs) = pairs_for(&mut pad, &wallets);
    let owed = owed_tokens(&pad);
    let admin = pad.env.admin.insecure_clone();
    for named in [a.payout_vault, RENT_SYSVAR_ID, MPL_ID] {
        ok(pad.env.send(&[set_bench_payer_ix(&admin.pubkey(), &named)], &[&admin]));
        assert_eq!(pad.env.global().bench_payer, pad.env.payer.pubkey(), "still the payer that confirmed");
    }
    let sender = stranger(&mut pad);
    ok(payout(&mut pad, &sender, &pairs));
    for (i, wallet) in wallets.iter().enumerate() {
        assert_eq!(pad.token_amount(&accounts[i]), owed[&wallet.pubkey()]);
        assert!(!pad.exists(&pairs[i].0), "the ticket closed");
    }
    assert!(!pad.exists(&a.payout_vault), "the payout vault closed");
}
