use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::error::BenchError;
use crate::TOKENS_WAITING_PREFIX;

/// A connection's order in one token's trusted sale (`["ticket", mint,
/// depositor]`): its amount, and the seal of its trust level. Created by their
/// first deposit (Bench's payer pays the rent), added to or sealed anew by
/// later ones, emptied by `presale_withdraw`. It also remembers the last
/// approval used, so no approval works twice; it closes (refunding the rent
/// to Bench's payer) once it's empty and that approval has expired, or once
/// its payout is done.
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
    /// The seal of the order's trust level (`fill::seal_of`), from the
    /// deposit's approval. All zero in a ticket from before levels existed,
    /// which counts as an order without a limit; `REFUND_WAITING` once the
    /// payout has paid its tokens and its refund waits here (`amount` is then
    /// the refund); `Ticket::tokens_waiting_seal(tokens)` once the payout has
    /// worked out its tokens but its token account couldn't take them
    /// (`amount` is then the refund that waits, or 0).
    pub seal: [u8; 32],
}

impl Ticket {
    /// 121 bytes.
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 8 + 1 + 32;

    /// The seal of a ticket whose `tokens` wait in the payout vault.
    pub fn tokens_waiting_seal(tokens: u64) -> [u8; 32] {
        let mut seal = [0u8; 32];
        seal[..24].copy_from_slice(&TOKENS_WAITING_PREFIX);
        seal[24..].copy_from_slice(&tokens.to_le_bytes());
        seal
    }

    /// The tokens that wait for this ticket in the payout vault, if any.
    pub fn tokens_waiting(&self) -> Option<u64> {
        if self.seal[..24] != TOKENS_WAITING_PREFIX {
            return None;
        }
        let mut tokens = [0u8; 8];
        tokens.copy_from_slice(&self.seal[24..]);
        Some(u64::from_le_bytes(tokens))
    }

    /// The ticket in `info` for `mint`'s trusted sale, from an account the
    /// instruction doesn't check itself (a remaining account). `None` if the
    /// account is a closed one (the System Program owns it and it has no
    /// data). Anything else that isn't this program's ticket for this mint
    /// is refused: the owner, the size and the discriminator first, then the
    /// contents.
    pub fn read(info: &AccountInfo, mint: &Pubkey) -> Result<Option<Ticket>> {
        if info.owner == &system_program::ID && info.data_is_empty() {
            return Ok(None);
        }
        require!(info.owner == &crate::ID, BenchError::WrongPayoutTicket);
        let data = info.try_borrow_data()?;
        require!(
            data.len() == Ticket::SPACE && data.starts_with(Ticket::DISCRIMINATOR),
            BenchError::WrongPayoutTicket
        );
        let ticket = Ticket::try_deserialize(&mut &data[..])
            .map_err(|_| error!(BenchError::WrongPayoutTicket))?;
        require!(ticket.mint == *mint, BenchError::WrongPayoutTicket);
        Ok(Some(ticket))
    }
}

const _: () = assert!(Ticket::SPACE == 121);
