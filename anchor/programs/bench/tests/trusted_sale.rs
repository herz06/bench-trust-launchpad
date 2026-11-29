//! The trusted sale: connections deposit SOL into an open trusted sale with a
//! Bench approval checked on-chain, and take it all back while it's open
//! (`docs/creator-withdrawal-model.md`, Connections and Presale and launch;
//! `docs/connections-and-approvals.md`, Approval flow).
//!
//! Approvals are built and signed here independently of the program (the
//! message in `common::approval_preimage`, the Ed25519 instruction in
//! `common::ed25519_data`), so the tests check the program against the format.

mod common;

use anchor_lang::{AccountDeserialize, Event};
use bench::{
    ApprovalSignerSet, BenchError, Deposited, SalePhase, Ticket, TicketClosed, TokenState,
    Withdrawn,
};
use common::*;
use solana_sdk::{
    hash::Hash,
    instruction::Instruction,
    message::v1,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::Transaction,
};

/// The backend issues approvals about 10 minutes ahead.
const TEN_MINUTES: i64 = 600;

/// A token with its trusted sale open, and Bench's approval key set.
struct Sale {
    env: Env,
    /// Bench's approval key.
    approver: Keypair,
    /// The token's owner.
    owner: Keypair,
    mint: Pubkey,
}

impl Sale {
    fn new() -> Self {
        let mut env = Env::tokens();
        let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
        let admin = env.admin.insecure_clone();
        ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
        let owner = Keypair::new();
        let (mint, result) = env.create_token(&owner.pubkey(), 31);
        ok(result);
        Self {
            env,
            approver,
            owner,
            mint: mint.pubkey(),
        }
    }

    /// A connection's wallet, funded.
    fn wallet(&mut self) -> Keypair {
        let wallet = Keypair::new();
        self.env.svm.airdrop(&wallet.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
        wallet
    }

    fn bench_payer(&self) -> Pubkey {
        self.env.payer.pubkey()
    }

    /// Bench's approval for `wallet` and this token, expiring at `expires_at`.
    fn approval(&self, wallet: &Pubkey, expires_at: i64) -> Instruction {
        signed_ed25519_ix(&self.approver, &approval_preimage(&PROGRAM_ID, wallet, &self.mint, expires_at))
    }

    fn deposit_ix(&self, depositor: &Pubkey, amount: u64) -> Instruction {
        deposit_ix(&self.bench_payer(), depositor, &self.owner.pubkey(), &self.mint, amount)
    }

    fn withdraw_ix(&self, depositor: &Pubkey) -> Instruction {
        withdraw_ix(&self.bench_payer(), depositor, &self.owner.pubkey(), &self.mint)
    }

    /// A deposit as the backend builds it: a fresh approval (expiring
    /// `expires_in` from now) directly before `presale_deposit`, signed by the
    /// depositor and Bench's payer.
    fn deposit(&mut self, depositor: &Keypair, amount: u64, expires_in: i64) -> TxResult {
        let expires_at = self.env.now() + expires_in;
        self.deposit_at(depositor, amount, expires_at)
    }

    fn deposit_at(&mut self, depositor: &Keypair, amount: u64, expires_at: i64) -> TxResult {
        let ixs = [self.approval(&depositor.pubkey(), expires_at), self.deposit_ix(&depositor.pubkey(), amount)];
        self.env.send(&ixs, &[depositor])
    }

    fn withdraw(&mut self, depositor: &Keypair) -> TxResult {
        let ix = self.withdraw_ix(&depositor.pubkey());
        self.env.send(&[ix], &[depositor])
    }

    fn state(&self) -> TokenState {
        self.env.token_state(&self.owner.pubkey()).unwrap()
    }

    fn ticket(&self, depositor: &Pubkey) -> Option<Ticket> {
        let account = self.env.svm.get_account(&ticket_pda(&self.mint, depositor))?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(Ticket::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    fn vault(&self) -> u64 {
        self.env.balance(&sale_vault_pda(&self.mint))
    }
}

/// Standard base64 with padding, as the runtime logs event data.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[track_caller]
fn emitted(logs: &[String], event: &impl Event) {
    let line = format!("Program data: {}", base64(&event.data()));
    assert!(logs.contains(&line), "event missing; logs:\n{}", logs.join("\n"));
}

/// Size of `ixs` as a v1 transaction paid by `payer`, with compute-unit and
/// loaded-data limits set: the version byte, the message, one signature per signer.
fn v1_size(payer: &Pubkey, ixs: &[Instruction]) -> usize {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(200_000)
        .with_loaded_accounts_data_size_limit(1024 * 1024);
    let message = v1::Message::try_compile_with_config(payer, ixs, Hash::default(), config).unwrap();
    1 + message.size() + 64 * usize::from(message.header.num_required_signatures)
}

/// A transaction whose fee payer is `payer` instead of Bench's payer.
fn send_paid_by(env: &mut Env, payer: &Keypair, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend_from_slice(signers);
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, env.svm.latest_blockhash());
    let result = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    result
}

// ------------------------------------------------------------------ deposits

#[test]
fn a_deposit_opens_a_ticket_and_moves_the_sol() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let vault_before = sale.vault();
    let alice_before = sale.env.balance(&alice.pubkey());
    let payer_before = sale.env.balance(&sale.bench_payer());
    assert_eq!(vault_before, sale.env.rent_exempt(0), "the vault holds only its rent");

    let amount = LAMPORTS_PER_SOL / 2;
    let expires_at = sale.env.now() + TEN_MINUTES;
    let ixs = [sale.approval(&alice.pubkey(), expires_at), sale.deposit_ix(&alice.pubkey(), amount)];
    let size = v1_size(&sale.bench_payer(), &ixs);
    let meta = ok(sale.env.send(&ixs, &[&alice]));

    // The ticket: Alice's, this token's, her deposit and the approval used.
    let ticket = sale.ticket(&alice.pubkey()).expect("ticket");
    assert_eq!(ticket.depositor, alice.pubkey());
    assert_eq!(ticket.mint, sale.mint);
    assert_eq!(ticket.amount, amount);
    assert_eq!(ticket.last_approval_expires_at, expires_at);
    assert_eq!(
        ticket.bump,
        Pubkey::find_program_address(&[b"ticket", sale.mint.as_ref(), alice.pubkey().as_ref()], &PROGRAM_ID).1
    );
    // The order's seal, from the approval: no limit, with Alice's secret.
    assert_eq!(ticket.seal, common::fill::seal(&sale.mint, &alice.pubkey(), common::fill::NO_LIMIT, &common::fill::secret_of(&alice.pubkey())));
    let ticket_account = sale.env.svm.get_account(&ticket_pda(&sale.mint, &alice.pubkey())).unwrap();
    assert_eq!(ticket_account.data.len(), 121);

    // The SOL: from Alice to the vault; Bench's payer paid the fee and the rent.
    assert_eq!(sale.vault(), vault_before + amount);
    assert_eq!(sale.env.balance(&alice.pubkey()), alice_before - amount);
    let ticket_rent = sale.env.rent_exempt(121);
    let fee = payer_before - sale.env.balance(&sale.bench_payer()) - ticket_rent;
    let state = sale.state();
    assert_eq!(state.presale_total, amount);
    assert_eq!(state.depositors, 1);
    assert_eq!(state.phase, SalePhase::Open);
    emitted(
        &meta.logs,
        &Deposited {
            mint: sale.mint,
            depositor: alice.pubkey(),
            amount,
            ticket_amount: amount,
            presale_total: amount,
        },
    );

    assert!(size <= 1_232, "v1 transaction of {size} bytes");
    println!(
        "presale_deposit: {} CU, v1 transaction {size} bytes with its Ed25519 approval (2 signatures + 1 verified signature); \
         Bench's payer paid {fee} lamports of fees and {ticket_rent} of ticket rent (LiteSVM's rent)",
        meta.compute_units_consumed
    );
}

#[test]
fn more_deposits_add_up_with_fresh_approvals() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let bob = sale.wallet();
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    sale.env.advance(1);
    ok(sale.deposit(&alice, 2 * MIN_DEPOSIT, TEN_MINUTES));
    ok(sale.deposit(&bob, 3 * MIN_DEPOSIT, TEN_MINUTES));

    let a = sale.ticket(&alice.pubkey()).unwrap();
    assert_eq!(a.amount, LAMPORTS_PER_SOL + 2 * MIN_DEPOSIT);
    assert_eq!(a.last_approval_expires_at, sale.env.now() + TEN_MINUTES);
    assert_eq!(sale.ticket(&bob.pubkey()).unwrap().amount, 3 * MIN_DEPOSIT);
    let state = sale.state();
    assert_eq!(state.presale_total, LAMPORTS_PER_SOL + 5 * MIN_DEPOSIT);
    assert_eq!(state.depositors, 2);
    assert_eq!(sale.vault(), sale.env.rent_exempt(0) + state.presale_total);
}

#[test]
fn the_minimum_deposit_is_0_001_sol() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    fails_bench(sale.deposit(&alice, MIN_DEPOSIT - 1, TEN_MINUTES), 1, BenchError::DepositTooSmall);
    ok(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES));
    assert_eq!(sale.state().presale_total, MIN_DEPOSIT);
}

#[test]
fn the_owner_can_t_deposit_into_their_own_sale() {
    let mut sale = Sale::new();
    let owner = sale.owner.insecure_clone();
    sale.env.svm.airdrop(&owner.pubkey(), LAMPORTS_PER_SOL).unwrap();
    fails_bench(sale.deposit(&owner, MIN_DEPOSIT, TEN_MINUTES), 1, BenchError::OwnerCantDeposit);
    assert_eq!(sale.state().presale_total, 0);
}

// ------------------------------------------------------------------ withdrawals

#[test]
fn a_withdrawal_returns_everything_and_a_new_deposit_needs_no_wait() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let alice_start = sale.env.balance(&alice.pubkey());
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    sale.env.advance(1);
    ok(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES));
    let last = sale.ticket(&alice.pubkey()).unwrap().last_approval_expires_at;

    // Her whole deposit back at once; her last approval is still valid, so
    // the ticket stays (empty) and remembers it.
    let payer_before = sale.env.balance(&sale.bench_payer());
    let meta = ok(sale.withdraw(&alice));
    assert_eq!(sale.env.balance(&alice.pubkey()), alice_start, "Alice paid no fees");
    let ticket = sale.ticket(&alice.pubkey()).expect("the ticket stays while its approval is valid");
    assert_eq!(ticket.amount, 0);
    assert_eq!(ticket.last_approval_expires_at, last);
    let state = sale.state();
    assert_eq!(state.presale_total, 0);
    assert_eq!(state.depositors, 0);
    assert_eq!(sale.vault(), sale.env.rent_exempt(0), "the vault keeps its rent");
    emitted(
        &meta.logs,
        &Withdrawn {
            mint: sale.mint,
            depositor: alice.pubkey(),
            amount: LAMPORTS_PER_SOL + MIN_DEPOSIT,
            presale_total: 0,
            ticket_closed: false,
        },
    );
    let withdraw_fee = payer_before - sale.env.balance(&sale.bench_payer());

    // She changes her mind again, in the same second: a fresh approval
    // (expiring later than the last) works right away, on the same ticket.
    ok(sale.deposit_at(&alice, 2 * MIN_DEPOSIT, last + 1));
    let ticket = sale.ticket(&alice.pubkey()).unwrap();
    assert_eq!(ticket.amount, 2 * MIN_DEPOSIT);
    assert_eq!(ticket.last_approval_expires_at, last + 1);
    assert_eq!(sale.state().presale_total, 2 * MIN_DEPOSIT);
    assert_eq!(sale.state().depositors, 1);

    // And out again, and in again.
    ok(sale.withdraw(&alice));
    ok(sale.deposit_at(&alice, 3 * MIN_DEPOSIT, last + 2));
    assert_eq!(sale.state().presale_total, 3 * MIN_DEPOSIT);

    let size = v1_size(&sale.bench_payer(), &[sale.withdraw_ix(&alice.pubkey())]);
    println!(
        "presale_withdraw: {} CU, v1 transaction {size} bytes (2 signatures); Bench's payer paid {withdraw_fee} lamports",
        meta.compute_units_consumed
    );
}

#[test]
fn a_withdrawal_after_the_last_approval_expired_closes_the_ticket() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    sale.env.advance(TEN_MINUTES + 1);

    let payer_before = sale.env.balance(&sale.bench_payer());
    let meta = ok(sale.withdraw(&alice));
    assert!(sale.ticket(&alice.pubkey()).is_none(), "the ticket closed");
    let ticket_account = sale.env.svm.get_account(&ticket_pda(&sale.mint, &alice.pubkey()));
    assert!(ticket_account.map_or(true, |a| a.lamports == 0), "no lamports left in it");
    // Bench's payer got the rent back, less this transaction's fee.
    let rent = sale.env.rent_exempt(121);
    let payer_after = sale.env.balance(&sale.bench_payer());
    assert!(payer_after > payer_before, "the rent came back");
    assert_eq!(payer_after - payer_before, rent - 10_000, "rent back, less two signatures' fee");
    emitted(
        &meta.logs,
        &Withdrawn {
            mint: sale.mint,
            depositor: alice.pubkey(),
            amount: LAMPORTS_PER_SOL,
            presale_total: 0,
            ticket_closed: true,
        },
    );

    // A later deposit opens a new ticket, Bench's payer paying the rent again.
    ok(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES));
    assert_eq!(sale.ticket(&alice.pubkey()).unwrap().amount, MIN_DEPOSIT);
}

#[test]
fn close_ticket_refunds_bench_s_payer_once_the_approval_expired() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    let ticket = ticket_pda(&sale.mint, &alice.pubkey());
    let close = close_ticket_ix(&sale.bench_payer(), &ticket);
    let stranger = sale.wallet();

    // Not while it holds a deposit.
    fails_bench(
        send_paid_by(&mut sale.env, &stranger, &[close.clone()], &[]),
        0,
        BenchError::TicketNotEmpty,
    );
    ok(sale.withdraw(&alice));
    // Not while its last approval is valid: it could be used again.
    fails_bench(
        send_paid_by(&mut sale.env, &stranger, &[close.clone()], &[]),
        0,
        BenchError::TicketApprovalLive,
    );

    sale.env.advance(TEN_MINUTES + 1);
    // Anyone may send it; the rent goes to Bench's payer, nowhere else.
    let elsewhere = close_ticket_ix(&stranger.pubkey(), &ticket);
    fails_bench(send_paid_by(&mut sale.env, &stranger, &[elsewhere], &[]), 0, BenchError::NotBenchPayer);
    let payer_before = sale.env.balance(&sale.bench_payer());
    let meta = ok(send_paid_by(&mut sale.env, &stranger, &[close], &[]));
    assert!(sale.ticket(&alice.pubkey()).is_none());
    assert_eq!(sale.env.balance(&sale.bench_payer()), payer_before + sale.env.rent_exempt(121));
    emitted(
        &meta.logs,
        &TicketClosed {
            mint: sale.mint,
            depositor: alice.pubkey(),
        },
    );
    let size = v1_size(&stranger.pubkey(), &[close_ticket_ix(&sale.bench_payer(), &ticket)]);
    println!("close_ticket: {} CU, v1 transaction {size} bytes", meta.compute_units_consumed);
}

#[test]
fn only_the_depositor_withdraws_their_ticket() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let mallory = sale.wallet();
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));

    // Mallory names Alice's ticket: its seeds don't match her wallet.
    let theft = with_account(
        sale.withdraw_ix(&mallory.pubkey()),
        &ticket_pda(&sale.mint, &mallory.pubkey()),
        &ticket_pda(&sale.mint, &alice.pubkey()),
    );
    fails_with(
        sale.env.send(&[theft], &[&mallory]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds),
    );
    // Mallory has no ticket of her own.
    fails_with(
        sale.withdraw(&mallory),
        0,
        anchor_code(anchor_lang::error::ErrorCode::AccountNotInitialized),
    );
    // Alice's deposit is untouched; an empty ticket has nothing to withdraw.
    assert_eq!(sale.ticket(&alice.pubkey()).unwrap().amount, LAMPORTS_PER_SOL);
    ok(sale.withdraw(&alice));
    fails_bench(sale.withdraw(&alice), 0, BenchError::EmptyTicket);
}

/// The audit's finding S003: a depositor whose wallet isn't plain any more
/// (handed to another program, given data, made a nonce account) can't
/// withdraw, since what's paid into it could be taken from it. The deposit
/// stays in the sale.
#[test]
fn a_wallet_that_isn_t_plain_can_t_withdraw() {
    for how in NOT_PLAIN {
        let mut sale = Sale::new();
        let alice = sale.wallet();
        ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
        make_not_plain(&mut sale.env, &alice, how);
        let wallet = sale.env.svm.get_account(&alice.pubkey()).unwrap();
        let vault = sale.env.balance(&sale_vault_pda(&sale.mint));
        fails_bench(sale.withdraw(&alice), 0, BenchError::WalletNotPlain);
        assert_eq!(sale.ticket(&alice.pubkey()).unwrap().amount, LAMPORTS_PER_SOL, "{how:?}");
        assert_eq!(sale.env.balance(&sale_vault_pda(&sale.mint)), vault, "{how:?}");
        assert_eq!(sale.env.svm.get_account(&alice.pubkey()).unwrap(), wallet, "{how:?}");
    }
}

// ------------------------------------------------------------------ approvals

#[test]
fn an_approval_works_only_once() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let expires_at = sale.env.now() + TEN_MINUTES;
    ok(sale.deposit_at(&alice, MIN_DEPOSIT, expires_at));
    // The same approval again (a new transaction: the blockhash expired).
    fails_bench(sale.deposit_at(&alice, MIN_DEPOSIT, expires_at), 1, BenchError::ApprovalAlreadyUsed);
    // An older one.
    fails_bench(sale.deposit_at(&alice, MIN_DEPOSIT, expires_at - 1), 1, BenchError::ApprovalAlreadyUsed);
    // Not even after taking the deposit back: the ticket remembers it.
    ok(sale.withdraw(&alice));
    fails_bench(sale.deposit_at(&alice, MIN_DEPOSIT, expires_at), 1, BenchError::ApprovalAlreadyUsed);
    // A newer one works.
    ok(sale.deposit_at(&alice, MIN_DEPOSIT, expires_at + 1));
    assert_eq!(sale.state().presale_total, MIN_DEPOSIT);
}

#[test]
fn approvals_are_current_and_short_lived() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let bob = sale.wallet();
    // Expired a second ago; valid for longer than the 900-second cap.
    fails_bench(sale.deposit(&alice, MIN_DEPOSIT, -1), 1, BenchError::DepositApprovalExpired);
    fails_bench(sale.deposit(&alice, MIN_DEPOSIT, 901), 1, BenchError::DepositApprovalTooLong);
    // Both edges of the window are accepted: exactly the cap, and expiring now.
    ok(sale.deposit(&alice, MIN_DEPOSIT, 900));
    ok(sale.deposit(&bob, MIN_DEPOSIT, 0));
    assert_eq!(sale.state().presale_total, 2 * MIN_DEPOSIT);
}

#[test]
fn the_approval_must_be_bench_s_for_this_wallet_and_token() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let bob = sale.wallet();
    let expires_at = sale.env.now() + TEN_MINUTES;
    let deposit = sale.deposit_ix(&alice.pubkey(), MIN_DEPOSIT);
    let message = |program: &Pubkey, wallet: &Pubkey, mint: &Pubkey| approval_preimage(program, wallet, mint, expires_at);

    // Signed with another key.
    let impostor = Keypair::new();
    let forged = signed_ed25519_ix(&impostor, &message(&PROGRAM_ID, &alice.pubkey(), &sale.mint));
    fails_bench(sale.env.send(&[forged, deposit.clone()], &[&alice]), 1, BenchError::WrongApprovalSigner);
    // Bob's approval, used by Alice.
    let bobs = sale.approval(&bob.pubkey(), expires_at);
    fails_bench(sale.env.send(&[bobs, deposit.clone()], &[&alice]), 1, BenchError::ApprovalNotForThisWallet);
    // An approval for another token.
    let other_mint = Keypair::new().pubkey();
    let other = signed_ed25519_ix(&sale.approver, &message(&PROGRAM_ID, &alice.pubkey(), &other_mint));
    fails_bench(sale.env.send(&[other, deposit.clone()], &[&alice]), 1, BenchError::ApprovalNotForThisToken);
    // For another program.
    let foreign = signed_ed25519_ix(&sale.approver, &message(&Keypair::new().pubkey(), &alice.pubkey(), &sale.mint));
    fails_bench(sale.env.send(&[foreign, deposit.clone()], &[&alice]), 1, BenchError::BadApprovalMessage);
    // Another domain.
    let mut wrong_domain = message(&PROGRAM_ID, &alice.pubkey(), &sale.mint);
    wrong_domain[0] ^= 1;
    let wrong_domain = signed_ed25519_ix(&sale.approver, &wrong_domain);
    fails_bench(sale.env.send(&[wrong_domain, deposit.clone()], &[&alice]), 1, BenchError::BadApprovalMessage);
    // One byte too long.
    let mut long = message(&PROGRAM_ID, &alice.pubkey(), &sale.mint);
    long.push(0);
    let long = signed_ed25519_ix(&sale.approver, &long);
    fails_bench(sale.env.send(&[long, deposit.clone()], &[&alice]), 1, BenchError::BadApprovalMessage);

    // Bench's own approval for Alice and this token works.
    let good = sale.approval(&alice.pubkey(), expires_at);
    ok(sale.env.send(&[good, deposit], &[&alice]));
}

#[test]
fn the_approval_sits_directly_before_and_verifies_one_signature_within_itself() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let expires_at = sale.env.now() + TEN_MINUTES;
    let deposit = sale.deposit_ix(&alice.pubkey(), MIN_DEPOSIT);
    let message = approval_preimage(&PROGRAM_ID, &alice.pubkey(), &sale.mint, expires_at);
    let signature: [u8; 64] = sale.approver.sign_message(&message).as_ref().try_into().unwrap();
    let key = sale.approver.pubkey().to_bytes();

    // No approval at all.
    fails_bench(sale.env.send(&[deposit.clone()], &[&alice]), 0, BenchError::MissingApproval);
    // An approval, but not directly before.
    let approval = sale.approval(&alice.pubkey(), expires_at);
    fails_bench(
        sale.env.send(&[approval.clone(), filler_ix(), deposit.clone()], &[&alice]),
        2,
        BenchError::MissingApproval,
    );
    // A passkey (secp256r1) check instead of an Ed25519 one.
    let passkey = SoftPasskey::from_seed("not-an-approval");
    let p256 = passkey.sign(&message);
    let secp = secp256r1_ix(secp256r1_data(&passkey.key(), &p256, &message, 1, 0xFFFF));
    fails_bench(sale.env.send(&[secp, deposit.clone()], &[&alice]), 1, BenchError::MissingApproval);
    // Two signatures (the same one twice): the precompile accepts it, the program doesn't.
    let twice = ed25519_ix(ed25519_data(&key, &signature, &message, 2, 0xFFFF));
    fails_bench(sale.env.send(&[twice, deposit.clone()], &[&alice]), 1, BenchError::BadApprovalSignature);
    // Offsets naming instruction 0 (itself, by index) instead of 0xFFFF: the
    // precompile verifies the same bytes, but the program only reads data
    // that sits inside the instruction by 0xFFFF.
    let by_index = ed25519_ix(ed25519_data(&key, &signature, &message, 1, 0));
    fails_bench(sale.env.send(&[by_index, deposit.clone()], &[&alice]), 1, BenchError::BadApprovalSignature);
    // A tampered message fails in the precompile itself.
    let mut tampered = ed25519_data(&key, &signature, &message, 1, 0xFFFF);
    let last = tampered.len() - 1;
    tampered[last] ^= 1;
    fails_at(sale.env.send(&[ed25519_ix(tampered), deposit.clone()], &[&alice]), 0);

    ok(sale.env.send(&[approval, deposit], &[&alice]));
}

// ------------------------------------------------------------------ settings and signers

/// The approval key is never Bench's payer, the current one or one named and
/// not confirmed yet, nor this program's address or a published test key
/// (the verification round's R-H003-V1): the payer signs every transaction it
/// pays for, so an approval key it shared would make each approval its own.
#[test]
fn the_approval_signer_cannot_be_the_payer_this_program_or_a_published_key() {
    let mut env = Env::tokens();
    let admin = env.admin.insecure_clone();
    let named = Keypair::new().pubkey();
    ok(env.send(&[set_bench_payer_ix(&admin.pubkey(), &named)], &[&admin]));
    assert_eq!(env.global().pending_bench_payer, named);
    let before = env.global().approval_signer;
    for refused in [PROGRAM_ID, env.payer.pubkey(), named, bench::PUBLISHED_TEST_KEYS[0]] {
        fails_bench(
            env.send(&[set_approval_signer_ix(&admin.pubkey(), &refused)], &[&admin]),
            0,
            BenchError::InvalidApprovalSigner,
        );
    }
    assert_eq!(env.global().approval_signer, before);
    let other = Keypair::new().pubkey();
    ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &other)], &[&admin]));
    assert_eq!(env.global().approval_signer, other);
}

#[test]
fn deposits_need_the_approval_signer_set_and_follow_its_rotation() {
    // A Global without an approval signer (as from step 3) refuses deposits.
    let mut env = Env::tokens();
    let owner = Keypair::new();
    let (mint, result) = env.create_token(&owner.pubkey(), 7);
    ok(result);
    let mint = mint.pubkey();
    let alice = Keypair::new();
    env.svm.airdrop(&alice.pubkey(), LAMPORTS_PER_SOL).unwrap();
    let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
    let expires_at = env.now() + TEN_MINUTES;
    let approval = signed_ed25519_ix(&approver, &approval_preimage(&PROGRAM_ID, &alice.pubkey(), &mint, expires_at));
    let deposit = deposit_ix(&env.payer.pubkey(), &alice.pubkey(), &owner.pubkey(), &mint, MIN_DEPOSIT);
    fails_bench(
        env.send(&[approval.clone(), deposit.clone()], &[&alice]),
        1,
        BenchError::ApprovalSignerNotSet,
    );

    // Only the admin sets it, and never to the zero key.
    let admin = env.admin.insecure_clone();
    let stranger = Keypair::new();
    env.svm.airdrop(&stranger.pubkey(), LAMPORTS_PER_SOL).unwrap();
    fails_bench(
        env.send(&[set_approval_signer_ix(&stranger.pubkey(), &approver.pubkey())], &[&stranger]),
        0,
        BenchError::NotAdmin,
    );
    fails_bench(
        env.send(&[set_approval_signer_ix(&admin.pubkey(), &Pubkey::default())], &[&admin]),
        0,
        BenchError::InvalidApprovalSigner,
    );
    let meta = ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
    emitted(
        &meta.logs,
        &ApprovalSignerSet {
            approval_signer: approver.pubkey(),
        },
    );
    let global = env.global();
    assert_eq!(global.approval_signer, approver.pubkey());
    assert!(global.has_approval_signer());
    assert_eq!(global.bench_payer, env.payer.pubkey(), "the other settings are untouched");
    assert!(!global.has_pending_bench_payer());
    assert!(!global.has_pending_admin());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);
    ok(env.send(&[approval, deposit.clone()], &[&alice]));

    // After a rotation, the old key's approvals stop working.
    let next = Keypair::new();
    ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &next.pubkey())], &[&admin]));
    let old = signed_ed25519_ix(&approver, &approval_preimage(&PROGRAM_ID, &alice.pubkey(), &mint, expires_at + 1));
    fails_bench(env.send(&[old, deposit.clone()], &[&alice]), 1, BenchError::WrongApprovalSigner);
    let new = signed_ed25519_ix(&next, &approval_preimage(&PROGRAM_ID, &alice.pubkey(), &mint, expires_at + 2));
    ok(env.send(&[new, deposit], &[&alice]));
}

#[test]
fn bench_s_payer_must_sign_deposits_but_cant_block_withdrawals() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let other = sale.wallet();
    let expires_at = sale.env.now() + TEN_MINUTES;

    // Another wallet in Bench's payer's place.
    let approval = sale.approval(&alice.pubkey(), expires_at);
    let deposit = deposit_ix(&other.pubkey(), &alice.pubkey(), &sale.owner.pubkey(), &sale.mint, MIN_DEPOSIT);
    fails_bench(
        send_paid_by(&mut sale.env, &other, &[approval.clone(), deposit], &[&alice]),
        1,
        BenchError::NotBenchPayer,
    );
    // Bench's payer named, but not signing (another wallet pays the fee).
    let unsigned_deposit = unsigned(sale.deposit_ix(&alice.pubkey(), MIN_DEPOSIT), &sale.bench_payer());
    fails_with(
        send_paid_by(&mut sale.env, &other, &[approval.clone(), unsigned_deposit], &[&alice]),
        1,
        anchor_code(anchor_lang::error::ErrorCode::AccountNotSigner),
    );

    ok(sale.deposit_at(&alice, MIN_DEPOSIT, expires_at));
    // The ticket's rent can only go back to Bench's payer.
    let withdraw = withdraw_ix(&other.pubkey(), &alice.pubkey(), &sale.owner.pubkey(), &sale.mint);
    fails_bench(send_paid_by(&mut sale.env, &other, &[withdraw], &[&alice]), 0, BenchError::NotBenchPayer);
    // The depositor must sign.
    let not_alice = unsigned(sale.withdraw_ix(&alice.pubkey()), &alice.pubkey());
    fails_with(
        sale.env.send(&[not_alice], &[]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::AccountNotSigner),
    );
    // But Bench's payer needn't: without Bench, the depositor sends the
    // withdrawal and pays the fee. The deposit comes back in full, and Bench's
    // payer pays nothing (the ticket stays, its approval still live).
    let withdraw = sale.withdraw_ix(&alice.pubkey());
    assert!(
        withdraw.accounts.iter().all(|meta| meta.pubkey != sale.bench_payer() || !meta.is_signer),
        "presale_withdraw doesn't ask for Bench's payer's signature"
    );
    let payer_before = sale.env.balance(&sale.bench_payer());
    let alice_before = sale.env.balance(&alice.pubkey());
    ok(send_paid_by(&mut sale.env, &alice, &[withdraw], &[]));
    assert_eq!(sale.env.balance(&sale.bench_payer()), payer_before);
    assert_eq!(sale.env.balance(&alice.pubkey()), alice_before + MIN_DEPOSIT - 5_000);
    assert_eq!(sale.state().presale_total, 0);
}

// ------------------------------------------------------------------ blocking and upgrades

#[test]
fn sol_sent_to_the_vault_or_a_future_ticket_changes_nothing() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    let dust = 12_345;
    let vault = sale_vault_pda(&sale.mint);
    let ticket = ticket_pda(&sale.mint, &alice.pubkey());
    sale.env.send_lamports(&vault, dust);
    sale.env.send_lamports(&ticket, LAMPORTS_PER_SOL / 100);

    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    let state = sale.state();
    assert_eq!(state.presale_total, LAMPORTS_PER_SOL, "only the deposit counts");
    assert_eq!(sale.ticket(&alice.pubkey()).unwrap().amount, LAMPORTS_PER_SOL);

    let alice_before = sale.env.balance(&alice.pubkey());
    ok(sale.withdraw(&alice));
    assert_eq!(sale.env.balance(&alice.pubkey()), alice_before + LAMPORTS_PER_SOL, "exactly her deposit");
    assert_eq!(sale.vault(), sale.env.rent_exempt(0) + dust, "the vault keeps its rent and the dust");
}

#[test]
fn a_token_state_from_step_3_reads_as_an_empty_sale() {
    let mut sale = Sale::new();
    // Step 3 wrote zeros where presale_total and depositors now sit (bytes
    // 88..100); make sure those bytes, and the rest of the reserved room, are
    // what a step-3 account holds, then use it.
    let address = token_state_pda(&sale.owner.pubkey());
    let mut account = sale.env.svm.get_account(&address).unwrap();
    assert_eq!(account.data.len(), 152);
    account.data[88..152].fill(0);
    sale.env.svm.set_account(address, account).unwrap();
    let state = sale.state();
    assert_eq!(state.presale_total, 0);
    assert_eq!(state.depositors, 0);
    assert_eq!(state.number, 31);

    let alice = sale.wallet();
    ok(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES));
    assert_eq!(sale.state().presale_total, MIN_DEPOSIT);
    assert_eq!(sale.state().depositors, 1);
}

#[test]
fn the_ticket_must_be_the_depositor_s_own_at_its_address() {
    // A ticket account at Alice's address that names someone else can't be
    // used (only possible by writing the account directly).
    let mut sale = Sale::new();
    let alice = sale.wallet();
    ok(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES));
    let address = ticket_pda(&sale.mint, &alice.pubkey());
    let mut account = sale.env.svm.get_account(&address).unwrap();
    account.data[8..40].copy_from_slice(Keypair::new().pubkey().as_ref());
    sale.env.svm.set_account(address, account).unwrap();
    sale.env.advance(1);
    fails_bench(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES), 1, BenchError::WrongTicket);
}

#[test]
fn the_ticket_must_name_this_sale_s_token() {
    // The same for a ticket at Alice's address that names another token
    // (its mint follows the depositor in the account).
    let mut sale = Sale::new();
    let alice = sale.wallet();
    ok(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES));
    let address = ticket_pda(&sale.mint, &alice.pubkey());
    let mut account = sale.env.svm.get_account(&address).unwrap();
    account.data[40..72].copy_from_slice(Keypair::new().pubkey().as_ref());
    sale.env.svm.set_account(address, account).unwrap();
    sale.env.advance(1);
    fails_bench(sale.deposit(&alice, MIN_DEPOSIT, TEN_MINUTES), 1, BenchError::WrongTicket);
}

// ------------------------------------------------------------------ Bench's payer can't block a withdrawal

#[test]
fn bench_s_payer_s_own_key_can_t_block_a_withdrawal() {
    let mut sale = Sale::new();
    let alice = sale.wallet();
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    sale.env.advance(TEN_MINUTES + 1);
    // Bench's payer hands its account to another program. Bench can't send
    // anything any more (a fee payer must be a wallet), so Alice sends her
    // withdrawal herself and pays her own fee.
    let payer = sale.env.payer.insecure_clone();
    let stranger = sale.wallet();
    assign_away(&mut sale.env, &stranger, &payer);
    let payer_before = sale.env.balance(&payer.pubkey());
    let alice_before = sale.env.balance(&alice.pubkey());
    let withdraw = sale.withdraw_ix(&alice.pubkey());
    let meta = ok(send_paid_by(&mut sale.env, &alice, &[withdraw], &[]));
    assert_eq!(sale.env.balance(&alice.pubkey()), alice_before + LAMPORTS_PER_SOL - 5_000, "her whole deposit");
    // The ticket closed, its rent going to the payer's account all the same.
    assert!(sale.ticket(&alice.pubkey()).is_none());
    assert_eq!(sale.env.balance(&payer.pubkey()), payer_before + sale.env.rent_exempt(121));
    emitted(
        &meta.logs,
        &Withdrawn {
            mint: sale.mint,
            depositor: alice.pubkey(),
            amount: LAMPORTS_PER_SOL,
            presale_total: 0,
            ticket_closed: true,
        },
    );
}

#[test]
fn the_admin_can_t_name_a_payer_that_would_block_withdrawals() {
    // A sysvar or a program is passed read-only by Solana, and a ticket can't
    // be closed into itself: as Bench's payer, any of them would stop every
    // withdrawal that closes a ticket. The admin can name them, but none can
    // confirm, so none takes over.
    let mut sale = Sale::new();
    let alice = sale.wallet();
    ok(sale.deposit(&alice, LAMPORTS_PER_SOL, TEN_MINUTES));
    sale.env.advance(TEN_MINUTES + 1);
    let admin = sale.env.admin.insecure_clone();
    let ticket = ticket_pda(&sale.mint, &alice.pubkey());
    for named in [RENT_SYSVAR_ID, MPL_ID, ticket] {
        ok(sale.env.send(&[set_bench_payer_ix(&admin.pubkey(), &named)], &[&admin]));
        assert_eq!(sale.env.global().pending_bench_payer, named);
        assert_eq!(sale.env.global().bench_payer, sale.bench_payer(), "still the payer that confirmed");
    }
    // Alice's withdrawal lands as ever, and the ticket's rent goes to Bench's payer.
    let payer_before = sale.env.balance(&sale.bench_payer());
    let alice_before = sale.env.balance(&alice.pubkey());
    let withdraw = sale.withdraw_ix(&alice.pubkey());
    ok(send_paid_by(&mut sale.env, &alice, &[withdraw], &[]));
    assert_eq!(sale.env.balance(&alice.pubkey()), alice_before + LAMPORTS_PER_SOL - 5_000, "her whole deposit");
    assert!(sale.ticket(&alice.pubkey()).is_none());
    assert_eq!(sale.env.balance(&sale.bench_payer()), payer_before + sale.env.rent_exempt(121));
}

#[test]
fn bench_s_payer_depositing_for_itself_is_just_a_deposit() {
    // The same wallet as depositor and as Bench's payer (an approval for
    // Bench's own wallet): one signature, its own SOL, nothing else moves.
    let mut sale = Sale::new();
    let payer = sale.env.payer.insecure_clone();
    let vault_before = sale.vault();
    let payer_before = sale.env.balance(&payer.pubkey());
    let expires_at = sale.env.now() + TEN_MINUTES;
    let ixs = [sale.approval(&payer.pubkey(), expires_at), sale.deposit_ix(&payer.pubkey(), MIN_DEPOSIT)];
    ok(sale.env.send(&ixs, &[]));
    let rent = sale.env.rent_exempt(121);
    assert_eq!(sale.ticket(&payer.pubkey()).unwrap().amount, MIN_DEPOSIT);
    assert_eq!(sale.vault(), vault_before + MIN_DEPOSIT);
    assert_eq!(sale.env.balance(&payer.pubkey()), payer_before - MIN_DEPOSIT - rent - 10_000);
    assert_eq!(sale.state().presale_total, MIN_DEPOSIT);

    // And it takes it back like anyone, the ticket's rent coming back to it.
    sale.env.advance(TEN_MINUTES + 1);
    let before = sale.env.balance(&payer.pubkey());
    ok(sale.env.send(&[sale.withdraw_ix(&payer.pubkey())], &[]));
    assert_eq!(sale.env.balance(&payer.pubkey()), before + MIN_DEPOSIT + rent - 5_000);
    assert!(sale.ticket(&payer.pubkey()).is_none());
    assert_eq!(sale.vault(), vault_before);
}
