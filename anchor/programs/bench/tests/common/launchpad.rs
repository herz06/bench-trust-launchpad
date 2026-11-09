//! Shared harness for the close, the launch and the payout: a token with
//! deposits, the real DAMM v2 program (mainnet's build) and a copy of Bench's
//! devnet config account (`tests/fixtures/README.md`).

use super::*;
use anchor_lang::{AccountDeserialize, AccountSerialize};
use bench::{cp_amm, Global, LaunchRecord, SalePhase, Ticket, TokenState};
use solana_sdk::{account::Account, hash::Hash, message::v1};

/// Meteora DAMM v2.
pub const CP_AMM: Pubkey = cp_amm::ID;
/// Bench's devnet DAMM v2 config; its pool creator authority is the PDA
/// `["damm_pool_creator"]` of Bench's program ID.
pub const CONFIG: Pubkey = anchor_lang::prelude::pubkey!("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
pub const TOKEN_2022: Pubkey = anchor_spl::token_2022::ID;
pub const COMPUTE_BUDGET: Pubkey = anchor_lang::prelude::pubkey!("ComputeBudget111111111111111111111111111111");

/// The template (`docs/creator-withdrawal-model.md`): M0 = 50 SOL.
pub const M0: u64 = 50 * LAMPORTS_PER_SOL;
pub const SQRT_MIN_PRICE: u128 = 900_108_944_359_803_676;
/// From the SDK's `getLiquidityDeltaFromAmountA(supply, sqrt_min, sqrt_max)`.
pub const LAUNCH_LIQUIDITY: u128 = 18_902_287_831_770_629_596_802_439_841_552;
pub const FEE_STEP_BPS: u32 = 22_803;
/// What the payer lends for DAMM v2's rent in the tests.
pub const RENT_BUDGET: u64 = LAMPORTS_PER_SOL / 20;

pub fn cp_amm_bytes() -> &'static [u8] {
    include_bytes!("../fixtures/cp_amm.so")
}

pub fn config_bytes() -> &'static [u8] {
    include_bytes!("../fixtures/damm_config_devnet.bin")
}

pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

/// Loads DAMM v2 and Bench's config account, and makes sure the native mint
/// (wrapped SOL) exists.
pub fn load_damm(env: &mut Env) {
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
    }
}

/// Every address the launch touches for `mint`.
pub struct Addresses {
    pub launch_record: Pubkey,
    pub payout_vault: Pubkey,
    pub launch_payer: Pubkey,
    pub launch_wsol: Pubkey,
    pub pool_creator: Pubkey,
    pub position_nft_mint: Pubkey,
    pub position_nft_account: Pubkey,
    pub pool: Pubkey,
    pub position: Pubkey,
    pub damm_token_a_vault: Pubkey,
    pub damm_token_b_vault: Pubkey,
    pub pool_authority: Pubkey,
    pub event_authority: Pubkey,
}

impl Addresses {
    pub fn of(mint: &Pubkey) -> Self {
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
    pub fn future(&self) -> Vec<(&'static str, Pubkey)> {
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

/// A token with its trusted sale open, DAMM v2 loaded and the launch settings
/// in place.
pub struct Launchpad {
    pub env: Env,
    /// Bench's approval key.
    pub approver: Keypair,
    /// The token's owner.
    pub owner: Keypair,
    pub mint: Pubkey,
}

impl Launchpad {
    pub fn new() -> Self {
        let mut env = Env::tokens();
        load_damm(&mut env);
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

    /// A launched token: one deposit per amount, closed and launched by
    /// Bench's payer. Returns the depositors' wallets, in order.
    pub fn live(deposits: &[u64]) -> (Self, Vec<Keypair>) {
        let mut pad = Self::new();
        let wallets = deposits.iter().map(|amount| pad.deposit(*amount)).collect();
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        send_launch(&mut pad, &payer);
        (pad, wallets)
    }

    /// Rewrites one of the program's accounts in place.
    pub fn rewrite<T: AccountDeserialize + AccountSerialize>(&mut self, address: Pubkey, change: impl FnOnce(&mut T)) {
        let mut account = self.env.svm.get_account(&address).unwrap();
        let mut value = T::try_deserialize(&mut account.data.as_slice()).unwrap();
        change(&mut value);
        let mut data = Vec::new();
        value.try_serialize(&mut data).unwrap();
        assert_eq!(data.len(), account.data.len());
        account.data = data;
        self.env.svm.set_account(address, account).unwrap();
    }

    /// A new connection's wallet deposits `amount` with a fresh approval.
    pub fn deposit(&mut self, amount: u64) -> Keypair {
        let wallet = Keypair::new();
        self.env.svm.airdrop(&wallet.pubkey(), amount + LAMPORTS_PER_SOL).unwrap();
        ok(self.deposit_from(&wallet, amount));
        wallet
    }

    /// `wallet` deposits `amount` with a fresh approval (10 minutes).
    pub fn deposit_from(&mut self, wallet: &Keypair, amount: u64) -> TxResult {
        let expires_at = self.env.now() + 600;
        let approval = signed_ed25519_ix(
            &self.approver,
            &approval_preimage(&PROGRAM_ID, &wallet.pubkey(), &self.mint, expires_at),
        );
        let deposit = deposit_ix(&self.env.payer.pubkey(), &wallet.pubkey(), &self.owner.pubkey(), &self.mint, amount);
        self.env.send(&[approval, deposit], &[wallet])
    }

    /// `wallet` takes its deposit back.
    pub fn withdraw(&mut self, wallet: &Keypair) -> TxResult {
        let ix = withdraw_ix(&self.env.payer.pubkey(), &wallet.pubkey(), &self.owner.pubkey(), &self.mint);
        self.env.send(&[ix], &[wallet])
    }

    /// Until `close_sale` exists: the closed phase, written directly.
    pub fn close(&mut self) {
        let now = self.env.now();
        self.rewrite::<TokenState>(token_state_pda(&self.owner.pubkey()), |state| {
            state.phase = SalePhase::Closed;
            state.closed_at = now;
        });
    }

    pub fn state(&self) -> TokenState {
        self.env.token_state(&self.owner.pubkey()).unwrap()
    }

    pub fn ticket(&self, depositor: &Pubkey) -> Option<Ticket> {
        let account = self.env.svm.get_account(&ticket_pda(&self.mint, depositor))?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(Ticket::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    pub fn addresses(&self) -> Addresses {
        Addresses::of(&self.mint)
    }

    pub fn launch_ix(&self, payer: &Pubkey, rent_budget: u64) -> Instruction {
        let a = self.addresses();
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

    /// The amount of a token account (classic SPL Token or Token-2022).
    pub fn token_amount(&self, address: &Pubkey) -> u64 {
        let account = self.env.svm.get_account(address).expect("token account");
        u64::from_le_bytes(account.data[64..72].try_into().unwrap())
    }

    /// The owner (authority) of a token account.
    pub fn token_owner(&self, address: &Pubkey) -> Pubkey {
        let account = self.env.svm.get_account(address).expect("token account");
        Pubkey::new_from_array(account.data[32..64].try_into().unwrap())
    }

    pub fn record(&self) -> Option<LaunchRecord> {
        let account = self.env.svm.get_account(&self.addresses().launch_record)?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(LaunchRecord::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    /// Whether an account exists (holds lamports).
    pub fn exists(&self, address: &Pubkey) -> bool {
        self.env.svm.get_account(address).is_some_and(|account| account.lamports > 0)
    }
}

/// `SetComputeUnitLimit`, for the tests' legacy transactions. (A version 1
/// transaction states the limit in its config instead.)
pub fn compute_limit_ix(units: u32) -> Instruction {
    Instruction {
        program_id: COMPUTE_BUDGET,
        accounts: vec![],
        data: [[2u8].as_slice(), &units.to_le_bytes()].concat(),
    }
}

/// Size of `ixs` as a v1 transaction paid by `payer`: the version byte, the
/// message, one signature per signer.
pub fn v1_size(payer: &Pubkey, ixs: &[Instruction]) -> usize {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(400_000)
        .with_loaded_accounts_data_size_limit(8 * 1024 * 1024);
    let message = v1::Message::try_compile_with_config(payer, ixs, Hash::default(), config).unwrap();
    1 + message.size() + 64 * usize::from(message.header.num_required_signatures)
}

/// Tokens the curve gives for `net` lamports from the start: supply * S / (M0 + S).
pub fn curve_tokens(net: u64) -> u64 {
    (u128::from(SUPPLY) * u128::from(net) / (u128::from(M0) + u128::from(net))) as u64
}

/// The pool's fee on a presale of `lamports`: 1.5%, rounded up.
pub fn presale_fee(lamports: u64) -> u64 {
    (u128::from(lamports) * 15_000_000).div_ceil(1_000_000_000) as u64
}

/// What a sent launch cost.
pub struct Sent {
    pub compute_units: u64,
    /// Top-level instructions plus every CPI: the runtime allows 64 per transaction.
    pub trace: usize,
    pub payer_spent: u64,
    pub logs: Vec<String>,
}

/// The launch, paid by `payer`, with a compute budget that fits it.
pub fn launch_transaction(pad: &Launchpad, payer: &Keypair, rent_budget: u64) -> Transaction {
    let launch = pad.launch_ix(&payer.pubkey(), rent_budget);
    Transaction::new_signed_with_payer(
        &[compute_limit_ix(1_400_000), launch],
        Some(&payer.pubkey()),
        &[payer],
        pad.env.svm.latest_blockhash(),
    )
}

/// Sends the launch paid by `payer`; the launch is instruction 1.
pub fn try_launch(pad: &mut Launchpad, payer: &Keypair, rent_budget: u64) -> TxResult {
    let tx = launch_transaction(pad, payer, rent_budget);
    let result = pad.env.svm.send_transaction(tx);
    pad.env.svm.expire_blockhash();
    result
}

/// Sends the launch paid by `payer`, expects it to land, and reports what it cost.
pub fn send_launch(pad: &mut Launchpad, payer: &Keypair) -> Sent {
    let before = pad.env.balance(&payer.pubkey());
    let meta = ok(try_launch(pad, payer, RENT_BUDGET));
    let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
    Sent {
        compute_units: meta.compute_units_consumed,
        // The compute-budget instruction isn't part of a version 1 transaction.
        trace: 1 + inner,
        payer_spent: before - pad.env.balance(&payer.pubkey()),
        logs: meta.logs,
    }
}
