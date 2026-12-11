//! Random sequences of actions on Bench's program, with its invariants checked
//! after every step (step 10, part 2). The plan's fallback for Anchor's
//! fuzzer: Crucible 0.2 can't load Bench's SBPF v3 build (spike, 2026-11-13).
//!
//! A world: Bench's program, Meteora's DLMM Pro (the 0.2.0 build) and
//! Metaplex in LiteSVM, and two tokens, each with its owner (with a
//! registered passkey), depositors and traders; and an attacker. A sequence
//! of actions, all of it drawn from one seed, runs against that world:
//! deposits, withdrawals, ticket closes, the close, every way to send the
//! launch (its first step, its second, both in one transaction), payouts,
//! buys and sells, fee claims and collections, pulls, the treasury sweep,
//! time passing (a closed sale lapses after 7 days), and the attacker's
//! instructions: eleven of Bench's, with every signer the attacker's own and
//! up to two other accounts swapped for any account of the world; and the
//! attacker's swaps in a token's pool from its first step on, with a wallet
//! of their own: DLMM Pro 0.2.0's `swap_partial_fill`, which moves a price
//! for nothing where the pool holds nothing, or a plain swap, either way,
//! any amount, to any tick, through any of the pool's tick arrays. Now and
//! then an owner or a depositor makes their wallet something else than a
//! plain one (handed to another program, given data, made a nonce account),
//! as one signature can (the audit's finding S003, 2026-11-26).
//!
//! After every step:
//! - each mint's 21,000,000 tokens are all in token accounts, and its supply
//!   is unchanged; no token reaches an owner or the attacker;
//! - before the launch's first step, every token is in the program's vault,
//!   and from then until the second all but the guard, which the first step
//!   put into the pool; while the sale isn't live, the sale vault holds its
//!   rent plus what is deposited, the tickets add up to that, and the
//!   depositors are counted right;
//! - a token is live exactly once it has a launch record, which names DLMM
//!   Pro and owes no restart; its pool is created, and it goes live, only out
//!   of a closed sale whose close hasn't lapsed, whoever sends the launch;
//! - payouts never exceed what the launch bought, and the payout vault plus
//!   what was paid out is all of it;
//! - a token's pool, from the launch's first step on, is closed to everyone
//!   but the token state, its target not reached, and holds nothing active
//!   wherever its price is below its floor. Until the second step its
//!   position holds the guard and nothing else;
//! - **a closed sale can launch**, whatever anyone did in its pool, until
//!   its close lapses (tried on a copy of the world: both steps in one
//!   transaction before the first step, the second step after it);
//! - **the owner of a live token can pull** (tried on a copy of the world);
//! - a wallet that isn't plain any more holds exactly what it held then:
//!   Bench pays nothing into it, whoever sends what.
//!
//! After each action, by its kind:
//! - deposits and withdrawals land exactly while the sale is open (a lapsed
//!   close counts), and a ticket closes exactly once it is empty and its
//!   approval has run out;
//! - the owner's close lands exactly while the sale is open, holds a deposit
//!   and didn't reopen within the last day;
//! - each way to send a closed sale's launch lands exactly when its step is
//!   due, and none lands once the close has lapsed;
//! - each depositor's payout lands and is exactly their share, rounded down;
//!   a refund to a wallet that isn't plain waits in its ticket instead, and
//!   the tokens of a wallet handed to another program wait in the payout
//!   vault, which the launch record counts;
//! - a pull lands: with everything out of the position and the price on the
//!   floor, or, where the position holds less than twice the pull's order,
//!   leaving it where it was. The record counts it;
//! - a claim or a collection lands, or is refused for having nothing to pay
//!   (a claim also where the owner's wallet can't take it, or isn't a plain
//!   wallet any more); it takes the
//!   position's fees out of the pool and moves neither the pool's price nor
//!   its liquidity;
//! - in a claim, a collection and a pull, what the pool and the token's SOL
//!   vault gave up reaches the owner and `bench_fees`, Bench gets exactly
//!   half the fees, rounded down, and Bench's payer is out only the
//!   transaction's fee; `bench_fees` grows in nothing else, and a sweep
//!   lands exactly when there is something for the treasury, leaving
//!   `bench_fees` its rent, the rest reaching the treasury;
//! - around every transaction, the SOL of the whole world falls by exactly its
//!   fee (by nothing for one refused before it runs);
//! - the attacker lands only instructions anyone may send, and never ends a
//!   step with more SOL. (The wallet their swaps come from trades like
//!   anyone's: what it pays the pool for, it holds.)
//!
//! And now and then, on a copy of the world: while a sale is open, every
//! depositor whose wallet is plain can take their whole deposit back; at the
//! end of a sequence, everyone not yet paid can be.
//!
//! `BENCH_SEQUENCES=<n>` sequences (default 3), `BENCH_SEQUENCES_STEPS=<n>`
//! steps each (default 80), from `BENCH_SEQUENCES_SEED=<u64>` (default fixed)
//! or `random`. A failure names its seed and the steps so far: run it again
//! with that seed to replay it exactly. (Keys are random; no outcome depends
//! on an address.)

mod common;

use anchor_lang::{AccountDeserialize, Discriminator};
use bench::math::U256;
use bench::{dlmm_pro, BenchError, FeesClaimed, FeesCollected, Pulled, SalePhase, Ticket, AMM_DLMM_PRO, DROP_DIVISOR, TOTAL_SUPPLY};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::*;
use common::pulls::*;
use common::*;
use solana_sdk::{
    account::ReadableAccount,
    instruction::{Instruction, InstructionError},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::{Transaction, TransactionError},
};
use common::fill::NO_LIMIT;
use std::collections::BTreeMap;
use bench::REFUND_WAITING;

const SOL: u64 = LAMPORTS_PER_SOL;

// ------------------------------------------------------------------ randomness

/// splitmix64: everything a sequence does follows from its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    fn index(&mut self, len: usize) -> usize {
        self.below(len as u64) as usize
    }

    /// An amount between `low` and `high` whose order of magnitude is uniform.
    fn amount(&mut self, low: u64, high: u64) -> u64 {
        let (lo, hi) = ((low.max(1) as f64).ln(), (high as f64).ln());
        let unit = (self.next() >> 11) as f64 / (1u64 << 53) as f64;
        ((lo + (hi - lo) * unit).exp() as u64).clamp(low, high)
    }
}

// ------------------------------------------------------------------ the world

/// One token of the world and its people.
struct Side {
    /// The pad's own token is `None`; the second one is `Some`.
    other: Option<OtherToken>,
    owner: Pubkey,
    mint: Pubkey,
    depositors: Vec<Keypair>,
    traders: Vec<Trader>,
    /// Each depositor's token account for this token, once it exists.
    destinations: BTreeMap<Pubkey, Pubkey>,
    /// Tokens paid out so far, as the destinations received them.
    paid: u64,
    /// Lamports refunded so far with the payouts, as the wallets received them.
    refunded: u64,
    /// Refunds that wait in their tickets, for wallets that aren't plain.
    waiting: u64,
    /// Tokens that wait in the payout vault, for wallets handed to another
    /// program (`claim_tokens` would pay them once the wallet is plain again).
    parked: u64,
    /// The wallet the attacker's swaps in this token's pool come from, with
    /// its token and wrapped-SOL accounts, once it has sent one.
    shover: Option<Trader>,
}

struct World {
    pad: Launchpad,
    sides: Vec<Side>,
    attacker: Keypair,
    /// The attacker's token account of each mint, so a token reaching it shows.
    attacker_tokens: Vec<Pubkey>,
    treasury: Pubkey,
    rng: Rng,
    seed: u64,
    log: Vec<String>,
    /// Wallets made something else than a plain wallet, with what each held
    /// then.
    not_plain: BTreeMap<Pubkey, u64>,
}

impl World {
    /// Launches open and going to DLMM Pro, two tokens whose trusted sales
    /// take deposits, and an attacker with SOL of their own.
    fn new(seed: u64) -> Self {
        let mut pad = Launchpad::new();
        let first = Side::new(None, pad.owner.pubkey(), pad.mint);
        let (other, _) = pad.other_token(32, &[]);
        let (owner, mint) = (other.owner.pubkey(), other.mint);
        let second = Side::new(Some(other), owner, mint);
        let treasury = pad.env.global().treasury;
        let attacker = Keypair::new();
        pad.env.svm.airdrop(&attacker.pubkey(), 100 * SOL).unwrap();
        let attacker_tokens = [first.mint, second.mint]
            .iter()
            .map(|mint| token_account_of(&mut pad, mint, &attacker.pubkey()))
            .collect();
        Self {
            pad,
            sides: vec![first, second],
            attacker,
            attacker_tokens,
            treasury,
            rng: Rng(seed),
            seed,
            log: Vec::new(),
            not_plain: BTreeMap::new(),
        }
    }

    /// `f` on the pad as token `t`.
    fn on<R>(&mut self, t: usize, f: impl FnOnce(&mut Launchpad) -> R) -> R {
        let World { pad, sides, .. } = self;
        match &sides[t].other {
            None => f(pad),
            Some(other) => pad.as_token(other, f),
        }
    }

    /// The same on a copy of the world, which is thrown away.
    fn on_a_copy<R>(&mut self, t: usize, f: impl FnOnce(&mut Launchpad) -> R) -> R {
        let world = self.pad.env.svm.clone();
        let result = self.on(t, f);
        self.pad.env.svm = world;
        result
    }

    fn phase(&mut self, t: usize) -> SalePhase {
        self.on(t, |pad| pad.state().phase)
    }

    /// The phase as the program treats it: a close that has lapsed (7 days
    /// without a launch) counts as open; `None` near that boundary.
    fn effective_phase(&mut self, t: usize) -> Option<SalePhase> {
        let now = self.pad.env.now();
        let state = self.on(t, |pad| pad.state());
        if state.phase != SalePhase::Closed {
            return Some(state.phase);
        }
        let lapses = state.closed_at + bench::CLOSE_LAPSE;
        if now >= lapses {
            Some(SalePhase::Open)
        } else if now < lapses - 60 {
            Some(SalePhase::Closed)
        } else {
            None
        }
    }

    /// Every lamport of the world.
    fn total_sol(&self) -> u128 {
        self.pad.env.svm.accounts_db().inner.values().map(|account| u128::from(account.lamports())).sum()
    }

    #[track_caller]
    fn fail(&self, why: String) -> ! {
        panic!(
            "sequence with seed {} broke an invariant at step {}: {why}\nsteps:\n{}",
            self.seed,
            self.log.len(),
            self.log.join("\n")
        );
    }

    /// Sends with `send`, checking that the world's SOL falls by exactly the
    /// fee, or by nothing for a transaction refused before it ran.
    fn sent(&mut self, send: impl FnOnce(&mut World) -> TxResult) -> TxResult {
        let before = self.total_sol();
        let result = send(self);
        let after = self.total_sol();
        let fee = match &result {
            Ok(meta) => meta.fee,
            Err(failed) => failed.meta.fee,
        };
        let fell = before.checked_sub(after);
        let fine = fell == Some(u128::from(fee)) || result.is_err() && fell == Some(0);
        if !fine {
            self.fail(format!("SOL before {before}, after {after}, fee {fee}: {:?}", result.as_ref().err().map(|e| &e.err)));
        }
        result
    }
}

impl Side {
    fn new(other: Option<OtherToken>, owner: Pubkey, mint: Pubkey) -> Self {
        Self {
            other,
            owner,
            mint,
            depositors: Vec::new(),
            traders: Vec::new(),
            destinations: BTreeMap::new(),
            paid: 0,
            refunded: 0,
            waiting: 0,
            parked: 0,
            shover: None,
        }
    }
}

/// Every token account of `mint`: (address, owner, amount).
fn token_accounts(world: &World, mint: &Pubkey) -> Vec<(Pubkey, Pubkey, u64)> {
    world
        .pad
        .env
        .svm
        .accounts_db()
        .inner
        .iter()
        .filter(|(_, account)| account.owner() == &TOKEN_PROGRAM_ID && account.data().len() == 165)
        .filter(|(_, account)| account.data()[..32] == mint.to_bytes())
        .map(|(address, account)| {
            let data = account.data();
            let owner = Pubkey::new_from_array(data[32..64].try_into().unwrap());
            (*address, owner, u64::from_le_bytes(data[64..72].try_into().unwrap()))
        })
        .collect()
}

/// Every ticket of `mint` the program holds.
fn tickets(world: &World, mint: &Pubkey) -> Vec<Ticket> {
    world
        .pad
        .env
        .svm
        .accounts_db()
        .inner
        .values()
        .filter(|account| account.owner() == &PROGRAM_ID && account.data().starts_with(Ticket::DISCRIMINATOR))
        .filter_map(|account| Ticket::try_deserialize(&mut account.data()).ok())
        .filter(|ticket| ticket.mint == *mint)
        .collect()
}

fn clone_trader(trader: &Trader) -> Trader {
    Trader { wallet: trader.wallet.insecure_clone(), tokens: trader.tokens, wsol: trader.wsol }
}

fn outcome(result: &TxResult) -> String {
    match result {
        Ok(_) => "landed".into(),
        Err(failed) => format!("refused ({:?})", failed.err),
    }
}

/// The program error a refusal names, if it names one.
fn custom(result: &TxResult) -> Option<u32> {
    match result {
        Err(failed) => match failed.err {
            TransactionError::InstructionError(_, InstructionError::Custom(code)) => Some(code),
            _ => None,
        },
        Ok(_) => None,
    }
}

// ------------------------------------------------------------------ the actions

/// One step: a token, and an action its phase allows, or now and then one it
/// doesn't. Returns what was done, for the log.
fn step(world: &mut World) -> String {
    let t = world.rng.index(world.sides.len());
    let phase = world.phase(t);
    let roll = world.rng.below(100);
    // From the launch's first step on there is a pool to swap in: often
    // while it waits for the second step, now and then once it is live.
    let created = world.on(t, |pad| pad.dlmm_record().is_some());
    match phase {
        _ if roll < 6 => advance(world),
        _ if roll < 14 => attack(world, t),
        _ if roll < 16 => hand_away(world, t),
        SalePhase::Closed if created && roll < 46 => shove(world, t),
        SalePhase::Live if roll < 22 => shove(world, t),
        SalePhase::Open => match roll {
            14..=55 => deposit(world, t),
            56..=72 => withdraw(world, t),
            73..=80 => close_ticket(world, t),
            _ => close(world, t),
        },
        SalePhase::Closed => match roll {
            14..=59 => launch(world, t),
            60..=74 => withdraw(world, t),
            _ => deposit(world, t),
        },
        SalePhase::Live => match roll {
            14..=27 => payout_batch(world, t),
            28..=49 => buy(world, t),
            50..=63 => sell(world, t),
            64..=74 => claim(world, t),
            75..=81 => collect(world, t),
            82..=93 => pull(world, t),
            _ => sweep(world),
        },
    }
}

/// The owner of token `t`, or one of its depositors, makes their wallet
/// something else than a plain one, with one signature of their own.
fn hand_away(world: &mut World, t: usize) -> String {
    let owner = world.on(t, |pad| pad.owner.insecure_clone());
    let candidates: Vec<Keypair> = std::iter::once(owner)
        .chain(world.sides[t].depositors.iter().map(|wallet| wallet.insecure_clone()))
        .filter(|wallet| !world.not_plain.contains_key(&wallet.pubkey()))
        .collect();
    if candidates.is_empty() {
        return advance(world);
    }
    let wallet = candidates[world.rng.index(candidates.len())].insecure_clone();
    let how = NOT_PLAIN[world.rng.index(NOT_PLAIN.len())];
    make_not_plain(&mut world.pad.env, &wallet, how);
    let held = world.pad.env.balance(&wallet.pubkey());
    world.not_plain.insert(wallet.pubkey(), held);
    let who = if wallet.pubkey() == world.sides[t].owner { "the owner".to_string() } else { "a depositor".to_string() };
    format!("token {t}: {who}'s wallet is made {how:?}")
}

fn advance(world: &mut World) -> String {
    let seconds = match world.rng.below(4) {
        0 => 1 + world.rng.below(30) as i64,
        1 => 600 + world.rng.below(600) as i64,
        2 => 3_600 * (1 + world.rng.below(48) as i64),
        // Past a closed sale's 7 days.
        _ => 7 * 86_400 + 1 + world.rng.below(86_400) as i64,
    };
    world.pad.env.advance(seconds);
    format!("time +{seconds} s")
}

fn deposit(world: &mut World, t: usize) -> String {
    // A new depositor now and then; otherwise one who has deposited before.
    let new = world.sides[t].depositors.is_empty() || world.sides[t].depositors.len() < 6 && world.rng.chance(40);
    if new {
        let wallet = Keypair::new();
        world.pad.env.svm.airdrop(&wallet.pubkey(), 2_000 * SOL).unwrap();
        world.sides[t].depositors.push(wallet);
    }
    let d = if new { world.sides[t].depositors.len() - 1 } else { world.rng.index(world.sides[t].depositors.len()) };
    let wallet = world.sides[t].depositors[d].insecure_clone();
    // The order's trust level (step 15): none, a level of its own, or another
    // depositor's. An order that holds SOL may take a new level alone, with a
    // deposit of 0.
    let holds = world.on(t, |pad| pad.ticket(&wallet.pubkey())).is_some_and(|ticket| ticket.amount > 0);
    let amount = if holds && world.rng.chance(15) { 0 } else { world.rng.amount(MIN_DEPOSIT / 2, 300 * SOL) };
    let new_level_alone = amount == 0 && holds;
    let level = random_level(world, t);
    // Allowed exactly while the sale is open (a lapsed close counts), from the
    // minimum or as a new level alone, with an approval that expires after the
    // ticket's last one.
    let phase = world.effective_phase(t);
    let fresh = world.on(t, |pad| pad.ticket(&wallet.pubkey())).is_none_or(|ticket| ticket.last_approval_expires_at < world.pad.env.now() + 600)
        && world.pad.env.balance(&wallet.pubkey()) >= amount + SOL / 100;
    let had = world.on(t, |pad| pad.level_of(&wallet.pubkey()));
    world.on(t, |pad| pad.set_level(&wallet.pubkey(), level));
    let result = world.sent(|w| w.on(t, |pad| pad.deposit_from(&wallet, amount)));
    if result.is_err() {
        // Refused, the order keeps the seal it had.
        world.on(t, |pad| pad.set_level(&wallet.pubkey(), had));
    }
    let plain = !world.not_plain.contains_key(&wallet.pubkey());
    match (phase, &result) {
        (_, Ok(_)) if !plain && amount > 0 => world.fail(format!("token {t}: a wallet that isn't plain deposited {amount}")),
        (Some(SalePhase::Open), Err(failed)) if (amount >= MIN_DEPOSIT || new_level_alone) && fresh && plain => {
            world.fail(format!("token {t}: an allowed deposit of {amount} was refused: {:?}", failed.err))
        }
        (Some(SalePhase::Closed | SalePhase::Live), Ok(_)) => world.fail(format!("token {t}: a deposit landed while the sale wasn't open")),
        (_, Ok(_)) if amount < MIN_DEPOSIT && !new_level_alone => {
            world.fail(format!("token {t}: a deposit of {amount}, below the minimum, landed"))
        }
        _ => {}
    }
    format!("token {t}: depositor {d} deposits {amount} at {}: {}", level_name(level), outcome(&result))
}

/// A deposit's trust level: often none; else a level of its own about the
/// size of the sale, now and then about the smallest Bench seals, or another
/// depositor's of the same sale, a tie. Bench seals none below 0.001 SOL
/// (`app/lib/trusted-sale/seal.ts`, refused before the approval is signed);
/// what the program does with such a level is `fill.rs`'s to test: a sale it
/// leaves at a lamport or two can't buy on DLMM Pro, and lapses.
fn random_level(world: &mut World, t: usize) -> u64 {
    let depositors: Vec<Pubkey> = world.sides[t].depositors.iter().map(|wallet| wallet.pubkey()).collect();
    let others: Vec<u64> = depositors
        .iter()
        .map(|wallet| world.on(t, |pad| pad.level_of(wallet)))
        .filter(|level| *level != NO_LIMIT)
        .collect();
    match world.rng.below(10) {
        0..=3 => NO_LIMIT,
        4 | 5 if !others.is_empty() => others[world.rng.index(others.len())],
        6 => MIN_DEPOSIT + world.rng.below(1_000),
        _ => world.rng.amount(MIN_DEPOSIT, 1_000 * SOL),
    }
}

fn level_name(level: u64) -> String {
    if level == NO_LIMIT {
        "no limit".to_string()
    } else {
        format!("level {level}")
    }
}

fn withdraw(world: &mut World, t: usize) -> String {
    if world.sides[t].depositors.is_empty() {
        return advance(world);
    }
    let d = world.rng.index(world.sides[t].depositors.len());
    let wallet = world.sides[t].depositors[d].insecure_clone();
    let phase = world.effective_phase(t);
    let held = world.on(t, |pad| pad.ticket(&wallet.pubkey())).map_or(0, |ticket| ticket.amount);
    let result = world.sent(|w| w.on(t, |pad| pad.withdraw(&wallet)));
    if world.not_plain.contains_key(&wallet.pubkey()) {
        if result.is_ok() {
            world.fail(format!("token {t}: a wallet that isn't plain withdrew {held}"));
        }
        return format!("token {t}: depositor {d}, whose wallet isn't plain, withdraws: {}", outcome(&result));
    }
    match (phase, &result) {
        (Some(SalePhase::Open), Err(failed)) if held > 0 => {
            world.fail(format!("token {t}: a depositor of {held} couldn't withdraw while the sale was open: {:?}", failed.err))
        }
        (Some(SalePhase::Closed | SalePhase::Live), Ok(_)) => world.fail(format!("token {t}: a withdrawal landed while the sale wasn't open")),
        _ => {}
    }
    format!("token {t}: depositor {d} withdraws: {}", outcome(&result))
}

/// A depositor of token `t` whose ticket someone tries to close: mostly one
/// whose ticket holds nothing, where there is one, for no other ticket closes.
fn ticket_holder(world: &mut World, t: usize) -> usize {
    let count = world.sides[t].depositors.len();
    let empty: Vec<usize> = (0..count)
        .filter(|d| {
            let depositor = world.sides[t].depositors[*d].pubkey();
            world.on(t, |pad| pad.ticket(&depositor)).is_some_and(|ticket| ticket.amount == 0)
        })
        .collect();
    if !empty.is_empty() && world.rng.chance(75) {
        empty[world.rng.index(empty.len())]
    } else {
        world.rng.index(count)
    }
}

/// Anyone closes a ticket, once it holds nothing and its last approval has
/// run out; its rent goes back to Bench's payer.
fn close_ticket(world: &mut World, t: usize) -> String {
    if world.sides[t].depositors.is_empty() {
        return advance(world);
    }
    let d = ticket_holder(world, t);
    let (mint, depositor) = (world.sides[t].mint, world.sides[t].depositors[d].pubkey());
    let now = world.pad.env.now();
    let due = world.on(t, |pad| pad.ticket(&depositor)).is_some_and(|ticket| ticket.amount == 0 && now > ticket.last_approval_expires_at);
    let payer = world.pad.env.payer.pubkey();
    let ix = close_ticket_ix(&payer, &ticket_pda(&mint, &depositor));
    let result = world.sent(|w| w.pad.env.send(&[ix], &[]));
    if result.is_ok() != due {
        world.fail(format!("token {t}: the close of a ticket, empty and its approval run out: {due}: {}", outcome(&result)));
    }
    format!("token {t}: depositor {d}'s ticket closed: {}", outcome(&result))
}

/// The owner closes their sale: allowed once someone has deposited, and not
/// within a day of a lapse that reopened it.
fn close(world: &mut World, t: usize) -> String {
    world.on(t, |pad| pad.register_pull_key());
    let now = world.pad.env.now();
    let state = world.on(t, |pad| pad.state());
    let due = state.presale_total > 0 && (state.reopened_at == 0 || now >= state.reopened_at + bench::REOPEN_WAIT);
    let result = world.sent(|w| w.on(t, |pad| pad.try_close()));
    if result.is_ok() != due {
        world.fail(format!(
            "token {t}: the owner's close with {} deposited, reopened at {} and now {now}: {}",
            state.presale_total,
            state.reopened_at,
            outcome(&result)
        ));
    }
    format!("token {t}: the owner closes the sale: {}", outcome(&result))
}

/// A closed sale's launch, sent one of the three ways there are: the first
/// step, the second, or both in one transaction. Each lands exactly when its
/// step is due, and none once the close has lapsed.
fn launch(world: &mut World, t: usize) -> String {
    let phase = world.effective_phase(t);
    let payer = world.pad.env.payer.insecure_clone();
    let created = world.on(t, |pad| pad.dlmm_record().is_some());
    // Bench's backend opens the fill book and reveals every order right after
    // the close, and fills them once the pool exists: done here, before the
    // step whose cost is checked, so it is that one transaction's alone. The
    // fill in one call, or resumed over calls of a few orders each, as a large
    // sale's is.
    let step = if world.rng.chance(50) { u32::MAX } else { 1 + world.rng.below(3) as u32 };
    // Only a close that hasn't lapsed is revealed and filled (`CloseLapsed`
    // otherwise): a lapsed one, or one at the boundary, goes to the launch
    // steps as it is, which must then be refused.
    let fillable = phase == Some(SalePhase::Closed);
    let split = world.on(t, |pad| {
        if !fillable {
            return false;
        }
        pad.prepare_fill();
        if created && pad.fill_book().is_some_and(|book| book.count == book.capacity) && !pad.is_filled() {
            fill_in_steps(pad, step);
            step != u32::MAX
        } else {
            false
        }
    });
    // Whether anyone traded in the pool or moved its price since the first
    // step left the guard in it, on its floor.
    let disturbed = created
        && world.on(t, |pad| {
            let a = pad.dlmm_addresses();
            let (pool, _) = pad.dlmm_pool();
            (pool.sqrt_price, pool.tick_current_id) != (FLOOR_SQRT_PRICE, FLOOR_TICK)
                || (pad.token_amount(&a.reserve_x), pad.token_amount(&a.reserve_y)) != (GUARD_TOKENS_IN, 0)
        });
    let (what, due, result) = match world.rng.below(3) {
        0 => (
            "the launch's first step",
            !created,
            world.sent(|w| w.on(t, |pad| try_dlmm_create_pool(pad, &payer, DLMM_RENT_BUDGET))),
        ),
        1 => ("the launch's second step", created, world.sent(|w| w.on(t, |pad| try_dlmm_launch(pad, &payer)))),
        _ => (
            "the launch, both steps in one",
            !created,
            world.sent(|w| w.on(t, |pad| try_dlmm_launch_in_one(pad, &payer, DLMM_RENT_BUDGET))),
        ),
    };
    match phase {
        Some(SalePhase::Closed) if result.is_ok() != due => {
            world.fail(format!("token {t}: {what} of a closed sale, its pool created before: {created}: {}", outcome(&result)))
        }
        Some(SalePhase::Open) if result.is_ok() => world.fail(format!("token {t}: {what} landed after the close had lapsed")),
        _ => {}
    }
    let after = if split { ", after a fill in steps" } else { "" };
    let on = if disturbed && result.is_ok() { ", on a pool someone traded in or moved" } else { "" };
    format!("token {t}: {what}{after}{on}: {}", outcome(&result))
}

/// The fill in calls of at most `step` orders each, until it is done.
fn fill_in_steps(pad: &mut Launchpad, step: u32) {
    let payer = pad.env.payer.insecure_clone();
    for _ in 0..1_000 {
        if pad.is_filled() {
            return;
        }
        let ix = pad.fill_orders_ix(step);
        ok(send_v1(pad, &payer, &[ix]));
    }
    panic!("the fill didn't end in 1,000 calls of {step} orders");
}

fn payout_batch(world: &mut World, t: usize) -> String {
    let mut unpaid = unpaid(world, t);
    if unpaid.is_empty() {
        return buy(world, t);
    }
    // In any order: Bench's backend pays in its own, anyone may in theirs.
    for i in (1..unpaid.len()).rev() {
        let j = world.rng.index(i + 1);
        unpaid.swap(i, j);
    }
    let count = 1 + world.rng.index(unpaid.len().min(5));
    let mint = world.sides[t].mint;
    let mut pairs = Vec::new();
    for wallet in &unpaid[..count] {
        let destination = match world.sides[t].destinations.get(&wallet.pubkey()) {
            Some(account) => *account,
            None => {
                let account = world.on(t, |pad| associated_account_of(pad, &mint, &wallet.pubkey()));
                world.sides[t].destinations.insert(wallet.pubkey(), account);
                account
            }
        };
        pairs.push(world.on(t, |pad| pair(pad, &wallet.pubkey(), &destination)));
    }
    // Each depositor gets exactly what the fill owes them: their weight's part
    // of what the launch bought, rounded down, and what their order didn't buy
    // back in SOL (the model of `common/fill.rs`, written apart from the
    // program). Bench's payer sends it, so the wallet gains the refund alone.
    let expected = world.on(t, |pad| pad.expected_payouts());
    let owed: Vec<(u64, u64)> = unpaid[..count].iter().map(|wallet| expected.get(&wallet.pubkey()).copied().unwrap_or((0, 0))).collect();
    let before: Vec<u64> = pairs.iter().map(|(_, _, to)| world.pad.token_amount(to)).collect();
    let sol_before: Vec<u64> = unpaid[..count].iter().map(|wallet| world.pad.env.balance(&wallet.pubkey())).collect();
    let payer = world.pad.env.payer.insecure_clone();
    let result = world.sent(|w| w.on(t, |pad| payout(pad, &payer, &pairs)));
    if let Err(failed) = &result {
        world.fail(format!("token {t}: a payout of {count} depositors who are owed one was refused: {:?}", failed.err));
    }
    let after: Vec<u64> = pairs.iter().map(|(_, _, to)| world.pad.token_amount(to)).collect();
    for i in 0..pairs.len() {
        let (share, refund) = owed[i];
        let got = after[i] - before[i];
        // Tokens never go to the account of a wallet that was handed to
        // another program, whose signers could then move them: they wait in
        // the payout vault, and the ticket says how many.
        let handed = world.pad.env.svm.get_account(&unpaid[i].pubkey()).is_some_and(|wallet| wallet.owner != SYSTEM_PROGRAM_ID);
        let parked = if handed { share } else { 0 };
        let tokens = share - parked;
        if parked > 0 {
            let ticket = world.on(t, |pad| pad.ticket(&unpaid[i].pubkey()));
            if ticket.and_then(|ticket| ticket.tokens_waiting()) != Some(parked) {
                world.fail(format!("token {t}: the {parked} tokens of a wallet handed to another program don't wait in its ticket"));
            }
            world.sides[t].parked += parked;
        }
        if got != tokens {
            world.fail(format!("token {t}: a depositor was paid {got} tokens, their share is {tokens}"));
        }
        world.sides[t].paid += got;
        let back = i128::from(world.pad.env.balance(&unpaid[i].pubkey())) - i128::from(sol_before[i]);
        if world.not_plain.contains_key(&unpaid[i].pubkey()) {
            // Nothing into a wallet that isn't plain: the refund waits.
            let ticket = world.on(t, |pad| pad.ticket(&unpaid[i].pubkey()));
            let waits = ticket
                .is_some_and(|ticket| (ticket.seal == REFUND_WAITING || ticket.tokens_waiting().is_some()) && ticket.amount == refund);
            if back != 0 || refund > 0 && !waits {
                world.fail(format!("token {t}: a wallet that isn't plain got {back} lamports back of a refund of {refund}"));
            }
            world.sides[t].waiting += refund;
            continue;
        }
        if back != i128::from(refund) {
            world.fail(format!("token {t}: a depositor got {back} lamports back, the fill owes them {refund}"));
        }
        world.sides[t].refunded += refund;
    }
    let refunds = if owed.iter().any(|(_, refund)| *refund > 0) { ", with refunds" } else { "" };
    format!("token {t}: payout of {count}{refunds}: {}", outcome(&result))
}

/// A trader of token `t`: a new one now and then.
fn trader(world: &mut World, t: usize) -> usize {
    if world.sides[t].traders.len() < 4 && (world.sides[t].traders.is_empty() || world.rng.chance(30)) {
        let trader = world.on(t, |pad| pad.trader());
        world.sides[t].traders.push(trader);
    }
    world.rng.index(world.sides[t].traders.len())
}

fn buy(world: &mut World, t: usize) -> String {
    let i = trader(world, t);
    let lamports = world.rng.amount(10_000, 500 * SOL);
    let trader = clone_trader(&world.sides[t].traders[i]);
    // The wrapped SOL to spend appears from nowhere, before the world's SOL
    // is counted.
    world.on(t, |pad| pad.fund_wsol(&trader, lamports));
    let result = world.sent(|w| {
        w.on(t, |pad| {
            let arrays = pad.dlmm_swap_arrays(false);
            let ix = pad.dlmm_swap_ix(&trader, trader.wsol, trader.tokens, lamports, 0, &arrays);
            send_v1(pad, &trader.wallet, &[ix])
        })
    });
    format!("token {t}: trader {i} buys for {lamports}: {}", outcome(&result))
}

fn sell(world: &mut World, t: usize) -> String {
    if world.sides[t].traders.is_empty() {
        return buy(world, t);
    }
    let i = world.rng.index(world.sides[t].traders.len());
    let trader = clone_trader(&world.sides[t].traders[i]);
    let held = world.pad.token_amount(&trader.tokens);
    let tokens = match world.rng.below(3) {
        0 => held,
        1 => held / 2,
        _ => world.rng.amount(1, held.max(1)),
    };
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_sell(&trader, tokens)));
    format!("token {t}: trader {i} sells {tokens}: {}", outcome(&result))
}

/// What a claim, a collection or a pull moves, from the accounts: the pool's
/// SOL, the token's SOL vault, `bench_fees`, the owner's wallet and Bench's
/// payer; and where the pool stands.
struct Moved {
    pool: u64,
    sale_vault: u64,
    bench: u64,
    owner: u64,
    payer: u64,
    price: u128,
    liquidity: u128,
}

fn moved(world: &mut World, t: usize) -> Moved {
    let payer = world.pad.env.payer.pubkey();
    world.on(t, |pad| {
        let a = pad.dlmm_addresses();
        let (pool, _) = pad.dlmm_pool();
        Moved {
            pool: pad.token_amount(&a.reserve_y),
            sale_vault: pad.env.balance(&sale_vault_pda(&pad.mint)),
            bench: pad.env.balance(&bench_fees_pda()),
            owner: pad.env.balance(&pad.owner.pubkey()),
            payer: pad.env.balance(&payer),
            price: pool.sqrt_price,
            liquidity: pool.liquidity,
        }
    })
}

/// Everything the pool and the token's SOL vault gave up reached the owner
/// and `bench_fees`: nothing else is paid. Of the `fees` the program says it
/// claimed, `bench_fees` got the half it says, which is half rounded down.
/// And Bench's payer, who lent rent, is out only the transaction's `fee`.
fn settled(world: &World, t: usize, before: &Moved, after: &Moved, (fees, bench_fees): (u64, u64), fee: u64, what: &str) {
    let gave = i128::from(before.pool) - i128::from(after.pool) + i128::from(before.sale_vault) - i128::from(after.sale_vault);
    let got = i128::from(after.owner) - i128::from(before.owner) + i128::from(after.bench) - i128::from(before.bench);
    if gave != got {
        world.fail(format!("token {t}, {what}: the pool and the SOL vault gave up {gave}, and the owner and bench_fees received {got}"));
    }
    if bench_fees != fees / 2 || after.bench.checked_sub(before.bench) != Some(bench_fees) {
        world.fail(format!(
            "token {t}, {what}: of {fees} in fees bench_fees gained {}, and the program says {bench_fees}",
            i128::from(after.bench) - i128::from(before.bench)
        ));
    }
    if before.payer.checked_sub(after.payer) != Some(fee) {
        world.fail(format!(
            "token {t}, {what}: Bench's payer is out {}, the fee is {fee}",
            i128::from(before.payer) - i128::from(after.payer)
        ));
    }
}

/// The owner's claim: Bench's half to `bench_fees`, and to the owner their
/// half with everything of theirs that waited in the token's SOL vault.
fn claim(world: &mut World, t: usize) -> String {
    let before = moved(world, t);
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_claim()));
    match &result {
        Ok(meta) => {
            let event = cpi_events::<FeesClaimed>(meta).remove(0);
            let after = moved(world, t);
            settled(world, t, &before, &after, (event.fees_claimed, event.bench_fees), meta.fee, "a claim");
            // The pool paid out the position's fees and nothing else, and
            // stands where it stood.
            if before.pool.checked_sub(after.pool) != Some(event.fees_claimed) {
                world.fail(format!("token {t}: a claim of {} in fees took another amount out of the pool", event.fees_claimed));
            }
            if (after.price, after.liquidity) != (before.price, before.liquidity) {
                world.fail(format!("token {t}: a claim moved the pool"));
            }
            // Everything above the SOL vault's rent was the owner's, and is paid.
            let rent = world.pad.env.rent_exempt(0);
            if after.sale_vault != rent || after.owner.checked_sub(before.owner) != Some(event.paid) {
                world.fail(format!(
                    "token {t}: after a claim that says it paid {} the SOL vault holds {} (its rent is {rent})",
                    event.paid, after.sale_vault
                ));
            }
        }
        Err(failed) => {
            let plain = !world.not_plain.contains_key(&world.sides[t].owner);
            let allowed = if plain {
                vec![bench_code(BenchError::NothingToClaim), bench_code(BenchError::OwnerBelowRent)]
            } else {
                vec![bench_code(BenchError::OwnerNotSystemOwned), bench_code(BenchError::OwnerHasData)]
            };
            if !custom(&result).is_some_and(|code| allowed.contains(&code)) {
                world.fail(format!("token {t}: a claim was refused: {:?}", failed.err));
            }
        }
    }
    if result.is_ok() && world.not_plain.contains_key(&world.sides[t].owner) {
        world.fail(format!("token {t}: a claim paid an owner whose wallet isn't plain"));
    }
    format!("token {t}: the owner claims: {}", outcome(&result))
}

/// Bench's collection, without the owner: Bench's half to `bench_fees`, the
/// owner's half left in the token's SOL vault.
fn collect(world: &mut World, t: usize) -> String {
    let before = moved(world, t);
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_collect()));
    match &result {
        Ok(meta) => {
            let event = cpi_events::<FeesCollected>(meta).remove(0);
            let after = moved(world, t);
            settled(world, t, &before, &after, (event.fees_claimed, event.bench_fees), meta.fee, "a collection");
            if before.pool.checked_sub(after.pool) != Some(event.fees_claimed) {
                world.fail(format!("token {t}: a collection of {} in fees took another amount out of the pool", event.fees_claimed));
            }
            if (after.price, after.liquidity) != (before.price, before.liquidity) {
                world.fail(format!("token {t}: a collection moved the pool"));
            }
            if after.owner != before.owner || after.sale_vault.checked_sub(before.sale_vault) != Some(event.kept) {
                world.fail(format!("token {t}: a collection paid the owner, or didn't leave their {} in the SOL vault", event.kept));
            }
        }
        Err(failed) => {
            if custom(&result) != Some(bench_code(BenchError::NothingToCollect)) {
                world.fail(format!("token {t}: a collection was refused: {:?}", failed.err));
            }
        }
    }
    format!("token {t}: Bench collects: {}", outcome(&result))
}

/// The owner's pull. It lands, whatever the pool's state: with everything
/// out of the position and the price on the floor; with everything out and
/// nothing left to sell, where holders own all but a base unit of the
/// supply, the pool empty and its price where the last buy left it; or
/// leaving a position that holds less than twice the pull's order where it
/// was.
fn pull(world: &mut World, t: usize) -> String {
    let before = moved(world, t);
    let (held, order, pulls) = world.on(t, |pad| {
        // The SOL the position holds: what DLMM Pro pays for taking it out,
        // `liquidity * (price - floor) / 2^64`, rounded down (the SDK's
        // `getAmountsFromLiquidity`).
        // (Nothing where someone pushed the pool below its floor.)
        let liquidity = pad.dlmm_position().unlocked_liquidity;
        let product = U256::mul_u128(liquidity, before.price.saturating_sub(FLOOR_SQRT_PRICE));
        let held = u64::try_from((product.hi << 64) | (product.lo >> 64)).unwrap();
        (held, pad.dlmm_record().unwrap().order_lamports, pad.record().unwrap().pulls)
    });
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_pull()));
    let meta = match &result {
        Ok(meta) => meta,
        Err(failed) => world.fail(format!("token {t}: the owner's pull was refused: {:?}\n{}", failed.err, failed.meta.logs.join("\n"))),
    };
    let event = cpi_events::<Pulled>(meta).remove(0);
    let after = moved(world, t);
    settled(world, t, &before, &after, (event.fees_claimed, event.bench_fees), meta.fee, "a pull");
    // The fees are what DLMM Pro itself says it paid the position.
    let claimed: u64 = cpi_events::<dlmm_pro::events::EvtClaimFee>(meta).iter().map(|claim| claim.amount_y).sum();
    if claimed != event.fees_claimed {
        world.fail(format!("token {t}: DLMM Pro paid {claimed} in fees, and the pull says {}", event.fees_claimed));
    }
    // What is the owner's reached their wallet, or waits in the SOL vault
    // where the wallet couldn't take it: one that isn't plain takes nothing.
    if world.not_plain.contains_key(&world.sides[t].owner) && event.paid != 0 {
        world.fail(format!("token {t}: a pull paid {} to an owner whose wallet isn't plain", event.paid));
    }
    let rent = world.pad.env.rent_exempt(0);
    if after.owner.checked_sub(before.owner) != Some(event.paid) || after.sale_vault.checked_sub(rent) != Some(event.kept) {
        world.fail(format!(
            "token {t}: a pull that says it paid {} and kept {} left the SOL vault with {} (its rent is {rent})",
            event.paid, event.kept, after.sale_vault
        ));
    }
    // Everything out and the price on the floor; everything out with under
    // two base units in the vault to sell, no order and no sale, the pool
    // empty and its price where the last buy left it (`DROP_DIVISOR`: the
    // sale is at most half the vault); or a small position left where it was.
    let taken = held >= 2 * order;
    let emptied = taken && event.tokens_sold == 0;
    let vault = world.on(t, |pad| pad.token_amount(&token_vault_pda(&pad.mint)));
    let expected = if taken && !emptied { FLOOR_SQRT_PRICE } else { before.price };
    if after.price != expected || emptied && (vault >= DROP_DIVISOR || after.liquidity != 0) {
        world.fail(format!(
            "token {t}: a pull of a position that held {held} lamports left the price at {}, {vault} base units in the vault and liquidity {}",
            after.price, after.liquidity
        ));
    }
    let record = world.on(t, |pad| pad.record().unwrap());
    if record.restart_pending || event.restart_pending || record.pulls != pulls + 1 || event.pulls != record.pulls {
        world.fail(format!("token {t}: a pull left the record at {} pulls, restart owed: {}", record.pulls, record.restart_pending));
    }
    let how = match (taken, held) {
        (true, _) if emptied => "everything out, nothing left to sell, and the pool empty",
        (true, _) => "everything out and the price on the floor",
        (false, 0) => "nothing in the position to take",
        (false, _) => "the position holds less than twice the order and stays",
    };
    format!("token {t}: the owner pulls: landed, {how}")
}

/// Anyone sends what `bench_fees` holds above its rent to the treasury: it
/// lands exactly when there is something to send that leaves the treasury, a
/// wallet without data, at or above its own rent minimum.
fn sweep(world: &mut World) -> String {
    let treasury = world.treasury;
    let rent = world.pad.env.rent_exempt(0);
    let above = world.pad.env.balance(&bench_fees_pda()).saturating_sub(rent);
    let due = above > 0 && world.pad.env.balance(&treasury) + above >= rent;
    let result = world.sent(|w| w.pad.env.send(&[sweep_treasury_ix(&treasury)], &[]));
    if result.is_ok() != due {
        world.fail(format!("a sweep with {above} above bench_fees' rent: {}", outcome(&result)));
    }
    // A sweep leaves bench_fees its rent and nothing more.
    if result.is_ok() && world.pad.env.balance(&bench_fees_pda()) != rent {
        world.fail(format!("a sweep left bench_fees {}", world.pad.env.balance(&bench_fees_pda())));
    }
    format!("sweep: {}", outcome(&result))
}

/// The attacker swaps in token `t`'s pool, from a wallet of their own that
/// holds what it buys: `swap_partial_fill` or `swap`, up or down, any amount
/// (one base unit, all it holds, thousands of SOL), to any tick or none,
/// through any of the pool's tick arrays or none. Nothing is expected of the
/// swap itself: it trades like anyone's, and where the pool holds nothing it
/// moves the price for nothing. What must hold is checked after the step,
/// like after every other: above all that a closed sale can still launch
/// and the owner of a live token can still pull.
fn shove(world: &mut World, t: usize) -> String {
    if world.sides[t].shover.is_none() {
        let trader = world.on(t, |pad| pad.trader());
        world.sides[t].shover = Some(trader);
    }
    let trader = clone_trader(world.sides[t].shover.as_ref().unwrap());
    let up = world.rng.chance(50);
    let held = world.pad.token_amount(&trader.tokens);
    let amount = match (up, world.rng.below(4)) {
        (_, 0) => 1,
        (true, 1) => world.rng.amount(1, SOL / 100),
        (true, 2) => world.rng.amount(SOL / 100, SOL),
        (true, _) => world.rng.amount(SOL, 2_000 * SOL),
        (false, 1) => held.max(1),
        (false, _) => world.rng.amount(1, held.max(1)),
    };
    let limit = match world.rng.below(8) {
        0 => None,
        1 => Some(FLOOR_TICK),
        2 => Some(LOWEST_TICK),
        3 => Some(TOP_TICK),
        4 => Some(TOP_TICK - 1),
        5 => Some(FLOOR_TICK - 1 - world.rng.below(5_000) as i32),
        _ => Some(FLOOR_TICK + world.rng.below(200_000) as i32),
    };
    let partial = world.rng.chance(75);
    let named = world.rng.below(6);
    if up {
        // The wrapped SOL to spend appears from nowhere, before the world's
        // SOL is counted.
        world.on(t, |pad| pad.fund_wsol(&trader, amount));
    }
    let result = world.sent(|w| {
        w.on(t, |pad| {
            let a = pad.dlmm_addresses();
            let arrays = match named {
                0 => vec![],
                1 => vec![a.tick_array_lower],
                2 => vec![a.tick_array_upper],
                3 => vec![a.tick_array_lower, a.tick_array_upper],
                4 => vec![a.tick_array_upper, a.tick_array_lower],
                _ => pad.dlmm_swap_arrays(!up),
            };
            let (input, output) = if up { (trader.wsol, trader.tokens) } else { (trader.tokens, trader.wsol) };
            let ix = if partial {
                pad.dlmm_partial_fill_ix(&trader, input, output, amount, limit, &arrays)
            } else {
                pad.dlmm_swap_ix(&trader, input, output, amount, 0, &arrays)
            };
            send_v1(pad, &trader.wallet, &[ix])
        })
    });
    let (price, tick, active) = world.on(t, |pad| {
        let (pool, _) = pad.dlmm_pool();
        (pool.sqrt_price, pool.tick_current_id, pool.liquidity)
    });
    let how = if partial { format!("a partial fill to {limit:?}") } else { "a swap".to_string() };
    let stands = match price.cmp(&FLOOR_SQRT_PRICE) {
        std::cmp::Ordering::Less => "below its floor",
        std::cmp::Ordering::Equal if tick < FLOOR_TICK => "on its floor's price in the tick below",
        std::cmp::Ordering::Equal => "on its floor",
        std::cmp::Ordering::Greater => "above its floor",
    };
    let live = world.phase(t) == SalePhase::Live;
    format!(
        "token {t}: the attacker swaps {} {}: {}, {amount} offered in {how} through arrays {named}; the pool stands {stands} with {active} active, its wallet holds {}",
        if up { "up" } else { "down" },
        if live { "in a live pool" } else { "before the second step" },
        outcome(&result),
        world.pad.token_amount(&trader.tokens)
    )
}

/// Bench's instructions anyone may send: the only ones the attacker may land.
const PERMISSIONLESS: [&str; 6] =
    ["dlmm_create_pool", "dlmm_launch", "payout", "close_ticket", "dlmm_collect_fees", "sweep_treasury"];

/// Any of Bench's instructions for token `t`, with every signer the attacker
/// and up to two other accounts swapped for any account of the world. It may
/// land only an instruction anyone may send.
fn attack(world: &mut World, t: usize) -> String {
    let attacker = world.attacker.pubkey();
    let attacker_tokens = world.attacker_tokens[t];
    let depositors: Vec<Pubkey> = world.sides[t].depositors.iter().map(|wallet| wallet.pubkey()).collect();
    // The ticket to close, its rent to the attacker: a depositor's, or the
    // attacker's own where nobody has deposited.
    let ticket_of = if depositors.is_empty() { attacker } else { depositors[ticket_holder(world, t)] };
    let candidates = world.on(t, |pad| {
        let mint = pad.mint;
        let owner = pad.owner.pubkey();
        let mut candidates: Vec<(&str, Vec<Instruction>)> = vec![
            ("deposit", vec![deposit_ix(&attacker, &attacker, &owner, &mint, MIN_DEPOSIT)]),
            ("withdraw", vec![withdraw_ix(&attacker, &attacker, &owner, &mint)]),
            ("close_ticket", vec![close_ticket_ix(&attacker, &ticket_pda(&mint, &ticket_of))]),
            ("close_sale", vec![close_sale_ix(&owner)]),
            ("dlmm_create_pool", vec![pad.dlmm_create_pool_ix(&attacker, DLMM_RENT_BUDGET)]),
            ("dlmm_launch", vec![pad.dlmm_launch_ix(&attacker)]),
            ("dlmm_claim_fees", vec![pad.dlmm_claim_fees_ix(&attacker)]),
            ("dlmm_collect_fees", vec![pad.dlmm_collect_fees_ix(&attacker)]),
            ("sweep_treasury", vec![sweep_treasury_ix(&attacker)]),
        ];
        if pad.record().is_some() {
            // A depositor's payout, to the attacker's own token account.
            let pairs: Vec<common::payouts::Three> = depositors.iter().take(3).map(|depositor| (ticket_pda(&mint, depositor), *depositor, attacker_tokens)).collect();
            candidates.push(("payout", vec![payout_ix(pad, &pairs)]));
            if pad.env.pull_keys(&owner).is_some() {
                // The pull behind the owner's own passkey approval of it,
                // which the attacker has got hold of.
                let (check, approval) = pad.pull_approval(&Opts::default());
                candidates.push(("dlmm_withdraw_all", vec![check, pad.dlmm_withdraw_all_ix(&attacker, approval)]));
            }
        }
        candidates
    });
    let (name, mut ixs) = candidates[world.rng.index(candidates.len())].clone();
    // Bench's instruction is the last one of each candidate.
    let ix = ixs.last_mut().unwrap();
    for meta in ix.accounts.iter_mut().filter(|meta| meta.is_signer) {
        meta.pubkey = attacker;
    }
    let world_accounts = world_accounts(world);
    for _ in 0..world.rng.below(3) {
        let at = world.rng.index(ix.accounts.len());
        if !ix.accounts[at].is_signer {
            ix.accounts[at].pubkey = world_accounts[world.rng.index(world_accounts.len())];
        }
    }
    let attacker_key = world.attacker.insecure_clone();
    let before = world.pad.env.balance(&attacker);
    let result = world.sent(|w| send_v1(&mut w.pad, &attacker_key, &ixs));
    let after = world.pad.env.balance(&attacker);
    if after > before {
        world.fail(format!("the attacker's {name} left it {} lamports richer", after - before));
    }
    if result.is_ok() && !PERMISSIONLESS.contains(&name) {
        world.fail(format!("the attacker landed {name}, which isn't anyone's to send"));
    }
    format!("token {t}: the attacker sends {name}: {}", outcome(&result))
}

/// Every account the world knows of.
fn world_accounts(world: &World) -> Vec<Pubkey> {
    let mut accounts = vec![
        world.pad.env.payer.pubkey(),
        world.pad.env.admin.pubkey(),
        world.attacker.pubkey(),
        world.treasury,
        global_pda(),
        bench_fees_pda(),
        dlmm_settings_pda(),
        dlmm_config(),
        dlmm_pool_creator(),
        bench_event_authority(),
        SYSTEM_PROGRAM_ID,
        TOKEN_PROGRAM_ID,
        TOKEN_2022,
        ATA_PROGRAM,
        PROGRAM_ID,
        WSOL,
        DLMM_PRO,
        DLMM_POOL_AUTHORITY,
        dlmm_event_authority(),
        MEMO,
    ];
    accounts.extend(&world.attacker_tokens);
    for side in &world.sides {
        let token_state = token_state_pda(&side.owner);
        let a = DlmmAddresses::of(&side.mint, &token_state);
        accounts.extend([side.owner, side.mint, token_state, pull_keys_pda(&side.owner)]);
        accounts.extend([token_vault_pda(&side.mint), sale_vault_pda(&side.mint), pull_wsol_pda(&side.mint)]);
        accounts.extend([a.dlmm_pool, a.launch_record, a.payout_vault, a.launch_payer, a.launch_wsol]);
        accounts.extend([a.position_nft_mint, a.position_nft_account, a.position, a.pool, a.oracle]);
        accounts.extend([a.reserve_x, a.reserve_y, a.tick_array_lower, a.tick_array_upper, a.bitmap_extension]);
        accounts.extend([a.order_nft_mint, a.order_nft_account, a.limit_order]);
        for wallet in &side.depositors {
            accounts.push(wallet.pubkey());
            accounts.push(ticket_pda(&side.mint, &wallet.pubkey()));
        }
        accounts.extend(side.destinations.values());
        accounts.extend(side.traders.iter().chain(&side.shover).flat_map(|trader| [trader.wallet.pubkey(), trader.tokens, trader.wsol]));
    }
    accounts
}

// ------------------------------------------------------------------ the invariants

/// Where each token's launch stands: its sale's phase as the program treats
/// it (`World::effective_phase`), and whether its pool has been created.
fn launches(world: &mut World) -> Vec<(Option<SalePhase>, bool)> {
    (0..world.sides.len()).map(|t| (world.effective_phase(t), world.on(t, |pad| pad.dlmm_record().is_some()))).collect()
}

/// The invariants, after a step. `launches_before` is where the launches
/// stood before it, the two balances what `bench_fees` and the treasury held.
fn check(world: &mut World, launches_before: &[(Option<SalePhase>, bool)], bench_fees_before: u64, treasury_before: u64, action: &str) {
    // A wallet that isn't plain holds exactly what it held when it stopped
    // being one: Bench pays nothing into it.
    let changed: Vec<String> = world
        .not_plain
        .iter()
        .filter(|(wallet, held)| world.pad.env.balance(wallet) != **held)
        .map(|(wallet, held)| format!("{wallet} held {held} and holds {}", world.pad.env.balance(wallet)))
        .collect();
    if !changed.is_empty() {
        world.fail(format!("wallets that aren't plain changed: {}", changed.join("; ")));
    }
    for t in 0..world.sides.len() {
        let (mint, owner) = (world.sides[t].mint, world.sides[t].owner);
        let (state, record, dlmm_record) = world.on(t, |pad| (pad.state(), pad.record(), pad.dlmm_record()));
        let accounts = token_accounts(world, &mint);

        // Every token accounted for, and none made.
        let held: u128 = accounts.iter().map(|(_, _, amount)| u128::from(*amount)).sum();
        let mint_account = world.pad.env.svm.get_account(&mint).unwrap();
        let supply = u64::from_le_bytes(mint_account.data[36..44].try_into().unwrap());
        if held != u128::from(TOTAL_SUPPLY) || supply != TOTAL_SUPPLY {
            world.fail(format!("token {t}: {held} tokens in accounts, supply {supply}"));
        }
        // No token ever reaches the owner.
        if let Some((account, _, amount)) = accounts.iter().find(|(_, holder, amount)| *holder == owner && *amount > 0) {
            world.fail(format!("token {t}: the owner holds {amount} in {account}"));
        }
        // The attacker never holds a token.
        if accounts.iter().any(|(_, holder, amount)| *holder == world.attacker.pubkey() && *amount > 0) {
            world.fail(format!("token {t}: the attacker holds tokens"));
        }

        // Live exactly once it has a launch record, which names DLMM Pro and
        // owes no restart.
        match (state.phase, &record) {
            (SalePhase::Live, Some(record)) if record.amm == AMM_DLMM_PRO && !record.restart_pending && dlmm_record.is_some() => {}
            (SalePhase::Live, _) => world.fail(format!("token {t}: live without a launch record on DLMM Pro that owes no restart")),
            (_, Some(_)) => world.fail(format!("token {t}: a launch record before it is live")),
            (_, None) => {}
        }
        // Its pool is created, and it goes live, only out of a closed sale
        // whose close hasn't lapsed: whoever sends the launch, nobody
        // launches a sale its owner left open.
        let (phase_before, pool_before) = launches_before[t];
        let moved_on = dlmm_record.is_some() && !pool_before || state.phase == SalePhase::Live && phase_before != Some(SalePhase::Live);
        if moved_on && !matches!(phase_before, Some(SalePhase::Closed) | None) {
            world.fail(format!("token {t}: its launch moved on although its sale was {phase_before:?}"));
        }

        if state.phase != SalePhase::Live {
            // Before the launch's first step every token is in the vault;
            // from then until the second, all but the guard the first step
            // put into the pool, whatever anyone did there since.
            let vault = world.pad.token_amount(&token_vault_pda(&mint));
            let expected = if dlmm_record.is_some() { TOTAL_SUPPLY - GUARD_TOKENS_IN } else { TOTAL_SUPPLY };
            if vault != expected {
                world.fail(format!("token {t} before its launch: the vault holds {vault}, not {expected}"));
            }
            // The sale vault holds its rent and the deposits; the tickets add up.
            let sale_vault = world.pad.env.balance(&sale_vault_pda(&mint));
            let rent = world.pad.env.rent_exempt(0);
            let tickets = tickets(world, &mint);
            let committed: u64 = tickets.iter().map(|ticket| ticket.amount).sum();
            let depositors = tickets.iter().filter(|ticket| ticket.amount > 0).count() as u32;
            if sale_vault != rent + state.presale_total || committed != state.presale_total || depositors != state.depositors {
                world.fail(format!(
                    "token {t}: sale vault {sale_vault} (rent {rent}), presale total {}, tickets {committed}, depositors {} counted {depositors}",
                    state.presale_total, state.depositors
                ));
            }
        } else {
            // Payouts never exceed what the launch bought.
            let bought = record.as_ref().unwrap().tokens_bought;
            let payout_vault = payout_vault_pda(&mint);
            let in_vault = if world.pad.exists(&payout_vault) { world.pad.token_amount(&payout_vault) } else { 0 };
            let paid = world.sides[t].paid;
            if paid > bought || paid + in_vault > bought {
                world.fail(format!("token {t}: paid {paid} and {in_vault} in the vault, of {bought} bought"));
            }
            // Until the last payout the vault holds all that isn't paid yet;
            // the last one sends the flooring's dust to the token vault and
            // leaves only the tokens that wait for wallets handed to another
            // program, which the record counts.
            let all_paid = record.as_ref().unwrap().unpaid_tickets == 0;
            let parked = world.sides[t].parked;
            if world.pad.exists(&payout_vault) && !all_paid && paid + in_vault != bought {
                world.fail(format!("token {t}: paid {paid} and {in_vault} in the vault, of {bought} bought"));
            }
            if record.as_ref().unwrap().parked_tokens != parked || parked > in_vault || all_paid && in_vault != parked {
                world.fail(format!(
                    "token {t}: {parked} tokens wait, the record counts {} and the vault holds {in_vault} (everyone paid: {all_paid})",
                    record.as_ref().unwrap().parked_tokens
                ));
            }
            // The sale is all accounted for (step 15): what the launch bought
            // with, the refunds paid, and those still owed, which the fill book
            // holds beside its rent until the last payout closes it.
            let filled = record.as_ref().unwrap().filled_total;
            let book = world.on(t, |pad| pad.fill_book());
            let owed = book.as_ref().map_or(0, |book| book.refunds);
            let refunded = world.sides[t].refunded;
            let waiting = world.sides[t].waiting;
            if u128::from(filled) + u128::from(refunded) + u128::from(waiting) + u128::from(owed)
                != u128::from(state.presale_total)
            {
                world.fail(format!(
                    "token {t}: the launch bought with {filled}, {refunded} was refunded, {waiting} waits and {owed} is owed, of a sale of {}",
                    state.presale_total
                ));
            }
            if book.is_some() {
                let address = world.on(t, |pad| pad.fill_book_address());
                let held = world.pad.env.balance(&address);
                let rent = world.pad.env.rent_exempt(bench::FillBook::SPACE);
                if held != rent + owed {
                    world.fail(format!("token {t}: the fill book holds {held}, its rent {rent} and {owed} owed"));
                }
            }
        }

        // A closed sale can launch, now, until its close lapses: both steps
        // in one transaction while it has no pool, the second step once it
        // has, whatever anyone did in that pool since the first.
        let payer = world.pad.env.payer.insecure_clone();
        if state.phase == SalePhase::Closed && world.effective_phase(t) == Some(SalePhase::Closed) {
            let created = dlmm_record.is_some();
            let result = world.on_a_copy(t, |pad| {
                if created {
                    try_dlmm_launch(pad, &payer)
                } else {
                    try_dlmm_launch_in_one(pad, &payer, DLMM_RENT_BUDGET)
                }
            });
            if let Err(failed) = &result {
                world.fail(format!(
                    "token {t}: its closed sale can't launch (its pool created: {created}): {:?}\n{}",
                    failed.err,
                    failed.meta.logs.join("\n")
                ));
            }
        }

        // Its pool, from the launch's first step on: closed to everyone but
        // the token state, its target not reached, and with nothing active
        // wherever its price is below its floor (a price moves there only
        // through nothing, for nothing).
        if dlmm_record.is_none() {
            continue;
        }
        let token_state = token_state_pda(&owner);
        let (pool, access) = world.on(t, |pad| pad.dlmm_pool());
        let closed = access.whitelisted_add_liquidity == token_state
            && access.whitelisted_remove_liquidity == token_state
            && access.whitelisted_swap == Pubkey::default()
            && access.slots[1].1[0] == 0;
        if !closed || pool.init_sqrt_price != FLOOR_SQRT_PRICE {
            world.fail(format!("token {t}: its pool is open to others"));
        }
        if pool.sqrt_price < FLOOR_SQRT_PRICE && pool.liquidity != 0 {
            world.fail(format!("token {t}: its pool is below its floor with {} active", pool.liquidity));
        }
        if state.phase == SalePhase::Live {
            // The owner can pull, now.
            let result = world.on_a_copy(t, |pad| pad.try_dlmm_pull());
            if let Err(failed) = &result {
                world.fail(format!("token {t}: the owner can't pull: {:?}\n{}", failed.err, failed.meta.logs.join("\n")));
            }
        } else {
            // Between the launch's two steps the position holds the guard,
            // all of it: nobody but the token state takes liquidity out.
            let position = world.on(t, |pad| pad.dlmm_position());
            if position.unlocked_liquidity != GUARD_LIQUIDITY {
                world.fail(format!(
                    "token {t}: its position holds {} before the launch's second step, not the guard",
                    position.unlocked_liquidity
                ));
            }
        }
    }

    // Bench's fees: in only through a claim, a collection (anyone's, so the
    // attacker's too) or a pull; out only to the treasury, all of it.
    let bench_fees = world.pad.env.balance(&bench_fees_pda());
    let treasury = world.pad.env.balance(&world.treasury);
    let fee_action = ["claims", "collects", "pulls", "the attacker sends dlmm_collect_fees"].iter().any(|kind| action.contains(kind));
    if bench_fees > bench_fees_before && !fee_action {
        world.fail(format!("bench_fees grew by {} in: {action}", bench_fees - bench_fees_before));
    }
    if bench_fees < bench_fees_before {
        let out = bench_fees_before - bench_fees;
        if treasury != treasury_before + out {
            world.fail(format!(
                "{out} left bench_fees, and the treasury gained {}",
                i128::from(treasury) - i128::from(treasury_before)
            ));
        }
    }
}

/// While a sale is open, every depositor can take their whole deposit back:
/// tried on a copy of the world.
fn every_depositor_can_withdraw(world: &mut World, t: usize) {
    // Open, or closed for 7 days without a launch.
    if world.effective_phase(t) != Some(SalePhase::Open) {
        return;
    }
    let mint = world.sides[t].mint;
    let owner = world.sides[t].owner;
    let depositors: Vec<Keypair> = world.sides[t].depositors.iter().map(|wallet| wallet.insecure_clone()).collect();
    let mut svm = world.pad.env.svm.clone();
    let payer = world.pad.env.payer.insecure_clone();
    for wallet in &depositors {
        let Some(ticket) = world.on(t, |pad| pad.ticket(&wallet.pubkey())) else { continue };
        if ticket.amount == 0 || world.not_plain.contains_key(&wallet.pubkey()) {
            continue;
        }
        let before = svm.get_account(&wallet.pubkey()).map_or(0, |account| account.lamports);
        let ix = withdraw_ix(&payer.pubkey(), &wallet.pubkey(), &owner, &mint);
        let tx = Transaction::new_signed_with_payer(&[ix], Some(&payer.pubkey()), &[&payer, wallet], svm.latest_blockhash());
        let result = svm.send_transaction(tx);
        svm.expire_blockhash();
        let after = svm.get_account(&wallet.pubkey()).map_or(0, |account| account.lamports);
        if result.is_err() || after != before + ticket.amount {
            world.fail(format!(
                "token {t}: a depositor of {} couldn't take it back: {:?}, got {}",
                ticket.amount,
                result.err().map(|failed| failed.err),
                after.saturating_sub(before)
            ));
        }
    }
}

/// The depositors still owed a payout: their ticket holds a deposit, not a
/// refund that waits or tokens that do. (A paid ticket closes; LiteSVM still
/// answers for its address, with no data.)
fn unpaid(world: &mut World, t: usize) -> Vec<Keypair> {
    let depositors: Vec<Keypair> = world.sides[t].depositors.iter().map(|wallet| wallet.insecure_clone()).collect();
    depositors
        .into_iter()
        .filter(|wallet| {
            world
                .on(t, |pad| pad.ticket(&wallet.pubkey()))
                .is_some_and(|ticket| ticket.amount > 0 && ticket.seal != REFUND_WAITING && ticket.tokens_waiting().is_none())
        })
        .collect()
}

/// After a launch, everyone not yet paid can be: on a copy of the world, batches of
/// five pay them all, the payout vault closes unless tokens wait in it, and
/// the fill book and its orders close, every refund paid.
fn everyone_can_be_paid(world: &mut World, t: usize) {
    if world.phase(t) != SalePhase::Live {
        return;
    }
    let mint = world.sides[t].mint;
    let unpaid = unpaid(world, t);
    let (book, orders) = world.on(t, |pad| (pad.fill_book_address(), pad.fill_orders_address()));
    let saved = world.pad.env.svm.clone();
    let payer = world.pad.env.payer.insecure_clone();
    for batch in unpaid.chunks(5) {
        let mut pairs = Vec::new();
        for wallet in batch {
            let destination = match world.sides[t].destinations.get(&wallet.pubkey()) {
                Some(account) => *account,
                None => world.on(t, |pad| associated_account_of(pad, &mint, &wallet.pubkey())),
            };
            pairs.push(world.on(t, |pad| pair(pad, &wallet.pubkey(), &destination)));
        }
        if let Err(failed) = world.on(t, |pad| payout(pad, &payer, &pairs)) {
            world.fail(format!("token {t}: the depositors left couldn't all be paid: {:?}", failed.err));
        }
    }
    let closed = !world.pad.exists(&payout_vault_pda(&mint));
    let book_closed = !world.pad.exists(&book) && !world.pad.exists(&orders);
    // Tokens that wait for a wallet handed to another program keep the
    // payout vault open, until that wallet's own claim.
    let waiting = world.on(t, |pad| pad.record().unwrap().parked_tokens);
    world.pad.env.svm = saved;
    if closed != (waiting == 0) {
        world.fail(format!("token {t}: everyone was paid, {waiting} tokens wait, and the payout vault is closed: {closed}"));
    }
    if !book_closed {
        world.fail(format!("token {t}: everyone was paid, and the fill book is still open"));
    }
}

// ------------------------------------------------------------------ the test

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|value| value.parse().ok()).unwrap_or(default)
}

fn first_seed() -> u64 {
    match std::env::var("BENCH_SEQUENCES_SEED").ok().as_deref() {
        Some("random") => std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64,
        Some(seed) => seed.parse().expect("BENCH_SEQUENCES_SEED: a number or `random`"),
        None => 20_261_113,
    }
}

#[test]
fn random_sequences_keep_every_invariant() {
    let (sequences, steps, first) = (env_u64("BENCH_SEQUENCES", 3), env_u64("BENCH_SEQUENCES_STEPS", 80), first_seed());
    let mut landed = BTreeMap::<String, u64>::new();
    for n in 0..sequences {
        let seed = first.wrapping_add(n);
        // Said first, so a panic in a helper still names its seed.
        println!("seed {seed}: begins");
        let mut world = World::new(seed);
        for _ in 0..steps {
            let launches_before = launches(&mut world);
            let bench_fees_before = world.pad.env.balance(&bench_fees_pda());
            let treasury_before = world.pad.env.balance(&world.treasury);
            let action = step(&mut world);
            world.log.push(action.clone());
            check(&mut world, &launches_before, bench_fees_before, treasury_before, &action);
            if world.rng.chance(20) {
                let t = world.rng.index(world.sides.len());
                every_depositor_can_withdraw(&mut world, t);
            }
            // What landed, by kind: the words after "token n:" without whose
            // turn it was and the amounts.
            let what = action.split_once(": ").map_or(action.as_str(), |(head, rest)| if head.starts_with("token") { rest } else { head });
            let what = what.split(':').next().unwrap_or(what);
            let kind: String = what
                .split(' ')
                .filter(|word| !word.chars().next().is_some_and(|c| c.is_ascii_digit()))
                .collect::<Vec<_>>()
                .join(" ");
            if action.ends_with("landed") || action.contains("landed,") {
                *landed.entry(kind).or_default() += 1;
            }
            for (how, what) in [
                ("stands below its floor", "the attacker's swaps that left a pool below its floor"),
                ("in the tick below", "the attacker's swaps that left a pool on its floor's price in the tick below"),
                ("wallet is made", "wallets made something else than plain"),
                ("and stays", "pulls that left a position below twice the order"),
                ("nothing in the position", "pulls that found nothing in the position"),
                ("nothing left to sell", "pulls that found nothing left to sell"),
            ] {
                if action.contains(how) {
                    *landed.entry(what.into()).or_default() += 1;
                }
            }
        }
        for t in 0..world.sides.len() {
            everyone_can_be_paid(&mut world, t);
        }
        let phases: Vec<String> = (0..world.sides.len()).map(|t| format!("{:?}", world.phase(t))).collect();
        println!("seed {seed}: {steps} steps, the tokens end {}", phases.join(" and "));
    }
    println!("landed, by kind: {landed:?}");
}
