//! Random sequences of actions on Bench's program, with its invariants checked
//! after every step (step 10, part 2). The plan's fallback for Anchor's
//! fuzzer: Crucible 0.2 can't load Bench's SBPF v3 build (spike, 2026-11-13).
//!
//! A world: Bench's program, DAMM v2 and Metaplex in LiteSVM, and two tokens,
//! each with its owner (with a registered passkey), depositors, traders and an
//! outside liquidity provider; and an attacker. A sequence of actions, all of
//! it drawn from one seed, runs against that world: deposits, withdrawals,
//! ticket closes, the close and the launch, payouts, buys and sells, outside
//! liquidity, fee claims and collections, pulls, holders selling toward the
//! minimum and the restart, the treasury sweep, time passing (a closed sale
//! lapses after 7 days), and the attacker's instructions: ten of Bench's, with
//! every signer the attacker's own and up to two other accounts swapped for any
//! account of the world.
//!
//! After every step:
//! - each mint's 21,000,000 tokens are all in token accounts, and its supply
//!   is unchanged; no token reaches an owner or the attacker;
//! - before the launch, every token is in the program's vault; while the sale
//!   isn't live, the sale vault holds its rent plus what is deposited, the
//!   tickets add up to that, and the depositors are counted right;
//! - payouts never exceed what the launch bought, and the payout vault plus
//!   what was paid out is all of it.
//!
//! After each action, by its kind:
//! - deposits and withdrawals land exactly while the sale is open (a lapsed
//!   close counts), a closed sale launches, and the owner of a live token can
//!   always pull, except while a restart is owed;
//! - each depositor's payout is exactly their share, rounded down;
//! - a pull either reaches the pool's minimum and restarts, or sold exactly
//!   half the vault and owes the restart; a restart lands within its reach and
//!   ends at the minimum;
//! - in a claim, a collection and a pull, what the pool and the token's SOL
//!   vault gave up reaches the owner and `bench_fees`, and Bench gets exactly
//!   half the fees, rounded down; `bench_fees` grows in nothing else, and a
//!   sweep leaves it its rent, the rest reaching the treasury;
//! - around every transaction, the SOL of the whole world falls by exactly its
//!   fee (by nothing for one refused before it runs);
//! - the attacker lands only instructions anyone may send, and never ends a
//!   step with more SOL.
//!
//! And now and then, on a copy of the world: while a sale is open, every
//! depositor can take their whole deposit back; at the end of a sequence,
//! everyone not yet paid can be.
//!
//! `BENCH_SEQUENCES=<n>` sequences (default 3), `BENCH_SEQUENCES_STEPS=<n>`
//! steps each (default 60), from `BENCH_SEQUENCES_SEED=<u64>` (default fixed)
//! or `random`. A failure names its seed and the steps so far: run it again
//! with that seed to replay it exactly. (Keys are random; no amount or
//! outcome depends on an address.)

mod common;

use anchor_lang::{AccountDeserialize, Discriminator};
use bench::{BenchError, SalePhase, Ticket, TOTAL_SUPPLY};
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
use std::collections::BTreeMap;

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
    /// The outside liquidity provider, once they have a position.
    outsider: Option<Trader>,
    /// Each depositor's token account for this token, once it exists.
    destinations: BTreeMap<Pubkey, Pubkey>,
    /// Tokens paid out so far, as the destinations received them.
    paid: u64,
    /// Whether anyone but the owner has liquidity in the pool.
    outside_liquidity: bool,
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
}

impl World {
    fn new(seed: u64) -> Self {
        let mut pad = Launchpad::damm_new();
        let first = Side::new(None, pad.owner.pubkey(), pad.mint);
        let (other, _) = pad.other_token(32, &[]);
        let (owner, mint) = (other.owner.pubkey(), other.mint);
        let second = Side::new(Some(other), owner, mint);
        let treasury = pad.env.global().treasury;
        let attacker = Keypair::new();
        pad.env.svm.airdrop(&attacker.pubkey(), 100 * LAMPORTS_PER_SOL).unwrap();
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
            outsider: None,
            destinations: BTreeMap::new(),
            paid: 0,
            outside_liquidity: false,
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

// ------------------------------------------------------------------ the actions

/// One step: a token, and an action its phase allows, or now and then one it
/// doesn't. Returns what was done, for the log.
fn step(world: &mut World) -> String {
    let t = world.rng.index(world.sides.len());
    let phase = world.phase(t);
    let roll = world.rng.below(100);
    let restart_owed = phase == SalePhase::Live && world.on(t, |pad| pad.record().is_some_and(|record| record.restart_pending));
    match phase {
        // While a restart is owed, holders sell heavily, which brings the
        // price back towards the minimum, and `reseed` is tried more often.
        _ if restart_owed && roll < 25 => sell_toward_minimum(world, t),
        _ if restart_owed && roll < 40 => reseed(world, t),
        _ if roll < 6 => advance(world),
        _ if roll < 14 => attack(world, t),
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
            64..=67 => outside_liquidity(world, t),
            68..=75 => claim(world, t),
            76..=81 => collect(world, t),
            82..=89 => pull(world, t),
            90..=94 => reseed(world, t),
            _ => sweep(world),
        },
    }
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
        world.pad.env.svm.airdrop(&wallet.pubkey(), 2_000 * LAMPORTS_PER_SOL).unwrap();
        world.sides[t].depositors.push(wallet);
    }
    let d = if new { world.sides[t].depositors.len() - 1 } else { world.rng.index(world.sides[t].depositors.len()) };
    let amount = world.rng.amount(MIN_DEPOSIT / 2, 300 * LAMPORTS_PER_SOL);
    let wallet = world.sides[t].depositors[d].insecure_clone();
    // Allowed exactly while the sale is open (a lapsed close counts), from the
    // minimum, with an approval that expires after the ticket's last one.
    let phase = world.effective_phase(t);
    let fresh = world.on(t, |pad| pad.ticket(&wallet.pubkey())).is_none_or(|ticket| ticket.last_approval_expires_at < world.pad.env.now() + 600)
        && world.pad.env.balance(&wallet.pubkey()) >= amount + LAMPORTS_PER_SOL / 100;
    let result = world.sent(|w| w.on(t, |pad| pad.deposit_from(&wallet, amount)));
    match (phase, &result) {
        (Some(SalePhase::Open), Err(failed)) if amount >= MIN_DEPOSIT && fresh => {
            world.fail(format!("token {t}: an allowed deposit of {amount} was refused: {:?}", failed.err))
        }
        (Some(SalePhase::Closed | SalePhase::Live), Ok(_)) => world.fail(format!("token {t}: a deposit landed while the sale wasn't open")),
        (_, Ok(_)) if amount < MIN_DEPOSIT => world.fail(format!("token {t}: a deposit of {amount}, below the minimum, landed")),
        _ => {}
    }
    format!("token {t}: depositor {d} deposits {amount}: {}", outcome(&result))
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
    match (phase, &result) {
        (Some(SalePhase::Open), Err(failed)) if held > 0 => {
            world.fail(format!("token {t}: a depositor of {held} couldn't withdraw while the sale was open: {:?}", failed.err))
        }
        (Some(SalePhase::Closed | SalePhase::Live), Ok(_)) => world.fail(format!("token {t}: a withdrawal landed while the sale wasn't open")),
        _ => {}
    }
    format!("token {t}: depositor {d} withdraws: {}", outcome(&result))
}

fn close_ticket(world: &mut World, t: usize) -> String {
    if world.sides[t].depositors.is_empty() {
        return advance(world);
    }
    let d = world.rng.index(world.sides[t].depositors.len());
    let (mint, depositor) = (world.sides[t].mint, world.sides[t].depositors[d].pubkey());
    let payer = world.pad.env.payer.pubkey();
    let ix = close_ticket_ix(&payer, &ticket_pda(&mint, &depositor));
    let result = world.sent(|w| w.pad.env.send(&[ix], &[]));
    format!("token {t}: depositor {d}'s ticket closed: {}", outcome(&result))
}

fn close(world: &mut World, t: usize) -> String {
    world.on(t, |pad| pad.register_pull_key());
    let result = world.sent(|w| w.on(t, |pad| pad.try_close()));
    format!("token {t}: the owner closes the sale: {}", outcome(&result))
}

fn launch(world: &mut World, t: usize) -> String {
    let phase = world.effective_phase(t);
    let payer = world.pad.env.payer.insecure_clone();
    let result = world.sent(|w| w.on(t, |pad| try_launch(pad, &payer, RENT_BUDGET)));
    if phase == Some(SalePhase::Closed) {
        if let Err(failed) = &result {
            world.fail(format!("token {t}: a closed sale's launch was refused: {:?}", failed.err));
        }
    }
    format!("token {t}: launch: {}", outcome(&result))
}

fn payout_batch(world: &mut World, t: usize) -> String {
    let unpaid = unpaid(world, t);
    if unpaid.is_empty() {
        return buy(world, t);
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
    // Each depositor gets exactly their share: their deposit's part of what
    // the launch bought, rounded down.
    let (state, record) = world.on(t, |pad| (pad.state(), pad.record().unwrap()));
    let owed: Vec<u64> = unpaid[..count]
        .iter()
        .map(|wallet| world.on(t, |pad| pad.ticket(&wallet.pubkey())).map_or(0, |ticket| ticket.amount))
        .map(|deposit| share(deposit, record.tokens_bought, state.presale_total))
        .collect();
    let before: Vec<u64> = pairs.iter().map(|(_, to)| world.pad.token_amount(to)).collect();
    let payer = world.pad.env.payer.insecure_clone();
    let result = world.sent(|w| w.on(t, |pad| payout(pad, &payer, &pairs)));
    let after: Vec<u64> = pairs.iter().map(|(_, to)| world.pad.token_amount(to)).collect();
    for i in 0..pairs.len() {
        let got = after[i] - before[i];
        if result.is_ok() && got != owed[i] {
            world.fail(format!("token {t}: a depositor was paid {got} tokens, their share is {}", owed[i]));
        }
        world.sides[t].paid += got;
    }
    format!("token {t}: payout of {count}: {}", outcome(&result))
}

/// A trader of token `t`: a new one now and then.
fn trader(world: &mut World, t: usize) -> usize {
    if world.sides[t].traders.len() < 4 && (world.sides[t].traders.is_empty() || world.rng.chance(30)) {
        let trader = world.on(t, |pad| pad.trader());
        world.pad.env.svm.airdrop(&trader.wallet.pubkey(), 100 * LAMPORTS_PER_SOL).unwrap();
        world.sides[t].traders.push(trader);
    }
    world.rng.index(world.sides[t].traders.len())
}

fn buy(world: &mut World, t: usize) -> String {
    let i = trader(world, t);
    let lamports = world.rng.amount(10_000, 500 * LAMPORTS_PER_SOL);
    let trader = clone_trader(&world.sides[t].traders[i]);
    world.on(t, |pad| pad.fund_wsol(&trader, lamports));
    let result = world.sent(|w| {
        w.on(t, |pad| {
            let ix = pad.swap_ix(&trader, trader.wsol, trader.tokens, lamports);
            send_with_budget(&mut pad.env, &trader.wallet, ix)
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
    let result = world.sent(|w| w.on(t, |pad| pad.try_sell(&trader, tokens)));
    format!("token {t}: trader {i} sells {tokens}: {}", outcome(&result))
}

/// While a restart is owed, the trader holding the most tokens sells what
/// brings the price close to the pool's minimum: short of it by a random gap,
/// sometimes within `reseed`'s finishing sell (0.1% of the vault), sometimes
/// not. (Selling past the minimum is refused; this is how holders' selling
/// brings it within reach, as `tests/reseed.rs` does.)
fn sell_toward_minimum(world: &mut World, t: usize) -> String {
    let held: Vec<u64> = world.sides[t].traders.iter().map(|trader| world.pad.token_amount(&trader.tokens)).collect();
    let Some((i, &most)) = held.iter().enumerate().max_by_key(|(_, held)| **held) else {
        return buy(world, t);
    };
    let (needed, vault) = world.on(t, |pad| (pad.tokens_to_minimum(), pad.token_amount(&token_vault_pda(&pad.mint))));
    let gap = vault / world.rng.amount(500, 50_000);
    let tokens = needed.saturating_sub(gap).min(most);
    let trader = clone_trader(&world.sides[t].traders[i]);
    let result = world.sent(|w| w.on(t, |pad| pad.try_sell(&trader, tokens)));
    format!("token {t}: trader {i} sells {tokens} toward the minimum: {}", outcome(&result))
}

fn outside_liquidity(world: &mut World, t: usize) -> String {
    if world.sides[t].outsider.is_some() {
        return buy(world, t);
    }
    // The outsider buys tokens, then puts them with SOL of their own into a
    // position of their own, a little less than they are worth.
    let outsider = world.on(t, |pad| pad.trader());
    world.pad.env.svm.airdrop(&outsider.wallet.pubkey(), 100 * LAMPORTS_PER_SOL).unwrap();
    let lamports = world.rng.amount(LAMPORTS_PER_SOL / 10, 50 * LAMPORTS_PER_SOL);
    world.on(t, |pad| pad.fund_wsol(&outsider, lamports));
    let bought = world.sent(|w| {
        w.on(t, |pad| {
            let ix = pad.swap_ix(&outsider, outsider.wsol, outsider.tokens, lamports);
            send_with_budget(&mut pad.env, &outsider.wallet, ix)
        })
    });
    if bought.is_err() {
        return format!("token {t}: the outsider's buy: {}", outcome(&bought));
    }
    let tokens = world.pad.token_amount(&outsider.tokens);
    let pool = world.on(t, |pad| pad.pool());
    let Some(liquidity) = bench::math::token_only_liquidity(tokens, pool.sqrt_price, pool.sqrt_max_price) else {
        return format!("token {t}: the outsider's tokens back no liquidity");
    };
    world.on(t, |pad| pad.fund_wsol(&outsider, 1_000 * LAMPORTS_PER_SOL));
    let added = world.sent(|w| w.on(t, |pad| pad.try_add_outside_liquidity(&outsider, liquidity / 100 * 99).0));
    if added.is_ok() {
        world.sides[t].outside_liquidity = true;
    }
    world.sides[t].outsider = Some(outsider);
    format!("token {t}: outside liquidity: {}", outcome(&added))
}

fn claim(world: &mut World, t: usize) -> String {
    let result = fee_split(world, t, true, |w| w.on(t, |pad| pad.try_claim()));
    format!("token {t}: the owner claims: {}", outcome(&result))
}

fn collect(world: &mut World, t: usize) -> String {
    let result = fee_split(world, t, false, |w| w.on(t, |pad| pad.try_collect()));
    format!("token {t}: Bench collects: {}", outcome(&result))
}

/// What a claim, a collection or a pull moves, from the accounts: the
/// pool's SOL vault, the token's SOL vault, `bench_fees` and the owner.
struct Moved {
    pool: u64,
    sale_vault: u64,
    bench: u64,
    owner: u64,
}

fn moved(world: &World, t: usize) -> Moved {
    let mint = world.sides[t].mint;
    Moved {
        pool: world.pad.token_amount(&Addresses::of(&mint).damm_token_b_vault),
        sale_vault: world.pad.env.balance(&sale_vault_pda(&mint)),
        bench: world.pad.env.balance(&bench_fees_pda()),
        owner: world.pad.env.balance(&world.sides[t].owner),
    }
}

/// Everything the pool's SOL vault paid out, and whatever the token's SOL
/// vault gave up, reached the owner and `bench_fees`: nothing else is paid.
fn conserved(world: &World, t: usize, before: &Moved, after: &Moved, what: &str) {
    let paid_in = i128::from(before.pool) - i128::from(after.pool) + i128::from(before.sale_vault) - i128::from(after.sale_vault);
    let received = i128::from(after.owner) - i128::from(before.owner) + i128::from(after.bench) - i128::from(before.bench);
    if paid_in != received {
        world.fail(format!("token {t}, {what}: the vaults gave up {paid_in}, and the owner and bench_fees received {received}"));
    }
}

/// A claim or a collection, holding Bench to its half: the pool's SOL vault
/// pays out exactly the position's fees, and `bench_fees` gains half of
/// them rounded down (nothing only where it couldn't take that). A claim
/// pays the owner the rest and what waited for them; a collection leaves
/// the owner's half in the token's SOL vault.
fn fee_split(world: &mut World, t: usize, is_claim: bool, send: impl FnOnce(&mut World) -> TxResult) -> TxResult {
    let before = moved(world, t);
    let result = world.sent(send);
    let after = moved(world, t);
    if result.is_ok() {
        let fees = before.pool - after.pool;
        let bench = after.bench - before.bench;
        let can_take = before.bench >= world.pad.env.rent_exempt(0);
        if bench != fees / 2 && (can_take || bench != 0) {
            world.fail(format!("token {t}: the pool paid {fees} in fees, and bench_fees gained {bench}"));
        }
        conserved(world, t, &before, &after, if is_claim { "a claim" } else { "a collection" });
        let rent = world.pad.env.rent_exempt(0);
        if is_claim && after.owner >= rent && after.sale_vault != rent {
            world.fail(format!("token {t}: after a claim the SOL vault holds {} above its rent", after.sale_vault - rent));
        }
        if !is_claim && after.owner != before.owner {
            world.fail(format!("token {t}: a collection paid the owner"));
        }
    }
    result
}

/// The position's fees right now: what a collection (or else a claim) would
/// take from the pool, tried on a copy of the world. `None` where neither
/// would land.
fn fees_now(world: &mut World, t: usize) -> Option<u64> {
    let vault = Addresses::of(&world.sides[t].mint).damm_token_b_vault;
    let saved = world.pad.env.svm.clone();
    let before = world.pad.token_amount(&vault);
    let mut fees = world.on(t, |pad| pad.try_collect()).ok().map(|_| before - world.pad.token_amount(&vault));
    if fees.is_none() {
        world.pad.env.svm = saved.clone();
        fees = world.on(t, |pad| pad.try_claim()).ok().map(|_| before - world.pad.token_amount(&vault));
    }
    world.pad.env.svm = saved;
    fees
}

fn pull(world: &mut World, t: usize) -> String {
    let record = world.on(t, |pad| pad.record());
    let restart_owed = record.as_ref().is_some_and(|record| record.restart_pending);
    let has_keys = world.pad.env.pull_keys(&world.sides[t].owner).is_some();
    let fees = if record.is_some() { fees_now(world, t) } else { None };
    let before = moved(world, t);
    let result = world.sent(|w| w.on(t, |pad| pad.try_pull()));
    let after = moved(world, t);
    let mut said = format!("token {t}: the owner pulls: {}", outcome(&result));
    match &result {
        // No pull while a restart is owed (the docs, Pull, item 4)...
        Ok(_) if restart_owed => world.fail(format!("token {t}: a pull landed while a restart was owed")),
        Err(failed) if restart_owed => {
            if failed.err != TransactionError::InstructionError(1, InstructionError::Custom(bench_code(BenchError::RestartPending))) {
                world.fail(format!("token {t}: a pull while a restart was owed was refused otherwise: {:?}", failed.err));
            }
        }
        // ...and otherwise a live token's owner, with a passkey, can always pull.
        Err(failed) if record.is_some() && has_keys => {
            world.fail(format!("token {t}: the owner's pull was refused: {:?}", failed.err));
        }
        Ok(meta) => {
            // Where the SOL went: everything the vaults gave up reached the
            // owner and bench_fees, and Bench's part is half the fees.
            conserved(world, t, &before, &after, "a pull");
            if let Some(fees) = fees {
                let bench = after.bench - before.bench;
                if bench != fees / 2 && before.bench >= world.pad.env.rent_exempt(0) {
                    world.fail(format!("token {t}: the pull claimed {fees} in fees, and bench_fees gained {bench}"));
                }
            }
            // The documented rule (`creator-withdrawal-model.md`, Pull, items 3
            // and 4): the drop sells at most half the vault's tokens. Where that
            // reaches the pool's minimum, the position restarts at once; where it
            // doesn't, it sold exactly that half, and the restart is owed.
            let event: bench::Pulled = event_of(&meta.logs);
            let (pool, record) = world.on(t, |pad| (pad.pool(), pad.record().unwrap()));
            let left = world.pad.token_amount(&token_vault_pda(&world.sides[t].mint));
            let at_minimum = pool.sqrt_price == pool.sqrt_min_price;
            let capped = event.tokens_sold == (left + event.tokens_sold) / 2;
            let fine = if at_minimum { !record.restart_pending && event.restart_liquidity > 0 } else { record.restart_pending && capped };
            if !fine {
                world.fail(format!(
                    "token {t}, after a pull: price {} (minimum {}), restart pending {}, sold {} with {left} left, restart liquidity {}",
                    pool.sqrt_price, pool.sqrt_min_price, record.restart_pending, event.tokens_sold, event.restart_liquidity
                ));
            }
            said.push_str(match (at_minimum, world.sides[t].outside_liquidity) {
                (true, _) => ", at the minimum and restarted",
                (false, true) => ", stopped by outside liquidity: the restart is owed",
                // Without outside liquidity the half can still fall short: once
                // holders have bought nearly the whole vault, it holds less than
                // twice what the drop needs to move the anchor to the minimum.
                (false, false) => ", stopped with no outside liquidity, the vault nearly sold out: the restart is owed",
            });
        }
        Err(_) => {}
    }
    said
}

fn reseed(world: &mut World, t: usize) -> String {
    let owed = world.on(t, |pad| pad.record()).is_some_and(|record| record.restart_pending);
    let (reach, vault) = if owed {
        world.on(t, |pad| (pad.tokens_to_minimum(), pad.token_amount(&token_vault_pda(&pad.mint))))
    } else {
        (0, 0)
    };
    let result = world.sent(|w| w.on(t, |pad| pad.try_reseed()));
    match &result {
        Ok(meta) => {
            // The restart: at the pool's minimum, owed no more, after a
            // finishing sell of at most 0.1% of the vault.
            let event: bench::Reseeded = event_of(&meta.logs);
            let (pool, record) = world.on(t, |pad| (pad.pool(), pad.record().unwrap()));
            if !owed || record.restart_pending || pool.sqrt_price != pool.sqrt_min_price || event.tokens_sold > vault / 1000 {
                world.fail(format!(
                    "token {t}, after a reseed: owed before {owed}, pending {}, price {} (minimum {}), sold {} of {vault}",
                    record.restart_pending, pool.sqrt_price, pool.sqrt_min_price, event.tokens_sold
                ));
            }
        }
        // Within the finishing sell's reach, the restart is anyone's to run.
        Err(failed) if owed && reach > 0 && reach < vault / 1000 => {
            world.fail(format!("token {t}: a reseed {reach} tokens from the minimum, within reach, was refused: {:?}", failed.err));
        }
        Err(_) => {}
    }
    format!("token {t}: reseed: {}", outcome(&result))
}

fn sweep(world: &mut World) -> String {
    let treasury = world.treasury;
    let result = world.sent(|w| w.pad.env.send(&[sweep_treasury_ix(&treasury)], &[]));
    // A sweep leaves bench_fees its rent and nothing more.
    if result.is_ok() && world.pad.env.balance(&bench_fees_pda()) != world.pad.env.rent_exempt(0) {
        world.fail(format!("a sweep left bench_fees {}", world.pad.env.balance(&bench_fees_pda())));
    }
    format!("sweep: {}", outcome(&result))
}

/// Bench's instructions anyone may send: the only ones the attacker may land.
const PERMISSIONLESS: [&str; 6] = ["launch", "payout", "close_ticket", "reseed", "collect_fees", "sweep_treasury"];

/// Any of Bench's instructions for token `t`, with every signer the attacker
/// and up to two other accounts swapped for any account of the world. It may
/// land only an instruction anyone may send.
fn attack(world: &mut World, t: usize) -> String {
    let attacker = world.attacker.pubkey();
    let attacker_tokens = world.attacker_tokens[t];
    let depositors: Vec<Pubkey> = world.sides[t].depositors.iter().map(|wallet| wallet.pubkey()).collect();
    let candidates = world.on(t, |pad| {
        let mint = pad.mint;
        let owner = pad.owner.pubkey();
        let mut ixs: Vec<(&str, Instruction)> = vec![
            ("deposit", deposit_ix(&attacker, &attacker, &owner, &mint, MIN_DEPOSIT)),
            ("withdraw", withdraw_ix(&attacker, &attacker, &owner, &mint)),
            ("close_ticket", close_ticket_ix(&attacker, &ticket_pda(&mint, &attacker))),
            ("close_sale", close_sale_ix(&owner)),
            ("launch", pad.launch_ix(&attacker, RENT_BUDGET)),
            ("reseed", pad.reseed_ix(&attacker)),
            ("claim_fees", pad.claim_fees_ix(&attacker)),
            ("collect_fees", pad.collect_fees_ix(&attacker)),
            ("sweep_treasury", sweep_treasury_ix(&attacker)),
        ];
        if pad.record().is_some() {
            // A depositor's payout, to the attacker's own token account.
            let pairs: Vec<(Pubkey, Pubkey)> = depositors.iter().take(3).map(|depositor| (ticket_pda(&mint, depositor), attacker_tokens)).collect();
            ixs.push(("payout", payout_ix(pad, &pairs)));
            if pad.env.pull_keys(&owner).is_some() {
                let (_, approval) = pad.pull_approval(&Opts::default());
                ixs.push(("withdraw_all", pad.withdraw_all_ix(&attacker, approval)));
            }
        }
        ixs
    });
    let (name, mut ix) = candidates[world.rng.index(candidates.len())].clone();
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
    let result = world.sent(|w| {
        let tx = Transaction::new_signed_with_payer(&[ix], Some(&attacker), &[&attacker_key], w.pad.env.svm.latest_blockhash());
        let result = w.pad.env.svm.send_transaction(tx);
        w.pad.env.svm.expire_blockhash();
        result
    });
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
        SYSTEM_PROGRAM_ID,
        TOKEN_PROGRAM_ID,
        PROGRAM_ID,
        WSOL,
        CP_AMM,
    ];
    accounts.extend(&world.attacker_tokens);
    for side in &world.sides {
        let a = Addresses::of(&side.mint);
        accounts.extend([side.owner, side.mint, a.pool, a.payout_vault, a.launch_record, token_vault_pda(&side.mint)]);
        accounts.extend([sale_vault_pda(&side.mint), token_state_pda(&side.owner), pull_keys_pda(&side.owner)]);
        accounts.extend([a.damm_token_a_vault, a.damm_token_b_vault, a.pool_authority, a.event_authority, pull_wsol_pda(&side.mint)]);
        for wallet in &side.depositors {
            accounts.push(wallet.pubkey());
            accounts.push(ticket_pda(&side.mint, &wallet.pubkey()));
        }
        accounts.extend(side.destinations.values());
        accounts.extend(side.traders.iter().flat_map(|trader| [trader.wallet.pubkey(), trader.tokens, trader.wsol]));
        accounts.extend(side.outsider.iter().flat_map(|trader| [trader.wallet.pubkey(), trader.tokens, trader.wsol]));
    }
    accounts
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

// ------------------------------------------------------------------ the invariants

fn check(world: &mut World, bench_fees_before: u64, treasury_before: u64, action: &str) {
    for t in 0..world.sides.len() {
        let (mint, owner) = (world.sides[t].mint, world.sides[t].owner);
        let state = world.on(t, |pad| pad.state());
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

        if state.phase != SalePhase::Live {
            // Before the launch, every token is in the vault.
            let vault = world.pad.token_amount(&token_vault_pda(&mint));
            if vault != TOTAL_SUPPLY {
                world.fail(format!("token {t} before its launch: the vault holds {vault}"));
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
            let record = world.on(t, |pad| pad.record().unwrap());
            let a = Addresses::of(&mint);
            let in_vault = if world.pad.exists(&a.payout_vault) { world.pad.token_amount(&a.payout_vault) } else { 0 };
            let paid = world.sides[t].paid;
            if paid > record.tokens_bought || paid + in_vault > record.tokens_bought {
                world.fail(format!("token {t}: paid {paid} and {in_vault} in the vault, of {} bought", record.tokens_bought));
            }
            if world.pad.exists(&a.payout_vault) && paid + in_vault != record.tokens_bought {
                world.fail(format!("token {t}: paid {paid} and {in_vault} in the vault, of {} bought", record.tokens_bought));
            }
        }
    }

    // Bench's fees: in only through a claim, a collection or a pull; out only
    // to the treasury, all of it.
    let bench_fees = world.pad.env.balance(&bench_fees_pda());
    let treasury = world.pad.env.balance(&world.treasury);
    let fee_action = action.contains("claims") || action.contains("collects") || action.contains("pulls");
    if bench_fees > bench_fees_before && !fee_action && !action.contains("attacker") {
        world.fail(format!("bench_fees grew by {} in: {action}", bench_fees - bench_fees_before));
    }
    if bench_fees < bench_fees_before {
        let out = bench_fees_before - bench_fees;
        if treasury != treasury_before + out {
            world.fail(format!("{out} left bench_fees, and the treasury gained {}", treasury - treasury_before));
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
        if ticket.amount == 0 {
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

/// The depositors still owed a payout: their ticket holds a deposit. (A paid
/// ticket closes; LiteSVM still answers for its address, with no data.)
fn unpaid(world: &mut World, t: usize) -> Vec<Keypair> {
    let depositors: Vec<Keypair> = world.sides[t].depositors.iter().map(|wallet| wallet.insecure_clone()).collect();
    depositors
        .into_iter()
        .filter(|wallet| world.on(t, |pad| pad.ticket(&wallet.pubkey())).is_some_and(|ticket| ticket.amount > 0))
        .collect()
}

/// After a launch, everyone not yet paid can be: on a copy of the world, batches of
/// five pay them all, and the payout vault closes.
fn everyone_can_be_paid(world: &mut World, t: usize) {
    if world.phase(t) != SalePhase::Live {
        return;
    }
    let mint = world.sides[t].mint;
    let unpaid = unpaid(world, t);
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
    let closed = !world.pad.exists(&Addresses::of(&mint).payout_vault);
    world.pad.env.svm = saved;
    if !closed {
        world.fail(format!("token {t}: everyone was paid, and the payout vault is still open"));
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
    let (sequences, steps, first) = (env_u64("BENCH_SEQUENCES", 3), env_u64("BENCH_SEQUENCES_STEPS", 60), first_seed());
    let mut landed = BTreeMap::<String, u64>::new();
    for n in 0..sequences {
        let seed = first.wrapping_add(n);
        // Said first, so a panic in a helper still names its seed.
        println!("seed {seed}: begins");
        let mut world = World::new(seed);
        for _ in 0..steps {
            let bench_fees_before = world.pad.env.balance(&bench_fees_pda());
            let treasury_before = world.pad.env.balance(&world.treasury);
            let action = step(&mut world);
            world.log.push(action.clone());
            check(&mut world, bench_fees_before, treasury_before, &action);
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
            if action.contains("nearly sold out") {
                *landed.entry("pulls stopped short with no outside liquidity".into()).or_default() += 1;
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
