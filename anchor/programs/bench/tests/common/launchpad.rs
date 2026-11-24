//! Shared harness for the close, the launch and the payout: a token with
//! deposits in a world whose launches go to Meteora DLMM Pro
//! (`Launchpad::new`, `Launchpad::live`; the DLMM Pro side is in `dlmm.rs`).
//!
//! The DAMM v2 tests have a world of their own, under names that say so
//! (`Launchpad::damm_new`, `Launchpad::damm_live`): the real DAMM v2 program
//! (mainnet's build) and a copy of Bench's devnet config account
//! (`tests/fixtures/README.md`). Both are loaded in every world, because
//! opening launches needs DAMM v2's config whichever AMM they go to.

use super::*;
use anchor_lang::{AccountDeserialize, AccountSerialize};
use bench::math::mul_div_floor;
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

/// A launched token's record, whichever AMM it launched on.
pub fn launch_record_pda(mint: &Pubkey) -> Pubkey {
    pda(&[b"launch", mint.as_ref()], &PROGRAM_ID)
}

/// The vault that holds the depositors' tokens until `payout` has handed
/// them out, whichever AMM the token launched on.
pub fn payout_vault_pda(mint: &Pubkey) -> Pubkey {
    pda(&[b"payout_vault", mint.as_ref()], &PROGRAM_ID)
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

/// Every address DAMM v2's launch touches for `mint`.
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
            launch_record: launch_record_pda(mint),
            payout_vault: payout_vault_pda(mint),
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

pub fn set_damm_config_ix(admin: &Pubkey, damm_config: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetDammConfig {
            admin: *admin,
            global: global_pda(),
            damm_config: *damm_config,
        }
        .to_account_metas(None),
        data: bench::instruction::SetDammConfig {}.data(),
    }
}

/// `["bench_fees"]`: where Bench's share of the fees collects.
pub fn bench_fees_pda() -> Pubkey {
    Pubkey::find_program_address(&[bench::BENCH_FEES_SEED], &PROGRAM_ID).0
}

pub fn set_treasury_ix(admin: &Pubkey, treasury: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetTreasury {
            admin: *admin,
            global: global_pda(),
            bench_fees: bench_fees_pda(),
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::SetTreasury { treasury: *treasury }.data(),
    }
}

pub fn sweep_treasury_ix(treasury: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SweepTreasury {
            global: global_pda(),
            bench_fees: bench_fees_pda(),
            treasury: *treasury,
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::SweepTreasury {}.data(),
    }
}

/// The accounts of `set_template`, `freeze_template` and `open_launches`.
fn launch_settings_accounts(admin: &Pubkey) -> Vec<AccountMeta> {
    bench::accounts::ChangeLaunchSettings {
        admin: *admin,
        global: global_pda(),
    }
    .to_account_metas(None)
}

pub fn set_template_ix(
    admin: &Pubkey,
    starting_market_cap: u64,
    sqrt_min_price: u128,
    fee_sqrt_price_step_bps: u32,
) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: launch_settings_accounts(admin),
        data: bench::instruction::SetTemplate {
            starting_market_cap,
            sqrt_min_price,
            fee_sqrt_price_step_bps,
        }
        .data(),
    }
}

pub fn freeze_template_ix(admin: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: launch_settings_accounts(admin),
        data: bench::instruction::FreezeTemplate {}.data(),
    }
}

pub fn open_launches_ix(admin: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: launch_settings_accounts(admin),
        data: bench::instruction::OpenLaunches {}.data(),
    }
}

/// `close_sale` signed by `signer`, naming `token_owner`'s token and
/// `keys_owner`'s pull keys.
pub fn close_sale_ix_for(signer: &Pubkey, token_owner: &Pubkey, keys_owner: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::CloseSale {
            owner: *signer,
            global: global_pda(),
            token_state: token_state_pda(token_owner),
            pull_keys: pull_keys_pda(keys_owner),
        }
        .to_account_metas(None),
        data: bench::instruction::CloseSale {}.data(),
    }
}

/// `close_sale` as the owner sends it.
pub fn close_sale_ix(owner: &Pubkey) -> Instruction {
    close_sale_ix_for(owner, owner, owner)
}

/// A token with its trusted sale open and DAMM v2 loaded.
pub struct Launchpad {
    pub env: Env,
    /// Bench's approval key.
    pub approver: Keypair,
    /// The token's owner.
    pub owner: Keypair,
    pub mint: Pubkey,
}

impl Launchpad {
    /// A token (TT 31) whose owner can close, in a world whose launches go
    /// to DLMM Pro: the admin has opened launches (`open_launches`).
    pub fn new() -> Self {
        let mut pad = Self::before_launches(31);
        pad.open_launches();
        pad
    }

    /// The same in a world whose launches go to DAMM v2
    /// (`damm_open_launches`).
    pub fn damm_new() -> Self {
        let mut pad = Self::before_launches(31);
        pad.damm_open_launches();
        pad
    }

    /// Token `number` as at go-live: its trusted sale takes deposits, but no
    /// launch setting is set and launches aren't open.
    pub fn before_launches(number: u32) -> Self {
        let mut env = Env::tokens();
        load_damm(&mut env);
        let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
        let admin = env.admin.insecure_clone();
        ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
        let owner = Keypair::new();
        let (mint, result) = env.create_token(&owner.pubkey(), number);
        ok(result);
        Self { env, approver, owner, mint: mint.pubkey() }
    }

    /// The admin sets what opening launches needs (DAMM v2's config, the
    /// template for M0 = 100 SOL and a treasury) and opens them, then sets
    /// the planned DLMM Pro template and moves the switch: new launches go
    /// to DLMM Pro.
    pub fn open_launches(&mut self) {
        self.open_launches_at_100_sol();
        self.switch_to_dlmm();
    }

    /// The admin sets Bench's config, the template (M0 = 50 SOL) and a
    /// treasury, then opens launches. New launches go to DAMM v2.
    pub fn damm_open_launches(&mut self) {
        let admin = self.env.admin.insecure_clone();
        let a = admin.pubkey();
        ok(self.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
        ok(self.env.send(&[set_template_ix(&a, M0, SQRT_MIN_PRICE, FEE_STEP_BPS)], &[&admin]));
        self.set_treasury();
        ok(self.env.send(&[open_launches_ix(&a)], &[&admin]));
        // The program computed the launch liquidity itself: the SDK's number.
        assert_eq!(self.env.global().launch_liquidity, LAUNCH_LIQUIDITY);
    }

    /// A launched token: one deposit per amount, the owner's close, and both
    /// steps of the launch on DLMM Pro in one transaction from Bench's
    /// payer. Returns the depositors' wallets, in order.
    pub fn live(deposits: &[u64]) -> (Self, Vec<Keypair>) {
        let mut pad = Self::new();
        let wallets = deposits.iter().map(|amount| pad.deposit(*amount)).collect();
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        super::dlmm::send_dlmm_launch(&mut pad, &payer);
        (pad, wallets)
    }

    /// A launched token on a deployment whose launches were opened before
    /// `open_launches` required a treasury, as devnet's were: none was ever
    /// set, so `["bench_fees"]` doesn't exist. No instruction leads here any
    /// more, so the switch is written into the settings directly.
    pub fn live_without_treasury(deposits: &[u64]) -> (Self, Vec<Keypair>) {
        use super::dlmm::{FEE_STEP_100, M0_100, SQRT_MIN_PRICE_100};
        let mut pad = Self::before_launches(31);
        let admin = pad.env.admin.insecure_clone();
        let a = admin.pubkey();
        ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
        ok(pad.env.send(&[set_template_ix(&a, M0_100, SQRT_MIN_PRICE_100, FEE_STEP_100)], &[&admin]));
        pad.rewrite::<Global>(global_pda(), |global| global.launches_open = true);
        assert!(!pad.env.global().has_treasury());
        pad.switch_to_dlmm();
        let wallets = deposits.iter().map(|amount| pad.deposit(*amount)).collect();
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        super::dlmm::send_dlmm_launch(&mut pad, &payer);
        assert!(!pad.exists(&bench_fees_pda()));
        (pad, wallets)
    }

    /// A token launched on DAMM v2: one deposit per amount, closed by its
    /// owner and launched by Bench's payer. Returns the depositors' wallets,
    /// in order.
    pub fn damm_live(deposits: &[u64]) -> (Self, Vec<Keypair>) {
        Self::damm_new().damm_go_live(deposits)
    }

    /// A token launched on DAMM v2 on a deployment without a treasury
    /// (`live_without_treasury`).
    pub fn damm_live_without_treasury(deposits: &[u64]) -> (Self, Vec<Keypair>) {
        let mut pad = Self::before_launches(31);
        let admin = pad.env.admin.insecure_clone();
        let a = admin.pubkey();
        ok(pad.env.send(&[set_damm_config_ix(&a, &CONFIG)], &[&admin]));
        ok(pad.env.send(&[set_template_ix(&a, M0, SQRT_MIN_PRICE, FEE_STEP_BPS)], &[&admin]));
        pad.rewrite::<Global>(global_pda(), |global| global.launches_open = true);
        assert!(!pad.env.global().has_treasury());
        pad.damm_go_live(deposits)
    }

    /// One deposit per amount, the owner's close and DAMM v2's launch.
    fn damm_go_live(mut self, deposits: &[u64]) -> (Self, Vec<Keypair>) {
        let wallets = deposits.iter().map(|amount| self.deposit(*amount)).collect();
        self.close();
        let payer = self.env.payer.insecure_clone();
        send_launch(&mut self, &payer);
        (self, wallets)
    }

    /// Rewrites one of the program's accounts in place, for states no
    /// instruction leads to.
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

    /// Registers a passkey as the owner's pull key, unless they have one.
    pub fn register_pull_key(&mut self) {
        let owner = self.owner.insecure_clone();
        if self.env.pull_keys(&owner.pubkey()).is_none() {
            ok(self.env.register(&owner, &SoftPasskey::from_seed("the owner's passkey")));
        }
    }

    /// The owner's `close_sale`; Bench's payer pays the fee.
    pub fn try_close(&mut self) -> TxResult {
        let owner = self.owner.insecure_clone();
        self.env.send(&[close_sale_ix(&owner.pubkey())], &[&owner])
    }

    /// The owner closes their trusted sale, registering a pull key first if
    /// they have none.
    pub fn close(&mut self) {
        self.register_pull_key();
        ok(self.try_close());
        assert_eq!(self.state().phase, SalePhase::Closed);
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
        let account = self.env.svm.get_account(&launch_record_pda(&self.mint))?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(LaunchRecord::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    /// Whether an account exists (holds lamports).
    pub fn exists(&self, address: &Pubkey) -> bool {
        self.env.svm.get_account(address).is_some_and(|account| account.lamports > 0)
    }

    /// The token's DAMM v2 pool, as DAMM v2 stores it.
    pub fn pool(&self) -> cp_amm::accounts::Pool {
        read_damm(&self.env, &self.addresses().pool)
    }

    /// The program-owned position, as DAMM v2 stores it.
    pub fn position(&self) -> cp_amm::accounts::Position {
        read_damm(&self.env, &self.addresses().position)
    }

    // ---------------------------------------------------------- a second token

    /// Runs `f` with `other` as this launchpad's token, then switches back:
    /// every helper then works on the other token, in the same world.
    pub fn as_token<R>(&mut self, other: &OtherToken, f: impl FnOnce(&mut Self) -> R) -> R {
        let owner = std::mem::replace(&mut self.owner, other.owner.insecure_clone());
        let mint = std::mem::replace(&mut self.mint, other.mint);
        let result = f(self);
        self.owner = owner;
        self.mint = mint;
        result
    }

    /// A second token in this world, number `number`, with one deposit per
    /// amount from new wallets. Its trusted sale stays open.
    pub fn other_token(&mut self, number: u32, deposits: &[u64]) -> (OtherToken, Vec<Keypair>) {
        let owner = Keypair::new();
        let (mint, result) = self.env.create_token(&owner.pubkey(), number);
        ok(result);
        let other = OtherToken { owner, mint: mint.pubkey() };
        let wallets = self.as_token(&other, |pad| deposits.iter().map(|amount| pad.deposit(*amount)).collect());
        (other, wallets)
    }

    /// The same, closed by its owner and launched on DLMM Pro by Bench's
    /// payer.
    pub fn other_live_token(&mut self, number: u32, deposits: &[u64]) -> (OtherToken, Vec<Keypair>) {
        let (other, wallets) = self.other_token(number, deposits);
        let payer = self.env.payer.insecure_clone();
        self.as_token(&other, |pad| {
            pad.close();
            super::dlmm::send_dlmm_launch(pad, &payer);
        });
        (other, wallets)
    }

    /// The same, closed by its owner and launched on DAMM v2 by Bench's
    /// payer.
    pub fn damm_other_live_token(&mut self, number: u32, deposits: &[u64]) -> (OtherToken, Vec<Keypair>) {
        let (other, wallets) = self.other_token(number, deposits);
        let payer = self.env.payer.insecure_clone();
        self.as_token(&other, |pad| {
            pad.close();
            send_launch(pad, &payer);
        });
        (other, wallets)
    }
}

/// Another token in a launchpad's world (`Launchpad::other_token`).
pub struct OtherToken {
    pub owner: Keypair,
    pub mint: Pubkey,
}

/// Reads one of DAMM v2's zero-copy accounts (8 bytes of discriminator, then
/// the struct as it lies in memory).
pub fn read_damm<T: bytemuck::AnyBitPattern>(env: &Env, address: &Pubkey) -> T {
    let account = env.svm.get_account(address).expect("a DAMM v2 account");
    assert_eq!(account.owner, CP_AMM, "not owned by DAMM v2");
    let size = std::mem::size_of::<T>();
    assert_eq!(account.data.len(), 8 + size, "unexpected account size");
    bytemuck::pod_read_unaligned(&account.data[8..8 + size])
}

/// Standard base64 with padding, as the runtime logs event data.
fn base64_padded(bytes: &[u8]) -> String {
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

/// The log line an `emit!` of `event` leaves: its data in base64.
fn event_line(event: &impl anchor_lang::Event) -> String {
    format!("Program data: {}", base64_padded(&event.data()))
}

/// Where in `logs` the program logged `event`, if it did.
pub fn event_position(logs: &[String], event: &impl anchor_lang::Event) -> Option<usize> {
    let line = event_line(event);
    logs.iter().position(|log| *log == line)
}

/// How often the program logged `event`.
pub fn times_logged(logs: &[String], event: &impl anchor_lang::Event) -> usize {
    let line = event_line(event);
    logs.iter().filter(|log| **log == line).count()
}

/// The transaction's logs carry `event`, exactly once.
#[track_caller]
pub fn logged(logs: &[String], event: &impl anchor_lang::Event) {
    assert_eq!(times_logged(logs, event), 1, "expected the event once; logs:\n{}", logs.join("\n"));
}

/// How many events (`Program data:` lines) the logs hold.
pub fn events(logs: &[String]) -> usize {
    logs.iter().filter(|log| log.starts_with("Program data: ")).count()
}

/// Sends `ix` after a compute-budget instruction, paid by `payer`: `ix` is
/// instruction 1.
pub fn send_with_budget(env: &mut Env, payer: &Keypair, ix: Instruction) -> TxResult {
    let tx = Transaction::new_signed_with_payer(
        &[compute_limit_ix(1_400_000), ix],
        Some(&payer.pubkey()),
        &[payer],
        env.svm.latest_blockhash(),
    );
    let result = env.svm.send_transaction(tx);
    env.svm.expire_blockhash();
    result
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

/// Tokens a buy of `net` lamports gets from the start of a pool whose range
/// runs from `sqrt_min_price` (a starting market cap of `m0` lamports) up to
/// DAMM v2's maximum price.
///
/// For a range without a top the curve is `supply * S / (M0 + S)`
/// (`docs/creator-withdrawal-model.md`, Template). The pool's range has one,
/// so the supply makes slightly more liquidity and the same SOL buys slightly
/// more: `supply * S / (M0 + S * (1 - sqrt_min / sqrt_max))`. For M0 = 50 SOL
/// that is at most 1.1 parts in 10^11 more (236 base units on a 10,000 SOL
/// presale).
pub fn curve_tokens_from(m0: u64, sqrt_min_price: u128, net: u64) -> u64 {
    // Lamports in units of 2^-40, so the small correction keeps its digits.
    const SCALE: u128 = 1 << 40;
    let net = u128::from(net);
    let top = mul_div_floor(net * sqrt_min_price, SCALE, bench::DAMM_MAX_SQRT_PRICE).unwrap();
    let denominator = (u128::from(m0) + net) * SCALE - top;
    let tokens = mul_div_floor(u128::from(SUPPLY) * net, SCALE, denominator).unwrap();
    u64::try_from(tokens).unwrap()
}

/// The same for the template (M0 = 50 SOL).
pub fn curve_tokens(net: u64) -> u64 {
    curve_tokens_from(M0, SQRT_MIN_PRICE, net)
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
