//! Shared harness for the pull, `reseed` and the fee claims: the owner's
//! approval and the instructions, traders who buy and sell on the token's
//! DAMM v2 pool, and an outsider who adds liquidity of their own.

use super::launchpad::*;
use super::*;
use bench::cp_amm;
use bench::math::{mul_div_floor, token_only_liquidity};
use solana_sdk::account::Account;

/// The seed of the passkey `Launchpad::register_pull_key` registers.
pub const OWNER_PASSKEY: &str = "the owner's passkey";
/// A classic SPL token account.
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// DAMM v2 swap modes.
pub const EXACT_IN: u8 = 0;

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
    /// Lamports the pool's SOL vault paid out: the position's fees, as DAMM
    /// v2 counted them.
    pub pool_paid: u64,
    /// The token's SOL vault before and after.
    pub vault_before: u64,
    pub vault_after: u64,
    /// What Bench's payer spent, the transaction's fee included.
    pub payer_spent: u64,
    /// Instructions in the trace, the top-level one included.
    pub trace: usize,
}

/// The one event of type `T` in a transaction's logs.
#[track_caller]
pub fn event_of<T>(logs: &[String]) -> T
where
    T: anchor_lang::Event + anchor_lang::Discriminator + anchor_lang::AnchorDeserialize,
{
    let found: Vec<T> = logs
        .iter()
        .filter_map(|log| log.strip_prefix("Program data: "))
        .map(decode_base64)
        .filter(|bytes| bytes.starts_with(T::DISCRIMINATOR))
        .map(|bytes| T::deserialize(&mut &bytes[T::DISCRIMINATOR.len()..]).unwrap())
        .collect();
    assert_eq!(found.len(), 1, "expected the event once; logs:\n{}", logs.join("\n"));
    found.into_iter().next().unwrap()
}

/// Standard base64, as the runtime logs event data.
pub fn decode_base64(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in text.bytes().filter(|b| *b != b'=') {
        let value = ALPHABET.iter().position(|a| *a == byte).expect("base64") as u32;
        buffer = (buffer << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    out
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

    pub fn withdraw_all_ix(&self, payer: &Pubkey, approval: PasskeyApproval) -> Instruction {
        let a = self.addresses();
        let owner = self.owner.pubkey();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::WithdrawAll {
                payer: *payer,
                owner,
                global: global_pda(),
                pull_keys: pull_keys_pda(&owner),
                token_state: token_state_pda(&owner),
                launch_record: a.launch_record,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                bench_fees: bench_fees_pda(),
                pool_authority: a.pool_authority,
                pool: a.pool,
                position: a.position,
                position_nft_account: a.position_nft_account,
                damm_token_a_vault: a.damm_token_a_vault,
                damm_token_b_vault: a.damm_token_b_vault,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                damm_event_authority: a.event_authority,
                damm_program: CP_AMM,
                instructions: INSTRUCTIONS_SYSVAR_ID,
            }
            .to_account_metas(None),
            data: bench::instruction::WithdrawAll { approval }.data(),
        }
    }

    pub fn reseed_ix(&self, payer: &Pubkey) -> Instruction {
        let a = self.addresses();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::Reseed {
                payer: *payer,
                token_state: token_state_pda(&self.owner.pubkey()),
                launch_record: a.launch_record,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                pool_authority: a.pool_authority,
                pool: a.pool,
                position: a.position,
                position_nft_account: a.position_nft_account,
                damm_token_a_vault: a.damm_token_a_vault,
                damm_token_b_vault: a.damm_token_b_vault,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                damm_event_authority: a.event_authority,
                damm_program: CP_AMM,
            }
            .to_account_metas(None),
            data: bench::instruction::Reseed {}.data(),
        }
    }

    /// The pull as Bench sends it: the passkey check, then `withdraw_all`,
    /// paid by Bench's payer and signed by the owner. `withdraw_all` is
    /// instruction 1.
    pub fn try_pull_with(&mut self, opts: &Opts) -> TxResult {
        let (check, approval) = self.pull_approval(opts);
        let owner = self.owner.insecure_clone();
        let ix = self.withdraw_all_ix(&self.env.payer.pubkey(), approval);
        self.env.send(&[check, ix], &[&owner])
    }

    pub fn try_pull(&mut self) -> TxResult {
        self.try_pull_with(&Opts::default())
    }

    /// A pull that must land, with what it moved.
    #[track_caller]
    pub fn pull(&mut self) -> PullOutcome {
        let owner = self.owner.pubkey();
        let payer = self.env.payer.pubkey();
        let (owner_before, bench_before, payer_before) =
            (self.env.balance(&owner), self.env.balance(&bench_fees_pda()), self.env.balance(&payer));
        let meta = ok(self.try_pull());
        let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
        PullOutcome {
            owner_gained: self.env.balance(&owner) - owner_before,
            bench_gained: self.env.balance(&bench_fees_pda()) - bench_before,
            // Never negative in practice; a gift to the wrapped-SOL account's
            // address can leave the payer with more than before.
            payer_spent: payer_before.saturating_sub(self.env.balance(&payer)),
            trace: 2 + inner,
            meta,
        }
    }

    pub fn claim_fees_ix(&self, payer: &Pubkey) -> Instruction {
        let a = self.addresses();
        let owner = self.owner.pubkey();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::ClaimFees {
                payer: *payer,
                owner,
                token_state: token_state_pda(&owner),
                launch_record: a.launch_record,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                bench_fees: bench_fees_pda(),
                pool_authority: a.pool_authority,
                pool: a.pool,
                position: a.position,
                position_nft_account: a.position_nft_account,
                damm_token_a_vault: a.damm_token_a_vault,
                damm_token_b_vault: a.damm_token_b_vault,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                damm_event_authority: a.event_authority,
                damm_program: CP_AMM,
            }
            .to_account_metas(None),
            data: bench::instruction::ClaimFees {}.data(),
        }
    }

    pub fn collect_fees_ix(&self, payer: &Pubkey) -> Instruction {
        let a = self.addresses();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::CollectFees {
                payer: *payer,
                token_state: token_state_pda(&self.owner.pubkey()),
                launch_record: a.launch_record,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                bench_fees: bench_fees_pda(),
                pool_authority: a.pool_authority,
                pool: a.pool,
                position: a.position,
                position_nft_account: a.position_nft_account,
                damm_token_a_vault: a.damm_token_a_vault,
                damm_token_b_vault: a.damm_token_b_vault,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                damm_event_authority: a.event_authority,
                damm_program: CP_AMM,
            }
            .to_account_metas(None),
            data: bench::instruction::CollectFees {}.data(),
        }
    }

    /// The owner's claim as Bench relays it: paid by Bench's payer, signed by
    /// the owner.
    pub fn try_claim(&mut self) -> TxResult {
        let owner = self.owner.insecure_clone();
        let ix = self.claim_fees_ix(&self.env.payer.pubkey());
        self.env.send(&[ix], &[&owner])
    }

    /// `collect_fees`, sent by Bench's payer alone.
    pub fn try_collect(&mut self) -> TxResult {
        let ix = self.collect_fees_ix(&self.env.payer.pubkey());
        self.env.send(&[ix], &[])
    }

    /// A claim that must land, with what it moved.
    #[track_caller]
    pub fn claim(&mut self) -> FeeOutcome {
        self.fee_outcome(|pad| pad.try_claim())
    }

    /// A collection that must land, with what it moved.
    #[track_caller]
    pub fn collect(&mut self) -> FeeOutcome {
        self.fee_outcome(|pad| pad.try_collect())
    }

    /// Sends a claim or a collection that must land and measures it.
    #[track_caller]
    pub fn fee_outcome(&mut self, send: impl FnOnce(&mut Self) -> TxResult) -> FeeOutcome {
        let owner = self.owner.pubkey();
        let payer = self.env.payer.pubkey();
        let sale_vault = sale_vault_pda(&self.mint);
        let pool_sol = self.addresses().damm_token_b_vault;
        let (owner_before, bench_before, payer_before, vault_before, pool_before) = (
            self.env.balance(&owner),
            self.env.balance(&bench_fees_pda()),
            self.env.balance(&payer),
            self.env.balance(&sale_vault),
            self.token_amount(&pool_sol),
        );
        let meta = ok(send(self));
        let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
        FeeOutcome {
            owner_gained: self.env.balance(&owner) - owner_before,
            bench_gained: self.env.balance(&bench_fees_pda()) - bench_before,
            pool_paid: pool_before - self.token_amount(&pool_sol),
            vault_before,
            vault_after: self.env.balance(&sale_vault),
            payer_spent: payer_before.saturating_sub(self.env.balance(&payer)),
            trace: 1 + inner,
            meta,
        }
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

    /// Sends `ixs` in a transaction that `wallet` alone pays for and signs.
    pub fn send_as(&mut self, wallet: &Keypair, ixs: &[Instruction]) -> TxResult {
        let tx = Transaction::new_signed_with_payer(
            ixs,
            Some(&wallet.pubkey()),
            &[wallet],
            self.env.svm.latest_blockhash(),
        );
        let result = self.env.svm.send_transaction(tx);
        self.env.svm.expire_blockhash();
        result
    }

    /// A token launched on DAMM v2 with 200 SOL, a holder who bought for 150
    /// SOL, and an outsider who bought for 40 SOL and put those tokens, with
    /// SOL of their own, into a position in Bench's pool. Returns the holder,
    /// the outsider and the outsider's position.
    pub fn damm_with_outside_liquidity() -> (Self, Trader, Trader, Pubkey) {
        let (mut pad, _) = Self::damm_live(&[200 * LAMPORTS_PER_SOL]);
        let holder = pad.trader();
        pad.buy(&holder, 150 * LAMPORTS_PER_SOL);
        let outsider = pad.trader();
        let tokens = pad.buy(&outsider, 40 * LAMPORTS_PER_SOL);
        // The liquidity those tokens are worth at the current price, a little
        // less so rounding can't ask for more than the outsider holds.
        let pool = pad.pool();
        let liquidity = token_only_liquidity(tokens, pool.sqrt_price, pool.sqrt_max_price).unwrap() / 100 * 99;
        pad.fund_wsol(&outsider, 1_000 * LAMPORTS_PER_SOL);
        let position = pad.add_outside_liquidity(&outsider, liquidity);
        (pad, holder, outsider, position)
    }

    /// `reseed`, sent by Bench's payer alone.
    pub fn try_reseed(&mut self) -> TxResult {
        let ix = self.reseed_ix(&self.env.payer.pubkey());
        self.env.send(&[ix], &[])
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

    pub fn swap_ix(&self, trader: &Trader, input: Pubkey, output: Pubkey, amount: u64) -> Instruction {
        let a = self.addresses();
        Instruction {
            program_id: CP_AMM,
            accounts: cp_amm::client::accounts::Swap2 {
                pool_authority: a.pool_authority,
                pool: a.pool,
                input_token_account: input,
                output_token_account: output,
                token_a_vault: a.damm_token_a_vault,
                token_b_vault: a.damm_token_b_vault,
                token_a_mint: self.mint,
                token_b_mint: WSOL,
                payer: trader.wallet.pubkey(),
                token_a_program: TOKEN_PROGRAM_ID,
                token_b_program: TOKEN_PROGRAM_ID,
                referral_token_account: None,
                event_authority: a.event_authority,
                program: CP_AMM,
            }
            .to_account_metas(None),
            data: cp_amm::client::args::Swap2 {
                _params: cp_amm::types::SwapParameters2 { amount_0: amount, amount_1: 0, swap_mode: EXACT_IN },
            }
            .data(),
        }
    }

    /// The trader buys with `lamports`; returns the tokens bought.
    #[track_caller]
    pub fn buy(&mut self, trader: &Trader, lamports: u64) -> u64 {
        self.fund_wsol(trader, lamports);
        let before = self.token_amount(&trader.tokens);
        let ix = self.swap_ix(trader, trader.wsol, trader.tokens, lamports);
        ok(send_with_budget(&mut self.env, &trader.wallet, ix));
        self.token_amount(&trader.tokens) - before
    }

    /// The trader sells `tokens`; returns the lamports received.
    #[track_caller]
    pub fn sell(&mut self, trader: &Trader, tokens: u64) -> u64 {
        let before = self.token_amount(&trader.wsol);
        ok(self.try_sell(trader, tokens));
        self.token_amount(&trader.wsol) - before
    }

    pub fn try_sell(&mut self, trader: &Trader, tokens: u64) -> TxResult {
        let ix = self.swap_ix(trader, trader.tokens, trader.wsol, tokens);
        send_with_budget(&mut self.env, &trader.wallet, ix)
    }

    /// The trader opens a position of their own in the pool and adds
    /// `liquidity` to it, from their tokens and their wrapped SOL. Returns the
    /// position.
    #[track_caller]
    pub fn add_outside_liquidity(&mut self, trader: &Trader, liquidity: u128) -> Pubkey {
        let (result, position) = self.try_add_outside_liquidity(trader, liquidity);
        ok(result);
        position
    }

    /// The trader opens a position in the token's pool and adds `liquidity`
    /// to it from their tokens and wrapped SOL; the result and the position.
    pub fn try_add_outside_liquidity(&mut self, trader: &Trader, liquidity: u128) -> (TxResult, Pubkey) {
        let a = self.addresses();
        let nft_mint = Keypair::new();
        let nft_account = pda(&[b"position_nft_account", nft_mint.pubkey().as_ref()], &CP_AMM);
        let position = pda(&[b"position", nft_mint.pubkey().as_ref()], &CP_AMM);
        let wallet = trader.wallet.pubkey();
        let create = Instruction {
            program_id: CP_AMM,
            accounts: cp_amm::client::accounts::CreatePosition {
                owner: wallet,
                position_nft_mint: nft_mint.pubkey(),
                position_nft_account: nft_account,
                pool: a.pool,
                position,
                pool_authority: a.pool_authority,
                payer: wallet,
                token_program: TOKEN_2022,
                system_program: SYSTEM_PROGRAM_ID,
                event_authority: a.event_authority,
                program: CP_AMM,
            }
            .to_account_metas(None),
            data: cp_amm::client::args::CreatePosition {}.data(),
        };
        let add = Instruction {
            program_id: CP_AMM,
            accounts: cp_amm::client::accounts::AddLiquidity {
                pool: a.pool,
                position,
                token_a_account: trader.tokens,
                token_b_account: trader.wsol,
                token_a_vault: a.damm_token_a_vault,
                token_b_vault: a.damm_token_b_vault,
                token_a_mint: self.mint,
                token_b_mint: WSOL,
                position_nft_account: nft_account,
                signer: wallet,
                token_a_program: TOKEN_PROGRAM_ID,
                token_b_program: TOKEN_PROGRAM_ID,
                event_authority: a.event_authority,
                program: CP_AMM,
            }
            .to_account_metas(None),
            data: cp_amm::client::args::AddLiquidity {
                params: cp_amm::types::AddLiquidityParameters {
                    liquidity_delta: liquidity,
                    token_a_amount_threshold: u64::MAX,
                    token_b_amount_threshold: u64::MAX,
                },
            }
            .data(),
        };
        let tx = Transaction::new_signed_with_payer(
            &[compute_limit_ix(1_400_000), create, add],
            Some(&wallet),
            &[&trader.wallet, &nft_mint],
            self.env.svm.latest_blockhash(),
        );
        let result = self.env.svm.send_transaction(tx);
        self.env.svm.expire_blockhash();
        (result, position)
    }

    /// Vault tokens a sale would take to bring the pool's price down to its
    /// minimum: `liquidity * (price - min) / (price * min)`, rounded down.
    pub fn tokens_to_minimum(&self) -> u64 {
        let pool = self.pool();
        let gap = pool.sqrt_price - pool.sqrt_min_price;
        let per_price = mul_div_floor(pool.liquidity, gap, pool.sqrt_price).unwrap();
        u64::try_from(per_price / pool.sqrt_min_price).unwrap()
    }
}
