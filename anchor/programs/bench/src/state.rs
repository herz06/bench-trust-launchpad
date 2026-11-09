use anchor_lang::prelude::*;

use crate::error::BenchError;
use crate::{CLOSE_LAPSE, MAX_ORIGIN_LEN, MAX_PULL_KEYS, PASSKEY_LEN, RECOVERY_DELAY};

/// Bench's settings, one account per program (`["global"]`).
#[account]
pub struct Global {
    /// May change the settings; Bench's admin multisig on mainnet.
    pub admin: Pubkey,
    /// Length of `passkey_origin` in bytes.
    pub passkey_origin_len: u8,
    /// Bench's site, e.g. `https://bench.markets`: every passkey approval's
    /// clientDataJSON must name it as its origin. Zero-padded.
    pub passkey_origin: [u8; MAX_ORIGIN_LEN],
    pub bump: u8,
    /// Bench's payer: `create_token` needs its signature, so no token can
    /// appear any other way. All zero (unset) until the admin sets it with
    /// `set_bench_payer`; a Global from before this field existed reads as unset.
    pub bench_payer: Pubkey,
    /// The key whose Ed25519 approvals `presale_deposit` requires: Bench's
    /// backend signs one for each deposit by a connection. All zero (unset)
    /// until the admin sets it with `set_approval_signer`; a Global from before
    /// this field existed reads as unset, and deposits are refused until then.
    pub approval_signer: Pubkey,
    /// The launch switch: off at deployment, turned on once by the admin with
    /// `open_launches`, and never off again. Owners can close their trusted
    /// sale only while it's on. A Global from before this field reads as off.
    pub launches_open: bool,
    /// Once set (`freeze_template`), the template below can't change again.
    pub template_frozen: bool,
    /// Bench's dedicated DAMM v2 config, whose pool creator authority is this
    /// program's PDA `["damm_pool_creator"]`. All zero (unset) until the admin
    /// sets it with `set_damm_config`.
    pub damm_config: Pubkey,
    /// The template's starting market cap M0, in lamports. 0 while unset.
    pub starting_market_cap: u64,
    /// The starting price as DAMM v2 stores it: floor(sqrt(M0 / supply) * 2^64),
    /// in lamports per base unit. Checked against M0 when it's set.
    pub sqrt_min_price: u128,
    /// Liquidity of the token-only launch position holding the full supply
    /// between `sqrt_min_price` and DAMM v2's maximum price. Computed by the
    /// program when the template is set.
    pub launch_liquidity: u128,
    /// The fee scheduler's `sqrt_price_step_bps`, derived from M0
    /// (`docs/fee-schedule.md`). Checked against M0 when it's set.
    pub fee_sqrt_price_step_bps: u32,
    /// Room for later steps' settings, so they can be added without resizing
    /// the account. All zero for now.
    pub reserved: [u8; 114],
}

impl Global {
    /// 362 bytes.
    pub const SPACE: usize =
        8 + 32 + 1 + MAX_ORIGIN_LEN + 1 + 32 + 32 + 1 + 1 + 32 + 8 + 16 + 16 + 4 + 114;

    /// Whether the admin has set Bench's DAMM v2 config.
    pub fn has_damm_config(&self) -> bool {
        self.damm_config != Pubkey::default()
    }

    /// Whether the admin has set the template (M0 and what derives from it).
    pub fn has_template(&self) -> bool {
        self.starting_market_cap != 0 && self.sqrt_min_price != 0 && self.launch_liquidity != 0
    }

    /// Whether the admin has set Bench's payer.
    pub fn has_bench_payer(&self) -> bool {
        self.bench_payer != Pubkey::default()
    }

    /// Whether the admin has set the approval signer.
    pub fn has_approval_signer(&self) -> bool {
        self.approval_signer != Pubkey::default()
    }

    /// The origin passkey approvals must come from.
    pub fn origin(&self) -> &[u8] {
        &self.passkey_origin[..usize::from(self.passkey_origin_len).min(MAX_ORIGIN_LEN)]
    }

    /// Sets the origin: 1–64 printable ASCII characters, without spaces,
    /// quotes or backslashes (it is compared inside clientDataJSON).
    pub fn set_origin(&mut self, origin: &[u8]) -> Result<()> {
        require!(
            !origin.is_empty()
                && origin.len() <= MAX_ORIGIN_LEN
                && origin
                    .iter()
                    .all(|&b| (0x21..=0x7e).contains(&b) && b != b'"' && b != b'\\'),
            BenchError::InvalidOrigin
        );
        self.passkey_origin = [0u8; MAX_ORIGIN_LEN];
        self.passkey_origin[..origin.len()].copy_from_slice(origin);
        self.passkey_origin_len = origin.len() as u8;
        Ok(())
    }
}

/// An owner's pull keys: the passkeys (compressed P-256 public keys) that can
/// approve a pull of their liquidity, one account per owner wallet
/// (`["pull_keys", wallet]`). Never empty once created.
#[account]
pub struct PullKeys {
    /// The owner's wallet (the member's Turnkey wallet).
    pub owner: Pubkey,
    /// Registered keys; the first `key_count` are in use, the rest are zero.
    pub keys: [[u8; PASSKEY_LEN]; MAX_PULL_KEYS],
    pub key_count: u8,
    /// Increases with every key change and every pull. Each passkey approval
    /// names its value, so an approval works only once.
    pub counter: u64,
    /// The replacement set by `start_pull_key_recovery`, while one is pending.
    pub recovery_key: [u8; PASSKEY_LEN],
    /// Unix time the pending recovery started; 0 when none is pending.
    pub recovery_started_at: i64,
    pub bump: u8,
}

/// Where a token's trusted sale stands: `Open` from token creation on, `Closed`
/// by the owner's `close_sale`, `Live` once `launch` has run.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SalePhase {
    /// The trusted sale takes deposits and withdrawals.
    Open,
    /// The owner closed the sale: the amount is frozen and `launch` may run.
    /// If it hasn't 7 days after `closed_at`, the close lapses and the sale
    /// counts as open again.
    Closed,
    /// Launched: the pool exists and the token trades. Final.
    Live,
}

/// A member's token, one per owner wallet (`["token_state", wallet]`).
/// Fixed-size fields only, so offsets stay stable for memcmp filters:
/// `owner` at 8, `mint` at 40, `number` at 72.
#[account]
pub struct TokenState {
    /// The owner's wallet (the member's Turnkey wallet). Never a signer at creation.
    pub owner: Pubkey,
    /// The token's mint: classic SPL Token, 6 decimals, fixed supply.
    pub mint: Pubkey,
    /// The token number from sign-up; the name is `TT <number>`.
    pub number: u32,
    pub phase: SalePhase,
    /// Unix time the token was created (its trusted sale opened).
    pub created_at: i64,
    pub bump: u8,
    /// Bump of the token vault `["token_vault", mint]`, which holds the supply.
    pub token_vault_bump: u8,
    /// Bump of the trusted-sale SOL vault `["sale_vault", mint]`.
    pub sale_vault_bump: u8,
    /// Lamports deposited into the trusted sale and not taken back: the sum
    /// of the tickets. The vault also holds its rent and any SOL sent to it
    /// directly, neither of which counts.
    pub presale_total: u64,
    /// Tickets holding more than 0.
    pub depositors: u32,
    /// Unix time of the owner's `close_sale`; 0 while the sale is open. A token
    /// state from before this field existed reads as 0.
    pub closed_at: i64,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 44],
}

impl TokenState {
    /// 152 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 4 + 1 + 8 + 1 + 1 + 1 + 8 + 4 + 8 + 44;
    /// Offset of `mint`, for memcmp filters (mint → token state).
    pub const MINT_OFFSET: usize = 40;

    /// Whether the owner's close has lapsed by `now`: the sale is `Closed` and
    /// the token hasn't launched `CLOSE_LAPSE` (7 days) after `closed_at`.
    pub fn close_lapsed(&self, now: i64) -> bool {
        self.phase == SalePhase::Closed && now >= self.closed_at.saturating_add(CLOSE_LAPSE)
    }

    /// Reopens a sale whose close has lapsed: depositors can withdraw again,
    /// connections can deposit, and the owner can close again later. Every
    /// instruction that needs an open sale calls this first, so nobody has to
    /// send a transaction to reopen it. Returns whether it reopened.
    pub fn settle_lapse(&mut self, now: i64) -> bool {
        if !self.close_lapsed(now) {
            return false;
        }
        self.phase = SalePhase::Open;
        self.closed_at = 0;
        true
    }
}

/// One token per number (`["token_number", number as u32 LE]`): which mint
/// carries the name `TT <number>`.
#[account]
pub struct TokenNumber {
    pub mint: Pubkey,
    pub bump: u8,
}

impl TokenNumber {
    /// 41 bytes.
    pub const SPACE: usize = 8 + 32 + 1;
}

/// A connection's deposit in one token's trusted sale (`["ticket", mint,
/// depositor]`). Created by their first deposit (Bench's payer pays the rent),
/// added to by later ones, emptied by `presale_withdraw`. It also remembers
/// the last approval used, so no approval works twice; it closes (refunding
/// the rent to Bench's payer) once it's empty and that approval has expired.
#[account]
pub struct Ticket {
    /// The depositing connection's wallet.
    pub depositor: Pubkey,
    /// The token whose trusted sale this is.
    pub mint: Pubkey,
    /// Lamports deposited and not taken back.
    pub amount: u64,
    /// Expiry of the last approval a deposit used; the next must expire later.
    pub last_approval_expires_at: i64,
    pub bump: u8,
    /// Room for the payout (step 5). All zero for now.
    pub reserved: [u8; 32],
}

impl Ticket {
    /// 121 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 8 + 1 + 32;
}

/// A launched token's pool and position, one per mint (`["launch", mint]`),
/// created by `launch`. Later steps (the pull, fee claims) pin the pool and
/// the position against it.
#[account]
pub struct LaunchRecord {
    /// The token's mint.
    pub mint: Pubkey,
    /// The token's DAMM v2 pool, created through Bench's config.
    pub pool: Pubkey,
    /// The program-owned position (its NFT belongs to the token state).
    pub position: Pubkey,
    /// Unix time of the launch.
    pub launched_at: i64,
    /// Tokens the presale swap bought: the depositors' tokens, paid out as
    /// `floor(deposit * tokens_bought / presale_total)` each.
    pub tokens_bought: u64,
    /// Tickets not paid out yet.
    pub unpaid_tickets: u32,
    pub bump: u8,
    /// Bump of the payout vault `["payout_vault", mint]`.
    pub payout_vault_bump: u8,
    /// Bump of the position NFT mint `["position_nft_mint", mint]`.
    pub position_nft_mint_bump: u8,
    /// Room for later steps. All zero for now.
    pub reserved: [u8; 64],
}

impl LaunchRecord {
    /// 191 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 32 + 8 + 8 + 4 + 1 + 1 + 1 + 64;
}

const _: () = assert!(Global::SPACE == 362);
const _: () = assert!(LaunchRecord::SPACE == 191);
const _: () = assert!(PullKeys::SPACE == 223);
const _: () = assert!(TokenState::SPACE == 152);
const _: () = assert!(TokenNumber::SPACE == 41);
const _: () = assert!(Ticket::SPACE == 121);

impl PullKeys {
    /// 223 bytes.
    pub const SPACE: usize =
        8 + 32 + PASSKEY_LEN * MAX_PULL_KEYS + 1 + 8 + PASSKEY_LEN + 8 + 1;

    /// The registered keys.
    pub fn registered(&self) -> &[[u8; PASSKEY_LEN]] {
        &self.keys[..usize::from(self.key_count).min(MAX_PULL_KEYS)]
    }

    pub fn is_registered(&self, key: &[u8; PASSKEY_LEN]) -> bool {
        self.registered().iter().any(|k| k == key)
    }

    pub fn recovery_pending(&self) -> bool {
        self.recovery_started_at != 0
    }

    /// When the pending recovery replaces the keys.
    pub fn recovery_takes_effect_at(&self) -> i64 {
        self.recovery_started_at.saturating_add(RECOVERY_DELAY)
    }

    /// Applies a pending recovery whose 7 days have passed: the replacement
    /// becomes the only key. Every instruction that uses the keys calls this
    /// first, so nobody has to send a separate transaction to finish a
    /// recovery. Returns the new key if it applied one.
    pub fn settle(&mut self, now: i64) -> Option<[u8; PASSKEY_LEN]> {
        if !self.recovery_pending() || now < self.recovery_takes_effect_at() {
            return None;
        }
        let key = self.recovery_key;
        self.keys = [[0u8; PASSKEY_LEN]; MAX_PULL_KEYS];
        self.keys[0] = key;
        self.key_count = 1;
        self.recovery_key = [0u8; PASSKEY_LEN];
        self.recovery_started_at = 0;
        Some(key)
    }

    pub fn add(&mut self, key: [u8; PASSKEY_LEN]) -> Result<()> {
        require!(!self.is_registered(&key), BenchError::PullKeyAlreadyRegistered);
        let count = usize::from(self.key_count);
        require!(count < MAX_PULL_KEYS, BenchError::TooManyPullKeys);
        self.keys[count] = key;
        self.key_count += 1;
        Ok(())
    }

    /// Removes a key, keeping the others in order. The last key stays.
    pub fn remove(&mut self, key: &[u8; PASSKEY_LEN]) -> Result<()> {
        let count = usize::from(self.key_count).min(MAX_PULL_KEYS);
        let index = self.keys[..count]
            .iter()
            .position(|k| k == key)
            .ok_or(BenchError::PullKeyNotRegistered)?;
        require!(count > 1, BenchError::LastPullKey);
        for i in index..count - 1 {
            self.keys[i] = self.keys[i + 1];
        }
        self.keys[count - 1] = [0u8; PASSKEY_LEN];
        self.key_count -= 1;
        Ok(())
    }

    pub fn bump_counter(&mut self) -> Result<()> {
        self.counter = self.counter.checked_add(1).ok_or(BenchError::Overflow)?;
        Ok(())
    }
}
