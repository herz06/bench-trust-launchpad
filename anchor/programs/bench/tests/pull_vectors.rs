//! Golden vectors for "Trusted with" on Bench's pages
//! (`trustedWithLamports` in `app/lib/market/numbers.ts`): what the owner's
//! pull (`withdraw_all`) takes out of the token's pool for them, measured by
//! pulling, with Bench's program and Meteora's DAMM v2 program itself
//! (mainnet's build, `tests/fixtures/cp_amm.so`) in LiteSVM.
//!
//! Each vector holds what the app reads, as it was just before a pull: the
//! pool account, the position account of Bench's program, the tokens in the
//! token's vault and whether a restart was owed. Then what the pull did: it
//! landed, or the program refused it and with which error; the SOL it took
//! out of the pool for the owner, apart from the position's fees; the tokens
//! its price drop sold; and whether it ended at the pool's minimum price and
//! restarted. The app must get the SOL from those accounts alone.
//!
//! Nothing a vector says the pull did is worked out here. The SOL is what the
//! pool's SOL vault paid out during the pull, less the fees the pull claimed
//! (Bench's `Pulled` event, held against DAMM v2's own claim event). Every
//! pull is also held against DAMM v2's events for the removal and the swap,
//! and against what the owner was paid. Where a vector needs the pool in a
//! particular state (just below a fee step, a vault whose half is exactly what
//! the price drop needs), the test works out what to do to get there, does
//! it, and checks where it arrived; what the drop needs is found by a pull on
//! a copy of the chain.
//!
//! Then the test holds every vector to the formula the app implements
//! (`worked_out` below: DAMM v2's fixed-point math, as Meteora's SDK 1.5.1
//! has it). Any difference fails the test, with its inputs, after the vectors
//! were written or checked.
//!
//! Holders send tokens to the vault the way anyone can, with an SPL Token
//! transfer. One pool holds what no instruction here could put there, written
//! into its account, and its note says so: the status of a pool Meteora has
//! disabled.
//!
//! The owners and the mints are derived from fixed seeds, and the clock
//! stands where the tests put it, so the accounts come out the same on every
//! run. The test checks that the committed `tests/fixtures/pull.vectors.json`
//! is current. Regenerate it with
//! `BENCH_WRITE_VECTORS=1 cargo test --test pull_vectors`.

mod common;

use anchor_lang::{AnchorDeserialize, Discriminator};
use bench::cp_amm::{
    self,
    accounts::{Pool, Position},
    events::{EvtClaimPositionFee, EvtLiquidityChange, EvtSwap2},
};
use bench::math::{mul_div_floor, token_only_liquidity, U256};
use bench::{BenchError, Pulled, DROP_DIVISOR};
use common::launchpad::*;
use common::pulls::*;
use common::*;
use litesvm::types::TransactionMetadata;
use serde_json::{json, Map, Value};
use solana_sdk::{
    instruction::{AccountMeta, Instruction, InstructionError},
    signature::{Keypair, Signer},
    transaction::TransactionError,
};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/pull.vectors.json");

/// Anchor's tag for an event sent as an instruction to the program itself
/// (`emit_cpi!`), which is how DAMM v2 reports what it did.
const EVENT_IX_TAG: [u8; 8] = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];
/// DAMM v2's fee denominator: a fee of 15,000,000 is 1.5%.
const FEE_DENOMINATOR: u128 = 1_000_000_000;
/// DAMM v2's swap mode of the price drop, and its direction, as its swap
/// event names them.
const PARTIAL_FILL: u8 = 1;
const TOKEN_FOR_SOL: u8 = 0;
/// A token is 10^6 base units.
const TOKEN: u64 = 1_000_000;
const SOL: u64 = LAMPORTS_PER_SOL;

/// (M0 in lamports, sqrt_min_price, fee step): Python's numbers, as in
/// `settings.rs` and `close_sale.rs`.
type Template = (u64, u128, u32);
/// The smallest template of the tests.
const SOL_0_001: Template = (1_000_000, 4_025_409_573_488_193, 5_216_110);
/// The template TT 15 was launched under on devnet (`docs/docs-index.md`, step 6).
const SOL_0_5: Template = (500_000_000, 90_010_894_435_980_367, 232_768);
/// The tests' usual template.
const SOL_50: Template = (M0, SQRT_MIN_PRICE, FEE_STEP_BPS);
/// The template since 2026-11-19, as devnet's `set_template` took it that day
/// (`drop_simulation.rs`).
const SOL_100: Template = (100 * SOL, 1_272_946_276_726_963_957, 15_970);
const SOL_1000: Template = (1_000_000_000_000, 4_025_409_573_488_193_887, 4_690);

// ------------------------------------------------------------------ tokens

/// A token with its trusted sale open, like `Launchpad::before_launches`, but
/// with an owner and a mint that follow from `seed`: both end up in the pool
/// account (its creator is the token state, its vaults follow from the mint),
/// and the vectors must not change from run to run.
fn open_sale(seed: &str, number: u32) -> Launchpad {
    let mut env = Env::tokens();
    load_damm(&mut env);
    let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
    let admin = env.admin.insecure_clone();
    ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
    // Test keys from public seeds: test data, not secrets.
    let owner = Keypair::new_from_array(sha256(format!("bench-pull-vector-owner {seed}").as_bytes()));
    // Ground like the backend's: the first whose address sorts before wrapped SOL's.
    let mint = (0u32..)
        .map(|n| Keypair::new_from_array(sha256(format!("bench-pull-vector-mint {seed} {n}").as_bytes())))
        .find(|mint| mint.pubkey().to_bytes() < WSOL.to_bytes())
        .unwrap();
    let ix = create_token_ix(&env.payer.pubkey(), &owner.pubkey(), &mint.pubkey(), number, &arweave_uri(number));
    ok(env.send(&[ix], &[&mint]));
    Launchpad { env, approver, owner, mint: mint.pubkey() }
}

/// A launched token under `template`: one deposit per amount, the owner's
/// close and the launch, with a treasury set as on a live deployment.
fn live(seed: &str, number: u32, template: Template, deposits: &[u64]) -> Launchpad {
    let mut pad = open_sale(seed, number);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    let (m0, sqrt_min_price, step) = template;
    ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
    ok(pad.env.send(&[set_template_ix(&a, m0, sqrt_min_price, step)], &[&admin]));
    pad.set_treasury();
    ok(pad.env.send(&[open_launches_ix(&a)], &[&admin]));
    for amount in deposits {
        pad.deposit(*amount);
    }
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_launch(&mut pad, &payer);
    let pool = pad.pool();
    assert_eq!(pool.sqrt_min_price, sqrt_min_price);
    assert_eq!(schedule(&pool).sqrt_price_step_bps, step);
    pad
}

/// A copy of the whole chain as it stands, to pull on without moving the
/// original. Wallets and accounts made before the copy exist in both.
fn fork(pad: &Launchpad) -> Launchpad {
    Launchpad {
        env: Env {
            svm: pad.env.svm.clone(),
            payer: pad.env.payer.insecure_clone(),
            admin: pad.env.admin.insecure_clone(),
        },
        approver: pad.approver.insecure_clone(),
        owner: pad.owner.insecure_clone(),
        mint: pad.mint,
    }
}

/// The market-cap fee schedule a pool stores.
fn schedule(pool: &Pool) -> cp_amm::accounts::PodAlignedFeeMarketCapScheduler {
    bytemuck::pod_read_unaligned(&pool.pool_fees.base_fee.base_fee_info.data)
}

/// The tokens in the token's vault (`["token_vault", mint]`).
fn vault_tokens(pad: &Launchpad) -> u64 {
    pad.token_amount(&token_vault_pda(&pad.mint))
}

/// A holder sends `amount` of their tokens to the token's vault, as anyone
/// can: it is an ordinary token account.
fn send_to_vault(pad: &mut Launchpad, holder: &Trader, amount: u64) {
    let vault = token_vault_pda(&pad.mint);
    let before = pad.token_amount(&vault);
    let transfer = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(holder.tokens, false),
            AccountMeta::new(vault, false),
            AccountMeta::new_readonly(holder.wallet.pubkey(), true),
        ],
        // SPL Token's `Transfer` (instruction 3) and the amount.
        data: [[3u8].as_slice(), &amount.to_le_bytes()].concat(),
    };
    ok(pad.send_as(&holder.wallet, &[transfer]));
    assert_eq!(pad.token_amount(&vault), before + amount);
}

// ------------------------------------------------------------------ steering
//
// What to buy so that a pool arrives at a wanted price (as in
// `quote_vectors.rs`). None of it goes into a vector, and every use checks
// where the pool arrived.

/// The price at which the fee's step `k` begins by `docs/fee-schedule.md`:
/// the lowest with `(price - start) * 10,000 / start >= k * sqrt_price_step_bps`.
fn step_price(pool: &Pool, k: u16) -> u128 {
    let start = pool.pool_fees.init_sqrt_price;
    let bps = u128::from(k) * u128::from(schedule(pool).sqrt_price_step_bps);
    let rise = mul_div_floor(bps, start, 10_000).unwrap();
    // Rounded up: the first price that has passed the step.
    let exact = U256::mul_u128(rise, 10_000) == U256::mul_u128(bps, start);
    start + rise + u128::from(!exact)
}

/// The fee of the schedule's step `k`, over 10^9 (`docs/fee-schedule.md`).
fn step_fee(pool: &Pool, k: u16) -> u64 {
    let schedule = schedule(pool);
    schedule.cliff_fee_numerator - u64::from(k) * schedule.reduction_factor
}

/// The fewest lamports that must reach the pool (after the fee) for a buy to
/// take the price to `target` or past it: a buy adds
/// `floor(lamports * 2^128 / liquidity)` to the price.
fn net_to_reach(pool: &Pool, target: u128) -> u64 {
    let product = U256::mul_u128(target - pool.sqrt_price, pool.liquidity);
    u64::try_from(product.hi + u128::from(product.lo != 0)).unwrap()
}

/// What a buyer must pay for exactly `net` lamports to reach the pool, when
/// the pool charges `fee` over 10^9, rounded up, on what is paid.
fn gross_for(net: u64, fee: u64) -> u64 {
    let fee = u128::from(fee);
    let kept = |gross: u64| gross - (u128::from(gross) * fee).div_ceil(FEE_DENOMINATOR) as u64;
    let estimate = (u128::from(net) * FEE_DENOMINATOR / (FEE_DENOMINATOR - fee)) as u64;
    (estimate.saturating_sub(3)..=estimate.saturating_add(3))
        .find(|gross| kept(*gross) == net)
        .expect("no payment leaves exactly that much after the fee")
}

// ------------------------------------------------------------------ the formula
//
// What the app works out from the accounts alone. Kept apart from the
// measuring: the test holds every vector to it.

/// An unsigned integer of 512 bits, its lowest 64 first: room for every
/// product the formula forms (none needs more than 256 bits) and a plain long
/// division, as DAMM v2 divides its 256-bit products.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Wide([u64; 8]);

impl Wide {
    const ZERO: Self = Self([0; 8]);

    fn of(value: u128) -> Self {
        let mut limbs = [0; 8];
        limbs[0] = value as u64;
        limbs[1] = (value >> 64) as u64;
        Self(limbs)
    }

    fn is_zero(self) -> bool {
        self == Self::ZERO
    }

    /// The value, which must fit 128 bits.
    fn narrow(self) -> u128 {
        assert!(self.0[2..].iter().all(|limb| *limb == 0), "more than 128 bits");
        u128::from(self.0[0]) | (u128::from(self.0[1]) << 64)
    }

    fn add(self, other: Self) -> Self {
        let mut out = [0; 8];
        let mut carry = 0u128;
        for (i, limb) in out.iter_mut().enumerate() {
            let sum = u128::from(self.0[i]) + u128::from(other.0[i]) + carry;
            *limb = sum as u64;
            carry = sum >> 64;
        }
        assert_eq!(carry, 0, "past 512 bits");
        Self(out)
    }

    fn sub(self, other: Self) -> Self {
        let mut out = [0; 8];
        let mut borrow = false;
        for (i, limb) in out.iter_mut().enumerate() {
            let (difference, first) = self.0[i].overflowing_sub(other.0[i]);
            let (difference, second) = difference.overflowing_sub(u64::from(borrow));
            *limb = difference;
            borrow = first || second;
        }
        assert!(!borrow, "below zero");
        Self(out)
    }

    /// The product of two numbers of at most 256 bits each.
    fn mul(self, other: Self) -> Self {
        assert!(self.0[4..].iter().chain(&other.0[4..]).all(|limb| *limb == 0), "a factor past 256 bits");
        let mut out = [0u64; 8];
        for i in 0..4 {
            let mut carry = 0u128;
            for j in 0..4 {
                // At most (2^64 - 1) + (2^64 - 1)^2 + (2^64 - 1) = 2^128 - 1.
                let sum = u128::from(out[i + j]) + u128::from(self.0[i]) * u128::from(other.0[j]) + carry;
                out[i + j] = sum as u64;
                carry = sum >> 64;
            }
            out[i + 4] = carry as u64;
        }
        Self(out)
    }

    fn bit(self, index: usize) -> bool {
        (self.0[index / 64] >> (index % 64)) & 1 == 1
    }

    /// Quotient and remainder, one bit at a time.
    fn div_rem(self, divisor: Self) -> (Self, Self) {
        assert!(!divisor.is_zero(), "division by zero");
        let (mut quotient, mut remainder) = (Self::ZERO, Self::ZERO);
        for index in (0..512).rev() {
            remainder = remainder.add(remainder);
            if self.bit(index) {
                remainder.0[0] |= 1;
            }
            if remainder >= divisor {
                remainder = remainder.sub(divisor);
                quotient.0[index / 64] |= 1 << (index % 64);
            }
        }
        (quotient, remainder)
    }
}

impl Ord for Wide {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        // From the highest 64 bits down.
        self.0.iter().rev().cmp(other.0.iter().rev())
    }
}

impl PartialOrd for Wide {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// `a * b / d`, rounded down or up: DAMM v2's `mul_div` (the SDK's `mulDiv`).
fn mul_div(a: Wide, b: Wide, d: Wide, up: bool) -> u128 {
    let (quotient, remainder) = a.mul(b).div_rem(d);
    quotient.narrow() + u128::from(up && !remainder.is_zero())
}

/// The tokens `liquidity` holds between two sqrt prices:
/// `liquidity * (upper - lower) / (lower * upper)`, rounded down or up (the
/// SDK's `getAmountAFromLiquidityDeltaForConcentratedLiquidity`).
fn tokens_between(lower: u128, upper: u128, liquidity: u128, up: bool) -> u128 {
    mul_div(Wide::of(liquidity), Wide::of(upper - lower), Wide::of(lower).mul(Wide::of(upper)), up)
}

/// The lamports `liquidity` holds between two sqrt prices:
/// `liquidity * (upper - lower) / 2^128`, rounded down (the SDK's
/// `getAmountBFromLiquidityDeltaForConcentratedLiquidity`).
fn lamports_between(lower: u128, upper: u128, liquidity: u128) -> u64 {
    u64::try_from(U256::mul_u128(liquidity, upper - lower).hi).unwrap()
}

/// The sqrt price after `tokens` are sold into `liquidity` at `price`:
/// `liquidity * price / (liquidity + tokens * price)`, rounded up (the SDK's
/// `getNextSqrtPriceFromAmountInARoundingUp`).
fn price_after_selling(price: u128, liquidity: u128, tokens: u64) -> u128 {
    let denominator = Wide::of(liquidity).add(Wide::of(u128::from(tokens)).mul(Wide::of(price)));
    mul_div(Wide::of(liquidity), Wide::of(price), denominator, true)
}

/// The fee the pool charges at its price, over 10^9: the market-cap schedule
/// (`app/lib/trade/quote.ts`, `feeNumerator`). The cliff fee at or below the
/// price the schedule started at; above it, `reduction_factor` less for every
/// `sqrt_price_step_bps` basis points the sqrt price has risen, counted in
/// whole basis points and then in whole steps, `number_of_period` steps at most.
fn fee_numerator(pool: &Pool) -> u64 {
    let schedule = schedule(pool);
    let start = pool.pool_fees.init_sqrt_price;
    if pool.sqrt_price <= start {
        return schedule.cliff_fee_numerator;
    }
    let risen_bps = (pool.sqrt_price - start) * 10_000 / start;
    let steps = (risen_bps / u128::from(schedule.sqrt_price_step_bps)).min(u128::from(schedule.number_of_period));
    schedule.cliff_fee_numerator - steps as u64 * schedule.reduction_factor
}

/// What a pull takes and does by the formula, with its parts: also what is
/// measured of each pull, to compare them.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Pull {
    pulled: bool,
    /// What the removal of the unlocked liquidity pays and puts into the vault.
    removal_lamports: u64,
    removal_tokens: u64,
    /// What the price drop brings after the pool's fee, and that fee.
    drop_lamports: u64,
    drop_fee: u64,
    /// `liquidityLamports`: the removal's and the drop's lamports.
    lamports: u64,
    tokens_sold: u64,
    restart_after: bool,
}

/// The formula of "Trusted with", from the accounts alone:
/// - nothing while a restart is owed (the program refuses the pull), in a
///   pool Meteora has disabled (it would refuse the drop's swap), or without
///   unlocked liquidity;
/// - the removal of the position's unlocked liquidity U pays
///   `U * (price - minimum) / 2^128` lamports, rounded down, and puts the
///   tokens U holds between the price and the maximum, rounded down, into the
///   vault;
/// - at the minimum price nothing is dropped; otherwise the drop offers half
///   the vault, rounded down, to what is left in the pool (the anchor and
///   anyone else's liquidity, L - U). Reaching the minimum takes the tokens
///   that liquidity holds between the minimum and the price, rounded up: an
///   offer of at least that sells exactly that and lands on the minimum,
///   less sells all of it and moves the price as a sale does. The pool pays
///   `(L - U) * (price - next) / 2^128` lamports, rounded down, and its fee
///   at the price before the drop comes off that, rounded up.
fn worked_out(pool: &Pool, position: &Position, vault_tokens: u64, restart_pending: bool) -> Pull {
    let (price, minimum, maximum) = (pool.sqrt_price, pool.sqrt_min_price, pool.sqrt_max_price);
    let unlocked = position.unlocked_liquidity;
    if restart_pending || pool.pool_status != 0 {
        return Pull::default();
    }
    if unlocked == 0 {
        return Pull { pulled: true, restart_after: price == minimum, ..Pull::default() };
    }
    let removal_lamports = lamports_between(minimum, price, unlocked);
    let removal_tokens = u64::try_from(tokens_between(price, maximum, unlocked, false)).unwrap();
    let mut pull =
        Pull { pulled: true, removal_lamports, removal_tokens, lamports: removal_lamports, ..Pull::default() };
    // Half the vault, rounded down.
    let offered = (vault_tokens + removal_tokens) / 2;
    if price == minimum {
        pull.restart_after = true;
        return pull;
    }
    if offered == 0 {
        return pull;
    }
    let left = pool.liquidity - unlocked;
    let to_minimum = tokens_between(minimum, price, left, true);
    let reaches = u128::from(offered) >= to_minimum;
    let next = if reaches { minimum } else { price_after_selling(price, left, offered) };
    let gross = lamports_between(next, price, left);
    let fee = (u128::from(gross) * u128::from(fee_numerator(pool))).div_ceil(FEE_DENOMINATOR) as u64;
    pull.drop_lamports = gross - fee;
    pull.drop_fee = fee;
    pull.lamports += gross - fee;
    pull.tokens_sold = if reaches { u64::try_from(to_minimum).unwrap() } else { offered };
    pull.restart_after = reaches;
    pull
}

// ------------------------------------------------------------------ measuring

/// DAMM v2's events of type `T` in a transaction, in the order it sent them:
/// it sends each to itself as an instruction, so they are among the
/// instructions the pull called.
fn damm_events<T: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> Vec<T> {
    meta.inner_instructions
        .iter()
        .flatten()
        .map(|inner| &inner.instruction.data)
        .filter(|data| data.len() > 8 && data[..8] == EVENT_IX_TAG && data[8..].starts_with(T::DISCRIMINATOR))
        .map(|data| T::deserialize(&mut &data[8 + T::DISCRIMINATOR.len()..]).unwrap())
        .collect()
}

/// The name of the error a refused pull ended with, as the program that
/// raised it logged it: Bench's own, or DAMM v2's passed on.
#[track_caller]
fn refusal(err: &TransactionError, logs: &[String]) -> String {
    // The pull is instruction 1, after the passkey check.
    let TransactionError::InstructionError(1, InstructionError::Custom(code)) = err else {
        panic!("not a refusal of the pull: {err:?}\nlogs:\n{}", logs.join("\n"));
    };
    let raised = logs
        .iter()
        .rev()
        .find(|log| log.contains(&format!("Error Number: {code}.")))
        .unwrap_or_else(|| panic!("error {code} not in the logs:\n{}", logs.join("\n")));
    let name = raised.split("Error Code: ").nth(1).and_then(|rest| rest.split('.').next()).unwrap();
    if name == "RestartPending" {
        assert_eq!(*code, bench_code(BenchError::RestartPending));
    }
    name.to_string()
}

/// Standard base64 with padding.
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

/// The vectors, in the order the pulls were made.
#[derive(Default)]
struct Book {
    scenario: &'static str,
    vectors: Vec<Value>,
    /// Every difference between a pull and the formula, with its inputs.
    mismatches: Vec<String>,
}

impl Book {
    /// Sends the owner's pull and records it, landed or refused.
    #[track_caller]
    fn pull(&mut self, pad: &mut Launchpad, note: impl Into<String>) -> Pull {
        let note = note.into();
        let a = pad.addresses();
        let vault = token_vault_pda(&pad.mint);
        let pool_account = pad.env.svm.get_account(&a.pool).unwrap();
        let position_account = pad.env.svm.get_account(&a.position).unwrap();
        let pool = pad.pool();
        let position = pad.position();
        let restart_pending = pad.record().unwrap().restart_pending;
        let vault_before = pad.token_amount(&vault);
        let pool_sol = pad.token_amount(&a.damm_token_b_vault);
        let pool_tokens = pad.token_amount(&a.damm_token_a_vault);
        let waiting = pad.waiting();

        // Every pool here is what the app takes a Bench pool to be: the token
        // against wrapped SOL over a range up to DAMM v2's maximum price, fees
        // in SOL only, the market-cap schedule that never expires, no dynamic
        // fee and nothing compounded. Bench's position holds the anchor,
        // locked for good, and what the pull removes; nothing vests.
        assert_eq!(pool.token_a_mint.to_bytes(), pad.mint.to_bytes());
        assert_eq!(pool.token_b_mint.to_bytes(), WSOL.to_bytes());
        assert_eq!(pool.sqrt_max_price, bench::DAMM_MAX_SQRT_PRICE);
        assert_eq!(pool.collect_fee_mode, 1);
        assert_eq!(schedule(&pool).base_fee_mode, 3);
        assert_eq!(schedule(&pool).scheduler_expiration_duration, u32::MAX);
        assert_eq!(pool.pool_fees.dynamic_fee.initialized, 0);
        assert_eq!(pool.pool_fees.compounding_fee_bps, 0);
        assert_eq!(position.pool.to_bytes(), a.pool.to_bytes());
        assert!(position.permanent_locked_liquidity > 0);
        assert_eq!(position.vested_liquidity, 0);

        let mut vector = Map::new();
        vector.insert("scenario".into(), json!(self.scenario));
        vector.insert("note".into(), json!(note));
        vector.insert("pool".into(), json!(base64(&pool_account.data)));
        vector.insert("position".into(), json!(base64(&position_account.data)));
        vector.insert("vaultTokens".into(), json!(vault_before.to_string()));
        vector.insert("restartPending".into(), json!(restart_pending));

        let measured = match pad.try_pull() {
            Ok(meta) => {
                let event: Pulled = event_of(&meta.logs);
                let claims: Vec<EvtClaimPositionFee> = damm_events(&meta);
                let changes: Vec<EvtLiquidityChange> = damm_events(&meta);
                let swaps: Vec<EvtSwap2> = damm_events(&meta);
                let after = pad.pool();

                // What the pool's SOL vault paid out, and of that what wasn't
                // the position's fees.
                let paid_out = pool_sol - pad.token_amount(&a.damm_token_b_vault);
                let lamports = paid_out.checked_sub(event.fees_claimed).unwrap();

                // The claim: the position's fees, all in SOL, as DAMM v2 counted them.
                assert_eq!(claims.len(), 1, "{note}");
                assert_eq!(claims[0].fee_b_claimed, event.fees_claimed, "{note}");
                assert_eq!(claims[0].fee_a_claimed, 0, "{note}");
                assert_eq!(claims[0].position.to_bytes(), a.position.to_bytes(), "{note}");

                // The removal: all the unlocked liquidity, its tokens into the vault.
                let removal = &changes[0];
                assert_eq!(removal.position.to_bytes(), a.position.to_bytes(), "{note}");
                assert_eq!(removal.liquidity_delta, position.unlocked_liquidity, "{note}");
                let offered = (vault_before + removal.token_a_amount) / DROP_DIVISOR;

                // The price drop, unless the price was at the minimum already
                // or there was nothing to offer.
                let (drop_lamports, drop_fee) = match swaps.as_slice() {
                    [] => {
                        assert!(offered == 0 || pool.sqrt_price == pool.sqrt_min_price, "{note}: no drop");
                        assert_eq!(event.tokens_sold, 0, "{note}");
                        (0, 0)
                    }
                    [swap] => {
                        let result = &swap.swap_result;
                        assert_eq!(swap.pool.to_bytes(), a.pool.to_bytes());
                        assert_eq!(swap.trade_direction, TOKEN_FOR_SOL);
                        assert!(!swap.has_referral);
                        assert_eq!(swap.params.swap_mode, PARTIAL_FILL);
                        assert_eq!(swap.params.amount_0, offered, "{note}");
                        assert_eq!(swap.params.amount_1, 0);
                        // It took what it sold, the fee came off the SOL out,
                        // and the rest of the offer stayed in the vault.
                        assert_eq!(result.included_fee_input_amount, event.tokens_sold, "{note}");
                        assert_eq!(result.excluded_fee_input_amount, event.tokens_sold, "{note}");
                        assert_eq!(result.amount_left, offered - event.tokens_sold, "{note}");
                        assert_eq!(result.next_sqrt_price, after.sqrt_price, "{note}");
                        assert_eq!((result.referral_fee, result.compounding_fee), (0, 0), "{note}");
                        (result.output_amount, result.claiming_fee + result.protocol_fee)
                    }
                    _ => panic!("{note}: more than one swap"),
                };

                // The SOL is the removal's and the drop's, to the lamport...
                assert_eq!(lamports, removal.token_b_amount + drop_lamports, "{note}");
                // ...and all of it went to the owner (paid, or kept for them),
                // with what waited for them before and the fees less Bench's half.
                assert_eq!(
                    event.paid + event.kept + event.bench_fees,
                    waiting + event.fees_claimed + lamports,
                    "{note}"
                );

                // The restart: where the drop reached the minimum, the vault's
                // tokens went back into the position, without SOL.
                let restart_after = !event.restart_pending;
                assert_eq!(restart_after, after.sqrt_price == after.sqrt_min_price, "{note}");
                assert_eq!(pad.record().unwrap().restart_pending, event.restart_pending, "{note}");
                let restarted = &changes[1..];
                if event.restart_liquidity > 0 {
                    assert_eq!(restarted.len(), 1, "{note}");
                    assert_eq!(restarted[0].liquidity_delta, event.restart_liquidity, "{note}");
                    assert_eq!(restarted[0].token_b_amount, 0, "{note}");
                    assert_ne!(restarted[0].change_type, removal.change_type, "{note}");
                } else {
                    assert!(restarted.is_empty(), "{note}");
                }
                assert_eq!(pad.position().unlocked_liquidity, event.restart_liquidity, "{note}");
                // Every token is accounted for: out of the pool with the
                // removal, back with the sale and the restart.
                let restart_tokens = restarted.first().map_or(0, |add| add.token_a_amount);
                assert_eq!(
                    pad.token_amount(&a.damm_token_a_vault) + removal.token_a_amount,
                    pool_tokens + event.tokens_sold + restart_tokens,
                    "{note}"
                );
                assert_eq!(
                    pad.token_amount(&vault) + event.tokens_sold + restart_tokens,
                    vault_before + removal.token_a_amount,
                    "{note}"
                );

                vector.insert("pulled".into(), json!(true));
                vector.insert("liquidityLamports".into(), json!(lamports.to_string()));
                vector.insert("tokensSold".into(), json!(event.tokens_sold.to_string()));
                vector.insert("restartAfter".into(), json!(restart_after));
                Pull {
                    pulled: true,
                    removal_lamports: removal.token_b_amount,
                    removal_tokens: removal.token_a_amount,
                    drop_lamports,
                    drop_fee,
                    lamports,
                    tokens_sold: event.tokens_sold,
                    restart_after,
                }
            }
            Err(failed) => {
                let error = refusal(&failed.err, &failed.meta.logs);
                // A refused pull leaves everything as it was.
                assert_eq!(pad.env.svm.get_account(&a.pool).unwrap().data, pool_account.data, "{note}");
                assert_eq!(pad.env.svm.get_account(&a.position).unwrap().data, position_account.data, "{note}");
                assert_eq!(pad.token_amount(&vault), vault_before, "{note}");
                assert_eq!(pad.token_amount(&a.damm_token_b_vault), pool_sol, "{note}");
                vector.insert("pulled".into(), json!(false));
                vector.insert("error".into(), json!(error));
                vector.insert("liquidityLamports".into(), json!("0"));
                vector.insert("tokensSold".into(), json!("0"));
                vector.insert("restartAfter".into(), json!(false));
                Pull::default()
            }
        };
        self.vectors.push(Value::Object(vector));

        // The formula, from the same accounts.
        let worked = worked_out(&pool, &position, vault_before, restart_pending);
        if worked != measured {
            self.mismatches.push(format!(
                "{} / {note}:\n  measured {measured:?}\n  formula  {worked:?}\n  inputs: unlocked {}, liquidity {}, \
                 sqrt price {}, minimum {}, maximum {}, init {}, fee {}, vault {vault_before}, restart pending \
                 {restart_pending}, status {}",
                self.scenario,
                position.unlocked_liquidity,
                pool.liquidity,
                pool.sqrt_price,
                pool.sqrt_min_price,
                pool.sqrt_max_price,
                pool.pool_fees.init_sqrt_price,
                fee_numerator(&pool),
                pool.pool_status,
            ));
        }
        measured
    }
}

/// A small deterministic generator (splitmix64), so the trades are the same
/// on every run.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }
}

/// An amount of lamports in SOL: "0.001 SOL", "10,000 SOL".
fn sol(lamports: u64) -> String {
    let (whole, part) = (lamports / SOL, lamports % SOL);
    let digits = whole.to_string();
    let mut grouped = String::new();
    for (i, digit) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    if part == 0 {
        format!("{grouped} SOL")
    } else {
        format!("{grouped}.{} SOL", format!("{part:09}").trim_end_matches('0'))
    }
}

/// Where a price stands in the fee schedule, in words.
fn fee_step(pool: &Pool) -> String {
    let schedule = schedule(pool);
    let numerator = fee_numerator(pool);
    let step = (schedule.cliff_fee_numerator - numerator) / schedule.reduction_factor;
    let fee = format!("{}.{:02}%", numerator / 10_000_000, numerator / 100_000 % 100);
    match step {
        0 => format!("the cliff fee, {fee}"),
        1 => format!("one fee step down, {fee}"),
        step if step == u64::from(schedule.number_of_period) => format!("past the last fee step, {fee}"),
        step => format!("{step} fee steps down, {fee}"),
    }
}

// ------------------------------------------------------------------ scenarios

/// The tests' usual template, launched with the smallest trusted sale there
/// can be, so it opens just above its minimum price: pulled at once, and after
/// buys from 0.001 SOL to 10,000 SOL, past one fee step and past all of them.
fn buys_of_every_size(book: &mut Book, base: &Launchpad) {
    book.scenario = "no outsiders, the 50 SOL template: pulls after buys from 0.001 SOL to 10,000 SOL";
    let opening = fee_step(&base.pool());
    book.pull(&mut fork(base), format!("right after a launch with 0.001 SOL, just above the minimum price: {opening}"));
    for size in [SOL / 1_000, SOL, 10 * SOL, 150 * SOL, 1_000 * SOL, 10_000 * SOL] {
        let mut pad = fork(base);
        let trader = pad.trader();
        pad.buy(&trader, size);
        let note = format!("after a buy for {}: {}", sol(size), fee_step(&pad.pool()));
        let pulled = book.pull(&mut pad, note);
        assert!(pulled.restart_after);
    }
}

/// The drop pays the fee of the price the pull starts at: just below the
/// first fee step the cliff fee, at the step one step less.
fn at_the_first_fee_step(book: &mut Book, base: &Launchpad) {
    book.scenario = "no outsiders, the 50 SOL template: the price drop's fee on both sides of the first fee step";
    let start = base.pool();
    let edge = step_price(&start, 1);

    // The last price below the edge that a buy can reach.
    let mut below = fork(base);
    let trader = below.trader();
    let gross = gross_for(net_to_reach(&start, edge) - 1, fee_numerator(&start));
    below.buy(&trader, gross);
    assert!(below.pool().sqrt_price < edge);
    assert_eq!(net_to_reach(&below.pool(), edge), 1);
    assert_eq!(fee_numerator(&below.pool()), step_fee(&start, 0));
    let step = fee_step(&below.pool());
    book.pull(&mut below, format!("after a buy for {}: the last price below the first fee step, {step}", sol(gross)));

    // The first price at or past the edge.
    let mut at = fork(base);
    let trader = at.trader();
    let gross = gross_for(net_to_reach(&start, edge), fee_numerator(&start));
    at.buy(&trader, gross);
    assert!(at.pool().sqrt_price >= edge);
    assert_eq!(fee_numerator(&at.pool()), step_fee(&start, 1));
    let step = fee_step(&at.pool());
    book.pull(&mut at, format!("after a buy for {}: the first price of the first fee step, {step}", sol(gross)));
}

/// Three traders buy and sell forty times, drawn from a fixed seed: the
/// position's fees pile up, and the pull claims them apart from its SOL.
fn trades_back_and_forth(book: &mut Book, base: &Launchpad) {
    book.scenario = "no outsiders, the 50 SOL template: a pull after forty trades back and forth";
    let mut pad = fork(base);
    let traders = [pad.trader(), pad.trader(), pad.trader()];
    let mut random = Random(2026_11_19);
    for _ in 0..40 {
        let trader = &traders[random.below(3) as usize];
        let held = pad.token_amount(&trader.tokens);
        if held == 0 || random.below(3) > 0 {
            // From 0.001 SOL to about 17 SOL, small amounts as likely as large.
            let bits = 20 + random.below(15);
            pad.buy(trader, SOL / 1_000 + random.below(1 << bits));
        } else {
            pad.sell(trader, 1 + random.below(held));
        }
    }
    let note = format!("after forty trades by three traders: {}", fee_step(&pad.pool()));
    book.pull(&mut pad, note);
}

/// Anyone can send tokens to the token's vault. The drop then offers more,
/// but needs no more to reach the minimum: the rest goes into the restart.
fn extra_tokens_in_the_vault(book: &mut Book, base: &Launchpad) {
    book.scenario = "no outsiders, the 50 SOL template: tokens sent to the vault before the pull";
    let mut pad = fork(base);
    let holder = pad.trader();
    pad.buy(&holder, 10 * SOL);
    let plain = book.pull(&mut fork(&pad), "after a buy for 10 SOL");
    send_to_vault(&mut pad, &holder, 1_000 * TOKEN);
    let sent = book.pull(&mut pad, "after a buy for 10 SOL, the buyer sent 1,000 tokens to the vault");
    assert_eq!((sent.lamports, sent.tokens_sold, sent.restart_after), (plain.lamports, plain.tokens_sold, true));
}

/// A pull, its restart and the cycles after it. Right after a pull the price
/// is exactly the minimum: there is nothing to take. A buy of 2 lamports
/// lifts it by the least a buy can. A new buyer's SOL is the next cycle's.
fn cycles(book: &mut Book, base: &Launchpad) {
    book.scenario = "no outsiders, the 50 SOL template: a pull, its restart and the cycles after it";
    let mut pad = fork(base);
    let (anna, ben) = (pad.trader(), pad.trader());
    pad.buy(&anna, 30 * SOL);
    pad.buy(&ben, 5 * SOL);
    let first = book.pull(&mut pad, "first cycle: Anna bought for 30 SOL, Ben for 5 SOL");
    assert!(first.restart_after);
    // The restart kept a few base units back in the vault.
    assert!(vault_tokens(&pad) >= bench::RESTART_MARGIN);

    let at_minimum = book.pull(&mut fork(&pad), "right after the restart: exactly at the minimum price");
    assert_eq!((at_minimum.lamports, at_minimum.tokens_sold), (0, 0));

    let mut lifted = fork(&pad);
    let trader = lifted.trader();
    lifted.buy(&trader, 2);
    assert!(lifted.pool().sqrt_price > lifted.pool().sqrt_min_price);
    book.pull(&mut lifted, "after the restart, a buy for 2 lamports: one lamport above the minimum price");

    // The second cycle: holders of the first sell into what a new buyer paid.
    let cara = pad.trader();
    pad.buy(&cara, 2 * SOL);
    pad.sell(&anna, 1_000 * TOKEN);
    book.pull(
        &mut pad,
        "second cycle: Cara bought for 2 SOL and Anna sold 1,000 tokens; the vault held the restart's dust",
    );

    // The third.
    let dora = pad.trader();
    let bought = pad.buy(&dora, 100 * SOL);
    pad.sell(&dora, bought / 2);
    let note = format!("third cycle: Dora bought for 100 SOL and sold half back: {}", fee_step(&pad.pool()));
    book.pull(&mut pad, note);
}

/// The smallest template of the tests. Bought nearly empty, half the vault
/// can't sell the anchor's slice down to the minimum: the restart stays owed
/// without any outsider, and the next pull is refused.
fn the_smallest_template(book: &mut Book) {
    book.scenario = "no outsiders, a 0.001 SOL template: up to nearly the whole supply bought";
    let base = live("0.001 SOL", 61, SOL_0_001, &[MIN_DEPOSIT]);
    book.pull(&mut fork(&base), "right after a launch with 0.001 SOL");
    for size in [SOL, 10_000 * SOL] {
        let mut pad = fork(&base);
        let trader = pad.trader();
        pad.buy(&trader, size);
        let note = format!("after a buy for {}: {}", sol(size), fee_step(&pad.pool()));
        let pulled = book.pull(&mut pad, note);
        if size == SOL {
            assert!(pulled.restart_after);
        } else {
            assert!(!pulled.restart_after, "the anchor's slice was sold down to the minimum");
            book.pull(&mut pad, "again, with the restart owed");
        }
    }
}

/// Tokens launched under other templates: TT 15's, the template of
/// 2026-11-19, and a 1,000 SOL one.
fn other_templates(book: &mut Book) {
    book.scenario = "no outsiders, a 0.5 SOL template, as TT 15 on devnet was";
    let base = live("0.5 SOL", 15, SOL_0_5, &[SOL / 50]);
    for size in [3 * SOL, 100 * SOL] {
        let mut pad = fork(&base);
        let trader = pad.trader();
        pad.buy(&trader, size);
        let note = format!("after a buy for {}: {}", sol(size), fee_step(&pad.pool()));
        book.pull(&mut pad, note);
    }

    book.scenario = "no outsiders, the 100 SOL template of 2026-11-19";
    let base = live("100 SOL", 71, SOL_100, &[50 * SOL]);
    book.pull(&mut fork(&base), format!("right after a launch with 50 SOL: {}", fee_step(&base.pool())));
    for size in [950 * SOL, 9_950 * SOL] {
        let mut pad = fork(&base);
        let trader = pad.trader();
        pad.buy(&trader, size);
        let note = format!("after a buy for {}: {}", sol(size), fee_step(&pad.pool()));
        book.pull(&mut pad, note);
    }

    book.scenario = "no outsiders, a 1,000 SOL template";
    let mut pad = live("1,000 SOL", 16, SOL_1000, &[5 * SOL]);
    let trader = pad.trader();
    pad.buy(&trader, 10_000 * SOL);
    let note = format!("after a launch with 5 SOL and a buy for 10,000 SOL: {}", fee_step(&pad.pool()));
    book.pull(&mut pad, note);
}

/// A token launched with 200 SOL and a holder who bought for 150 SOL; then
/// an outsider buys for `outsider_sol` and puts those tokens, with SOL of
/// their own, into a position in Bench's pool. Returns the holder.
fn with_an_outsider(seed: &str, number: u32, outsider_sol: u64) -> (Launchpad, Trader) {
    let mut pad = live(seed, number, SOL_50, &[200 * SOL]);
    let holder = pad.trader();
    pad.buy(&holder, 150 * SOL);
    let outsider = pad.trader();
    let tokens = pad.buy(&outsider, outsider_sol);
    // The liquidity those tokens are worth at the current price, a little
    // less so rounding can't ask for more than the outsider holds.
    let pool = pad.pool();
    let liquidity = token_only_liquidity(tokens, pool.sqrt_price, pool.sqrt_max_price).unwrap() / 100 * 99;
    pad.fund_wsol(&outsider, 1_000 * SOL);
    pad.add_outside_liquidity(&outsider, liquidity);
    assert_eq!(pad.pool().liquidity, pool.liquidity + liquidity);
    assert_eq!(pad.pool().sqrt_price, pool.sqrt_price);
    (pad, holder)
}

/// A small outsider: the drop sells their position down to the minimum too,
/// and takes all its SOL.
fn a_small_outsider(book: &mut Book) {
    book.scenario = "outside liquidity: a small outsider";
    let (mut pad, _) = with_an_outsider("small outsider", 81, SOL);
    let pulled = book.pull(&mut pad, "an outsider bought for 1 SOL and put those tokens into a position of their own");
    assert!(pulled.restart_after);
}

/// A big outsider: half the vault stops the drop above the minimum, the
/// restart stays owed and the next pull is refused, until holders have sold
/// down and `reseed` has finished the restart.
fn a_big_outsider(book: &mut Book) -> (Launchpad, Trader) {
    book.scenario = "outside liquidity: a big outsider, and the restart it leaves owed";
    let (base, holder) = with_an_outsider("big outsider", 82, 40 * SOL);
    let mut pad = fork(&base);
    let pulled = book.pull(&mut pad, "an outsider bought for 40 SOL and put those tokens into a position of their own");
    assert!(!pulled.restart_after);
    book.pull(&mut pad, "again, with the restart owed");

    // Holders sell to within 0.1% of the vault of the minimum, and `reseed`
    // finishes the restart (as in `reseed.rs`).
    let needed = pad.tokens_to_minimum();
    pad.sell(&holder, needed - vault_tokens(&pad) / 5_000);
    ok(pad.try_reseed());
    assert!(!pad.record().unwrap().restart_pending);
    let buyer = pad.trader();
    pad.buy(&buyer, SOL);
    book.pull(&mut pad, "after holders sold down and reseed finished the restart: a buy for 1 SOL");
    (base, holder)
}

/// The drop offers half the vault. A holder sends tokens to the vault so that
/// half is exactly what the drop needs to reach the minimum, one base unit
/// less, and one more.
fn the_edge_of_half_the_vault(book: &mut Book, base: &Launchpad, holder: &Trader) {
    book.scenario = "outside liquidity: half the vault exactly what the drop needs, one base unit less and one more";
    let vault = token_vault_pda(&base.mint);
    let before = base.token_amount(&vault);

    // What the drop needs, and what the removal adds to the vault: a pull on a
    // copy of the chain whose vault holds far more than enough (written in).
    let mut probe = fork(base);
    let mut account = probe.env.svm.get_account(&vault).unwrap();
    account.data[64..72].copy_from_slice(&(before + SUPPLY).to_le_bytes());
    probe.env.svm.set_account(vault, account).unwrap();
    let meta = probe.pull().meta;
    let event: Pulled = event_of(&meta.logs);
    assert!(!event.restart_pending, "even that wasn't enough");
    let needed = event.tokens_sold;
    let removed = damm_events::<EvtLiquidityChange>(&meta)[0].token_a_amount;
    let exact = 2 * needed - before - removed;
    assert!(exact > 1 && base.token_amount(&holder.tokens) > exact + 2);

    for (sent, offered, what) in [
        (exact - 1, needed - 1, "one base unit less than"),
        (exact, needed, "exactly"),
        (exact + 2, needed + 1, "one base unit more than"),
    ] {
        let mut pad = fork(base);
        send_to_vault(&mut pad, holder, sent);
        let note = format!(
            "a holder sent {sent} base units to the vault: half of it after the removal is {what} the {needed} \
             the drop needs to reach the minimum"
        );
        let pulled = book.pull(&mut pad, note);
        assert_eq!(pulled.tokens_sold, offered.min(needed));
        assert_eq!(pulled.restart_after, offered >= needed);
    }
}

/// Meteora can disable a pool: it then takes no trade, and the pull's drop
/// is a trade.
fn a_disabled_pool(book: &mut Book, base: &Launchpad) {
    book.scenario = "a pool Meteora has disabled";
    let mut pad = fork(base);
    let trader = pad.trader();
    pad.buy(&trader, SOL);
    // No key here can send DAMM v2's `set_pool_status`, so the status is
    // written into the account: 1 is disabled.
    let address = pad.addresses().pool;
    let mut account = pad.env.svm.get_account(&address).unwrap();
    let status = 8 + core::mem::offset_of!(Pool, pool_status);
    assert_eq!(account.data[status], 0);
    account.data[status] = 1;
    pad.env.svm.set_account(address, account).unwrap();
    book.pull(&mut pad, "after a buy for 1 SOL, disabled: the status written into the account");
}

// ------------------------------------------------------------------ the vectors

fn vectors() -> (Value, Vec<String>) {
    let mut book = Book::default();
    // The tests' usual template, launched with the smallest trusted sale
    // there can be, so it opens just above the starting price.
    let base = live("50 SOL", 41, SOL_50, &[MIN_DEPOSIT]);
    buys_of_every_size(&mut book, &base);
    at_the_first_fee_step(&mut book, &base);
    trades_back_and_forth(&mut book, &base);
    extra_tokens_in_the_vault(&mut book, &base);
    cycles(&mut book, &base);
    the_smallest_template(&mut book);
    other_templates(&mut book);
    a_small_outsider(&mut book);
    let (big, holder) = a_big_outsider(&mut book);
    the_edge_of_half_the_vault(&mut book, &big, &holder);
    a_disabled_pool(&mut book, &base);

    let vectors = json!({
        "about": "Golden vectors for \"Trusted with\" (trustedWithLamports, app/lib/market/numbers.ts): what the \
            owner's pull (withdraw_all) takes out of the token's DAMM v2 pool for them, measured by pulling in LiteSVM \
            with Bench's program and Meteora's DAMM v2 program itself (anchor/programs/bench/tests/fixtures/cp_amm.so, \
            mainnet's build). Each vector holds, as they were just before the pull: the pool account (pool, base64), \
            Bench's position account (position, base64), the tokens in the token's vault, the PDA [\"token_vault\", \
            mint] of Bench's program (vaultTokens, base units), and the launch record's restart_pending \
            (restartPending). Then what the pull did. pulled: whether it landed; if not, error is the name of the \
            error it was refused with, Bench's own or DAMM v2's passed on. liquidityLamports: the lamports the pull \
            took out of the pool for the owner, the position's fees excluded, measured as the decrease of the pool's \
            SOL vault (token B vault) over the pull's transaction less the position's fees the pull claimed, which \
            Bench's Pulled event reports (fees_claimed) and DAMM v2's claim event confirmed to the lamport \
            (EvtClaimPositionFee.fee_b_claimed). In every pull that landed it also equals what DAMM v2's events say \
            the removal of the unlocked liquidity paid (EvtLiquidityChange.token_b_amount) plus what the price drop's \
            swap paid after the pool's fee (EvtSwap2 output_amount), and what the owner was paid or kept less what \
            waited for them in the token's SOL vault before and the claimed fees less Bench's half. Not in it: the \
            fees the pull \
            claimed, SOL that waited for the owner before, and the transaction's own costs. tokensSold: the vault \
            tokens the price drop sold (the Pulled event's tokens_sold, equal to the swap event's input). \
            restartAfter: whether the pull ended at the pool's minimum price and so restarted (the Pulled event's \
            restart_pending, negated). A refused pull took nothing: liquidityLamports and tokensSold 0, restartAfter \
            false. Tokens sent to the vault were sent by a holder with an ordinary SPL Token transfer, as anyone \
            can. One pool account holds what no instruction of the test could put there, written into the account, \
            and its note says so: a disabled pool's status. The test also holds every vector to the formula of \
            trustedWithLamports (worked_out in the test). Generated by anchor/programs/bench/tests/pull_vectors.rs; \
            regenerate with BENCH_WRITE_VECTORS=1 cargo test --test pull_vectors.",
        "dammProgram": {
            "address": CP_AMM.to_string(),
            "sha256": hex(&sha256(cp_amm_bytes())),
        },
        "vectors": book.vectors,
    });
    (vectors, book.mismatches)
}

#[test]
fn pull_vectors_are_current() {
    let (vectors, mismatches) = vectors();
    if std::env::var("BENCH_WRITE_VECTORS").as_deref() == Ok("1") {
        std::fs::create_dir_all(std::path::Path::new(FIXTURE).parent().unwrap()).unwrap();
        std::fs::write(FIXTURE, serde_json::to_string_pretty(&vectors).unwrap() + "\n").unwrap();
    } else {
        let committed: Value = serde_json::from_str(
            &std::fs::read_to_string(FIXTURE)
                .expect("tests/fixtures/pull.vectors.json missing: run with BENCH_WRITE_VECTORS=1"),
        )
        .unwrap();
        assert!(
            committed == vectors,
            "tests/fixtures/pull.vectors.json is stale: regenerate with BENCH_WRITE_VECTORS=1"
        );
    }
    assert!(
        mismatches.is_empty(),
        "{} of the pulls differ from the formula:\n{}",
        mismatches.len(),
        mismatches.join("\n")
    );
}

/// The formula's wide arithmetic agrees with the program's own
/// (`bench::math`): products and divisions by numbers of up to 128 bits
/// directly, and by numbers of up to 256 bits as two divisions in a row
/// (`floor(floor(x / c) / d)` is `floor(x / (c * d))`).
#[test]
fn the_formula_s_arithmetic_agrees_with_the_program_s() {
    let mut random = Random(2026_11_19);
    // A number of up to `bits` bits, its size drawn too.
    let mut draw = |bits: u64| {
        let size = 1 + random.below(bits);
        let value = (u128::from(random.next()) << 64) | u128::from(random.next());
        if size >= 128 {
            value
        } else {
            value & ((1u128 << size) - 1)
        }
    };
    for _ in 0..3_000 {
        let (a, b, c) = (draw(128), draw(128), draw(128).max(1));
        let exact = U256::mul_u128(a, b);
        if let Some(quotient) = exact.checked_div_u128(c) {
            let whole = U256::mul_u128(quotient, c) == exact;
            assert_eq!(mul_div(Wide::of(a), Wide::of(b), Wide::of(c), false), quotient, "{a} * {b} / {c}");
            assert_eq!(mul_div(Wide::of(a), Wide::of(b), Wide::of(c), true), quotient + u128::from(!whole));
            let d = draw(128).max(1);
            if let Some(twice) = U256::from_u128(quotient).checked_div_u128(d) {
                let wide = Wide::of(c).mul(Wide::of(d));
                assert_eq!(mul_div(Wide::of(a), Wide::of(b), wide, false), twice, "{a} * {b} / ({c} * {d})");
            }
        }
    }
}
