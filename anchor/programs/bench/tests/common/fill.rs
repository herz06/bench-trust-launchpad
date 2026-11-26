//! Shared harness for the bottom-up fill (step 15): orders' seals, the new
//! instructions, a launchpad's orders with their levels, and a model of the
//! fill written apart from the program's (`src/fill.rs`), which the tests
//! hold the program's outcome to.

use super::launchpad::*;
use bench::SalePhase;
use super::payouts::send_v1;
use super::*;
use std::collections::HashMap;

/// An order without a limit (`fill::NO_LIMIT`).
pub const NO_LIMIT: u64 = u64::MAX;
/// The seal of a ticket whose refund waits in it (`REFUND_WAITING`).
pub const REFUND_WAITING: [u8; 32] = [0xFF; 32];
/// Orders revealed per transaction by the harness, as Bench's backend does.
pub const REVEALS_PER_TRANSACTION: usize = 40;

/// The seal of an order, built here apart from the program:
/// `SHA-256("bench-trust-level-v1" ‖ mint ‖ depositor ‖ level (u64 LE) ‖ secret)`.
pub fn seal(mint: &Pubkey, depositor: &Pubkey, level: u64, secret: &[u8; 32]) -> [u8; 32] {
    sha256(
        &[
            b"bench-trust-level-v1".as_slice(),
            mint.as_ref(),
            depositor.as_ref(),
            &level.to_le_bytes(),
            secret,
        ]
        .concat(),
    )
}

/// A test depositor's secret: fixed per wallet.
pub fn secret_of(depositor: &Pubkey) -> [u8; 32] {
    sha256(&[b"bench-test-secret".as_slice(), depositor.as_ref()].concat())
}

pub fn fill_book_pda(mint: &Pubkey, closed_at: i64) -> Pubkey {
    pda(&[b"fill_book", mint.as_ref(), &closed_at.to_le_bytes()], &PROGRAM_ID)
}

pub fn fill_orders_pda(mint: &Pubkey, closed_at: i64) -> Pubkey {
    pda(&[b"fill_orders", mint.as_ref(), &closed_at.to_le_bytes()], &PROGRAM_ID)
}

/// The orders a launchpad's depositors placed: each one's level, and every
/// wallet that deposited, per token.
#[derive(Default)]
pub struct PlacedOrders {
    pub levels: HashMap<(Pubkey, Pubkey), u64>,
    pub wallets: Vec<(Pubkey, Pubkey)>,
}

/// A model of the fill (the same rules as `app/lib/trusted-sale/fill.ts`),
/// written apart from the program's own: plain sorts and loops.
#[derive(Debug, Clone, PartialEq)]
pub struct ModelFill {
    pub curve_m: u64,
    pub total: u64,
    pub total_weight: u128,
    pub fills: Vec<u64>,
    pub weights: Vec<u128>,
}

/// Fills `orders` (amount, level), in reveal order, at the curve `curve_m`.
pub fn model_fill(orders: &[(u64, u64)], curve_m: u64) -> ModelFill {
    let n = orders.len();
    let tokens_left =
        |x: u64| -> u128 { u128::from(bench::TOTAL_SUPPLY) * u128::from(curve_m) / (u128::from(curve_m) + u128::from(x)) };
    let mut by_amount: Vec<usize> = (0..n).collect();
    by_amount.sort_by_key(|&i| (orders[i].0, i));
    let mut by_level: Vec<usize> = (0..n).collect();
    by_level.sort_by_key(|&i| (orders[i].1, i));
    let mut stopped = vec![false; n];
    let mut fills = vec![0u64; n];
    let mut weights = vec![0u128; n];
    let (mut active, mut stopped_total, mut pool, mut weight_sum, mut total_weight) = (n as u128, 0u128, 0u128, 0u128, 0u128);
    while active > 0 {
        let smallest = by_amount.iter().copied().find(|&i| !stopped[i]).unwrap();
        let lowest = by_level.iter().copied().find(|&i| !stopped[i]).unwrap();
        let amount = u128::from(orders[smallest].0);
        let level = u128::from(orders[lowest].1);
        let (new_pool, share, stopping): (u128, u128, Vec<usize>) = if stopped_total + active * amount <= level {
            (stopped_total + active * amount, amount, vec![smallest])
        } else {
            let share = (level - stopped_total) / active;
            let group = (0..n).filter(|&i| !stopped[i] && u128::from(orders[i].1) == level).collect();
            (stopped_total + active * share, share, group)
        };
        let stretch = tokens_left(pool as u64) - tokens_left(new_pool as u64);
        weight_sum += (stretch << 32) / active;
        pool = new_pool;
        // Ties in amount stop one at a time with the same share: the
        // stretches between them are empty, so it is the same as together.
        let stopping = if stopping.len() == 1 { stopping } else { by_level.iter().copied().filter(|i| stopping.contains(i)).collect() };
        for i in stopping {
            stopped[i] = true;
            fills[i] = share as u64;
            weights[i] = weight_sum;
            stopped_total += share;
            total_weight += weight_sum;
            active -= 1;
        }
    }
    ModelFill { curve_m, total: stopped_total as u64, total_weight, fills, weights }
}

/// An order's tokens: `floor(weight * bought / total weight)`.
pub fn model_tokens(weight: u128, bought: u64, total_weight: u128) -> u64 {
    if total_weight == 0 {
        return 0;
    }
    // weight * bought fits u128 for every weight the fill makes (at most 2^77).
    (weight * u128::from(bought) / total_weight) as u64
}

pub fn open_fill_book_ix(payer: &Pubkey, owner: &Pubkey, mint: &Pubkey, closed_at: i64) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::OpenFillBook {
            payer: *payer,
            token_state: token_state_pda(owner),
            fill_book: fill_book_pda(mint, closed_at),
            fill_orders: fill_orders_pda(mint, closed_at),
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::OpenFillBook {}.data(),
    }
}

/// `reveal_orders` for `orders` (ticket, level, secret).
pub fn reveal_orders_ix(owner: &Pubkey, mint: &Pubkey, closed_at: i64, orders: &[(Pubkey, u64, [u8; 32])]) -> Instruction {
    let mut accounts = bench::accounts::RevealOrders {
        token_state: token_state_pda(owner),
        fill_book: fill_book_pda(mint, closed_at),
        fill_orders: fill_orders_pda(mint, closed_at),
    }
    .to_account_metas(None);
    accounts.extend(orders.iter().map(|(ticket, _, _)| AccountMeta::new_readonly(*ticket, false)));
    Instruction {
        program_id: PROGRAM_ID,
        accounts,
        data: bench::instruction::RevealOrders {
            levels: orders.iter().map(|(_, level, _)| *level).collect(),
            secrets: orders.iter().map(|(_, _, secret)| *secret).collect(),
        }
        .data(),
    }
}

pub fn fill_orders_ix(owner: &Pubkey, mint: &Pubkey, closed_at: i64, max_orders: u32) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::FillSale {
            token_state: token_state_pda(owner),
            dlmm_pool: pda(&[b"dlmm_pool", mint.as_ref()], &PROGRAM_ID),
            fill_book: fill_book_pda(mint, closed_at),
            fill_orders: fill_orders_pda(mint, closed_at),
        }
        .to_account_metas(None),
        data: bench::instruction::FillOrders { max_orders }.data(),
    }
}

pub fn claim_refund_ix(bench_payer: &Pubkey, mint: &Pubkey, depositor: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::ClaimRefund {
            global: global_pda(),
            bench_payer: *bench_payer,
            ticket: ticket_pda(mint, depositor),
            wallet: *depositor,
        }
        .to_account_metas(None),
        data: bench::instruction::ClaimRefund {}.data(),
    }
}

pub fn close_stale_fill_book_ix(bench_payer: &Pubkey, owner: &Pubkey, mint: &Pubkey, closed_at: i64) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::CloseStaleFillBook {
            global: global_pda(),
            bench_payer: *bench_payer,
            token_state: token_state_pda(owner),
            fill_book: fill_book_pda(mint, closed_at),
            fill_orders: fill_orders_pda(mint, closed_at),
        }
        .to_account_metas(None),
        data: bench::instruction::CloseStaleFillBook {}.data(),
    }
}

impl Launchpad {
    /// A new connection's wallet deposits `amount` with its order at `level`.
    pub fn deposit_at(&mut self, amount: u64, level: u64) -> Keypair {
        let wallet = Keypair::new();
        self.env.svm.airdrop(&wallet.pubkey(), amount + LAMPORTS_PER_SOL).unwrap();
        self.set_level(&wallet.pubkey(), level);
        ok(self.deposit_from(&wallet, amount));
        wallet
    }

    /// The level `wallet`'s next deposits seal its order with.
    pub fn set_level(&mut self, wallet: &Pubkey, level: u64) {
        self.orders.levels.insert((self.mint, *wallet), level);
    }

    /// The level `wallet`'s order is sealed with: `NO_LIMIT` unless set.
    pub fn level_of(&self, wallet: &Pubkey) -> u64 {
        self.orders.levels.get(&(self.mint, *wallet)).copied().unwrap_or(NO_LIMIT)
    }

    /// The seal `wallet`'s deposits carry.
    pub fn seal_of(&self, wallet: &Pubkey) -> [u8; 32] {
        seal(&self.mint, wallet, self.level_of(wallet), &secret_of(wallet))
    }

    /// The close the token is in (its `closed_at`).
    pub fn closed_at(&self) -> i64 {
        self.state().closed_at
    }

    pub fn fill_book_address(&self) -> Pubkey {
        fill_book_pda(&self.mint, self.closed_at())
    }

    pub fn fill_orders_address(&self) -> Pubkey {
        fill_orders_pda(&self.mint, self.closed_at())
    }

    /// The fill book of the token's close, if it exists.
    pub fn fill_book(&self) -> Option<bench::FillBook> {
        let account = self.env.svm.get_account(&self.fill_book_address())?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(bench::FillBook::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    /// The orders account's bytes, if it exists.
    pub fn fill_orders_data(&self) -> Option<Vec<u8>> {
        let account = self.env.svm.get_account(&self.fill_orders_address())?;
        (account.owner == PROGRAM_ID && !account.data.is_empty()).then_some(account.data)
    }

    pub fn open_fill_book_ix(&self, payer: &Pubkey) -> Instruction {
        open_fill_book_ix(payer, &self.owner.pubkey(), &self.mint, self.closed_at())
    }

    pub fn fill_orders_ix(&self, max_orders: u32) -> Instruction {
        fill_orders_ix(&self.owner.pubkey(), &self.mint, self.closed_at(), max_orders)
    }

    /// `reveal_orders` for these wallets' orders, with their own levels and secrets.
    pub fn reveal_ix(&self, wallets: &[Pubkey]) -> Instruction {
        let orders: Vec<(Pubkey, u64, [u8; 32])> = wallets
            .iter()
            .map(|wallet| (ticket_pda(&self.mint, wallet), self.level_of(wallet), secret_of(wallet)))
            .collect();
        reveal_orders_ix(&self.owner.pubkey(), &self.mint, self.closed_at(), &orders)
    }

    /// The wallets whose tickets hold an order in this token's sale, in the
    /// order they first deposited.
    pub fn order_wallets(&self) -> Vec<Pubkey> {
        let mint = self.mint;
        let mut seen = Vec::new();
        for (token, wallet) in &self.orders.wallets {
            if *token == mint && !seen.contains(wallet) && self.ticket(wallet).is_some_and(|ticket| ticket.amount > 0) {
                seen.push(*wallet);
            }
        }
        seen
    }

    /// Opens the fill book of the token's close and grows it to its full
    /// size, as Bench's backend does after the close.
    pub fn open_fill_book(&mut self) {
        let payer = self.env.payer.insecure_clone();
        let full = bench::fill::orders_size(self.state().depositors);
        loop {
            if self.fill_orders_data().is_some_and(|data| data.len() == full) && self.fill_book().is_some() {
                return;
            }
            let ix = self.open_fill_book_ix(&payer.pubkey());
            ok(send_v1(self, &payer, &[ix]));
        }
    }

    /// Reveals every order of the sale, as Bench's backend does after the
    /// close, `REVEALS_PER_TRANSACTION` per transaction.
    pub fn reveal_all(&mut self) {
        let payer = self.env.payer.insecure_clone();
        let wallets = self.order_wallets();
        for batch in wallets.chunks(REVEALS_PER_TRANSACTION) {
            let ix = self.reveal_ix(batch);
            ok(send_v1(self, &payer, &[ix]));
        }
    }

    /// The book open and every order revealed, unless that's done already.
    pub fn prepare_fill(&mut self) {
        // Nothing to prepare for a sale that isn't closed, or whose close
        // has lapsed (7 days); nor once every order is in or the fill has
        // started.
        if !self.close_is_current() {
            return;
        }
        if self
            .fill_book()
            .is_some_and(|book| book.count == book.capacity || book.phase != bench::FillPhase::Revealing)
        {
            return;
        }
        self.open_fill_book();
        self.reveal_all();
    }

    /// Whether the sale is closed and its close hasn't lapsed (7 days).
    pub fn close_is_current(&self) -> bool {
        let state = self.state();
        state.phase == SalePhase::Closed && self.env.now() < state.closed_at + 7 * 86_400
    }

    /// Whether the token's fill book is filled (or launched).
    pub fn is_filled(&self) -> bool {
        self.fill_book()
            .is_some_and(|book| matches!(book.phase, bench::FillPhase::Filled | bench::FillPhase::Launched))
    }

    /// The fill, in one transaction, once the pool record exists.
    pub fn fill_all(&mut self) {
        let payer = self.env.payer.insecure_clone();
        let ix = self.fill_orders_ix(u32::MAX);
        ok(send_v1(self, &payer, &[ix]));
    }

    /// What the model says this sale's fill is: its orders in the book's
    /// reveal order, at the curve of the token's pool (from its record while
    /// it exists; the book keeps the same once the fill has started).
    pub fn model(&self) -> (ModelFill, Vec<Pubkey>) {
        let curve_m = match self.dlmm_record() {
            Some(record) => bench::fill::fill_curve_m(record.floor_sqrt_price).unwrap(),
            None => self.fill_book().expect("the fill book").curve_m,
        };
        let wallets = self.revealed_wallets();
        let orders: Vec<(u64, u64)> = wallets
            .iter()
            .map(|wallet| (self.order_amount(wallet), self.level_of(wallet)))
            .collect();
        (model_fill(&orders, curve_m), wallets)
    }

    /// The deposits of the orders in the book, read from the book itself.
    fn order_amount(&self, wallet: &Pubkey) -> u64 {
        let data = self.fill_orders_data().expect("the orders account");
        let book = self.fill_book().expect("the fill book");
        let capacity = book.capacity as usize;
        let ticket = ticket_pda(&self.mint, wallet);
        (0..book.count as usize)
            .map(|i| bench::fill::ORDERS_HEADER + i * bench::fill::ENTRY_LEN)
            .find(|at| data[*at..*at + 32] == ticket.to_bytes())
            .map(|at| u64::from_le_bytes(data[at + 32..at + 40].try_into().unwrap()))
            .unwrap_or_else(|| panic!("{wallet} isn't in the book of {capacity}"))
    }

    /// The wallets of the orders in the book, in the order they were revealed.
    pub fn revealed_wallets(&self) -> Vec<Pubkey> {
        let data = self.fill_orders_data().expect("the orders account");
        let book = self.fill_book().expect("the fill book");
        let tickets: Vec<Pubkey> = (0..book.count as usize)
            .map(|i| {
                let at = bench::fill::ORDERS_HEADER + i * bench::fill::ENTRY_LEN;
                Pubkey::new_from_array(data[at..at + 32].try_into().unwrap())
            })
            .collect();
        tickets
            .iter()
            .map(|ticket| {
                *self
                    .orders
                    .wallets
                    .iter()
                    .map(|(_, wallet)| wallet)
                    .find(|wallet| ticket_pda(&self.mint, wallet) == *ticket)
                    .expect("a wallet of the harness")
            })
            .collect()
    }

    /// One entry of the book: its fill and weight.
    pub fn entry(&self, index: usize) -> (u64, u128) {
        let data = self.fill_orders_data().expect("the orders account");
        let at = bench::fill::ORDERS_HEADER + index * bench::fill::ENTRY_LEN;
        (
            u64::from_le_bytes(data[at + 48..at + 56].try_into().unwrap()),
            u128::from_le_bytes(data[at + 56..at + 72].try_into().unwrap()),
        )
    }

    /// What each wallet is owed once the token is live, by the model: tokens
    /// and the refund, keyed by wallet. Wallets whose order nobody revealed
    /// get their whole deposit back.
    pub fn expected_payouts(&self) -> HashMap<Pubkey, (u64, u64)> {
        let (model, wallets) = self.model();
        let bought = self.record().expect("live").tokens_bought;
        let mut owed: HashMap<Pubkey, (u64, u64)> = HashMap::new();
        for (i, wallet) in wallets.iter().enumerate() {
            let amount = self.order_amount(wallet);
            owed.insert(*wallet, (model_tokens(model.weights[i], bought, model.total_weight), amount - model.fills[i]));
        }
        for wallet in self.order_wallets() {
            owed.entry(wallet).or_insert((0, self.ticket(&wallet).unwrap().amount));
        }
        owed
    }
}
