//! The pull (`docs/creator-withdrawal-model.md`, Requirements 2, Pull and
//! restart 1–4, Pull without warning 1 and 4), against the real DAMM v2
//! program: the passkey check, the fee claim and its split, the removal, the
//! price drop, the restart and the payout, in one instruction.

mod common;

use bench::{BenchError, ClientData, Pulled};
use common::launchpad::*;
use common::pulls::*;
use common::*;
use solana_sdk::signature::{Keypair, Signer};

/// A launched token with a treasury set, as on a live deployment.
fn live(deposits: &[u64]) -> Launchpad {
    let (mut pad, _) = Launchpad::damm_live(deposits);
    pad.set_treasury();
    pad
}

/// Fee, in lamports, of the pull's transaction: Bench's payer, the owner and
/// the passkey check each count as a signature.
const PULL_FEE: u64 = 15_000;

// ------------------------------------------------------------------ the pull

#[test]
fn a_pull_pays_the_owner_everything_and_restarts_the_position() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let a = pad.addresses();
    let owner = pad.owner.pubkey();
    let before = pad.pool();
    let position_before = pad.position();
    let pool_sol_before = pad.token_amount(&a.damm_token_b_vault);
    let sale_vault_before = pad.env.balance(&sale_vault_pda(&pad.mint));
    let counter_before = pad.env.pull_keys(&owner).unwrap().counter;
    assert!(before.sqrt_price > before.sqrt_min_price);

    let pulled = pad.pull();
    println!(
        "withdraw_all: {} compute units, instruction trace {} of 64",
        pulled.meta.compute_units_consumed, pulled.trace
    );

    // The price is exactly the pool's minimum again, and the position holds
    // the unsold tokens: the anchor is still locked, the rest is unlocked.
    let pool = pad.pool();
    let position = pad.position();
    assert_eq!(pool.sqrt_price, pool.sqrt_min_price);
    assert_eq!(position.permanent_locked_liquidity, position_before.permanent_locked_liquidity);
    assert!(position.unlocked_liquidity > 0);
    assert_eq!(pool.liquidity, position.unlocked_liquidity + position.permanent_locked_liquidity);

    // The pool's SOL vault holds only what isn't the position's: Meteora's
    // protocol fees, and the fee the price drop itself just paid (on the
    // anchor's few lamports), which the next claim collects. No tokens are
    // left in Bench's vault beyond rounding dust.
    let pool_sol = pad.token_amount(&a.damm_token_b_vault);
    assert!(
        pool_sol - pool.protocol_b_fee < DROP_FEE_DUST,
        "{} lamports left in the pool beyond the protocol fee",
        pool_sol - pool.protocol_b_fee
    );
    let kept = pad.token_amount(&token_vault_pda(&pad.mint));
    assert!(kept <= SUPPLY_DUST_UNITS);
    // The restart keeps a few base units back, so a change in how DAMM v2
    // rounds can't make it ask for more than the vault holds (step 10, part 6).
    assert!(kept >= bench::RESTART_MARGIN, "{kept} base units kept back");

    // The owner got what the pool held, apart from DAMM v2's protocol fee
    // (which stays in the pool's vault for Meteora) and Bench's half of the fees.
    let record = pad.record().unwrap();
    assert!(!record.restart_pending);
    assert_eq!(record.pulls, 1);
    assert_eq!(record.last_pull_at, pad.env.now());
    let event = pulled_event(&pulled.meta.logs);
    assert_eq!(event.paid, pulled.owner_gained);
    assert_eq!(event.kept, 0);
    assert_eq!(event.bench_fees, pulled.bench_gained);
    assert_eq!(event.bench_fees, event.fees_claimed / 2);
    assert!(event.tokens_sold > 0);
    assert_eq!(event.restart_liquidity, position.unlocked_liquidity);
    assert!(!event.restart_pending);
    assert!(pulled.owner_gained > 0);
    assert!(
        pulled.owner_gained + pulled.bench_gained <= pool_sol_before + (sale_vault_before - pad.env.rent_exempt(0)),
        "more paid out than there was"
    );

    // The SOL vault is back at its rent minimum, the wrapped-SOL account is
    // gone, and Bench's payer paid the fee only.
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), pad.env.rent_exempt(0));
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    assert_eq!(pulled.payer_spent, PULL_FEE);

    // The approval is used up.
    assert_eq!(pad.env.pull_keys(&owner).unwrap().counter, counter_before + 1);
}

/// The event the pull logged.
fn pulled_event(logs: &[String]) -> Pulled {
    use anchor_lang::{AnchorDeserialize, Discriminator};
    for log in logs {
        if let Some(encoded) = log.strip_prefix("Program data: ") {
            let bytes = base64_decode(encoded);
            if bytes.starts_with(Pulled::DISCRIMINATOR) {
                return Pulled::deserialize(&mut &bytes[Pulled::DISCRIMINATOR.len()..]).unwrap();
            }
        }
    }
    panic!("no Pulled event; logs:\n{}", logs.join("\n"));
}

fn base64_decode(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in text.bytes().filter(|b| *b != b'=') {
        let value = ALPHABET.iter().position(|a| *a == byte).expect("base64") as u32;
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    out
}

/// The most the price drop's own fee can be in these tests: 1.5% of the SOL
/// the anchor (1e-4 of the position) holds.
const DROP_FEE_DUST: u64 = 2_000;
/// Rounding dust DAMM v2's liquidity math may leave in the vault.
const SUPPLY_DUST_UNITS: u64 = 1_000;

#[test]
fn a_pull_needs_the_owner_s_wallet_and_their_passkey() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);

    // Without the owner's signature the transaction isn't even valid; with
    // another wallet as "owner", the accounts don't belong together.
    let stranger = Keypair::new();
    let (check, approval) = pad.pull_approval(&Opts::default());
    let mut ix = pad.withdraw_all_ix(&pad.env.payer.pubkey(), approval);
    ix.accounts[1].pubkey = stranger.pubkey();
    fails_with(
        pad.env.send(&[check, ix], &[&stranger]),
        1,
        anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds),
    );

    // The wallet alone, with a passkey that isn't registered.
    let other = SoftPasskey::from_seed("someone else's passkey");
    let counter = pad.env.pull_keys(&pad.owner.pubkey()).unwrap().counter;
    let (check, approval) = pad.pull_approval_at(&other, &pad.mint, counter, &Opts::default());
    let owner = pad.owner.insecure_clone();
    let ix = pad.withdraw_all_ix(&pad.env.payer.pubkey(), approval);
    fails_bench(pad.env.send(&[check, ix], &[&owner]), 1, BenchError::UnknownPasskey);

    // No passkey check before it at all.
    let (_, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.withdraw_all_ix(&pad.env.payer.pubkey(), approval);
    fails_bench(pad.env.send(&[ix], &[&owner]), 0, BenchError::MissingPasskeySignature);

    assert_eq!(pad.record().unwrap().pulls, 0);
}

#[test]
fn an_approval_works_once_and_only_for_this_pull() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let owner = pad.owner.insecure_clone();
    let passkey = SoftPasskey::from_seed(OWNER_PASSKEY);
    let counter = pad.env.pull_keys(&owner.pubkey()).unwrap().counter;
    let payer = pad.env.payer.pubkey();

    // The next pull's approval, and one for another token.
    let (check, approval) = pad.pull_approval_at(&passkey, &pad.mint, counter + 1, &Opts::default());
    let ix = pad.withdraw_all_ix(&payer, approval);
    fails_bench(pad.env.send(&[check, ix], &[&owner]), 1, BenchError::WrongPasskeyChallenge);
    let other_mint = solana_sdk::pubkey::Pubkey::new_unique();
    let (check, approval) = pad.pull_approval_at(&passkey, &other_mint, counter, &Opts::default());
    let ix = pad.withdraw_all_ix(&payer, approval);
    fails_bench(pad.env.send(&[check, ix], &[&owner]), 1, BenchError::WrongPasskeyChallenge);

    // Expired, and valid for too long.
    fails_bench(pad.try_pull_with(&Opts { expires_in: -1, ..Opts::default() }), 1, BenchError::ApprovalExpired);
    fails_bench(pad.try_pull_with(&Opts { expires_in: 301, ..Opts::default() }), 1, BenchError::ApprovalTooLong);

    // Without user verification, from another site, or with a format code
    // that doesn't match what was signed.
    fails_bench(pad.try_pull_with(&Opts { flags: 0x01, ..Opts::default() }), 1, BenchError::PasskeyNotVerified);
    fails_bench(
        pad.try_pull_with(&Opts { origin: "https://evil.example".into(), ..Opts::default() }),
        1,
        BenchError::WrongPasskeyChallenge,
    );
    fails_bench(
        pad.try_pull_with(&Opts { client_data: Some(ClientData::ChromeExtra), ..Opts::default() }),
        1,
        BenchError::WrongPasskeyChallenge,
    );

    // Two signatures in the check, or a high S (the precompile's refusal).
    fails_bench(pad.try_pull_with(&Opts { count: 2, ..Opts::default() }), 1, BenchError::BadPasskeySignature);
    fails_at(pad.try_pull_with(&Opts { high_s: true, ..Opts::default() }), 0);

    // The check must sit directly before the pull.
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.withdraw_all_ix(&payer, approval);
    fails_bench(pad.env.send(&[check, filler_ix(), ix], &[&owner]), 2, BenchError::MissingPasskeySignature);

    // A good one lands; the same approval again doesn't.
    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.withdraw_all_ix(&payer, approval.clone());
    ok(pad.env.send(&[check.clone(), ix], &[&owner]));
    let ix = pad.withdraw_all_ix(&payer, approval);
    fails_bench(pad.env.send(&[check, ix], &[&owner]), 1, BenchError::WrongPasskeyChallenge);
    assert_eq!(pad.record().unwrap().pulls, 1);
}

#[test]
fn chrome_s_extra_member_is_accepted() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    ok(pad.try_pull_with(&Opts { extra: CHROME_EXTRA_MEMBER.into(), ..Opts::default() }));
    assert_eq!(pad.record().unwrap().pulls, 1);
}

#[test]
fn a_token_that_isn_t_live_can_t_be_pulled() {
    // Closed but not launched: there is no launch record, so the accounts
    // don't even load.
    let mut pad = Launchpad::damm_new();
    pad.deposit(LAMPORTS_PER_SOL);
    pad.close();
    fails_on_account(
        pad.try_pull(),
        1,
        anchor_lang::error::ErrorCode::AccountNotInitialized,
        "launch_record",
    );
}

// ------------------------------------------------------------------ cycles

#[test]
fn the_token_trades_on_after_a_pull_and_can_be_pulled_again() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let first = pad.pull();

    // A buyer lifts the price off the minimum again, at 1.5%.
    let buyer = pad.trader();
    let bought = pad.buy(&buyer, 2 * LAMPORTS_PER_SOL);
    assert!(bought > 0);
    assert!(pad.pool().sqrt_price > pad.pool().sqrt_min_price);

    // The second pull takes the buyer's SOL: all of it but the fees' shares.
    let second = pad.pull();
    let fee = 2 * LAMPORTS_PER_SOL * 15 / 1000;
    let event = pulled_event(&second.meta.logs);
    assert_eq!(event.pulls, 2);
    assert!(!event.restart_pending);
    // 80% of the fee is the position's (the anchor's share included); Bench
    // gets half of it.
    // The claim also collects the fee the first pull's price drop paid.
    let from_first_drop = event.fees_claimed - fee * 80 / 100;
    assert!(from_first_drop < DROP_FEE_DUST, "{from_first_drop}");
    assert_eq!(second.bench_gained, event.fees_claimed / 2);
    let expected = 2 * LAMPORTS_PER_SOL - fee + (event.fees_claimed - event.fees_claimed / 2);
    // The anchor's slice (1e-4) isn't removed but sold out by the price drop,
    // which pays the pool's 1.5% on it.
    let drop_fee = 2 * LAMPORTS_PER_SOL / 10_000 * 2 / 100;
    assert!(
        second.owner_gained <= expected && second.owner_gained + drop_fee >= expected,
        "owner got {} of {expected}",
        second.owner_gained
    );
    assert_eq!(pad.pool().sqrt_price, pad.pool().sqrt_min_price);
    assert!(first.owner_gained > 0);

    // The buyer keeps their tokens. At exactly the minimum price the pool
    // holds no SOL, so DAMM v2 refuses a sell (`PriceRangeViolation`) until
    // someone buys again. Then they sell against that buyer's SOL: as many
    // tokens as it bought, for next to nothing; an exact-in sell of more
    // than the pool can pay for is still refused.
    fails_with(pad.try_sell(&buyer, bought), 1, DAMM_PRICE_RANGE_VIOLATION);
    let next_buyer = pad.trader();
    let room = pad.buy(&next_buyer, LAMPORTS_PER_SOL / 100);
    fails_with(pad.try_sell(&buyer, bought), 1, DAMM_PRICE_RANGE_VIOLATION);
    let back = pad.sell(&buyer, room / 2);
    assert!(back > 0 && back <= LAMPORTS_PER_SOL / 100, "sold for {back}");
}

#[test]
fn a_pull_with_nothing_bought_since_the_restart_still_runs() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    pad.pull();
    let again = pad.pull();
    let event = pulled_event(&again.meta.logs);
    // All there is to take is the fee the first pull's price drop paid.
    assert!(event.fees_claimed > 0 && event.fees_claimed < DROP_FEE_DUST);
    assert_eq!(event.paid, event.fees_claimed - event.fees_claimed / 2);
    assert_eq!(event.kept, 0);
    assert_eq!(event.tokens_sold, 0);
    assert!(!event.restart_pending);
    assert_eq!(pad.pool().sqrt_price, pad.pool().sqrt_min_price);
    assert_eq!(pad.record().unwrap().pulls, 2);

    // A third pull finds no fees either (the second sold nothing): it claims
    // nothing, moves nothing, and still restarts.
    let third = pad.pull();
    let event = pulled_event(&third.meta.logs);
    assert_eq!(event.fees_claimed, 0);
    assert_eq!(event.paid + event.kept + event.bench_fees, 0);
    assert!(!event.restart_pending);
    assert_eq!(third.payer_spent, PULL_FEE);
    assert_eq!(pad.record().unwrap().pulls, 3);
    assert!(pad.position().unlocked_liquidity > 0);
}

// ------------------------------------------------------------------ sizes

/// From the smallest launch to a very large one, the pull lands on the
/// minimum price, restarts, and pays the owner the presale minus the fees'
/// other shares.
#[test]
fn every_size_of_launch_pulls_and_restarts() {
    for deposit in [MIN_DEPOSIT, LAMPORTS_PER_SOL / 10, 50 * LAMPORTS_PER_SOL, 10_000 * LAMPORTS_PER_SOL] {
        let mut pad = live(&[deposit]);
        let pulled = pad.pull();
        let event = pulled_event(&pulled.meta.logs);
        let pool = pad.pool();
        assert_eq!(pool.sqrt_price, pool.sqrt_min_price, "deposit {deposit}");
        assert!(!event.restart_pending, "deposit {deposit}");
        let kept = pad.token_amount(&token_vault_pda(&pad.mint));
        assert!(kept <= SUPPLY_DUST_UNITS, "deposit {deposit}");
        assert!(kept >= bench::RESTART_MARGIN, "deposit {deposit}: {kept} base units kept back");

        // The presale paid 1.5%: 20% of it is Meteora's, 40% Bench's, and the
        // owner gets the rest of the presale, less the price drop's own fee
        // on the anchor's slice (1e-4 of the position, at 1.5%).
        let fee = presale_fee(deposit);
        let lp_fee = fee - fee / 5;
        assert!(event.fees_claimed <= lp_fee && event.fees_claimed + 2 >= lp_fee, "deposit {deposit}: {}", event.fees_claimed);
        let expected = deposit - fee + (event.fees_claimed - event.bench_fees);
        let drop_fee = deposit / 10_000 * 2 / 100 + 10;
        let got = event.paid + event.kept;
        assert!(got <= expected && got + drop_fee >= expected, "deposit {deposit}: owner got {got} of {expected}");
        println!(
            "pull after a {deposit}-lamport launch: {} compute units, owner {got}, Bench {}",
            pulled.meta.compute_units_consumed, event.bench_fees
        );
    }
}

/// The pull stays far inside a transaction's limits.
#[test]
fn the_pull_fits_one_transaction_with_room_to_spare() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let (check, approval) = pad.pull_approval(&Opts { extra: CHROME_EXTRA_MEMBER.into(), ..Opts::default() });
    let ix = pad.withdraw_all_ix(&pad.env.payer.pubkey(), approval);
    let size = v1_size(&pad.env.payer.pubkey(), &[check, ix]);
    let pulled = pad.pull();
    println!(
        "the pull: {size} bytes as a version 1 transaction, {} compute units, trace {} of 64",
        pulled.meta.compute_units_consumed, pulled.trace
    );
    // A version 1 transaction holds 4,096 bytes and names every account
    // inline; the Jito tip adds a transfer and two accounts.
    assert!(size < 1_400, "{size} bytes");
    assert!(pulled.meta.compute_units_consumed < 250_000);
    assert!(pulled.trace <= 32, "trace {}", pulled.trace);
}

// ------------------------------------------------------------------ payments that can't be made

/// Solana refuses a payment that leaves a wallet below its rent minimum. An
/// owner whose wallet is empty still pulls: what the wallet can't take waits
/// in the token's SOL vault and goes out with the next pull.
#[test]
fn a_payout_an_empty_wallet_can_t_take_waits_for_the_next_pull() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    pad.pull();
    // The owner sends everything out of their wallet.
    let owner = pad.owner.pubkey();
    let mut wallet = pad.env.svm.get_account(&owner).unwrap();
    wallet.lamports = 0;
    pad.env.svm.set_account(owner, wallet).unwrap();
    let rent = pad.env.rent_exempt(0);

    // All this pull brings is the fee of the first one's price drop.
    let small = pad.pull();
    let event = pulled_event(&small.meta.logs);
    assert_eq!(event.paid, 0);
    assert!(event.kept > 0 && event.kept < rent);
    assert_eq!(small.owner_gained, 0);
    assert_eq!(pad.env.balance(&owner), 0);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), rent + event.kept);
    assert_eq!(pad.record().unwrap().pulls, 2);
    assert_eq!(pad.pool().sqrt_price, pad.pool().sqrt_min_price);

    // After a buyer, the next pull pays both.
    let buyer = pad.trader();
    pad.buy(&buyer, LAMPORTS_PER_SOL);
    let next = pad.pull();
    let next_event = pulled_event(&next.meta.logs);
    assert_eq!(next_event.kept, 0);
    assert!(next.owner_gained > LAMPORTS_PER_SOL * 98 / 100 + event.kept);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), rent);
}

/// Without a treasury ever set, the account Bench's share collects in doesn't
/// exist. A share too small to create it goes to the owner instead of failing
/// the pull; a larger one creates it. Since step 7 launches open only with a
/// treasury set, so this is the state of a deployment that opened them
/// earlier, as devnet did.
#[test]
fn a_pull_never_depends_on_bench_s_fee_account() {
    // The smallest launch: Bench's half of the fees is 6,000 lamports.
    let (mut pad, _) = Launchpad::damm_live_without_treasury(&[MIN_DEPOSIT]);
    assert_eq!(pad.env.balance(&bench_fees_pda()), 0);
    let pulled = pad.pull();
    let event = pulled_event(&pulled.meta.logs);
    assert_eq!(event.bench_fees, 0);
    assert_eq!(pulled.bench_gained, 0);
    assert!(event.fees_claimed > 0);
    assert_eq!(event.paid, pulled.owner_gained);
    assert!(pulled.owner_gained > MIN_DEPOSIT * 98 / 100);

    // A launch whose fees are worth an account: it comes to exist.
    let (mut pad, _) = Launchpad::damm_live_without_treasury(&[LAMPORTS_PER_SOL]);
    let pulled = pad.pull();
    let event = pulled_event(&pulled.meta.logs);
    assert_eq!(event.bench_fees, event.fees_claimed / 2);
    assert_eq!(pad.env.balance(&bench_fees_pda()), event.bench_fees);
}

/// Lamports someone sent beforehand to the addresses a pull uses change
/// nothing for Bench's payer, and can't block it.
#[test]
fn lamports_sent_beforehand_can_t_block_a_pull() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let rent = pad.env.rent_exempt(0);
    let wsol = pull_wsol_pda(&pad.mint);
    let sale_vault = sale_vault_pda(&pad.mint);
    pad.env.send_lamports(&wsol, rent);
    pad.env.send_lamports(&sale_vault, 12_345);
    pad.env.send_lamports(&token_vault_pda(&pad.mint), 777);

    let pulled = pad.pull();
    let event = pulled_event(&pulled.meta.logs);
    assert!(!event.restart_pending);
    assert!(!pad.exists(&wsol));
    assert_eq!(pad.env.balance(&sale_vault), rent);
    // Bench's payer is never out of pocket for it.
    assert!(pulled.payer_spent <= PULL_FEE, "payer spent {}", pulled.payer_spent);

    // A much larger gift than the wrapped-SOL account's rent ends up with the owner.
    let buyer = pad.trader();
    pad.buy(&buyer, LAMPORTS_PER_SOL);
    pad.env.send_lamports(&wsol, 5 * LAMPORTS_PER_SOL);
    let pulled = pad.pull();
    assert!(pulled.owner_gained > 5 * LAMPORTS_PER_SOL);
    assert!(pulled.payer_spent <= PULL_FEE);
}

/// The pool and the position are the launch record's: another token's can't
/// be passed in.
#[test]
fn another_token_s_pool_is_refused() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let other = Addresses::of(&solana_sdk::pubkey::Pubkey::new_unique());
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.pubkey();

    let (check, approval) = pad.pull_approval(&Opts::default());
    let mut ix = pad.withdraw_all_ix(&payer, approval);
    let pool = ix.accounts.iter().position(|meta| meta.pubkey == pad.addresses().pool).unwrap();
    ix.accounts[pool].pubkey = other.pool;
    fails_bench(pad.env.send(&[check, ix], &[&owner]), 1, BenchError::WrongPool);

    let (check, approval) = pad.pull_approval(&Opts::default());
    let mut ix = pad.withdraw_all_ix(&payer, approval);
    let position = ix.accounts.iter().position(|meta| meta.pubkey == pad.addresses().position).unwrap();
    ix.accounts[position].pubkey = other.position;
    fails_bench(pad.env.send(&[check, ix], &[&owner]), 1, BenchError::WrongPosition);
    assert_eq!(pad.record().unwrap().pulls, 0);
}

/// Bench pays the fee by policy, but the program doesn't ask who does: an
/// owner can pay for their own pull, with their wallet as both accounts.
#[test]
fn the_owner_can_pay_for_their_own_pull() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let owner = pad.owner.insecure_clone();
    pad.env.svm.airdrop(&owner.pubkey(), LAMPORTS_PER_SOL).unwrap();
    let before = pad.env.balance(&owner.pubkey());
    let bench_payer_before = pad.env.balance(&pad.env.payer.pubkey());

    let (check, approval) = pad.pull_approval(&Opts::default());
    let ix = pad.withdraw_all_ix(&owner.pubkey(), approval);
    let tx = solana_sdk::transaction::Transaction::new_signed_with_payer(
        &[check, ix],
        Some(&owner.pubkey()),
        &[&owner],
        pad.env.svm.latest_blockhash(),
    );
    let result = pad.env.svm.send_transaction(tx);
    pad.env.svm.expire_blockhash();
    let meta = ok(result);

    // One signature and the passkey check: 10,000 lamports, out of what the
    // pull paid them.
    let event = pulled_event(&meta.logs);
    assert_eq!(event.kept, 0);
    assert_eq!(pad.env.balance(&owner.pubkey()), before + event.paid - 10_000);
    assert_eq!(pad.env.balance(&pad.env.payer.pubkey()), bench_payer_before);
    assert_eq!(pad.record().unwrap().pulls, 1);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
}

/// Bench's half goes to `["bench_fees"]` and nowhere else: the pull doesn't
/// take another account in its place.
#[test]
fn another_account_in_place_of_bench_s_fee_account_is_refused() {
    let mut pad = live(&[LAMPORTS_PER_SOL]);
    let owner = pad.owner.insecure_clone();
    let payer = pad.env.payer.pubkey();
    let stranger = Keypair::new().pubkey();
    for target in [stranger, owner.pubkey(), payer] {
        let (check, approval) = pad.pull_approval(&Opts::default());
        let mut ix = pad.withdraw_all_ix(&payer, approval);
        let at = ix.accounts.iter().position(|meta| meta.pubkey == bench_fees_pda()).unwrap();
        ix.accounts[at].pubkey = target;
        fails_with(
            pad.env.send(&[check, ix], &[&owner]),
            1,
            anchor_code(anchor_lang::error::ErrorCode::ConstraintSeeds),
        );
    }
    assert_eq!(pad.record().unwrap().pulls, 0);
}
