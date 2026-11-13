//! Shared harness for the payout and for the tests that need depositors'
//! token accounts: the instruction, version 1 transactions, and token
//! accounts made the way a depositor or Bench's backend makes them.

use super::launchpad::*;
use super::pulls::TOKEN_ACCOUNT_LEN;
use super::*;
use solana_sdk::message::{v1, VersionedMessage};
use solana_sdk::transaction::VersionedTransaction;

/// The associated token account program.
pub const ATA_PROGRAM: Pubkey = anchor_lang::prelude::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/// A depositor's share: `floor(deposit * bought / total)`.
pub fn share(deposit: u64, bought: u64, total: u64) -> u64 {
    (u128::from(deposit) * u128::from(bought) / u128::from(total)) as u64
}

/// The pair `payout` takes for `depositor`: their ticket and a token account.
pub fn pair(pad: &Launchpad, depositor: &Pubkey, destination: &Pubkey) -> (Pubkey, Pubkey) {
    (ticket_pda(&pad.mint, depositor), *destination)
}

/// `payout` for `pairs` (ticket, destination), both writable.
pub fn payout_ix(pad: &Launchpad, pairs: &[(Pubkey, Pubkey)]) -> Instruction {
    let mut accounts = bench::accounts::Payout {
        global: global_pda(),
        bench_payer: pad.env.payer.pubkey(),
        token_state: token_state_pda(&pad.owner.pubkey()),
        launch_record: pad.addresses().launch_record,
        payout_vault: pad.addresses().payout_vault,
        token_vault: token_vault_pda(&pad.mint),
        token_program: TOKEN_PROGRAM_ID,
    }
    .to_account_metas(None);
    for (ticket, destination) in pairs {
        accounts.push(AccountMeta::new(*ticket, false));
        accounts.push(AccountMeta::new(*destination, false));
    }
    Instruction {
        program_id: PROGRAM_ID,
        accounts,
        data: bench::instruction::Payout {}.data(),
    }
}

/// Sends `ixs` as a version 1 transaction paid and signed by `payer` alone.
pub fn send_v1(pad: &mut Launchpad, payer: &Keypair, ixs: &[Instruction]) -> TxResult {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(1_400_000)
        .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);
    let message =
        v1::Message::try_compile_with_config(&payer.pubkey(), ixs, pad.env.svm.latest_blockhash(), config).unwrap();
    let tx = VersionedTransaction::try_new(VersionedMessage::V1(message), &[payer]).unwrap();
    let result = pad.env.svm.send_transaction(tx);
    pad.env.svm.expire_blockhash();
    result
}

/// A payout of `pairs`, paid by `payer`.
pub fn payout(pad: &mut Launchpad, payer: &Keypair, pairs: &[(Pubkey, Pubkey)]) -> TxResult {
    let ix = payout_ix(pad, pairs);
    send_v1(pad, payer, &[ix])
}

/// A funded wallet that has nothing to do with Bench.
pub fn stranger(pad: &mut Launchpad) -> Keypair {
    let wallet = Keypair::new();
    pad.env.svm.airdrop(&wallet.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    wallet
}

/// Allocates a token-account-sized account owned by the Token program.
pub fn allocate_token_account(pad: &mut Launchpad) -> Keypair {
    let account = Keypair::new();
    let rent = pad.env.rent_exempt(TOKEN_ACCOUNT_LEN);
    let create = Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(pad.env.payer.pubkey(), true),
            AccountMeta::new(account.pubkey(), true),
        ],
        data: [
            0u32.to_le_bytes().as_slice(),
            &rent.to_le_bytes(),
            &(TOKEN_ACCOUNT_LEN as u64).to_le_bytes(),
            TOKEN_PROGRAM_ID.as_ref(),
        ]
        .concat(),
    };
    ok(pad.env.send(&[create], &[&account]));
    account
}

/// A new token account of `mint` that belongs to `owner` (not the associated one).
pub fn token_account_of(pad: &mut Launchpad, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
    let account = allocate_token_account(pad);
    // SPL Token's InitializeAccount3: tag 18, then the owner.
    let initialize = Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![AccountMeta::new(account.pubkey(), false), AccountMeta::new_readonly(*mint, false)],
        data: [[18u8].as_slice(), owner.as_ref()].concat(),
    };
    ok(pad.env.send(&[initialize], &[]));
    account.pubkey()
}

/// A new token account of this launchpad's token for `owner`.
pub fn token_account(pad: &mut Launchpad, owner: &Pubkey) -> Pubkey {
    let mint = pad.mint;
    token_account_of(pad, &mint, owner)
}

/// `owner`'s associated token account of `mint`, created (if it isn't yet)
/// as Bench's backend does: the only account `payout` pays into (step 10,
/// part 6).
pub fn associated_account_of(pad: &mut Launchpad, mint: &Pubkey, owner: &Pubkey) -> Pubkey {
    let payer = pad.env.payer.pubkey();
    ok(pad.env.send(&[create_associated_ix(&payer, owner, mint)], &[]));
    associated(owner, mint)
}

/// `owner`'s associated token account of this launchpad's token.
pub fn associated_account(pad: &mut Launchpad, owner: &Pubkey) -> Pubkey {
    let mint = pad.mint;
    associated_account_of(pad, &mint, owner)
}

/// Each wallet's associated token account, and the pairs `payout` takes for
/// them.
pub fn pairs_for(pad: &mut Launchpad, wallets: &[Keypair]) -> (Vec<Pubkey>, Vec<(Pubkey, Pubkey)>) {
    let accounts: Vec<Pubkey> = wallets.iter().map(|wallet| associated_account(pad, &wallet.pubkey())).collect();
    let pairs = wallets
        .iter()
        .zip(&accounts)
        .map(|(wallet, account)| pair(pad, &wallet.pubkey(), account))
        .collect();
    (accounts, pairs)
}

/// `owner`'s associated token account for `mint`.
pub fn associated(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN_PROGRAM_ID.as_ref(), mint.as_ref()], &ATA_PROGRAM).0
}

/// The associated token account program's `CreateIdempotent`, as Bench's
/// backend adds one per depositor in front of the payout.
pub fn create_associated_ix(payer: &Pubkey, owner: &Pubkey, mint: &Pubkey) -> Instruction {
    Instruction {
        program_id: ATA_PROGRAM,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(associated(owner, mint), false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
            AccountMeta::new_readonly(TOKEN_PROGRAM_ID, false),
        ],
        data: vec![1],
    }
}
