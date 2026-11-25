//! Devnet's retired tokens: the ones that launched on Meteora DAMM v2 while
//! the program also launched there. Their launch records hold `amm = 0`, and
//! since release B the program has nothing for their pools: the three
//! instructions that touch a pool refuse them, and nothing moves. What
//! doesn't touch a pool works for them as for any token: the payout, a
//! ticket's close, the owner's pull keys and the sweep of Bench's share.
//!
//! Two kinds. A token that launched on DAMM v2 alone has no DLMM Pro record
//! (devnet's TT 16, and most of its 25 old tokens): Anchor refuses the
//! missing record before the program's own check can run. The hybrid, whose
//! DLMM Pro pool the previous build created before its switch sent the
//! launch to DAMM v2, has one, and the program refuses its launch record
//! (`WrongAmm`). No instruction leads to either any more, so the tests write
//! the record (`Launchpad::retire_to_damm_v2`); devnet's own bytes are in
//! `devnet_accounts.rs`.

mod common;

use anchor_lang::error::ErrorCode;
use bench::BenchError;
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::*;
use common::pulls::*;
use common::*;
use solana_sdk::{account::Account, pubkey::Pubkey, signature::Signer};

const SOL: u64 = LAMPORTS_PER_SOL;

/// Every account a pull, a claim or a collection of the token could move,
/// as it stands: all but the fee payer's.
fn snapshot(pad: &Launchpad) -> Vec<(Pubkey, Option<Account>)> {
    let a = pad.dlmm_addresses();
    let owner = pad.owner.pubkey();
    [
        owner,
        bench_fees_pda(),
        global_pda(),
        dlmm_settings_pda(),
        pull_keys_pda(&owner),
        token_state_pda(&owner),
        launch_record_pda(&pad.mint),
        dlmm_pool_pda(&pad.mint),
        token_vault_pda(&pad.mint),
        sale_vault_pda(&pad.mint),
        payout_vault_pda(&pad.mint),
        pull_wsol_pda(&pad.mint),
        a.pool,
        a.oracle,
        a.reserve_x,
        a.reserve_y,
        a.position,
        a.position_nft_account,
        a.tick_array_lower,
        a.tick_array_upper,
        a.bitmap_extension,
        a.order_nft_mint,
        a.order_nft_account,
        a.limit_order,
    ]
    .into_iter()
    .map(|address| (address, pad.env.svm.get_account(&address)))
    .collect()
}

#[test]
fn a_retired_record_is_refused_by_every_instruction_that_touches_a_pool_and_nothing_moves() {
    for dlmm_record in [false, true] {
        // A token with fees in its position, the price above its floor, and
        // an owner whose wallet could take a payout.
        let (mut pad, _) = Launchpad::live(&[2 * SOL]);
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 3 * SOL);
        pad.set_owner_balance(SOL);
        pad.retire_to_damm_v2(dlmm_record);
        let before = snapshot(&pad);

        let pull = pad.try_dlmm_pull();
        let claim = pad.try_dlmm_claim();
        let collect = pad.try_dlmm_collect();
        if dlmm_record {
            // The hybrid: the program's own check.
            fails_bench(pull, 1, BenchError::WrongAmm);
            fails_bench(claim, 0, BenchError::WrongAmm);
            fails_bench(collect, 0, BenchError::WrongAmm);
        } else {
            // No DLMM Pro record: Anchor, before the program's check.
            fails_on_account(pull, 1, ErrorCode::AccountNotInitialized, "dlmm_pool");
            fails_on_account(claim, 0, ErrorCode::AccountNotInitialized, "dlmm_pool");
            fails_on_account(collect, 0, ErrorCode::AccountNotInitialized, "dlmm_pool");
        }
        assert!(snapshot(&pad) == before, "something moved (DLMM Pro record: {dlmm_record})");
        let record = pad.record().unwrap();
        assert_eq!((record.amm, record.pulls), (0, 0));
    }
}

#[test]
fn what_doesn_t_touch_a_pool_still_works_for_a_retired_token() {
    for dlmm_record in [false, true] {
        let mut pad = Launchpad::new();
        let wallets = [pad.deposit(SOL), pad.deposit(2 * SOL)];
        // A depositor who took their deposit back: an empty ticket, whose
        // approval runs out ten minutes after the deposit.
        let gone = pad.deposit(SOL);
        ok(pad.withdraw(&gone));
        pad.close();
        let payer = pad.env.payer.insecure_clone();
        send_dlmm_launch(&mut pad, &payer);
        // Bench's half of some fees waits in `bench_fees`.
        let trader = pad.trader();
        pad.dlmm_buy(&trader, 3 * SOL);
        pad.dlmm_collect();
        pad.retire_to_damm_v2(dlmm_record);
        let bought = pad.record().unwrap().tokens_bought;

        // The payout: each depositor gets their share, as after any launch,
        // and the record is written back as it was, `amm = 0` included.
        let (accounts, pairs) = pairs_for(&mut pad, &wallets);
        ok(payout(&mut pad, &payer, &pairs));
        for (account, deposit) in accounts.iter().zip([SOL, 2 * SOL]) {
            assert_eq!(pad.token_amount(account), share(deposit, bought, 3 * SOL));
        }
        let record = pad.record().unwrap();
        assert_eq!((record.unpaid_tickets, record.amm), (0, 0));

        // A ticket's close, once its approval has run out.
        let ticket = ticket_pda(&pad.mint, &gone.pubkey());
        assert!(pad.ticket(&gone.pubkey()).is_some());
        pad.env.advance(601);
        ok(pad.env.send(&[close_ticket_ix(&payer.pubkey(), &ticket)], &[]));
        assert!(pad.ticket(&gone.pubkey()).is_none());

        // The owner's pull keys: a key added, one removed, a recovery started
        // and cancelled.
        let owner = pad.owner.insecure_clone();
        let first = SoftPasskey::from_seed(OWNER_PASSKEY);
        let second = SoftPasskey::from_seed("the owner's second passkey");
        let third = SoftPasskey::from_seed("the owner's recovery passkey");
        ok(pad.env.add(&owner, &first, &second));
        ok(pad.env.remove(&owner, &second, &first.key()));
        ok(pad.env.start_recovery(&owner, &third));
        ok(pad.env.cancel_recovery(&owner.pubkey(), &second));
        let keys = pad.env.pull_keys(&owner.pubkey()).unwrap();
        assert_eq!(keys.recovery_key, [0u8; 33]);

        // The sweep of Bench's share to the treasury.
        let treasury = pad.env.global().treasury;
        let waiting = pad.env.balance(&bench_fees_pda()) - pad.env.rent_exempt(0);
        assert!(waiting > 0);
        let before = pad.env.balance(&treasury);
        ok(pad.env.send(&[sweep_treasury_ix(&treasury)], &[]));
        assert_eq!(pad.env.balance(&treasury), before + waiting);
        assert_eq!(pad.env.balance(&bench_fees_pda()), pad.env.rent_exempt(0));

        // Through all of it the token stays retired.
        assert_eq!(pad.record().unwrap().amm, 0);
        assert_eq!(pad.dlmm_record().is_some(), dlmm_record);
    }
}
