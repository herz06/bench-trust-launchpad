//! The launch, against the real DAMM v2 program (mainnet's build, see
//! `tests/fixtures/README.md`) and a copy of Bench's devnet config account
//! (`docs/creator-withdrawal-model.md`, Presale and launch 3–5 and Closing the
//! trusted sale; `docs/damm-v2.md`).
//!
//! Round 0 of build step 5: these tests check what the design rests on.
//! Until `close_sale` and the settings instructions exist, the tests write
//! the closed phase and the launch settings into the accounts directly.

mod common;

use anchor_lang::{AccountDeserialize, AccountSerialize, InstructionData, ToAccountMetas};
use bench::{cp_amm, Global, LaunchRecord, SalePhase, TokenState};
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

/// Meteora DAMM v2.
const CP_AMM: Pubkey = cp_amm::ID;
/// Bench's devnet DAMM v2 config; its pool creator authority is the PDA
/// `["damm_pool_creator"]` of Bench's program ID.
const CONFIG: Pubkey = anchor_lang::prelude::pubkey!("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
const TOKEN_2022: Pubkey = anchor_spl::token_2022::ID;
const COMPUTE_BUDGET: Pubkey = anchor_lang::prelude::pubkey!("ComputeBudget111111111111111111111111111111");

/// The template (`docs/creator-withdrawal-model.md`): M0 = 50 SOL.
const M0: u64 = 50 * LAMPORTS_PER_SOL;
const SQRT_MIN_PRICE: u128 = 900_108_944_359_803_676;
/// From the SDK's `getLiquidityDeltaFromAmountA(supply, sqrt_min, sqrt_max)`.
const LAUNCH_LIQUIDITY: u128 = 18_902_287_831_770_629_596_802_439_841_552;
const FEE_STEP_BPS: u32 = 22_803;
/// What the payer lends for DAMM v2's rent in these tests.
const RENT_BUDGET: u64 = LAMPORTS_PER_SOL / 20;

fn cp_amm_bytes() -> &'static [u8] {
    include_bytes!("fixtures/cp_amm.so")
}

fn config_bytes() -> &'static [u8] {
    include_bytes!("fixtures/damm_config_devnet.bin")
}

fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

/// Every address the launch touches for `mint`.
struct Addresses {
    launch_record: Pubkey,
    payout_vault: Pubkey,
    launch_payer: Pubkey,
    launch_wsol: Pubkey,
    pool_creator: Pubkey,
    position_nft_mint: Pubkey,
    position_nft_account: Pubkey,
    pool: Pubkey,
    position: Pubkey,
    damm_token_a_vault: Pubkey,
    damm_token_b_vault: Pubkey,
    pool_authority: Pubkey,
    event_authority: Pubkey,
}

impl Addresses {
    fn of(mint: &Pubkey) -> Self {
        let position_nft_mint = pda(&[b"position_nft_mint", mint.as_ref()], &PROGRAM_ID);
        // DAMM v2 seeds a config pool with the larger mint first.
        let (first, second) = if mint.to_bytes() > WSOL.to_bytes() { (*mint, WSOL) } else { (WSOL, *mint) };
        let pool = pda(&[b"pool", CONFIG.as_ref(), first.as_ref(), second.as_ref()], &CP_AMM);
        Self {
            launch_record: pda(&[b"launch", mint.as_ref()], &PROGRAM_ID),
            payout_vault: pda(&[b"payout_vault", mint.as_ref()], &PROGRAM_ID),
            launch_payer: pda(&[b"launch_payer", mint.as_ref()], &PROGRAM_ID),
            launch_wsol: pda(&[b"launch_wsol", mint.as_ref()], &PROGRAM_ID),
            pool_creator: pda(&[b"damm_pool_creator"], &PROGRAM_ID),
            position_nft_mint,
            position_nft_account: pda(&[b"position_nft_account", position_nft_mint.as_ref()], &CP_AMM),
            pool,
            position: pda(&[b"position", position_nft_mint.as_ref()], &CP_AMM),
            damm_token_a_vault: pda(&[b"token_vault", mint.as_ref(), pool.as_ref()], &CP_AMM),
            damm_token_b_vault: pda(&[b"token_vault", WSOL.as_ref(), pool.as_ref()], &CP_AMM),
            pool_authority: pda(&[b"pool_authority"], &CP_AMM),
            event_authority: pda(&[b"__event_authority"], &CP_AMM),
        }
    }

    /// The addresses that don't exist before the launch.
    fn future(&self) -> Vec<(&'static str, Pubkey)> {
        vec![
            ("launch record", self.launch_record),
            ("payout vault", self.payout_vault),
            ("launch payer", self.launch_payer),
            ("launch wsol", self.launch_wsol),
            ("position nft mint", self.position_nft_mint),
            ("position nft account", self.position_nft_account),
            ("pool", self.pool),
            ("position", self.position),
            ("pool token vault", self.damm_token_a_vault),
            ("pool sol vault", self.damm_token_b_vault),
        ]
    }
}

/// A token with deposits, DAMM v2 loaded and the launch settings in place.
struct Launchpad {
    env: Env,
    approver: Keypair,
    owner: Keypair,
    mint: Pubkey,
}

impl Launchpad {
    fn new() -> Self {
        let mut env = Env::tokens();
        env.svm.add_program(CP_AMM, cp_amm_bytes()).expect("load DAMM v2");
        env.svm
            .set_account(
                CONFIG,
                Account {
                    lamports: 2_316_480,
                    data: config_bytes().to_vec(),
                    owner: CP_AMM,
                    executable: false,
                    rent_epoch: u64::MAX,
                },
            )
            .unwrap();
        if env.svm.get_account(&WSOL).is_none() {
            // The native mint: no authority, supply 0, 9 decimals, initialized.
            let mut data = vec![0u8; 82];
            data[44] = 9;
            data[45] = 1;
            let lamports = env.rent_exempt(82);
            env.svm
                .set_account(
                    WSOL,
                    Account { lamports, data, owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: u64::MAX },
                )
                .unwrap();
            println!("note: the native mint wasn't there; the test created it");
        }
        let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
        let admin = env.admin.insecure_clone();
        ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
        let owner = Keypair::new();
        let (mint, result) = env.create_token(&owner.pubkey(), 31);
        ok(result);
        let mut pad = Self { env, approver, owner, mint: mint.pubkey() };
        // Until the settings instructions exist: write them into Global.
        pad.rewrite::<Global>(global_pda(), |global| {
            global.launches_open = true;
            global.damm_config = CONFIG;
            global.starting_market_cap = M0;
            global.sqrt_min_price = SQRT_MIN_PRICE;
            global.launch_liquidity = LAUNCH_LIQUIDITY;
            global.fee_sqrt_price_step_bps = FEE_STEP_BPS;
        });
        pad
    }

    /// Rewrites one of the program's accounts in place.
    fn rewrite<T: AccountDeserialize + AccountSerialize>(&mut self, address: Pubkey, change: impl FnOnce(&mut T)) {
        let mut account = self.env.svm.get_account(&address).unwrap();
        let mut value = T::try_deserialize(&mut account.data.as_slice()).unwrap();
        change(&mut value);
        let mut data = Vec::new();
        value.try_serialize(&mut data).unwrap();
        assert_eq!(data.len(), account.data.len());
        account.data = data;
        self.env.svm.set_account(address, account).unwrap();
    }

    /// A connection deposits `amount` with a fresh approval.
    fn deposit(&mut self, amount: u64) -> Keypair {
        let wallet = Keypair::new();
        self.env.svm.airdrop(&wallet.pubkey(), amount + LAMPORTS_PER_SOL).unwrap();
        let expires_at = self.env.now() + 600;
        let approval = signed_ed25519_ix(
            &self.approver,
            &approval_preimage(&PROGRAM_ID, &wallet.pubkey(), &self.mint, expires_at),
        );
        let deposit = deposit_ix(&self.env.payer.pubkey(), &wallet.pubkey(), &self.owner.pubkey(), &self.mint, amount);
        ok(self.env.send(&[approval, deposit], &[&wallet]));
        wallet
    }

    /// Until `close_sale` exists: the closed phase, written directly.
    fn close(&mut self) {
        let now = self.env.now();
        self.rewrite::<TokenState>(token_state_pda(&self.owner.pubkey()), |state| {
            state.phase = SalePhase::Closed;
            state.closed_at = now;
        });
    }

    fn state(&self) -> TokenState {
        self.env.token_state(&self.owner.pubkey()).unwrap()
    }

    fn launch_ix(&self, payer: &Pubkey, rent_budget: u64) -> Instruction {
        let a = Addresses::of(&self.mint);
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::LaunchToken {
                payer: *payer,
                global: global_pda(),
                token_state: token_state_pda(&self.owner.pubkey()),
                launch_record: a.launch_record,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                payout_vault: a.payout_vault,
                launch_payer: a.launch_payer,
                launch_wsol: a.launch_wsol,
                pool_creator: a.pool_creator,
                position_nft_mint: a.position_nft_mint,
                position_nft_account: a.position_nft_account,
                damm_config: CONFIG,
                pool_authority: a.pool_authority,
                pool: a.pool,
                position: a.position,
                damm_token_a_vault: a.damm_token_a_vault,
                damm_token_b_vault: a.damm_token_b_vault,
                token_program: TOKEN_PROGRAM_ID,
                token_2022_program: TOKEN_2022,
                system_program: SYSTEM_PROGRAM_ID,
                damm_event_authority: a.event_authority,
                damm_program: CP_AMM,
            }
            .to_account_metas(None),
            data: bench::instruction::Launch { rent_budget }.data(),
        }
    }

    fn token_amount(&self, address: &Pubkey) -> u64 {
        let account = self.env.svm.get_account(address).expect("token account");
        u64::from_le_bytes(account.data[64..72].try_into().unwrap())
    }

    fn token_owner(&self, address: &Pubkey) -> Pubkey {
        let account = self.env.svm.get_account(address).expect("token account");
        Pubkey::new_from_array(account.data[32..64].try_into().unwrap())
    }

    fn record(&self) -> LaunchRecord {
        let account = self.env.svm.get_account(&Addresses::of(&self.mint).launch_record).unwrap();
        LaunchRecord::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    fn exists(&self, address: &Pubkey) -> bool {
        self.env.svm.get_account(address).is_some_and(|account| account.lamports > 0)
    }
}

/// `SetComputeUnitLimit`, for the tests' legacy transactions. (A version 1
/// transaction states the limit in its config instead.)
fn compute_limit_ix(units: u32) -> Instruction {
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data: [[2u8].as_slice(), &units.to_le_bytes()].concat(),
    }
}

/// Size of `ixs` as a v1 transaction paid by `payer`: the version byte, the
/// message, one signature per signer.
fn v1_size(payer: &Pubkey, ixs: &[Instruction]) -> usize {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(400_000)
        .with_loaded_accounts_data_size_limit(8 * 1024 * 1024);
    let message = v1::Message::try_compile_with_config(payer, ixs, Hash::default(), config).unwrap();
    1 + message.size() + 64 * usize::from(message.header.num_required_signatures)
}

/// Tokens the curve gives for `net` lamports from the start: supply * S / (M0 + S).
fn curve_tokens(net: u64) -> u64 {
    (u128::from(SUPPLY) * u128::from(net) / (u128::from(M0) + u128::from(net))) as u64
}

/// Sends the launch paid by `payer` and reports what it cost.
struct Sent {
    compute_units: u64,
    /// Top-level instructions plus every CPI: the runtime allows 64 per transaction.
    trace: usize,
    payer_spent: u64,
}

fn send_launch(pad: &mut Launchpad, payer: &Keypair) -> Sent {
    let launch = pad.launch_ix(&payer.pubkey(), RENT_BUDGET);
    let before = pad.env.balance(&payer.pubkey());
    let tx = Transaction::new_signed_with_payer(
        &[compute_limit_ix(1_400_000), launch],
        Some(&payer.pubkey()),
        &[payer],
        pad.env.svm.latest_blockhash(),
    );
    let meta = ok(pad.env.svm.send_transaction(tx));
    pad.env.svm.expire_blockhash();
    let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
    Sent {
        compute_units: meta.compute_units_consumed,
        // The compute-budget instruction isn't part of a version 1 transaction.
        trace: 1 + inner,
        payer_spent: before - pad.env.balance(&payer.pubkey()),
    }
}

#[test]
fn the_launch_creates_the_pool_locks_the_anchor_and_buys_in_one_instruction() {
    let mut pad = Launchpad::new();
    let deposits = [LAMPORTS_PER_SOL / 2, LAMPORTS_PER_SOL, LAMPORTS_PER_SOL / 4];
    for amount in deposits {
        pad.deposit(amount);
    }
    let presale: u64 = deposits.iter().sum();
    assert_eq!(pad.state().presale_total, presale);
    pad.close();

    let a = Addresses::of(&pad.mint);
    let sale_vault = sale_vault_pda(&pad.mint);
    let sale_vault_before = pad.env.balance(&sale_vault);
    // Anyone can launch: a stranger pays.
    let stranger = Keypair::new();
    pad.env.svm.airdrop(&stranger.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
    let launch = pad.launch_ix(&stranger.pubkey(), RENT_BUDGET);
    let size = v1_size(&stranger.pubkey(), &[launch.clone()]);
    let sent = send_launch(&mut pad, &stranger);

    // Live, once, with its record.
    let state = pad.state();
    assert_eq!(state.phase, SalePhase::Live);
    assert_eq!(state.presale_total, presale);
    let record = pad.record();
    assert_eq!(record.mint, pad.mint);
    assert_eq!(record.pool, a.pool);
    assert_eq!(record.position, a.position);
    assert_eq!(record.launched_at, pad.env.now());
    assert_eq!(record.unpaid_tickets, 3);

    // The depositors' tokens: the curve's amount for the presale after the 1.5% fee.
    let bought = pad.token_amount(&a.payout_vault);
    assert_eq!(record.tokens_bought, bought);
    assert_eq!(pad.token_owner(&a.payout_vault), token_state_pda(&pad.owner.pubkey()));
    let fee = (u128::from(presale) * 15_000_000).div_ceil(1_000_000_000) as u64;
    let expected = curve_tokens(presale - fee);
    let off = bought.abs_diff(expected);
    assert!(off <= 2, "bought {bought}, the curve gives {expected}");

    // The supply is in the pool; the sale vault keeps only its rent; the
    // launch's helpers are gone again.
    let left_in_vault = pad.token_amount(&token_vault_pda(&pad.mint));
    assert_eq!(pad.token_amount(&a.damm_token_a_vault), SUPPLY - left_in_vault - bought);
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), presale);
    assert_eq!(pad.env.balance(&sale_vault), sale_vault_before - presale);
    assert_eq!(pad.env.balance(&sale_vault), pad.env.rent_exempt(0));
    assert!(!pad.exists(&a.launch_payer));
    assert!(!pad.exists(&a.launch_wsol));

    // The position belongs to the token state, a program address.
    assert_eq!(pad.env.svm.get_account(&a.pool).unwrap().owner, CP_AMM);
    assert_eq!(pad.env.svm.get_account(&a.position).unwrap().owner, CP_AMM);
    let nft_account = pad.env.svm.get_account(&a.position_nft_account).unwrap();
    assert_eq!(nft_account.owner, TOKEN_2022);
    assert_eq!(pad.token_owner(&a.position_nft_account), token_state_pda(&pad.owner.pubkey()));
    assert_eq!(pad.token_amount(&a.position_nft_account), 1);

    println!("--- launch, 3 depositors, {presale} lamports ---");
    println!("compute units: {}", sent.compute_units);
    println!("instruction trace: {} of 64", sent.trace);
    println!("size as a version 1 transaction: {size} bytes, {} accounts", launch.accounts.len() + 1);
    println!("the payer spent {} lamports (fee, rent)", sent.payer_spent);
    println!("tokens bought: {bought} (curve: {expected}, off by {off})");
    println!("left in the token vault: {left_in_vault} base units");
    for (name, address) in a.future() {
        let account = pad.env.svm.get_account(&address);
        match account {
            Some(account) if account.lamports > 0 => {
                println!("  {name}: {} bytes, {} lamports", account.data.len(), account.lamports)
            }
            _ => println!("  {name}: gone"),
        }
    }
}

#[test]
fn lamports_sent_to_every_future_address_change_nothing() {
    let mut pad = Launchpad::new();
    let presale = LAMPORTS_PER_SOL;
    pad.deposit(presale);
    pad.close();

    // The cheapest way to make an address exist: the rent of an empty account.
    let a = Addresses::of(&pad.mint);
    let gift = pad.env.rent_exempt(0);
    for (_, address) in a.future() {
        pad.env.send_lamports(&address, gift);
    }
    let sale_vault = sale_vault_pda(&pad.mint);
    let sale_vault_before = pad.env.balance(&sale_vault);

    let payer = pad.env.payer.insecure_clone();
    let sent = send_launch(&mut pad, &payer);

    assert_eq!(pad.state().phase, SalePhase::Live);
    let bought = pad.token_amount(&a.payout_vault);
    let fee = (u128::from(presale) * 15_000_000).div_ceil(1_000_000_000) as u64;
    let expected = curve_tokens(presale - fee);
    assert!(bought.abs_diff(expected) <= 2, "bought {bought}, the curve gives {expected}");
    // The depositors' SOL went into the pool, all of it and nothing else.
    assert_eq!(pad.token_amount(&a.damm_token_b_vault), presale);
    assert_eq!(pad.env.balance(&sale_vault), sale_vault_before - presale);
    assert!(!pad.exists(&a.launch_payer));
    assert!(!pad.exists(&a.launch_wsol));

    println!("--- launch with all {} future addresses pre-funded ---", a.future().len());
    println!("compute units: {}", sent.compute_units);
    println!("instruction trace: {} of 64", sent.trace);
    println!("the payer spent {} lamports", sent.payer_spent);
}

#[test]
fn the_smallest_trusted_sale_launches() {
    let mut pad = Launchpad::new();
    pad.deposit(MIN_DEPOSIT);
    pad.close();
    let a = Addresses::of(&pad.mint);
    let payer = pad.env.payer.insecure_clone();
    let sent = send_launch(&mut pad, &payer);
    let bought = pad.token_amount(&a.payout_vault);
    assert!(bought > 0);
    assert_eq!(pad.state().phase, SalePhase::Live);
    println!("--- launch of 0.001 SOL ---");
    println!("compute units: {}; tokens bought: {bought}", sent.compute_units);
}
