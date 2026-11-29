//! Token creation: only Bench's payer can create a token, one per wallet and
//! one per number. The token is fixed from the start (the supply minted once,
//! the mint authority revoked, the metadata unchangeable), and nothing anyone
//! sends beforehand can block it (`docs/creator-withdrawal-model.md`, Token
//! creation).

mod common;

use anchor_lang::{AccountDeserialize, Discriminator, Event};
use anchor_spl::metadata::mpl_token_metadata::accounts::Metadata;
use anchor_spl::metadata::mpl_token_metadata::types::{Key, TokenStandard};
use anchor_spl::token::{Mint, TokenAccount};
use bench::{BenchError, BenchPayerProposed, BenchPayerSet, Global, SalePhase, TokenCreated};
use common::*;
use solana_sdk::{
    account::Account,
    hash::Hash,
    instruction::Instruction,
    message::v1,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::Transaction,
};

const ACCOUNTS: [&str; 5] = ["token_state", "token_number", "token_vault", "sale_vault", "metadata"];

// ------------------------------------------------------------------ helpers

/// Everything one token's creation should leave on-chain, checked field by field.
struct Expected<'a> {
    owner: &'a Pubkey,
    mint: &'a Pubkey,
    number: u32,
    uri: &'a str,
    /// The sale vault's lamports afterwards (rent-exempt minimum unless someone sent more).
    sale_vault_lamports: u64,
}

fn verify_token(env: &Env, want: &Expected) {
    let state_address = token_state_pda(want.owner);

    // The token state: one per wallet, fixed offsets.
    let raw = env.svm.get_account(&state_address).expect("token state");
    assert_eq!(raw.owner, PROGRAM_ID);
    assert_eq!(raw.data.len(), 152);
    assert_eq!(&raw.data[8..40], want.owner.as_ref());
    assert_eq!(&raw.data[bench::TokenState::MINT_OFFSET..72], want.mint.as_ref());
    assert_eq!(&raw.data[72..76], &want.number.to_le_bytes());
    let state = env.token_state(want.owner).unwrap();
    assert_eq!(state.owner, *want.owner);
    assert_eq!(state.mint, *want.mint);
    assert_eq!(state.number, want.number);
    assert_eq!(state.phase, SalePhase::Open);
    assert_eq!(state.created_at, env.now());
    let bump = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &PROGRAM_ID).1;
    assert_eq!(state.bump, bump(&[b"token_state", want.owner.as_ref()]));
    assert_eq!(state.token_vault_bump, bump(&[b"token_vault", want.mint.as_ref()]));
    assert_eq!(state.sale_vault_bump, bump(&[b"sale_vault", want.mint.as_ref()]));
    // The trusted sale opens empty.
    assert_eq!(state.presale_total, 0);
    assert_eq!(state.depositors, 0);
    assert_eq!(state.closed_at, 0);
    assert_eq!(state.reserved, [0u8; 36]);

    // One token per number.
    let raw = env.svm.get_account(&token_number_pda(want.number)).expect("token number");
    assert_eq!(raw.owner, PROGRAM_ID);
    assert_eq!(raw.data.len(), 41);
    let number = env.token_number(want.number).unwrap();
    assert_eq!(number.mint, *want.mint);
    assert_eq!(number.bump, bump(&[b"token_number", &want.number.to_le_bytes()]));

    // The mint: classic SPL Token, 6 decimals, the full supply, no authorities left.
    let raw = env.svm.get_account(want.mint).expect("mint");
    assert_eq!(raw.owner, TOKEN_PROGRAM_ID);
    assert_eq!(raw.data.len(), 82);
    let mint = Mint::try_deserialize(&mut raw.data.as_slice()).unwrap();
    assert!(mint.is_initialized);
    assert_eq!(mint.decimals, 6);
    assert_eq!(mint.supply, SUPPLY);
    assert!(mint.mint_authority.is_none(), "mint authority left: {:?}", mint.mint_authority);
    assert!(mint.freeze_authority.is_none(), "freeze authority: {:?}", mint.freeze_authority);

    // The vault holds all of it, for the token state.
    let raw = env.svm.get_account(&token_vault_pda(want.mint)).expect("token vault");
    assert_eq!(raw.owner, TOKEN_PROGRAM_ID);
    assert_eq!(raw.data.len(), 165);
    let vault = TokenAccount::try_deserialize(&mut raw.data.as_slice()).unwrap();
    assert_eq!(vault.mint, *want.mint);
    assert_eq!(vault.owner, state_address);
    assert_eq!(vault.amount, SUPPLY);
    assert!(vault.delegate.is_none());
    assert!(vault.close_authority.is_none());
    assert!(vault.is_native.is_none());
    assert!(!vault.is_frozen());

    // The trusted sale's SOL vault: a System Program account without data.
    let raw = env.svm.get_account(&sale_vault_pda(want.mint)).expect("sale vault");
    assert_eq!(raw.owner, SYSTEM_PROGRAM_ID);
    assert!(raw.data.is_empty());
    assert_eq!(raw.lamports, want.sale_vault_lamports);

    // The metadata: built by the program, unchangeable, no person anywhere in it.
    let raw = env.svm.get_account(&metadata_pda(want.mint)).expect("metadata");
    assert_eq!(raw.owner, MPL_ID);
    let metadata = Metadata::from_bytes(&raw.data).unwrap();
    assert_eq!(metadata.key, Key::MetadataV1);
    assert_eq!(metadata.mint, *want.mint);
    assert_eq!(metadata.update_authority, state_address);
    assert_eq!(metadata.name.trim_end_matches('\0'), format!("TT {}", want.number));
    assert_eq!(metadata.symbol.trim_end_matches('\0'), format!("TT{}", want.number));
    assert_eq!(metadata.uri.trim_end_matches('\0'), want.uri);
    assert_eq!(metadata.seller_fee_basis_points, 0);
    assert_eq!(metadata.creators, None);
    assert!(!metadata.primary_sale_happened);
    assert!(!metadata.is_mutable);
    assert_eq!(metadata.token_standard, Some(TokenStandard::Fungible));
    assert_eq!(metadata.collection, None);
    assert_eq!(metadata.uses, None);
    assert_eq!(metadata.collection_details, None);
    assert_eq!(metadata.programmable_config, None);
}

/// Size of `ix` as a v1 transaction paid by `payer`, with the compute-unit and
/// loaded-data limits the sender sets: the version byte, the message, and one
/// signature per signer.
fn v1_size(payer: &Pubkey, ix: &Instruction) -> usize {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(200_000)
        .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);
    let message =
        v1::Message::try_compile_with_config(payer, std::slice::from_ref(ix), Hash::default(), config).unwrap();
    1 + message.size() + 64 * usize::from(message.header.num_required_signatures)
}

/// Standard base64 with padding, as the runtime logs event data.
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

#[track_caller]
fn emitted(logs: &[String], event: &impl Event) {
    let line = format!("Program data: {}", base64(&event.data()));
    assert!(logs.contains(&line), "event missing; logs:\n{}", logs.join("\n"));
}

/// A transaction whose fee payer is `payer` instead of Bench's payer.
fn send_paid_by(env: &mut Env, payer: &Keypair, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend_from_slice(signers);
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &all, env.svm.latest_blockhash());
    let result = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    result
}

fn funded(env: &mut Env) -> Keypair {
    let keypair = Keypair::new();
    env.svm.airdrop(&keypair.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    keypair
}

/// `create_token` for `owner`, `number` and a fresh mint, from Bench's payer.
fn creation(env: &Env, owner: &Pubkey, number: u32) -> (Keypair, Instruction) {
    let mint = grind_mint();
    let ix = create_token_ix(&env.payer.pubkey(), owner, &mint.pubkey(), number, &arweave_uri(number));
    (mint, ix)
}

// ------------------------------------------------------------------ the happy path

#[test]
fn creates_the_token_and_opens_the_trusted_sale() {
    let mut env = Env::tokens();
    // A member's wallet: a key on the curve, never funded, so it doesn't even
    // exist on-chain.
    let owner = Keypair::new().pubkey();
    assert!(owner.is_on_curve());
    assert!(env.svm.get_account(&owner).is_none_or(|a| a.lamports == 0));
    let number = 31;
    let payer = env.payer.pubkey();
    let (mint, ix) = creation(&env, &owner, number);
    let m = mint.pubkey();
    let size = v1_size(&payer, &ix);
    let before = env.balance(&payer);

    let meta = ok(env.send(&[ix], &[&mint]));

    verify_token(
        &env,
        &Expected {
            owner: &owner,
            mint: &m,
            number,
            uri: &arweave_uri(number),
            sale_vault_lamports: env.rent_exempt(0),
        },
    );
    emitted(&meta.logs, &TokenCreated { mint: m, owner, number });

    // Bench's payer paid everything: two signatures, the rent of six accounts
    // and Metaplex's fee, which Metaplex keeps in the metadata account.
    let spent = before - env.balance(&payer);
    let metadata = env.svm.get_account(&metadata_pda(&m)).unwrap();
    let metadata_rent = env.rent_exempt(metadata.data.len());
    let metaplex_fee = metadata.lamports - metadata_rent;
    let rent = env.rent_exempt(152) + env.rent_exempt(41) + env.rent_exempt(82) + env.rent_exempt(165) + env.rent_exempt(0);
    let fee = 2 * 5_000;
    assert_eq!(spent, fee + rent + metadata_rent + metaplex_fee);
    assert_eq!(metaplex_fee, 10_000_000, "Metaplex's fee is 0.01 SOL");

    // The backend sends it as one v1 transaction without lookup tables.
    assert!(size <= 1_232, "v1 transaction of {size} bytes");
    assert!(meta.compute_units_consumed < 200_000, "{} CU", meta.compute_units_consumed);
    println!(
        "create_token: {} CU, v1 transaction {size} bytes (2 signatures, CU and loaded-data limits set)",
        meta.compute_units_consumed
    );
    println!(
        "sizes: token state 152, token number 41, mint 82, vault 165, sale vault 0, metadata {} bytes",
        metadata.data.len()
    );
    println!(
        "cost: {spent} lamports = fee {fee} + Bench's accounts and the mint/vault {rent} + metadata rent {metadata_rent} + Metaplex fee {metaplex_fee} (LiteSVM's rent: {} lamports per byte incl. 128 overhead)",
        env.rent_exempt(1) - env.rent_exempt(0)
    );
}

#[test]
fn names_follow_the_number() {
    let mut env = Env::tokens();
    for number in [1, 10, 99_999_999] {
        let owner = Keypair::new().pubkey();
        let (mint, result) = env.create_token(&owner, number);
        ok(result);
        verify_token(
            &env,
            &Expected {
                owner: &owner,
                mint: &mint.pubkey(),
                number,
                uri: &arweave_uri(number),
                sale_vault_lamports: env.rent_exempt(0),
            },
        );
    }
}

#[test]
fn a_wallet_with_sol_is_also_an_owner() {
    let mut env = Env::tokens();
    let owner = funded(&mut env).pubkey();
    let (_, result) = env.create_token(&owner, 5);
    ok(result);
    assert_eq!(env.token_state(&owner).unwrap().number, 5);
    assert_eq!(env.balance(&owner), 10 * LAMPORTS_PER_SOL, "the owner paid nothing");
}

// ------------------------------------------------------------------ Bench's payer

#[test]
fn the_admin_names_the_bench_payer_and_it_confirms() {
    let mut env = Env::new();
    assert!(!env.global().has_bench_payer());
    let admin = env.admin.insecure_clone();
    let first = Keypair::new();
    let meta = ok(env.send(&[set_bench_payer_ix(&admin.pubkey(), &first.pubkey())], &[&admin]));
    emitted(&meta.logs, &BenchPayerProposed { bench_payer: first.pubkey() });
    // Named, not yet Bench's payer.
    let global = env.global();
    assert!(!global.has_bench_payer());
    assert_eq!(global.pending_bench_payer, first.pubkey());

    let meta = ok(env.send(&[accept_bench_payer_ix(&first.pubkey())], &[&first]));
    emitted(&meta.logs, &BenchPayerSet { bench_payer: first.pubkey() });
    let global = env.global();
    assert_eq!(global.bench_payer, first.pubkey());
    assert!(!global.has_pending_bench_payer());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);
    assert_eq!(global.origin(), ORIGIN.as_bytes());

    // Rotating: the old payer stays until the new one confirms.
    let second = Keypair::new();
    ok(env.send(&[set_bench_payer_ix(&admin.pubkey(), &second.pubkey())], &[&admin]));
    assert_eq!(env.global().bench_payer, first.pubkey());
    ok(env.send(&[accept_bench_payer_ix(&second.pubkey())], &[&second]));
    assert_eq!(env.global().bench_payer, second.pubkey());
}

#[test]
fn only_the_payer_the_admin_named_confirms_and_only_once() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let named = Keypair::new();
    let stranger = funded(&mut env);
    // Nothing waits yet.
    fails_bench(
        env.send(&[accept_bench_payer_ix(&named.pubkey())], &[&named]),
        0,
        BenchError::NoPendingBenchPayer,
    );
    ok(env.send(&[set_bench_payer_ix(&admin.pubkey(), &named.pubkey())], &[&admin]));
    // Another key, even the admin's, can't confirm in its place.
    for other in [&stranger, &admin] {
        fails_bench(
            env.send(&[accept_bench_payer_ix(&other.pubkey())], &[other]),
            0,
            BenchError::NotPendingBenchPayer,
        );
    }
    // The named key must sign.
    fails_with(
        env.send(&[unsigned(accept_bench_payer_ix(&named.pubkey()), &named.pubkey())], &[]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::AccountNotSigner),
    );
    ok(env.send(&[accept_bench_payer_ix(&named.pubkey())], &[&named]));
    fails_bench(
        env.send(&[accept_bench_payer_ix(&named.pubkey())], &[&named]),
        0,
        BenchError::NoPendingBenchPayer,
    );
}

#[test]
fn a_payer_must_be_a_plain_wallet_when_it_confirms() {
    // A key whose account belongs to another program, or holds data, can't
    // become Bench's payer: withdrawals refund rent to it.
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let fee_payer = env.payer.insecure_clone();
    let assigned = funded(&mut env);
    assign_away(&mut env, &fee_payer, &assigned);
    let with_data = Keypair::new();
    let mut account = solana_sdk::account::Account::new(LAMPORTS_PER_SOL, 8, &SYSTEM_PROGRAM_ID);
    account.data = vec![1; 8];
    env.svm.set_account(with_data.pubkey(), account).unwrap();
    for key in [&assigned, &with_data] {
        ok(env.send(&[set_bench_payer_ix(&admin.pubkey(), &key.pubkey())], &[&admin]));
        fails_bench(
            env.send(&[accept_bench_payer_ix(&key.pubkey())], &[key]),
            0,
            BenchError::BenchPayerNotWallet,
        );
    }
    assert!(!env.global().has_bench_payer());
}

#[test]
fn only_the_admin_sets_the_bench_payer() {
    let mut env = Env::new();
    let other = funded(&mut env);
    fails_bench(
        env.send(&[set_bench_payer_ix(&other.pubkey(), &other.pubkey())], &[&other]),
        0,
        BenchError::NotAdmin,
    );
    assert!(!env.global().has_bench_payer());
}

#[test]
fn the_bench_payer_cannot_be_the_zero_key_or_this_program() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    for refused in [Pubkey::default(), PROGRAM_ID] {
        fails_bench(
            env.send(&[set_bench_payer_ix(&admin.pubkey(), &refused)], &[&admin]),
            0,
            BenchError::InvalidBenchPayer,
        );
    }
    assert!(!env.global().has_pending_bench_payer());
}

/// The payer and the approval key are never one key (the second review's
/// H-26, the verification round's R-H003-V1), and nobody can confirm a
/// published test key as the payer, since anyone could.
#[test]
fn the_bench_payer_cannot_be_the_approval_signer_or_a_published_key() {
    let mut env = Env::new();
    let admin = env.admin.insecure_clone();
    let approver = Keypair::new().pubkey();
    ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver)], &[&admin]));
    for refused in [approver, bench::PUBLISHED_TEST_KEYS[0]] {
        fails_bench(
            env.send(&[set_bench_payer_ix(&admin.pubkey(), &refused)], &[&admin]),
            0,
            BenchError::InvalidBenchPayer,
        );
    }
    assert!(!env.global().has_pending_bench_payer());
}

#[test]
fn no_token_until_the_bench_payer_is_set() {
    let mut env = Env::new();
    env.add_metaplex();
    let owner = Keypair::new().pubkey();
    let (_, result) = env.create_token(&owner, 1);
    fails_bench(result, 0, BenchError::BenchPayerNotSet);
    assert!(env.token_state(&owner).is_none());
}

#[test]
fn only_the_bench_payer_creates_tokens() {
    let mut env = Env::tokens();
    let owner = Keypair::new().pubkey();

    // Someone else in the payer's place, signing and paying for everything.
    let other = funded(&mut env);
    let mint = grind_mint();
    let ix = create_token_ix(&other.pubkey(), &owner, &mint.pubkey(), 1, &arweave_uri(1));
    fails_bench(env.send(&[ix], &[&other, &mint]), 0, BenchError::NotBenchPayer);

    // Bench's payer named but not signing: the outsider pays the fee.
    let ix = create_token_ix(&env.payer.pubkey(), &owner, &mint.pubkey(), 1, &arweave_uri(1));
    let ix = unsigned(ix, &env.payer.pubkey());
    fails_with(
        send_paid_by(&mut env, &other, &[ix], &[&mint]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::AccountNotSigner),
    );
    assert!(env.token_state(&owner).is_none());
}

// ------------------------------------------------------------------ the mint

#[test]
fn the_mint_must_sort_before_wrapped_sol() {
    let mut env = Env::tokens();
    let payer = env.payer.pubkey();
    let attempt = |env: &mut Env, mint: &Keypair| {
        let owner = Keypair::new().pubkey();
        let ix = create_token_ix(&payer, &owner, &mint.pubkey(), 1, &arweave_uri(1));
        env.send(&[ix], &[mint])
    };

    // Raw bytes after wrapped SOL's.
    let after = keypair_where(|key| key.to_bytes() > WSOL.to_bytes());
    fails_bench(attempt(&mut env, &after), 0, BenchError::MintNotBeforeWsol);

    // The order is by raw bytes, not base58 text: most addresses after wrapped
    // SOL's are 44 characters starting with 2–J, so as text they sort before
    // its 43-character "So11…". (The reverse can't happen: an address before
    // it is at most 43 characters, and a leading zero byte is a leading "1".)
    let text_before = keypair_where(|key| key.to_bytes() > WSOL.to_bytes() && key.to_string() < WSOL.to_string());
    fails_bench(attempt(&mut env, &text_before), 0, BenchError::MintNotBeforeWsol);

    // Before in both orders: accepted.
    ok(attempt(&mut env, &grind_mint()));
}

// ------------------------------------------------------------------ one per wallet, one per number

#[test]
fn one_token_per_wallet() {
    let mut env = Env::tokens();
    let owner = Keypair::new().pubkey();
    let (first, result) = env.create_token(&owner, 1);
    ok(result);

    let (_, result) = env.create_token(&owner, 2);
    fails_in_use(result, 0, &token_state_pda(&owner));
    assert_eq!(env.token_state(&owner).unwrap().mint, first.pubkey());
    assert!(env.token_number(2).is_none());
}

#[test]
fn one_token_per_number() {
    let mut env = Env::tokens();
    let a = Keypair::new().pubkey();
    let b = Keypair::new().pubkey();
    let (first, result) = env.create_token(&a, 7);
    ok(result);

    let (_, result) = env.create_token(&b, 7);
    fails_in_use(result, 0, &token_number_pda(7));
    assert!(env.token_state(&b).is_none());
    assert_eq!(env.token_number(7).unwrap().mint, first.pubkey());
}

#[test]
fn token_numbers_run_from_1_to_99_999_999() {
    let mut env = Env::tokens();
    for number in [0, 100_000_000, u32::MAX] {
        let owner = Keypair::new().pubkey();
        let (_, result) = env.create_token(&owner, number);
        fails_bench(result, 0, BenchError::InvalidTokenNumber);
    }
}

// ------------------------------------------------------------------ the metadata link

#[test]
fn the_metadata_link_must_be_an_arweave_id() {
    let mut env = Env::tokens();
    let id = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ-_01234"; // 43 base64url characters
    assert_eq!(id.len(), 43);
    let short = &id[..42];
    let bad = [
        String::new(),
        // Wrong prefix.
        format!("http://arweave.net/{id}"),
        format!("https://ARWEAVE.net/{id}"),
        format!("https://bench.markets/{id}"),
        format!("https://arweave.net.example/{short}"),
        format!("ar://{id}"),
        // Wrong length.
        format!("https://arweave.net/{short}"),
        format!("https://arweave.net/{id}A"),
        format!("https://arweave.net/{id}?x=1"),
        "https://arweave.net/".to_string(),
        // A character outside base64url.
        format!("https://arweave.net/{short}="),
        format!("https://arweave.net/{short}/"),
        format!("https://arweave.net/{short}."),
        format!("https://arweave.net/{short}+"),
        format!("https://arweave.net/{short}%"),
        format!("https://arweave.net/{short} "),
    ];
    let payer = env.payer.pubkey();
    for uri in bad {
        let owner = Keypair::new().pubkey();
        let mint = grind_mint();
        let ix = create_token_ix(&payer, &owner, &mint.pubkey(), 1, &uri);
        fails_bench(env.send(&[ix], &[&mint]), 0, BenchError::InvalidMetadataUri);
    }

    let owner = Keypair::new().pubkey();
    let mint = grind_mint();
    let good = format!("https://arweave.net/{id}");
    ok(env.send(&[create_token_ix(&payer, &owner, &mint.pubkey(), 1, &good)], &[&mint]));
    let metadata = Metadata::from_bytes(&env.svm.get_account(&metadata_pda(&mint.pubkey())).unwrap().data).unwrap();
    assert_eq!(metadata.uri.trim_end_matches('\0'), good);
}

// ------------------------------------------------------------------ the owner

#[test]
fn the_owner_must_be_a_wallet() {
    let mut env = Env::tokens();
    let payer = env.payer.pubkey();
    let attempt = |env: &mut Env, owner: &Pubkey| {
        let mint = grind_mint();
        let ix = create_token_ix(&payer, owner, &mint.pubkey(), 1, &arweave_uri(1));
        env.send(&[ix], &[&mint])
    };

    // A PDA (the program's settings), a program, another token's mint.
    fails_bench(attempt(&mut env, &global_pda()), 0, BenchError::OwnerNotSystemOwned);
    fails_bench(attempt(&mut env, &PROGRAM_ID), 0, BenchError::OwnerNotSystemOwned);
    let wallet = Keypair::new().pubkey();
    let (other_mint, result) = env.create_token(&wallet, 2);
    ok(result);
    fails_bench(attempt(&mut env, &other_mint.pubkey()), 0, BenchError::OwnerNotSystemOwned);
    fails_bench(attempt(&mut env, &token_state_pda(&wallet)), 0, BenchError::OwnerNotSystemOwned);

    // A System Program account with data.
    let with_data = Keypair::new().pubkey();
    env.svm
        .set_account(
            with_data,
            Account {
                lamports: env.rent_exempt(8),
                data: vec![1; 8],
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    fails_bench(attempt(&mut env, &with_data), 0, BenchError::OwnerHasData);

    // Bench's payer itself.
    fails_bench(attempt(&mut env, &payer), 0, BenchError::OwnerIsBenchPayer);
    assert!(env.token_state(&payer).is_none());
}

#[test]
fn the_owner_must_be_a_wallet_key() {
    let mut env = Env::tokens();
    let payer = env.payer.pubkey();
    let attempt = |env: &mut Env, owner: &Pubkey| {
        let mint = grind_mint();
        let ix = create_token_ix(&payer, owner, &mint.pubkey(), 1, &arweave_uri(1));
        env.send(&[ix], &[&mint])
    };

    // Another token's sale vault looks like a wallet (a System Program account
    // without data, holding SOL), but it's a program address: nobody's wallet.
    let wallet = Keypair::new().pubkey();
    let (other_mint, result) = env.create_token(&wallet, 2);
    ok(result);
    let vault = sale_vault_pda(&other_mint.pubkey());
    let account = env.svm.get_account(&vault).unwrap();
    assert_eq!(account.owner, SYSTEM_PROGRAM_ID);
    assert!(account.data.is_empty());
    assert!(account.lamports > 0);
    assert!(!vault.is_on_curve());
    fails_bench(attempt(&mut env, &vault), 0, BenchError::OwnerNotWalletKey);

    // Any other address off the curve, with SOL anyone sent: another
    // program's PDA, and 32 bytes that aren't a curve point at all (y = 2).
    let pda = Pubkey::find_program_address(&[b"anything"], &Keypair::new().pubkey()).0;
    let mut bytes = [0u8; 32];
    bytes[0] = 2;
    let not_a_point = Pubkey::new_from_array(bytes);
    for off_curve in [pda, not_a_point] {
        assert!(!off_curve.is_on_curve());
        env.send_lamports(&off_curve, LAMPORTS_PER_SOL);
        fails_bench(attempt(&mut env, &off_curve), 0, BenchError::OwnerNotWalletKey);
        assert!(env.token_state(&off_curve).is_none());
    }
    assert!(env.token_state(&vault).is_none());

    // A fresh wallet key without SOL, as in the happy path, is fine.
    let fresh = Keypair::new().pubkey();
    assert!(fresh.is_on_curve());
    ok(attempt(&mut env, &fresh));
}

// ------------------------------------------------------------------ the accounts

#[test]
fn every_account_must_be_the_expected_one() {
    let mut env = Env::tokens();
    let owner = Keypair::new().pubkey();
    let (mint, ix) = creation(&env, &owner, 1);
    let m = mint.pubkey();
    let elsewhere = grind_mint().pubkey();
    let expected = [
        token_state_pda(&owner),
        token_number_pda(1),
        token_vault_pda(&m),
        sale_vault_pda(&m),
        metadata_pda(&m),
    ];
    // Each PDA swapped for a random address, or for another mint's.
    let others = [
        [Keypair::new().pubkey(), token_state_pda(&Keypair::new().pubkey())],
        [Keypair::new().pubkey(), token_number_pda(2)],
        [Keypair::new().pubkey(), token_vault_pda(&elsewhere)],
        [Keypair::new().pubkey(), sale_vault_pda(&elsewhere)],
        [Keypair::new().pubkey(), metadata_pda(&elsewhere)],
    ];
    for ((name, right), wrongs) in ACCOUNTS.iter().zip(expected).zip(others) {
        for wrong in wrongs {
            let result = env.send(&[with_account(ix.clone(), &right, &wrong)], &[&mint]);
            match result {
                Err(failed)
                    if failed.err
                        == solana_sdk::transaction::TransactionError::InstructionError(
                            0,
                            solana_sdk::instruction::InstructionError::Custom(anchor_code(
                                anchor_lang::error::ErrorCode::ConstraintSeeds,
                            )),
                        ) => {}
                other => panic!("{name}: expected ConstraintSeeds, got {:?}", other.map(|m| m.logs).map_err(|f| (f.err, f.meta.logs))),
            }
        }
    }

    // Programs: Token-2022 isn't accepted, nor another program as Metaplex.
    let token_2022 = anchor_spl::token_2022::ID;
    assert!(env.svm.get_account(&token_2022).is_some_and(|a| a.executable), "LiteSVM loads Token-2022");
    fails_with(
        env.send(&[with_account(ix.clone(), &TOKEN_PROGRAM_ID, &token_2022)], &[&mint]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::InvalidProgramId),
    );
    fails_with(
        env.send(&[with_account(ix.clone(), &MPL_ID, &TOKEN_PROGRAM_ID)], &[&mint]),
        0,
        anchor_code(anchor_lang::error::ErrorCode::InvalidProgramId),
    );

    // The untouched instruction still works.
    ok(env.send(&[ix], &[&mint]));
}

// ------------------------------------------------------------------ blocking attempts

#[test]
fn lamports_sent_beforehand_cannot_block_creation() {
    let mut env = Env::tokens();
    let owner = Keypair::new().pubkey();
    let number = 12;
    // Suppose an attacker learned the mint, e.g. from a first attempt that
    // didn't land: every future address is derivable from it, the owner and
    // the number. Each gets the rent-exempt minimum for an empty account, the
    // least a transfer to a new account can carry; the sale vault gets more.
    let (mint, ix) = creation(&env, &owner, number);
    let m = mint.pubkey();
    let minimum = env.rent_exempt(0);
    for address in [m, token_state_pda(&owner), token_number_pda(number), token_vault_pda(&m), metadata_pda(&m)] {
        env.send_lamports(&address, minimum);
    }
    let donation = 12_345;
    env.send_lamports(&sale_vault_pda(&m), minimum + donation);

    ok(env.send(&[ix], &[&mint]));
    verify_token(
        &env,
        &Expected {
            owner: &owner,
            mint: &m,
            number,
            uri: &arweave_uri(number),
            // Nothing to top up: the extra lamports simply stay.
            sale_vault_lamports: minimum + donation,
        },
    );
}

#[test]
fn a_sale_vault_below_the_minimum_is_topped_up() {
    let mut env = Env::tokens();
    let owner = Keypair::new().pubkey();
    let (mint, ix) = creation(&env, &owner, 3);
    let m = mint.pubkey();
    // Only possible if rent rose after a transfer; set directly.
    env.svm
        .set_account(
            sale_vault_pda(&m),
            Account {
                lamports: 1,
                data: vec![],
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();
    ok(env.send(&[ix], &[&mint]));
    assert_eq!(env.balance(&sale_vault_pda(&m)), env.rent_exempt(0));
}

// ------------------------------------------------------------------ upgrade from step 2

/// A `Global` as step 2 wrote it: admin, origin, bump and 256 zero bytes, which
/// the new layout reads as `bench_payer` unset and 224 reserved bytes.
fn step_2_global(admin: &Pubkey, origin: &[u8]) -> Vec<u8> {
    let mut data = Global::DISCRIMINATOR.to_vec();
    data.extend_from_slice(admin.as_ref());
    data.push(origin.len() as u8);
    let mut padded = [0u8; 64];
    padded[..origin.len()].copy_from_slice(origin);
    data.extend_from_slice(&padded);
    data.push(Pubkey::find_program_address(&[b"global"], &PROGRAM_ID).1);
    data.extend_from_slice(&[0u8; 256]);
    assert_eq!(data.len(), 362);
    data
}

#[test]
fn a_step_2_global_still_loads_with_the_payer_unset() {
    let mut env = Env::bare();
    env.add_metaplex();
    let admin = env.admin.insecure_clone();
    let origin = b"http://localhost:3002";
    env.svm
        .set_account(
            global_pda(),
            Account {
                lamports: env.rent_exempt(362),
                data: step_2_global(&admin.pubkey(), origin),
                owner: PROGRAM_ID,
                executable: false,
                rent_epoch: 0,
            },
        )
        .unwrap();

    let global = env.global();
    assert_eq!(global.admin, admin.pubkey());
    assert_eq!(global.origin(), origin);
    assert!(!global.has_bench_payer());
    assert!(!global.has_approval_signer());
    assert!(!global.has_pending_bench_payer());
    assert_eq!((global.retired, global.retired_switch), ([0u8; 76], 0));
    assert_eq!(global.reserved, [0u8; 16]);

    // Step 2's instructions still work on it, and tokens wait for the payer.
    ok(env.send(&[set_origin_ix(&admin.pubkey(), b"https://bench.markets")], &[&admin]));
    let owner = Keypair::new().pubkey();
    let (_, result) = env.create_token(&owner, 1);
    fails_bench(result, 0, BenchError::BenchPayerNotSet);

    let payer = env.payer.pubkey();
    let payer_key = env.payer.insecure_clone();
    env.set_bench_payer(&payer_key);
    let (_, result) = env.create_token(&owner, 1);
    ok(result);
    let global = env.global();
    assert_eq!(global.origin(), b"https://bench.markets");
    assert_eq!(global.bench_payer, payer);
    assert_eq!(env.svm.get_account(&global_pda()).unwrap().data.len(), 362);
}
