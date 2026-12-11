//! What anyone but the token state can do to a pool Bench's program created
//! on Meteora DLMM Pro, and what its floor does (`docs/dlmm-pro.md`, sections
//! 2 and 4; `docs/creator-withdrawal-model.md`, Access guarantees and
//! Pull and restart), against DLMM Pro's 0.2.0 build:
//! - nobody else can create a token's pool: the pool of the token and
//!   wrapped SOL through Bench's config, which only the program's PDA can
//!   create pools through; a launch pool of the pair, which someone holding
//!   both tokens can create, is another address and blocks nothing;
//! - nobody else can add liquidity or place an order, on either side;
//! - nobody else can touch the program's position;
//! - what anyone can pay for (tick arrays, room in the oracle) changes no
//!   launch, trade, claim or pull;
//! - nobody can sell a pool below its floor, whatever tick arrays they name;
//! - a holder with spare tokens can sell a pulled pool exactly back onto its
//!   floor, which leaves it with nothing active; it trades on, and claims
//!   and pulls land;
//! - between the launch's two steps, where the pool holds the guard: a
//!   stranger can move the price down for free and buy tokens of the guard,
//!   and the second step launches all the same; what they paid is the
//!   owner's; the price reaches the top, which would open the pool for good,
//!   only by buying the whole guard; what a buyer of the guard can sell for
//!   after the launch;
//! - a pool the build from before the guard left empty still launches,
//!   unless someone moved it to the top, which cost nothing there;
//! - a live pool that stands on its floor can be pushed below it for free,
//!   and no trade, claim, collection or pull is any different for it;
//! - Meteora's global switch (the circuit breaker): which of Bench's
//!   instructions each of its groups stops, and that they land again once
//!   it is on.
//!
//! The outsiders' instructions are built from DLMM Pro's interface file
//! (`declare_program!`), as a wallet would send them.

mod common;

use anchor_lang::error::ErrorCode;
use anchor_lang::{Discriminator, InstructionData, ToAccountMetas};
use bench::{dlmm_pro, BenchError, Pulled, SUPPLY_DUST};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::{send_v1, ATA_PROGRAM};
use common::pulls::*;
use common::*;
use solana_sdk::{
    account::Account,
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    transaction::TransactionError,
};

const SOL: u64 = LAMPORTS_PER_SOL;
/// Fee, in lamports, of a pull's transaction as Bench relays it.
const PULL_FEE: u64 = 15_000;

/// DLMM Pro's errors (`anchor/idls/dlmm_pro.json`).
const NOT_CONSUMING_FULL_AMOUNT_IN: u32 = 6020;
const LIQUIDITY_IS_ZERO: u32 = 6023;
const INVALID_TOKEN_OWNER_PROOF: u32 = 6007;
const INVALID_POOL_CREATOR_AUTHORITY: u32 = 6046;
const INVALID_PARAMETERS: u32 = 6037;
const AMOUNT_IS_ZERO: u32 = 6039;
const INVALID_ACTIVATION_ACCESS: u32 = 6040;
const INVALID_AUTHORITY: u32 = 6047;

fn no_hooks() -> dlmm_pro::types::RemainingAccountsInfo {
    dlmm_pro::types::RemainingAccountsInfo { slices: vec![] }
}

/// The account that holds `nft_mint`'s NFT for `owner` (Token-2022).
fn nft_account_of(owner: &Pubkey, nft_mint: &Pubkey) -> Pubkey {
    pda(&[owner.as_ref(), TOKEN_2022.as_ref(), nft_mint.as_ref()], &ATA_PROGRAM)
}

/// A position of `owner`'s own in the token's pool, over `lower..upper`.
fn open_position_ix(pad: &Launchpad, owner: &Pubkey, nft_mint: &Pubkey, lower: i32, upper: i32) -> Instruction {
    let a = pad.dlmm_addresses();
    let mut accounts = dlmm_pro::client::accounts::OpenPosition {
        pool: a.pool,
        pool_authority: DLMM_POOL_AUTHORITY,
        nft_mint: *nft_mint,
        nft_account: nft_account_of(owner, nft_mint),
        position: pda(&[b"position", nft_mint.as_ref()], &DLMM_PRO),
        owner: *owner,
        payer: *owner,
        token_program: TOKEN_2022,
        system_program: SYSTEM_PROGRAM_ID,
        associated_token_program: ATA_PROGRAM,
        event_authority: dlmm_event_authority(),
        program: DLMM_PRO,
    }
    .to_account_metas(None);
    accounts.push(AccountMeta::new(a.tick_array_lower, false));
    accounts.push(AccountMeta::new(a.tick_array_upper, false));
    Instruction {
        program_id: DLMM_PRO,
        accounts,
        data: dlmm_pro::client::args::OpenPosition {
            parameters: dlmm_pro::types::OpenPositionParameters {
                tick_ranges: vec![dlmm_pro::types::TickRange { tick_lower_id: lower, tick_upper_id: upper }],
            },
        }
        .data(),
    }
}

/// A limit order of `trader`'s at `tick`: a bid (SOL for tokens) or an ask.
fn open_order_ix(
    pad: &Launchpad,
    trader: &Trader,
    nft_mint: &Pubkey,
    ask: bool,
    tick: i32,
    amount: u64,
    array: Pubkey,
) -> Instruction {
    let a = pad.dlmm_addresses();
    let owner = trader.wallet.pubkey();
    let mut accounts = dlmm_pro::client::accounts::OpenLimitOrder {
        pool: a.pool,
        pool_authority: DLMM_POOL_AUTHORITY,
        nft_mint: *nft_mint,
        nft_account: nft_account_of(&owner, nft_mint),
        tick_array_bitmap_extension: None,
        reserve: if ask { a.reserve_x } else { a.reserve_y },
        token_mint: if ask { pad.mint } else { WSOL },
        limit_order: pda(&[b"limit_order", nft_mint.as_ref()], &DLMM_PRO),
        user_token: if ask { trader.tokens } else { trader.wsol },
        referral: None,
        payer: owner,
        owner,
        token_program: TOKEN_PROGRAM_ID,
        token2022_program: TOKEN_2022,
        system_program: SYSTEM_PROGRAM_ID,
        associated_token_program: ATA_PROGRAM,
        event_authority: dlmm_event_authority(),
        program: DLMM_PRO,
    }
    .to_account_metas(None);
    accounts.push(AccountMeta::new(array, false));
    Instruction {
        program_id: DLMM_PRO,
        accounts,
        data: dlmm_pro::client::args::OpenLimitOrder {
            parameters: dlmm_pro::types::OpenLimitOrderParameters {
                is_ask_side: ask,
                max_amount: amount,
                relative_tick: None,
                ticks: vec![dlmm_pro::types::TickLimitOrderAmount { id: tick, amount }],
            },
            remaining_account_info: no_hooks(),
        }
        .data(),
    }
}

/// An empty tick array of the token's pool, which anyone can pay for.
fn init_tick_array_ix(pad: &Launchpad, funder: &Pubkey, index: i32) -> Instruction {
    let a = pad.dlmm_addresses();
    Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::InitializeTickArray {
            pool: a.pool,
            pool_authority: DLMM_POOL_AUTHORITY,
            tick_array: tick_array_pda(&a.pool, index),
            funder: *funder,
            system_program: SYSTEM_PROGRAM_ID,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::InitializeTickArray { index }.data(),
    }
}

/// More room in the pool's oracle, which anyone can pay for.
fn grow_oracle_ix(pad: &Launchpad, payer: &Pubkey, by: u16) -> Instruction {
    Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::IncreaseOracleLength {
            pool_authority: DLMM_POOL_AUTHORITY,
            oracle: pad.dlmm_addresses().oracle,
            payer: *payer,
            system_program: SYSTEM_PROGRAM_ID,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::IncreaseOracleLength { length_to_add: by }.data(),
    }
}

/// The pool's price, current tick and active liquidity.
fn pool_at(pad: &Launchpad) -> (u128, i32, u128) {
    let (pool, _) = pad.dlmm_pool();
    (pool.sqrt_price, pool.tick_current_id, pool.liquidity)
}

/// A live token whose pool a trader bought from, with SOL left to spend.
fn bought(lamports: u64) -> (Launchpad, Trader) {
    let (mut pad, _) = Launchpad::live(&[SOL]);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, lamports);
    pad.fund_wsol(&trader, 5 * SOL);
    (pad, trader)
}

// ------------------------------------------------------------------ the pool's address

/// The planned pool's data for `key` as Meteora's SDK writes it
/// (`fixtures/dlmm_math.vectors.json`): `instructionData` for
/// `initialize_launch_pool`, `configInstructionData` for
/// `initialize_pool_with_dynamic_config`. Bench's own parameters, closed to
/// an address that isn't this token's state. What an outsider would pick
/// makes no difference to the rule; these are known to be valid.
fn planned_pool_data(key: &str) -> Vec<u8> {
    let v: serde_json::Value = serde_json::from_str(include_str!("fixtures/dlmm_math.vectors.json")).unwrap();
    let pools = v["pools"].as_array().unwrap();
    let pool = pools.iter().find(|pool| pool["tickSpacing"] == u64::from(TICK_SPACING)).expect("the planned pool");
    hex_decode(pool[key].as_str().unwrap())
}

/// DLMM Pro's `initialize_pool_with_dynamic_config` for the token and
/// wrapped SOL through Bench's config, as a wallet would send it: `payer`
/// pays and is the pool's creator, and `authority` stands as the config's
/// pool creator authority, as a signer if `signs`.
fn create_config_pool_ix(pad: &Launchpad, payer: &Pubkey, authority: Pubkey, signs: bool) -> Instruction {
    let a = pad.dlmm_addresses();
    let mut accounts = dlmm_pro::client::accounts::InitializePoolWithDynamicConfig {
        pool: a.pool,
        token_x_mint: pad.mint,
        token_y_mint: WSOL,
        config: a.config,
        tick_array_bitmap_extension: None,
        oracle: a.oracle,
        pool_authority: DLMM_POOL_AUTHORITY,
        reserve_x: a.reserve_x,
        reserve_y: a.reserve_y,
        token_badge_x: None,
        token_badge_y: None,
        creator: *payer,
        payer: *payer,
        pool_creator_authority: authority,
        token_x_program: TOKEN_PROGRAM_ID,
        token_y_program: TOKEN_PROGRAM_ID,
        system_program: SYSTEM_PROGRAM_ID,
        event_authority: dlmm_event_authority(),
        program: DLMM_PRO,
    }
    .to_account_metas(None);
    for meta in accounts.iter_mut().filter(|meta| meta.pubkey == authority && !signs) {
        meta.is_signer = false;
    }
    Instruction { program_id: DLMM_PRO, accounts, data: planned_pool_data("configInstructionData") }
}

/// DLMM Pro's `initialize_launch_pool` for the token and wrapped SOL, as a
/// wallet would send it: `payer` pays and is the pool's creator, and shows
/// `proof_x` and `proof_y` as its own holdings of the two tokens.
fn create_launch_pool_ix(pad: &Launchpad, payer: &Pubkey, proof_x: Pubkey, proof_y: Pubkey) -> Instruction {
    let a = DlmmAddresses::in_launch_pool(&pad.mint, &token_state_pda(&pad.owner.pubkey()));
    Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::InitializeLaunchPool {
            pool: a.pool,
            token_x_mint: pad.mint,
            token_y_mint: WSOL,
            tick_array_bitmap_extension: None,
            oracle: a.oracle,
            pool_authority: DLMM_POOL_AUTHORITY,
            reserve_x: a.reserve_x,
            reserve_y: a.reserve_y,
            token_badge_x: None,
            token_badge_y: None,
            creator: *payer,
            payer: *payer,
            token_x_program: TOKEN_PROGRAM_ID,
            token_y_program: TOKEN_PROGRAM_ID,
            system_program: SYSTEM_PROGRAM_ID,
            user_token_x: proof_x,
            user_token_y: proof_y,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: planned_pool_data("instructionData"),
    }
}

#[test]
fn nobody_else_can_create_a_token_s_pool() {
    // A token's pool is the pool of the token and wrapped SOL through
    // Bench's config: its address follows from the config and the two
    // mints, and whoever creates it sets its fees and who may add liquidity,
    // for good. DLMM Pro lets only the config's pool creator authority
    // create a pool through it: the program's PDA, which only the program
    // signs for.
    let mut pad = Launchpad::new();
    pad.deposit(SOL);
    pad.close();
    let a = pad.dlmm_addresses();
    let token_state = token_state_pda(&pad.owner.pubkey());
    let vault = token_vault_pda(&pad.mint);
    let payer = pad.env.payer.insecure_clone();
    let outsider = pad.trader();
    pad.fund_wsol(&outsider, SOL);
    let wallet = outsider.wallet.insecure_clone();

    // An outsider who signs as the pool creator authority isn't the config's;
    // one who names the program's PDA can't sign for it.
    let ix = create_config_pool_ix(&pad, &wallet.pubkey(), wallet.pubkey(), true);
    fails_with(send_v1(&mut pad, &wallet, &[ix]), 0, INVALID_POOL_CREATOR_AUTHORITY);
    let ix = create_config_pool_ix(&pad, &wallet.pubkey(), dlmm_pool_creator(), false);
    fails_with(send_v1(&mut pad, &wallet, &[ix]), 0, anchor_code(ErrorCode::AccountNotSigner));
    assert!(!pad.exists(&a.pool));

    // The pair's launch pool is another address. DLMM Pro lets someone
    // create it who holds some of both tokens, which nobody does before the
    // launch: the program's vault holds every token there is.
    let launch_pool = DlmmAddresses::in_launch_pool(&pad.mint, &token_state).pool;
    assert_ne!(launch_pool, a.pool);
    let ix = create_launch_pool_ix(&pad, &wallet.pubkey(), outsider.tokens, outsider.wsol);
    fails_with(send_v1(&mut pad, &wallet, &[ix]), 0, INVALID_TOKEN_OWNER_PROOF);
    assert!(!pad.exists(&launch_pool));

    // Even with a token, which the test writes into a wallet, that pool
    // takes nothing from Bench's: the first step lands beside it, at its own
    // address. (Before Bench had a config, its pools were launch pools, and
    // such a pool took the token's only address for good.)
    let holder = pad.trader();
    let holder_wallet = holder.wallet.insecure_clone();
    let mut tokens = pad.env.svm.get_account(&holder.tokens).unwrap();
    tokens.data[64..72].copy_from_slice(&1u64.to_le_bytes());
    pad.env.svm.set_account(holder.tokens, tokens).unwrap();
    pad.fund_wsol(&holder, 1);
    let ix = create_launch_pool_ix(&pad, &holder_wallet.pubkey(), holder.tokens, holder.wsol);
    ok(send_v1(&mut pad, &holder_wallet, &[ix]));
    assert_eq!(read_pool(&pad.env, &launch_pool).0.creator, holder_wallet.pubkey());
    send_dlmm_create_pool(&mut pad, &payer);
    assert_eq!(pad.dlmm_pool().0.creator, token_state);
    assert_eq!(pad.dlmm_record().unwrap().pool, a.pool);
    assert_eq!(pad.token_amount(&vault), SUPPLY - GUARD_TOKENS_IN);

    // Once the token is live, Bench's address is in use, by Bench's pool,
    // and stays as it is.
    send_dlmm_second_step(&mut pad, &payer);
    pad.dlmm_buy(&outsider, SOL / 10);
    let before = pool_at(&pad);
    let ix = create_config_pool_ix(&pad, &wallet.pubkey(), wallet.pubkey(), true);
    fails_at(send_v1(&mut pad, &wallet, &[ix]), 0);
    assert_eq!(pad.dlmm_pool().0.creator, token_state);
    assert_eq!(pool_at(&pad), before);
}

// ------------------------------------------------------------------ a closed pool

#[test]
fn nobody_else_can_add_liquidity_or_place_an_order() {
    let (mut pad, trader) = bought(5 * SOL);
    let a = pad.dlmm_addresses();
    let wallet = trader.wallet.insecure_clone();
    // Above the floor, and on the floor after a pull: the rule doesn't ask
    // where the price is.
    for pulled in [false, true] {
        if pulled {
            pad.dlmm_pull();
        }
        let before = pool_at(&pad);
        // A position of their own isn't even opened, so nobody can add to
        // one: over the program's range, or anywhere else.
        for (lower, upper) in
            [(FLOOR_TICK, TOP_TICK), (FLOOR_TICK + 32, FLOOR_TICK + 64), (FLOOR_TICK - 64, FLOOR_TICK)]
        {
            let nft = Keypair::new();
            let ix = open_position_ix(&pad, &wallet.pubkey(), &nft.pubkey(), lower, upper);
            fails_with(send_v1_signed(&mut pad, &wallet, &[&nft], &[ix]), 0, INVALID_ACTIVATION_ACCESS);
        }
        // Nor an order: a bid at the floor, where a pull's own order stands
        // for an instant; a bid below it, which would catch a pull's sale;
        // an ask above the price.
        for (ask, tick, amount, array) in [
            (false, FLOOR_TICK, SOL / 100, a.tick_array_lower),
            (false, FLOOR_TICK - 320, SOL / 100, a.tick_array_lower),
            (true, TOP_TICK, 1_000_000_000, a.tick_array_upper),
        ] {
            let nft = Keypair::new();
            let ix = open_order_ix(&pad, &trader, &nft.pubkey(), ask, tick, amount, array);
            fails_with(send_v1_signed(&mut pad, &wallet, &[&nft], &[ix]), 0, INVALID_ACTIVATION_ACCESS);
        }
        assert_eq!(pool_at(&pad), before);
    }
    // Trading stays open to everyone.
    pad.dlmm_buy(&trader, SOL);
}

#[test]
fn nobody_else_can_touch_the_program_s_position() {
    let (mut pad, trader) = bought(5 * SOL);
    nobody_else_touches_the_position(&mut pad, &trader);
    // The owner's pull lands.
    pad.dlmm_pull();

    // Between the launch's two steps the position holds the guard, which
    // keeps the price from being moved to the top for nothing: nobody else
    // can take it out, lock it or name themselves its delegate there either.
    let (mut pad, payer) = between_the_steps(SOL);
    let stranger = pad.trader();
    nobody_else_touches_the_position(&mut pad, &stranger);
    assert_eq!(pool_at(&pad), (FLOOR_SQRT_PRICE, FLOOR_TICK, GUARD_LIQUIDITY));
    send_dlmm_second_step(&mut pad, &payer);
}

/// Everything DLMM Pro offers on a position, tried on the program's by
/// `trader`: each is refused, and the position is byte for byte what it was.
fn nobody_else_touches_the_position(pad: &mut Launchpad, trader: &Trader) {
    let a = pad.dlmm_addresses();
    let wallet = trader.wallet.insecure_clone();
    let w = wallet.pubkey();
    let position_before = pad.env.svm.get_account(&a.position).unwrap().data;
    let tick_arrays = [AccountMeta::new(a.tick_array_lower, false), AccountMeta::new(a.tick_array_upper, false)];

    // Locking its liquidity for good would stop every pull.
    let lock = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::LockPermanentPosition {
            pool: a.pool,
            pool_authority: DLMM_POOL_AUTHORITY,
            position: a.position,
            nft_account: a.position_nft_account,
            signer: w,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::LockPermanentPosition {
            parameters: dlmm_pro::types::LockPermanentPositionParameters { bps: 10_000, expected_layout_version: None },
        }
        .data(),
    };
    fails_on_account(send_v1(pad, &wallet, &[lock]), 0, ErrorCode::ConstraintRaw, "nft_account");

    // Naming themselves a delegate of it.
    let delegate = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::UpdatePositionDelegatePermission {
            pool_authority: DLMM_POOL_AUTHORITY,
            position: a.position,
            nft_account: a.position_nft_account,
            owner: w,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::UpdatePositionDelegatePermission { permission: u32::MAX }.data(),
    };
    fails_with(send_v1(pad, &wallet, &[delegate]), 0, anchor_code(ErrorCode::ConstraintTokenOwner));

    // Counting its fees, claiming them, taking its liquidity out.
    let mut accounts = dlmm_pro::client::accounts::RefreshFeesAndRewards {
        pool: a.pool,
        pool_authority: DLMM_POOL_AUTHORITY,
        position: a.position,
        nft_account: a.position_nft_account,
        signer: w,
        event_authority: dlmm_event_authority(),
        program: DLMM_PRO,
    }
    .to_account_metas(None);
    accounts.extend(tick_arrays.iter().cloned());
    let refresh = Instruction {
        program_id: DLMM_PRO,
        accounts,
        data: dlmm_pro::client::args::RefreshFeesAndRewards { bitmap: 1 }.data(),
    };
    fails_with(send_v1(pad, &wallet, &[refresh]), 0, INVALID_AUTHORITY);
    let claim = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::ClaimFee {
            pool: a.pool,
            pool_authority: DLMM_POOL_AUTHORITY,
            position: a.position,
            nft_account: a.position_nft_account,
            signer: w,
            reserve_x: a.reserve_x,
            reserve_y: a.reserve_y,
            user_token_x: trader.tokens,
            user_token_y: trader.wsol,
            token_x_mint: pad.mint,
            token_y_mint: WSOL,
            token_x_program: TOKEN_PROGRAM_ID,
            token_y_program: TOKEN_PROGRAM_ID,
            memo_program: MEMO,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::ClaimFee { min_amount_x: 0, min_amount_y: 0, remaining_account_info: no_hooks() }
            .data(),
    };
    fails_with(send_v1(pad, &wallet, &[claim]), 0, INVALID_AUTHORITY);
    let mut accounts = dlmm_pro::client::accounts::RemoveLiquidityByBps {
        pool: a.pool,
        pool_authority: DLMM_POOL_AUTHORITY,
        position: a.position,
        nft_account: a.position_nft_account,
        tick_array_bitmap_extension: None,
        user_token_x: trader.tokens,
        user_token_y: trader.wsol,
        reserve_x: a.reserve_x,
        reserve_y: a.reserve_y,
        token_x_mint: pad.mint,
        token_y_mint: WSOL,
        signer: w,
        token_x_program: TOKEN_PROGRAM_ID,
        token_y_program: TOKEN_PROGRAM_ID,
        memo_program: MEMO,
        event_authority: dlmm_event_authority(),
        program: DLMM_PRO,
    }
    .to_account_metas(None);
    accounts.extend(tick_arrays.iter().cloned());
    let remove = Instruction {
        program_id: DLMM_PRO,
        accounts,
        data: dlmm_pro::client::args::RemoveLiquidityByBps {
            parameters: dlmm_pro::types::RemoveLiquidityByBpsParameters {
                min_amount_x: 0,
                min_amount_y: 0,
                expected_layout_version: None,
                bps: 10_000,
                bitmap: Some(1),
            },
            remaining_account_info: no_hooks(),
        }
        .data(),
    };
    fails_with(send_v1(pad, &wallet, &[remove]), 0, INVALID_AUTHORITY);

    // Giving it more ranges.
    let mut accounts = dlmm_pro::client::accounts::ExpandPosition {
        pool: a.pool,
        pool_authority: DLMM_POOL_AUTHORITY,
        position: a.position,
        nft_account: a.position_nft_account,
        signer: w,
        payer: w,
        system_program: SYSTEM_PROGRAM_ID,
        event_authority: dlmm_event_authority(),
        program: DLMM_PRO,
    }
    .to_account_metas(None);
    accounts.extend(tick_arrays.iter().cloned());
    let expand = Instruction {
        program_id: DLMM_PRO,
        accounts,
        data: dlmm_pro::client::args::ExpandPosition {
            parameters: dlmm_pro::types::OpenPositionParameters {
                tick_ranges: vec![dlmm_pro::types::TickRange {
                    tick_lower_id: FLOOR_TICK + 32,
                    tick_upper_id: FLOOR_TICK + 64,
                }],
            },
        }
        .data(),
    };
    fails_with(send_v1(pad, &wallet, &[expand]), 0, INVALID_AUTHORITY);

    // The position is byte for byte what it was.
    assert_eq!(pad.env.svm.get_account(&a.position).unwrap().data, position_before);
}

// ------------------------------------------------------------------ what anyone can pay for

/// What a token's whole life paid, to compare a world a stranger paid into
/// with one nobody touched.
#[derive(Debug, PartialEq, Eq)]
struct Life {
    presale_tokens: u64,
    bought: u64,
    sold_for: u64,
    claim: (u64, u64),
    pull: (u64, u64),
    pool_after_the_pull: (u128, i32, u128),
    bought_after: u64,
    second_pull: (u64, u64),
}

/// A 200 SOL trusted sale, a 300 SOL buy, half of it sold, a claim, a pull,
/// a 2,000 SOL buy and a second pull. With `stranger`, someone pays for tick
/// arrays all along the price's way and for room in the oracle, between the
/// launch's two steps and again once the token is live.
fn life(stranger: bool) -> (Life, Vec<u64>) {
    let mut pad = Launchpad::new();
    pad.deposit(200 * SOL);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    let funder = pad.trader().wallet;
    let pool = pad.dlmm_addresses().pool;
    if stranger {
        let pool_before = pad.env.svm.get_account(&pool).unwrap().data;
        // Below the floor's array, every array up to where the trades below
        // take the price, and the one before the top's.
        for index in [FLOOR_ARRAY - 1, -13, -12, -11, -10, -9, -8, 0, TOP_ARRAY - 1] {
            let ix = init_tick_array_ix(&pad, &funder.pubkey(), index);
            ok(send_v1(&mut pad, &funder, &[ix]));
        }
        // Past the highest usable tick there is nothing to pay for.
        let ix = init_tick_array_ix(&pad, &funder.pubkey(), TOP_ARRAY + 1);
        fails_with(send_v1(&mut pad, &funder, &[ix]), 0, INVALID_PARAMETERS);
        let ix = grow_oracle_ix(&pad, &funder.pubkey(), 10);
        ok(send_v1(&mut pad, &funder, &[ix]));
        // An empty tick array isn't in the pool's own index: the pool is as
        // it was.
        assert_eq!(pad.env.svm.get_account(&pool).unwrap().data, pool_before);
    }
    let mut compute = Vec::new();
    compute.push(send_dlmm_second_step(&mut pad, &payer).compute_units);
    let presale_tokens = pad.record().unwrap().tokens_bought;
    let trader = pad.trader();
    pad.fund_wsol(&trader, 3_000 * SOL);
    let bought = pad.dlmm_buy(&trader, 300 * SOL);
    let sold_for = pad.dlmm_sell(&trader, bought / 2);
    pad.set_owner_balance(SOL);
    let claimed = pad.dlmm_claim();
    compute.push(claimed.meta.compute_units_consumed);
    let pulled = pad.dlmm_pull();
    compute.push(pulled.meta.compute_units_consumed);
    assert_eq!(pulled.payer_spent, PULL_FEE);
    let pool_after_the_pull = pool_at(&pad);
    if stranger {
        for index in [-7, -6, -5, -4] {
            let ix = init_tick_array_ix(&pad, &funder.pubkey(), index);
            ok(send_v1(&mut pad, &funder, &[ix]));
        }
        let ix = grow_oracle_ix(&pad, &funder.pubkey(), 50);
        ok(send_v1(&mut pad, &funder, &[ix]));
    }
    let bought_after = pad.dlmm_buy(&trader, 2_000 * SOL);
    let second = pad.dlmm_pull();
    compute.push(second.meta.compute_units_consumed);
    let life = Life {
        presale_tokens,
        bought,
        sold_for,
        claim: (claimed.owner_gained, claimed.bench_gained),
        pull: (pulled.owner_gained, pulled.bench_gained),
        pool_after_the_pull,
        bought_after,
        second_pull: (second.owner_gained, second.bench_gained),
    };
    (life, compute)
}

#[test]
fn tick_arrays_and_oracle_room_a_stranger_pays_for_change_nothing() {
    let (untouched, compute) = life(false);
    let (paid_into, compute_then) = life(true);
    // Every amount is the same to the base unit and the lamport: the launch,
    // the trades, the claim and both pulls, each naming the same two tick
    // arrays as ever.
    assert_eq!(paid_into, untouched);
    assert_eq!(untouched.pool_after_the_pull.0, FLOOR_SQRT_PRICE);
    println!(
        "compute units (the second step, the claim, the pull, the second pull): {compute:?}; \
         with a stranger's accounts: {compute_then:?}"
    );
}

// ------------------------------------------------------------------ the floor

#[test]
fn nobody_can_sell_a_pool_below_its_floor() {
    let (mut pad, trader) = bought(5 * SOL);
    let a = pad.dlmm_addresses();
    let wallet = trader.wallet.insecure_clone();
    pad.dlmm_pull();
    let on_the_floor = pool_at(&pad);
    assert_eq!((on_the_floor.0, on_the_floor.1), (FLOOR_SQRT_PRICE, FLOOR_TICK));
    // Someone pays for the tick array below the floor's, to name it.
    let below = tick_array_pda(&a.pool, FLOOR_ARRAY - 1);
    let ix = init_tick_array_ix(&pad, &wallet.pubkey(), FLOOR_ARRAY - 1);
    ok(send_v1(&mut pad, &wallet, &[ix]));

    // There is no SOL in the pool to pay for a sale, and nothing below the
    // floor to sell into: DLMM Pro refuses a swap that can't use all it was
    // given. Whatever the size, whatever tick arrays the seller names.
    let held = pad.token_amount(&trader.tokens);
    for amount in [1, 1_000_000, held] {
        for arrays in [
            vec![a.tick_array_lower],
            vec![a.tick_array_lower, a.tick_array_upper],
            vec![a.tick_array_upper, a.tick_array_lower],
            vec![a.tick_array_lower, below],
            vec![below, a.tick_array_lower],
            vec![below],
        ] {
            let ix = pad.dlmm_swap_ix(&trader, trader.tokens, trader.wsol, amount, 0, &arrays);
            fails_with(send_v1(&mut pad, &wallet, &[ix]), 0, NOT_CONSUMING_FULL_AMOUNT_IN);
            assert_eq!(pool_at(&pad), on_the_floor);
        }
    }
    // A swap of nothing isn't one.
    let ix = pad.dlmm_swap_ix(&trader, trader.tokens, trader.wsol, 0, 0, &[a.tick_array_lower]);
    fails_with(send_v1(&mut pad, &wallet, &[ix]), 0, AMOUNT_IS_ZERO);
    assert_eq!(pad.token_amount(&trader.tokens), held);

    // Above the floor too: a sale larger than the pool can pay fails whole.
    let second = pad.trader();
    let tokens = pad.dlmm_buy(&second, SOL);
    let above = pool_at(&pad);
    assert!(held > 2 * tokens);
    fails_with(pad.try_dlmm_sell(&trader, 2 * tokens), 0, NOT_CONSUMING_FULL_AMOUNT_IN);
    assert_eq!(pool_at(&pad), above);
}

/// The largest sale of `trader`'s that lands, found by trying: each try runs
/// on a copy of the world.
fn largest_sale(pad: &mut Launchpad, trader: &Trader) -> u64 {
    let (mut low, mut high) = (0u64, pad.token_amount(&trader.tokens));
    while low < high {
        let middle = low + (high - low).div_ceil(2);
        let world = pad.env.svm.clone();
        let landed = pad.try_dlmm_sell(trader, middle).is_ok();
        pad.env.svm = world;
        if landed {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    low
}

#[test]
fn a_holder_can_sell_a_pulled_pool_exactly_onto_its_floor_and_it_trades_on() {
    // A holder from before a pull has tokens to spare: more than the pool,
    // whose SOL the pull took, can pay for.
    let (mut pad, holder) = bought(5 * SOL);
    let a = pad.dlmm_addresses();
    pad.dlmm_pull();
    let liquidity = pad.dlmm_pool().0.liquidity;
    let second = pad.trader();
    let tokens = pad.dlmm_buy(&second, SOL);

    // The largest sale that lands takes the price exactly to the floor.
    let most = largest_sale(&mut pad, &holder);
    assert!(most == tokens || most == tokens + 1, "{most} for the {tokens} just bought");
    // One base unit less ends just above it, the position still active.
    let world = pad.env.svm.clone();
    pad.dlmm_sell(&holder, most - 1);
    let (price, tick, active) = pool_at(&pad);
    assert!(price > FLOOR_SQRT_PRICE);
    assert_eq!((tick, active), (FLOOR_TICK, liquidity));
    pad.env.svm = world;
    // The exact one crosses the floor's tick: the price is the floor's, the
    // current tick the one below it, and nothing is active. (A pull's own
    // sale stops inside its order instead, on the floor's tick.)
    pad.dlmm_sell(&holder, most);
    let crossed = pool_at(&pad);
    assert_eq!(crossed, (FLOOR_SQRT_PRICE, FLOOR_TICK - 1, 0));
    assert_eq!(pad.dlmm_position().unlocked_liquidity, liquidity);

    // Still nobody can sell.
    fails_with(pad.try_dlmm_sell(&holder, 1), 0, NOT_CONSUMING_FULL_AMOUNT_IN);
    assert_eq!(pool_at(&pad), crossed);

    // Bench's collection lands, and leaves the pool so.
    pad.set_owner_balance(0);
    let collected = pad.dlmm_collect();
    assert!(collected.bench_gained > 0);
    assert_eq!(pool_at(&pad), crossed);

    // A buy from here gives what the same buy gives from the floor, to the
    // base unit, with or without a pull in between: the pull finds the floor
    // and only pays.
    let lamports = SOL / 2;
    let expected = dlmm_curve_tokens(liquidity, lamports - dlmm_presale_fee(lamports));
    let world = pad.env.svm.clone();
    let buyer = pad.trader();
    assert_eq!(pad.dlmm_buy(&buyer, lamports), expected);
    assert_eq!(pool_at(&pad).2, liquidity);
    pad.env.svm = world;

    let pulls = pad.record().unwrap().pulls;
    let out = pad.dlmm_pull();
    let event = cpi_events::<Pulled>(&out.meta).remove(0);
    assert_eq!(event.tokens_sold, 0);
    assert_eq!(event.restart_liquidity, 0);
    assert_eq!(event.kept + event.paid, collected.pool_paid - collected.bench_gained);
    assert_eq!(pad.record().unwrap().pulls, pulls + 1);
    assert_eq!(pool_at(&pad), crossed);
    for (name, address) in a.future_of_a_pull(&pad.mint) {
        assert!(!pad.exists(&address), "{name} is left behind");
    }
    let buyer = pad.trader();
    assert_eq!(pad.dlmm_buy(&buyer, lamports), expected);
    let (_, tick, active) = pool_at(&pad);
    assert!(tick >= FLOOR_TICK);
    assert_eq!(active, liquidity);

    // And the next pull lands on the floor's own tick, as every pull does.
    pad.dlmm_pull();
    let (price, tick, active) = pool_at(&pad);
    assert_eq!((price, tick), (FLOOR_SQRT_PRICE, FLOOR_TICK));
    assert_eq!(active, pad.dlmm_position().unlocked_liquidity);
    assert!(active > 0);
}

// ------------------------------------------------------------------ between the launch's two steps
//
// The first step leaves the guard (`LAUNCH_GUARD_TOKENS`) in the program's
// position, and anyone may send the two steps apart. Whatever a stranger does
// in the pool in between, with `swap` or with DLMM Pro 0.2.0's
// `swap_partial_fill`, the second step launches.

/// DLMM Pro's errors that came with 0.2.0.
const NOTHING_FILLED: u32 = 6051;
const ACTION_DISABLED: u32 = 6053;
/// The token program's "insufficient funds".
const INSUFFICIENT_FUNDS: u32 = 1;

/// A closed sale of `presale` lamports whose first step has landed, in a
/// transaction of its own, and whose orders are filled: the pool holds the
/// guard, on its floor, and waits for the second step.
fn between_the_steps(presale: u64) -> (Launchpad, Keypair) {
    let mut pad = Launchpad::new();
    pad.deposit(presale);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.prepare_fill();
    pad.fill_all();
    assert_eq!(pool_at(&pad), (FLOOR_SQRT_PRICE, FLOOR_TICK, GUARD_LIQUIDITY));
    (pad, payer)
}

/// Whether DLMM Pro has marked the pool's target as reached, which opens it
/// to everyone for good (the first data byte of the access extension's
/// second slot).
fn target_reached(pad: &Launchpad) -> bool {
    pad.dlmm_pool().1.slots[1].1[0] != 0
}

/// `swap_partial_fill` as `stranger` sends it: up to `amount` of their SOL
/// for tokens if `up`, of their tokens for SOL if not, to stop at `limit`.
fn partial_fill(
    pad: &mut Launchpad,
    stranger: &Trader,
    up: bool,
    amount: u64,
    limit: Option<i32>,
    arrays: &[Pubkey],
) -> TxResult {
    let (input, output) = if up { (stranger.wsol, stranger.tokens) } else { (stranger.tokens, stranger.wsol) };
    let ix = pad.dlmm_partial_fill_ix(stranger, input, output, amount, limit, arrays);
    send_v1(pad, &stranger.wallet.insecure_clone(), &[ix])
}

/// Everything a launch leaves that Bench, a trade or a page reads.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Launch {
    /// DLMM Pro's accounts, byte for byte: the pool, the program's position,
    /// the two tick arrays, the oracle.
    accounts: Vec<Vec<u8>>,
    /// Tokens and wrapped SOL in the pool.
    reserves: (u64, u64),
    /// What stays in the token vault, and what the sale bought.
    vault: u64,
    tokens_bought: u64,
    /// Lamports in the sale's vault above its rent: the owner's with their
    /// first claim or pull.
    waiting: u64,
}

fn launch_of(pad: &Launchpad) -> Launch {
    let a = pad.dlmm_addresses();
    Launch {
        accounts: [a.pool, a.position, a.tick_array_lower, a.tick_array_upper, a.oracle]
            .iter()
            .map(|address| pad.env.svm.get_account(address).unwrap().data)
            .collect(),
        reserves: (pad.token_amount(&a.reserve_x), pad.token_amount(&a.reserve_y)),
        vault: pad.token_amount(&token_vault_pda(&pad.mint)),
        tokens_bought: pad.record().unwrap().tokens_bought,
        waiting: pad.waiting(),
    }
}

#[test]
fn a_free_move_between_the_launch_s_steps_changes_nothing() {
    let presale = 1_000 * SOL;
    let (mut pad, payer) = between_the_steps(presale);
    let a = pad.dlmm_addresses();
    let world = pad.env.svm.clone();

    // Nobody in between: the twin every launch below is held against.
    let untouched = send_dlmm_second_step(&mut pad, &payer);
    let twin = launch_of(&pad);
    assert_eq!(pool_at(&pad).2, DLMM_LIQUIDITY);
    assert_eq!((twin.reserves.1, twin.vault, twin.waiting), (presale, DLMM_VAULT_DUST, 0));

    // The guard starts on the floor, so below it the pool holds nothing, and
    // DLMM Pro 0.2.0 moves a price through nothing for nothing: a swap that
    // offers one base unit, from an account that holds none, with a tick to
    // stop at. It ends on that tick's price, in the tick below it.
    let lower = [a.tick_array_lower];
    for (limit, ends_in) in
        [(FLOOR_TICK, FLOOR_TICK - 1), (FLOOR_TICK - 1_000, FLOOR_TICK - 1_001), (LOWEST_TICK, LOWEST_TICK - 1)]
    {
        pad.env.svm = world.clone();
        let stranger = pad.trader();
        ok(partial_fill(&mut pad, &stranger, false, 1, Some(limit), &lower));
        let (price, tick, active) = pool_at(&pad);
        assert_eq!((tick, active), (ends_in, 0), "limit {limit}");
        assert!(price <= FLOOR_SQRT_PRICE);
        assert_eq!(price == FLOOR_SQRT_PRICE, limit == FLOOR_TICK, "limit {limit}");
        // Nothing was taken or given, the guard is still in the position,
        // and the pool isn't opened.
        assert_eq!((pad.token_amount(&stranger.tokens), pad.token_amount(&stranger.wsol)), (0, 0));
        assert_eq!(pad.dlmm_position().unlocked_liquidity, GUARD_LIQUIDITY);
        assert_eq!((pad.token_amount(&a.reserve_x), pad.token_amount(&a.reserve_y)), (GUARD_TOKENS_IN, 0));
        assert!(!target_reached(&pad));

        // The second step takes the guard out, moves the price up onto the
        // floor (one call into DLMM Pro, and that call's event) and
        // launches: every account is the twin's, byte for byte, the oracle
        // too, and the payer paid the same.
        let moved = send_dlmm_second_step(&mut pad, &payer);
        assert_eq!(launch_of(&pad), twin, "limit {limit}");
        assert_eq!(moved.trace, untouched.trace + 2);
        assert_eq!(moved.payer_spent, untouched.payer_spent);
        println!(
            "pushed to tick {limit}: the second step takes {} calls and {} compute units ({} and {} untouched)",
            moved.trace, moved.compute_units, untouched.trace, untouched.compute_units
        );
    }

    // Such a swap moves nothing without the floor's tick array, and without
    // a limit DLMM Pro refuses one that fills nothing.
    pad.env.svm = world.clone();
    let stranger = pad.trader();
    let pool_before = pad.env.svm.get_account(&a.pool).unwrap().data;
    ok(partial_fill(&mut pad, &stranger, false, 1, Some(LOWEST_TICK), &[]));
    fails_with(partial_fill(&mut pad, &stranger, false, 1, None, &lower), 0, NOTHING_FILLED);
    // Up, the guard is in the way: without the tick arrays to buy from it,
    // a swap up moves nothing and takes nothing either.
    pad.fund_wsol(&stranger, 1);
    ok(partial_fill(&mut pad, &stranger, true, 1, Some(TOP_TICK), &[]));
    assert_eq!(pad.env.svm.get_account(&a.pool).unwrap().data, pool_before);
    assert_eq!((pad.token_amount(&stranger.tokens), pad.token_amount(&stranger.wsol)), (0, 1));
    send_dlmm_second_step(&mut pad, &payer);
    assert_eq!(launch_of(&pad), twin);
}

/// Anyone can create a pool's bitmap extension by paying its rent
/// (`dlmm_launch.rs` holds that alone against a launch).
fn init_bitmap_extension_ix(pad: &Launchpad, funder: &Pubkey) -> Instruction {
    let a = pad.dlmm_addresses();
    Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::InitializeTickBitmapExtension {
            pool: a.pool,
            pool_authority: DLMM_POOL_AUTHORITY,
            tick_array_bitmap_extension: a.bitmap_extension,
            funder: *funder,
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::InitializeTickBitmapExtension {}.data(),
    }
}

/// What a stranger does in the pool between the steps.
type Act = fn(&mut Launchpad, &Trader);

#[test]
fn a_buy_from_the_guard_goes_to_the_owner_and_the_launch_lands() {
    let presale = 1_000 * SOL;
    let (mut pad, payer) = between_the_steps(presale);
    let a = pad.dlmm_addresses();
    let world = pad.env.svm.clone();

    // The twin: nobody in between, and the owner's first claim.
    let untouched = send_dlmm_second_step(&mut pad, &payer);
    let twin = launch_of(&pad);
    let twin_access = pad.dlmm_pool().1;
    pad.set_owner_balance(SOL);
    let twin_claim = pad.dlmm_claim();

    // The guard is 1,000 tokens over the whole range, so its price climbs
    // steeply: 0.005 SOL buys about half of it and leaves the price at four
    // times the floor's, 0.47 SOL buys 99%, and 1,000 SOL leave five
    // thousandths of a token. What each act leaves the stranger holding, in
    // base units; `sold` where they also sold.
    let acts: [(&str, Act, u64, bool); 7] = [
        (
            "one lamport, offered up to the top's tick",
            |pad, stranger| {
                let a = pad.dlmm_addresses();
                pad.fund_wsol(stranger, 1);
                ok(partial_fill(pad, stranger, true, 1, Some(TOP_TICK), &[a.tick_array_lower, a.tick_array_upper]));
            },
            0,
            false,
        ),
        (
            "a buy for 0.005 SOL",
            |pad, stranger| {
                pad.dlmm_buy(stranger, SOL / 200);
                let price = pool_at(pad).0;
                assert!(price > 2 * FLOOR_SQRT_PRICE && price < 21 * FLOOR_SQRT_PRICE / 10, "four times the floor's price");
            },
            508_374_626,
            false,
        ),
        (
            "a buy for 0.47 SOL",
            |pad, stranger| {
                pad.dlmm_buy(stranger, 47 * SOL / 100);
            },
            989_816_947,
            false,
        ),
        (
            "1,000 SOL, offered up to the top's tick",
            |pad, stranger| {
                let a = pad.dlmm_addresses();
                pad.fund_wsol(stranger, 1_000 * SOL);
                let arrays = [a.tick_array_lower, a.tick_array_upper];
                ok(partial_fill(pad, stranger, true, 1_000 * SOL, Some(TOP_TICK), &arrays));
                // All of it was taken, and the price is far below the top.
                assert_eq!(pad.token_amount(&stranger.wsol), 0);
                assert!(pool_at(pad).1 < TOP_TICK / 2);
            },
            999_995_151,
            false,
        ),
        (
            "a buy for 0.47 SOL, all of it sold back",
            |pad, stranger| {
                let tokens = pad.dlmm_buy(stranger, 47 * SOL / 100);
                pad.dlmm_sell(stranger, tokens);
                // The pool keeps the rounding of both: a hair above the
                // floor, in the floor's tick.
                let (price, tick, active) = pool_at(pad);
                assert!(price > FLOOR_SQRT_PRICE);
                assert_eq!((tick, active), (FLOOR_TICK, GUARD_LIQUIDITY));
            },
            0,
            true,
        ),
        (
            "pushed to the lowest tick first, then a buy for 0.005 SOL",
            |pad, stranger| {
                let a = pad.dlmm_addresses();
                ok(partial_fill(pad, stranger, false, 1, Some(LOWEST_TICK), &[a.tick_array_lower]));
                // The way back up to the floor is free too, and the guard
                // sells from the floor as before: no token is any cheaper.
                pad.dlmm_buy(stranger, SOL / 200);
            },
            508_374_626,
            false,
        ),
        (
            "a bitmap extension, tick arrays, room in the oracle, lamports sent ahead, then a buy for 0.47 SOL",
            |pad, stranger| {
                let a = pad.dlmm_addresses();
                let wallet = stranger.wallet.insecure_clone();
                let mut ixs = vec![init_bitmap_extension_ix(pad, &wallet.pubkey()), grow_oracle_ix(pad, &wallet.pubkey(), 10)];
                ixs.extend([FLOOR_ARRAY - 1, FLOOR_ARRAY + 1, 0, TOP_ARRAY - 1].map(|index| init_tick_array_ix(pad, &wallet.pubkey(), index)));
                for ix in ixs {
                    ok(send_v1(pad, &wallet, &[ix]));
                }
                let rent = pad.env.rent_exempt(0);
                for (_, address) in a.future_of_the_launch() {
                    pad.env.send_lamports(&address, rent);
                }
                pad.env.send_lamports(&a.launch_wsol, 12_345);
                pad.dlmm_buy(stranger, 47 * SOL / 100);
            },
            989_816_947,
            false,
        ),
    ];

    let (mut most_calls, mut most_units) = (0, 0);
    for (what, act, holds, sold) in acts {
        pad.env.svm = world.clone();
        let stranger = pad.trader();
        act(&mut pad, &stranger);
        // The pool held no SOL: what it holds now is what the stranger paid,
        // less what a sale back gave them.
        let paid = pad.token_amount(&a.reserve_y);
        let held = pad.token_amount(&stranger.tokens);
        assert_eq!(held, holds, "{what}");
        assert_eq!(pad.token_amount(&a.reserve_x), GUARD_TOKENS_IN - held, "{what}");
        assert!(!target_reached(&pad), "{what}");

        // The second step: the guard's rest and the stranger's SOL out, the
        // price down to the floor and into its tick, the supply in, the
        // sale's buy.
        let cost = send_dlmm_second_step(&mut pad, &payer);
        most_calls = cost.trace.max(most_calls);
        most_units = cost.compute_units.max(most_units);
        // (Lamports sent ahead to the launch's addresses come back to the
        // payer: `dlmm_launch.rs` holds the amounts.)
        assert!(cost.payer_spent <= untouched.payer_spent, "{what}");
        let launch = launch_of(&pad);
        let (price, _, liquidity) = pool_at(&pad);

        // Still closed to everyone but the token state, the target not
        // reached.
        assert_eq!(pad.dlmm_pool().1, twin_access, "{what}");
        // Every token is in the pool, with the sale's buyers, with the
        // stranger, or dust in the vault.
        assert_eq!(launch.reserves.0 + launch.tokens_bought + held + launch.vault, SUPPLY, "{what}");
        assert!(launch.vault <= SUPPLY_DUST, "{what}");
        // The pool is the twin's less what the stranger's tokens would have
        // been in it: the same liquidity to the digit where they hold none.
        assert_eq!(pad.dlmm_position().unlocked_liquidity, liquidity, "{what}");
        let missing = GUARD_LIQUIDITY * u128::from(held) / u128::from(GUARD_TOKENS_IN);
        assert!((DLMM_LIQUIDITY - liquidity).abs_diff(missing) <= 1, "{what}: liquidity {liquidity}");
        // The sale bought from the floor, as on any pool of that liquidity.
        assert_eq!(launch.tokens_bought, dlmm_curve_tokens(liquidity, presale - dlmm_presale_fee(presale)), "{what}");
        if held == 0 {
            assert_eq!((launch.tokens_bought, price), (twin.tokens_bought, pool_at_twin(&twin)), "{what}");
        } else {
            assert!(launch.tokens_bought < twin.tokens_bought, "{what}");
        }

        // Every lamport the stranger paid is in the pool, as the fee on
        // their trades, or waits in the sale's vault for the owner: all but
        // the fee (1.5%), less a lamport of rounding, where they only bought.
        assert_eq!(launch.reserves.1 - presale + launch.waiting, paid, "{what}");
        if !sold {
            let net = paid - dlmm_presale_fee(paid);
            assert!(launch.waiting <= net && launch.waiting + 1 >= net, "{what}: {} of {net}", launch.waiting);
        }
        // It reaches the owner with their first claim, beside their half of
        // the fees, which now include their half of the stranger's.
        pad.set_owner_balance(SOL);
        let claim = pad.dlmm_claim();
        assert_eq!(claim.bench_gained, claim.pool_paid / 2, "{what}");
        assert_eq!(claim.owner_gained, claim.pool_paid - claim.pool_paid / 2 + launch.waiting, "{what}");
        assert!(claim.pool_paid >= twin_claim.pool_paid, "{what}");
        assert_eq!(pad.waiting(), 0, "{what}");
        println!(
            "{what}: paid {paid} lamports, holds {held} base units; {} lamports to the owner; the second step: {} calls, {} compute units",
            launch.waiting, cost.trace, cost.compute_units
        );
    }
    // The most a second step takes on a pool someone traded in: six calls
    // more than on an untouched one, within the limit Bench sends it with
    // (`DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT`, 300,000).
    assert_eq!(most_calls, untouched.trace + 6);
    assert!(most_units < 250_000, "{most_units} compute units");
    println!(
        "a second step after a stranger: at most {most_calls} calls and {most_units} compute units ({} and {} untouched)",
        untouched.trace, untouched.compute_units
    );
}

/// The twin pool's price, read from its bytes.
fn pool_at_twin(twin: &Launch) -> u128 {
    let pool: dlmm_pro::accounts::Pool = bytemuck::pod_read_unaligned(&twin.accounts[0][8..POOL_HEADER]);
    pool.sqrt_price
}

#[test]
fn only_buying_the_whole_guard_opens_a_pool_before_its_launch() {
    // DLMM Pro opens a pool to everyone, for good, once its price reaches
    // the top of Bench's range, and the second step refuses an opened pool.
    // With the guard in the range, the price gets there only by buying every
    // token of it: the guard's liquidity times the way from the floor to the
    // top (prices as square roots with 64 fractional bits), 296 million SOL
    // for 1,000 tokens, and DLMM Pro's fee on top.
    let (mut pad, payer) = between_the_steps(1_000 * SOL);
    let a = pad.dlmm_addresses();
    let both = [a.tick_array_lower, a.tick_array_upper];
    let to_the_top = u64::try_from((GUARD_LIQUIDITY * (TOP_SQRT_PRICE - FLOOR_SQRT_PRICE)).div_ceil(1 << 64)).unwrap();
    assert_eq!(to_the_top / SOL, 296_105_003);

    // A hundred million SOL don't get there: the pool stays closed, the
    // launch lands, and the SOL is the owner's.
    let world = pad.env.svm.clone();
    let stranger = pad.trader();
    pad.fund_wsol(&stranger, 100_000_000 * SOL);
    ok(partial_fill(&mut pad, &stranger, true, 100_000_000 * SOL, Some(TOP_TICK), &both));
    assert_eq!(pad.token_amount(&stranger.wsol), 0);
    assert!(!target_reached(&pad));
    send_dlmm_second_step(&mut pad, &payer);
    let net = 100_000_000 * SOL - dlmm_presale_fee(100_000_000 * SOL);
    assert!(pad.waiting() <= net && pad.waiting() + 1 >= net);

    // The whole of it does: 300.6 million SOL with the fee.
    pad.env.svm = world;
    let stranger = pad.trader();
    let offered = 400_000_000 * SOL;
    pad.fund_wsol(&stranger, offered);
    ok(partial_fill(&mut pad, &stranger, true, offered, Some(TOP_TICK), &both));
    let paid = offered - pad.token_amount(&stranger.wsol);
    assert_eq!(paid, to_the_top + dlmm_presale_fee(paid));
    assert_eq!(paid / SOL, 300_614_217);
    assert_eq!(pool_at(&pad), (TOP_SQRT_PRICE, TOP_TICK, 0));
    assert_eq!(pad.token_amount(&stranger.tokens), GUARD_TOKENS_OUT);
    assert!(target_reached(&pad));
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::UnexpectedDlmmPool);

    // Selling it all back at once returns most of it, and the pool stays
    // opened: what it costs to stop one launch is what DLMM Pro's fees keep
    // of 300 million SOL, 5.5 million.
    let returned = pad.dlmm_sell(&stranger, GUARD_TOKENS_OUT);
    assert_eq!((paid - returned) / SOL, 5_575_191);
    assert!(target_reached(&pad));
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::UnexpectedDlmmPool);
}

#[test]
fn a_buyer_of_the_guard_can_sell_after_the_launch_for_no_more_than_the_guard_s_worth_there() {
    // Tokens bought from the guard are real tokens, bought below the sale's
    // price: after the launch they sell at the opening's. What that brings
    // is bounded by the guard's size: its tokens at the opening price, which
    // grows with the sale (the figures this prints are in `docs/dlmm-pro.md`).
    for presale in [100 * SOL, 1_000 * SOL, 10_000 * SOL] {
        let (mut pad, payer) = between_the_steps(presale);
        let world = pad.env.svm.clone();
        send_dlmm_second_step(&mut pad, &payer);
        let opening = pool_at(&pad).0;
        let price = (opening as f64 / 2f64.powi(64)).powi(2);
        let worth = GUARD_TOKENS as f64 * price;

        // The buyer does best by buying up to the opening price: the guard's
        // liquidity times the way there from the floor, and the fee on top.
        pad.env.svm = world;
        let net = u64::try_from((GUARD_LIQUIDITY * (opening - FLOOR_SQRT_PRICE)) >> 64).unwrap();
        let spend = net + dlmm_presale_fee(net) + 1;
        let stranger = pad.trader();
        let held = pad.dlmm_buy(&stranger, spend);
        send_dlmm_second_step(&mut pad, &payer);
        let sold_for = pad.dlmm_sell(&stranger, held);
        assert!(sold_for > spend, "a {} SOL sale: {sold_for} for {spend}", presale / SOL);
        assert!((sold_for as f64) < worth, "a {} SOL sale: {sold_for} of {worth}", presale / SOL);
        println!(
            "a {} SOL sale: {} base units of the guard for {spend} lamports sell for {sold_for} after the launch, \
             {} more; the guard's tokens at the opening price: {:.0} lamports",
            presale / SOL,
            held,
            sold_for - spend,
            worth
        );
    }
}

// ------------------------------------------------------------------ a pool from before the guard

/// Bench's program as devnet ran it from 11 December 2026 until the guard:
/// built for DLMM Pro 0.2.0, with a first step that left the pool empty
/// (`fixtures/README.md`).
const BEFORE_THE_GUARD: &[u8] = include_bytes!("fixtures/bench_before_the_guard.so");

/// A closed sale whose first step that build ran: an empty pool on its
/// floor, the whole supply in the vault, and no wrapped-SOL account of the
/// launch. Today's build is loaded again for everything after.
fn an_empty_pool_between_the_steps(presale: u64) -> (Launchpad, Keypair) {
    let mut pad = Launchpad::new();
    pad.deposit(presale);
    pad.close();
    let payer = pad.env.payer.insecure_clone();
    pad.env.svm.add_program(PROGRAM_ID, BEFORE_THE_GUARD).unwrap();
    // That build's first step took today's accounts without the launch's
    // wrapped-SOL account.
    let wsol = pad.dlmm_addresses().launch_wsol;
    let mut ix = pad.dlmm_create_pool_ix(&payer.pubkey(), DLMM_RENT_BUDGET);
    let at = ix.accounts.iter().position(|meta| meta.pubkey == wsol).unwrap();
    ix.accounts.remove(at);
    ok(send_v1(&mut pad, &payer, &[ix]));
    pad.env.svm.add_program(PROGRAM_ID, program_bytes()).unwrap();
    pad.prepare_fill();
    pad.fill_all();
    assert_eq!(pool_at(&pad), (FLOOR_SQRT_PRICE, FLOOR_TICK, 0));
    assert_eq!(pad.dlmm_position().unlocked_liquidity, 0);
    assert_eq!(pad.token_amount(&token_vault_pda(&pad.mint)), SUPPLY);
    assert!(!pad.exists(&wsol));
    (pad, payer)
}

#[test]
fn a_pool_from_before_the_guard_still_launches_unless_someone_opened_it() {
    let presale = 1_000 * SOL;
    let (mut pad, payer) = an_empty_pool_between_the_steps(presale);
    let world = pad.env.svm.clone();

    // Untouched: the second step creates the wrapped-SOL account itself,
    // finds nothing to take out and nothing to move, and launches. The pool
    // is a guarded launch's but for the one base unit a guard's way in and
    // out leaves in it, which is dust in the vault here.
    let untouched = send_dlmm_second_step(&mut pad, &payer);
    let twin = launch_of(&pad);
    assert_eq!(pool_at(&pad).2, DLMM_LIQUIDITY);
    assert_eq!((twin.vault, twin.waiting), (DLMM_VAULT_DUST + GUARD_LEFT_IN_POOL, 0));
    let (mut guarded, guarded_payer) = between_the_steps(presale);
    send_dlmm_second_step(&mut guarded, &guarded_payer);
    let with_guard = launch_of(&guarded);
    assert_eq!(pool_at(&pad), pool_at(&guarded));
    assert_eq!(twin.tokens_bought, with_guard.tokens_bought);
    assert_eq!(twin.reserves, (with_guard.reserves.0 - GUARD_LEFT_IN_POOL, with_guard.reserves.1));

    // An empty pool's price moves anywhere for nothing, with no tick array
    // named. Wherever a stranger left it short of the top, the second step
    // moves it back (down onto the floor's price, then up into its tick) and
    // launches: every account is the twin's, byte for byte.
    let moves: [(&str, &[(bool, i32)], i32, usize); 5] = [
        ("up 5,000 ticks", &[(true, FLOOR_TICK + 5_000)], FLOOR_TICK + 5_000, 4),
        ("up to the tick below the top's", &[(true, TOP_TICK - 1)], TOP_TICK - 1, 4),
        ("down to the lowest tick", &[(false, LOWEST_TICK)], LOWEST_TICK - 1, 2),
        ("down onto the floor's tick", &[(false, FLOOR_TICK)], FLOOR_TICK - 1, 2),
        ("up, and down onto the floor's tick", &[(true, FLOOR_TICK + 5_000), (false, FLOOR_TICK)], FLOOR_TICK - 1, 2),
    ];
    for (what, swaps, ends_in, more_calls) in moves {
        pad.env.svm = world.clone();
        let stranger = pad.trader();
        pad.fund_wsol(&stranger, 1);
        for (up, limit) in swaps {
            ok(partial_fill(&mut pad, &stranger, *up, 1, Some(*limit), &[]));
        }
        assert_eq!((pool_at(&pad).1, pool_at(&pad).2), (ends_in, 0), "{what}");
        assert_eq!((pad.token_amount(&stranger.tokens), pad.token_amount(&stranger.wsol)), (0, 1), "{what}");
        assert!(!target_reached(&pad), "{what}");
        let moved = send_dlmm_second_step(&mut pad, &payer);
        assert_eq!(launch_of(&pad), twin, "{what}");
        assert_eq!(moved.trace, untouched.trace + more_calls, "{what}");
        assert_eq!(moved.payer_spent, untouched.payer_spent, "{what}");
    }

    // To the top's tick: DLMM Pro marks the target as reached, for nothing,
    // and the pool is open to everyone for good. The second step refuses it,
    // moved back or not: this is what the guard is in the pool against.
    pad.env.svm = world;
    let stranger = pad.trader();
    pad.fund_wsol(&stranger, 1);
    ok(partial_fill(&mut pad, &stranger, true, 1, Some(TOP_TICK), &[]));
    assert_eq!(pool_at(&pad), (TOP_SQRT_PRICE, TOP_TICK, 0));
    assert_eq!(pad.token_amount(&stranger.wsol), 1);
    assert!(target_reached(&pad));
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::UnexpectedDlmmPool);
    ok(partial_fill(&mut pad, &stranger, false, 1, Some(FLOOR_TICK), &[]));
    ok(partial_fill(&mut pad, &stranger, true, 1, Some(FLOOR_TICK), &[]));
    assert_eq!(pool_at(&pad), (FLOOR_SQRT_PRICE, FLOOR_TICK, 0));
    assert!(target_reached(&pad));
    fails_bench(try_dlmm_launch(&mut pad, &payer), 0, BenchError::UnexpectedDlmmPool);
}

// ------------------------------------------------------------------ a live pool on its floor

/// What a claim, a collection or a pull did: the owner's and Bench's gains,
/// or the error it was refused with.
fn paid_out(pad: &mut Launchpad, send: fn(&mut Launchpad) -> TxResult) -> Result<(u64, u64), TransactionError> {
    let owner = pad.owner.pubkey();
    let before = (pad.env.balance(&owner), pad.env.balance(&bench_fees_pda()));
    match send(pad) {
        Ok(_) => Ok((pad.env.balance(&owner) - before.0, pad.env.balance(&bench_fees_pda()) - before.1)),
        Err(failed) => Err(failed.err),
    }
}

#[test]
fn a_live_pool_on_its_floor_can_be_pushed_below_it_and_nothing_is_different() {
    let (mut pad, holder) = bought(5 * SOL);
    let a = pad.dlmm_addresses();
    let lower = [a.tick_array_lower];
    let nobody = pad.trader();

    // Above its floor a pool's price moves only for tokens: someone who
    // holds none can't move it, and a swap up with a limit is a buy like any
    // other, which reaches the top only by buying the whole supply.
    let above = pool_at(&pad);
    for limit in [Some(FLOOR_TICK), Some(LOWEST_TICK), None] {
        for amount in [1, 1_000_000_000_000] {
            fails_with(partial_fill(&mut pad, &nobody, false, amount, limit, &lower), 0, INSUFFICIENT_FUNDS);
        }
    }
    assert_eq!(pool_at(&pad), above);
    let buyer = pad.trader();
    let world = pad.env.svm.clone();
    let plain = pad.dlmm_buy(&buyer, 1_000 * SOL);
    let after_plain = pool_at(&pad);
    pad.env.svm = world.clone();
    pad.fund_wsol(&buyer, 1_000 * SOL);
    ok(partial_fill(&mut pad, &buyer, true, 1_000 * SOL, Some(TOP_TICK), &[a.tick_array_upper]));
    assert_eq!((pad.token_amount(&buyer.tokens), pool_at(&pad)), (plain, after_plain));
    assert!(!target_reached(&pad));

    // Two ways a live pool stands on its floor's price: right after a pull,
    // in the floor's tick with the restart's liquidity active; and after a
    // holder sold it exactly back onto the floor, in the tick below with
    // nothing active, and fees to claim.
    pad.env.svm = world;
    pad.dlmm_pull();
    let after_a_pull = pad.env.svm.clone();
    let liquidity = pad.dlmm_position().unlocked_liquidity;
    assert_eq!(pool_at(&pad), (FLOOR_SQRT_PRICE, FLOOR_TICK, liquidity));
    let second = pad.trader();
    pad.dlmm_buy(&second, SOL);
    let most = largest_sale(&mut pad, &holder);
    pad.dlmm_sell(&holder, most);
    assert_eq!(pool_at(&pad), (FLOOR_SQRT_PRICE, FLOOR_TICK - 1, 0));
    let sold_onto_the_floor = pad.env.svm.clone();

    for (stand, world) in [("after a pull", after_a_pull), ("sold onto the floor", sold_onto_the_floor)] {
        // What a pool gives from where it stands: a buy; and a claim, a
        // collection and a pull, each from this same start and each
        // followed by a buy of its own.
        let outcomes = |pad: &mut Launchpad| {
            let start = pad.env.svm.clone();
            let buyer = pad.trader();
            let bought = pad.dlmm_buy(&buyer, SOL / 2);
            let after_the_buy = pool_at(pad);
            let mut paid = Vec::new();
            for send in [Launchpad::try_dlmm_claim, Launchpad::try_dlmm_collect, Launchpad::try_dlmm_pull] {
                pad.env.svm = start.clone();
                pad.set_owner_balance(SOL);
                let result = paid_out(pad, send);
                let buyer = pad.trader();
                let then = pad.dlmm_buy(&buyer, SOL / 2);
                paid.push((result, then, pool_at(pad)));
            }
            pad.env.svm = start;
            (bought, after_the_buy, paid)
        };
        pad.env.svm = world.clone();
        let twin = outcomes(&mut pad);
        assert!(twin.2[2].0.is_ok(), "{stand}: the pull lands");

        // From there anyone moves the price down for nothing, to any tick,
        // with one base unit offered from an account that holds none.
        for limit in [FLOOR_TICK, FLOOR_TICK - 1_000, LOWEST_TICK] {
            pad.env.svm = world.clone();
            let before = pool_at(&pad);
            let result = partial_fill(&mut pad, &nobody, false, 1, Some(limit), &lower);
            // (From the tick below the floor's, a limit on the floor's tick
            // is no way down: nothing is filled, which DLMM Pro lets pass.)
            ok(result);
            let (price, tick, active) = pool_at(&pad);
            if before.1 == FLOOR_TICK - 1 && limit == FLOOR_TICK {
                assert_eq!((price, tick, active), before, "{stand}, limit {limit}");
            } else {
                assert_eq!((tick, active), (limit - 1, 0), "{stand}, limit {limit}");
                assert_eq!(price == FLOOR_SQRT_PRICE, limit == FLOOR_TICK, "{stand}, limit {limit}");
            }
            assert_eq!(pad.token_amount(&nobody.wsol), 0);
            assert_eq!(pad.dlmm_position().unlocked_liquidity, liquidity, "{stand}, limit {limit}");
            assert!(!target_reached(&pad));
            // Still nobody can sell, whatever tick arrays they name: there is
            // nothing below to sell into. DLMM Pro says so in two ways: the
            // swap can't use what it was given or, at the lowest price there
            // is, the liquidity is zero.
            let refusal = if limit == LOWEST_TICK { LIQUIDITY_IS_ZERO } else { NOT_CONSUMING_FULL_AMOUNT_IN };
            fails_with(pad.try_dlmm_sell(&holder, 1), 0, refusal);
            for arrays in [vec![], vec![a.tick_array_lower, a.tick_array_upper], vec![a.tick_array_upper]] {
                let ix = pad.dlmm_swap_ix(&holder, holder.tokens, holder.wsol, 1, 0, &arrays);
                fails_with(send_v1(&mut pad, &holder.wallet.insecure_clone(), &[ix]), 0, refusal);
            }
            // The next buy gets the same tokens to the base unit and leaves
            // the same pool. A claim, a collection and a pull pay the same
            // as on the untouched pool, and so does the buy after each,
            // which ends in the same pool. (The pull itself leaves a pushed
            // pool below its floor's tick with nothing active, where the
            // untouched one's ends in the floor's tick: until that buy.)
            let pushed = outcomes(&mut pad);
            assert_eq!((pushed.0, pushed.1), (twin.0, twin.1), "{stand}, limit {limit}");
            for (index, name) in ["the claim", "the collection", "the pull"].iter().enumerate() {
                assert_eq!(pushed.2[index], twin.2[index], "{stand}, limit {limit}: {name}");
            }
        }
    }
}

// ------------------------------------------------------------------ Meteora's switch

/// The groups of DLMM Pro's instructions its operator can switch off for
/// every pool at once: the bits of the circuit breaker's `disabled_actions`
/// (`ActionGroup` in the SDK's `types.d.ts`).
const GROUPS: [&str; 11] = [
    "swap",
    "add liquidity",
    "remove liquidity",
    "open limit order",
    "close limit order",
    "claim fee",
    "claim reward",
    "position management",
    "reward management",
    "create pool",
    "maintenance",
];

/// A stand-in for Meteora's operator: a key with the permission to set the
/// circuit breaker (bit 6 of `Operator.permission`; `OperatorPermission` in
/// the SDK), its operator account written as DLMM Pro would have created it.
fn breaker_operator(pad: &mut Launchpad) -> (Keypair, Pubkey) {
    let key = Keypair::new();
    pad.env.svm.airdrop(&key.pubkey(), 10 * SOL).unwrap();
    let operator = pda(&[b"operator", key.pubkey().as_ref()], &DLMM_PRO);
    let mut data = dlmm_pro::accounts::Operator::DISCRIMINATOR.to_vec();
    data.extend_from_slice(key.pubkey().as_ref());
    data.extend_from_slice(&(1u128 << 6).to_le_bytes());
    let lamports = pad.env.rent_exempt(data.len());
    pad.env
        .svm
        .set_account(operator, Account { lamports, data, owner: DLMM_PRO, executable: false, rent_epoch: u64::MAX })
        .unwrap();
    (key, operator)
}

/// The circuit breaker, which lives in DLMM Pro's pool authority once the
/// operator has initialized it: the groups switched off, and the nonce the
/// next change must name.
fn breaker(pad: &Launchpad) -> Option<(u64, u64)> {
    let account = pad.env.svm.get_account(&DLMM_POOL_AUTHORITY)?;
    if account.owner != DLMM_PRO {
        return None;
    }
    let state: dlmm_pro::accounts::CircuitBreaker = read_dlmm(&pad.env, &DLMM_POOL_AUTHORITY);
    Some((state.disabled_actions, state.nonce))
}

/// The operator switches off exactly the groups in `disabled`.
fn set_breaker(pad: &mut Launchpad, key: &Keypair, operator: Pubkey, disabled: u64) {
    let (_, nonce) = breaker(pad).expect("initialized");
    let ix = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::SetCircuitBreaker {
            pool_authority: DLMM_POOL_AUTHORITY,
            operator,
            signer: key.pubkey(),
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::SetCircuitBreaker { disabled_actions: disabled, expected_nonce: nonce }.data(),
    };
    ok(send_v1(pad, key, &[ix]));
    assert_eq!(breaker(pad), Some((disabled, nonce + 1)));
}

#[test]
fn meteora_s_switch_stops_exactly_what_needs_the_group_it_names() {
    // Until Meteora's operator initializes the circuit breaker, the pool
    // authority is an address that holds nothing, and everything is on.
    let mut pad = Launchpad::new();
    pad.deposit(10 * SOL);
    pad.close();
    pad.prepare_fill();
    let payer = pad.env.payer.insecure_clone();
    assert_eq!(breaker(&pad), None);
    let (key, operator) = breaker_operator(&mut pad);
    let init = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::InitializeCircuitBreaker {
            pool_authority: DLMM_POOL_AUTHORITY,
            operator,
            signer: key.pubkey(),
            payer: key.pubkey(),
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::InitializeCircuitBreaker {}.data(),
    };
    ok(send_v1(&mut pad, &key, &[init]));
    assert_eq!(breaker(&pad), Some((0, 0)));
    let stranger = pad.trader();

    // Four stands, each with the breaker initialized and everything on: a
    // closed sale; its pool between the steps; that pool pushed below its
    // floor; the token live, bought from, with fees to claim.
    let closed = pad.env.svm.clone();
    send_dlmm_create_pool(&mut pad, &payer);
    pad.fill_all();
    let between = pad.env.svm.clone();
    let lower = [pad.dlmm_addresses().tick_array_lower];
    ok(partial_fill(&mut pad, &stranger, false, 1, Some(FLOOR_TICK - 100), &lower));
    let pushed = pad.env.svm.clone();
    pad.env.svm = between.clone();
    send_dlmm_second_step(&mut pad, &payer);
    let trader = pad.trader();
    pad.dlmm_buy(&trader, 5 * SOL);
    pad.set_owner_balance(SOL);
    let live = pad.env.svm.clone();

    // What each of Bench's instructions, and a trade, calls in DLMM Pro, by
    // group: the instruction is refused, with DLMM Pro's `ActionDisabled`,
    // exactly while one of its groups is off. The pull is instruction 1 of
    // its transaction, after the passkey's check.
    type Send = fn(&mut Launchpad, &Keypair, &Trader) -> TxResult;
    let actions: [(&str, &litesvm::LiteSVM, u8, &[&str], Send); 8] = [
        ("the first step", &closed, 0, &["add liquidity", "create pool"], |pad, payer, _| {
            try_dlmm_create_pool(pad, payer, DLMM_RENT_BUDGET)
        }),
        ("the second step", &between, 0, &["swap", "add liquidity", "remove liquidity"], |pad, payer, _| {
            try_dlmm_launch(pad, payer)
        }),
        (
            "the second step on a pool pushed below its floor",
            &pushed,
            0,
            &["swap", "add liquidity", "remove liquidity"],
            |pad, payer, _| try_dlmm_launch(pad, payer),
        ),
        ("a buy", &live, 0, &["swap"], |pad, _, trader| pad.try_dlmm_buy(trader, SOL)),
        ("a sale", &live, 0, &["swap"], |pad, _, trader| pad.try_dlmm_sell(trader, 1_000_000)),
        ("the owner's claim", &live, 0, &["claim fee", "maintenance"], |pad, _, _| pad.try_dlmm_claim()),
        ("Bench's collection", &live, 0, &["claim fee", "maintenance"], |pad, _, _| pad.try_dlmm_collect()),
        (
            "the pull",
            &live,
            1,
            &["swap", "add liquidity", "remove liquidity", "open limit order", "close limit order", "claim fee", "maintenance"],
            |pad, _, _| pad.try_dlmm_pull(),
        ),
    ];
    for (bit, group) in GROUPS.iter().enumerate() {
        for (action, world, index, needs, send) in &actions {
            pad.env.svm = (*world).clone();
            set_breaker(&mut pad, &key, operator, 1 << bit);
            let result = send(&mut pad, &payer, &trader);
            if needs.contains(group) {
                fails_with(result, *index, ACTION_DISABLED);
                // Switched on again, it lands.
                set_breaker(&mut pad, &key, operator, 0);
                ok(send(&mut pad, &payer, &trader));
            } else {
                assert!(result.is_ok(), "{action} with `{group}` off: {:?}", result.err().map(|failed| failed.err));
            }
        }
    }
    // With a group off nobody moves a price either: the free move is a swap.
    pad.env.svm = between.clone();
    set_breaker(&mut pad, &key, operator, 1);
    fails_with(partial_fill(&mut pad, &stranger, false, 1, Some(FLOOR_TICK), &lower), 0, ACTION_DISABLED);
    // Everything off at once, and on again.
    for (action, world, index, _, send) in &actions {
        pad.env.svm = (*world).clone();
        set_breaker(&mut pad, &key, operator, (1 << GROUPS.len()) - 1);
        fails_with(send(&mut pad, &payer, &trader), *index, ACTION_DISABLED);
        set_breaker(&mut pad, &key, operator, 0);
        assert!(send(&mut pad, &payer, &trader).is_ok(), "{action}");
    }
}
