//! Meteora DLMM Pro, beside DAMM v2 (`docs/dlmm-pro.md`): everything Bench
//! does there, in files of its own, so that either AMM can be taken out of
//! the program by removing its files.
//!
//! - `cpi.rs`: the calls into DLMM Pro, built from its interface file.
//! - `layout.rs`: where Bench reads DLMM Pro's accounts and what it checks.
//! - `math.rs`: DLMM Pro's price grid, and what the template takes from it.
//! - `settings.rs`: the DLMM Pro template, and the
//!   switch that says which AMM new launches go to.
//! - `create_pool.rs` and `launch.rs`: the two steps of a launch.
//! - `fees.rs`: the owner's fee claim and Bench's collection.
//! - `withdraw_all.rs`: the pull.
//!
//! Shared with DAMM v2, outside either AMM's files: the passkey step of a
//! pull (`pull_keys::approve_pull`), the pull's payout (`sol.rs`), the split
//! (`treasury::bench_share`), the fee schedule and its step check
//! (`fee_schedule.rs`), payouts, the trusted sale and the close.

mod cpi;
mod create_pool;
mod fees;
mod launch;
mod layout;
mod math;
mod settings;
mod withdraw_all;

pub use create_pool::*;
pub use fees::*;
pub use launch::*;
pub use layout::{BENCH_POOL_LEN, DLMM_EVENT_AUTHORITY, DLMM_POOL_AUTHORITY, MEMO_PROGRAM};
pub use settings::*;
pub use withdraw_all::*;
