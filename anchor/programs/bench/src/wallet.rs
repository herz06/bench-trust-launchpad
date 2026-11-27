//! What Bench pays SOL to (`docs/creator-withdrawal-model.md`, Known limits;
//! the audit's finding S003, 2026-11-26).

use anchor_lang::prelude::*;
use anchor_lang::system_program;

/// A plain wallet: an account of the System Program without data, as an
/// owner's wallet is when their token is created (`create_token` checks it
/// the same way). A wallet's key can sign its account over to another
/// program (`Assign`), give it data (`Allocate`), or make it a nonce
/// account; whoever controls that program, or the nonce's authority, could
/// then take what Bench pays into it, with no signature of the wallet's. So
/// Bench pays SOL only into a plain wallet; otherwise the SOL waits where it
/// is, or the payment is refused.
pub fn is_plain_wallet(account: &AccountInfo) -> bool {
    *account.owner == system_program::ID && account.data_is_empty()
}
