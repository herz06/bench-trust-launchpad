use anchor_lang::prelude::*;

use crate::error::BenchError;
use crate::MAX_ORIGIN_LEN;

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
    /// appear any other way. All zero (unset) until a payer the admin named
    /// with `set_bench_payer` confirms with `accept_bench_payer`; a Global from
    /// before this field existed reads as unset.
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
    /// Once set (`freeze_template`), the template (`DlmmSettings`) can't
    /// change again.
    pub template_frozen: bool,
    /// Retired. These 76 bytes held the settings of Meteora DAMM v2, the AMM
    /// this program launched tokens on before DLMM Pro became its only one:
    /// DAMM v2's config, and a template of its own. The program never reads
    /// them, and it writes back what it read, so an account from that time
    /// keeps its bytes. All zero in an account created since. They are not
    /// room for new settings: `reserved` below is. 76 bytes are what those
    /// fields took (an address, a u64, two u128 and a u32), so every field
    /// after them is where it was.
    pub retired: [u8; 76],
    /// Where `sweep_treasury` sends Bench's share of the fees; a multisig on
    /// mainnet. All zero (unset) until the admin sets it with `set_treasury`;
    /// a Global from before this field existed reads as unset.
    pub treasury: Pubkey,
    /// Bump of `["bench_fees"]`, the account Bench's share collects in.
    pub bench_fees_bump: u8,
    /// The payer the admin named last with `set_bench_payer`, until its own
    /// key confirms with `accept_bench_payer`; all zero while none waits. Taken
    /// from the reserved room, so a Global from before reads as none waiting.
    pub pending_bench_payer: Pubkey,
    /// The admin the current one named last with `set_admin`, until their own
    /// key confirms with `accept_admin`; all zero while none waits. Taken from
    /// the reserved room (step 10), so a Global from before reads as none
    /// waiting.
    pub pending_admin: Pubkey,
    /// Retired, as `retired` above: the byte that said which of two AMMs new
    /// launches went to. Never read.
    pub retired_switch: u8,
    /// Room for later steps' settings, so they can be added without resizing
    /// the account. All zero for now.
    pub reserved: [u8; 16],
}

impl Global {
    /// 362 bytes.
    pub const SPACE: usize =
        8 + 32 + 1 + MAX_ORIGIN_LEN + 1 + 32 + 32 + 1 + 1 + 76 + 32 + 1 + 32 + 32 + 1 + 16;

    /// Whether the admin has set the treasury.
    pub fn has_treasury(&self) -> bool {
        self.treasury != Pubkey::default()
    }

    /// Whether Bench's payer is set (named by the admin and confirmed).
    pub fn has_bench_payer(&self) -> bool {
        self.bench_payer != Pubkey::default()
    }

    /// Whether a payer the admin named waits to confirm.
    pub fn has_pending_bench_payer(&self) -> bool {
        self.pending_bench_payer != Pubkey::default()
    }

    /// Whether an admin the current one named waits to confirm.
    pub fn has_pending_admin(&self) -> bool {
        self.pending_admin != Pubkey::default()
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

const _: () = assert!(Global::SPACE == 362);
