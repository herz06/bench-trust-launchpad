//! The trusted sale's bottom-up fill (`docs/creator-withdrawal-model.md`,
//! Presale and launch): the seal of an order's trust level, the layout of a
//! close's orders (`FillOrders`), and the fill itself. The instructions that
//! use them are in `instructions/fill.rs`; the same arithmetic in TypeScript
//! is `app/lib/trusted-sale/fill.ts`, and both are held to
//! `tests/fixtures/fill_vectors.json`.
//!
//! An order is a ticket's amount and its trust level: the biggest the sale
//! may grow while its buyer still buys (`NO_LIMIT` for none). At the close
//! the sale fills from 0 upward, every new lamport split equally between the
//! orders still active. An order stops when it is full or when the sale
//! reaches its level; the rest of it is refunded. All orders' tokens add up
//! to one buy of the final total, so the launch stays one buy; each order's
//! share of those tokens is its weight.
//!
//! Whole numbers only, rounded down where they must be:
//! - an order that fills up stops at exactly its amount;
//! - when the sale reaches a level, each active order's share is
//!   `floor((level - stopped total) / active orders)`, and every order with
//!   that level stops there together, so the sale never passes a stopped
//!   order's level;
//! - a stretch's tokens are `R(a) - R(b)`, `R(x) = floor(SUPPLY * M' / (M' +
//!   x))`, with `M'` the pool's floor market cap over `1 - 1.5%` (the
//!   presale buy pays the launch fee on all it spends), shared out equally
//!   among the active orders, scaled by 2^32;
//! - an order's tokens are `floor(weight * bought / total weight)`.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_memory::sol_memmove;
use solana_sha256_hasher::hashv;

use crate::error::BenchError;
use crate::fee_schedule::FEE_CLIFF_NUMERATOR;
use crate::instructions::market_cap_at;
use crate::state::FillBook;
use crate::{SEAL_DOMAIN, TOTAL_SUPPLY};

/// The level of an order without a limit, and of a ticket from before
/// levels existed (its seal is all zero).
pub const NO_LIMIT: u64 = u64::MAX;
/// Weights are kept scaled by 2^WEIGHT_SCALE_BITS, so equal shares lose less.
pub const WEIGHT_SCALE_BITS: u32 = 32;
/// The fee's denominator: a billion (`FEE_CLIFF_NUMERATOR` is 1.5% of it).
const FEE_DENOMINATOR: u64 = 1_000_000_000;

/// An order's seal, which its ticket keeps from the deposit on:
/// `SHA-256("bench-trust-level-v1" ‖ mint ‖ depositor ‖ level ‖ secret)`, the
/// level as a u64, little-endian. Only whoever knows the level and the
/// secret can reveal the order; nobody can reveal another level.
pub fn seal_of(mint: &Pubkey, depositor: &Pubkey, level: u64, secret: &[u8; 32]) -> [u8; 32] {
    hashv(&[
        SEAL_DOMAIN,
        mint.as_ref(),
        depositor.as_ref(),
        &level.to_le_bytes(),
        secret,
    ])
    .to_bytes()
}

/// `M'`: the market cap at the pool's floor, over `1 - 1.5%`.
pub fn fill_curve_m(floor_sqrt_price: u128) -> Option<u64> {
    let floor_market_cap = market_cap_at(floor_sqrt_price)?;
    let m = u128::from(floor_market_cap) * u128::from(FEE_DENOMINATOR)
        / u128::from(FEE_DENOMINATOR - FEE_CLIFF_NUMERATOR);
    u64::try_from(m).ok()
}

/// The curve's tokens left with `x` lamports in: `floor(SUPPLY * M' / (M' + x))`.
fn tokens_left(curve_m: u64, x: u64) -> u64 {
    let k = u128::from(TOTAL_SUPPLY) * u128::from(curve_m);
    // At most TOTAL_SUPPLY, so the cast is exact.
    (k / (u128::from(curve_m) + u128::from(x))) as u64
}

/// An order's tokens: `floor(weight * bought / total weight)`.
pub fn tokens_of(weight: u128, bought: u64, total_weight: u128) -> Result<u64> {
    if total_weight == 0 {
        return Ok(0);
    }
    let tokens = crate::math::mul_div_floor(weight, u128::from(bought), total_weight)
        .ok_or(BenchError::Overflow)?;
    u64::try_from(tokens).map_err(|_| error!(BenchError::Overflow))
}

/// `FillOrders`, a close's orders (`["fill_orders", mint, closed_at]`): a
/// raw account, too large for Borsh, grown in steps up to
/// `orders_size(capacity)`:
/// - 0..8: `FILL_ORDERS_DISCRIMINATOR`; 8..40 the mint; 40..48 the close
///   (`closed_at`); 48..52 the capacity; 52..56 zero;
/// - from 56: `capacity` entries of `ENTRY_LEN` bytes: the ticket's address
///   (32), amount (8), level (8), fill (8), weight (16), stopped (1), 7 zero;
/// - then three arrays of `capacity` u32 entry indices: sorted by level, by
///   amount and by ticket address.
pub const FILL_ORDERS_DISCRIMINATOR: [u8; 8] = [54, 121, 95, 129, 188, 176, 245, 94];
pub const ORDERS_HEADER: usize = 56;
pub const ENTRY_LEN: usize = 80;
const INDEX_LEN: usize = 4;
const PER_ORDER: usize = ENTRY_LEN + 3 * INDEX_LEN;

const KEY_AT: usize = 0;
const AMOUNT_AT: usize = 32;
const LEVEL_AT: usize = 40;
const FILL_AT: usize = 48;
const WEIGHT_AT: usize = 56;
const STOPPED_AT: usize = 72;

const _: () = assert!(STOPPED_AT < ENTRY_LEN);
// sha256("account:FillOrders")[..8], as Anchor makes its discriminators.
const _: () = assert!(FILL_ORDERS_DISCRIMINATOR[0] == 54);

/// The full size of a close's orders account for `capacity` orders.
pub const fn orders_size(capacity: u32) -> usize {
    ORDERS_HEADER + capacity as usize * PER_ORDER
}

/// Writes the header of a new orders account.
pub fn write_orders_header(data: &mut [u8], mint: &Pubkey, closed_at: i64, capacity: u32) {
    data[..8].copy_from_slice(&FILL_ORDERS_DISCRIMINATOR);
    data[8..40].copy_from_slice(mint.as_ref());
    data[40..48].copy_from_slice(&closed_at.to_le_bytes());
    data[48..52].copy_from_slice(&capacity.to_le_bytes());
    data[52..56].fill(0);
}

/// Whether `data` is the full-size orders account of this mint's close.
pub fn is_orders_of(data: &[u8], mint: &Pubkey, closed_at: i64, capacity: u32) -> bool {
    data.len() == orders_size(capacity)
        && data[..8] == FILL_ORDERS_DISCRIMINATOR
        && data[8..40] == mint.to_bytes()
        && data[40..48] == closed_at.to_le_bytes()
        && data[48..52] == capacity.to_le_bytes()
}

/// A close's orders, in their account's bytes.
pub struct Orders<'a> {
    data: &'a mut [u8],
    capacity: usize,
}

impl<'a> Orders<'a> {
    /// `data` must be the account's whole bytes (`is_orders_of`).
    pub fn new(data: &'a mut [u8], capacity: u32) -> Self {
        Self {
            data,
            capacity: capacity as usize,
        }
    }

    fn entry_at(i: usize) -> usize {
        ORDERS_HEADER + i * ENTRY_LEN
    }
    fn by_level_at(&self) -> usize {
        ORDERS_HEADER + self.capacity * ENTRY_LEN
    }
    fn by_amount_at(&self) -> usize {
        self.by_level_at() + self.capacity * INDEX_LEN
    }
    fn by_key_at(&self) -> usize {
        self.by_amount_at() + self.capacity * INDEX_LEN
    }

    fn u64_at(&self, at: usize) -> u64 {
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&self.data[at..at + 8]);
        u64::from_le_bytes(bytes)
    }
    fn set_u64(&mut self, at: usize, value: u64) {
        self.data[at..at + 8].copy_from_slice(&value.to_le_bytes());
    }
    fn index(&self, array_at: usize, j: usize) -> usize {
        let at = array_at + j * INDEX_LEN;
        let mut bytes = [0u8; 4];
        bytes.copy_from_slice(&self.data[at..at + INDEX_LEN]);
        u32::from_le_bytes(bytes) as usize
    }

    pub fn key(&self, i: usize) -> &[u8] {
        let at = Self::entry_at(i) + KEY_AT;
        &self.data[at..at + 32]
    }
    pub fn amount(&self, i: usize) -> u64 {
        self.u64_at(Self::entry_at(i) + AMOUNT_AT)
    }
    pub fn level(&self, i: usize) -> u64 {
        self.u64_at(Self::entry_at(i) + LEVEL_AT)
    }
    pub fn fill(&self, i: usize) -> u64 {
        self.u64_at(Self::entry_at(i) + FILL_AT)
    }
    pub fn weight(&self, i: usize) -> u128 {
        let at = Self::entry_at(i) + WEIGHT_AT;
        let mut bytes = [0u8; 16];
        bytes.copy_from_slice(&self.data[at..at + 16]);
        u128::from_le_bytes(bytes)
    }
    pub fn stopped(&self, i: usize) -> bool {
        self.data[Self::entry_at(i) + STOPPED_AT] != 0
    }

    fn by_level(&self, j: usize) -> usize {
        self.index(self.by_level_at(), j)
    }
    fn by_amount(&self, j: usize) -> usize {
        self.index(self.by_amount_at(), j)
    }
    fn by_key(&self, j: usize) -> usize {
        self.index(self.by_key_at(), j)
    }

    /// The entry of the ticket at `key` among the first `count`, if revealed.
    pub fn find(&self, count: usize, key: &Pubkey) -> Option<usize> {
        match self.key_position(count, key) {
            (true, j) => Some(self.by_key(j)),
            (false, _) => None,
        }
    }

    /// Binary search of the address-sorted array: whether `key` is there,
    /// and where it is or would go.
    fn key_position(&self, count: usize, key: &Pubkey) -> (bool, usize) {
        let (mut low, mut high) = (0usize, count);
        while low < high {
            let mid = low + (high - low) / 2;
            match self.key(self.by_key(mid)).cmp(key.as_ref()) {
                core::cmp::Ordering::Less => low = mid + 1,
                core::cmp::Ordering::Greater => high = mid,
                core::cmp::Ordering::Equal => return (true, mid),
            }
        }
        (false, low)
    }

    /// Where a value goes in an array sorted by `value_of`: after every
    /// entry that isn't larger, so equal values keep the order they came in.
    fn upper_bound(&self, count: usize, array_at: usize, value: u64, value_of: fn(&Self, usize) -> u64) -> usize {
        let (mut low, mut high) = (0usize, count);
        while low < high {
            let mid = low + (high - low) / 2;
            if value_of(self, self.index(array_at, mid)) <= value {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        low
    }

    /// Puts `value` at position `at` of the array at `array_at`, which holds
    /// `count` entries, moving the later ones up by one with the memmove
    /// syscall (a few compute units for any length, where a loop would cost
    /// a few per byte).
    fn insert_index(&mut self, array_at: usize, count: usize, at: usize, value: u32) {
        let from = array_at + at * INDEX_LEN;
        let end = array_at + count * INDEX_LEN;
        assert!(end + INDEX_LEN <= self.data.len() && from <= end);
        if end > from {
            // SAFETY: both ranges, [from, end) and [from + 4, end + 4), lie
            // inside `self.data` (asserted above), and `sol_memmove` allows
            // them to overlap.
            unsafe {
                let base = self.data.as_mut_ptr();
                sol_memmove(base.add(from + INDEX_LEN), base.add(from), end - from);
            }
        }
        self.data[from..from + INDEX_LEN].copy_from_slice(&value.to_le_bytes());
    }

    /// Adds the order of the ticket at `key` as entry `count` (the orders
    /// revealed so far), into the three sorted arrays. Returns false, and
    /// changes nothing, for a ticket that is already in: looked for before
    /// the book's capacity, so a batch naming one goes through even once
    /// every order is in (the first review's H073).
    pub fn insert(&mut self, count: usize, key: &Pubkey, amount: u64, level: u64) -> Result<bool> {
        let (found, key_at) = self.key_position(count, key);
        if found {
            return Ok(false);
        }
        require!(count < self.capacity, BenchError::TooManyOrders);
        let entry = Self::entry_at(count);
        self.data[entry..entry + ENTRY_LEN].fill(0);
        self.data[entry + KEY_AT..entry + KEY_AT + 32].copy_from_slice(key.as_ref());
        self.set_u64(entry + AMOUNT_AT, amount);
        self.set_u64(entry + LEVEL_AT, level);
        let index = u32::try_from(count).map_err(|_| error!(BenchError::Overflow))?;
        let level_at = self.upper_bound(count, self.by_level_at(), level, Self::level);
        let amount_at = self.upper_bound(count, self.by_amount_at(), amount, Self::amount);
        self.insert_index(self.by_level_at(), count, level_at, index);
        self.insert_index(self.by_amount_at(), count, amount_at, index);
        self.insert_index(self.by_key_at(), count, key_at, index);
        Ok(true)
    }

    fn stop(&mut self, book: &mut FillBook, i: usize, fill: u64) -> Result<()> {
        let entry = Self::entry_at(i);
        self.set_u64(entry + FILL_AT, fill);
        self.data[entry + WEIGHT_AT..entry + WEIGHT_AT + 16]
            .copy_from_slice(&book.weight_sum.to_le_bytes());
        self.data[entry + STOPPED_AT] = 1;
        book.stopped_total = book
            .stopped_total
            .checked_add(fill)
            .ok_or(BenchError::Overflow)?;
        book.total_weight = book
            .total_weight
            .checked_add(book.weight_sum)
            .ok_or(BenchError::Overflow)?;
        book.active = book.active.checked_sub(1).ok_or(BenchError::Overflow)?;
        Ok(())
    }

    /// Moves the sale to `pool`, every active order's share to `level`: the
    /// stretch's tokens, shared out equally, go onto the running weight.
    fn move_to(book: &mut FillBook, pool: u64, level: u64) -> Result<()> {
        let stretch = tokens_left(book.curve_m, book.pool)
            .checked_sub(tokens_left(book.curve_m, pool))
            .ok_or(BenchError::Overflow)?;
        let share = (u128::from(stretch) << WEIGHT_SCALE_BITS) / u128::from(book.active);
        book.weight_sum = book
            .weight_sum
            .checked_add(share)
            .ok_or(BenchError::Overflow)?;
        book.pool = pool;
        book.level = level;
        Ok(())
    }

    /// The first unstopped entry from position `j` on in the array at
    /// `array_at`; there is one while any order is active.
    fn next_active(&self, array_at: usize, mut j: usize, count: usize) -> Result<usize> {
        while j < count && self.stopped(self.index(array_at, j)) {
            j += 1;
        }
        require!(j < count, BenchError::Overflow);
        Ok(j)
    }

    /// Runs the fill until it ends or `budget` orders have stopped, keeping
    /// where it is in `book`. Returns whether it ended: then
    /// `book.stopped_total` is the sale's total and every entry holds its
    /// fill and weight.
    pub fn run(&mut self, book: &mut FillBook, budget: u32) -> Result<bool> {
        let count = book.count as usize;
        let mut left = budget;
        while book.active > 0 {
            if left == 0 {
                return Ok(false);
            }
            if book.in_group {
                // Every order with the level the sale reached stops at the
                // share it has there.
                let mut j = book.next_by_level as usize;
                while j < count && self.stopped(self.by_level(j)) {
                    j += 1;
                }
                if j < count && self.level(self.by_level(j)) == book.group_level {
                    let i = self.by_level(j);
                    let level = book.level;
                    self.stop(book, i, level)?;
                    j += 1;
                    left -= 1;
                } else {
                    book.in_group = false;
                }
                book.next_by_level = j as u32;
                continue;
            }
            let by_amount_at = self.by_amount_at();
            let by_level_at = self.by_level_at();
            let ja = self.next_active(by_amount_at, book.next_by_amount as usize, count)?;
            let jl = self.next_active(by_level_at, book.next_by_level as usize, count)?;
            book.next_by_amount = ja as u32;
            book.next_by_level = jl as u32;
            let smallest = self.amount(self.by_amount(ja));
            let lowest = self.level(self.by_level(jl));
            let full_at = u128::from(book.stopped_total) + u128::from(book.active) * u128::from(smallest);
            if full_at <= u128::from(lowest) {
                // The smallest active order fills up before the sale reaches
                // the lowest active level. `full_at` is at most a u64 level.
                Self::move_to(book, full_at as u64, smallest)?;
                let i = self.by_amount(ja);
                self.stop(book, i, smallest)?;
                book.next_by_amount = (ja + 1) as u32;
                left -= 1;
            } else {
                // The sale reaches the lowest level first. It never passes an
                // active level, so `lowest >= pool >= stopped_total`.
                let share = (lowest - book.stopped_total) / u64::from(book.active);
                let pool = book
                    .stopped_total
                    .checked_add(share.checked_mul(u64::from(book.active)).ok_or(BenchError::Overflow)?)
                    .ok_or(BenchError::Overflow)?;
                Self::move_to(book, pool, share)?;
                book.in_group = true;
                book.group_level = lowest;
            }
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    //! The vectors come from `app/lib/trusted-sale/fill.ts`
    //! (`scripts/fill-vectors.ts`): the program must give exactly the same.

    use super::*;
    use crate::state::FillPhase;

    fn book(count: u32, curve_m: u64) -> FillBook {
        FillBook {
            mint: Pubkey::default(),
            closed_at: 1,
            capacity: count,
            count,
            phase: FillPhase::Filling,
            curve_m,
            next_by_amount: 0,
            next_by_level: 0,
            active: count,
            in_group: false,
            group_level: 0,
            stopped_total: 0,
            level: 0,
            pool: 0,
            weight_sum: 0,
            total: 0,
            total_weight: 0,
            refunds: 0,
            bump: 0,
            orders_bump: 0,
            reserved: [0u8; 32],
        }
    }

    fn number(value: &serde_json::Value) -> u128 {
        value.as_str().unwrap().parse().unwrap()
    }

    /// A fake ticket address per order, out of address order on purpose.
    fn key_of(i: usize) -> Pubkey {
        let mut bytes = [0u8; 32];
        bytes[0] = (255 - (i % 256)) as u8;
        bytes[1] = (i / 256) as u8;
        bytes[31] = 7;
        Pubkey::new_from_array(bytes)
    }

    #[test]
    fn the_vectors_fill_exactly_as_the_app_does() {
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/fill_vectors.json")).unwrap();
        let floor = number(&vectors["floorSqrtPrice"]);
        let curve_m = fill_curve_m(floor).unwrap();
        let cases = vectors["cases"].as_array().unwrap();
        assert!(cases.len() >= 70);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            assert_eq!(u128::from(curve_m), number(&case["curveM"]), "{name}");
            let orders = case["orders"].as_array().unwrap();
            let count = orders.len() as u32;
            // Once with the whole budget, once one order per call.
            for budget in [u32::MAX, 1] {
                let mut data = vec![0u8; orders_size(count)];
                write_orders_header(&mut data, &Pubkey::default(), 1, count);
                let mut book = book(count, curve_m);
                let mut view = Orders::new(&mut data, count);
                for (i, order) in orders.iter().enumerate() {
                    let amount = number(&order[0]) as u64;
                    let level = number(&order[1]) as u64;
                    assert!(view.insert(i, &key_of(i), amount, level).unwrap());
                }
                let mut calls = 0;
                while !view.run(&mut book, budget).unwrap() {
                    calls += 1;
                    assert!(calls <= 10 * orders.len(), "{name}: the fill doesn't end");
                }
                assert_eq!(u128::from(book.stopped_total), number(&case["total"]), "{name}");
                assert_eq!(book.total_weight, number(&case["totalWeight"]), "{name}");
                let bought = number(&case["tokensBought"]) as u64;
                for i in 0..orders.len() {
                    assert_eq!(view.find(orders.len(), &key_of(i)), Some(i), "{name}");
                    assert_eq!(u128::from(view.fill(i)), number(&case["fills"][i]), "{name}: fill {i}");
                    assert_eq!(view.weight(i), number(&case["weights"][i]), "{name}: weight {i}");
                    let tokens = tokens_of(view.weight(i), bought, book.total_weight).unwrap();
                    assert_eq!(u128::from(tokens), number(&case["tokens"][i]), "{name}: tokens {i}");
                }
                assert_eq!(view.find(orders.len(), &key_of(orders.len() + 1)), None);
            }
        }
    }

    #[test]
    fn the_seal_binds_the_level_the_secret_the_wallet_and_the_token() {
        let mint = Pubkey::new_from_array([3; 32]);
        let wallet = Pubkey::new_from_array([2; 32]);
        let secret = [9u8; 32];
        let seal = seal_of(&mint, &wallet, 40_000_000_000, &secret);
        assert_ne!(seal, seal_of(&mint, &wallet, 40_000_000_001, &secret));
        assert_ne!(seal, seal_of(&mint, &wallet, 40_000_000_000, &[8u8; 32]));
        assert_ne!(seal, seal_of(&mint, &Pubkey::new_from_array([1; 32]), 40_000_000_000, &secret));
        assert_ne!(seal, seal_of(&Pubkey::new_from_array([4; 32]), &wallet, 40_000_000_000, &secret));
        assert_eq!(seal, seal_of(&mint, &wallet, 40_000_000_000, &secret));
    }

    #[test]
    fn a_ticket_goes_in_once_and_never_past_the_capacity() {
        let mut data = vec![0u8; orders_size(2)];
        write_orders_header(&mut data, &Pubkey::default(), 1, 2);
        let mut view = Orders::new(&mut data, 2);
        assert!(view.insert(0, &key_of(0), 5, 9).unwrap());
        assert!(!view.insert(1, &key_of(0), 6, 7).unwrap());
        assert_eq!(view.amount(0), 5);
        assert!(view.insert(1, &key_of(1), 6, 7).unwrap());
        assert!(view.insert(2, &key_of(2), 1, 1).is_err());
        assert!(is_orders_of(&data, &Pubkey::default(), 1, 2));
        assert!(!is_orders_of(&data, &Pubkey::default(), 2, 2));
        assert!(!is_orders_of(&data[..data.len() - 1], &Pubkey::default(), 1, 2));
    }

    #[test]
    fn an_order_without_tokens_to_share_gets_no_tokens() {
        assert_eq!(tokens_of(5, 1_000, 0).unwrap(), 0);
        assert_eq!(tokens_of(1, 10, 3).unwrap(), 3);
        assert_eq!(tokens_of(u128::MAX, u64::MAX, u128::MAX).unwrap(), u64::MAX);
    }
}
