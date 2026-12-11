//! The bottom-up fill (step 15; `docs/creator-withdrawal-model.md`, Presale
//! and launch, Closing the trusted sale): each order is an amount and a
//! hidden trust level, sealed at the deposit; after the close every order is
//! revealed into the close's fill book, the orders are filled from 0 upward,
//! the launch buys with the fill's total, and the payout pays each depositor
//! their tokens and, in SOL, what the fill didn't take.
//!
//! The outcome is held to the model of `common/fill.rs`, written apart from
//! the program, and the docs' two examples to their numbers.

mod common;

use anchor_lang::error::ErrorCode;
use anchor_lang::InstructionData;
use bench::{BenchError, FillPhase, OrderRevealed, RefundPaid, RefundWaiting, SaleFilled};
use common::dlmm::*;
use common::fill::*;
use common::launchpad::*;
use common::payouts::*;
use common::*;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

const SOL: u64 = LAMPORTS_PER_SOL;

/// A token whose sale took these orders (amount, level), closed by its owner,
/// with the fill book open and every order revealed. Returns the wallets.
fn revealed(orders: &[(u64, u64)]) -> (Launchpad, Vec<Keypair>) {
    let mut pad = Launchpad::new();
    let wallets = orders.iter().map(|(amount, level)| pad.deposit_at(*amount, *level)).collect();
    pad.close();
    pad.prepare_fill();
    (pad, wallets)
}

/// The same, launched: the pool's creation, the fill and the second step in
/// one transaction, as Bench's backend sends them.
fn launched(orders: &[(u64, u64)]) -> (Launchpad, Vec<Keypair>) {
    let (mut pad, wallets) = revealed(orders);
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    (pad, wallets)
}

/// The book's outcome against the model, entry by entry.
#[track_caller]
fn assert_matches_model(pad: &Launchpad) -> ModelFill {
    let (model, wallets) = pad.model();
    let book = pad.fill_book().unwrap();
    assert_eq!(book.total, model.total, "the fill's total");
    assert_eq!(book.total_weight, model.total_weight, "the total weight");
    assert_eq!(book.curve_m, model.curve_m);
    for (i, _) in wallets.iter().enumerate() {
        assert_eq!(pad.entry(i), (model.fills[i], model.weights[i]), "entry {i}");
    }
    model
}

/// Pays everyone in one batch into their associated token accounts.
fn pay_everyone(pad: &mut Launchpad, wallets: &[Keypair]) -> Vec<Pubkey> {
    let (accounts, threes) = pairs_for(pad, wallets);
    let sender = stranger(pad);
    ok(payout(pad, &sender, &threes));
    accounts
}

// ------------------------------------------------------------------ the docs' examples

#[test]
fn example_a_lets_the_small_orders_in_before_the_big_one() {
    // Four orders of 10 SOL at 40, one of 60 at 200 (docs, Presale and launch).
    let mut orders = vec![(10 * SOL, 40 * SOL); 4];
    orders.push((60 * SOL, 200 * SOL));
    let (mut pad, wallets) = launched(&orders);
    let model = assert_matches_model(&pad);
    // 0 to 40 SOL: five share, 8 each; 40 to 92: the big one alone.
    assert_eq!(model.total, 92 * SOL);
    assert_eq!(model.fills, vec![8 * SOL, 8 * SOL, 8 * SOL, 8 * SOL, 60 * SOL]);
    let book = pad.fill_book().unwrap();
    assert_eq!(book.phase, FillPhase::Launched);
    // The launch bought with 92; the 8 refunded wait in the book.
    assert_eq!(book.refunds, 8 * SOL);
    let book_rent = pad.env.rent_exempt(bench::FillBook::SPACE);
    assert_eq!(pad.env.balance(&pad.fill_book_address()), book_rent + 8 * SOL);
    // The sale vault keeps its rent and the buy's dust at most.
    let vault_rent = pad.env.rent_exempt(0);
    assert!(pad.env.balance(&sale_vault_pda(&pad.mint)) <= vault_rent + 10);

    let owed = pad.expected_payouts();
    let before: Vec<u64> = wallets.iter().map(|wallet| pad.env.balance(&wallet.pubkey())).collect();
    let accounts = pay_everyone(&mut pad, &wallets);
    for (i, wallet) in wallets.iter().enumerate() {
        let (tokens, refund) = owed[&wallet.pubkey()];
        assert_eq!(pad.token_amount(&accounts[i]), tokens, "tokens {i}");
        assert_eq!(pad.env.balance(&wallet.pubkey()), before[i] + refund, "refund {i}");
        assert_eq!(refund, if i < 4 { 2 * SOL } else { 0 });
    }
    // The small ones paid less per token than the big one.
    let small = owed[&wallets[0].pubkey()].0;
    let big = owed[&wallets[4].pubkey()].0;
    assert!(u128::from(8 * SOL) * u128::from(big) < u128::from(60 * SOL) * u128::from(small));
    // Everything is closed; the book's rent went to Bench's payer.
    assert!(!pad.exists(&pad.fill_book_address()) && !pad.exists(&pad.fill_orders_address()));
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
}

#[test]
fn example_b_fills_ben_ana_and_cleo_as_the_docs_say() {
    // Ben 4 at 100, Ana 20 at 30, Cleo 40 at 80.
    let (mut pad, wallets) = launched(&[(4 * SOL, 100 * SOL), (20 * SOL, 30 * SOL), (40 * SOL, 80 * SOL)]);
    let model = assert_matches_model(&pad);
    assert_eq!(model.total, 57 * SOL);
    assert_eq!(model.fills, vec![4 * SOL, 13 * SOL, 40 * SOL]);
    let owed = pad.expected_payouts();
    assert_eq!(owed[&wallets[1].pubkey()].1, 7 * SOL, "Ana gets 7 back");
    // The earlier an order stops, the cheaper its average price.
    let price = |i: usize| -> f64 { model.fills[i] as f64 / owed[&wallets[i].pubkey()].0 as f64 };
    assert!(price(0) < price(1) && price(1) < price(2));
    let accounts = pay_everyone(&mut pad, &wallets);
    for (i, wallet) in wallets.iter().enumerate() {
        assert_eq!(pad.token_amount(&accounts[i]), owed[&wallet.pubkey()].0);
    }
}

#[test]
fn refunds_paid_in_batches_in_any_order_come_out_as_in_one() {
    // Example A: the four small orders get 2 SOL back each, the big one none.
    // Paid in batches of two, the last order first: each depositor gets the
    // tokens and the refund the model owes them, and the book holds its rent
    // and exactly what is still owed until the last payout closes it.
    let mut orders = vec![(10 * SOL, 40 * SOL); 4];
    orders.push((60 * SOL, 200 * SOL));
    let (mut pad, wallets) = launched(&orders);
    let owed = pad.expected_payouts();
    let book_rent = pad.env.rent_exempt(bench::FillBook::SPACE);
    let (accounts, threes) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let before: Vec<u64> = wallets.iter().map(|wallet| pad.env.balance(&wallet.pubkey())).collect();
    let mut outstanding = 8 * SOL;
    let last_first: Vec<usize> = (0..wallets.len()).rev().collect();
    for batch in last_first.chunks(2) {
        let paid: Vec<Three> = batch.iter().map(|&i| threes[i]).collect();
        ok(payout(&mut pad, &sender, &paid));
        for &i in batch {
            let (tokens, refund) = owed[&wallets[i].pubkey()];
            assert_eq!(pad.token_amount(&accounts[i]), tokens, "tokens {i}");
            assert_eq!(pad.env.balance(&wallets[i].pubkey()), before[i] + refund, "refund {i}");
            outstanding -= refund;
        }
        if let Some(book) = pad.fill_book() {
            assert_eq!(book.refunds, outstanding, "still owed");
            assert_eq!(pad.env.balance(&pad.fill_book_address()), book_rent + outstanding);
        }
    }
    // The last payout paid the last refund and closed the book and its orders.
    assert_eq!(outstanding, 0);
    assert!(!pad.exists(&pad.fill_book_address()) && !pad.exists(&pad.fill_orders_address()));
    let record = pad.record().unwrap();
    assert_eq!(record.unpaid_tickets, 0);
    let paid: u64 = wallets.iter().map(|wallet| owed[&wallet.pubkey()].0).sum();
    assert!(paid <= record.tokens_bought && record.tokens_bought - paid < wallets.len() as u64);
}

// ------------------------------------------------------------------ an account handed to Bench within a transaction

/// The instructions that hand `fake`, a keypair with no lamports, to Bench's
/// program, with `space` bytes of zeros. The runtime lets any account do that
/// by its own key, and undoes it once the transaction ends (an account with no
/// lamports doesn't outlive one): until then Bench's program owns it. Only
/// Bench's program writes an account it owns, so it holds nothing of Bench's.
fn handed_to_bench(fake: &Keypair, space: u64) -> Vec<Instruction> {
    let mut ixs = Vec::new();
    if space > 0 {
        ixs.push(allocate_ix(&fake.pubkey(), space));
    }
    ixs.push(assign_ix(&fake.pubkey(), &PROGRAM_ID));
    ixs
}

#[test]
fn an_account_handed_to_bench_within_the_transaction_is_no_ticket_to_pay() {
    // Bench trusts no account by its owner alone: a ticket must also have a
    // ticket's size and discriminator, which such an account can't.
    let (mut pad, wallets) = launched(&[(SOL, NO_LIMIT), (2 * SOL, 3 * SOL / 2)]);
    let (accounts, threes) = pairs_for(&mut pad, &wallets);
    let (_, wallet, destination) = threes[0];
    for space in [0, bench::Ticket::SPACE as u64] {
        let fake = Keypair::new();
        let mut ixs = handed_to_bench(&fake, space);
        ixs.push(payout_ix(&pad, &[(fake.pubkey(), wallet, destination)]));
        let at = (ixs.len() - 1) as u8;
        fails_bench(pad.env.send(&ixs, &[&fake]), at, BenchError::WrongPayoutTicket);
    }
    // Nothing moved: both depositors are still owed, and are paid.
    let owed = pad.expected_payouts();
    ok(payout(&mut pad, &wallets[1].insecure_clone(), &threes));
    for (i, wallet) in wallets.iter().enumerate() {
        assert_eq!(pad.token_amount(&accounts[i]), owed[&wallet.pubkey()].0);
    }
}

#[test]
fn an_account_handed_to_bench_within_the_transaction_is_no_ticket_to_reveal() {
    let mut pad = Launchpad::new();
    let wallet = pad.deposit_at(SOL, 3 * SOL);
    pad.close();
    pad.open_fill_book();
    for space in [0, bench::Ticket::SPACE as u64] {
        let fake = Keypair::new();
        let mut ixs = handed_to_bench(&fake, space);
        ixs.push(reveal_orders_ix(
            &pad.owner.pubkey(),
            &pad.mint,
            pad.closed_at(),
            &[(fake.pubkey(), 3 * SOL, secret_of(&wallet.pubkey()))],
        ));
        let at = (ixs.len() - 1) as u8;
        fails_bench(pad.env.send(&ixs, &[&fake]), at, BenchError::WrongPayoutTicket);
    }
    // The real order is revealed as ever.
    pad.reveal_all();
    assert_eq!(pad.fill_book().unwrap().count, 1);
}

#[test]
fn the_launch_buys_once_with_the_fill_s_total() {
    let (mut pad, _) = revealed(&[(4 * SOL, 100 * SOL), (20 * SOL, 30 * SOL), (40 * SOL, 80 * SOL)]);
    let presale_total = pad.state().presale_total;
    assert_eq!(presale_total, 64 * SOL);
    let payer = pad.env.payer.insecure_clone();
    let cost = send_dlmm_launch(&mut pad, &payer);
    // The pool took the fill's 57 SOL less the 1.5% fee into its reserve,
    // and the rest of the sale, 7 SOL, went into the book.
    let book = pad.fill_book().unwrap();
    assert_eq!(book.total, 57 * SOL);
    assert_eq!(book.refunds, 7 * SOL);
    logged(&cost.meta.logs, &SaleFilled { mint: pad.mint, total: 57 * SOL, refunds: 7 * SOL, orders: 3, unrevealed: 0 });
    let record = pad.record().unwrap();
    assert!(record.tokens_bought > 0);
    assert_eq!(record.unpaid_tickets, 3);
    println!(
        "launch with the fill between its steps: {} calls, {} CU",
        cost.trace, cost.compute_units
    );
    // The first step, the fill and the second step with its refund move
    // (`dlmm_launch.rs` pins each step's calls).
    assert_eq!(cost.trace, 37 + 1 + 20);
}

// ------------------------------------------------------------------ the reveal

#[test]
fn a_reveal_must_open_the_seal() {
    let mut pad = Launchpad::new();
    let alice = pad.deposit_at(5 * SOL, 30 * SOL);
    let bob = pad.deposit_at(3 * SOL, 50 * SOL);
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    let (owner, mint, closed_at) = (pad.owner.pubkey(), pad.mint, pad.closed_at());
    let alice_ticket = ticket_pda(&mint, &alice.pubkey());
    let bob_ticket = ticket_pda(&mint, &bob.pubkey());

    // Another level, another secret, or Bob's level and secret for Alice's
    // ticket: none opens it.
    for (level, secret) in [
        (30 * SOL + 1, secret_of(&alice.pubkey())),
        (30 * SOL, secret_of(&bob.pubkey())),
        (50 * SOL, secret_of(&bob.pubkey())),
        (NO_LIMIT, secret_of(&alice.pubkey())),
    ] {
        let ix = reveal_orders_ix(&owner, &mint, closed_at, &[(alice_ticket, level, secret)]);
        fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::WrongSeal);
    }
    // A level and a secret too few or too many.
    let mut ix = reveal_orders_ix(&owner, &mint, closed_at, &[(alice_ticket, 30 * SOL, secret_of(&alice.pubkey()))]);
    ix.accounts.push(solana_sdk::instruction::AccountMeta::new_readonly(bob_ticket, false));
    fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::BadRevealData);
    assert_eq!(pad.fill_book().unwrap().count, 0);

    // The right ones: anyone can send them, Bob's own wallet included.
    let ix = reveal_orders_ix(&owner, &mint, closed_at, &[(bob_ticket, 50 * SOL, secret_of(&bob.pubkey()))]);
    let meta = ok(send_v1(&mut pad, &bob, &[ix.clone()]));
    logged(&meta.logs, &OrderRevealed { mint, depositor: bob.pubkey(), amount: 3 * SOL, level: 50 * SOL });
    // Again: skipped, not counted twice.
    let meta = ok(send_v1(&mut pad, &payer, &[ix]));
    assert_eq!(events(&meta.logs), 0);
    assert_eq!(pad.fill_book().unwrap().count, 1);
}

/// The first review's H073: with every order in, a batch naming one already
/// revealed is skipped, as it is before the book is full, not refused.
#[test]
fn with_every_order_in_a_ticket_revealed_before_is_skipped() {
    let (mut pad, wallets) = revealed(&[(SOL, NO_LIMIT), (2 * SOL, NO_LIMIT)]);
    let book = pad.fill_book().unwrap();
    assert_eq!(book.count, book.capacity);
    let payer = pad.env.payer.insecure_clone();
    let ix = pad.reveal_ix(&[wallets[0].pubkey()]);
    let meta = ok(send_v1(&mut pad, &payer, &[ix]));
    assert_eq!(events(&meta.logs), 0);
    assert_eq!(pad.fill_book().unwrap().count, book.capacity);
}

#[test]
fn a_reveal_takes_only_this_sale_s_tickets_and_only_before_the_fill() {
    let (mut pad, wallets) = {
        let mut pad = Launchpad::new();
        let wallets: Vec<Keypair> = [(5 * SOL, NO_LIMIT), (3 * SOL, 2 * SOL)].iter().map(|(a, l)| pad.deposit_at(*a, *l)).collect();
        (pad, wallets)
    };
    // Another token's sale, with an order of the same wallet.
    let (other, _) = pad.other_token(32, &[]);
    pad.as_token(&other, |pad| ok(pad.deposit_from(&wallets[0], SOL)));
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    let (owner, mint, closed_at) = (pad.owner.pubkey(), pad.mint, pad.closed_at());
    let foreign = ticket_pda(&other.mint, &wallets[0].pubkey());
    let ix = reveal_orders_ix(&owner, &mint, closed_at, &[(foreign, NO_LIMIT, secret_of(&wallets[0].pubkey()))]);
    fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::WrongPayoutTicket);

    pad.reveal_all();
    assert_eq!(pad.fill_book().unwrap().count, 2);
    send_dlmm_create_pool(&mut pad, &payer);
    // One order per call: the fill has started, so no more reveals.
    ok({ let ix = pad.fill_orders_ix(1); send_v1(&mut pad, &payer, &[ix]) });
    assert_eq!(pad.fill_book().unwrap().phase, FillPhase::Filling);
    let ix = pad.reveal_ix(&[wallets[0].pubkey()]);
    fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::RevealClosed);
    // Nor is the book opened again, before the size it has is even looked at.
    fails_bench(
        { let ix = pad.open_fill_book_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) },
        0,
        BenchError::RevealClosed,
    );
}

#[test]
fn a_reveal_names_one_level_and_one_secret_for_each_ticket() {
    let mut pad = Launchpad::new();
    let wallets: Vec<Keypair> = [(2 * SOL, SOL), (SOL, NO_LIMIT)].iter().map(|(a, l)| pad.deposit_at(*a, *l)).collect();
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    let keys: Vec<Pubkey> = wallets.iter().map(|wallet| wallet.pubkey()).collect();
    let both = pad.reveal_ix(&keys);
    let levels: Vec<u64> = keys.iter().map(|key| pad.level_of(key)).collect();
    let secrets: Vec<[u8; 32]> = keys.iter().map(secret_of).collect();
    // A level or a secret short for the tickets named: refused whole.
    for (levels, secrets) in [(levels[..1].to_vec(), secrets.clone()), (levels.clone(), secrets[..1].to_vec())] {
        let mut ix = both.clone();
        ix.data = bench::instruction::RevealOrders { levels, secrets }.data();
        fails_bench(send_v1(&mut pad, &payer, &[ix]), 0, BenchError::BadRevealData);
    }
    assert_eq!(pad.fill_book().unwrap().count, 0);
    ok(send_v1(&mut pad, &payer, &[both]));
    assert_eq!(pad.fill_book().unwrap().count, 2);
}

#[test]
fn a_ticket_from_before_levels_is_revealed_without_a_limit() {
    let mut pad = Launchpad::new();
    let old = pad.deposit_at(2 * SOL, 1 * SOL);
    let new = pad.deposit_at(2 * SOL, 1 * SOL);
    // The old ticket's seal is all zero, as a ticket from before step 15.
    let address = ticket_pda(&pad.mint, &old.pubkey());
    pad.rewrite::<bench::Ticket>(address, |ticket| ticket.seal = [0u8; 32]);
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    // Whatever is given for it, it goes in without a limit.
    let ix = reveal_orders_ix(&pad.owner.pubkey(), &pad.mint, pad.closed_at(), &[(address, 7, [9u8; 32])]);
    let meta = ok(send_v1(&mut pad, &payer, &[ix]));
    logged(&meta.logs, &OrderRevealed { mint: pad.mint, depositor: old.pubkey(), amount: 2 * SOL, level: NO_LIMIT });
    pad.set_level(&old.pubkey(), NO_LIMIT);
    pad.reveal_all();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.fill_all();
    assert_matches_model(&pad);
    // The new order stops at its level, the old one buys on.
    assert_eq!(pad.entry(0).0, 2 * SOL);
    assert_eq!(pad.entry(1).0, SOL / 2);
    assert_eq!(pad.fill_book().unwrap().total, 2 * SOL + SOL / 2);
    let _ = new;
}

// ------------------------------------------------------------------ the fill

#[test]
fn the_fill_waits_for_every_order_until_the_deadline() {
    let mut pad = Launchpad::new();
    let wallets: Vec<Keypair> = [(5 * SOL, 4 * SOL), (3 * SOL, NO_LIMIT), (SOL, NO_LIMIT)]
        .iter()
        .map(|(a, l)| pad.deposit_at(*a, *l))
        .collect();
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    // Nothing revealed yet: the fill waits, and nothing can't be filled.
    fails_bench({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::RevealPending);
    // Two of three revealed: it still waits.
    let ix = pad.reveal_ix(&[wallets[0].pubkey(), wallets[1].pubkey()]);
    ok(send_v1(&mut pad, &payer, &[ix]));
    fails_bench({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::RevealPending);
    // The launch can't run before the fill.
    fails_bench(
        { let ix = pad.dlmm_launch_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) },
        0,
        BenchError::NotFilled,
    );
    // A second before the deadline, still waiting; at it, anyone fills with
    // the two revealed.
    let closed_at = pad.closed_at();
    pad.env.set_time(closed_at + 86_400 - 1);
    fails_bench({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::RevealPending);
    pad.env.set_time(closed_at + 86_400);
    let sender = stranger(&mut pad);
    let meta = ok({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &sender, &[ix]) });
    assert_matches_model(&pad);
    // Two orders share until the sale reaches the first one's level of 4 SOL
    // (2 each); the other then buys on alone to its 3: 5 SOL in all.
    logged(&meta.logs, &SaleFilled { mint: pad.mint, total: 5 * SOL, refunds: 4 * SOL, orders: 2, unrevealed: 1 });
    // Filled once.
    fails_bench({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::AlreadyFilled);

    // The launch, then the payout: the unrevealed order gets its SOL back.
    ok(try_dlmm_launch(&mut pad, &payer));
    let owed = pad.expected_payouts();
    assert_eq!(owed[&wallets[2].pubkey()], (0, SOL));
    assert_eq!(owed[&wallets[0].pubkey()].1, 3 * SOL, "2 of 5 filled when the sale reached 4");
    let unrevealed_before = pad.env.balance(&wallets[2].pubkey());
    let accounts = pay_everyone(&mut pad, &wallets);
    assert_eq!(pad.env.balance(&wallets[2].pubkey()), unrevealed_before + SOL);
    assert_eq!(pad.token_amount(&accounts[2]), 0);
    assert!(pad.token_amount(&accounts[0]) > 0 && pad.token_amount(&accounts[1]) > 0);
}

#[test]
fn nothing_revealed_by_the_deadline_can_t_be_filled() {
    let mut pad = Launchpad::new();
    pad.deposit_at(SOL, NO_LIMIT);
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    let closed_at = pad.closed_at();
    pad.env.set_time(closed_at + 86_400);
    fails_bench({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::NothingRevealed);
}

#[test]
fn the_fill_needs_the_pool_s_record_and_resumes_where_it_stopped() {
    // Ties, orders without a limit, tiny and large ones.
    let orders: Vec<(u64, u64)> = (0..30u64)
        .map(|i| {
            let amount = MIN_DEPOSIT + (i * 7_919 % 13) * 300_000_000;
            let level = match i % 4 {
                0 => NO_LIMIT,
                1 => 2 * SOL + (i % 3) * SOL,
                2 => 5 * SOL,
                _ => SOL / 2 + i * 1_000_000,
            };
            (amount, level)
        })
        .collect();
    let (mut pad, _) = revealed(&orders);
    let payer = pad.env.payer.insecure_clone();
    // Before the pool exists, the fill has no curve.
    fails_with(
        { let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) },
        0,
        anchor_code(ErrorCode::AccountNotInitialized),
    );
    send_dlmm_create_pool(&mut pad, &payer);
    // One order per call, until it's done.
    let mut calls = 0;
    while pad.fill_book().unwrap().phase != FillPhase::Filled {
        ok({ let ix = pad.fill_orders_ix(1); send_v1(&mut pad, &payer, &[ix]) });
        calls += 1;
        assert!(calls <= 30, "one call per order at most");
    }
    assert_matches_model(&pad);
    println!("30 orders filled one per call: {calls} calls");
}

// ------------------------------------------------------------------ refunds

#[test]
fn a_fill_that_took_nothing_launches_nothing() {
    // Two orders whose levels are 1 lamport (Bench's server takes none under
    // 0.001 SOL, the program can't tell): they share the sale's first
    // lamport, half a lamport each, which rounds to nothing.
    let (mut pad, _) = revealed(&[(SOL, 1), (SOL, 1)]);
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.fill_all();
    assert_eq!(pad.fill_book().unwrap().total, 0);
    fails_bench(
        { let ix = pad.dlmm_launch_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) },
        0,
        BenchError::EmptySale,
    );
}

#[test]
fn a_refund_goes_only_to_its_ticket_s_own_depositor() {
    // The second order's level stops it at 1 SOL of its 2: 1 SOL comes back.
    let (mut pad, wallets) = launched(&[(2 * SOL, NO_LIMIT), (2 * SOL, 2 * SOL)]);
    let owed = pad.expected_payouts();
    assert_eq!(owed[&wallets[1].pubkey()].1, SOL);
    let (accounts, mut threes) = pairs_for(&mut pad, &wallets);
    // Anyone may send a payout, but naming their own wallet for someone
    // else's refund is refused, the whole batch with it.
    let thief = stranger(&mut pad);
    threes[1].1 = thief.pubkey();
    fails_bench(payout(&mut pad, &thief, &threes), 0, BenchError::WrongPayoutWallet);
    assert_eq!(pad.ticket(&wallets[1].pubkey()).unwrap().amount, 2 * SOL);
    assert_eq!(pad.token_amount(&accounts[0]), 0);
    // Named right, the refund lands in the depositor's own wallet.
    threes[1].1 = wallets[1].pubkey();
    let before = pad.env.balance(&wallets[1].pubkey());
    ok(payout(&mut pad, &thief, &threes));
    assert_eq!(pad.env.balance(&wallets[1].pubkey()), before + SOL);
    assert_eq!(pad.token_amount(&accounts[1]), owed[&wallets[1].pubkey()].0);
}

#[test]
fn a_refund_an_emptied_wallet_can_t_take_waits_in_the_ticket() {
    // Two orders of 1 SOL share from 0; the first one's level, 2 SOL less
    // 1,000 lamports, stops it 500 lamports short: a refund below a wallet's
    // rent minimum.
    let (mut pad, wallets) = launched(&[(SOL, 2 * SOL - 1_000), (SOL, NO_LIMIT)]);
    let emptied = &wallets[0];
    let owed = pad.expected_payouts();
    let refund = owed[&emptied.pubkey()].1;
    assert!(refund > 0 && refund < pad.env.rent_exempt(0), "refund {refund}");
    // The depositor empties their wallet.
    let everything = pad.env.balance(&emptied.pubkey());
    // The System Program's Transfer (index 2) of everything, to anyone.
    let drain = solana_sdk::instruction::Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            solana_sdk::instruction::AccountMeta::new(emptied.pubkey(), true),
            solana_sdk::instruction::AccountMeta::new(Keypair::new().pubkey(), false),
        ],
        data: [2u32.to_le_bytes().as_slice(), &everything.to_le_bytes()].concat(),
    };
    ok(pad.env.send(&[drain], &[emptied]));
    assert_eq!(pad.env.balance(&emptied.pubkey()), 0);

    let (accounts, threes) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let meta = ok(payout(&mut pad, &sender, &threes));
    logged(&meta.logs, &RefundWaiting { mint: pad.mint, depositor: emptied.pubkey(), refund });
    // The tokens are paid; the refund waits in the ticket, which counts as paid.
    assert_eq!(pad.token_amount(&accounts[0]), owed[&emptied.pubkey()].0);
    let ticket = pad.ticket(&emptied.pubkey()).unwrap();
    assert_eq!((ticket.amount, ticket.seal), (refund, REFUND_WAITING));
    assert_eq!(pad.record().unwrap().unpaid_tickets, 0);
    // Everything else is closed, so no payout can run again.
    assert!(!pad.exists(&pad.fill_book_address()));
    fails_with(payout(&mut pad, &sender, &threes[..1]), 0, anchor_code(ErrorCode::AccountNotInitialized));

    // The wallet still can't take it.
    let bench_payer = pad.env.payer.pubkey();
    let claim = claim_refund_ix(&bench_payer, &pad.mint, &emptied.pubkey());
    fails_bench(send_v1(&mut pad, &sender, &[claim.clone()]), 0, BenchError::WalletBelowRent);
    // Once it holds its minimum, anyone pays it, and the ticket closes.
    pad.env.send_lamports(&emptied.pubkey(), pad.env.rent_exempt(0));
    let wallet_before = pad.env.balance(&emptied.pubkey());
    let ticket_rent = pad.env.rent_exempt(121);
    let payer_before = pad.env.balance(&bench_payer);
    let meta = ok(send_v1(&mut pad, &sender, &[claim.clone()]));
    logged(&meta.logs, &RefundPaid { mint: pad.mint, depositor: emptied.pubkey(), refund });
    assert_eq!(pad.env.balance(&emptied.pubkey()), wallet_before + refund);
    assert_eq!(pad.env.balance(&bench_payer), payer_before + ticket_rent);
    assert!(pad.ticket(&emptied.pubkey()).is_none());
    // Only once.
    fails_with(send_v1(&mut pad, &sender, &[claim]), 0, anchor_code(ErrorCode::AccountNotInitialized));
}

/// The audit's finding S003: a refund to a wallet that isn't plain any more
/// (handed to another program, given data, made a nonce account) waits in
/// its ticket, and `claim_refund` won't pay it there either.
#[test]
fn a_refund_to_a_wallet_that_isn_t_plain_waits_and_stays() {
    for how in NOT_PLAIN {
        // Two orders of 1 SOL share from 0; the first one's level, 1.8 SOL,
        // stops it 0.1 SOL short.
        let (mut pad, wallets) = launched(&[(SOL, 2 * SOL - SOL / 5), (SOL, NO_LIMIT)]);
        let taken = wallets[0].insecure_clone();
        let owed = pad.expected_payouts();
        let refund = owed[&taken.pubkey()].1;
        assert!(refund > 0, "{how:?}");
        make_not_plain(&mut pad.env, &taken, how);
        let wallet = pad.env.svm.get_account(&taken.pubkey()).unwrap();

        let (accounts, threes) = pairs_for(&mut pad, &wallets);
        let sender = stranger(&mut pad);
        let meta = ok(payout(&mut pad, &sender, &threes));
        logged(&meta.logs, &RefundWaiting { mint: pad.mint, depositor: taken.pubkey(), refund });
        let ticket = pad.ticket(&taken.pubkey()).unwrap();
        let tokens = owed[&taken.pubkey()].0;
        if let NotPlain::HandedAway = how {
            // A wallet handed to another program gets no tokens either: that
            // program could make it a token multisig (`tests/parked_tokens.rs`).
            // The tokens wait beside the refund.
            assert_eq!(pad.token_amount(&accounts[0]), 0, "{how:?}");
            assert_eq!((ticket.amount, ticket.tokens_waiting()), (refund, Some(tokens)), "{how:?}");
        } else {
            // Still the System Program's: the tokens are paid all the same; the
            // refund waits in the ticket.
            assert_eq!(pad.token_amount(&accounts[0]), tokens, "{how:?}");
            assert_eq!((ticket.amount, ticket.seal), (refund, REFUND_WAITING), "{how:?}");
        }
        assert_eq!(pad.env.svm.get_account(&taken.pubkey()).unwrap(), wallet, "{how:?}");

        let claim = claim_refund_ix(&pad.env.payer.pubkey(), &pad.mint, &taken.pubkey());
        fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::WalletNotPlain);
        assert_eq!(pad.ticket(&taken.pubkey()).unwrap().amount, refund, "{how:?}");
        assert_eq!(pad.env.svm.get_account(&taken.pubkey()).unwrap(), wallet, "{how:?}");
    }
}

/// The verification round's R-H015-V1: the payout writes a wallet only when
/// the wallet's refund goes into it, so only then does it need the wallet
/// writable. A wallet with no refund, or whose refund waits in its ticket,
/// may come read-only, as the runtime passes a program's account. Here a
/// program sits at the wallet's address: it isn't a plain wallet, so a
/// refund would wait and its tokens are parked, and the batch lands. (Whether a cluster takes such an
/// account as writable at all is the devnet check of the same finding.)
#[test]
fn the_wallet_needs_to_be_writable_only_when_its_refund_goes_into_it() {
    let (mut pad, wallets) = launched(&[(SOL, 2 * SOL - SOL / 5), (SOL, NO_LIMIT), (SOL, NO_LIMIT)]);
    let owed = pad.expected_payouts();
    let (refunded, full, program) = (&wallets[0], &wallets[1], &wallets[2]);
    assert!(owed[&refunded.pubkey()].1 > 0);
    assert_eq!(owed[&full.pubkey()].1, 0);
    let (_, threes) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    let read_only_wallet = |pad: &Launchpad, three: &Three| {
        let mut ix = payout_ix(pad, std::slice::from_ref(three));
        assert_eq!(ix.accounts[10].pubkey, three.1);
        ix.accounts[10].is_writable = false;
        ix
    };

    // Its refund goes into it: it must be writable.
    let ix = read_only_wallet(&pad, &threes[0]);
    fails_with(send_v1(&mut pad, &sender, &[ix]), 0, anchor_code(ErrorCode::ConstraintMut));
    assert_eq!(pad.ticket(&refunded.pubkey()).unwrap().amount, SOL);

    // Nothing comes back to it: read-only is fine, and it's paid.
    let ix = read_only_wallet(&pad, &threes[1]);
    ok(send_v1(&mut pad, &sender, &[ix]));
    assert!(pad.ticket(&full.pubkey()).is_none());

    // A program deployed at the wallet's address, passed read-only: its
    // tokens wait in the payout vault, owed by its ticket.
    let address = program.pubkey();
    pad.env.svm.add_program(address, &cpi_probe_bytes()).unwrap();
    assert!(pad.env.svm.get_account(&address).unwrap().executable);
    let ix = read_only_wallet(&pad, &threes[2]);
    ok(send_v1(&mut pad, &sender, &[ix]));
    let ticket = pad.ticket(&address).unwrap();
    assert_eq!(ticket.tokens_waiting(), Some(owed[&address].0));
    assert!(pad.env.svm.get_account(&address).unwrap().executable);

    // The refund that waited for the first wallet, now writable.
    ok(payout(&mut pad, &sender, &threes[..1]));
    assert!(pad.ticket(&refunded.pubkey()).is_none());
}

/// A wallet that made itself a nonce account it advances itself can take
/// everything out of it, and is a plain wallet again: then the refund that
/// waited is paid (the independent review, 2026-11-27). Handed to another
/// program or given data, a wallet can't come back by its own key.
#[test]
fn a_waiting_refund_is_paid_once_the_wallet_is_plain_again() {
    let (mut pad, wallets) = launched(&[(SOL, 2 * SOL - SOL / 5), (SOL, NO_LIMIT)]);
    let taken = wallets[0].insecure_clone();
    let address = taken.pubkey();
    let refund = pad.expected_payouts()[&address].1;
    let minimum = pad.env.rent_exempt(80);
    let mut account = pad.env.svm.get_account(&address).unwrap_or_default();
    if account.lamports < minimum {
        account.lamports = minimum;
        pad.env.svm.set_account(address, account).unwrap();
    }
    ok(pad.env.send(&[allocate_ix(&address, 80), initialize_nonce_ix(&address, &address)], &[&taken]));

    let (_, threes) = pairs_for(&mut pad, &wallets);
    let sender = stranger(&mut pad);
    ok(payout(&mut pad, &sender, &threes));
    assert_eq!(pad.ticket(&address).unwrap().seal, REFUND_WAITING);

    // Everything out of the nonce account: the account is gone.
    let lamports = pad.env.balance(&address);
    let elsewhere = Pubkey::new_unique();
    ok(pad.env.send(&[withdraw_nonce_ix(&address, &elsewhere, &address, lamports)], &[&taken]));
    assert_eq!(pad.env.balance(&address), 0);

    let claim = claim_refund_ix(&pad.env.payer.pubkey(), &pad.mint, &address);
    ok(send_v1(&mut pad, &sender, &[claim]));
    assert_eq!(pad.env.balance(&address), refund);
    let wallet = pad.env.svm.get_account(&address).unwrap();
    assert!(wallet.owner == SYSTEM_PROGRAM_ID && wallet.data.is_empty());
    assert!(pad.ticket(&address).is_none());
}

#[test]
fn only_a_waiting_refund_can_be_claimed() {
    let (mut pad, wallets) = launched(&[(SOL, NO_LIMIT)]);
    let sender = stranger(&mut pad);
    let claim = claim_refund_ix(&pad.env.payer.pubkey(), &pad.mint, &wallets[0].pubkey());
    fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::RefundNotWaiting);
}

// ------------------------------------------------------------------ the lapse

#[test]
fn a_close_that_lapses_after_its_fill_reopens_the_sale_whole() {
    let mut pad = Launchpad::new();
    let wallets: Vec<Keypair> = [(4 * SOL, 2 * SOL), (2 * SOL, NO_LIMIT)].iter().map(|(a, l)| pad.deposit_at(*a, *l)).collect();
    pad.close();
    pad.prepare_fill();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.fill_all();
    let first_close = pad.closed_at();
    let book = pad.fill_book_address();
    let orders = pad.fill_orders_address();
    let vault_before = pad.env.balance(&sale_vault_pda(&pad.mint));

    // Seven days pass without the second step.
    pad.env.set_time(first_close + 7 * 86_400);
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::CloseLapsed);
    // Nothing left the sale vault before the launch: withdrawals pay in full.
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), vault_before);
    let before = pad.env.balance(&wallets[0].pubkey());
    ok(pad.withdraw(&wallets[0]));
    assert_eq!(pad.env.balance(&wallets[0].pubkey()), before + 4 * SOL);

    // The stale book closes, to Bench's payer, whoever sends it.
    let bench_payer = pad.env.payer.pubkey();
    let rent = pad.env.balance(&book) + pad.env.balance(&orders);
    let payer_before = pad.env.balance(&bench_payer);
    let sender = stranger(&mut pad);
    let ix = close_stale_fill_book_ix(&bench_payer, &pad.owner.pubkey(), &pad.mint, first_close);
    ok(send_v1(&mut pad, &sender, &[ix]));
    assert_eq!(pad.env.balance(&bench_payer), payer_before + rent);
    assert!(!pad.exists(&book) && !pad.exists(&orders));
}

#[test]
fn a_close_that_lapsed_takes_no_reveal_and_no_fill() {
    let mut pad = Launchpad::new();
    let wallets: Vec<Keypair> =
        [(2 * SOL, NO_LIMIT), (SOL, SOL / 2)].iter().map(|(a, l)| pad.deposit_at(*a, *l)).collect();
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    let ix = pad.reveal_ix(&[wallets[0].pubkey()]);
    ok(send_v1(&mut pad, &payer, &[ix]));

    // Seven days after the close it has lapsed: the sale is open again, so
    // its book takes nothing more and its fill doesn't run.
    let closed_at = pad.closed_at();
    pad.env.set_time(closed_at + 7 * 86_400);
    fails_bench(
        { let ix = pad.open_fill_book_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) },
        0,
        BenchError::CloseLapsed,
    );
    fails_bench({ let ix = pad.reveal_ix(&[wallets[1].pubkey()]); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::CloseLapsed);
    fails_bench({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::CloseLapsed);

    // Up to the last second before, both still run.
    pad.env.set_time(closed_at + 7 * 86_400 - 1);
    let ix = pad.reveal_ix(&[wallets[1].pubkey()]);
    ok(send_v1(&mut pad, &payer, &[ix]));
    ok({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) });
    assert_matches_model(&pad);
}

/// Accepted (`docs/creator-withdrawal-model.md`, Known limits of the trust
/// levels; the outside audit's F-06, 2026-11-29): a seal names no close. A
/// close that lapses after its reveal has published its orders' levels and
/// secrets, and an order its depositor leaves as it was keeps its seal, so
/// the next close's book takes what the first close published, from anyone.
/// A deposit seals the order anew, and the published pair no longer opens it.
#[test]
fn the_next_close_takes_what_a_lapsed_close_published_of_an_order_left_as_it_was() {
    let mut pad = Launchpad::new();
    let wallets: Vec<Keypair> =
        [(4 * SOL, 2 * SOL), (2 * SOL, SOL), (SOL, NO_LIMIT)].iter().map(|(a, l)| pad.deposit_at(*a, *l)).collect();
    pad.close();
    pad.open_fill_book();
    pad.reveal_all();
    assert_eq!(pad.fill_book().unwrap().count, 3);
    // What the first close's reveals published of each order.
    let published: Vec<(Pubkey, u64, [u8; 32])> = wallets
        .iter()
        .map(|wallet| (ticket_pda(&pad.mint, &wallet.pubkey()), pad.level_of(&wallet.pubkey()), secret_of(&wallet.pubkey())))
        .collect();
    let first_close = pad.closed_at();

    // No launch within 7 days: the close lapses. The second depositor sets
    // their level anew (a deposit of 0, which also reopens the sale); the
    // other two leave their orders as they were. A day after the lapse the
    // owner closes again.
    pad.env.set_time(first_close + 7 * 86_400);
    pad.set_level(&wallets[1].pubkey(), 3 * SOL);
    ok(pad.deposit_from(&wallets[1], 0));
    assert_eq!(pad.state().phase, bench::SalePhase::Open);
    pad.env.advance(86_400);
    ok(pad.try_close());
    let second_close = pad.closed_at();
    assert_ne!(second_close, first_close);
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    let sender = stranger(&mut pad);
    let (owner, mint) = (pad.owner.pubkey(), pad.mint);

    // The order sealed anew: what the first close published doesn't open it.
    let ix = reveal_orders_ix(&owner, &mint, second_close, &[published[1]]);
    fails_bench(send_v1(&mut pad, &sender, &[ix]), 0, BenchError::WrongSeal);
    assert_eq!(pad.fill_book().unwrap().count, 0);
    // The orders left as they were: anyone reveals them into the second
    // close's book with the first close's levels and secrets.
    let ix = reveal_orders_ix(&owner, &mint, second_close, &[published[0], published[2]]);
    ok(send_v1(&mut pad, &sender, &[ix]));
    assert_eq!(pad.fill_book().unwrap().count, 2);

    // The new seal opens with its own level, and the fill is the model's:
    // the two kept orders at the levels everyone has known since the lapse.
    let ix = pad.reveal_ix(&[wallets[1].pubkey()]);
    ok(send_v1(&mut pad, &payer, &[ix]));
    send_dlmm_create_pool(&mut pad, &payer);
    pad.fill_all();
    assert_matches_model(&pad);
}

#[test]
fn the_current_close_s_book_can_t_be_closed() {
    let (mut pad, _) = revealed(&[(SOL, NO_LIMIT)]);
    let sender = stranger(&mut pad);
    let ix = close_stale_fill_book_ix(&pad.env.payer.pubkey(), &pad.owner.pubkey(), &pad.mint, pad.closed_at());
    fails_bench(send_v1(&mut pad, &sender, &[ix.clone()]), 0, BenchError::FillBookInUse);
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    fails_bench(send_v1(&mut pad, &sender, &[ix]), 0, BenchError::FillBookInUse);
}

// ------------------------------------------------------------------ the book

#[test]
fn the_book_grows_in_steps_to_hold_every_order() {
    // 150 orders: 56 + 150 * 92 = 13,856 bytes, more than one instruction
    // may create.
    let mut pad = Launchpad::new();
    for i in 0..150u64 {
        pad.deposit_at(MIN_DEPOSIT + i, if i % 2 == 0 { NO_LIMIT } else { SOL / 10 });
    }
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    let full = bench::fill::orders_size(150);
    assert_eq!(full, 13_856);
    ok({ let ix = pad.open_fill_book_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) });
    assert_eq!(pad.fill_orders_data().unwrap().len(), 10_240);
    // Not full yet: a reveal is refused.
    let wallets = pad.order_wallets();
    fails_bench({ let ix = pad.reveal_ix(&wallets[..1]); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::WrongFillOrders);
    // Anyone can grow it.
    let sender = stranger(&mut pad);
    ok({ let ix = pad.open_fill_book_ix(&sender.pubkey()); send_v1(&mut pad, &sender, &[ix]) });
    assert_eq!(pad.fill_orders_data().unwrap().len(), full);
    assert_eq!(pad.env.balance(&pad.fill_orders_address()), pad.env.rent_exempt(full));
    fails_bench({ let ix = pad.open_fill_book_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::FillBookFull);
    pad.reveal_all();
    assert_eq!(pad.fill_book().unwrap().count, 150);
    send_dlmm_create_pool(&mut pad, &payer);
    pad.fill_all();
    assert_matches_model(&pad);
}

#[test]
fn lamports_sent_to_the_book_s_address_beforehand_don_t_block_it() {
    let mut pad = Launchpad::new();
    pad.deposit_at(SOL, NO_LIMIT);
    pad.close();
    let orders = pad.fill_orders_address();
    pad.env.send_lamports(&orders, 1_000_000);
    pad.prepare_fill();
    assert_eq!(pad.fill_book().unwrap().count, 1);
}

#[test]
fn the_book_is_only_opened_for_a_closed_sale() {
    let mut pad = Launchpad::new();
    pad.deposit_at(SOL, NO_LIMIT);
    let payer = pad.env.payer.insecure_clone();
    fails_bench({ let ix = pad.open_fill_book_ix(&payer.pubkey()); send_v1(&mut pad, &payer, &[ix]) }, 0, BenchError::SaleNotClosed);
}

// ------------------------------------------------------------------ deposits

#[test]
fn a_deposit_seals_its_order_and_a_new_seal_needs_no_sol() {
    let mut pad = Launchpad::new();
    let wallet = pad.deposit_at(2 * SOL, 3 * SOL);
    assert_eq!(pad.ticket(&wallet.pubkey()).unwrap().seal, pad.seal_of(&wallet.pubkey()));
    // A new level alone: a deposit of 0 with a new approval (a later one:
    // each approval must expire after the last).
    pad.set_level(&wallet.pubkey(), 7 * SOL);
    pad.env.advance(1);
    let before = pad.state().presale_total;
    ok(pad.deposit_from(&wallet, 0));
    let ticket = pad.ticket(&wallet.pubkey()).unwrap();
    assert_eq!(ticket.seal, pad.seal_of(&wallet.pubkey()));
    assert_eq!(ticket.amount, 2 * SOL);
    assert_eq!(pad.state().presale_total, before);
    assert_eq!(pad.state().depositors, 1);
    // 0 opens no order.
    let fresh = Keypair::new();
    pad.env.svm.airdrop(&fresh.pubkey(), SOL).unwrap();
    fails_bench(pad.deposit_from(&fresh, 0), 1, BenchError::DepositTooSmall);
    // A withdrawal takes the seal with the SOL.
    ok(pad.withdraw(&wallet));
    assert_eq!(pad.ticket(&wallet.pubkey()).unwrap().seal, [0u8; 32]);
}

#[test]
fn a_deposit_s_approval_must_be_v2_with_a_seal() {
    let mut pad = Launchpad::new();
    let wallet = Keypair::new();
    pad.env.svm.airdrop(&wallet.pubkey(), 2 * SOL).unwrap();
    let expires_at = pad.env.now() + 600;
    let deposit = deposit_ix(&pad.env.payer.pubkey(), &wallet.pubkey(), &pad.owner.pubkey(), &pad.mint, SOL);
    // The old message, without a seal.
    let v1 = [
        b"bench-approval-v1".as_slice(),
        PROGRAM_ID.as_ref(),
        wallet.pubkey().as_ref(),
        pad.mint.as_ref(),
        &expires_at.to_le_bytes(),
    ]
    .concat();
    let approval = signed_ed25519_ix(&pad.approver, &v1);
    fails_bench(pad.env.send(&[approval, deposit.clone()], &[&wallet]), 1, BenchError::BadApprovalMessage);
    // An all-zero seal, the mark of a waiting refund, and the mark of tokens
    // that wait (the second review's H-04): a deposit with that seal would
    // look paid, and its tokens claimable from the payout vault.
    for seal in [[0u8; 32], REFUND_WAITING, bench::Ticket::tokens_waiting_seal(5)] {
        let message = approval_preimage_sealed(&PROGRAM_ID, &wallet.pubkey(), &pad.mint, expires_at, &seal);
        let approval = signed_ed25519_ix(&pad.approver, &message);
        fails_bench(pad.env.send(&[approval, deposit.clone()], &[&wallet]), 1, BenchError::BadSeal);
    }
    assert!(pad.ticket(&wallet.pubkey()).is_none());
}

// ------------------------------------------------------------------ measurements

#[test]
fn what_revealing_and_filling_cost() {
    let orders: Vec<(u64, u64)> = (0..120u64)
        .map(|i| (MIN_DEPOSIT * (1 + i % 17), if i % 3 == 0 { NO_LIMIT } else { SOL / 20 + i * 100_000 }))
        .collect();
    let mut pad = Launchpad::new();
    for (amount, level) in &orders {
        pad.deposit_at(*amount, *level);
    }
    pad.close();
    pad.open_fill_book();
    let payer = pad.env.payer.insecure_clone();
    let wallets = pad.order_wallets();
    for batch in wallets.chunks(REVEALS_PER_TRANSACTION) {
        let ix = pad.reveal_ix(batch);
        let bytes = v1_size(&payer.pubkey(), std::slice::from_ref(&ix));
        let meta = ok(send_v1(&mut pad, &payer, &[ix]));
        println!("reveal of {}: {} CU, {bytes} bytes", batch.len(), meta.compute_units_consumed);
        assert!(bytes <= 4096);
        assert!(meta.compute_units_consumed < 600_000);
    }
    send_dlmm_create_pool(&mut pad, &payer);
    let meta = ok({ let ix = pad.fill_orders_ix(u32::MAX); send_v1(&mut pad, &payer, &[ix]) });
    println!("fill of 120 orders in one call: {} CU", meta.compute_units_consumed);
    assert!(meta.compute_units_consumed < 1_000_000);
    assert_matches_model(&pad);
}

/// What a fill call pays to walk past orders that have already stopped (the
/// outside audit's F-09, 2026-11-29; `docs/creator-withdrawal-model.md`,
/// Known limits of the trust levels). `max_orders` counts the orders a call
/// stops, not those it walks past, and a walk can't be split between calls:
/// about 18 compute units an order, so a call's 1,400,000 are enough for some
/// 76,000 of them, and the 1,050,000 Bench's job gives a call of 400 stops
/// for some 25,000.
#[test]
fn what_walking_past_stopped_orders_costs() {
    // 602 orders, none with a limit, so the level array keeps the order they
    // were revealed in: first the second-largest, then 600 small ones, last
    // the largest. The small ones stop first, by their amounts, then the
    // first; the call after that walks the level cursor past 601 stopped
    // orders to the last.
    const ORDERS: u64 = 602;
    let mut pad = Launchpad::new();
    pad.deposit_at(50 * MIN_DEPOSIT, NO_LIMIT);
    for i in 0..ORDERS - 2 {
        pad.deposit_at(MIN_DEPOSIT * (1 + i % 7), NO_LIMIT);
    }
    pad.deposit_at(100 * MIN_DEPOSIT, NO_LIMIT);
    pad.close();
    pad.open_fill_book();
    pad.reveal_all();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    let fill = |pad: &mut Launchpad, max_orders: u32| {
        let ix = pad.fill_orders_ix(max_orders);
        ok(send_v1(pad, &payer, &[ix])).compute_units_consumed
    };

    // The small orders, 400 to a call as Bench's job sends them.
    let four_hundred = fill(&mut pad, 400);
    fill(&mut pad, 200);
    // One stop with nothing to walk past, then one behind 601 stopped orders.
    let plain = fill(&mut pad, 1);
    let book = pad.fill_book().unwrap();
    assert_eq!((book.active, book.next_by_level), (1, 0));
    let walked = fill(&mut pad, 1);
    assert_eq!(pad.fill_book().unwrap().phase, FillPhase::Filled);
    assert_matches_model(&pad);

    let each = (walked - plain) as f64 / (ORDERS - 1) as f64;
    println!(
        "400 stops: {four_hundred} CU; one stop: {plain} CU; one stop behind {} stopped orders: {walked} CU, {each:.1} for each",
        ORDERS - 1
    );
    assert!(four_hundred < 700_000);
    assert!(walked > plain && each < 25.0);
}
