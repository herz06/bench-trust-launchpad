//! Shared harness for the close, the launch and the payout: a token with
//! deposits in a world whose launches go to Meteora DLMM Pro, the only AMM
//! the program knows (`Launchpad::new`, `Launchpad::live`; the DLMM Pro side
//! is in `dlmm.rs`). The admin opens launches with the treasury and one
//! `set_dlmm_template`.

use super::*;
use anchor_lang::{AccountDeserialize, AccountSerialize};
use bench::{Global, LaunchRecord, SalePhase, Ticket, TokenState};
use solana_sdk::{account::Account, hash::Hash, message::v1};

pub const TOKEN_2022: Pubkey = anchor_spl::token_2022::ID;
pub const COMPUTE_BUDGET: Pubkey = anchor_lang::prelude::pubkey!("ComputeBudget111111111111111111111111111111");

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

/// Makes sure the native mint (wrapped SOL), the pair's other mint in every
/// pool, exists.
pub fn add_native_mint(env: &mut Env) {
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

/// The accounts of `freeze_template` and `open_launches`: the template's
/// account is one of them.
fn launch_settings_accounts(admin: &Pubkey) -> Vec<AccountMeta> {
    bench::accounts::ChangeLaunchSettings {
        admin: *admin,
        global: global_pda(),
        dlmm_settings: super::dlmm::dlmm_settings_pda(),
    }
    .to_account_metas(None)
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
            instructions: INSTRUCTIONS_SYSVAR_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::CloseSale {}.data(),
    }
}

/// `close_sale` as the owner sends it.
pub fn close_sale_ix(owner: &Pubkey) -> Instruction {
    close_sale_ix_for(owner, owner, owner)
}

/// A token with its trusted sale open.
pub struct Launchpad {
    pub env: Env,
    /// Bench's approval key.
    pub approver: Keypair,
    /// The token's owner.
    pub owner: Keypair,
    pub mint: Pubkey,
    /// The orders placed, with their levels (`fill.rs`).
    pub orders: super::fill::PlacedOrders,
}

impl Launchpad {
    /// A token (TT 31) whose owner can close: the admin has opened launches
    /// (`open_launches`).
    pub fn new() -> Self {
        let mut pad = Self::before_launches(31);
        pad.open_launches();
        pad
    }

    /// Token `number` as at go-live: its trusted sale takes deposits, but no
    /// launch setting is set and launches aren't open. The native mint is
    /// there; DLMM Pro isn't loaded yet.
    pub fn before_launches(number: u32) -> Self {
        let mut env = Env::tokens();
        add_native_mint(&mut env);
        let approver = Keypair::new_from_array(sha256(b"bench-test-approval-key"));
        let admin = env.admin.insecure_clone();
        ok(env.send(&[set_approval_signer_ix(&admin.pubkey(), &approver.pubkey())], &[&admin]));
        let owner = Keypair::new();
        let (mint, result) = env.create_token(&owner.pubkey(), number);
        ok(result);
        Self { env, approver, owner, mint: mint.pubkey(), orders: Default::default() }
    }

    /// DLMM Pro is loaded; the admin sets the planned template (M0 = 100 SOL
    /// at tick spacing 32), Bench's config and a treasury, and opens
    /// launches: all that opening them and a launch need.
    pub fn open_launches(&mut self) {
        let admin = self.env.admin.pubkey();
        self.open_launches_with(super::dlmm::planned_dlmm_template_ix(&admin));
    }

    /// The same with the template `set_dlmm_template` (an instruction the
    /// admin signs) sets. The template is frozen first, as `open_launches`
    /// requires (the first review's H017, 2026-11-27).
    pub fn open_launches_with(&mut self, set_dlmm_template: Instruction) {
        let admin = self.env.admin.insecure_clone();
        super::dlmm::load_dlmm_program(&mut self.env);
        ok(self.env.send(&[set_dlmm_template], &[&admin]));
        self.set_dlmm_config();
        self.set_treasury();
        ok(self.env.send(&[freeze_template_ix(&admin.pubkey())], &[&admin]));
        ok(self.env.send(&[open_launches_ix(&admin.pubkey())], &[&admin]));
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
        let mut pad = Self::before_launches(31);
        let admin = pad.env.admin.insecure_clone();
        super::dlmm::load_dlmm_program(&mut pad.env);
        ok(pad.env.send(&[super::dlmm::planned_dlmm_template_ix(&admin.pubkey())], &[&admin]));
        pad.set_dlmm_config();
        pad.rewrite::<Global>(global_pda(), |global| global.launches_open = true);
        assert!(!pad.env.global().has_treasury());
        let wallets = deposits.iter().map(|amount| pad.deposit(*amount)).collect();
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        super::dlmm::send_dlmm_launch(&mut pad, &payer);
        assert!(!pad.exists(&bench_fees_pda()));
        (pad, wallets)
    }

    /// The admin sets Bench's config (`set_dlmm_config`), which DLMM Pro
    /// holds once it is loaded (`load_dlmm_program`). The template comes
    /// first: its account holds the setting.
    pub fn set_dlmm_config(&mut self) {
        let admin = self.env.admin.insecure_clone();
        let ix = super::dlmm::set_dlmm_config_ix(&admin.pubkey(), &super::dlmm::dlmm_config());
        ok(self.env.send(&[ix], &[&admin]));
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

    /// `wallet` deposits `amount` with a fresh approval (10 minutes), its
    /// order sealed at its level (`set_level`; no limit unless set).
    pub fn deposit_from(&mut self, wallet: &Keypair, amount: u64) -> TxResult {
        let expires_at = self.env.now() + 600;
        let seal = self.seal_of(&wallet.pubkey());
        self.orders.wallets.push((self.mint, wallet.pubkey()));
        let approval = signed_ed25519_ix(
            &self.approver,
            &approval_preimage_sealed(&PROGRAM_ID, &wallet.pubkey(), &self.mint, expires_at, &seal),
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
}

/// Another token in a launchpad's world (`Launchpad::other_token`).
pub struct OtherToken {
    pub owner: Keypair,
    pub mint: Pubkey,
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
