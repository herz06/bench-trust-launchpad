//! Tokens that wait (the second review's H-04 and the first review's H015,
//! 2026-11-27): the payout pays a depositor's tokens only into a clean
//! associated token account, held by the depositor with no delegate and no
//! close authority. Otherwise they wait in the payout vault, owed by the
//! ticket, and `claim_tokens` pays them later into a clean account of the
//! depositor's. One signature from a copied session can set a delegate for
//! good, and a delegate moves what arrives without the depositor.

mod common;

use anchor_lang::error::ErrorCode;
use bench::{BenchError, PayoutCompleted, RefundPaid, RefundWaiting, Ticket, TokensClaimed, TokensWaiting};
use common::dlmm::send_dlmm_launch;
use common::fill::*;
use common::launchpad::*;
use common::payouts::*;
use common::*;
use solana_sdk::{
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

const SOL: u64 = LAMPORTS_PER_SOL;
/// SPL Token's authority kinds, for `SetAuthority`.
const HOLDER: u8 = 2;
const CLOSE_AUTHORITY: u8 = 3;

// ------------------------------------------------------------------ helpers

/// A launched token whose sale took these orders (amount, level).
fn launched(orders: &[(u64, u64)]) -> (Launchpad, Vec<Keypair>) {
    let mut pad = Launchpad::new();
    let wallets = orders.iter().map(|(amount, level)| pad.deposit_at(*amount, *level)).collect();
    pad.close();
    pad.prepare_fill();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_launch(&mut pad, &payer);
    (pad, wallets)
}

/// What the fill owes each wallet: (tokens, refund).
fn owed(pad: &Launchpad, wallet: &Keypair) -> (u64, u64) {
    pad.expected_payouts()[&wallet.pubkey()]
}

/// The tokens that wait for `wallet`'s ticket, if it still exists.
fn waiting(pad: &Launchpad, wallet: &Keypair) -> Option<u64> {
    pad.ticket(&wallet.pubkey()).and_then(|ticket| ticket.tokens_waiting())
}

fn parked(pad: &Launchpad) -> u64 {
    pad.record().unwrap().parked_tokens
}

/// The ways a depositor's associated token account can't take tokens
/// safely, each set up by one signature of the holder (a copied session's
/// signature does it as well) or by the holder closing the account.
#[derive(Clone, Copy, Debug)]
enum NotClean {
    /// A delegate for everything, as an attacker would set.
    Delegate,
    /// A close authority of someone else's.
    CloseAuthority,
    /// Handed to another wallet (classic SPL Token allows it): the first
    /// review's H015.
    HandedAway,
    /// Never opened (or closed by its holder before the payout).
    Missing,
}

const NOT_CLEAN: [NotClean; 4] = [NotClean::Delegate, NotClean::CloseAuthority, NotClean::HandedAway, NotClean::Missing];

/// `wallet`'s associated token account, set up as `how`; and the stranger
/// the setup named (the delegate, the close authority or the new holder).
fn spoil(pad: &mut Launchpad, wallet: &Keypair, how: NotClean) -> (Pubkey, Keypair) {
    let thief = stranger(pad);
    let account = associated(&wallet.pubkey(), &pad.mint);
    if let NotClean::Missing = how {
        return (account, thief);
    }
    associated_account(pad, &wallet.pubkey());
    let ix = match how {
        NotClean::Delegate => approve_ix(&account, &thief.pubkey(), &wallet.pubkey(), u64::MAX),
        NotClean::CloseAuthority => set_authority_ix(&account, &wallet.pubkey(), CLOSE_AUTHORITY, Some(&thief.pubkey())),
        NotClean::HandedAway => set_authority_ix(&account, &wallet.pubkey(), HOLDER, Some(&thief.pubkey())),
        NotClean::Missing => unreachable!(),
    };
    ok(pad.env.send(&[ix], &[wallet]));
    (account, thief)
}

// ------------------------------------------------------------------ parking

#[test]
fn a_spoiled_account_gets_nothing_and_its_tokens_wait() {
    for how in NOT_CLEAN {
        let (mut pad, wallets) = Launchpad::live(&[SOL, SOL / 2]);
        let (spoiled, other) = (&wallets[0], &wallets[1]);
        let tokens = owed_tokens_of(&pad, spoiled);
        let other_tokens = owed_tokens_of(&pad, other);
        let bought = pad.record().unwrap().tokens_bought;
        let (account, thief) = spoil(&mut pad, spoiled, how);
        let other_account = associated_account(&mut pad, &other.pubkey());
        let sender = stranger(&mut pad);

        // One batch for both: the spoiled account doesn't hold up the other.
        let threes = [pair(&pad, &spoiled.pubkey(), &account), pair(&pad, &other.pubkey(), &other_account)];
        let meta = ok(payout(&mut pad, &sender, &threes));
        logged(&meta.logs, &TokensWaiting { mint: pad.mint, depositor: spoiled.pubkey(), tokens });
        logged(&meta.logs, &PayoutCompleted { mint: pad.mint, dust: bought - tokens - other_tokens });
        assert_eq!(pad.token_amount(&other_account), other_tokens, "{how:?}");
        if !matches!(how, NotClean::Missing) {
            assert_eq!(pad.token_amount(&account), 0, "{how:?}");
        }

        // The ticket stays, owing the tokens; it counts as paid.
        let ticket = pad.ticket(&spoiled.pubkey()).unwrap();
        assert_eq!(ticket.tokens_waiting(), Some(tokens), "{how:?}");
        assert_eq!(ticket.seal, Ticket::tokens_waiting_seal(tokens), "{how:?}");
        assert_eq!(ticket.amount, 0, "{how:?}: no refund waits");
        assert!(pad.ticket(&other.pubkey()).is_none(), "{how:?}");
        let record = pad.record().unwrap();
        assert_eq!((record.unpaid_tickets, record.parked_tokens), (0, tokens), "{how:?}");

        // The last payout swept the dust but kept the payout vault: exactly
        // the tokens that wait are in it.
        let vault = pad.dlmm_addresses().payout_vault;
        assert!(pad.exists(&vault), "{how:?}");
        assert_eq!(pad.token_amount(&vault), tokens, "{how:?}");
        assert!(!pad.exists(&pad.fill_book_address()), "{how:?}: the book closes all the same");

        // Whoever spoiled the account has nothing to take.
        if let NotClean::Delegate = how {
            let mine = token_account(&mut pad, &thief.pubkey());
            fails_with(pad.env.send(&[token_transfer_ix(&account, &mine, &thief.pubkey(), 1)], &[&thief]), 0, 1);
        }
    }
}

/// Owed tokens, read before the last payout (the fill book closes with it).
fn owed_tokens_of(pad: &Launchpad, wallet: &Keypair) -> u64 {
    owed(pad, wallet).0
}

#[test]
fn a_waiting_ticket_is_skipped_by_a_later_payout_and_can_t_be_closed() {
    let (mut pad, wallets) = Launchpad::live(&[SOL, SOL / 2]);
    let spoiled = &wallets[0];
    let tokens = owed_tokens_of(&pad, spoiled);
    let (account, _) = spoil(&mut pad, spoiled, NotClean::Delegate);
    let sender = stranger(&mut pad);
    let threes = [pair(&pad, &spoiled.pubkey(), &account)];
    ok(payout(&mut pad, &sender, &threes));
    assert_eq!(waiting(&pad, spoiled), Some(tokens));
    assert_eq!(pad.record().unwrap().unpaid_tickets, 1);

    // Named again, alone or beside the other depositor: skipped, counted once.
    let threes = [pair(&pad, &spoiled.pubkey(), &account)];
    ok(payout(&mut pad, &sender, &threes));
    assert_eq!((pad.record().unwrap().unpaid_tickets, parked(&pad)), (1, tokens));
    let other_account = associated_account(&mut pad, &wallets[1].pubkey());
    let threes = [pair(&pad, &spoiled.pubkey(), &account), pair(&pad, &wallets[1].pubkey(), &other_account)];
    ok(payout(&mut pad, &sender, &threes));
    assert_eq!((pad.record().unwrap().unpaid_tickets, parked(&pad)), (0, tokens));
    assert_eq!(waiting(&pad, spoiled), Some(tokens));

    // Its amount is 0, and its approval expired long ago, but tokens wait:
    // `close_ticket` refuses, or the tokens would be lost.
    pad.env.advance(3_600);
    let ticket = ticket_pda(&pad.mint, &spoiled.pubkey());
    let close = close_ticket_ix(&pad.env.payer.pubkey(), &ticket);
    fails_bench(send_v1(&mut pad, &sender, &[close]), 0, BenchError::TokensStillWaiting);
    assert_eq!(waiting(&pad, spoiled), Some(tokens));
}

// ------------------------------------------------------------------ claims

#[test]
fn a_claim_pays_the_waiting_tokens_once_the_account_is_clean() {
    for how in NOT_CLEAN {
        let (mut pad, wallets) = Launchpad::live(&[SOL]);
        let depositor = &wallets[0];
        let tokens = owed_tokens_of(&pad, depositor);
        let (account, thief) = spoil(&mut pad, depositor, how);
        let sender = stranger(&mut pad);
        let threes = [pair(&pad, &depositor.pubkey(), &account)];
        ok(payout(&mut pad, &sender, &threes));
        assert_eq!(waiting(&pad, depositor), Some(tokens), "{how:?}");

        // Not into the spoiled account.
        if !matches!(how, NotClean::Missing) {
            let claim = claim_tokens_ix(&pad, &depositor.pubkey(), &account);
            fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::DestinationNotClean);
        }
        // Not into the thief's account either.
        let thiefs = token_account(&mut pad, &thief.pubkey());
        let claim = claim_tokens_ix(&pad, &depositor.pubkey(), &thiefs);
        fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::DestinationNotClean);

        // The depositor cleans up. A delegate they can revoke; someone else's
        // close authority only that someone can remove, and a handed-away
        // account is someone else's, so then they open another account of
        // theirs; a missing one they open.
        let destination = match how {
            NotClean::Delegate => {
                ok(pad.env.send(&[revoke_ix(&account, &depositor.pubkey())], &[depositor]));
                account
            }
            NotClean::CloseAuthority => {
                let undo = set_authority_ix(&account, &depositor.pubkey(), CLOSE_AUTHORITY, None);
                assert!(pad.env.send(&[undo], &[depositor]).is_err(), "only the close authority can");
                token_account(&mut pad, &depositor.pubkey())
            }
            NotClean::HandedAway => token_account(&mut pad, &depositor.pubkey()),
            NotClean::Missing => associated_account(&mut pad, &depositor.pubkey()),
        };

        // Into the associated account anyone pays them in; into another
        // account of the depositor's only the depositor can (`claim_tokens`).
        // The ticket and then the payout vault close, their rent to Bench's
        // payer.
        let elsewhere = destination != associated(&depositor.pubkey(), &pad.mint);
        let bench_payer = pad.env.payer.pubkey();
        let vault = pad.dlmm_addresses().payout_vault;
        let rent = pad.env.balance(&ticket_pda(&pad.mint, &depositor.pubkey())) + pad.env.balance(&vault);
        let payer_before = pad.env.balance(&bench_payer);
        let token_vault_before = pad.token_amount(&token_vault_pda(&pad.mint));
        let claim = claim_tokens_ix(&pad, &depositor.pubkey(), &destination);
        let meta = if elsewhere {
            fails_bench(send_v1(&mut pad, &sender, &[claim.clone()]), 0, BenchError::OtherAccountNeedsDepositor);
            let signed = claim_tokens_signed_ix(&pad, &depositor.pubkey(), &destination);
            let meta = ok(pad.env.send(&[signed], &[depositor]));
            // The depositor's wallet signed, and paid nothing.
            meta
        } else {
            ok(send_v1(&mut pad, &sender, &[claim.clone()]))
        };
        logged(&meta.logs, &TokensClaimed { mint: pad.mint, depositor: depositor.pubkey(), tokens, destination });
        assert_eq!(pad.token_amount(&destination), tokens, "{how:?}");
        assert_eq!(pad.token_owner(&destination), depositor.pubkey(), "{how:?}");
        assert!(pad.ticket(&depositor.pubkey()).is_none(), "{how:?}");
        assert!(!pad.exists(&vault), "{how:?}");
        assert_eq!(parked(&pad), 0, "{how:?}");
        // Bench's payer got both rents back (and paid the fee, where it sent
        // the depositor's signed claim).
        let fee = if elsewhere { 10_000 } else { 0 };
        assert_eq!(pad.env.balance(&bench_payer) + fee, payer_before + rent, "{how:?}");
        // Nothing was left in the vault beyond the waiting tokens.
        assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault_before, "{how:?}");
        // Only once.
        fails_with(send_v1(&mut pad, &sender, &[claim]), 0, anchor_code(ErrorCode::AccountNotInitialized));
    }
}

#[test]
fn the_payout_vault_closes_with_the_last_claim_and_sweeps_what_came_since() {
    let (mut pad, wallets) = Launchpad::live(&[SOL, SOL / 3, SOL / 7]);
    let waiting_wallets = [&wallets[0], &wallets[1]];
    let shares: Vec<u64> = waiting_wallets.iter().map(|wallet| owed_tokens_of(&pad, wallet)).collect();
    let accounts: Vec<Pubkey> =
        waiting_wallets.iter().map(|wallet| spoil(&mut pad, wallet, NotClean::Delegate).0).collect();
    let clean = associated_account(&mut pad, &wallets[2].pubkey());
    let sender = stranger(&mut pad);
    let threes = [
        pair(&pad, &wallets[0].pubkey(), &accounts[0]),
        pair(&pad, &wallets[1].pubkey(), &accounts[1]),
        pair(&pad, &wallets[2].pubkey(), &clean),
    ];
    ok(payout(&mut pad, &sender, &threes));
    let vault = pad.dlmm_addresses().payout_vault;
    assert_eq!(pad.token_amount(&vault), shares[0] + shares[1]);
    assert_eq!(parked(&pad), shares[0] + shares[1]);

    // Someone sends tokens to the payout vault meanwhile: they aren't owed.
    let extra = 1_000;
    ok(pad.env.send(&[token_transfer_ix(&clean, &vault, &wallets[2].pubkey(), extra)], &[&wallets[2]]));

    // The first claim leaves the vault open.
    for (wallet, account) in waiting_wallets.iter().zip(&accounts) {
        ok(pad.env.send(&[revoke_ix(account, &wallet.pubkey())], &[*wallet]));
    }
    let claim = claim_tokens_ix(&pad, &wallets[0].pubkey(), &accounts[0]);
    ok(send_v1(&mut pad, &sender, &[claim]));
    assert!(pad.exists(&vault));
    assert_eq!(parked(&pad), shares[1]);
    assert_eq!(pad.token_amount(&vault), shares[1] + extra);

    // The last one pays its share, the extra goes to the token vault, and the
    // vault closes.
    let token_vault_before = pad.token_amount(&token_vault_pda(&pad.mint));
    let claim = claim_tokens_ix(&pad, &wallets[1].pubkey(), &accounts[1]);
    ok(send_v1(&mut pad, &sender, &[claim]));
    assert_eq!(pad.token_amount(&accounts[1]), shares[1]);
    assert!(!pad.exists(&vault));
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), token_vault_before + extra);
    assert_eq!(parked(&pad), 0);
}

#[test]
fn a_claim_before_the_last_payout_leaves_the_vault_to_the_last_payout() {
    let (mut pad, wallets) = Launchpad::live(&[SOL, SOL / 2]);
    let tokens = owed_tokens_of(&pad, &wallets[0]);
    let other_tokens = owed_tokens_of(&pad, &wallets[1]);
    let (account, _) = spoil(&mut pad, &wallets[0], NotClean::Delegate);
    let sender = stranger(&mut pad);
    let threes = [pair(&pad, &wallets[0].pubkey(), &account)];
    ok(payout(&mut pad, &sender, &threes));
    ok(pad.env.send(&[revoke_ix(&account, &wallets[0].pubkey())], &[&wallets[0]]));
    let claim = claim_tokens_ix(&pad, &wallets[0].pubkey(), &account);
    ok(send_v1(&mut pad, &sender, &[claim]));
    assert_eq!(pad.token_amount(&account), tokens);
    // The other ticket isn't paid yet: the vault stays for it.
    let vault = pad.dlmm_addresses().payout_vault;
    assert!(pad.exists(&vault));
    assert_eq!(parked(&pad), 0);

    let other_account = associated_account(&mut pad, &wallets[1].pubkey());
    let threes = [pair(&pad, &wallets[1].pubkey(), &other_account)];
    let meta = ok(payout(&mut pad, &sender, &threes));
    assert_eq!(pad.token_amount(&other_account), other_tokens);
    assert!(!pad.exists(&vault));
    let dust = pad.record().unwrap().tokens_bought - tokens - other_tokens;
    logged(&meta.logs, &PayoutCompleted { mint: pad.mint, dust });
}

#[test]
fn a_refund_that_waits_beside_waiting_tokens_is_claimed_apart() {
    // Two orders of 1 SOL share from 0; the first one's level, 1.8 SOL,
    // stops it 0.1 SOL short, so it has tokens and a refund.
    for refund_first in [true, false] {
        let (mut pad, wallets) = launched(&[(SOL, 2 * SOL - SOL / 5), (SOL, NO_LIMIT)]);
        let taken = wallets[0].insecure_clone();
        let (tokens, refund) = owed(&pad, &taken);
        assert!(tokens > 0 && refund > 0);
        // The wallet isn't plain, and its token account has a delegate: both
        // wait.
        let (account, _) = spoil(&mut pad, &taken, NotClean::Delegate);
        make_not_plain(&mut pad.env, &taken, NotPlain::WithData);
        let other = associated_account(&mut pad, &wallets[1].pubkey());
        let sender = stranger(&mut pad);
        let threes = [pair(&pad, &taken.pubkey(), &account), pair(&pad, &wallets[1].pubkey(), &other)];
        let meta = ok(payout(&mut pad, &sender, &threes));
        logged(&meta.logs, &RefundWaiting { mint: pad.mint, depositor: taken.pubkey(), refund });
        logged(&meta.logs, &TokensWaiting { mint: pad.mint, depositor: taken.pubkey(), tokens });
        let ticket = pad.ticket(&taken.pubkey()).unwrap();
        assert_eq!((ticket.tokens_waiting(), ticket.amount), (Some(tokens), refund));

        ok(pad.env.send(&[revoke_ix(&account, &taken.pubkey())], &[&taken]));
        let claim_tokens = claim_tokens_ix(&pad, &taken.pubkey(), &account);
        let claim_refund = claim_refund_ix(&pad.env.payer.pubkey(), &pad.mint, &taken.pubkey());
        if refund_first {
            // The wallet is plain again (its data is gone).
            make_plain_again(&mut pad, &taken);
            let wallet_before = pad.env.balance(&taken.pubkey());
            let meta = ok(send_v1(&mut pad, &sender, &[claim_refund]));
            logged(&meta.logs, &RefundPaid { mint: pad.mint, depositor: taken.pubkey(), refund });
            assert_eq!(pad.env.balance(&taken.pubkey()), wallet_before + refund);
            // The tokens still wait: the ticket stays, its amount 0.
            let ticket = pad.ticket(&taken.pubkey()).unwrap();
            assert_eq!((ticket.tokens_waiting(), ticket.amount), (Some(tokens), 0));
            ok(send_v1(&mut pad, &sender, &[claim_tokens]));
            assert!(pad.ticket(&taken.pubkey()).is_none());
        } else {
            ok(send_v1(&mut pad, &sender, &[claim_tokens]));
            assert_eq!(pad.token_amount(&account), tokens);
            // The refund still waits, as a plain waiting refund now.
            let ticket = pad.ticket(&taken.pubkey()).unwrap();
            assert_eq!((ticket.seal, ticket.amount), (REFUND_WAITING, refund));
            fails_bench(send_v1(&mut pad, &sender, &[claim_refund.clone()]), 0, BenchError::WalletNotPlain);
            make_plain_again(&mut pad, &taken);
            ok(send_v1(&mut pad, &sender, &[claim_refund]));
            assert!(pad.ticket(&taken.pubkey()).is_none());
        }
        assert!(!pad.exists(&pad.dlmm_addresses().payout_vault));
    }
}

/// A wallet given data (`NotPlain::WithData`) back as a plain wallet with the
/// same lamports: only a test can do that.
fn make_plain_again(pad: &mut Launchpad, wallet: &Keypair) {
    let mut account = pad.env.svm.get_account(&wallet.pubkey()).unwrap();
    account.data = vec![];
    account.owner = SYSTEM_PROGRAM_ID;
    pad.env.svm.set_account(wallet.pubkey(), account).unwrap();
}

#[test]
fn claim_tokens_refuses_what_it_must() {
    let (mut pad, wallets) = Launchpad::live(&[SOL, SOL / 2]);
    let depositor = &wallets[0];
    let (account, _) = spoil(&mut pad, depositor, NotClean::Delegate);
    let sender = stranger(&mut pad);

    // A ticket with nothing waiting: before the payout, and once paid.
    let unpaid_account = associated_account(&mut pad, &wallets[1].pubkey());
    let claim = claim_tokens_ix(&pad, &wallets[1].pubkey(), &unpaid_account);
    fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::TokensNotWaiting);
    let threes = [pair(&pad, &depositor.pubkey(), &account)];
    ok(payout(&mut pad, &sender, &threes));
    ok(pad.env.send(&[revoke_ix(&account, &depositor.pubkey())], &[depositor]));

    // An account of another mint, though the depositor's and clean.
    let other_owner = Keypair::new();
    let (other_mint, result) = pad.env.create_token(&other_owner.pubkey(), 32);
    ok(result);
    let elsewhere = token_account_of(&mut pad, &other_mint.pubkey(), &depositor.pubkey());
    let claim = claim_tokens_ix(&pad, &depositor.pubkey(), &elsewhere);
    fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::DestinationNotClean);

    // Another token's state: the payout vault's authority must be this one.
    let mut claim = claim_tokens_ix(&pad, &depositor.pubkey(), &account);
    claim.accounts[2].pubkey = token_state_pda(&other_owner.pubkey());
    fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::WrongMint);

    // A payout vault that isn't this token's is refused by the accounts'
    // rules (the substitution test tries every account).
    let impostor = token_account(&mut pad, &depositor.pubkey());
    let mut claim = claim_tokens_ix(&pad, &depositor.pubkey(), &account);
    claim.accounts[4].pubkey = impostor;
    fails_with(send_v1(&mut pad, &sender, &[claim]), 0, anchor_code(ErrorCode::ConstraintSeeds));

    // Bench's payer gets the rents: any other address is refused.
    let mut claim = claim_tokens_ix(&pad, &depositor.pubkey(), &account);
    claim.accounts[1].pubkey = sender.pubkey();
    fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::NotBenchPayer);

    // The right one still works.
    let claim = claim_tokens_ix(&pad, &depositor.pubkey(), &account);
    ok(send_v1(&mut pad, &sender, &[claim]));
    assert!(pad.ticket(&depositor.pubkey()).is_none());
}

// ------------------------------------------------------------------ the wallet itself

/// SPL Token's `InitializeMultisig2` (tag 19): `account` becomes a multisig of
/// `signers`, `m` of them needed.
fn initialize_multisig2_ix(account: &Pubkey, signers: &[Pubkey], m: u8) -> Instruction {
    let mut accounts = vec![AccountMeta::new(*account, false)];
    accounts.extend(signers.iter().map(|signer| AccountMeta::new_readonly(*signer, false)));
    Instruction { program_id: TOKEN_PROGRAM_ID, accounts, data: vec![19, m] }
}

/// SPL Token's `Transfer` signed by the signers of the multisig that is `from`'s
/// holder.
fn multisig_transfer_ix(from: &Pubkey, to: &Pubkey, multisig: &Pubkey, signer: &Pubkey, amount: u64) -> Instruction {
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*from, false),
            AccountMeta::new(*to, false),
            AccountMeta::new_readonly(*multisig, false),
            AccountMeta::new_readonly(*signer, true),
        ],
        data: [[3u8].as_slice(), &amount.to_le_bytes()].concat(),
    }
}

fn set_token_amount(pad: &mut Launchpad, address: &Pubkey, amount: u64) {
    let mut account = pad.env.svm.get_account(address).unwrap();
    account.data[64..72].copy_from_slice(&amount.to_le_bytes());
    pad.env.svm.set_account(*address, account).unwrap();
}

/// The second review's independent check (2026-11-27): SPL Token lets the
/// signers of a multisig act for a holder that is a Token-program account of
/// a multisig's size (355 bytes). With three instructions its own key signs,
/// a copied session makes the wallet itself one; every token account the
/// wallet holds then moves at the multisig signers' word, and none of them
/// shows a delegate or a close authority. A wallet handed to another program
/// could be made one later without its key. So the tokens wait while the
/// wallet isn't the System Program's, and no claim pays them, also signed.
#[test]
fn a_wallet_made_a_token_multisig_or_handed_to_a_program_gets_nothing() {
    for multisig in [true, false] {
        let (mut pad, wallets) = Launchpad::live(&[SOL]);
        let depositor = wallets[0].insecure_clone();
        let tokens = owed_tokens_of(&pad, &depositor);
        // A clean associated account, opened while the wallet was plain.
        let account = associated_account(&mut pad, &depositor.pubkey());
        let thief = stranger(&mut pad);
        if multisig {
            pad.env.send_lamports(&depositor.pubkey(), pad.env.rent_exempt(355));
            let ixs = [
                allocate_ix(&depositor.pubkey(), 355),
                assign_ix(&depositor.pubkey(), &TOKEN_PROGRAM_ID),
                initialize_multisig2_ix(&depositor.pubkey(), &[thief.pubkey()], 1),
            ];
            ok(pad.env.send(&ixs, &[&depositor]));
            // The premise: the thief alone now moves what the wallet's
            // accounts hold.
            set_token_amount(&mut pad, &account, 5);
            let mine = token_account(&mut pad, &thief.pubkey());
            let take = multisig_transfer_ix(&account, &mine, &depositor.pubkey(), &thief.pubkey(), 5);
            ok(pad.env.send(&[take], &[&thief]));
            assert_eq!(pad.token_amount(&mine), 5);
        } else {
            make_not_plain(&mut pad.env, &depositor, NotPlain::HandedAway);
        }

        let sender = stranger(&mut pad);
        let threes = [pair(&pad, &depositor.pubkey(), &account)];
        let meta = ok(payout(&mut pad, &sender, &threes));
        logged(&meta.logs, &TokensWaiting { mint: pad.mint, depositor: depositor.pubkey(), tokens });
        assert_eq!(pad.token_amount(&account), 0, "multisig {multisig}");
        assert_eq!(waiting(&pad, &depositor), Some(tokens));

        // No claim pays them while the wallet stays so: not into the clean
        // associated account, and not with the wallet's own signature.
        let claim = claim_tokens_ix(&pad, &depositor.pubkey(), &account);
        fails_bench(send_v1(&mut pad, &sender, &[claim]), 0, BenchError::WalletNotSystemOwned);
        let signed = claim_tokens_signed_ix(&pad, &depositor.pubkey(), &account);
        fails_bench(pad.env.send(&[signed], &[&depositor]), 0, BenchError::WalletNotSystemOwned);
        assert_eq!(waiting(&pad, &depositor), Some(tokens));
    }
}

/// A ticket whose tokens and refund both wait, named again while others are
/// unpaid: skipped, nothing moves, nothing is counted twice. Without the skip
/// it would be paid again, from other depositors' tokens and from the fill
/// book's refunds.
#[test]
fn a_ticket_whose_tokens_and_refund_wait_is_skipped_by_a_later_payout() {
    let (mut pad, wallets) = launched(&[(SOL, 2 * SOL - SOL / 5), (SOL, NO_LIMIT)]);
    let taken = wallets[0].insecure_clone();
    let (tokens, refund) = owed(&pad, &taken);
    let (account, _) = spoil(&mut pad, &taken, NotClean::Delegate);
    make_not_plain(&mut pad.env, &taken, NotPlain::WithData);
    let sender = stranger(&mut pad);
    let threes = [pair(&pad, &taken.pubkey(), &account)];
    ok(payout(&mut pad, &sender, &threes));
    let ticket = pad.ticket(&taken.pubkey()).unwrap();
    assert_eq!((ticket.tokens_waiting(), ticket.amount), (Some(tokens), refund));
    let record = pad.record().unwrap();
    assert_eq!((record.unpaid_tickets, record.parked_tokens), (1, tokens));
    let vault = pad.dlmm_addresses().payout_vault;
    let before = (pad.token_amount(&vault), pad.env.balance(&pad.fill_book_address()), pad.env.balance(&threes[0].0));

    // Named again, alone and beside the unpaid ticket's account named wrong.
    ok(payout(&mut pad, &sender, &threes));
    let record = pad.record().unwrap();
    assert_eq!((record.unpaid_tickets, record.parked_tokens), (1, tokens));
    let after = (pad.token_amount(&vault), pad.env.balance(&pad.fill_book_address()), pad.env.balance(&threes[0].0));
    assert_eq!(after, before);
    let ticket = pad.ticket(&taken.pubkey()).unwrap();
    assert_eq!((ticket.tokens_waiting(), ticket.amount), (Some(tokens), refund));
}

/// A token vault that isn't whole is refused at the payout's and the claim's
/// entry too (no instruction leads there; the first review's H012).
#[test]
fn a_spoiled_token_vault_is_refused_by_the_payout_and_the_claim() {
    let (mut pad, wallets) = Launchpad::live(&[SOL, SOL / 2]);
    let (account, _) = spoil(&mut pad, &wallets[0], NotClean::Delegate);
    let sender = stranger(&mut pad);
    let threes = [pair(&pad, &wallets[0].pubkey(), &account)];
    ok(payout(&mut pad, &sender, &threes));
    ok(pad.env.send(&[revoke_ix(&account, &wallets[0].pubkey())], &[&wallets[0]]));
    let vault = token_vault_pda(&pad.mint);
    let whole = pad.env.svm.get_account(&vault).unwrap();
    let mut spoiled = whole.clone();
    spoiled.data[72] = 1;
    pad.env.svm.set_account(vault, spoiled).unwrap();
    let claim = claim_tokens_ix(&pad, &wallets[0].pubkey(), &account);
    fails_bench(send_v1(&mut pad, &sender, &[claim.clone()]), 0, BenchError::VaultNotIntact);
    let other = associated_account(&mut pad, &wallets[1].pubkey());
    let threes = [pair(&pad, &wallets[1].pubkey(), &other)];
    fails_bench(payout(&mut pad, &sender, &threes), 0, BenchError::VaultNotIntact);
    pad.env.svm.set_account(vault, whole).unwrap();
    ok(send_v1(&mut pad, &sender, &[claim]));
}
