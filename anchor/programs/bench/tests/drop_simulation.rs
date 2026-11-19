//! A simulation, not a check of a rule, run on request (`#[ignore]`): how a
//! token's price moves from its launch to a pull and after it, on the
//! template of 2026-11-19 (M0 = 100 SOL), with Bench's program and mainnet's
//! DAMM v2 build in LiteSVM.
//!
//! For each target (the SOL in the owner's position when they pull):
//! 1. a trusted sale of 50 SOL from twelve connections launches the token;
//!    the depositors hold (their payouts aren't run, so they never trade);
//! 2. market traders buy and sell, drawn from a seed, in waves of eager
//!    buying and of selling, until the owner's position holds the target;
//! 3. the owner pulls;
//! 4. every holder tries to sell everything at once; then a few new buyers
//!    come, one at a time, and the holders who see each buy sell into it in
//!    turn: each tries everything first and, refused, sells as much as the
//!    pool can pay for (the trade box's Max), until the price is back at the
//!    start.
//!
//! After every transaction one line of JSON goes to
//! `$BENCH_SIM_OUT/drop-<target>.jsonl`: what was sent, whether it landed,
//! and the pool afterwards (price, market cap, the SOL in the owner's
//! position, the fee at that price). The times are made up (seeded gaps
//! between trades), for a chart.
//!
//!   BENCH_PROGRAM_SO=<a build of bench.so> BENCH_SIM_OUT=<dir> \
//!     cargo test --test drop_simulation -- --ignored --nocapture
//!
//! `BENCH_SIM_TARGETS` (SOL, comma-separated; default 1000,10000) and
//! `BENCH_SIM_SEED` (default fixed).

mod common;

use common::launchpad::*;
use common::pulls::*;
use common::*;
use serde_json::json;
use solana_sdk::signature::Signer;
use std::io::Write;

const SOL: u64 = 1_000_000_000;
/// The template since 2026-11-19 (docs/creator-withdrawal-model.md,
/// Template): M0 = 100 SOL and what follows from it, as devnet's
/// `set_template` took it that day.
const M0_100: u64 = 100 * SOL;
const SQRT_MIN_100: u128 = 1_272_946_276_726_963_957;
const FEE_STEP_100: u32 = 15_970;
const LAUNCH_LIQUIDITY_100: u128 = 26_731_871_811_695_747_898_606_900_914_454;
/// 2^64: sqrt prices are Q64.64.
const Q64: f64 = 18_446_744_073_709_551_616.0;
/// 21,000,000 tokens of 6 decimals.
const SUPPLY_BASE_UNITS: f64 = 21_000_000.0 * 1_000_000.0;
/// The trusted sale, in SOL per connection: 50 SOL in all.
const DEPOSITS: [u64; 12] = [10, 8, 6, 5, 5, 4, 3, 3, 2, 2, 1, 1];
/// SOL of the new buyers who come after the pull, one at a time.
const ARRIVALS: [f64; 5] = [1.0, 0.25, 3.0, 0.5, 10.0];

/// splitmix64, as in `sequences.rs`: everything a run does follows from its seed.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// In [0, 1).
    fn unit(&mut self) -> f64 {
        (self.next() >> 11) as f64 / (1u64 << 53) as f64
    }

    fn chance(&mut self, percent: f64) -> bool {
        self.unit() * 100.0 < percent
    }

    fn index(&mut self, len: usize) -> usize {
        (self.next() % len as u64) as usize
    }

    /// Log-uniform between `low` and `high`: many small trades, few large ones.
    fn log_uniform(&mut self, low: f64, high: f64) -> f64 {
        low * (high / low).powf(self.unit())
    }

    /// An exponential gap with mean `mean` (seconds).
    fn gap(&mut self, mean: f64) -> f64 {
        -mean * (1.0 - self.unit()).ln()
    }

    fn shuffle<T>(&mut self, items: &mut [T]) {
        for k in (1..items.len()).rev() {
            let j = self.index(k + 1);
            items.swap(k, j);
        }
    }
}

struct Holder {
    trader: Trader,
    name: String,
}

/// What the pool looks like now: price in SOL per token, market cap in SOL,
/// the SOL in the owner's position (unlocked and locked liquidity, as
/// "Trusted with" counted it until 2026-11-19; it is now what a pull would
/// take, which is the same here less the price drop's fee on the anchor's
/// SOL, as no outsider is in these pools), and the fee the schedule charges
/// at this price.
struct Reading {
    price_sol: f64,
    mcap_sol: f64,
    position_sol: f64,
    fee_pct: f64,
}

fn read(pad: &Launchpad) -> Reading {
    let pool = pad.pool();
    let position = pad.position();
    let sqrt = pool.sqrt_price as f64 / Q64;
    let lamports_per_base_unit = sqrt * sqrt;
    let gap = (pool.sqrt_price - pool.sqrt_min_price) as f64;
    let liquidity = (position.unlocked_liquidity + position.permanent_locked_liquidity) as f64;
    let steps = (gap * 10_000.0 / (pool.sqrt_min_price as f64 * f64::from(FEE_STEP_100))).floor();
    Reading {
        price_sol: lamports_per_base_unit * 1_000_000.0 / SOL as f64,
        mcap_sol: lamports_per_base_unit * SUPPLY_BASE_UNITS / SOL as f64,
        position_sol: liquidity * gap / Q64 / Q64 / SOL as f64,
        fee_pct: 1.5 - 0.06 * steps.min(19.0),
    }
}

struct Log {
    out: std::fs::File,
    target: u64,
    i: usize,
    /// Seconds since the launch (made up).
    t: f64,
    phase: &'static str,
}

impl Log {
    #[allow(clippy::too_many_arguments)]
    fn note(&mut self, pad: &Launchpad, kind: &str, who: &str, sol: f64, tokens: f64, landed: bool, extra: serde_json::Value) {
        let now = read(pad);
        let line = json!({
            "run": self.target,
            "i": self.i,
            "t": self.t.round(),
            "phase": self.phase,
            "kind": kind,
            "who": who,
            "sol": sol,
            "tokens": tokens,
            "landed": landed,
            "price_sol": now.price_sol,
            "mcap_sol": now.mcap_sol,
            "position_sol": now.position_sol,
            "fee_pct": now.fee_pct,
            "extra": extra,
        });
        writeln!(self.out, "{line}").unwrap();
        self.i += 1;
    }
}

fn tokens_of(pad: &Launchpad, holder: &Holder) -> u64 {
    pad.token_amount(&holder.trader.tokens)
}

/// A sale that may be refused: the lamports it brought, if it landed.
fn try_sell_for(pad: &mut Launchpad, trader: &Trader, tokens: u64) -> Option<u64> {
    let before = pad.token_amount(&trader.wsol);
    pad.try_sell(trader, tokens).ok().map(|_| pad.token_amount(&trader.wsol) - before)
}

fn whole(base_units: u64) -> f64 {
    base_units as f64 / 1_000_000.0
}

fn sol(lamports: u64) -> f64 {
    lamports as f64 / SOL as f64
}

fn simulate(target: u64, seed: u64, out_dir: &str) {
    let mut rng = Rng(seed);
    let path = format!("{out_dir}/drop-{target}.jsonl");
    let mut log = Log { out: std::fs::File::create(&path).unwrap(), target, i: 0, t: 0.0, phase: "before" };

    // The launch settings of 2026-11-19: Bench's config, the 100 SOL
    // template, a treasury, launches open.
    let mut pad = Launchpad::before_launches(31);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
    ok(pad.env.send(&[set_template_ix(&a, M0_100, SQRT_MIN_100, FEE_STEP_100)], &[&admin]));
    pad.set_treasury();
    ok(pad.env.send(&[open_launches_ix(&a)], &[&admin]));
    // The program computed the launch liquidity devnet stored that day.
    assert_eq!(pad.env.global().launch_liquidity, LAUNCH_LIQUIDITY_100);

    // 1. The trusted sale and the launch.
    for amount in DEPOSITS {
        pad.deposit(amount * SOL);
    }
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    let _ = send_launch(&mut pad, &payer);
    let presale: u64 = DEPOSITS.iter().sum();
    log.note(&pad, "launch", "trusted sale (12 connections)", presale as f64, 0.0, true, json!({}));

    // 2. The market, until the owner's position holds the target. Buys are
    //    log-uniform between a 20,000th and a 40th of the target; sales take
    //    10% to 100% of a holder's tokens (all of them three times in ten).
    let (low, high) = (target as f64 / 20_000.0, target as f64 / 40.0);
    let mut holders: Vec<Holder> = Vec::new();
    let mut eager = true;
    let mut wave_left = 30 + rng.index(30);
    let mut trades = 0usize;
    while read(&pad).position_sol < target as f64 {
        trades += 1;
        assert!(trades < 50_000, "the target wasn't reached in 50,000 trades");
        if wave_left == 0 {
            eager = !eager;
            wave_left = if eager { 30 + rng.index(40) } else { 15 + rng.index(25) };
        }
        wave_left -= 1;
        log.t += rng.gap(75.0);
        // Past 3,000 trades the buying gets keener, so every run ends.
        let keener = (trades / 3_000) as f64 * 10.0;
        let buy_chance = if eager { 78.0 } else { 40.0 } + keener;
        let sellers: Vec<usize> = (0..holders.len()).filter(|&k| tokens_of(&pad, &holders[k]) > 0).collect();
        if sellers.is_empty() || rng.chance(buy_chance) {
            let amount = rng.log_uniform(low, high);
            let k = if holders.len() < 5 || rng.chance(60.0) {
                let trader = pad.trader();
                holders.push(Holder { trader, name: format!("trader {}", holders.len() + 1) });
                holders.len() - 1
            } else {
                rng.index(holders.len())
            };
            let lamports = (amount * SOL as f64) as u64;
            let bought = pad.buy(&holders[k].trader, lamports);
            let who = holders[k].name.clone();
            log.note(&pad, "buy", &who, sol(lamports), whole(bought), true, json!({}));
        } else {
            let k = sellers[rng.index(sellers.len())];
            let held = tokens_of(&pad, &holders[k]);
            let u = rng.unit();
            let fraction = if rng.chance(30.0) { 1.0 } else { 0.1 + 0.9 * u * u };
            let amount = (((held as f64) * fraction) as u64).clamp(1, held);
            let lamports = pad.sell(&holders[k].trader, amount);
            let who = holders[k].name.clone();
            log.note(&pad, "sell", &who, sol(lamports), whole(amount), true, json!({}));
        }
    }
    let before = read(&pad);

    // 3. The pull.
    log.t += rng.gap(75.0);
    let pulled = pad.pull();
    log.phase = "after";
    let restart_pending = pad.record().unwrap().restart_pending;
    log.note(
        &pad,
        "pull",
        "owner",
        sol(pulled.owner_gained),
        0.0,
        true,
        json!({
            "position_sol_before": before.position_sol,
            "mcap_sol_before": before.mcap_sol,
            "bench_fees_sol": sol(pulled.bench_gained),
            "restart_pending": restart_pending,
        }),
    );
    let after = read(&pad);

    // 4a. Everyone runs: each holder tries to sell everything, seconds apart.
    let mut rush: Vec<usize> = (0..holders.len()).filter(|&k| tokens_of(&pad, &holders[k]) > 0).collect();
    rng.shuffle(&mut rush);
    let mut refused = 0usize;
    for &k in rush.iter().take(60) {
        log.t += 1.0 + 3.0 * rng.unit();
        let held = tokens_of(&pad, &holders[k]);
        let brought = try_sell_for(&mut pad, &holders[k].trader, held);
        refused += usize::from(brought.is_none());
        let who = holders[k].name.clone();
        log.note(&pad, if brought.is_some() { "sell" } else { "sell_refused" }, &who, brought.map_or(0.0, sol), whole(held), brought.is_some(), json!({ "all": true }));
    }

    // 4b. New buyers, one at a time, minutes apart. The holders who see the
    //     buy sell at once, in turn: each tries to sell everything; one whose
    //     tokens the pool can't pay for in full is refused and sells Max
    //     instead (as much as the pool can pay for). They go on until the
    //     price is back at the start (less than one token's sale away), or
    //     forty of them have tried.
    let mut taken = Vec::new();
    let mut reactions = Vec::new();
    for (n, amount) in ARRIVALS.iter().enumerate() {
        log.t += 120.0 + rng.gap(480.0);
        let buyer = pad.trader();
        let lamports = (amount * SOL as f64) as u64;
        let bought = pad.buy(&buyer, lamports);
        let name = format!("new buyer {}", n + 1);
        log.note(&pad, "buy", &name, sol(lamports), whole(bought), true, json!({}));

        let mut reacting: Vec<usize> = (0..holders.len()).filter(|&k| tokens_of(&pad, &holders[k]) > 0).collect();
        rng.shuffle(&mut reacting);
        let mut took = 0u64;
        let mut tried = 0usize;
        for &k in reacting.iter().take(40) {
            if pad.tokens_to_minimum() < 1_000_000 {
                break;
            }
            tried += 1;
            log.t += 0.5 + 2.0 * rng.unit();
            let held = tokens_of(&pad, &holders[k]);
            let who = holders[k].name.clone();
            if let Some(brought) = try_sell_for(&mut pad, &holders[k].trader, held) {
                took += brought;
                log.note(&pad, "sell", &who, sol(brought), whole(held), true, json!({ "all": true }));
                continue;
            }
            log.note(&pad, "sell_refused", &who, 0.0, whole(held), false, json!({ "all": true }));
            let mut most = pad.tokens_to_minimum().min(held);
            let mut brought = None;
            while most > 0 && brought.is_none() {
                brought = try_sell_for(&mut pad, &holders[k].trader, most);
                if brought.is_none() {
                    most = most.saturating_sub(1 + most / 1_000_000);
                }
            }
            if let Some(brought) = brought {
                took += brought;
                log.t += 0.5 + rng.unit();
                log.note(&pad, "sell", &who, sol(brought), whole(most), true, json!({ "max": true }));
            }
        }
        taken.push(sol(took));
        reactions.push(tried);
        holders.push(Holder { trader: buyer, name });
    }

    eprintln!(
        "run {target} SOL: {trades} trades by {} traders; at the pull the market cap was {:.0} SOL and the position held {:.2} SOL; \
         the owner got {:.2} SOL, Bench {:.4} SOL of fees; after it the market cap was {:.2} SOL (restart owed: {restart_pending}); \
         {refused} of {} holders who ran were refused; of the new buyers' {:?} SOL the holders took {:?}, {:?} of them selling each time; {path}",
        holders.len() - ARRIVALS.len(),
        before.mcap_sol,
        before.position_sol,
        sol(pulled.owner_gained),
        sol(pulled.bench_gained),
        after.mcap_sol,
        rush.len().min(60),
        ARRIVALS,
        taken,
        reactions,
    );
}

#[test]
#[ignore = "a simulation for a chart, run on request (see the file's header)"]
fn price_from_launch_to_pull_and_after() {
    let out = std::env::var("BENCH_SIM_OUT").expect("BENCH_SIM_OUT names the folder for the JSON lines");
    let targets: Vec<u64> = std::env::var("BENCH_SIM_TARGETS")
        .unwrap_or_else(|_| "1000,10000".to_string())
        .split(',')
        .map(|t| t.trim().parse().expect("BENCH_SIM_TARGETS: SOL, comma-separated"))
        .collect();
    let seed = std::env::var("BENCH_SIM_SEED").ok().map_or(0x5EED_0B0B, |s| s.parse().expect("BENCH_SIM_SEED: a u64"));
    for target in targets {
        simulate(target, seed ^ target, &out);
    }
}
