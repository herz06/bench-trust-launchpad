//! Golden vectors for the browser's trade quote (`app/lib/trade/quote.ts`):
//! trades on Bench tokens' pools, made against Meteora's DAMM v2 program
//! itself (mainnet's build, `tests/fixtures/cp_amm.so`) with `swap2` in its
//! "exact in" mode, as a member's trade is sent.
//!
//! Each vector holds the pool account as it was just before a trade, the
//! trade, and what the program did with it: whether it filled it, what the
//! trader received, the fee it took and the price afterwards. The app's quote
//! must give exactly that from the pool account alone
//! (`app/lib/trade/quote.test.ts`).
//!
//! Nothing a vector says the program did is worked out here. Where a pool is
//! wanted at a particular price (the edge of a fee step, a price from which a
//! sale ends exactly on the minimum), the test works out what to trade to get
//! there, trades it, and checks where the pool arrived. What a trade moved is
//! read from the trader's token accounts, the fee from DAMM v2's own swap
//! event, and every fill is held against the pool's vaults and fee counters.
//!
//! A few pool accounts hold what no instruction here could put there. It is
//! written into the account instead, and those vectors' notes say so: the
//! status of a pool Meteora has disabled, and the price to the unit on either
//! side of a fee step's edge (a trade moves the price by millions of units a
//! lamport, so none lands on a chosen unit). Traders are given wrapped SOL
//! the way the harness does, and tokens where a sale needs more of them than
//! one trader could have bought.
//!
//! The owners and the mints are derived from fixed seeds, and the clock
//! stands where the tests put it, so the pool accounts come out the same on
//! every run. The test checks that the committed
//! `tests/fixtures/quote.vectors.json` is current. Regenerate it with
//! `BENCH_WRITE_VECTORS=1 cargo test --test quote_vectors`.

mod common;

use anchor_lang::{AnchorDeserialize, Discriminator, InstructionData, ToAccountMetas};
use bench::cp_amm::{self, accounts::Pool, events::EvtSwap2};
use bench::math::{mul_div_floor, token_only_liquidity, U256};
use common::launchpad::*;
use common::pulls::*;
use common::*;
use litesvm::types::TransactionMetadata;
use serde_json::{json, Map, Value};
use solana_sdk::{
    instruction::{Instruction, InstructionError},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::{Transaction, TransactionError},
};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/quote.vectors.json");

/// Anchor's tag for an event sent as an instruction to the program itself
/// (`emit_cpi!`), which is how DAMM v2 reports a swap.
const EVENT_IX_TAG: [u8; 8] = [0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d];
/// DAMM v2's fee denominator: a fee of 15,000,000 is 1.5%.
const FEE_DENOMINATOR: u64 = 1_000_000_000;
/// DAMM v2's trade directions, as its swap event names them.
const TOKEN_FOR_SOL: u8 = 0;
const SOL_FOR_TOKEN: u8 = 1;
/// A token is 10^6 base units.
const TOKEN: u64 = 1_000_000;
const SOL: u64 = LAMPORTS_PER_SOL;

/// (M0 in lamports, sqrt_min_price, fee step): Python's numbers, as in
/// `close_sale.rs`.
type Template = (u64, u128, u32);
/// The template of `docs/creator-withdrawal-model.md`.
const SOL_50: Template = (M0, SQRT_MIN_PRICE, FEE_STEP_BPS);
/// The template TT 15 was launched under on devnet (`docs/docs-index.md`, step 6).
const SOL_0_5: Template = (500_000_000, 90_010_894_435_980_367, 232_768);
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
    let owner = Keypair::new_from_array(sha256(format!("bench-quote-vector-owner {seed}").as_bytes()));
    // Ground like the backend's: the first whose address sorts before wrapped SOL's.
    let mint = (0u32..)
        .map(|n| Keypair::new_from_array(sha256(format!("bench-quote-vector-mint {seed} {n}").as_bytes())))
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

/// A copy of the whole chain as it stands, to trade on without moving the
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

/// The trader holds at least `amount` tokens, as if other holders had sent
/// them theirs: written into the account, the way the harness wraps SOL.
fn give_tokens(pad: &mut Launchpad, trader: &Trader, amount: u64) {
    if pad.token_amount(&trader.tokens) >= amount {
        return;
    }
    let mut account = pad.env.svm.get_account(&trader.tokens).unwrap();
    account.data[64..72].copy_from_slice(&amount.to_le_bytes());
    pad.env.svm.set_account(trader.tokens, account).unwrap();
}

/// The market-cap fee schedule a pool stores.
fn schedule(pool: &Pool) -> cp_amm::accounts::PodAlignedFeeMarketCapScheduler {
    bytemuck::pod_read_unaligned(&pool.pool_fees.base_fee.base_fee_info.data)
}

// ------------------------------------------------------------------ steering
//
// What to trade so that a pool arrives at a wanted price. None of it goes
// into a vector, and every use checks where the pool arrived.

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
    let kept = |gross: u64| gross - (u128::from(gross) * u128::from(fee)).div_ceil(u128::from(FEE_DENOMINATOR)) as u64;
    let estimate = (u128::from(net) * u128::from(FEE_DENOMINATOR) / u128::from(FEE_DENOMINATOR - fee)) as u64;
    (estimate.saturating_sub(3)..=estimate.saturating_add(3))
        .find(|gross| kept(*gross) == net)
        .expect("no payment leaves exactly that much after the fee")
}

/// DAMM v2's price after a sale of `tokens` (the SDK's
/// `getNextSqrtPriceFromAmountInARoundingUp`):
/// `liquidity * price / (liquidity + tokens * price)`, rounded up.
fn price_after_sale(liquidity: u128, price: u128, tokens: u128) -> u128 {
    let product = U256::mul_u128(liquidity, price);
    let divisor = liquidity + tokens * price;
    let quotient = product.checked_div_u128(divisor).unwrap();
    quotient + u128::from(U256::mul_u128(quotient, divisor) != product)
}

/// The fewest lamports (reaching the pool) that take the price to one of the
/// rare prices from which a sale of one base unit more than the harness's
/// `tokens_to_minimum` would end, rounded up, exactly at `landing`: the
/// pool's minimum (that sale is still filled) or one price unit below it
/// (refused by the least there can be). About one price in 43,000 is such.
fn net_to_a_price_that_sells_down_onto(pool: &Pool, landing: u128) -> u64 {
    let (liquidity, min) = (pool.liquidity, pool.sqrt_min_price);
    (1u64..5_000_000)
        .find(|net| {
            let rise = U256::new(u128::from(*net), 0).checked_div_u128(liquidity).unwrap();
            let price = pool.sqrt_price + rise;
            let one_more = mul_div_floor(liquidity, price - min, price).unwrap() / min + 1;
            price_after_sale(liquidity, price, one_more) == landing
        })
        .expect("no such price within 0.005 SOL")
}

/// Writes a price into the pool account. A buy moves the price by millions
/// of units a lamport, so no trade lands on a chosen unit: where a vector
/// needs one, it is written, less than a lamport's worth from where the pool
/// stood.
fn write_price(pad: &mut Launchpad, sqrt_price: u128) {
    let address = pad.addresses().pool;
    let mut account = pad.env.svm.get_account(&address).unwrap();
    let at = 8 + core::mem::offset_of!(Pool, sqrt_price);
    assert_eq!(account.data[at..at + 16], pad.pool().sqrt_price.to_le_bytes());
    account.data[at..at + 16].copy_from_slice(&sqrt_price.to_le_bytes());
    pad.env.svm.set_account(address, account).unwrap();
    assert_eq!(pad.pool().sqrt_price, sqrt_price);
}

// ------------------------------------------------------------------ trading

/// One `swap2`, exact in.
#[derive(Clone, Copy)]
struct Order {
    buy: bool,
    /// Lamports for a buy, base units for a sale.
    amount: u64,
    /// The least it may bring: `swap2`'s `amount_1`.
    minimum_out: u64,
    /// The wrapped-SOL account named as the referral, as Bench's trades name
    /// the treasury's.
    referral: Option<Pubkey>,
    /// Also record the largest sale the program would fill at this moment.
    bottom: bool,
}

impl Order {
    fn buy(lamports: u64) -> Self {
        Self { buy: true, amount: lamports, minimum_out: 0, referral: None, bottom: false }
    }

    fn sell(tokens: u64) -> Self {
        Self { buy: false, amount: tokens, minimum_out: 0, referral: None, bottom: false }
    }

    fn at_least(mut self, minimum_out: u64) -> Self {
        self.minimum_out = minimum_out;
        self
    }

    fn referred(mut self, referral: Option<Pubkey>) -> Self {
        self.referral = referral;
        self
    }

    fn with_bottom(mut self) -> Self {
        self.bottom = true;
        self
    }
}

/// What a filled trade did.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Fill {
    /// What the trader received: base units for a buy, lamports for a sale.
    received: u64,
    /// The whole trading fee, in lamports.
    fee: u64,
    /// The pool's price afterwards.
    sqrt_price: u128,
}

fn swap_ix(pad: &Launchpad, trader: &Trader, order: &Order) -> Instruction {
    let a = pad.addresses();
    let (input, output) = if order.buy { (trader.wsol, trader.tokens) } else { (trader.tokens, trader.wsol) };
    Instruction {
        program_id: CP_AMM,
        accounts: cp_amm::client::accounts::Swap2 {
            pool_authority: a.pool_authority,
            pool: a.pool,
            input_token_account: input,
            output_token_account: output,
            token_a_vault: a.damm_token_a_vault,
            token_b_vault: a.damm_token_b_vault,
            token_a_mint: pad.mint,
            token_b_mint: WSOL,
            payer: trader.wallet.pubkey(),
            token_a_program: TOKEN_PROGRAM_ID,
            token_b_program: TOKEN_PROGRAM_ID,
            referral_token_account: order.referral,
            event_authority: a.event_authority,
            program: CP_AMM,
        }
        .to_account_metas(None),
        data: cp_amm::client::args::Swap2 {
            _params: cp_amm::types::SwapParameters2 {
                amount_0: order.amount,
                amount_1: order.minimum_out,
                swap_mode: EXACT_IN,
            },
        }
        .data(),
    }
}

/// The swap event of a transaction: DAMM v2 sends it to itself as an
/// instruction, so it is among the instructions the swap called.
#[track_caller]
fn swap_event(meta: &TransactionMetadata) -> EvtSwap2 {
    let found: Vec<EvtSwap2> = meta
        .inner_instructions
        .iter()
        .flatten()
        .map(|inner| &inner.instruction.data)
        .filter(|data| data.len() > 16 && data[..8] == EVENT_IX_TAG && data[8..16] == *EvtSwap2::DISCRIMINATOR)
        .map(|data| EvtSwap2::deserialize(&mut &data[16..]).unwrap())
        .collect();
    assert_eq!(found.len(), 1, "expected one swap event; logs:\n{}", meta.logs.join("\n"));
    found.into_iter().next().unwrap()
}

/// DAMM v2's name for the error a refused swap ended with
/// (`anchor/idls/cp_amm.json`). Anything else isn't the pool refusing.
#[track_caller]
fn refusal(err: &TransactionError, logs: &[String]) -> &'static str {
    // The swap is instruction 1, after the compute budget's.
    let TransactionError::InstructionError(1, InstructionError::Custom(code)) = err else {
        panic!("not a refusal by the pool: {err:?}\nlogs:\n{}", logs.join("\n"));
    };
    match code {
        6002 => "ExceededSlippage",
        6003 => "PoolDisabled",
        6006 => "AmountIsZero",
        6015 => "PriceRangeViolation",
        other => panic!("unexpected error {other}\nlogs:\n{}", logs.join("\n")),
    }
}

/// A 256-bit counter of DAMM v2's, stored lowest byte first.
fn wide(bytes: &[u8; 32]) -> U256 {
    U256::new(
        u128::from_le_bytes(bytes[16..].try_into().unwrap()),
        u128::from_le_bytes(bytes[..16].try_into().unwrap()),
    )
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

/// The fee the program charges at the pool's price, over 10^9: what a buy of
/// 1 SOL pays, asked of the program itself on a copy of the chain.
fn fee_now(pad: &Launchpad, trader: &Trader) -> u64 {
    let mut copy = fork(pad);
    copy.fund_wsol(trader, SOL);
    let ix = swap_ix(&copy, trader, &Order::buy(SOL));
    let meta = ok(send_with_budget(&mut copy.env, &trader.wallet, ix));
    SOL - swap_event(&meta).swap_result.excluded_fee_input_amount
}

/// The most tokens the program fills in one sale as the pool stands, and the
/// lamports that sale brings: found by trying sales on a copy of the chain,
/// never computed. 0 tokens if it fills none.
fn largest_sale(pad: &Launchpad, trader: &Trader) -> (u64, u64) {
    // More than could ever be sold: four times the supply.
    let beyond = 4 * SUPPLY;
    let mut probe = fork(pad);
    give_tokens(&mut probe, trader, beyond);
    // What a sale of `tokens` would bring, or `None` if the pool refuses it
    // because it would take the price below the minimum.
    let try_sale = |tokens: u64| -> Option<u64> {
        let tx = Transaction::new_signed_with_payer(
            &[compute_limit_ix(1_400_000), swap_ix(&probe, trader, &Order::sell(tokens))],
            Some(&trader.wallet.pubkey()),
            &[&trader.wallet],
            probe.env.svm.latest_blockhash(),
        );
        match probe.env.svm.simulate_transaction(tx) {
            Ok(simulated) => Some(swap_event(&simulated.meta).swap_result.output_amount),
            Err(failed) => {
                assert_eq!(refusal(&failed.err, &failed.meta.logs), "PriceRangeViolation");
                None
            }
        }
    };
    // `low` fills (or is 0), `high` is refused. The harness's own estimate
    // narrows the search where the program agrees with it.
    let (mut low, mut high) = (0u64, beyond);
    assert!(try_sale(high).is_none());
    let guess = pad.tokens_to_minimum();
    for candidate in [guess.saturating_sub(8), guess + 8] {
        if candidate > low && candidate < high {
            if try_sale(candidate).is_some() {
                low = candidate;
            } else {
                high = candidate;
            }
        }
    }
    while high - low > 1 {
        let middle = low + (high - low) / 2;
        if try_sale(middle).is_some() {
            low = middle;
        } else {
            high = middle;
        }
    }
    (low, if low == 0 { 0 } else { try_sale(low).unwrap() })
}

/// The vectors, in the order the trades were made.
#[derive(Default)]
struct Book {
    scenario: &'static str,
    vectors: Vec<Value>,
}

impl Book {
    /// Sends one trade and records it, filled or refused.
    #[track_caller]
    fn trade(&mut self, pad: &mut Launchpad, trader: &Trader, order: Order, note: impl Into<String>) -> Option<Fill> {
        let note = note.into();
        let a = pad.addresses();
        if order.buy {
            // Wrap what the buy spends and the trader doesn't hold yet.
            let held = pad.token_amount(&trader.wsol);
            if held < order.amount {
                pad.fund_wsol(trader, order.amount - held);
            }
        }
        let (input, output) = if order.buy { (trader.wsol, trader.tokens) } else { (trader.tokens, trader.wsol) };
        let amounts = |pad: &Launchpad| {
            [input, output, a.damm_token_a_vault, a.damm_token_b_vault].map(|account| pad.token_amount(&account))
        };
        let account = pad.env.svm.get_account(&a.pool).unwrap();
        let before = pad.pool();
        let [paid_before, received_before, tokens_before, sol_before] = amounts(pad);
        let referral_before = order.referral.map(|referral| pad.token_amount(&referral));

        // Every pool here is what the quote takes a Bench pool to be: the
        // token against wrapped SOL, fees in SOL only, the market-cap
        // schedule that never expires, no dynamic fee and nothing compounded.
        assert_eq!(Pubkey::new_from_array(before.token_a_mint.to_bytes()), pad.mint);
        assert_eq!(Pubkey::new_from_array(before.token_b_mint.to_bytes()), WSOL);
        assert_eq!(before.collect_fee_mode, 1);
        assert_eq!(schedule(&before).base_fee_mode, 3);
        assert_eq!(schedule(&before).scheduler_expiration_duration, u32::MAX);
        assert_eq!(before.activation_type, 1);
        assert_eq!(before.pool_fees.dynamic_fee.initialized, 0);
        assert_eq!(before.pool_fees.compounding_fee_bps, 0);

        let mut vector = Map::new();
        vector.insert("scenario".into(), json!(self.scenario));
        vector.insert("note".into(), json!(note));
        vector.insert("pool".into(), json!(base64(&account.data)));
        vector.insert("side".into(), json!(if order.buy { "buy" } else { "sell" }));
        vector.insert("amountIn".into(), json!(order.amount.to_string()));
        vector.insert("minimumOut".into(), json!(order.minimum_out.to_string()));
        vector.insert("referral".into(), json!(order.referral.is_some()));
        if order.bottom {
            let (tokens, brings) = largest_sale(pad, trader);
            vector.insert("largestSale".into(), json!(tokens.to_string()));
            vector.insert("largestSaleBrings".into(), json!(brings.to_string()));
        }

        let ix = swap_ix(pad, trader, &order);
        let fill = match send_with_budget(&mut pad.env, &trader.wallet, ix) {
            Ok(meta) => {
                let event = swap_event(&meta);
                let result = &event.swap_result;
                let after = pad.pool();
                let [paid_after, received_after, tokens_after, sol_after] = amounts(pad);
                let received = received_after - received_before;
                let fee = result.claiming_fee + result.protocol_fee + result.referral_fee;

                // The trader paid the whole amount and received what the event says.
                assert_eq!(paid_before - paid_after, order.amount, "{note}");
                assert_eq!(result.included_fee_input_amount, order.amount, "{note}");
                assert_eq!(result.output_amount, received, "{note}");
                assert_eq!(event.excluded_transfer_fee_amount_out, received, "{note}");
                assert!(received >= order.minimum_out, "{note}");
                // The event is this trade's.
                assert_eq!(event.pool.to_bytes(), a.pool.to_bytes());
                assert_eq!(event.trade_direction, if order.buy { SOL_FOR_TOKEN } else { TOKEN_FOR_SOL });
                assert_eq!(event.has_referral, order.referral.is_some());
                assert_eq!(event.params.amount_0, order.amount);
                assert_eq!(event.params.amount_1, order.minimum_out);
                assert_eq!(event.params.swap_mode, EXACT_IN);
                // Exact in: nothing is left over, and nothing is compounded.
                assert_eq!(result.amount_left, 0, "{note}");
                assert_eq!(result.compounding_fee, 0, "{note}");
                // The price it reports is the pool's, and only the price moved.
                assert_eq!(result.next_sqrt_price, after.sqrt_price, "{note}");
                assert_eq!(after.liquidity, before.liquidity);
                assert_eq!(
                    (after.sqrt_min_price, after.sqrt_max_price),
                    (before.sqrt_min_price, before.sqrt_max_price)
                );

                // The fee, from the pool's own counters: the positions' part
                // and Meteora's, all of it in SOL.
                assert_eq!(
                    after.metrics.total_lp_b_fee - before.metrics.total_lp_b_fee,
                    u128::from(result.claiming_fee),
                    "{note}"
                );
                assert_eq!(after.protocol_b_fee - before.protocol_b_fee, result.protocol_fee, "{note}");
                assert_eq!(
                    after.metrics.total_protocol_b_fee - before.metrics.total_protocol_b_fee,
                    result.protocol_fee,
                    "{note}"
                );
                assert_eq!(after.metrics.total_lp_a_fee, before.metrics.total_lp_a_fee);
                assert_eq!(after.metrics.total_protocol_a_fee, before.metrics.total_protocol_a_fee);
                assert_eq!(after.protocol_a_fee, before.protocol_a_fee);
                assert_eq!(after.fee_a_per_liquidity, before.fee_a_per_liquidity);
                // What the positions can claim grew by their part, per unit
                // of liquidity (scaled by 2^128).
                let (grown, borrow) =
                    wide(&after.fee_b_per_liquidity).lo.overflowing_sub(wide(&before.fee_b_per_liquidity).lo);
                assert_eq!(
                    wide(&after.fee_b_per_liquidity).hi - wide(&before.fee_b_per_liquidity).hi - u128::from(borrow),
                    0
                );
                assert_eq!(
                    Some(grown),
                    U256::new(u128::from(result.claiming_fee), 0).checked_div_u128(before.liquidity),
                    "{note}"
                );
                // Meteora's 20% of the fee, rounded down, and of that the
                // referral's 20% when one is named (`docs/fee-schedule.md`, 3).
                let meteora = u128::from(fee) * u128::from(before.pool_fees.protocol_fee_percent) / 100;
                assert_eq!(u128::from(result.protocol_fee + result.referral_fee), meteora, "{note}");
                let referred = if order.referral.is_some() {
                    meteora * u128::from(before.pool_fees.referral_fee_percent) / 100
                } else {
                    0
                };
                assert_eq!(u128::from(result.referral_fee), referred, "{note}");
                if let (Some(referral), Some(held)) = (order.referral, referral_before) {
                    assert_eq!(pad.token_amount(&referral) - held, result.referral_fee, "{note}");
                }

                // The vaults. The fee stays in the pool's SOL vault, apart
                // from the referral's share, which is paid out at once.
                if order.buy {
                    // The fee comes off the SOL going in.
                    assert_eq!(result.excluded_fee_input_amount, order.amount - fee, "{note}");
                    assert_eq!(sol_after - sol_before, order.amount - result.referral_fee, "{note}");
                    assert_eq!(tokens_before - tokens_after, received, "{note}");
                } else {
                    // The fee comes off the SOL coming out.
                    assert_eq!(result.excluded_fee_input_amount, order.amount, "{note}");
                    assert_eq!(tokens_after - tokens_before, order.amount, "{note}");
                    assert_eq!(sol_before - sol_after, received + result.referral_fee, "{note}");
                }

                vector.insert("filled".into(), json!(true));
                vector.insert("received".into(), json!(received.to_string()));
                vector.insert("feeLamports".into(), json!(fee.to_string()));
                vector.insert("sqrtPriceAfter".into(), json!(after.sqrt_price.to_string()));
                Some(Fill { received, fee, sqrt_price: after.sqrt_price })
            }
            Err(failed) => {
                let error = refusal(&failed.err, &failed.meta.logs);
                // A refused trade leaves the pool as it was.
                assert_eq!(pad.env.svm.get_account(&a.pool).unwrap().data, account.data, "{note}");
                assert_eq!(amounts(pad), [paid_before, received_before, tokens_before, sol_before], "{note}");
                vector.insert("filled".into(), json!(false));
                vector.insert("error".into(), json!(error));
                None
            }
        };
        self.vectors.push(Value::Object(vector));
        fill
    }

    /// A trade that must fill.
    #[track_caller]
    fn fill(&mut self, pad: &mut Launchpad, trader: &Trader, order: Order, note: impl Into<String>) -> Fill {
        let note = note.into();
        self.trade(pad, trader, order, note.clone()).unwrap_or_else(|| panic!("refused: {note}"))
    }

    /// A trade the pool must refuse, with `error`.
    #[track_caller]
    fn refuse(&mut self, pad: &mut Launchpad, trader: &Trader, order: Order, error: &str, note: impl Into<String>) {
        let note = note.into();
        assert!(self.trade(pad, trader, order, note.clone()).is_none(), "filled: {note}");
        assert_eq!(self.vectors.last().unwrap()["error"], error, "{note}");
    }

    /// The largest sale the program would fill, as the last vector recorded it.
    fn last_largest_sale(&self) -> u64 {
        self.vectors.last().unwrap()["largestSale"].as_str().unwrap().parse().unwrap()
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

/// An amount of lamports in SOL: "0.001 SOL".
fn sol(lamports: u64) -> String {
    let (whole, part) = (lamports / SOL, lamports % SOL);
    if part == 0 {
        format!("{whole} SOL")
    } else {
        format!("{whole}.{} SOL", format!("{part:09}").trim_end_matches('0'))
    }
}

// ------------------------------------------------------------------ scenarios

/// Buys from 0.001 SOL to 100 SOL, each from the price the launch opened at,
/// and for each a sale of half of what it bought and then of the rest.
fn sizes_from_the_opening_price(book: &mut Book, base: &Launchpad, referral: Pubkey) {
    book.scenario = "buys of every size from the opening price, each sold back in two parts";
    let sizes = [
        SOL / 1_000,
        SOL / 500,
        SOL / 200,
        SOL / 100,
        SOL / 50,
        SOL / 20,
        SOL / 10,
        SOL / 5,
        SOL / 2,
        SOL,
        2 * SOL,
        5 * SOL,
        10 * SOL,
        20 * SOL,
        50 * SOL,
        100 * SOL,
    ];
    for (index, size) in sizes.into_iter().enumerate() {
        let mut pad = fork(base);
        let trader = pad.trader();
        // Every other one names a referral account, as Bench's trades do.
        let referral = (index % 2 == 1).then_some(referral);
        let bought = book
            .fill(&mut pad, &trader, Order::buy(size).referred(referral), format!("buy for {}", sol(size)))
            .received;
        assert!(bought > 0);
        let half = bought / 2;
        book.fill(&mut pad, &trader, Order::sell(half).referred(referral), format!("{}: sell half back", sol(size)));
        book.fill(&mut pad, &trader, Order::sell(bought - half), format!("{}: sell the rest", sol(size)));
        assert_eq!(pad.token_amount(&trader.tokens), 0);
    }
}

/// Three traders, eighty small trades in a row on one pool, with the clock
/// moving between them: a second, an hour, a year.
fn small_trades_in_a_row(book: &mut Book, base: &Launchpad, referral: Pubkey) {
    book.scenario = "eighty small trades in a row on one pool, by three traders, as time passes";
    let mut pad = fork(base);
    let traders = [pad.trader(), pad.trader(), pad.trader()];
    let mut random = Random(2026_11_11);
    for number in 1..=80 {
        let trader = &traders[random.below(3) as usize];
        let held = pad.token_amount(&trader.tokens);
        let referral = (random.below(2) == 1).then_some(referral);
        // Seconds, hours or years later: the fee doesn't follow the clock.
        pad.env.advance([1, 3_600, 365 * DAY][random.below(3) as usize]);
        if held == 0 || random.below(2) == 0 {
            // From a lamport to about 0.07 SOL, small amounts as likely as large.
            let bits = 1 + random.below(26);
            let lamports = 1 + random.below(1 << bits);
            book.fill(&mut pad, trader, Order::buy(lamports).referred(referral), format!("trade {number}: buy"));
        } else {
            // Everything now and then, otherwise a part, small parts as likely as large.
            let bits = 1 + random.below(40);
            let tokens = if random.below(6) == 0 { held } else { 1 + random.below(held) % (1 << bits) };
            book.fill(
                &mut pad,
                trader,
                Order::sell(tokens.min(held)).referred(referral),
                format!("trade {number}: sell"),
            );
        }
    }
}

/// The fee at each of the schedule's twenty steps, on both sides of each
/// edge: a buy and a sale just below the price at which a step begins, and
/// at the first price a buy can reach from there. Returns the chain with the
/// pool at the last step's edge, and the trader who bought it up there.
fn the_fee_at_every_step(
    book: &mut Book,
    base: &Launchpad,
    scenario: &'static str,
    steps: &[u16],
    referral: Pubkey,
) -> (Launchpad, Trader) {
    book.scenario = scenario;
    let mut pad = fork(base);
    let climber = pad.trader();
    let prober = pad.trader();
    // Someone who has tokens to sell at every step.
    book.fill(&mut pad, &prober, Order::buy(SOL), "a holder buys for 1 SOL at the opening price");
    assert_eq!(fee_now(&pad, &climber), step_fee(&pad.pool(), 0));

    let probes = |book: &mut Book, at: &Launchpad, place: String, referral: Option<Pubkey>| {
        let mut copy = fork(at);
        book.fill(&mut copy, &prober, Order::buy(SOL / 100).referred(referral), format!("{place}: buy for 0.01 SOL"));
        let mut copy = fork(at);
        book.fill(&mut copy, &prober, Order::sell(TOKEN).referred(referral), format!("{place}: sell 1 token"));
    };
    for k in steps.iter().copied() {
        let edge = step_price(&pad.pool(), k);
        assert!(pad.pool().sqrt_price < edge, "the pool is past step {k} already");
        let referral = (k % 2 == 0).then_some(referral);

        // The last price below the edge that a buy can reach.
        let mut below = fork(&pad);
        let net = net_to_reach(&below.pool(), edge) - 1;
        let gross = gross_for(net, fee_now(&below, &climber));
        book.fill(&mut below, &climber, Order::buy(gross), format!("up to just below step {k}"));
        assert!(below.pool().sqrt_price < edge);
        assert!(net_to_reach(&below.pool(), edge) == 1);
        assert_eq!(fee_now(&below, &climber), step_fee(&below.pool(), k - 1), "just below step {k}");
        probes(book, &below, format!("just below step {k}"), referral);

        // The first price at or past the edge.
        let net = net_to_reach(&pad.pool(), edge);
        let gross = gross_for(net, fee_now(&pad, &climber));
        book.fill(&mut pad, &climber, Order::buy(gross).referred(referral), format!("up to step {k}"));
        assert!(pad.pool().sqrt_price >= edge);
        assert_eq!(fee_now(&pad, &climber), step_fee(&pad.pool(), k), "at step {k}");
        probes(book, &pad, format!("at step {k}"), referral);

        // The edge to the unit: the last price of the step before and the
        // first of this one, written into the account.
        let lamport = U256::new(1, 0).checked_div_u128(pad.pool().liquidity).unwrap();
        assert!(pad.pool().sqrt_price - edge < lamport);
        let mut last = fork(&pad);
        write_price(&mut last, edge - 1);
        assert_eq!(fee_now(&last, &climber), step_fee(&last.pool(), k - 1), "one price unit below step {k}");
        book.fill(
            &mut last,
            &prober,
            Order::buy(SOL / 100).referred(referral),
            format!("one price unit below step {k}, written into the account: buy for 0.01 SOL"),
        );
        let mut first = fork(&pad);
        write_price(&mut first, edge);
        assert_eq!(fee_now(&first, &climber), step_fee(&first.pool(), k), "exactly at step {k}");
        book.fill(
            &mut first,
            &prober,
            Order::sell(TOKEN).referred(referral),
            format!("the first price of step {k}, written into the account: sell 1 token"),
        );
    }
    (pad, climber)
}

/// A sale pays the fee of the price it starts at, however many steps it
/// crosses on the way down; and past the last step the fee stays at its floor.
fn above_the_last_step(book: &mut Book, top: &Launchpad, climber: &Trader) {
    book.scenario = "down across every fee step in one sale, and past the last step";
    let last = schedule(&top.pool()).number_of_period;
    let floor = step_fee(&top.pool(), last);
    let at_the_floor = |fill: &Fill| {
        (u128::from(fill.received + fill.fee) * u128::from(floor)).div_ceil(u128::from(FEE_DENOMINATOR)) as u64
    };

    // Everything the climber bought on the way up, sold at once from the
    // last step's edge: the floor's fee on all of it.
    let mut pad = fork(top);
    let held = pad.token_amount(&climber.tokens);
    let sale =
        book.fill(&mut pad, climber, Order::sell(held), "from the last step: sell everything bought on the way up");
    assert_eq!(sale.fee, at_the_floor(&sale));
    assert!(pad.pool().sqrt_price < step_price(&pad.pool(), 1));

    // Far past the last step.
    let mut pad = fork(top);
    let whale = pad.trader();
    book.fill(&mut pad, &whale, Order::buy(5_000 * SOL), "from the last step: buy for 5,000 SOL");
    assert_eq!(fee_now(&pad, &whale), floor);
    book.fill(&mut pad, &whale, Order::buy(SOL), "far past the last step: buy for 1 SOL");
    book.fill(&mut pad, &whale, Order::sell(1_000 * TOKEN), "far past the last step: sell 1,000 tokens");
    let held = pad.token_amount(&whale.tokens);
    let sale = book.fill(&mut pad, &whale, Order::sell(held), "far past the last step: sell everything bought there");
    assert_eq!(sale.fee, at_the_floor(&sale));
    let held = pad.token_amount(&climber.tokens);
    let sale = book.fill(&mut pad, climber, Order::sell(held), "then everything bought on the way up");
    assert_eq!(sale.fee, at_the_floor(&sale));
}

/// Buys that cross one fee step and several, from the opening price: each
/// pays the first step's fee on all of it. Then sales back across them.
fn trades_across_fee_steps(book: &mut Book, base: &Launchpad, referral: Pubkey) {
    book.scenario = "trades that cross one fee step and several";
    for (size, crossed) in [(150 * SOL, 1), (400 * SOL, 3), (1_000 * SOL, 8), (3_000 * SOL, 19), (10_000 * SOL, 19)] {
        let mut pad = fork(base);
        let trader = pad.trader();
        let start = pad.pool();
        let buy =
            book.fill(&mut pad, &trader, Order::buy(size).referred(Some(referral)), format!("buy for {}", sol(size)));
        // The whole buy at the fee of the price it started at.
        assert_eq!(
            u128::from(buy.fee),
            (u128::from(size) * u128::from(step_fee(&start, 0))).div_ceil(u128::from(FEE_DENOMINATOR))
        );
        let last = schedule(&start).number_of_period;
        let passed = (1..=last).filter(|k| pad.pool().sqrt_price >= step_price(&start, *k)).count();
        assert_eq!(passed, crossed, "{} crossed {passed} steps", sol(size));
        let third = buy.received / 3;
        book.fill(&mut pad, &trader, Order::sell(third), format!("{}: sell a third back", sol(size)));
        book.fill(
            &mut pad,
            &trader,
            Order::sell(third).referred(Some(referral)),
            format!("{}: sell another third", sol(size)),
        );
        book.fill(&mut pad, &trader, Order::sell(buy.received - 2 * third), format!("{}: sell the rest", sol(size)));
    }
}

/// A lamport, a base unit, and amounts whose output rounds to nothing: the
/// program fills those too, and the trader pays for nothing. Amounts of zero
/// it refuses.
fn the_smallest_amounts(book: &mut Book, base: &Launchpad, top: &Launchpad) {
    book.scenario = "the smallest amounts, at a low price and at a high one";
    let mut pad = fork(base);
    let trader = pad.trader();
    let held = book.fill(&mut pad, &trader, Order::buy(SOL), "a holder buys for 1 SOL").received;
    let low = pad;

    let mut copy = fork(&low);
    book.refuse(&mut copy, &trader, Order::buy(0), "AmountIsZero", "low price: buy for nothing");
    book.refuse(&mut copy, &trader, Order::sell(0), "AmountIsZero", "low price: sell nothing");
    let mut nothing = 0;
    for lamports in [1, 2, 3, 66, 67, 133, 134] {
        let mut copy = fork(&low);
        let fill =
            book.fill(&mut copy, &trader, Order::buy(lamports), format!("low price: buy for {lamports} lamports"));
        nothing += u32::from(fill.received == 0);
    }
    // A lamport is all fee: nothing reaches the pool.
    assert_eq!(nothing, 1);
    let mut for_nothing = Vec::new();
    for tokens in [1, 2, 100, 400, 430, 800, 900, 1_300, 100_000] {
        let mut copy = fork(&low);
        let fill = book.fill(&mut copy, &trader, Order::sell(tokens), format!("low price: sell {tokens} base units"));
        if fill.received == 0 {
            for_nothing.push((tokens, fill.fee));
        }
    }
    // Some are worth less than a lamport, some a lamport that is all fee.
    assert!(for_nothing.iter().any(|(_, fee)| *fee == 0) && for_nothing.iter().any(|(_, fee)| *fee == 1));
    assert!(for_nothing.len() < 9);
    assert!(held > 100_000);

    // At a price of several lamports per base unit, a few lamports buy nothing.
    let mut high = fork(top);
    let trader = high.trader();
    let mut nothing = 0;
    for lamports in 1..=12 {
        let mut copy = fork(&high);
        let fill =
            book.fill(&mut copy, &trader, Order::buy(lamports), format!("high price: buy for {lamports} lamports"));
        nothing += u32::from(fill.received == 0);
    }
    assert!(nothing > 2 && nothing < 12, "{nothing} of 12 bought nothing");
    for tokens in [1, 2, 3] {
        let mut copy = fork(&high);
        give_tokens(&mut copy, &trader, tokens);
        book.fill(&mut copy, &trader, Order::sell(tokens), format!("high price: sell {tokens} base units"));
    }
}

/// The most that can be sold, and one base unit more; a sale that ends
/// exactly on the pool's minimum; and the prices just above it, from which
/// nothing can be sold, or only for nothing.
fn the_bottom_of_the_range(book: &mut Book, base: &Launchpad) {
    book.scenario = "selling down to the pool's minimum";

    // An ordinary price: the largest sale stops a hair above the minimum.
    let mut pad = fork(base);
    let trader = pad.trader();
    book.fill(&mut pad, &trader, Order::buy(3 * SOL).with_bottom(), "buy for 3 SOL");
    book.fill(&mut pad, &trader, Order::buy(SOL / 4).with_bottom(), "3 SOL in: buy for 0.25 SOL more");
    give_tokens(&mut pad, &trader, 2 * SUPPLY);
    book.refuse(
        &mut pad,
        &trader,
        Order::sell(2 * SUPPLY).with_bottom(),
        "PriceRangeViolation",
        "3.25 SOL in: sell twice the supply",
    );
    let largest = book.last_largest_sale();
    assert!(largest.abs_diff(pad.tokens_to_minimum()) <= 1);
    book.refuse(
        &mut pad,
        &trader,
        Order::sell(largest + 1),
        "PriceRangeViolation",
        "3.25 SOL in: one base unit more than the pool can pay for",
    );
    book.fill(&mut pad, &trader, Order::sell(largest).with_bottom(), "3.25 SOL in: the most the pool can pay for");
    let pool = pad.pool();
    assert!(pool.sqrt_price > pool.sqrt_min_price, "stopped exactly on the minimum");
    // A hair above the minimum nothing more can be sold.
    for tokens in [1, 1_000, TOKEN] {
        book.refuse(
            &mut pad,
            &trader,
            Order::sell(tokens).with_bottom(),
            "PriceRangeViolation",
            format!("a hair above the minimum: sell {tokens} base units"),
        );
        assert_eq!(book.last_largest_sale(), 0);
    }
    book.fill(&mut pad, &trader, Order::buy(SOL / 1_000).with_bottom(), "a hair above the minimum: buy for 0.001 SOL");

    // A price from which the largest sale ends exactly on the minimum: one
    // base unit more than the harness's `tokens_to_minimum` says.
    let mut pad = fork(base);
    let trader = pad.trader();
    let net = net_to_a_price_that_sells_down_onto(&pad.pool(), pad.pool().sqrt_min_price);
    let gross = gross_for(net, fee_now(&pad, &trader));
    book.fill(
        &mut pad,
        &trader,
        Order::buy(gross),
        format!("buy for {gross} lamports, to a price that sells down exactly"),
    );
    let estimate = pad.tokens_to_minimum();
    give_tokens(&mut pad, &trader, estimate + 2);
    book.refuse(
        &mut pad,
        &trader,
        Order::sell(estimate + 2).with_bottom(),
        "PriceRangeViolation",
        "one base unit more than ends exactly on the minimum",
    );
    assert_eq!(book.last_largest_sale(), estimate + 1);
    book.fill(&mut pad, &trader, Order::sell(estimate + 1).with_bottom(), "a sale that ends exactly on the minimum");
    let pool = pad.pool();
    assert_eq!(pool.sqrt_price, pool.sqrt_min_price);
    // Exactly at the minimum, reached by a sale: nothing can be sold.
    give_tokens(&mut pad, &trader, TOKEN);
    for tokens in [1, TOKEN] {
        book.refuse(
            &mut pad,
            &trader,
            Order::sell(tokens).with_bottom(),
            "PriceRangeViolation",
            format!("at the minimum: sell {tokens} base units"),
        );
        assert_eq!(book.last_largest_sale(), 0);
    }
    let floor = pad;

    // A price from which one base unit more than can be sold would end one
    // price unit below the minimum: refused, by the least there can be.
    let mut pad = fork(base);
    let seller = pad.trader();
    let net = net_to_a_price_that_sells_down_onto(&pad.pool(), pad.pool().sqrt_min_price - 1);
    let gross = gross_for(net, fee_now(&pad, &seller));
    book.fill(
        &mut pad,
        &seller,
        Order::buy(gross),
        format!("buy for {gross} lamports, to a price that oversells by one price unit"),
    );
    let estimate = pad.tokens_to_minimum();
    let pool = pad.pool();
    assert_eq!(price_after_sale(pool.liquidity, pool.sqrt_price, u128::from(estimate) + 1), pool.sqrt_min_price - 1);
    give_tokens(&mut pad, &seller, estimate + 1);
    book.refuse(
        &mut pad,
        &seller,
        Order::sell(estimate + 1).with_bottom(),
        "PriceRangeViolation",
        "a sale that would end one price unit below the minimum",
    );
    assert_eq!(book.last_largest_sale(), estimate);
    book.fill(&mut pad, &seller, Order::sell(estimate).with_bottom(), "one base unit less: the most that can be sold");
    assert!(pad.pool().sqrt_price > pool.sqrt_min_price);

    // One to four lamports above the minimum. What can be sold from there is
    // worth less than a lamport, then a lamport that is all fee, then more.
    let mut brought = Vec::new();
    for lamports in [2, 3, 4, 5] {
        let above = lamports - 1;
        let mut pad = fork(&floor);
        book.fill(&mut pad, &trader, Order::buy(lamports), format!("at the minimum: buy for {lamports} lamports"));
        give_tokens(&mut pad, &trader, TOKEN);
        book.refuse(
            &mut pad,
            &trader,
            Order::sell(TOKEN).with_bottom(),
            "PriceRangeViolation",
            format!("{above} lamports above the minimum: sell 1 token"),
        );
        let largest = book.last_largest_sale();
        assert!(largest > 0);
        book.refuse(
            &mut pad,
            &trader,
            Order::sell(largest + 1),
            "PriceRangeViolation",
            format!("{above} lamports above the minimum: one base unit too many"),
        );
        let sale = book.fill(
            &mut pad,
            &trader,
            Order::sell(largest).with_bottom(),
            format!("{above} lamports above the minimum: the most that can be sold"),
        );
        brought.push((sale.received, sale.fee));
    }
    assert_eq!(brought, [(0, 0), (0, 1), (1, 1), (2, 1)]);
}

/// After a pull and its restart: the price exactly at the start again, with
/// fewer tokens in the position, so the same SOL moves the price further.
fn after_a_pull(book: &mut Book, base: &Launchpad, referral: Pubkey) {
    book.scenario = "after a pull and its restart";
    let mut pad = fork(base);
    let (anna, ben) = (pad.trader(), pad.trader());
    book.fill(&mut pad, &anna, Order::buy(30 * SOL), "before the pull: Anna buys for 30 SOL");
    book.fill(&mut pad, &ben, Order::buy(5 * SOL), "before the pull: Ben buys for 5 SOL");
    let before = pad.pool();
    pad.pull();
    let pool = pad.pool();
    assert_eq!(pool.sqrt_price, pool.sqrt_min_price);
    assert!(pool.liquidity < before.liquidity);
    assert!(!pad.record().unwrap().restart_pending);

    // Exactly at the starting price nobody can sell, whatever they hold.
    let held = pad.token_amount(&anna.tokens);
    book.refuse(
        &mut pad,
        &anna,
        Order::sell(1).with_bottom(),
        "PriceRangeViolation",
        "right after the pull: sell 1 base unit",
    );
    assert_eq!(book.last_largest_sale(), 0);
    book.refuse(
        &mut pad,
        &anna,
        Order::sell(held),
        "PriceRangeViolation",
        "right after the pull: Anna sells everything",
    );

    // Buys of every size from exactly the starting price, each sold back.
    let restarted = pad;
    for (index, size) in [SOL / 1_000, SOL / 100, SOL / 10, SOL, 10 * SOL, 100 * SOL].into_iter().enumerate() {
        let mut pad = fork(&restarted);
        let trader = pad.trader();
        let referral = (index % 2 == 0).then_some(referral);
        let bought = book
            .fill(
                &mut pad,
                &trader,
                Order::buy(size).referred(referral),
                format!("from the starting price: buy for {}", sol(size)),
            )
            .received;
        book.fill(
            &mut pad,
            &trader,
            Order::sell(bought).referred(referral).with_bottom(),
            format!("{}: sell it all back", sol(size)),
        );
    }

    // The second cycle: holders of the first can sell into what new buyers
    // pay, and no more than that.
    let mut pad = fork(&restarted);
    let cara = pad.trader();
    book.fill(&mut pad, &cara, Order::buy(2 * SOL), "second cycle: Cara buys for 2 SOL");
    book.fill(&mut pad, &anna, Order::sell(1_000 * TOKEN), "second cycle: Anna sells 1,000 tokens");
    let held = pad.token_amount(&anna.tokens);
    book.refuse(
        &mut pad,
        &anna,
        Order::sell(held).with_bottom(),
        "PriceRangeViolation",
        "second cycle: Anna sells everything, more than the pool can pay for",
    );
    let largest = book.last_largest_sale();
    assert!(largest > 0 && largest < held);
    book.refuse(
        &mut pad,
        &anna,
        Order::sell(largest + 1),
        "PriceRangeViolation",
        "second cycle: one base unit more than the pool can pay for",
    );
    book.fill(
        &mut pad,
        &anna,
        Order::sell(largest).with_bottom(),
        "second cycle: Anna sells the most the pool can pay for",
    );
    book.refuse(
        &mut pad,
        &ben,
        Order::sell(1).with_bottom(),
        "PriceRangeViolation",
        "second cycle, sold down: Ben sells 1 base unit",
    );
    // With fewer tokens in the position the fee steps come sooner.
    let start = pad.pool();
    let buy = book.fill(
        &mut pad,
        &cara,
        Order::buy(150 * SOL).referred(Some(referral)),
        "second cycle: Cara buys for 150 SOL",
    );
    assert!(pad.pool().sqrt_price >= step_price(&start, 1));
    book.fill(&mut pad, &cara, Order::sell(buy.received / 2), "second cycle: Cara sells half of that");
    let held = pad.token_amount(&ben.tokens);
    book.fill(&mut pad, &ben, Order::sell(held), "second cycle: Ben sells everything");

    // A second pull, and a third cycle.
    pad.pull();
    let pool = pad.pool();
    assert_eq!(pool.sqrt_price, pool.sqrt_min_price);
    assert!(pool.liquidity < start.liquidity);
    let dora = pad.trader();
    let bought = book.fill(&mut pad, &dora, Order::buy(SOL), "third cycle: Dora buys for 1 SOL").received;
    book.fill(&mut pad, &dora, Order::sell(bought / 2), "third cycle: Dora sells half");
    book.fill(&mut pad, &anna, Order::sell(TOKEN), "third cycle: Anna sells 1 token");
}

/// A token launched with a large trusted sale, an outsider's liquidity beside
/// the program's position, and a pull into it that leaves the restart owed.
fn outside_liquidity(book: &mut Book, referral_of: impl Fn(&mut Launchpad) -> Pubkey) {
    book.scenario = "a launch with 200 SOL, an outsider's liquidity in the pool, and a pull into it";
    let mut pad = live("outside liquidity", 42, SOL_50, &[200 * SOL]);
    let referral = referral_of(&mut pad);
    let (holder, outsider) = (pad.trader(), pad.trader());
    // The launch opened above the first fee step.
    assert!(pad.pool().sqrt_price >= step_price(&pad.pool(), 1));
    book.fill(&mut pad, &holder, Order::buy(150 * SOL), "a holder buys for 150 SOL");
    let tokens = book
        .fill(&mut pad, &outsider, Order::buy(40 * SOL).referred(Some(referral)), "an outsider buys for 40 SOL")
        .received;

    // The outsider's position: those tokens with SOL of their own, a little
    // less than the tokens are worth so rounding can't ask for more.
    let pool = pad.pool();
    let liquidity = token_only_liquidity(tokens, pool.sqrt_price, pool.sqrt_max_price).unwrap() / 100 * 99;
    pad.fund_wsol(&outsider, 1_000 * SOL);
    pad.add_outside_liquidity(&outsider, liquidity);
    assert_eq!(pad.pool().liquidity, pool.liquidity + liquidity);
    assert_eq!(pad.pool().sqrt_price, pool.sqrt_price);

    let trader = pad.trader();
    let mut copy = fork(&pad);
    let bought =
        book.fill(&mut copy, &trader, Order::buy(SOL / 2), "with the outsider's liquidity: buy for 0.5 SOL").received;
    book.fill(
        &mut copy,
        &trader,
        Order::sell(bought / 2).referred(Some(referral)),
        "with the outsider's liquidity: sell half of it",
    );
    book.fill(
        &mut copy,
        &trader,
        Order::buy(60 * SOL).referred(Some(referral)),
        "with the outsider's liquidity: buy for 60 SOL",
    );
    book.fill(
        &mut copy,
        &holder,
        Order::sell(10_000 * TOKEN),
        "with the outsider's liquidity: the holder sells 10,000 tokens",
    );

    // The bottom of a pool with two positions.
    give_tokens(&mut copy, &holder, 2 * SUPPLY);
    book.refuse(
        &mut copy,
        &holder,
        Order::sell(2 * SUPPLY).with_bottom(),
        "PriceRangeViolation",
        "with the outsider's liquidity: sell twice the supply",
    );
    let largest = book.last_largest_sale();
    book.refuse(
        &mut copy,
        &holder,
        Order::sell(largest + 1),
        "PriceRangeViolation",
        "with the outsider's liquidity: one base unit too many",
    );
    book.fill(
        &mut copy,
        &holder,
        Order::sell(largest).with_bottom(),
        "with the outsider's liquidity: the most the pool can pay for",
    );

    // The pull: the drop sells half the vault into the outsider's position
    // and stops above the minimum, so the restart stays owed and the pool is
    // left with the anchor and the outsider's liquidity.
    let before = pad.pool();
    pad.pull();
    let pool = pad.pool();
    assert!(pad.record().unwrap().restart_pending);
    assert!(pool.sqrt_price > pool.sqrt_min_price && pool.sqrt_price < before.sqrt_price);
    assert_eq!(pool.liquidity, pool.permanent_lock_liquidity + liquidity);
    book.fill(&mut pad, &trader, Order::buy(SOL), "restart owed: buy for 1 SOL");
    book.fill(
        &mut pad,
        &holder,
        Order::sell(50_000 * TOKEN).with_bottom(),
        "restart owed: the holder sells 50,000 tokens",
    );
    book.fill(&mut pad, &trader, Order::buy(25 * SOL).referred(Some(referral)), "restart owed: buy for 25 SOL");
    let held = pad.token_amount(&holder.tokens);
    book.trade(&mut pad, &holder, Order::sell(held).with_bottom(), "restart owed: the holder sells everything");
}

/// Tokens launched under other templates, as TT 15 on devnet was: the fee
/// steps are the pool's own, wherever its schedule puts them.
fn other_templates(book: &mut Book, referral_of: impl Fn(&mut Launchpad) -> Pubkey) {
    // TT 15's: a starting market cap of 0.5 SOL.
    let mut base = live("0.5 SOL", 15, SOL_0_5, &[SOL / 50]);
    let referral = referral_of(&mut base);
    book.scenario = "a token launched under a 0.5 SOL template, as TT 15 on devnet was";
    let mut pad = fork(&base);
    let trader = pad.trader();
    for size in [SOL / 1_000, SOL / 100, SOL / 10, SOL, 10 * SOL, 100 * SOL] {
        let bought = book.fill(&mut pad, &trader, Order::buy(size), format!("buy for {}", sol(size))).received;
        book.fill(
            &mut pad,
            &trader,
            Order::sell(bought / 4).referred(Some(referral)),
            format!("{}: sell a quarter of it", sol(size)),
        );
    }
    let held = pad.token_amount(&trader.tokens);
    book.fill(&mut pad, &trader, Order::sell(held).with_bottom(), "sell everything bought");
    // Its owner pulls, and trading goes on.
    book.fill(&mut pad, &trader, Order::buy(3 * SOL), "before the pull: buy for 3 SOL");
    pad.pull();
    assert_eq!(pad.pool().sqrt_price, pad.pool().sqrt_min_price);
    book.refuse(
        &mut pad,
        &trader,
        Order::sell(TOKEN).with_bottom(),
        "PriceRangeViolation",
        "right after the pull: sell 1 token",
    );
    let bought = book.fill(&mut pad, &trader, Order::buy(SOL / 2), "after the pull: buy for 0.5 SOL").received;
    book.fill(&mut pad, &trader, Order::sell(bought).with_bottom(), "after the pull: sell it back");
    the_fee_at_every_step(
        book,
        &base,
        "the 0.5 SOL template's fee steps: the first, the tenth and the last",
        &[1, 10, 19],
        referral,
    );

    // A starting market cap of 1,000 SOL: the steps lie closer together.
    let mut base = live("1,000 SOL", 16, SOL_1000, &[5 * SOL]);
    let referral = referral_of(&mut base);
    book.scenario = "a token launched under a 1,000 SOL template";
    let mut pad = fork(&base);
    let trader = pad.trader();
    for size in [SOL / 1_000, SOL, 100 * SOL, 10_000 * SOL] {
        let bought = book
            .fill(&mut pad, &trader, Order::buy(size).referred(Some(referral)), format!("buy for {}", sol(size)))
            .received;
        book.fill(&mut pad, &trader, Order::sell(bought / 2), format!("{}: sell half of it", sol(size)));
    }
    let held = pad.token_amount(&trader.tokens);
    book.fill(&mut pad, &trader, Order::sell(held).with_bottom(), "sell everything bought");
    the_fee_at_every_step(
        book,
        &base,
        "the 1,000 SOL template's fee steps: the first, the second and the last",
        &[1, 2, 19],
        referral,
    );
}

/// The minimum a trade carries is held against what the trader receives,
/// after the fee; and naming a referral account changes nothing for the
/// trader.
fn minimums_and_referrals(book: &mut Book, base: &Launchpad, referral: Pubkey) {
    book.scenario = "a trade's minimum, and trades with and without a referral account";
    let mut pad = fork(base);
    let trader = pad.trader();
    let held = book.fill(&mut pad, &trader, Order::buy(2 * SOL), "a holder buys for 2 SOL").received;
    let base = pad;

    for order in [Order::buy(SOL), Order::sell(held / 2), Order::buy(1_234_567), Order::sell(7_654_321)] {
        let what = if order.buy {
            format!("buy for {}", sol(order.amount))
        } else {
            format!("sell {} base units", order.amount)
        };
        let plain = book.fill(&mut fork(&base), &trader, order, format!("{what}, no referral"));
        let referred =
            book.fill(&mut fork(&base), &trader, order.referred(Some(referral)), format!("{what}, with a referral"));
        assert_eq!(plain, referred, "{what}");
        book.fill(
            &mut fork(&base),
            &trader,
            order.at_least(plain.received),
            format!("{what}, with exactly what it brings as its minimum"),
        );
        book.refuse(
            &mut fork(&base),
            &trader,
            order.at_least(plain.received + 1).referred(Some(referral)),
            "ExceededSlippage",
            format!("{what}, with one more than it brings as its minimum"),
        );
    }
}

/// Meteora can disable a pool: it then fills nothing.
fn a_disabled_pool(book: &mut Book, base: &Launchpad) {
    book.scenario = "a pool Meteora has disabled";
    let mut pad = fork(base);
    let trader = pad.trader();
    book.fill(&mut pad, &trader, Order::buy(SOL), "before: buy for 1 SOL");
    // No key here can send DAMM v2's `set_pool_status`, so the status is
    // written into the account: 1 is disabled.
    let address = pad.addresses().pool;
    let mut account = pad.env.svm.get_account(&address).unwrap();
    let status = 8 + core::mem::offset_of!(Pool, pool_status);
    assert_eq!(account.data[status], 0);
    account.data[status] = 1;
    pad.env.svm.set_account(address, account).unwrap();
    let disabled = "disabled, the status written into the account";
    book.refuse(&mut pad, &trader, Order::buy(SOL), "PoolDisabled", format!("{disabled}: buy for 1 SOL"));
    book.refuse(&mut pad, &trader, Order::sell(TOKEN), "PoolDisabled", format!("{disabled}: sell 1 token"));
}

/// The top of the range. With a launch's liquidity no buy can reach it: it
/// would take more lamports than a trade can carry. After nearly the whole
/// supply was bought and pulled, the position restarts with so little that a
/// buy of billions of SOL gets there: one that ends exactly on the maximum
/// is filled, one that would end a single price unit past it is refused.
fn the_top_of_the_range(book: &mut Book, base: &Launchpad) {
    book.scenario = "the top of the pool's range";
    let mut pad = fork(base);
    let whale = pad.trader();
    // With all of a launch's liquidity, half of all the lamports there can be
    // don't reach the maximum.
    book.fill(
        &mut fork(&pad),
        &whale,
        Order::buy(u64::MAX / 2),
        "a launch's liquidity: buy for half of all a trade can carry",
    );

    book.fill(&mut pad, &whale, Order::buy(50_000 * SOL), "buy for 50,000 SOL: nearly the whole supply");
    pad.pull();
    let pool = pad.pool();
    assert_eq!(pool.sqrt_price, pool.sqrt_min_price);
    assert!(pool.liquidity < LAUNCH_LIQUIDITY / 500);
    book.refuse(
        &mut fork(&pad),
        &whale,
        Order::buy(u64::MAX / 2),
        "PriceRangeViolation",
        "little liquidity: buy for half of all a trade can carry",
    );

    // Liquidity for which some whole number of lamports moves the price by
    // exactly `rise`: the whale adds what is missing as a position of their
    // own, token-only at the minimum price. Returns those lamports.
    let range = pool.sqrt_max_price - pool.sqrt_price;
    let with_liquidity_for = |pad: &mut Launchpad, rise: u128| -> u64 {
        let (net, liquidity) = (10_000_000_000_000_000_000u64..)
            .map(|net| (net, U256::new(u128::from(net), 0).checked_div_u128(rise).unwrap()))
            .find(|(net, liquidity)| U256::new(u128::from(*net), 0).checked_div_u128(*liquidity) == Some(rise))
            .unwrap();
        let pool = pad.pool();
        assert!(liquidity > pool.liquidity);
        pad.add_outside_liquidity(&whale, liquidity - pool.liquidity);
        let pool = pad.pool();
        assert_eq!((pool.liquidity, pool.sqrt_price), (liquidity, pool.sqrt_min_price));
        net
    };
    let fee = fee_now(&pad, &whale);

    // One price unit past the maximum: refused, by the least there can be.
    let mut past = fork(&pad);
    let net = with_liquidity_for(&mut past, range + 1);
    book.refuse(
        &mut past,
        &whale,
        Order::buy(gross_for(net, fee)),
        "PriceRangeViolation",
        "a buy that would end one price unit past the maximum",
    );
    book.fill(&mut past, &whale, Order::buy(gross_for(net - 1, fee)), "a lamport less: it ends below the maximum");
    assert!(past.pool().sqrt_price < past.pool().sqrt_max_price);

    // Exactly the maximum: filled.
    let net = with_liquidity_for(&mut pad, range);
    book.refuse(
        &mut pad,
        &whale,
        Order::buy(gross_for(net + 1, fee)),
        "PriceRangeViolation",
        "a lamport more than takes the price exactly to the maximum",
    );
    book.fill(&mut pad, &whale, Order::buy(gross_for(net, fee)), "a buy that ends exactly on the maximum");
    let pool = pad.pool();
    assert_eq!(pool.sqrt_price, pool.sqrt_max_price);
    // At the maximum: a lamport is all fee and moves nothing; anything more is refused.
    book.fill(&mut pad, &whale, Order::buy(1), "at the maximum: buy for 1 lamport");
    book.refuse(&mut pad, &whale, Order::buy(2), "PriceRangeViolation", "at the maximum: buy for 2 lamports");
    book.refuse(&mut pad, &whale, Order::buy(SOL), "PriceRangeViolation", "at the maximum: buy for 1 SOL");
    book.fill(&mut pad, &whale, Order::sell(1).with_bottom(), "at the maximum: sell 1 base unit");
    book.fill(&mut pad, &whale, Order::sell(TOKEN), "from near the maximum: sell 1 token");
}

// ------------------------------------------------------------------ the vectors

fn vectors() -> Value {
    let mut book = Book::default();
    // The referral account of a chain: a wrapped-SOL account, as the
    // treasury's is.
    let referral_of = |pad: &mut Launchpad| pad.trader().wsol;

    // The template's token, launched with the smallest trusted sale there
    // can be, so it opens just above the starting price.
    let mut base = live("50 SOL", 41, SOL_50, &[MIN_DEPOSIT]);
    let referral = referral_of(&mut base);
    sizes_from_the_opening_price(&mut book, &base, referral);
    small_trades_in_a_row(&mut book, &base, referral);
    let steps: Vec<u16> = (1..=19).collect();
    let (top, climber) = the_fee_at_every_step(
        &mut book,
        &base,
        "the fee at each of the twenty steps, on both sides of every edge",
        &steps,
        referral,
    );
    above_the_last_step(&mut book, &top, &climber);
    trades_across_fee_steps(&mut book, &base, referral);
    the_smallest_amounts(&mut book, &base, &top);
    the_bottom_of_the_range(&mut book, &base);
    after_a_pull(&mut book, &base, referral);
    minimums_and_referrals(&mut book, &base, referral);
    a_disabled_pool(&mut book, &base);
    the_top_of_the_range(&mut book, &base);
    outside_liquidity(&mut book, referral_of);
    other_templates(&mut book, referral_of);

    json!({
        "about": "Golden vectors for the browser's trade quote (app/lib/trade/quote.ts): trades on Bench tokens' \
            pools, made in LiteSVM against Meteora's DAMM v2 program itself \
            (anchor/programs/bench/tests/fixtures/cp_amm.so) with swap2 in its exact-in mode. Each vector holds the \
            pool account as it was just before the trade (pool, base64), the trade (side; amountIn in lamports for a \
            buy and in the token's base units for a sale; minimumOut, swap2's amount_1; whether a referral account was \
            named), and what the program did: filled or not; if filled, what the trader's token account received, the \
            whole trading fee in lamports (the positions' part, Meteora's and the referral's, from DAMM v2's own swap \
            event and checked against the pool's fee counters and vaults) and the pool's sqrt price afterwards; if \
            refused, DAMM v2's error. A fill can bring nothing: the program takes what was paid all the same. Where \
            given, largestSale is the most base units the program would fill in one sale as the pool stood, and \
            largestSaleBrings the lamports that sale would bring: both found by trying sales against the program on a \
            copy of the chain. A few pool accounts hold what no instruction of the test could put there, written into \
            the account, and their notes say so: a disabled pool's status, and the price to the unit at a fee step's \
            edge. Generated by anchor/programs/bench/tests/quote_vectors.rs; regenerate with BENCH_WRITE_VECTORS=1 \
            cargo test --test quote_vectors.",
        "dammProgram": {
            "address": CP_AMM.to_string(),
            "sha256": hex(&sha256(cp_amm_bytes())),
        },
        "vectors": book.vectors,
    })
}

#[test]
fn quote_vectors_are_current() {
    let vectors = vectors();
    if std::env::var("BENCH_WRITE_VECTORS").as_deref() == Ok("1") {
        std::fs::create_dir_all(std::path::Path::new(FIXTURE).parent().unwrap()).unwrap();
        std::fs::write(FIXTURE, serde_json::to_string_pretty(&vectors).unwrap() + "\n").unwrap();
        return;
    }
    let committed: Value = serde_json::from_str(
        &std::fs::read_to_string(FIXTURE)
            .expect("tests/fixtures/quote.vectors.json missing: run with BENCH_WRITE_VECTORS=1"),
    )
    .unwrap();
    assert!(committed == vectors, "tests/fixtures/quote.vectors.json is stale: regenerate with BENCH_WRITE_VECTORS=1");
}

/// Why the quote takes no clock. DAMM v2's schedule ends at the pool's
/// activation point plus `scheduler_expiration_duration`, after which the
/// fee is the floor for good; before the activation point a pool fills
/// nothing. A Bench pool is activated by timestamp at its launch and its
/// schedule runs for u32::MAX seconds, about 136 years, so neither can
/// happen to a member's trade. This holds the program to exactly that.
#[test]
fn the_fee_follows_the_clock_only_136_years_after_the_launch() {
    let mut pad = live("the clock", 43, SOL_50, &[MIN_DEPOSIT]);
    let trader = pad.trader();
    let pool = pad.pool();
    let launched = pad.env.now();
    assert_eq!(pool.activation_type, 1);
    assert_eq!(pool.activation_point, launched as u64);
    assert_eq!(schedule(&pool).scheduler_expiration_duration, u32::MAX);
    let (top, floor) = (step_fee(&pool, 0), step_fee(&pool, 19));
    assert_eq!((top, floor), (15_000_000, 3_600_000));

    let mut book = Book::default();
    let held = book.fill(&mut pad, &trader, Order::buy(SOL), "at the launch").received;
    let fee_of_a_sale = |pad: &Launchpad| {
        let fill = Book::default().fill(&mut fork(pad), &trader, Order::sell(held / 2), "a sale");
        (fill.fee, (u128::from(fill.received + fill.fee) * u128::from(floor)).div_ceil(1_000_000_000) as u64)
    };

    // At the launch, a century later, and in the schedule's last second: the
    // top fee, for the price is still below the first step.
    for later in [0, 100 * 365 * DAY, i64::from(u32::MAX)] {
        pad.env.set_time(launched + later);
        assert_eq!(fee_now(&pad, &trader), top, "{later} seconds after the launch");
        let (fee, at_the_floor) = fee_of_a_sale(&pad);
        assert!(fee > at_the_floor);
    }
    // One second on: the floor, at the same price, for buys and for sales.
    pad.env.set_time(launched + i64::from(u32::MAX) + 1);
    assert_eq!(fee_now(&pad, &trader), floor);
    let (fee, at_the_floor) = fee_of_a_sale(&pad);
    assert_eq!(fee, at_the_floor);

    // Before the activation point (the clock set back, which no chain does):
    // refused as a disabled pool is.
    pad.env.set_time(launched - 1);
    book.refuse(&mut pad, &trader, Order::buy(SOL), "PoolDisabled", "a second before the launch");
    book.refuse(&mut pad, &trader, Order::sell(held / 2), "PoolDisabled", "a second before the launch");
}
