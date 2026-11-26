//! The instructions, one file per group: each holds the instructions' bodies
//! and their accounts. The entry points, with each instruction's rules, are in
//! `lib.rs`.
//!
//! A body is called `handle_<instruction>`. It can't carry the instruction's
//! own name: `#[program]` re-exports the entry points at the crate root, where
//! everything here is re-exported too, and the clash is a warning that crashes
//! the SBF compiler.

mod close_sale;
mod create_token;
mod dlmm;
mod fill;
mod global;
mod payout;
mod pull_keys;
mod settings;
mod sol;
mod treasury;
mod trusted_sale;

pub use close_sale::*;
pub use create_token::*;
pub use dlmm::*;
pub(crate) use dlmm::market_cap_at;
pub use fill::*;
pub use global::*;
pub use payout::*;
pub use pull_keys::*;
pub use settings::*;
pub use treasury::*;
pub use trusted_sale::*;
