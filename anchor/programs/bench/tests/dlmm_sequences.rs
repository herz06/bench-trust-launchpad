//! Random sequences over both AMMs (`docs/dlmm-pro.md`; step 11, part 4): two
//! tokens in one world with DAMM v2 and DLMM Pro, while the admin's switch
//! moves between the two. `sequences.rs` does this for DAMM v2 alone and in
//! more depth (the trusted sale, outside liquidity, the attacker); here the
//! sale is only what gets a token to its launch.
//!
//! A sequence, all of it drawn from one seed: deposits and withdrawals, the
//! close, the switch flipping, every way to send a launch (DAMM v2's, DLMM
//! Pro's first step, its second, both in one, and each while the switch
//! names the other AMM), payouts, buys and sells, fee claims and
//! collections, pulls, restarts, each AMM's instructions sent for a token of
//! the other, and time passing.
//!
//! After every step:
//! - each mint's 21,000,000 tokens are all in token accounts;
//! - around every transaction the SOL of the whole world falls by exactly its
//!   fee (by nothing for one refused before it ran);
//! - a token launches once, on the AMM the switch named then, and stays there;
//! - payouts never exceed what the launch bought;
//! - a pool between the launch's two steps is empty, on its floor, and nobody
//!   can buy from it;
//! - a live DLMM Pro pool is closed to everyone but the token state, never
//!   below its floor, and owes no restart;
//! - **the owner of a live DLMM Pro token can pull, at every step** (tried on
//!   a copy of the world).
//!
//! After each action, by its kind:
//! - a launch lands exactly where the switch and the token's state say;
//! - a DLMM Pro pull lands, on the floor or leaving dust where it was, with
//!   Bench's payer out only the fee, and what the pool and the token's SOL
//!   vault gave up reaching the owner and `bench_fees`: Bench gets exactly
//!   half the fees, rounded down;
//! - a DLMM Pro claim or collection lands or is refused for the reasons a
//!   DAMM v2 one is (nothing to pay, a wallet that can't take it), moves
//!   neither the pool's price nor its liquidity, and splits the same way;
//! - an instruction of one AMM is refused for a token on the other.
//!
//! `BENCH_DLMM_SEQUENCES=<n>` sequences (default 3),
//! `BENCH_DLMM_SEQUENCES_STEPS=<n>` steps each (default 80), from
//! `BENCH_DLMM_SEQUENCES_SEED=<u64>` (default fixed) or `random`. A failure
//! names its seed and the steps so far: run it again with that seed to replay
//! it exactly. (Keys are random; no amount or outcome depends on an address.)

mod common;

use bench::math::U256;
use bench::{BenchError, FeesClaimed, FeesCollected, Pulled, SalePhase, AMM_DAMM_V2, AMM_DLMM_PRO};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::*;
use common::pulls::*;
use common::*;
use solana_sdk::{
    account::ReadableAccount,
    instruction::InstructionError,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::TransactionError,
};
use std::collections::BTreeMap;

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
    mint: Pubkey,
    depositors: Vec<Keypair>,
    traders: Vec<Trader>,
    /// Each depositor's token account for this token, once it exists.
    destinations: BTreeMap<Pubkey, Pubkey>,
    /// Tokens paid out so far, as the destinations received them.
    paid: u64,
    /// The AMM the token launched on, once it has.
    amm: Option<u8>,
}

struct World {
    pad: Launchpad,
    sides: Vec<Side>,
    rng: Rng,
    seed: u64,
    log: Vec<String>,
}

impl World {
    /// Launches open at 100 SOL on both AMMs, the switch on DLMM Pro, and
    /// two tokens whose trusted sales take deposits.
    fn new(seed: u64) -> Self {
        let mut pad = Launchpad::before_launches(31);
        pad.open_launches_at_100_sol();
        pad.switch_to_dlmm();
        let first = Side::new(None, pad.mint);
        let (other, _) = pad.other_token(32, &[]);
        let mint = other.mint;
        let second = Side::new(Some(other), mint);
        Self { pad, sides: vec![first, second], rng: Rng(seed), seed, log: Vec::new() }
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

    /// Where new launches go.
    fn switch(&self) -> u8 {
        self.pad.env.global().launch_amm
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
    fn new(other: Option<OtherToken>, mint: Pubkey) -> Self {
        Self { other, mint, depositors: Vec::new(), traders: Vec::new(), destinations: BTreeMap::new(), paid: 0, amm: None }
    }
}

/// The tokens of `mint` in all token accounts.
fn tokens_everywhere(world: &World, mint: &Pubkey) -> u64 {
    world
        .pad
        .env
        .svm
        .accounts_db()
        .inner
        .values()
        .filter(|account| account.owner() == &TOKEN_PROGRAM_ID && account.data().len() == 165)
        .filter(|account| account.data()[..32] == mint.to_bytes())
        .map(|account| u64::from_le_bytes(account.data()[64..72].try_into().unwrap()))
        .sum()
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

fn amm_name(amm: u8) -> &'static str {
    if amm == AMM_DLMM_PRO {
        "DLMM Pro"
    } else {
        "DAMM v2"
    }
}

// ------------------------------------------------------------------ the actions

/// One step: a token, and an action its phase allows. Returns what was done,
/// for the log.
fn step(world: &mut World) -> String {
    let t = world.rng.index(world.sides.len());
    let phase = world.phase(t);
    let roll = world.rng.below(100);
    match phase {
        _ if roll < 9 => flip(world),
        _ if roll < 13 => advance(world),
        SalePhase::Open => match roll {
            13..=62 => deposit(world, t),
            63..=74 => withdraw(world, t),
            _ => close(world, t),
        },
        SalePhase::Closed => match roll {
            13..=79 => launch(world, t),
            _ => launch_on_the_other(world, t),
        },
        SalePhase::Live => match roll {
            13..=24 => payout_one(world, t),
            25..=46 => buy(world, t),
            47..=58 => sell(world, t),
            59..=67 => claim(world, t),
            68..=74 => collect(world, t),
            75..=88 => pull(world, t),
            89..=93 => restart(world, t),
            _ => the_other_amm_s_instructions(world, t),
        },
    }
}

/// The admin moves the switch.
fn flip(world: &mut World) -> String {
    let to = if world.switch() == AMM_DLMM_PRO { AMM_DAMM_V2 } else { AMM_DLMM_PRO };
    world.pad.set_launch_amm(to);
    format!("the switch moves to {}", amm_name(to))
}

/// Seconds to a day: never past a closed sale's 7 days, which `sequences.rs`
/// and `dlmm_launch.rs` cover.
fn advance(world: &mut World) -> String {
    let seconds = match world.rng.below(3) {
        0 => 1 + world.rng.below(30) as i64,
        1 => 600 + world.rng.below(600) as i64,
        _ => 3_600 * (1 + world.rng.below(4) as i64),
    };
    world.pad.env.advance(seconds);
    format!("time +{seconds} s")
}

fn deposit(world: &mut World, t: usize) -> String {
    let new = world.sides[t].depositors.is_empty() || world.sides[t].depositors.len() < 4 && world.rng.chance(40);
    if new {
        let wallet = Keypair::new();
        world.pad.env.svm.airdrop(&wallet.pubkey(), 2_000 * SOL).unwrap();
        world.sides[t].depositors.push(wallet);
    }
    let d = if new { world.sides[t].depositors.len() - 1 } else { world.rng.index(world.sides[t].depositors.len()) };
    let amount = world.rng.amount(MIN_DEPOSIT, 300 * SOL);
    let wallet = world.sides[t].depositors[d].insecure_clone();
    let result = world.sent(|w| w.on(t, |pad| pad.deposit_from(&wallet, amount)));
    format!("token {t}: depositor {d} deposits {amount}: {}", outcome(&result))
}

fn withdraw(world: &mut World, t: usize) -> String {
    if world.sides[t].depositors.is_empty() {
        return deposit(world, t);
    }
    let d = world.rng.index(world.sides[t].depositors.len());
    let wallet = world.sides[t].depositors[d].insecure_clone();
    let result = world.sent(|w| w.on(t, |pad| pad.withdraw(&wallet)));
    format!("token {t}: depositor {d} withdraws: {}", outcome(&result))
}

/// The owner closes, once someone has deposited.
fn close(world: &mut World, t: usize) -> String {
    if world.on(t, |pad| pad.state().presale_total) == 0 {
        return deposit(world, t);
    }
    world.on(t, |pad| pad.register_pull_key());
    let result = world.sent(|w| w.on(t, |pad| pad.try_close()));
    if let Err(failed) = &result {
        world.fail(format!("token {t}: the owner's close was refused: {:?}", failed.err));
    }
    format!("token {t}: the owner closes the sale: {}", outcome(&result))
}

/// A launch the way the switch says: DAMM v2's one instruction, or one of
/// the three ways to send DLMM Pro's two.
fn launch(world: &mut World, t: usize) -> String {
    let payer = world.pad.env.payer.insecure_clone();
    let switch = world.switch();
    if switch == AMM_DAMM_V2 {
        // Also for a token whose DLMM Pro pool was created before the switch
        // moved back: its DAMM v2 launch has addresses of its own.
        let result = world.sent(|w| w.on(t, |pad| try_launch(pad, &payer, RENT_BUDGET)));
        if let Err(failed) = &result {
            world.fail(format!("token {t}: a closed sale's launch on DAMM v2 was refused: {:?}", failed.err));
        }
        world.sides[t].amm = Some(AMM_DAMM_V2);
        return format!("token {t}: launch on DAMM v2: {}", outcome(&result));
    }
    let created = world.on(t, |pad| pad.dlmm_record().is_some());
    let (what, should_land, result) = match world.rng.below(3) {
        0 => (
            "the first step",
            !created,
            world.sent(|w| w.on(t, |pad| try_dlmm_create_pool(pad, &payer, DLMM_RENT_BUDGET))),
        ),
        1 => ("the second step", created, world.sent(|w| w.on(t, |pad| try_dlmm_launch(pad, &payer)))),
        _ => (
            "both steps in one",
            !created,
            world.sent(|w| w.on(t, |pad| try_dlmm_launch_in_one(pad, &payer, DLMM_RENT_BUDGET))),
        ),
    };
    if result.is_ok() != should_land {
        world.fail(format!(
            "token {t}: {what} of a DLMM Pro launch, pool created before: {created}: {}",
            outcome(&result)
        ));
    }
    if world.phase(t) == SalePhase::Live {
        world.sides[t].amm = Some(AMM_DLMM_PRO);
    }
    format!("token {t}: {what} on DLMM Pro: {}", outcome(&result))
}

/// The launch of the AMM the switch doesn't name: refused.
fn launch_on_the_other(world: &mut World, t: usize) -> String {
    let payer = world.pad.env.payer.insecure_clone();
    let switch = world.switch();
    let result = if switch == AMM_DLMM_PRO {
        world.sent(|w| w.on(t, |pad| try_launch(pad, &payer, RENT_BUDGET)))
    } else {
        match world.rng.below(3) {
            0 => world.sent(|w| w.on(t, |pad| try_dlmm_create_pool(pad, &payer, DLMM_RENT_BUDGET))),
            1 => world.sent(|w| w.on(t, |pad| try_dlmm_launch(pad, &payer))),
            _ => world.sent(|w| w.on(t, |pad| try_dlmm_launch_in_one(pad, &payer, DLMM_RENT_BUDGET))),
        }
    };
    if result.is_ok() || world.phase(t) != SalePhase::Closed {
        world.fail(format!("token {t}: a launch on the AMM the switch doesn't name: {}", outcome(&result)));
    }
    format!("token {t}: a launch on the other AMM than {}: {}", amm_name(switch), outcome(&result))
}

/// One depositor who hasn't been paid gets exactly their share.
fn payout_one(world: &mut World, t: usize) -> String {
    // Still owed a payout: their ticket holds a deposit. (A paid ticket
    // closes, and one whose deposit was withdrawn holds nothing.)
    let depositors: Vec<Keypair> = world.sides[t].depositors.iter().map(|wallet| wallet.insecure_clone()).collect();
    let unpaid: Vec<Keypair> = depositors
        .into_iter()
        .filter(|wallet| world.on(t, |pad| pad.ticket(&wallet.pubkey())).is_some_and(|ticket| ticket.amount > 0))
        .collect();
    let Some(wallet) = unpaid.first() else {
        return buy(world, t);
    };
    let mint = world.sides[t].mint;
    let destination = match world.sides[t].destinations.get(&wallet.pubkey()) {
        Some(account) => *account,
        None => {
            let account = world.on(t, |pad| associated_account_of(pad, &mint, &wallet.pubkey()));
            world.sides[t].destinations.insert(wallet.pubkey(), account);
            account
        }
    };
    let pairs = vec![world.on(t, |pad| pair(pad, &wallet.pubkey(), &destination))];
    let (state, record) = world.on(t, |pad| (pad.state(), pad.record().unwrap()));
    let deposit = world.on(t, |pad| pad.ticket(&wallet.pubkey())).map_or(0, |ticket| ticket.amount);
    let owed = share(deposit, record.tokens_bought, state.presale_total);
    let before = world.pad.token_amount(&destination);
    let payer = world.pad.env.payer.insecure_clone();
    let result = world.sent(|w| w.on(t, |pad| payout(pad, &payer, &pairs)));
    let got = world.pad.token_amount(&destination) - before;
    if result.is_err() || got != owed {
        world.fail(format!("token {t}: a payout of {owed} tokens: {}, {got} arrived", outcome(&result)));
    }
    world.sides[t].paid += got;
    format!("token {t}: a payout: {}", outcome(&result))
}

/// A trader of token `t`: a new one now and then.
fn trader(world: &mut World, t: usize) -> usize {
    if world.sides[t].traders.len() < 3 && (world.sides[t].traders.is_empty() || world.rng.chance(30)) {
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
    let result = if world.sides[t].amm == Some(AMM_DLMM_PRO) {
        world.sent(|w| {
            w.on(t, |pad| {
                let arrays = pad.dlmm_swap_arrays(false);
                let ix = pad.dlmm_swap_ix(&trader, trader.wsol, trader.tokens, lamports, 0, &arrays);
                send_v1(pad, &trader.wallet, &[ix])
            })
        })
    } else {
        world.sent(|w| {
            w.on(t, |pad| {
                let ix = pad.swap_ix(&trader, trader.wsol, trader.tokens, lamports);
                send_with_budget(&mut pad.env, &trader.wallet, ix)
            })
        })
    };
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
    let dlmm = world.sides[t].amm == Some(AMM_DLMM_PRO);
    let result = world.sent(|w| {
        w.on(t, |pad| if dlmm { pad.try_dlmm_sell(&trader, tokens) } else { pad.try_sell(&trader, tokens) })
    });
    format!("token {t}: trader {i} sells {tokens}: {}", outcome(&result))
}

/// What a claim, a collection or a pull moves, in lamports.
struct Moved {
    owner: u64,
    bench: u64,
    payer: u64,
    pool: u64,
    vault: u64,
    price: u128,
    liquidity: u128,
}

fn moved(world: &mut World, t: usize) -> Moved {
    let payer = world.pad.env.payer.pubkey();
    world.on(t, |pad| {
        let a = pad.dlmm_addresses();
        let (pool, _) = pad.dlmm_pool();
        Moved {
            owner: pad.env.balance(&pad.owner.pubkey()),
            bench: pad.env.balance(&bench_fees_pda()),
            payer: pad.env.balance(&payer),
            pool: pad.token_amount(&a.reserve_y),
            vault: pad.env.balance(&sale_vault_pda(&pad.mint)),
            price: pool.sqrt_price,
            liquidity: pool.liquidity,
        }
    })
}

/// What the pool and the token's SOL vault gave up reached the owner and
/// `bench_fees`, Bench got half of `fees` rounded down, and Bench's payer is
/// out only the transaction's fee.
fn settled(world: &World, t: usize, before: &Moved, after: &Moved, fees: u64, bench_fees: u64, fee: u64, what: &str) {
    let gave = i128::from(before.pool) - i128::from(after.pool) + i128::from(before.vault) - i128::from(after.vault);
    let got = i128::from(after.owner) - i128::from(before.owner) + i128::from(after.bench) - i128::from(before.bench);
    if gave != got {
        world.fail(format!("token {t}: {what}: the pool and the vault gave up {gave}, the owner and Bench got {got}"));
    }
    if bench_fees != fees / 2 || after.bench - before.bench != bench_fees {
        world.fail(format!("token {t}: {what}: Bench got {} of {fees} in fees", after.bench - before.bench));
    }
    if before.payer - after.payer != fee {
        world.fail(format!("token {t}: {what}: Bench's payer is out {}, the fee is {fee}", before.payer - after.payer));
    }
}

fn claim(world: &mut World, t: usize) -> String {
    if world.sides[t].amm != Some(AMM_DLMM_PRO) {
        let result = world.sent(|w| w.on(t, |pad| pad.try_claim()));
        return format!("token {t}: the owner's claim on DAMM v2: {}", outcome(&result));
    }
    let before = moved(world, t);
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_claim()));
    match &result {
        Ok(meta) => {
            let event = cpi_events::<FeesClaimed>(meta).remove(0);
            let after = moved(world, t);
            settled(world, t, &before, &after, event.fees_claimed, event.bench_fees, meta.fee, "a claim");
            if (after.price, after.liquidity) != (before.price, before.liquidity) {
                world.fail(format!("token {t}: a claim moved the pool"));
            }
        }
        Err(failed) => {
            let allowed = [bench_code(BenchError::NothingToClaim), bench_code(BenchError::OwnerBelowRent)];
            if !custom(&result).is_some_and(|code| allowed.contains(&code)) {
                world.fail(format!("token {t}: a claim was refused: {:?}", failed.err));
            }
        }
    }
    format!("token {t}: the owner's claim on DLMM Pro: {}", outcome(&result))
}

fn collect(world: &mut World, t: usize) -> String {
    if world.sides[t].amm != Some(AMM_DLMM_PRO) {
        let result = world.sent(|w| w.on(t, |pad| pad.try_collect()));
        return format!("token {t}: Bench's collection on DAMM v2: {}", outcome(&result));
    }
    let before = moved(world, t);
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_collect()));
    match &result {
        Ok(meta) => {
            let event = cpi_events::<FeesCollected>(meta).remove(0);
            let after = moved(world, t);
            settled(world, t, &before, &after, event.fees_claimed, event.bench_fees, meta.fee, "a collection");
            if (after.price, after.liquidity) != (before.price, before.liquidity) || after.owner != before.owner {
                world.fail(format!("token {t}: a collection moved the pool or paid the owner"));
            }
        }
        Err(failed) => {
            if custom(&result) != Some(bench_code(BenchError::NothingToCollect)) {
                world.fail(format!("token {t}: a collection was refused: {:?}", failed.err));
            }
        }
    }
    format!("token {t}: Bench's collection on DLMM Pro: {}", outcome(&result))
}

fn pull(world: &mut World, t: usize) -> String {
    if world.sides[t].amm != Some(AMM_DLMM_PRO) {
        // DAMM v2's pull is `sequences.rs`'s; here it only has to keep the
        // world's invariants.
        let result = world.sent(|w| w.on(t, |pad| pad.try_pull()));
        return format!("token {t}: the owner's pull on DAMM v2: {}", outcome(&result));
    }
    let before = moved(world, t);
    let (held, order, pulls) = world.on(t, |pad| {
        let liquidity = pad.dlmm_position().unlocked_liquidity;
        let product = U256::mul_u128(liquidity, before.price - FLOOR_SQRT_PRICE);
        let held = u64::try_from((product.hi << 64) | (product.lo >> 64)).unwrap();
        (held, pad.dlmm_record().unwrap().order_lamports, pad.record().unwrap().pulls)
    });
    let result = world.sent(|w| w.on(t, |pad| pad.try_dlmm_pull()));
    let meta = match &result {
        Ok(meta) => meta,
        Err(failed) => world.fail(format!(
            "token {t}: the owner's pull on DLMM Pro was refused: {:?}\n{}",
            failed.err,
            failed.meta.logs.join("\n")
        )),
    };
    let event = cpi_events::<Pulled>(meta).remove(0);
    let after = moved(world, t);
    settled(world, t, &before, &after, event.fees_claimed, event.bench_fees, meta.fee, "a pull");
    // Everything out and the price on the floor, or dust left where it was.
    let expected = if held >= 2 * order { FLOOR_SQRT_PRICE } else { before.price };
    if after.price != expected {
        world.fail(format!("token {t}: a pull of {held} lamports left the price at {}", after.price));
    }
    let record = world.on(t, |pad| pad.record().unwrap());
    if record.restart_pending || event.restart_pending || record.pulls != pulls + 1 {
        world.fail(format!("token {t}: a pull left the record at {} pulls, restart owed: {}", record.pulls, record.restart_pending));
    }
    format!("token {t}: the owner's pull on DLMM Pro, {held} lamports in the position: landed")
}

/// DAMM v2's restart, which a DLMM Pro token never needs.
fn restart(world: &mut World, t: usize) -> String {
    let result = world.sent(|w| w.on(t, |pad| pad.try_reseed()));
    if world.sides[t].amm == Some(AMM_DLMM_PRO) && result.is_ok() {
        world.fail(format!("token {t}: a restart landed on a DLMM Pro token"));
    }
    format!("token {t}: a restart: {}", outcome(&result))
}

/// Each instruction of the AMM the token isn't on: refused.
fn the_other_amm_s_instructions(world: &mut World, t: usize) -> String {
    let dlmm = world.sides[t].amm == Some(AMM_DLMM_PRO);
    let results: Vec<(&str, TxResult)> = if dlmm {
        vec![
            ("pull", world.sent(|w| w.on(t, |pad| pad.try_pull()))),
            ("claim", world.sent(|w| w.on(t, |pad| pad.try_claim()))),
            ("collection", world.sent(|w| w.on(t, |pad| pad.try_collect()))),
            ("restart", world.sent(|w| w.on(t, |pad| pad.try_reseed()))),
        ]
    } else {
        vec![
            ("pull", world.sent(|w| w.on(t, |pad| pad.try_dlmm_pull()))),
            ("claim", world.sent(|w| w.on(t, |pad| pad.try_dlmm_claim()))),
            ("collection", world.sent(|w| w.on(t, |pad| pad.try_dlmm_collect()))),
        ]
    };
    for (what, result) in &results {
        if result.is_ok() {
            world.fail(format!("token {t}: the other AMM's {what} landed"));
        }
    }
    format!("token {t}: the other AMM's instructions: refused")
}

// ------------------------------------------------------------------ the invariants

fn check(world: &mut World) {
    for t in 0..world.sides.len() {
        let mint = world.sides[t].mint;
        let everywhere = tokens_everywhere(world, &mint);
        if everywhere != SUPPLY {
            world.fail(format!("token {t}: {everywhere} tokens in token accounts"));
        }
        let (phase, record, dlmm_record) = world.on(t, |pad| (pad.state().phase, pad.record(), pad.dlmm_record()));

        // Launched once, on one AMM, for good.
        match (phase, &record) {
            (SalePhase::Live, Some(record)) => {
                if Some(record.amm) != world.sides[t].amm {
                    world.fail(format!("token {t}: its record names {}", amm_name(record.amm)));
                }
                if world.sides[t].paid > record.tokens_bought {
                    world.fail(format!("token {t}: {} tokens paid out of {} bought", world.sides[t].paid, record.tokens_bought));
                }
            }
            (SalePhase::Live, None) => world.fail(format!("token {t}: live without a launch record")),
            (_, Some(_)) => world.fail(format!("token {t}: a launch record before it is live")),
            _ => {}
        }

        // Its DLMM Pro pool, if it has one.
        if dlmm_record.is_none() {
            continue;
        }
        let token_state = token_state_pda(&world.on(t, |pad| pad.owner.pubkey()));
        let (pool, access) = world.on(t, |pad| pad.dlmm_pool());
        let closed = access.whitelisted_add_liquidity == token_state
            && access.whitelisted_remove_liquidity == token_state
            && access.whitelisted_swap == Pubkey::default();
        if !closed || pool.sqrt_price < FLOOR_SQRT_PRICE || pool.init_sqrt_price != FLOOR_SQRT_PRICE {
            world.fail(format!("token {t}: its DLMM Pro pool is open to others or below its floor"));
        }
        if world.sides[t].amm == Some(AMM_DLMM_PRO) {
            if record.is_some_and(|record| record.restart_pending) {
                world.fail(format!("token {t}: a DLMM Pro token owes a restart"));
            }
            // The owner can pull, now.
            let result = world.on_a_copy(t, |pad| pad.try_dlmm_pull());
            if let Err(failed) = &result {
                world.fail(format!("token {t}: the owner can't pull: {:?}\n{}", failed.err, failed.meta.logs.join("\n")));
            }
        } else {
            // Between the two steps, or left behind by a launch on DAMM v2:
            // empty, on its floor, and nobody can buy.
            if pool.liquidity != 0 || pool.sqrt_price != FLOOR_SQRT_PRICE {
                world.fail(format!("token {t}: a pool that was never launched isn't empty on its floor"));
            }
            let bought = world.on_a_copy(t, |pad| {
                let trader = pad.trader();
                pad.try_dlmm_buy(&trader, SOL)
            });
            if bought.is_ok() {
                world.fail(format!("token {t}: someone bought from a pool that was never launched"));
            }
        }
    }
}

// ------------------------------------------------------------------ the test

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|value| value.parse().ok()).unwrap_or(default)
}

fn first_seed() -> u64 {
    match std::env::var("BENCH_DLMM_SEQUENCES_SEED").ok().as_deref() {
        Some("random") => std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64,
        Some(seed) => seed.parse().expect("BENCH_DLMM_SEQUENCES_SEED: a number or `random`"),
        None => 20_261_120,
    }
}

#[test]
fn random_sequences_over_both_amms_keep_every_invariant() {
    let (sequences, steps, first) =
        (env_u64("BENCH_DLMM_SEQUENCES", 3), env_u64("BENCH_DLMM_SEQUENCES_STEPS", 80), first_seed());
    let mut landed = BTreeMap::<String, u64>::new();
    let mut launched = BTreeMap::<&str, u64>::new();
    for n in 0..sequences {
        let seed = first.wrapping_add(n);
        // Said first, so a panic in a helper still names its seed.
        println!("seed {seed}: begins");
        let mut world = World::new(seed);
        for _ in 0..steps {
            let action = step(&mut world);
            world.log.push(action.clone());
            check(&mut world);
            if action.ends_with("landed") {
                // The kind: the action without whose turn it was and the amounts.
                let what = action.split_once(": ").map_or(action.as_str(), |(head, rest)| if head.starts_with("token") { rest } else { head });
                let kind: String = what
                    .trim_end_matches(": landed")
                    .split([' ', ','])
                    .filter(|word| !word.is_empty() && !word.chars().next().is_some_and(|c| c.is_ascii_digit()))
                    .collect::<Vec<_>>()
                    .join(" ");
                *landed.entry(kind).or_default() += 1;
            }
        }
        let ends: Vec<String> = (0..world.sides.len())
            .map(|t| match world.sides[t].amm {
                Some(amm) => {
                    *launched.entry(amm_name(amm)).or_default() += 1;
                    format!("live on {}", amm_name(amm))
                }
                None => format!("{:?}", world.phase(t)),
            })
            .collect();
        println!("seed {seed}: {steps} steps, the tokens end {}", ends.join(" and "));
    }
    println!("launched: {launched:?}");
    println!("landed, by kind: {landed:?}");
}
