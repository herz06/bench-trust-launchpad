//! A pull into outside liquidity, and `reseed`
//! (`docs/creator-withdrawal-model.md`, Pull and restart 3–4; Access
//! guarantees 8): the price drop sells at most half the vault, the restart
//! stays owed until holders' selling has brought the price close to the
//! pool's minimum, and nothing can be pulled in between.

mod common;

use bench::math::token_only_liquidity;
use bench::{BenchError, Pulled, Reseeded};
use common::launchpad::*;
use common::pulls::*;
use common::*;
use solana_sdk::signature::Signer;

const SOL: u64 = LAMPORTS_PER_SOL;

/// A token launched with 200 SOL, a holder who bought for 150 SOL, and an
/// outsider who bought for 40 SOL and put those tokens, with SOL of their
/// own, into a position in Bench's pool.
fn with_outside_liquidity() -> (Launchpad, Trader, Trader) {
    let (mut pad, _) = Launchpad::damm_live(&[200 * SOL]);
    pad.set_treasury();
    let holder = pad.trader();
    pad.buy(&holder, 150 * SOL);
    let outsider = pad.trader();
    let tokens = pad.buy(&outsider, 40 * SOL);
    // The liquidity those tokens are worth at the current price, a little
    // less so rounding can't ask for more than the outsider holds.
    let pool = pad.pool();
    let liquidity = token_only_liquidity(tokens, pool.sqrt_price, pool.sqrt_max_price).unwrap() / 100 * 99;
    pad.fund_wsol(&outsider, 1_000 * SOL);
    pad.add_outside_liquidity(&outsider, liquidity);
    (pad, holder, outsider)
}

fn vault(pad: &Launchpad) -> u64 {
    pad.token_amount(&token_vault_pda(&pad.mint))
}

#[test]
fn outside_liquidity_stops_the_drop_at_half_the_vault_and_the_restart_waits() {
    let (mut pad, holder, _) = with_outside_liquidity();
    let position_before = pad.position();
    let sale_rent = pad.env.rent_exempt(0);

    let pulled = pad.pull();
    let record = pad.record().unwrap();
    assert!(record.restart_pending);
    assert_eq!(record.pulls, 1);

    // The drop sold exactly half of what the removal returned, the price is
    // still above the minimum, and the position holds only its anchor.
    let left = vault(&pad);
    let pool = pad.pool();
    let position = pad.position();
    assert!(pool.sqrt_price > pool.sqrt_min_price);
    assert_eq!(position.unlocked_liquidity, 0);
    assert_eq!(position.permanent_locked_liquidity, position_before.permanent_locked_liquidity);
    assert!(left > 0);
    // What the drop sold is the smaller half of what the removal returned:
    // floor(vault / 2), all of it, into the outsider's liquidity.
    let event: Pulled = event_of(&pulled.meta.logs);
    assert_eq!(event.tokens_sold, (left + event.tokens_sold) / 2);
    assert!(event.restart_pending);
    assert!(pulled.owner_gained > 200 * SOL);
    // The outsider's SOL went to the owner too: more than Bench's position held.
    println!(
        "pull into outside liquidity: owner got {} lamports, {} compute units, trace {}",
        pulled.owner_gained, pulled.meta.compute_units_consumed, pulled.trace
    );

    // No pull while the restart is owed, and no reseed while the price is
    // far from the minimum.
    fails_bench(pad.try_pull(), 1, BenchError::RestartPending);
    let needed = pad.tokens_to_minimum();
    println!("left {left}, needed {needed}, holder has {}", pad.token_amount(&holder.tokens));
    assert!(needed > left / 1000, "the finishing sell would fit already");
    fails_bench(pad.try_reseed(), 0, BenchError::PriceNotAtMinimum);
    assert_eq!(vault(&pad), left);
    assert!(pad.record().unwrap().restart_pending);

    // Holders sell: halfway there, reseed is still refused.
    pad.sell(&holder, needed / 2);
    fails_bench(pad.try_reseed(), 0, BenchError::PriceNotAtMinimum);

    // Close enough: what's missing is less than 0.1% of the vault.
    let needed = pad.tokens_to_minimum();
    let gap = left / 5000;
    pad.sell(&holder, needed - gap);
    let payer = pad.env.payer.pubkey();
    let payer_before = pad.env.balance(&payer);
    let meta = ok(pad.try_reseed());
    println!("reseed: {} compute units", meta.compute_units_consumed);

    // Exactly on the minimum, the vault's tokens are in the owner's position,
    // and the restart isn't owed any more.
    let pool = pad.pool();
    let position = pad.position();
    assert_eq!(pool.sqrt_price, pool.sqrt_min_price);
    assert!(position.unlocked_liquidity > 0);
    assert!(vault(&pad) <= 1_000);
    // But for the margin kept back from every restart (step 10, part 6).
    assert!(vault(&pad) >= bench::RESTART_MARGIN);
    assert!(!pad.record().unwrap().restart_pending);
    assert!(!pad.exists(&pull_wsol_pda(&pad.mint)));
    // Bench's payer paid the fee only.
    assert_eq!(payer_before - pad.env.balance(&payer), 5_000);

    // The finishing sell's SOL waits in the token's SOL vault.
    let waiting = pad.env.balance(&sale_vault_pda(&pad.mint)) - sale_rent;
    assert!(waiting > 0);
    let sold = left - vault(&pad) - tokens_in(&pad, &position, &pool);
    logged(
        &meta.logs,
        &Reseeded {
            mint: pad.mint,
            tokens_sold: sold,
            lamports: waiting,
            restart_liquidity: position.unlocked_liquidity,
        },
    );
    assert!(sold <= left / 1000);
    fails_bench(pad.try_reseed(), 0, BenchError::NoRestartPending);

    // It goes out with the owner's next pull, on top of what a new buyer paid.
    let buyer = pad.trader();
    pad.buy(&buyer, SOL);
    let next = pad.pull();
    assert!(next.owner_gained > waiting);
    assert_eq!(pad.env.balance(&sale_vault_pda(&pad.mint)), sale_rent);
}

/// Tokens the restart put into the position: what its unlocked liquidity
/// holds at the minimum price, rounded up as DAMM v2 takes it.
fn tokens_in(_pad: &Launchpad, position: &bench::cp_amm::accounts::Position, pool: &bench::cp_amm::accounts::Pool) -> u64 {
    use bench::math::mul_div_floor;
    let range = pool.sqrt_max_price - pool.sqrt_min_price;
    let per_price = mul_div_floor(position.unlocked_liquidity, range, pool.sqrt_max_price).unwrap();
    let tokens = per_price / pool.sqrt_min_price;
    let exact = per_price % pool.sqrt_min_price == 0
        && mul_div_floor(per_price, pool.sqrt_max_price, range) == Some(position.unlocked_liquidity);
    u64::try_from(if exact { tokens } else { tokens + 1 }).unwrap()
}

#[test]
fn reseed_needs_a_pending_restart() {
    let (mut pad, _) = Launchpad::damm_live(&[SOL]);
    pad.set_treasury();
    // Before any pull, and after a pull that restarted by itself.
    fails_bench(pad.try_reseed(), 0, BenchError::NoRestartPending);
    pad.pull();
    assert!(!pad.record().unwrap().restart_pending);
    fails_bench(pad.try_reseed(), 0, BenchError::NoRestartPending);
}
