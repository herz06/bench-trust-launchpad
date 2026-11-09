//! Deposit approvals (`docs/creator-withdrawal-model.md`, Connections;
//! `docs/connections-and-approvals.md`, Approval flow).
//!
//! Bench's backend lets one connection deposit into one token's trusted sale
//! by signing, with the approval key (`Global.approval_signer`), the 121-byte
//! message `"bench-approval-v1" ‖ program id ‖ wallet ‖ mint ‖ expires_at`
//! (`expires_at` as an i64, little-endian). The signature reaches the program
//! as an Ed25519 precompile instruction placed directly before
//! `presale_deposit`. The precompile verifies the signature; the program reads
//! that instruction through the Instructions sysvar and checks that it
//! verified exactly one signature whose signature, public key and message all
//! sit inside it, so the bytes checked here are exactly the ones verified.

use anchor_lang::prelude::*;
use solana_instructions_sysvar as instructions_sysvar;

use crate::error::BenchError;
use crate::{APPROVAL_DOMAIN, APPROVAL_MESSAGE_LEN, MAX_DEPOSIT_APPROVAL_LIFETIME};

/// Solana's Ed25519 signature-verification precompile.
pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

/// An offsets field naming the precompile instruction itself.
const THIS_INSTRUCTION: usize = 0xFFFF;
const SIGNATURE_LEN: usize = 64;
const PUBLIC_KEY_LEN: usize = 32;
/// Where each part sits in the message.
const PROGRAM_AT: usize = APPROVAL_DOMAIN.len();
const WALLET_AT: usize = PROGRAM_AT + 32;
const MINT_AT: usize = WALLET_AT + 32;
const EXPIRY_AT: usize = MINT_AT + 32;

const _: () = assert!(EXPIRY_AT + 8 == APPROVAL_MESSAGE_LEN);

/// The message Bench's backend signs to let `wallet` deposit into `mint`'s
/// trusted sale until `expires_at`.
pub fn approval_message(
    program_id: &Pubkey,
    wallet: &Pubkey,
    mint: &Pubkey,
    expires_at: i64,
) -> [u8; APPROVAL_MESSAGE_LEN] {
    let mut message = [0u8; APPROVAL_MESSAGE_LEN];
    message[..PROGRAM_AT].copy_from_slice(APPROVAL_DOMAIN);
    message[PROGRAM_AT..WALLET_AT].copy_from_slice(program_id.as_ref());
    message[WALLET_AT..MINT_AT].copy_from_slice(wallet.as_ref());
    message[MINT_AT..EXPIRY_AT].copy_from_slice(mint.as_ref());
    message[EXPIRY_AT..].copy_from_slice(&expires_at.to_le_bytes());
    message
}

/// The Ed25519 signature directly before the current instruction: the
/// signing key and the signed message.
pub fn approval_signature_before(instructions: &AccountInfo) -> Result<(Pubkey, Vec<u8>)> {
    let current = instructions_sysvar::load_current_index_checked(instructions)? as usize;
    require!(current >= 1, BenchError::MissingApproval);
    load_approval_signature(instructions, current - 1)
}

/// Reads the Ed25519 instruction at `index`. It must verify exactly one
/// signature whose signature, public key and message all sit inside that
/// instruction (offsets' instruction index 0xFFFF), so the bytes returned here
/// are exactly the ones the precompile verified.
pub fn load_approval_signature(
    instructions: &AccountInfo,
    index: usize,
) -> Result<(Pubkey, Vec<u8>)> {
    let ix = instructions_sysvar::load_instruction_at_checked(index, instructions)?;
    require!(
        ix.program_id.to_bytes() == ED25519_PROGRAM_ID.to_bytes(),
        BenchError::MissingApproval
    );
    let data = &ix.data;
    // Header: num_signatures (1), padding (1), then one 14-byte offsets struct.
    require!(data.len() >= 16 && data[0] == 1, BenchError::BadApprovalSignature);
    let field = |at: usize| usize::from(u16::from_le_bytes([data[at], data[at + 1]]));
    let (sig_offset, sig_ix) = (field(2), field(4));
    let (key_offset, key_ix) = (field(6), field(8));
    let (msg_offset, msg_len, msg_ix) = (field(10), field(12), field(14));
    require!(
        sig_ix == THIS_INSTRUCTION && key_ix == THIS_INSTRUCTION && msg_ix == THIS_INSTRUCTION,
        BenchError::BadApprovalSignature
    );
    let fits = |offset: usize, len: usize| offset.checked_add(len).is_some_and(|end| end <= data.len());
    require!(
        fits(sig_offset, SIGNATURE_LEN) && fits(key_offset, PUBLIC_KEY_LEN) && fits(msg_offset, msg_len),
        BenchError::BadApprovalSignature
    );
    let mut key = [0u8; PUBLIC_KEY_LEN];
    key.copy_from_slice(&data[key_offset..key_offset + PUBLIC_KEY_LEN]);
    Ok((Pubkey::new_from_array(key), data[msg_offset..msg_offset + msg_len].to_vec()))
}

/// Checks that `message` is a Bench deposit approval for this program,
/// `wallet` and `mint`, and returns its expiry.
pub fn check_approval_message(message: &[u8], wallet: &Pubkey, mint: &Pubkey) -> Result<i64> {
    require!(
        message.len() == APPROVAL_MESSAGE_LEN
            && &message[..PROGRAM_AT] == APPROVAL_DOMAIN
            && message[PROGRAM_AT..WALLET_AT] == crate::ID.to_bytes(),
        BenchError::BadApprovalMessage
    );
    require!(
        message[WALLET_AT..MINT_AT] == wallet.to_bytes(),
        BenchError::ApprovalNotForThisWallet
    );
    require!(
        message[MINT_AT..EXPIRY_AT] == mint.to_bytes(),
        BenchError::ApprovalNotForThisToken
    );
    let mut expiry = [0u8; 8];
    expiry.copy_from_slice(&message[EXPIRY_AT..]);
    Ok(i64::from_le_bytes(expiry))
}

/// The approval is current and short-lived: valid now, and for at most
/// `MAX_DEPOSIT_APPROVAL_LIFETIME` seconds from now.
pub fn check_deposit_approval_expiry(expires_at: i64, now: i64) -> Result<()> {
    require!(expires_at >= now, BenchError::DepositApprovalExpired);
    require!(
        expires_at <= now.saturating_add(MAX_DEPOSIT_APPROVAL_LIFETIME),
        BenchError::DepositApprovalTooLong
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_layout() {
        let program = Pubkey::new_from_array([1; 32]);
        let wallet = Pubkey::new_from_array([2; 32]);
        let mint = Pubkey::new_from_array([3; 32]);
        let m = approval_message(&program, &wallet, &mint, -2);
        assert_eq!(m.len(), 121);
        assert_eq!(&m[..17], b"bench-approval-v1");
        assert_eq!(&m[17..49], &[1; 32]);
        assert_eq!(&m[49..81], &[2; 32]);
        assert_eq!(&m[81..113], &[3; 32]);
        assert_eq!(&m[113..], &(-2i64).to_le_bytes());
    }

    #[test]
    fn message_checks() {
        let wallet = Pubkey::new_from_array([2; 32]);
        let mint = Pubkey::new_from_array([3; 32]);
        let m = approval_message(&crate::ID, &wallet, &mint, 1_800_000_600);
        assert_eq!(check_approval_message(&m, &wallet, &mint).unwrap(), 1_800_000_600);
        assert!(check_approval_message(&m[..120], &wallet, &mint).is_err());
        assert!(check_approval_message(&[m.as_slice(), &[0]].concat(), &wallet, &mint).is_err());
        let other = Pubkey::new_from_array([9; 32]);
        assert!(check_approval_message(&m, &other, &mint).is_err());
        assert!(check_approval_message(&m, &wallet, &other).is_err());
        let foreign = approval_message(&other, &wallet, &mint, 1_800_000_600);
        assert!(check_approval_message(&foreign, &wallet, &mint).is_err());
        let mut domain = m;
        domain[0] ^= 1;
        assert!(check_approval_message(&domain, &wallet, &mint).is_err());
    }

    #[test]
    fn expiry_window() {
        let now = 1_800_000_000;
        assert!(check_deposit_approval_expiry(now, now).is_ok());
        assert!(check_deposit_approval_expiry(now + 900, now).is_ok());
        assert!(check_deposit_approval_expiry(now - 1, now).is_err());
        assert!(check_deposit_approval_expiry(now + 901, now).is_err());
    }
}
