//! What the real DLMM Pro did, written down for everything else that must
//! agree with it (step 11, part 4): Bench's program and Meteora's DLMM Pro
//! itself (mainnet's build, `tests/fixtures/dlmm_pro.so`) in LiteSVM.
//!
//! `tests/fixtures/dlmm.vectors.json` holds, for pools Bench's program
//! created:
//! - **launches:** a trusted sale's size, the tokens its buy bought, and the
//!   pool's accounts right after;
//! - **trades:** the accounts a page reads, as they were just before a buy or
//!   a sale, and what the trade did: the amount out, DLMM Pro's own swap
//!   event (its bytes too), the pool's price, tick and active liquidity
//!   afterwards; or that DLMM Pro refused it, and with which error;
//! - **claims:** the same accounts before a fee claim, and the lamports the
//!   pool paid out for it;
//! - **pulls:** the same accounts and the tokens in Bench's vault before a
//!   pull, and what the pull did: the SOL it took out of the pool apart from
//!   the position's fees, the fees, the tokens its own sale sold, and where
//!   the pool stood afterwards;
//! - **calls:** every call Bench's instructions made into DLMM Pro (its
//!   accounts in order, its data), for the launch's two steps, a collection,
//!   a claim and pulls.
//!
//! Nothing a vector says happened is worked out here: amounts are what token
//! accounts gained or lost, the rest is DLMM Pro's and Bench's own events.
//!
//! Read by `app/lib/dlmm`'s tests, which must get every number from the
//! accounts alone, and by `spike/scripts/23-dlmm-recorded.ts`, which holds
//! the accounts, the trades and the calls against Meteora's SDK.
//!
//! The owners, the mints, the fee payer of the recorded calls and the
//! operator that creates Bench's config are derived from fixed seeds, and the
//! clock stands where the tests put it, so the file comes out the same on
//! every run. The test checks that the committed file is current. Regenerate
//! it with `BENCH_WRITE_VECTORS=1 cargo test --test dlmm_vectors`.

mod common;

use anchor_lang::{Discriminator, InstructionData, ToAccountMetas};
use bench::dlmm_pro::{self, events::EvtSwap};
use bench::{FeesClaimed, Pulled};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::send_v1;
use common::pulls::*;
use common::*;
use litesvm::types::TransactionMetadata;
use serde_json::{json, Map, Value};
use solana_sdk::{
    account::Account,
    instruction::{Instruction, InstructionError},
    message::{v1, VersionedMessage},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::{TransactionError, VersionedTransaction},
};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/dlmm.vectors.json");
const SOL: u64 = LAMPORTS_PER_SOL;

// ------------------------------------------------------------------ worlds

/// A test key from a public seed: test data, not a secret.
fn seeded(what: &str) -> Keypair {
    Keypair::new_from_array(sha256(format!("bench-dlmm-vector {what}").as_bytes()))
}

/// A token with its trusted sale open, like `Launchpad::before_launches`, but
/// with an owner and a mint that follow from `seed`: both end up in the
/// pool's accounts and addresses, and the vectors must not change from run
/// to run.
fn open_sale(seed: &str, number: u32) -> Launchpad {
    let mut env = Env::tokens();
    load_damm(&mut env);
    let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
    let admin = env.admin.insecure_clone();
    ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
    let owner = seeded(&format!("owner {seed}"));
    // Ground like the backend's: the first whose address sorts before wrapped SOL's.
    let mint = (0u32..)
        .map(|n| seeded(&format!("mint {seed} {n}")))
        .find(|mint| mint.pubkey().to_bytes() < WSOL.to_bytes())
        .unwrap();
    let ix = create_token_ix(&env.payer.pubkey(), &owner.pubkey(), &mint.pubkey(), number, &arweave_uri(number));
    ok(env.send(&[ix], &[&mint]));
    Launchpad { env, approver, owner, mint: mint.pubkey() }
}

/// Bench's DLMM Pro config, created by DLMM Pro as `common::dlmm` does, but
/// by an operator whose key follows from a seed.
fn seeded_config(env: &mut Env) -> Pubkey {
    let operator_key = seeded("operator");
    let operator = pda(&[b"operator", operator_key.pubkey().as_ref()], &DLMM_PRO);
    let mut data = dlmm_pro::accounts::Operator::DISCRIMINATOR.to_vec();
    data.extend_from_slice(operator_key.pubkey().as_ref());
    data.extend_from_slice(&1u128.to_le_bytes());
    let lamports = env.rent_exempt(data.len());
    env.svm
        .set_account(operator, Account { lamports, data, owner: DLMM_PRO, executable: false, rent_epoch: u64::MAX })
        .unwrap();
    let config = dlmm_config();
    let ix = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::CreateDynamicConfig {
            config,
            operator,
            signer: operator_key.pubkey(),
            payer: env.payer.pubkey(),
            system_program: SYSTEM_PROGRAM_ID,
            pool_creator_authority: dlmm_pool_creator(),
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::CreateDynamicConfig {
            index: 0,
            config_parameters: dlmm_pro::types::DynamicConfigParameters { permission: 0, partner_fee_bps: 0 },
        }
        .data(),
    };
    ok(env.send(&[ix], &[&operator_key]));
    config
}

/// That token closed by its owner, in a world whose launches go to DLMM Pro
/// under the planned template: one deposit per amount.
fn closed(seed: &str, number: u32, deposits: &[u64]) -> Launchpad {
    let mut pad = open_sale(seed, number);
    pad.open_launches_at_100_sol();
    load_dlmm_program(&mut pad.env);
    let config = seeded_config(&mut pad.env);
    let admin = pad.env.admin.insecure_clone();
    let a = admin.pubkey();
    ok(pad.env.send(&[set_dlmm_config_ix(&a, &config)], &[&admin]));
    ok(pad.env.send(&[planned_dlmm_template_ix(&a)], &[&admin]));
    ok(pad.env.send(&[set_launch_amm_ix(&a, bench::AMM_DLMM_PRO)], &[&admin]));
    for amount in deposits {
        pad.deposit(*amount);
    }
    pad.close();
    pad
}

/// The fee payer of the recorded calls, with SOL to pay.
fn payer_of(pad: &mut Launchpad) -> Keypair {
    let payer = seeded("payer");
    if pad.env.balance(&payer.pubkey()) == 0 {
        pad.env.svm.airdrop(&payer.pubkey(), 100 * SOL).unwrap();
    }
    payer
}

/// Launched: both steps in one transaction.
fn live(seed: &str, number: u32, deposits: &[u64]) -> Launchpad {
    let mut pad = closed(seed, number, deposits);
    let payer = payer_of(&mut pad);
    send_dlmm_launch(&mut pad, &payer);
    pad
}

// ------------------------------------------------------------------ writing things down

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

/// The program error a refusal names.
fn refusal(failed: &litesvm::types::FailedTransactionMetadata) -> Value {
    match failed.err {
        TransactionError::InstructionError(_, InstructionError::Custom(code)) => json!(code),
        _ => json!(format!("{:?}", failed.err)),
    }
}

/// The accounts a page reads of the token's pool, as they stand.
fn accounts(pad: &Launchpad, into: &mut Map<String, Value>) {
    let a = pad.dlmm_addresses();
    let data = |address: &Pubkey| json!(base64(&pad.env.svm.get_account(address).unwrap().data));
    into.insert("pool".into(), data(&a.pool));
    into.insert("floorTickArray".into(), data(&a.tick_array_lower));
    into.insert("topTickArray".into(), data(&a.tick_array_upper));
    into.insert("position".into(), data(&a.position));
}

/// Where the pool stands: its price, its current tick, its active liquidity.
fn standing(pad: &Launchpad) -> Value {
    let (pool, _) = pad.dlmm_pool();
    json!({
        "sqrtPrice": pool.sqrt_price.to_string(),
        "tickCurrent": pool.tick_current_id,
        "liquidity": pool.liquidity.to_string(),
    })
}

/// The token's addresses, which the vectors' accounts live at.
fn token(pad: &Launchpad, name: &str) -> Value {
    let a = pad.dlmm_addresses();
    json!({
        "name": name,
        "mint": pad.mint.to_string(),
        "owner": pad.owner.pubkey().to_string(),
        "tokenState": token_state_pda(&pad.owner.pubkey()).to_string(),
        "config": dlmm_config().to_string(),
        "pool": a.pool.to_string(),
        "oracle": a.oracle.to_string(),
        "reserveX": a.reserve_x.to_string(),
        "reserveY": a.reserve_y.to_string(),
        "position": a.position.to_string(),
        "positionNftMint": a.position_nft_mint.to_string(),
        "positionNftAccount": a.position_nft_account.to_string(),
        "floorTickArray": a.tick_array_lower.to_string(),
        "topTickArray": a.tick_array_upper.to_string(),
        "bitmapExtension": a.bitmap_extension.to_string(),
        "orderNftMint": a.order_nft_mint.to_string(),
        "orderNftAccount": a.order_nft_account.to_string(),
        "limitOrder": a.limit_order.to_string(),
    })
}

/// DLMM Pro's swap events in a transaction: each one's fields, and its bytes
/// as DLMM Pro sent them (the discriminator first).
fn swap_events(meta: &TransactionMetadata) -> Vec<Value> {
    let raw: Vec<&Vec<u8>> = meta
        .inner_instructions
        .iter()
        .flatten()
        .map(|inner| &inner.instruction.data)
        .filter(|data| {
            data.len() > 16
                && data[..8] == *anchor_lang::event::EVENT_IX_TAG_LE
                && data[8..].starts_with(EvtSwap::DISCRIMINATOR)
        })
        .collect();
    let events = cpi_events::<EvtSwap>(meta);
    assert_eq!(raw.len(), events.len());
    events
        .iter()
        .zip(raw)
        .map(|(event, data)| {
            json!({
                "preTick": event.pre_tick_id,
                "postTick": event.post_tick_id,
                "preSqrtPrice": event.pre_sqrt_price.to_string(),
                "postSqrtPrice": event.post_sqrt_price.to_string(),
                "swapForY": event.swap_for_y,
                "amountIn": event.amount_in.to_string(),
                "amountLeft": event.amount_left.to_string(),
                "amountOut": event.amount_out.to_string(),
                "mmFee": event.mm_fee.to_string(),
                "protocolFee": event.protocol_fee.to_string(),
                "limitOrderFee": event.limit_order_fee.to_string(),
                "hostFee": event.host_fee.to_string(),
                "partnerFee": event.partner_fee.to_string(),
                "feesOnInput": event.fees_on_input,
                "feesOnTokenX": event.fees_on_token_x,
                "bytes": hex(&data[8..]),
            })
        })
        .collect()
}

/// Sends `ixs` as a version 1 transaction that `payer` pays for and
/// `signers` sign with it, and returns, with what happened, the accounts its
/// instructions index.
fn send_keyed(pad: &mut Launchpad, payer: &Keypair, signers: &[&Keypair], ixs: &[Instruction]) -> (TxResult, Vec<Pubkey>) {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(1_400_000)
        .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);
    let message =
        v1::Message::try_compile_with_config(&payer.pubkey(), ixs, pad.env.svm.latest_blockhash(), config).unwrap();
    let keys = message.account_keys.clone();
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend(signers.iter().copied().filter(|signer| signer.pubkey() != payer.pubkey()));
    let tx = VersionedTransaction::try_new(VersionedMessage::V1(message), &all).unwrap();
    let result = pad.env.svm.send_transaction(tx);
    pad.env.svm.expire_blockhash();
    (result, keys)
}

/// The calls Bench's program made into DLMM Pro: one level below the
/// transaction's own instructions, DLMM Pro's events to itself left out
/// (they are a level deeper).
fn dlmm_calls(meta: &TransactionMetadata, keys: &[Pubkey]) -> Vec<Value> {
    meta.inner_instructions
        .iter()
        .flatten()
        .filter(|inner| inner.stack_height == 2 && keys[usize::from(inner.instruction.program_id_index)] == DLMM_PRO)
        .map(|inner| {
            let accounts: Vec<Value> = inner
                .instruction
                .accounts
                .iter()
                .map(|index| json!({ "address": keys[usize::from(*index)].to_string() }))
                .collect();
            json!({ "accounts": accounts, "data": hex(&inner.instruction.data) })
        })
        .collect()
}

/// The vectors, in the order things were done.
#[derive(Default)]
struct Book {
    tokens: Vec<Value>,
    launches: Vec<Value>,
    trades: Vec<Value>,
    claims: Vec<Value>,
    pulls: Vec<Value>,
    calls: Vec<Value>,
}

impl Book {
    fn token(&mut self, pad: &Launchpad, name: &str) {
        self.tokens.push(token(pad, name));
    }

    /// A buy with `lamports` or a sale of `tokens`, landed or refused.
    fn trade(&mut self, pad: &mut Launchpad, name: &str, trader: &Trader, buy: bool, amount: u64, note: &str) -> Option<u64> {
        let mut vector = Map::new();
        vector.insert("token".into(), json!(name));
        vector.insert("note".into(), json!(note));
        vector.insert("side".into(), json!(if buy { "buy" } else { "sell" }));
        vector.insert("amountIn".into(), json!(amount.to_string()));
        accounts(pad, &mut vector);
        vector.insert("before".into(), standing(pad));
        // The tick arrays the SDK names for it (`tickArraysForSwap`), or
        // for a pool that holds nothing the two it would name otherwise.
        let a = pad.dlmm_addresses();
        let arrays = pad.dlmm_swap_arrays(!buy);
        let named: Vec<&str> =
            arrays.iter().map(|array| if *array == a.tick_array_lower { "floor" } else { "top" }).collect();
        // As one string ("floor,top"): the file holds objects and lists of
        // objects only, which is how prettier leaves a JSON file alone.
        vector.insert("tickArrays".into(), json!(named.join(",")));
        let (input, output) = if buy { (trader.wsol, trader.tokens) } else { (trader.tokens, trader.wsol) };
        if buy {
            pad.fund_wsol(trader, amount);
        }
        let before = pad.token_amount(&output);
        let ix = pad.dlmm_swap_ix(trader, input, output, amount, 0, &arrays);
        let result = send_v1(pad, &trader.wallet, &[ix]);
        let out = match &result {
            Ok(meta) => {
                let out = pad.token_amount(&output) - before;
                let events = swap_events(meta);
                assert_eq!(events.len(), 1, "one swap");
                vector.insert("landed".into(), json!(true));
                vector.insert("amountOut".into(), json!(out.to_string()));
                vector.insert("event".into(), events[0].clone());
                vector.insert("after".into(), standing(pad));
                Some(out)
            }
            Err(failed) => {
                vector.insert("landed".into(), json!(false));
                vector.insert("error".into(), refusal(failed));
                None
            }
        };
        self.trades.push(Value::Object(vector));
        out
    }

    /// The owner's fee claim, with their wallet able to take it.
    fn claim(&mut self, pad: &mut Launchpad, name: &str, note: &str) {
        let mut vector = Map::new();
        vector.insert("token".into(), json!(name));
        vector.insert("note".into(), json!(note));
        accounts(pad, &mut vector);
        vector.insert("before".into(), standing(pad));
        let a = pad.dlmm_addresses();
        let pool_sol = pad.token_amount(&a.reserve_y);
        pad.set_owner_balance(SOL);
        match pad.try_dlmm_claim() {
            Ok(meta) => {
                let paid = pool_sol - pad.token_amount(&a.reserve_y);
                let event = cpi_events::<FeesClaimed>(&meta).remove(0);
                assert_eq!(event.fees_claimed, paid, "the claim's event names what the pool paid");
                vector.insert("landed".into(), json!(true));
                vector.insert("feesLamports".into(), json!(paid.to_string()));
            }
            Err(failed) => {
                // Nothing to claim: nothing left the pool.
                assert_eq!(pool_sol, pad.token_amount(&a.reserve_y));
                vector.insert("landed".into(), json!(false));
                vector.insert("error".into(), refusal(&failed));
                vector.insert("feesLamports".into(), json!("0"));
            }
        }
        pad.set_owner_balance(0);
        self.claims.push(Value::Object(vector));
    }

    /// The owner's pull. Returns its event.
    fn pull(&mut self, pad: &mut Launchpad, name: &str, note: &str) -> Pulled {
        let mut vector = Map::new();
        vector.insert("token".into(), json!(name));
        vector.insert("note".into(), json!(note));
        accounts(pad, &mut vector);
        vector.insert("before".into(), standing(pad));
        let a = pad.dlmm_addresses();
        let vault = token_vault_pda(&pad.mint);
        let record = pad.dlmm_record().unwrap();
        vector.insert("vaultTokens".into(), json!(pad.token_amount(&vault).to_string()));
        vector.insert("orderLamports".into(), json!(record.order_lamports.to_string()));
        vector.insert("orderSaleTokens".into(), json!(record.order_sale_tokens.to_string()));
        let pool_sol = pad.token_amount(&a.reserve_y);
        let meta = ok(pad.try_dlmm_pull());
        let event = cpi_events::<Pulled>(&meta).remove(0);
        // What the pool's SOL account paid out, and of that what wasn't the
        // position's fees.
        let paid_out = pool_sol - pad.token_amount(&a.reserve_y);
        let liquidity_lamports = paid_out - event.fees_claimed;
        vector.insert("landed".into(), json!(true));
        vector.insert("liquidityLamports".into(), json!(liquidity_lamports.to_string()));
        vector.insert("feesLamports".into(), json!(event.fees_claimed.to_string()));
        vector.insert("tokensSold".into(), json!(event.tokens_sold.to_string()));
        // The pull's own sale into its order, as DLMM Pro reported it.
        let sales = swap_events(&meta);
        assert_eq!(sales.len(), usize::from(event.tokens_sold > 0), "one sale where the pull sold");
        if let Some(sale) = sales.first() {
            vector.insert("saleEvent".into(), sale.clone());
        }
        vector.insert("after".into(), standing(pad));
        vector.insert("vaultTokensAfter".into(), json!(pad.token_amount(&vault).to_string()));
        self.pulls.push(Value::Object(vector));
        event
    }

    /// One of Bench's instructions, sent by the seeded payer, and the calls
    /// it made into DLMM Pro.
    fn calls(&mut self, pad: &mut Launchpad, name: &str, what: &str, signers: &[&Keypair], ixs: &[Instruction], at: usize) {
        let payer = payer_of(pad);
        let mut vector = Map::new();
        vector.insert("token".into(), json!(name));
        vector.insert("instruction".into(), json!(what));
        accounts_if_any(pad, &mut vector);
        let (result, keys) = send_keyed(pad, &payer, signers, ixs);
        let meta = ok(result);
        // Only the calls of instruction `at` (a pull's passkey check comes
        // before it and calls nothing).
        let calls: Vec<Value> = meta
            .inner_instructions
            .get(at)
            .map(|list| {
                list.iter()
                    .filter(|inner| {
                        inner.stack_height == 2 && keys[usize::from(inner.instruction.program_id_index)] == DLMM_PRO
                    })
                    .map(|inner| {
                        let accounts: Vec<Value> = inner
                            .instruction
                            .accounts
                            .iter()
                            .map(|index| json!({ "address": keys[usize::from(*index)].to_string() }))
                            .collect();
                        json!({ "accounts": accounts, "data": hex(&inner.instruction.data) })
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert_eq!(calls.len(), dlmm_calls(&meta, &keys).len(), "{what}: calls into DLMM Pro outside instruction {at}");
        assert!(!calls.is_empty(), "{what}: no call into DLMM Pro");
        vector.insert("payer".into(), json!(payer.pubkey().to_string()));
        vector.insert("calls".into(), json!(calls));
        self.calls.push(Value::Object(vector));
    }
}

/// The pool's accounts before an instruction, where the pool exists.
fn accounts_if_any(pad: &Launchpad, into: &mut Map<String, Value>) {
    if pad.exists(&pad.dlmm_addresses().pool) {
        accounts(pad, into);
    }
}

/// The largest sale of `trader`'s that lands, found by trying on copies of
/// the world.
fn largest_sale(pad: &mut Launchpad, trader: &Trader) -> u64 {
    let (mut low, mut high) = (0u64, pad.token_amount(&trader.tokens));
    while low < high {
        let middle = low + (high - low).div_ceil(2);
        let world = pad.env.svm.clone();
        let landed = pad.try_dlmm_sell(trader, middle).is_ok();
        pad.env.svm = world;
        if landed {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    low
}

// ------------------------------------------------------------------ the scenarios

fn vectors() -> Value {
    let mut book = Book::default();

    // ---- launches of every size
    for (i, presale) in
        [MIN_DEPOSIT, SOL / 100, SOL / 2, SOL, 7 * SOL, 50 * SOL, 200 * SOL, 1_000 * SOL, 10_000 * SOL].into_iter().enumerate()
    {
        let name = format!("launch-{i}");
        let pad = live(&name, 31, &[presale]);
        book.token(&pad, &name);
        let mut vector = Map::new();
        vector.insert("token".into(), json!(name));
        vector.insert("presaleLamports".into(), json!(presale.to_string()));
        vector.insert("tokensBought".into(), json!(pad.record().unwrap().tokens_bought.to_string()));
        accounts(&pad, &mut vector);
        vector.insert("after".into(), standing(&pad));
        book.launches.push(Value::Object(vector));
    }

    // ---- one token's life: trades, claims and pulls
    {
        let name = "life";
        let mut pad = live(name, 31, &[SOL]);
        book.token(&pad, name);
        let trader = pad.trader();
        let buy = |book: &mut Book, pad: &mut Launchpad, lamports: u64, note: &str| {
            book.trade(pad, name, &trader, true, lamports, note)
        };
        buy(&mut book, &mut pad, 1, "one lamport, right after the launch");
        buy(&mut book, &mut pad, 1_000, "1,000 lamports");
        buy(&mut book, &mut pad, SOL / 100, "0.01 SOL");
        let held = pad.token_amount(&trader.tokens);
        book.trade(&mut pad, name, &trader, false, held / 2, "half of what the trader holds");
        book.trade(&mut pad, name, &trader, false, 1, "one base unit");
        buy(&mut book, &mut pad, SOL, "1 SOL: across the end of the floor's tick array");
        book.claim(&mut pad, name, "after the first trades");
        buy(&mut book, &mut pad, SOL / 5, "0.2 SOL, the price past the floor's tick array");
        let held = pad.token_amount(&trader.tokens);
        book.trade(&mut pad, name, &trader, false, held / 3, "a third: back across the end of the floor's tick array");
        buy(&mut book, &mut pad, 25 * SOL, "25 SOL");
        let held = pad.token_amount(&trader.tokens);
        book.trade(&mut pad, name, &trader, false, held, "everything the trader holds");
        buy(&mut book, &mut pad, 300 * SOL, "300 SOL");
        book.claim(&mut pad, name, "after 300 SOL");
        buy(&mut book, &mut pad, 1_000 * SOL, "1,000 SOL: through fee steps");
        buy(&mut book, &mut pad, 2_500 * SOL, "2,500 SOL: to the fee's floor");
        buy(&mut book, &mut pad, 10_000 * SOL, "10,000 SOL, at the fee's floor");
        for note in ["30% of the holding, from the top", "30% again", "30% again, through fee steps on the way down"] {
            let held = pad.token_amount(&trader.tokens);
            book.trade(&mut pad, name, &trader, false, held / 10 * 3, note);
        }
        book.claim(&mut pad, name, "after the large trades");
        book.claim(&mut pad, name, "again at once: nothing to claim");
        book.pull(&mut pad, name, "a pool that holds thousands of SOL");
        book.trade(&mut pad, name, &trader, false, 1_000_000, "on the floor after a pull: nothing to pay a sale with");
        book.pull(&mut pad, name, "at once again: on the floor, nothing to take");
        buy(&mut book, &mut pad, SOL / 1_000, "0.001 SOL after a pull");
        book.pull(&mut pad, name, "the position holds less than twice the order: the dust stays");
        buy(&mut book, &mut pad, SOL / 2, "0.5 SOL after a pull, on top of the dust");
        // The holder sells exactly back onto the floor: the floor's tick is
        // crossed, and nothing is active.
        let most = largest_sale(&mut pad, &trader);
        book.trade(&mut pad, name, &trader, false, most + 1, "one base unit more than the pool can pay: refused whole");
        book.trade(&mut pad, name, &trader, false, most, "exactly back onto the floor: its tick is crossed");
        assert_eq!(pad.dlmm_pool().0.tick_current_id, FLOOR_TICK - 1);
        book.trade(&mut pad, name, &trader, false, 1, "with the floor's tick crossed: still nothing to pay a sale with");
        book.claim(&mut pad, name, "with the floor's tick crossed");
        book.pull(&mut pad, name, "with the floor's tick crossed: nothing to take");
        buy(&mut book, &mut pad, 2 * SOL, "2 SOL from the crossed floor");
        book.pull(&mut pad, name, "after a buy from the crossed floor");
    }

    // ---- pulls of thin pools
    {
        let name = "thin";
        let mut pad = live(name, 31, &[SOL]);
        book.token(&pad, name);
        book.pull(&mut pad, name, "right after the launch: the trusted sale's SOL");
        let trader = pad.trader();
        for (lamports, note) in [
            (100 * SOL, "after a buy of 100 SOL"),
            (10_000 * SOL, "after a buy of 10,000 SOL from a pulled pool"),
            (1_000_000 * SOL, "after a buy of 1,000,000 SOL: next to no token left in the pool"),
        ] {
            book.trade(&mut pad, name, &trader, true, lamports, note);
            book.pull(&mut pad, name, note);
        }
        book.trade(&mut pad, name, &trader, true, SOL / 3, "a third of a SOL takes the last tokens that make liquidity");
        book.pull(&mut pad, name, "holders own all but a few base units: nothing goes back into the pool");
        book.trade(&mut pad, name, &trader, true, SOL, "into a pool that holds nothing");
        book.pull(&mut pad, name, "an empty pool");
    }

    // ---- the calls Bench's instructions make into DLMM Pro
    {
        let name = "calls";
        let mut pad = closed(name, 31, &[3 * SOL]);
        book.token(&pad, name);
        let payer = payer_of(&mut pad).pubkey();
        let ix = pad.dlmm_create_pool_ix(&payer, DLMM_RENT_BUDGET);
        book.calls(&mut pad, name, "dlmm_create_pool", &[], &[ix], 0);
        let ix = pad.dlmm_launch_ix(&payer);
        book.calls(&mut pad, name, "dlmm_launch", &[], &[ix], 0);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 5 * SOL);
        let ix = pad.dlmm_collect_fees_ix(&payer);
        book.calls(&mut pad, name, "dlmm_collect_fees", &[], &[ix], 0);
        pad.dlmm_buy(&trader, SOL);
        pad.set_owner_balance(SOL);
        let owner = pad.owner.insecure_clone();
        let ix = pad.dlmm_claim_fees_ix(&payer);
        book.calls(&mut pad, name, "dlmm_claim_fees", &[&owner], &[ix], 0);
        pad.dlmm_buy(&trader, SOL);
        let (check, approval) = pad.pull_approval(&Opts::default());
        let ix = pad.dlmm_withdraw_all_ix(&payer, approval);
        book.calls(&mut pad, name, "dlmm_withdraw_all", &[&owner], &[check, ix], 1);
        let (check, approval) = pad.pull_approval(&Opts::default());
        let ix = pad.dlmm_withdraw_all_ix(&payer, approval);
        book.calls(&mut pad, name, "dlmm_withdraw_all, on the floor", &[&owner], &[check, ix], 1);
    }
    {
        // With the pool's extra index account, which a stranger paid for
        // between the launch's two steps.
        let name = "calls-with-extension";
        let mut pad = closed(name, 31, &[3 * SOL]);
        book.token(&pad, name);
        let payer = payer_of(&mut pad);
        send_dlmm_create_pool(&mut pad, &payer);
        let a = pad.dlmm_addresses();
        let funder = pad.trader().wallet;
        let create = Instruction {
            program_id: DLMM_PRO,
            accounts: dlmm_pro::client::accounts::InitializeTickBitmapExtension {
                pool: a.pool,
                tick_array_bitmap_extension: a.bitmap_extension,
                funder: funder.pubkey(),
                system_program: SYSTEM_PROGRAM_ID,
            }
            .to_account_metas(None),
            data: dlmm_pro::client::args::InitializeTickBitmapExtension {}.data(),
        };
        ok(send_v1(&mut pad, &funder, &[create]));
        let ix = pad.dlmm_launch_ix(&payer.pubkey());
        book.calls(&mut pad, name, "dlmm_launch", &[], &[ix], 0);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 5 * SOL);
        let owner = pad.owner.insecure_clone();
        let (check, approval) = pad.pull_approval(&Opts::default());
        let ix = pad.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
        book.calls(&mut pad, name, "dlmm_withdraw_all", &[&owner], &[check, ix], 1);
    }

    json!({
        "about": "What Meteora's DLMM Pro (mainnet's build) did for pools Bench's program created, in LiteSVM. \
            Amounts are decimal strings; accounts are base64 and are the pool, the tick arrays of its floor and \
            its top, and the program's position, as they stood just before the trade, the claim or the pull (a \
            launch's: right after it). tokens: each token's addresses. launches: a trusted sale's lamports and \
            the tokens its buy bought. trades: a buy (amountIn in lamports, amountOut in base units) or a sale \
            (the other way round), the tick arrays the trade was sent with (tickArrays: floor, top or both in order; they are the ones \
            the SDK's rule names, except into a pool that holds nothing, where the SDK names none), and, if it landed, the amount \
            that reached the trader, DLMM Pro's swap event (its fields, and its bytes from the discriminator on) \
            and where the pool stood afterwards; if not, DLMM Pro's error. claims: the lamports the pool paid \
            for the owner's fee claim (0 where the claim was refused for having nothing to pay). pulls: \
            liquidityLamports is what the pool's SOL account paid out less the position's fees (feesLamports); \
            tokensSold is what the pull's own sale sold into its order, and saleEvent DLMM Pro's swap event \
            for that sale; vaultTokens are the tokens in Bench's vault before and after. calls: every call one of Bench's instructions made into DLMM Pro, in order: \
            its accounts and its data (hex), with the pool's accounts before the instruction where the pool \
            existed. Generated by anchor/programs/bench/tests/dlmm_vectors.rs; regenerate with \
            BENCH_WRITE_VECTORS=1 cargo test --test dlmm_vectors.",
        "dlmmProgram": {
            "address": DLMM_PRO.to_string(),
            "sha256": hex(&sha256(dlmm_pro_bytes())),
        },
        "benchProgram": PROGRAM_ID.to_string(),
        "template": {
            "tickSpacing": TICK_SPACING,
            "floorTick": FLOOR_TICK,
            "topTick": TOP_TICK,
            "floorSqrtPrice": FLOOR_SQRT_PRICE.to_string(),
            "topSqrtPrice": TOP_SQRT_PRICE.to_string(),
            "feeSqrtPriceStepBps": DLMM_FEE_STEP,
            "orderLamports": ORDER_LAMPORTS.to_string(),
            "orderSaleTokens": ORDER_SALE_TOKENS.to_string(),
        },
        "tokens": book.tokens,
        "launches": book.launches,
        "trades": book.trades,
        "claims": book.claims,
        "pulls": book.pulls,
        "calls": book.calls,
    })
}

#[test]
fn dlmm_vectors_are_current() {
    let vectors = vectors();
    let count = |key: &str| vectors[key].as_array().map_or(0, Vec::len);
    println!(
        "{} launches, {} trades, {} claims, {} pulls, {} instructions' calls",
        count("launches"),
        count("trades"),
        count("claims"),
        count("pulls"),
        count("calls")
    );
    if std::env::var("BENCH_WRITE_VECTORS").as_deref() == Ok("1") {
        std::fs::write(FIXTURE, serde_json::to_string_pretty(&vectors).unwrap() + "\n").unwrap();
    } else {
        let committed: Value = serde_json::from_str(
            &std::fs::read_to_string(FIXTURE)
                .expect("tests/fixtures/dlmm.vectors.json missing: run with BENCH_WRITE_VECTORS=1"),
        )
        .unwrap();
        assert!(
            committed == vectors,
            "tests/fixtures/dlmm.vectors.json is stale: regenerate with BENCH_WRITE_VECTORS=1"
        );
    }
}
