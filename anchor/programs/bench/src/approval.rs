//! Deposit approvals (`docs/creator-withdrawal-model.md`, Connections;
//! `docs/connections-and-approvals.md`, Approval flow).
//!
//! Bench's backend lets one connection deposit into one token's trusted sale
//! by signing, with the approval key (`Global.approval_signer`), the 153-byte
//! message `"bench-approval-v2" ‖ program id ‖ wallet ‖ mint ‖ expires_at ‖
//! seal` (`expires_at` as an i64, little-endian; the seal of the order's trust
//! level, `fill::seal_of`, step 15). Bench signs a seal only once it holds the
//! level and the secret it was made from, so it can always reveal the order
//! at the close. The signature reaches the program
//! as an Ed25519 precompile instruction placed directly before
//! `presale_deposit`. The precompile verifies the signature; the program reads
//! that instruction through the Instructions sysvar and checks that it
//! verified exactly one signature whose signature, public key and message all
//! sit inside it, so the bytes checked here are exactly the ones verified.
//!
//! Key approvals (`docs/connections-and-approvals.md`, Wallet authority,
//! item 2; the audit's findings H003 and H002, 2026-11-26). The same key
//! approves an owner's first pull key and a replacement of their keys, and
//! Bench's backend does so only for one of the member's sign-in passkeys, so
//! a wallet signature alone can't give anyone a pull key. The 126-byte
//! message is `"bench-keyapproval-v1" ‖ program id ‖ owner ‖ key ‖ step ‖
//! expires_at` (the key compressed, 33 bytes; the step one byte,
//! `KEY_APPROVAL_FIRST_KEY` or `KEY_APPROVAL_REPLACEMENT`; `expires_at` an
//! i64, little-endian). It reaches the program the same way, as an Ed25519
//! instruction directly before the new key's proof.

use anchor_lang::prelude::*;
use solana_instructions_sysvar as instructions_sysvar;

use crate::error::BenchError;
use crate::precompile::own_signature;
use crate::{
    APPROVAL_DOMAIN, APPROVAL_MESSAGE_LEN, KEY_APPROVAL_DOMAIN, KEY_APPROVAL_MESSAGE_LEN,
    MAX_DEPOSIT_APPROVAL_LIFETIME, MAX_KEY_APPROVAL_LIFETIME, PASSKEY_LEN,
};

/// Solana's Ed25519 signature-verification precompile.
pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

const SIGNATURE_LEN: usize = 64;
const PUBLIC_KEY_LEN: usize = 32;
/// Where each part sits in the message.
const PROGRAM_AT: usize = APPROVAL_DOMAIN.len();
const WALLET_AT: usize = PROGRAM_AT + 32;
const MINT_AT: usize = WALLET_AT + 32;
const EXPIRY_AT: usize = MINT_AT + 32;
const SEAL_AT: usize = EXPIRY_AT + 8;

const _: () = assert!(SEAL_AT + 32 == APPROVAL_MESSAGE_LEN);

/// Where each part of a key approval sits.
const KEY_PROGRAM_AT: usize = KEY_APPROVAL_DOMAIN.len();
const KEY_OWNER_AT: usize = KEY_PROGRAM_AT + 32;
const KEY_AT: usize = KEY_OWNER_AT + 32;
const KEY_STEP_AT: usize = KEY_AT + PASSKEY_LEN;
const KEY_EXPIRY_AT: usize = KEY_STEP_AT + 1;

const _: () = assert!(KEY_EXPIRY_AT + 8 == KEY_APPROVAL_MESSAGE_LEN);

/// The message Bench's backend signs to let `wallet` deposit into `mint`'s
/// trusted sale until `expires_at`, with the order sealed as `seal`.
pub fn approval_message(
    program_id: &Pubkey,
    wallet: &Pubkey,
    mint: &Pubkey,
    expires_at: i64,
    seal: &[u8; 32],
) -> [u8; APPROVAL_MESSAGE_LEN] {
    let mut message = [0u8; APPROVAL_MESSAGE_LEN];
    message[..PROGRAM_AT].copy_from_slice(APPROVAL_DOMAIN);
    message[PROGRAM_AT..WALLET_AT].copy_from_slice(program_id.as_ref());
    message[WALLET_AT..MINT_AT].copy_from_slice(wallet.as_ref());
    message[MINT_AT..EXPIRY_AT].copy_from_slice(mint.as_ref());
    message[EXPIRY_AT..SEAL_AT].copy_from_slice(&expires_at.to_le_bytes());
    message[SEAL_AT..].copy_from_slice(seal);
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
    own_ed25519_signature(&ix.data)
}

/// The signing key and the message of an Ed25519 instruction's data, which
/// must verify exactly one signature, all inside it.
fn own_ed25519_signature(data: &[u8]) -> Result<(Pubkey, Vec<u8>)> {
    let signature = own_signature(data, SIGNATURE_LEN, PUBLIC_KEY_LEN)
        .ok_or_else(|| error!(BenchError::BadApprovalSignature))?;
    let mut key = [0u8; PUBLIC_KEY_LEN];
    key.copy_from_slice(&data[signature.key_offset..signature.key_offset + PUBLIC_KEY_LEN]);
    let message = &data[signature.message_offset..signature.message_offset + signature.message_len];
    Ok((Pubkey::new_from_array(key), message.to_vec()))
}

/// The message Bench's backend signs to approve `key` as `owner`'s pull key
/// for `step` (`KEY_APPROVAL_FIRST_KEY` or `KEY_APPROVAL_REPLACEMENT`) until
/// `expires_at`.
pub fn key_approval_message(
    program_id: &Pubkey,
    owner: &Pubkey,
    key: &[u8; PASSKEY_LEN],
    step: u8,
    expires_at: i64,
) -> [u8; KEY_APPROVAL_MESSAGE_LEN] {
    let mut message = [0u8; KEY_APPROVAL_MESSAGE_LEN];
    message[..KEY_PROGRAM_AT].copy_from_slice(KEY_APPROVAL_DOMAIN);
    message[KEY_PROGRAM_AT..KEY_OWNER_AT].copy_from_slice(program_id.as_ref());
    message[KEY_OWNER_AT..KEY_AT].copy_from_slice(owner.as_ref());
    message[KEY_AT..KEY_STEP_AT].copy_from_slice(key);
    message[KEY_STEP_AT] = step;
    message[KEY_EXPIRY_AT..].copy_from_slice(&expires_at.to_le_bytes());
    message
}

/// Bench's approval of a key, `back` instructions before the current one:
/// an Ed25519 instruction that verifies exactly one signature, all inside it.
/// Returns the signing key and the signed message.
pub fn key_approval_signature_before(
    instructions: &AccountInfo,
    back: usize,
) -> Result<(Pubkey, Vec<u8>)> {
    let current = instructions_sysvar::load_current_index_checked(instructions)? as usize;
    require!(current >= back, BenchError::MissingKeyApproval);
    let ix = instructions_sysvar::load_instruction_at_checked(current - back, instructions)?;
    require!(
        ix.program_id.to_bytes() == ED25519_PROGRAM_ID.to_bytes(),
        BenchError::MissingKeyApproval
    );
    own_ed25519_signature(&ix.data)
}

/// Checks that `message` is Bench's approval of `key` as `owner`'s pull key
/// for `step`, for this program, and returns its expiry.
pub fn check_key_approval_message(
    message: &[u8],
    owner: &Pubkey,
    key: &[u8; PASSKEY_LEN],
    step: u8,
) -> Result<i64> {
    require!(
        message.len() == KEY_APPROVAL_MESSAGE_LEN
            && &message[..KEY_PROGRAM_AT] == KEY_APPROVAL_DOMAIN
            && message[KEY_PROGRAM_AT..KEY_OWNER_AT] == crate::ID.to_bytes()
            && message[KEY_STEP_AT] == step,
        BenchError::BadKeyApproval
    );
    require!(
        message[KEY_OWNER_AT..KEY_AT] == owner.to_bytes(),
        BenchError::ApprovalNotForThisWallet
    );
    require!(
        message[KEY_AT..KEY_STEP_AT] == key[..],
        BenchError::ApprovalNotForThisKey
    );
    let mut expiry = [0u8; 8];
    expiry.copy_from_slice(&message[KEY_EXPIRY_AT..]);
    Ok(i64::from_le_bytes(expiry))
}

/// The key approval is current and short-lived: valid now, and for at most
/// `MAX_KEY_APPROVAL_LIFETIME` seconds from now.
pub fn check_key_approval_expiry(expires_at: i64, now: i64) -> Result<()> {
    require!(expires_at >= now, BenchError::KeyApprovalExpired);
    require!(
        expires_at <= now.saturating_add(MAX_KEY_APPROVAL_LIFETIME),
        BenchError::KeyApprovalTooLong
    );
    Ok(())
}

/// Checks that `message` is a Bench deposit approval for this program,
/// `wallet` and `mint`, and returns its expiry and the order's seal.
pub fn check_approval_message(
    message: &[u8],
    wallet: &Pubkey,
    mint: &Pubkey,
) -> Result<(i64, [u8; 32])> {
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
    expiry.copy_from_slice(&message[EXPIRY_AT..SEAL_AT]);
    let mut seal = [0u8; 32];
    seal.copy_from_slice(&message[SEAL_AT..]);
    Ok((i64::from_le_bytes(expiry), seal))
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
        let m = approval_message(&program, &wallet, &mint, -2, &[4; 32]);
        assert_eq!(m.len(), 153);
        assert_eq!(&m[..17], b"bench-approval-v2");
        assert_eq!(&m[17..49], &[1; 32]);
        assert_eq!(&m[49..81], &[2; 32]);
        assert_eq!(&m[81..113], &[3; 32]);
        assert_eq!(&m[113..121], &(-2i64).to_le_bytes());
        assert_eq!(&m[121..], &[4; 32]);
    }

    #[test]
    fn message_checks() {
        let wallet = Pubkey::new_from_array([2; 32]);
        let mint = Pubkey::new_from_array([3; 32]);
        let m = approval_message(&crate::ID, &wallet, &mint, 1_800_000_600, &[5; 32]);
        assert_eq!(
            check_approval_message(&m, &wallet, &mint).unwrap(),
            (1_800_000_600, [5; 32])
        );
        assert!(check_approval_message(&m[..152], &wallet, &mint).is_err());
        assert!(check_approval_message(&[m.as_slice(), &[0]].concat(), &wallet, &mint).is_err());
        let other = Pubkey::new_from_array([9; 32]);
        assert!(check_approval_message(&m, &other, &mint).is_err());
        assert!(check_approval_message(&m, &wallet, &other).is_err());
        let foreign = approval_message(&other, &wallet, &mint, 1_800_000_600, &[5; 32]);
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

    #[test]
    fn key_approval_layout() {
        let program = Pubkey::new_from_array([1; 32]);
        let owner = Pubkey::new_from_array([2; 32]);
        let m = key_approval_message(&program, &owner, &[3; 33], 2, -2);
        assert_eq!(m.len(), 126);
        assert_eq!(&m[..20], b"bench-keyapproval-v1");
        assert_eq!(&m[20..52], &[1; 32]);
        assert_eq!(&m[52..84], &[2; 32]);
        assert_eq!(&m[84..117], &[3; 33]);
        assert_eq!(m[117], 2);
        assert_eq!(&m[118..], &(-2i64).to_le_bytes());
    }

    #[test]
    fn key_approval_checks() {
        use crate::{KEY_APPROVAL_FIRST_KEY, KEY_APPROVAL_REPLACEMENT};
        let owner = Pubkey::new_from_array([2; 32]);
        let key = [3u8; 33];
        let m = key_approval_message(&crate::ID, &owner, &key, KEY_APPROVAL_FIRST_KEY, 1_800_000_240);
        assert_eq!(
            check_key_approval_message(&m, &owner, &key, KEY_APPROVAL_FIRST_KEY).unwrap(),
            1_800_000_240
        );
        // Another step, owner, key or program; cut short or one byte longer.
        assert!(check_key_approval_message(&m, &owner, &key, KEY_APPROVAL_REPLACEMENT).is_err());
        let other = Pubkey::new_from_array([9; 32]);
        assert!(check_key_approval_message(&m, &other, &key, KEY_APPROVAL_FIRST_KEY).is_err());
        assert!(check_key_approval_message(&m, &owner, &[4; 33], KEY_APPROVAL_FIRST_KEY).is_err());
        let foreign = key_approval_message(&other, &owner, &key, KEY_APPROVAL_FIRST_KEY, 1_800_000_240);
        assert!(check_key_approval_message(&foreign, &owner, &key, KEY_APPROVAL_FIRST_KEY).is_err());
        assert!(check_key_approval_message(&m[..125], &owner, &key, KEY_APPROVAL_FIRST_KEY).is_err());
        let longer = [m.as_slice(), &[0]].concat();
        assert!(check_key_approval_message(&longer, &owner, &key, KEY_APPROVAL_FIRST_KEY).is_err());
        let mut domain = m;
        domain[0] ^= 1;
        assert!(check_key_approval_message(&domain, &owner, &key, KEY_APPROVAL_FIRST_KEY).is_err());
        // A deposit approval is never a key approval, whatever it names.
        let deposit = approval_message(&crate::ID, &owner, &other, 1_800_000_240, &[5; 32]);
        assert!(check_key_approval_message(&deposit, &owner, &key, KEY_APPROVAL_FIRST_KEY).is_err());
    }

    #[test]
    fn key_approval_expiry_window() {
        let now = 1_800_000_000;
        assert!(check_key_approval_expiry(now, now).is_ok());
        assert!(check_key_approval_expiry(now + 300, now).is_ok());
        assert!(check_key_approval_expiry(now - 1, now).is_err());
        assert!(check_key_approval_expiry(now + 301, now).is_err());
    }
}
