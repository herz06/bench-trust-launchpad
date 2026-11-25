//! Shared harness for the pull and the fee claims: the owner's approval,
//! what a pull or a claim moved, traders' wallets and the treasury. The
//! instructions themselves, and trading on the pool, are in `dlmm.rs`.

use super::launchpad::*;
use super::*;
use solana_sdk::account::Account;

/// The seed of the passkey `Launchpad::register_pull_key` registers.
pub const OWNER_PASSKEY: &str = "the owner's passkey";
/// A classic SPL token account.
pub const TOKEN_ACCOUNT_LEN: usize = 165;

pub fn pull_wsol_pda(mint: &Pubkey) -> Pubkey {
    pda(&[b"pull_wsol", mint.as_ref()], &PROGRAM_ID)
}

/// What a pull's approval signs: `"bench-pull-v1" ‖ program id ‖ mint ‖
/// counter ‖ expires_at`.
pub fn pull_preimage(mint: &Pubkey, counter: u64, expires_at: i64) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"bench-pull-v1");
    out.extend_from_slice(PROGRAM_ID.as_ref());
    out.extend_from_slice(mint.as_ref());
    out.extend_from_slice(&counter.to_le_bytes());
    out.extend_from_slice(&expires_at.to_le_bytes());
    out
}

/// A wallet with a token account and a wrapped-SOL account, to trade on the pool.
pub struct Trader {
    pub wallet: Keypair,
    pub tokens: Pubkey,
    pub wsol: Pubkey,
}

/// What a pull did, from the accounts.
pub struct PullOutcome {
    pub meta: TransactionMetadata,
    /// Lamports the owner's wallet gained.
    pub owner_gained: u64,
    /// Lamports `bench_fees` gained.
    pub bench_gained: u64,
    /// What the fee payer spent, the transaction's fee included.
    pub payer_spent: u64,
    /// Instructions in the trace, the top-level ones included.
    pub trace: usize,
}

/// What a fee claim or a collection did, from the accounts.
pub struct FeeOutcome {
    pub meta: TransactionMetadata,
    /// Lamports the owner's wallet gained.
    pub owner_gained: u64,
    /// Lamports `bench_fees` gained.
    pub bench_gained: u64,
    /// Lamports the pool's SOL account paid out: the position's fees, as
    /// DLMM Pro counted them.
    pub pool_paid: u64,
    /// The token's SOL vault before and after.
    pub vault_before: u64,
    pub vault_after: u64,
    /// What Bench's payer spent, the transaction's fee included.
    pub payer_spent: u64,
    /// Instructions in the trace, the top-level one included.
    pub trace: usize,
}

fn token_account_bytes(mint: &Pubkey, owner: &Pubkey, amount: u64, native_rent: Option<u64>) -> Vec<u8> {
    let mut data = vec![0u8; TOKEN_ACCOUNT_LEN];
    data[0..32].copy_from_slice(mint.as_ref());
    data[32..64].copy_from_slice(owner.as_ref());
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1; // initialized
    if let Some(rent) = native_rent {
        data[109..113].copy_from_slice(&1u32.to_le_bytes());
        data[113..121].copy_from_slice(&rent.to_le_bytes());
    }
    data
}

impl Launchpad {
    /// The owner's approval of a pull at `counter`, signed by `passkey`.
    pub fn pull_approval_at(&self, passkey: &SoftPasskey, mint: &Pubkey, counter: u64, opts: &Opts) -> (Instruction, PasskeyApproval) {
        let expires_at = self.env.now() + opts.expires_in;
        let challenge = sha256(&pull_preimage(mint, counter, expires_at));
        sign_challenge(passkey, &challenge, expires_at, opts)
    }

    /// The owner's approval of their next pull, by their registered passkey.
    pub fn pull_approval(&self, opts: &Opts) -> (Instruction, PasskeyApproval) {
        let counter = self.env.pull_keys(&self.owner.pubkey()).map(|keys| keys.counter).unwrap_or(0);
        self.pull_approval_at(&SoftPasskey::from_seed(OWNER_PASSKEY), &self.mint, counter, opts)
    }

    /// The owner's wallet holds exactly `lamports`, as if they had sent the
    /// rest out or been sent some.
    pub fn set_owner_balance(&mut self, lamports: u64) {
        let owner = self.owner.pubkey();
        let mut wallet = self.env.svm.get_account(&owner).unwrap_or_default();
        wallet.lamports = lamports;
        self.env.svm.set_account(owner, wallet).unwrap();
    }

    /// What waits for the owner in the token's SOL vault: everything above
    /// its rent minimum.
    pub fn waiting(&self) -> u64 {
        self.env.balance(&sale_vault_pda(&self.mint)) - self.env.rent_exempt(0)
    }

    /// The admin sets a treasury, which also creates `bench_fees`.
    pub fn set_treasury(&mut self) -> Pubkey {
        let treasury = Pubkey::new_unique();
        let admin = self.env.admin.insecure_clone();
        ok(self.env.send(&[set_treasury_ix(&admin.pubkey(), &treasury)], &[&admin]));
        treasury
    }

    // ---------------------------------------------------------- trading

    /// A funded wallet with an empty token account and an empty wrapped-SOL account.
    pub fn trader(&mut self) -> Trader {
        let wallet = Keypair::new();
        self.env.svm.airdrop(&wallet.pubkey(), 10 * LAMPORTS_PER_SOL).unwrap();
        let rent = self.env.rent_exempt(TOKEN_ACCOUNT_LEN);
        let tokens = Pubkey::new_unique();
        let wsol = Pubkey::new_unique();
        for (address, mint, native) in [(tokens, self.mint, None), (wsol, WSOL, Some(rent))] {
            self.env
                .svm
                .set_account(
                    address,
                    Account {
                        lamports: rent,
                        data: token_account_bytes(&mint, &wallet.pubkey(), 0, native),
                        owner: TOKEN_PROGRAM_ID,
                        executable: false,
                        rent_epoch: u64::MAX,
                    },
                )
                .unwrap();
        }
        Trader { wallet, tokens, wsol }
    }

    /// Puts `lamports` more wrapped SOL into the trader's account, as wrapping would.
    pub fn fund_wsol(&mut self, trader: &Trader, lamports: u64) {
        let mut account = self.env.svm.get_account(&trader.wsol).unwrap();
        let amount = u64::from_le_bytes(account.data[64..72].try_into().unwrap()) + lamports;
        account.data[64..72].copy_from_slice(&amount.to_le_bytes());
        account.lamports += lamports;
        self.env.svm.set_account(trader.wsol, account).unwrap();
    }
}
