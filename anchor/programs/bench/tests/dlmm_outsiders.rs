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
//!   and pulls land.
//!
//! The outsiders' instructions are built from DLMM Pro's interface file
//! (`declare_program!`), as a wallet would send them.

mod common;

use anchor_lang::error::ErrorCode;
use anchor_lang::{InstructionData, ToAccountMetas};
use bench::{dlmm_pro, Pulled};
use common::dlmm::*;
use common::launchpad::*;
use common::payouts::{send_v1, ATA_PROGRAM};
use common::pulls::*;
use common::*;
use solana_sdk::{
    instruction::{AccountMeta, Instruction},
    pubkey::Pubkey,
    signature::{Keypair, Signer},
};

const SOL: u64 = LAMPORTS_PER_SOL;
/// Fee, in lamports, of a pull's transaction as Bench relays it.
const PULL_FEE: u64 = 15_000;

/// DLMM Pro's errors (`anchor/idls/dlmm_pro.json`).
const NOT_CONSUMING_FULL_AMOUNT_IN: u32 = 6020;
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
    assert_eq!(pad.token_amount(&vault), SUPPLY);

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
    fails_on_account(send_v1(&mut pad, &wallet, &[lock]), 0, ErrorCode::ConstraintRaw, "nft_account");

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
    fails_with(send_v1(&mut pad, &wallet, &[delegate]), 0, anchor_code(ErrorCode::ConstraintTokenOwner));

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
    fails_with(send_v1(&mut pad, &wallet, &[refresh]), 0, INVALID_AUTHORITY);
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
    fails_with(send_v1(&mut pad, &wallet, &[claim]), 0, INVALID_AUTHORITY);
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
    fails_with(send_v1(&mut pad, &wallet, &[remove]), 0, INVALID_AUTHORITY);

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
    fails_with(send_v1(&mut pad, &wallet, &[expand]), 0, INVALID_AUTHORITY);

    // The position is byte for byte what it was, and the owner's pull lands.
    assert_eq!(pad.env.svm.get_account(&a.position).unwrap().data, position_before);
    pad.dlmm_pull();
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
