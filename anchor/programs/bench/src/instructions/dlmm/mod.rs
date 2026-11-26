//! Meteora DLMM Pro (`docs/dlmm-pro.md`), the AMM every Bench token's pool
//! is on: everything the program does there, in files of its own.
//!
//! - `cpi.rs`: the calls into DLMM Pro, built from its interface file.
//! - `layout.rs`: where Bench reads DLMM Pro's accounts and what it checks.
//! - `math.rs`: DLMM Pro's price grid, and what the template takes from it.
//! - `settings.rs`: the template every new pool is created with.
//! - `create_pool.rs` and `launch.rs`: the two steps of a launch.
//! - `fees.rs`: the owner's fee claim and Bench's collection.
//! - `withdraw_all.rs`: the pull.
//!
//! What knows nothing of the AMM is outside this folder: the passkey step
//! of a pull (`pull_keys::approve_pull`), the pull's payout (`sol.rs`), the
//! split (`treasury::bench_share`), the fee schedule and its step check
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
pub(crate) use math::market_cap_at;
pub use settings::*;
pub use withdraw_all::*;
