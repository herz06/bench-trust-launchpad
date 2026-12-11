//! Shared harness for a token on Meteora DLMM Pro (`docs/dlmm-pro.md`):
//! DLMM Pro's 0.2.0 build (`tests/fixtures/README.md`), in which Bench's
//! pools are made through its dynamic config. The harness creates that
//! config as Meteora did on mainnet and devnet: with DLMM Pro's own
//! `create_dynamic_config`, number 3031 for the program's PDA, which gives
//! it mainnet's address (`create_dynamic_config`, `load_dlmm_program`).
//!
//! Addresses, account layouts and instruction data follow Meteora's SDK
//! (`@meteora-ag/dlmm-pro-sdk` 0.2.0-rc.0: `src/helpers/pda.ts`, `layouts.ts`) and
//! its interface file (`anchor/idls/dlmm_pro.json`), not the program under
//! test: the tests hold the program against DLMM Pro, not against itself.

use super::launchpad::*;
use super::payouts::{send_v1, ATA_PROGRAM};
use super::*;
use anchor_lang::{AccountDeserialize, AnchorDeserialize, Discriminator};
use bench::math::U256;
use bench::{dlmm_pro, DlmmPool, DlmmSettings};
use litesvm::types::TransactionMetadata;

/// Meteora DLMM Pro.
pub const DLMM_PRO: Pubkey = dlmm_pro::ID;
/// Its pool authority (`["pool_auth"]`), as the interface file names it.
pub const DLMM_POOL_AUTHORITY: Pubkey = anchor_lang::prelude::pubkey!("FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru");
/// The SPL Memo program, which DLMM Pro's swap names.
pub const MEMO: Pubkey = anchor_lang::prelude::pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/// The template the tests run on: M0 = 100 SOL
/// (`docs/creator-withdrawal-model.md`, Template), with its exact starting
/// price `floor(sqrt(M0 * 2^128 / supply))`, which `set_dlmm_template` takes
/// and checks ...
pub const M0_100: u64 = 100 * LAMPORTS_PER_SOL;
pub const STARTING_SQRT_PRICE_100: u128 = 1_272_946_276_726_963_957;
/// ... (the fee step for M0 itself, which the template doesn't take: it
/// takes the floor's, `DLMM_FEE_STEP`) ...
pub const FEE_STEP_100: u32 = 15_970;
/// ... and on DLMM Pro's price grid at tick spacing 32 (`docs/dlmm-pro.md`).
/// Every number is the SDK's (`fixtures/dlmm_math.vectors.json`, the entry
/// "planned: 100 SOL at tick spacing 32"; `dlmm_settings.rs` holds them
/// against it).
pub const TICK_SPACING: u16 = 32;
pub const FLOOR_TICK: i32 = -53_472;
pub const TOP_TICK: i32 = 443_616;
/// DLMM Pro's lowest tick: the lowest limit a swap can name.
pub const LOWEST_TICK: i32 = -443_636;
pub const FLOOR_SQRT_PRICE: u128 = 1_273_057_583_493_198_633;
pub const TOP_SQRT_PRICE: u128 = 79_147_490_399_132_107_131_205_632_025;
/// The starting market cap on the grid: 100.017 SOL.
pub const DLMM_M0: u64 = 100_017_488_818;
pub const TARGET_BPS: u64 = 621_711_786_060_421;
pub const DLMM_FEE_STEP: u32 = 15_968;
/// The SDK's `getLiquidityFromAmounts` for the whole supply, tokens only.
pub const DLMM_LIQUIDITY: u128 = 1_449_264_387_631;
/// The launch's guard on this template, by the SDK (the template's `guard…`
/// values in the vectors): the tokens the first step offers DLMM Pro, the
/// liquidity they make, what the add takes of them (rounded up) and what the
/// second step's removal gives back (rounded down). The one base unit
/// between the two stays in the pool, and the supply less that unit makes
/// the same liquidity as the whole supply (`launchLiquidityAfterGuard`).
pub const GUARD_TOKENS: u64 = bench::LAUNCH_GUARD_TOKENS;
pub const GUARD_LIQUIDITY: u128 = 69_012_589;
pub const GUARD_TOKENS_IN: u64 = 999_999_988;
pub const GUARD_TOKENS_OUT: u64 = 999_999_987;
/// What the guard's way in and out leaves in the pool's token account.
pub const GUARD_LEFT_IN_POOL: u64 = GUARD_TOKENS_IN - GUARD_TOKENS_OUT;
/// What the launch's add of `DLMM_LIQUIDITY` takes of the supply, by the SDK
/// (`launchTokensIn`), and what that leaves in the token's vault.
pub const DLMM_TOKENS_IN: u64 = 20_999_999_999_987;
pub const DLMM_VAULT_DUST: u64 = SUPPLY - GUARD_LEFT_IN_POOL - DLMM_TOKENS_IN;
pub const FLOOR_ARRAY: i32 = -14;
pub const TOP_ARRAY: i32 = 108;
/// The pull's temporary buy order in the tests, and half of what it takes at
/// the floor.
pub const ORDER_LAMPORTS: u64 = 1_000_000;
pub const ORDER_SALE_TOKENS: u64 = 104_981_639;
/// What the payer lends for DLMM Pro's rent in the tests.
pub const DLMM_RENT_BUDGET: u64 = LAMPORTS_PER_SOL / 10;

/// DLMM Pro's pool header (discriminator included), and the access extension
/// behind it (`POOL_ACTIVATION_LAYOUT`): three addresses, two 16-byte slots.
pub const POOL_HEADER: usize = 648;
pub const BENCH_POOL_LEN: usize = POOL_HEADER + 128;
/// A position array's header, and one position in it (`POSITION_LAYOUT`).
pub const POSITION_HEADER: usize = 144;
pub const POSITION_LEN: usize = 128;
/// A tick array's header, and one tick in it (`TICK_LAYOUT`).
pub const TICK_ARRAY_HEADER: usize = 64;
pub const TICK_LEN: usize = 160;

/// DLMM Pro as the tests run it: the 0.2.0 build (`fixtures/dlmm_pro.so`),
/// or the build that `DLMM_PRO_SO` names, to see whether Bench's program
/// works against another build of DLMM Pro, a cluster's own as dumped
/// (`docs/dlmm-pro.md`, section 2, item 6). The recorded vectors name
/// the fixture's hash, so `dlmm_vectors` fails under another build on purpose.
pub fn dlmm_pro_bytes() -> &'static [u8] {
    static BYTES: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    BYTES.get_or_init(|| match std::env::var("DLMM_PRO_SO") {
        Ok(path) => {
            let bytes = std::fs::read(&path).unwrap_or_else(|_| panic!("DLMM_PRO_SO: {path} is missing"));
            eprintln!("DLMM_PRO_SO: testing against {path}, SHA-256 {}", hex(&sha256(&bytes)));
            bytes
        }
        Err(_) => include_bytes!("../fixtures/dlmm_pro.so").to_vec(),
    })
}

/// The program's address that Bench's config names as its only pool creator
/// (`["dlmm_pool_creator"]`).
pub fn dlmm_pool_creator() -> Pubkey {
    pda(&[b"dlmm_pool_creator"], &PROGRAM_ID)
}

/// The number Meteora gave Bench's config (2026-12-10).
pub const BENCH_CONFIG_INDEX: u64 = 3031;
/// Bench's config on mainnet and devnet, where Meteora created it.
pub const BENCH_CONFIG: Pubkey = anchor_lang::prelude::pubkey!("DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2");

/// DLMM Pro's dynamic config number `index` for `pool_creator`
/// (`deriveDynamicConfig`).
pub fn dynamic_config_pda(pool_creator: &Pubkey, index: u64) -> Pubkey {
    pda(&[b"d_config", pool_creator.as_ref(), &index.to_le_bytes()], &DLMM_PRO)
}

/// Bench's config: number 3031 for the program's PDA.
pub fn dlmm_config() -> Pubkey {
    dynamic_config_pda(&dlmm_pool_creator(), BENCH_CONFIG_INDEX)
}

pub fn dlmm_event_authority() -> Pubkey {
    pda(&[b"__event_authority"], &DLMM_PRO)
}

/// Bench's own event authority: its events are calls to itself.
pub fn bench_event_authority() -> Pubkey {
    pda(&[b"__event_authority"], &PROGRAM_ID)
}

pub fn dlmm_settings_pda() -> Pubkey {
    pda(&[b"dlmm_settings"], &PROGRAM_ID)
}

pub fn dlmm_pool_pda(mint: &Pubkey) -> Pubkey {
    pda(&[b"dlmm_pool", mint.as_ref()], &PROGRAM_ID)
}

/// Loads DLMM Pro, with Bench's config in it as Meteora created it
/// (`dlmm_config`); Bench's settings don't name it yet (`set_dlmm_config_ix`).
/// The native mint comes with `Launchpad::before_launches`
/// (`add_native_mint`).
pub fn load_dlmm_program(env: &mut Env) {
    env.svm.add_program(DLMM_PRO, dlmm_pro_bytes()).expect("load DLMM Pro");
    if env.svm.get_account(&dlmm_config()).is_none_or(|account| account.data.is_empty()) {
        let config = create_dynamic_config(env, &dlmm_pool_creator(), BENCH_CONFIG_INDEX, 0, 0);
        assert_eq!(config, dlmm_config());
    }
}

/// A dynamic config for `pool_creator`, created by DLMM Pro itself: a
/// stand-in operator account with the permission to create configs (bit 0;
/// `Operator` in the interface file: the whitelisted address, then a u128),
/// then `create_dynamic_config` signed by that operator, with `permission`
/// and a partner share of `partner_fee_bps`. Meteora created Bench's with
/// neither.
pub fn create_dynamic_config(
    env: &mut Env,
    pool_creator: &Pubkey,
    index: u64,
    permission: u128,
    partner_fee_bps: u16,
) -> Pubkey {
    let operator_key = Keypair::new();
    let operator = pda(&[b"operator", operator_key.pubkey().as_ref()], &DLMM_PRO);
    let mut data = dlmm_pro::accounts::Operator::DISCRIMINATOR.to_vec();
    data.extend_from_slice(operator_key.pubkey().as_ref());
    data.extend_from_slice(&1u128.to_le_bytes());
    let lamports = env.rent_exempt(data.len());
    env.svm
        .set_account(
            operator,
            solana_sdk::account::Account { lamports, data, owner: DLMM_PRO, executable: false, rent_epoch: u64::MAX },
        )
        .unwrap();
    let config = dynamic_config_pda(pool_creator, index);
    let ix = Instruction {
        program_id: DLMM_PRO,
        accounts: dlmm_pro::client::accounts::CreateDynamicConfig {
            config,
            operator,
            signer: operator_key.pubkey(),
            payer: env.payer.pubkey(),
            system_program: SYSTEM_PROGRAM_ID,
            pool_creator_authority: *pool_creator,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None),
        data: dlmm_pro::client::args::CreateDynamicConfig {
            index,
            config_parameters: dlmm_pro::types::DynamicConfigParameters { permission, partner_fee_bps },
        }
        .data(),
    };
    ok(env.send(&[ix], &[&operator_key]));
    config
}

/// `set_dlmm_config`: Bench's config is `config`.
pub fn set_dlmm_config_ix(admin: &Pubkey, config: &Pubkey) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetDlmmConfig {
            admin: *admin,
            global: global_pda(),
            dlmm_settings: dlmm_settings_pda(),
            dlmm_config: *config,
        }
        .to_account_metas(None),
        data: bench::instruction::SetDlmmConfig {}.data(),
    }
}

/// `set_dlmm_template`: the starting market cap and its exact starting
/// price, the tick spacing, the floor tick, the fee step and the pull's order.
pub fn set_dlmm_template_ix(
    admin: &Pubkey,
    starting_market_cap: u64,
    starting_sqrt_price: u128,
    tick_spacing: u16,
    floor_tick: i32,
    fee_sqrt_price_step_bps: u32,
    order_lamports: u64,
) -> Instruction {
    Instruction {
        program_id: PROGRAM_ID,
        accounts: bench::accounts::SetDlmmTemplate {
            admin: *admin,
            global: global_pda(),
            dlmm_settings: dlmm_settings_pda(),
            system_program: SYSTEM_PROGRAM_ID,
        }
        .to_account_metas(None),
        data: bench::instruction::SetDlmmTemplate {
            starting_market_cap,
            starting_sqrt_price,
            tick_spacing,
            floor_tick,
            fee_sqrt_price_step_bps,
            order_lamports,
        }
        .data(),
    }
}

/// `set_dlmm_template` for M0 = 100 SOL and its starting price, with
/// `tick_spacing`, `floor_tick`, `fee_sqrt_price_step_bps` and
/// `order_lamports` as given.
pub fn dlmm_template_100_ix(
    admin: &Pubkey,
    tick_spacing: u16,
    floor_tick: i32,
    fee_sqrt_price_step_bps: u32,
    order_lamports: u64,
) -> Instruction {
    set_dlmm_template_ix(
        admin,
        M0_100,
        STARTING_SQRT_PRICE_100,
        tick_spacing,
        floor_tick,
        fee_sqrt_price_step_bps,
        order_lamports,
    )
}

/// The planned template.
pub fn planned_dlmm_template_ix(admin: &Pubkey) -> Instruction {
    dlmm_template_100_ix(admin, TICK_SPACING, FLOOR_TICK, DLMM_FEE_STEP, ORDER_LAMPORTS)
}

/// Every address a DLMM Pro launch touches for `mint`, whose token state is
/// `token_state`, in the pair's pool through Bench's config with the planned
/// template.
pub struct DlmmAddresses {
    pub dlmm_pool: Pubkey,
    pub launch_record: Pubkey,
    pub payout_vault: Pubkey,
    pub launch_payer: Pubkey,
    pub launch_wsol: Pubkey,
    /// Bench's config, which the pool is made through, and the program's
    /// PDA that signs for it.
    pub config: Pubkey,
    pub pool_creator: Pubkey,
    pub position_nft_mint: Pubkey,
    pub position_nft_account: Pubkey,
    pub position: Pubkey,
    pub pool: Pubkey,
    pub oracle: Pubkey,
    pub reserve_x: Pubkey,
    pub reserve_y: Pubkey,
    pub tick_array_lower: Pubkey,
    pub tick_array_upper: Pubkey,
    pub bitmap_extension: Pubkey,
    /// A pull's temporary buy order: its NFT's mint, the account that holds
    /// the NFT for the token state, and the order itself.
    pub order_nft_mint: Pubkey,
    pub order_nft_account: Pubkey,
    pub limit_order: Pubkey,
}

impl DlmmAddresses {
    pub fn of(mint: &Pubkey, token_state: &Pubkey) -> Self {
        Self::with_arrays(mint, token_state, FLOOR_ARRAY, TOP_ARRAY)
    }

    pub fn with_arrays(mint: &Pubkey, token_state: &Pubkey, lower: i32, upper: i32) -> Self {
        let config = dlmm_config();
        Self::build(mint, token_state, config, config_pool_pda(&config, mint, &WSOL), lower, upper)
    }

    /// The addresses of a pool made through `config` instead of Bench's.
    pub fn with_config(mint: &Pubkey, token_state: &Pubkey, config: Pubkey) -> Self {
        let pool = config_pool_pda(&config, mint, &WSOL);
        Self::build(mint, token_state, config, pool, FLOOR_ARRAY, TOP_ARRAY)
    }

    /// The addresses of a token whose pool Bench created before it had a
    /// config: the pair's launch pool. Its record's `config` is all zeros.
    pub fn in_launch_pool(mint: &Pubkey, token_state: &Pubkey) -> Self {
        let pool = launch_pool_pda(mint, &WSOL);
        Self::build(mint, token_state, Pubkey::default(), pool, FLOOR_ARRAY, TOP_ARRAY)
    }

    fn build(mint: &Pubkey, token_state: &Pubkey, config: Pubkey, pool: Pubkey, lower: i32, upper: i32) -> Self {
        let position_nft_mint = pda(&[b"dlmm_position_nft_mint", mint.as_ref()], &PROGRAM_ID);
        let order_nft_mint = pda(&[b"dlmm_order_nft_mint", mint.as_ref()], &PROGRAM_ID);
        Self {
            dlmm_pool: dlmm_pool_pda(mint),
            launch_record: launch_record_pda(mint),
            payout_vault: payout_vault_pda(mint),
            launch_payer: pda(&[b"launch_payer", mint.as_ref()], &PROGRAM_ID),
            launch_wsol: pda(&[b"launch_wsol", mint.as_ref()], &PROGRAM_ID),
            config,
            pool_creator: dlmm_pool_creator(),
            position_nft_mint,
            // The position's NFT sits in the owner's associated Token-2022 account.
            position_nft_account: pda(
                &[token_state.as_ref(), TOKEN_2022.as_ref(), position_nft_mint.as_ref()],
                &ATA_PROGRAM,
            ),
            position: pda(&[b"position", position_nft_mint.as_ref()], &DLMM_PRO),
            pool,
            oracle: pda(&[b"oracle", pool.as_ref()], &DLMM_PRO),
            reserve_x: pda(&[b"reserve", mint.as_ref(), pool.as_ref()], &DLMM_PRO),
            reserve_y: pda(&[b"reserve", WSOL.as_ref(), pool.as_ref()], &DLMM_PRO),
            tick_array_lower: tick_array_pda(&pool, lower),
            tick_array_upper: tick_array_pda(&pool, upper),
            bitmap_extension: pda(&[b"bitmap", pool.as_ref()], &DLMM_PRO),
            order_nft_mint,
            // As a position's NFT: in the owner's associated Token-2022 account.
            order_nft_account: pda(
                &[token_state.as_ref(), TOKEN_2022.as_ref(), order_nft_mint.as_ref()],
                &ATA_PROGRAM,
            ),
            limit_order: pda(&[b"limit_order", order_nft_mint.as_ref()], &DLMM_PRO),
        }
    }

    /// The addresses that exist only inside a pull.
    pub fn future_of_a_pull(&self, mint: &Pubkey) -> Vec<(&'static str, Pubkey)> {
        vec![
            ("pull wsol", super::pulls::pull_wsol_pda(mint)),
            ("order nft mint", self.order_nft_mint),
            ("order nft account", self.order_nft_account),
            ("limit order", self.limit_order),
        ]
    }

    /// The addresses that don't exist before the first step. The first step
    /// creates them all but `launch_payer`, which only ever holds lamports
    /// inside a step; `launch_wsol` lasts until the second step closes it.
    pub fn future_of_the_pool(&self) -> Vec<(&'static str, Pubkey)> {
        vec![
            ("dlmm pool record", self.dlmm_pool),
            ("launch payer", self.launch_payer),
            ("launch wsol", self.launch_wsol),
            ("position nft mint", self.position_nft_mint),
            ("position nft account", self.position_nft_account),
            ("position", self.position),
            ("pool", self.pool),
            ("oracle", self.oracle),
            ("pool token account", self.reserve_x),
            ("pool sol account", self.reserve_y),
            ("lower tick array", self.tick_array_lower),
            ("upper tick array", self.tick_array_upper),
        ]
    }

    /// The addresses the second step creates, and `launch_payer` again.
    pub fn future_of_the_launch(&self) -> Vec<(&'static str, Pubkey)> {
        vec![
            ("launch record", self.launch_record),
            ("payout vault", self.payout_vault),
            ("launch payer", self.launch_payer),
        ]
    }
}

/// The launch pool of a pair of mints (`deriveLaunchPool`): DLMM Pro's seed,
/// then the larger mint, then the smaller (`sortMints`). Bench created these
/// before it had a config.
pub fn launch_pool_pda(a: &Pubkey, b: &Pubkey) -> Pubkey {
    let (first, second) = if a.to_bytes() > b.to_bytes() { (a, b) } else { (b, a) };
    pda(&[b"l_pool", first.as_ref(), second.as_ref()], &DLMM_PRO)
}

/// The pool of a pair of mints through `config` (`derivePool`): DLMM Pro's
/// seed, the config, then the larger mint, then the smaller (`sortMints`).
pub fn config_pool_pda(config: &Pubkey, a: &Pubkey, b: &Pubkey) -> Pubkey {
    let (first, second) = if a.to_bytes() > b.to_bytes() { (a, b) } else { (b, a) };
    pda(&[b"pool", config.as_ref(), first.as_ref(), second.as_ref()], &DLMM_PRO)
}

/// DLMM Pro's tick array number `index` of `pool` (`deriveTickArray`).
pub fn tick_array_pda(pool: &Pubkey, index: i32) -> Pubkey {
    pda(&[b"tick_array", pool.as_ref(), &index.to_le_bytes()], &DLMM_PRO)
}

/// A pool's access extension, as it lies behind the header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Access {
    pub whitelisted_swap: Pubkey,
    pub whitelisted_add_liquidity: Pubkey,
    pub whitelisted_remove_liquidity: Pubkey,
    /// Each slot: its mode and its 15 bytes of data.
    pub slots: [(u8, [u8; 15]); 2],
}

/// One position of a position array.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DlmmPosition {
    pub unlocked_liquidity: u128,
    pub permanent_locked_liquidity: u128,
    pub vesting_liquidity: u128,
    pub fee_pending_x: u64,
    pub fee_pending_y: u64,
    pub tick_lower: i32,
    pub tick_upper: i32,
}

/// One tick of a tick array.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DlmmTick {
    pub sqrt_price: u128,
    pub liquidity_net: i128,
    pub liquidity_gross: u128,
    pub tick_id: i32,
    pub open_order_amount: u64,
}

fn key_at(data: &[u8], offset: usize) -> Pubkey {
    Pubkey::new_from_array(data[offset..offset + 32].try_into().unwrap())
}

fn u128_at(data: &[u8], offset: usize) -> u128 {
    u128::from_le_bytes(data[offset..offset + 16].try_into().unwrap())
}

fn u64_at(data: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap())
}

fn i32_at(data: &[u8], offset: usize) -> i32 {
    i32::from_le_bytes(data[offset..offset + 4].try_into().unwrap())
}

/// The data of one of DLMM Pro's accounts of type `T`.
#[track_caller]
pub fn dlmm_data<T: Discriminator>(env: &Env, address: &Pubkey) -> Vec<u8> {
    let account = env.svm.get_account(address).expect("a DLMM Pro account");
    assert_eq!(account.owner, DLMM_PRO, "not owned by DLMM Pro");
    assert!(account.data.starts_with(T::DISCRIMINATOR), "another kind of DLMM Pro account");
    account.data
}

/// The header of one of DLMM Pro's zero-copy accounts (8 bytes of
/// discriminator, then the struct as it lies in memory); what follows the
/// header is the caller's to read.
#[track_caller]
pub fn read_dlmm<T: bytemuck::AnyBitPattern + Discriminator>(env: &Env, address: &Pubkey) -> T {
    let data = dlmm_data::<T>(env, address);
    let size = std::mem::size_of::<T>();
    assert!(data.len() >= 8 + size, "shorter than its header");
    bytemuck::pod_read_unaligned(&data[8..8 + size])
}

/// A pool and its access extension. The pool must carry that extension alone.
#[track_caller]
pub fn read_pool(env: &Env, address: &Pubkey) -> (dlmm_pro::accounts::Pool, Access) {
    let data = dlmm_data::<dlmm_pro::accounts::Pool>(env, address);
    assert_eq!(std::mem::size_of::<dlmm_pro::accounts::Pool>() + 8, POOL_HEADER);
    assert_eq!(data.len(), BENCH_POOL_LEN, "a pool with the access extension alone");
    let pool: dlmm_pro::accounts::Pool = bytemuck::pod_read_unaligned(&data[8..POOL_HEADER]);
    let slot = |offset: usize| -> (u8, [u8; 15]) { (data[offset], data[offset + 1..offset + 16].try_into().unwrap()) };
    let access = Access {
        whitelisted_swap: key_at(&data, POOL_HEADER),
        whitelisted_add_liquidity: key_at(&data, POOL_HEADER + 32),
        whitelisted_remove_liquidity: key_at(&data, POOL_HEADER + 64),
        slots: [slot(POOL_HEADER + 96), slot(POOL_HEADER + 112)],
    };
    (pool, access)
}

/// The positions of a position array (`decodePositionsFromData`).
#[track_caller]
pub fn read_positions(env: &Env, address: &Pubkey) -> (dlmm_pro::accounts::PositionArray, Vec<DlmmPosition>) {
    let data = dlmm_data::<dlmm_pro::accounts::PositionArray>(env, address);
    assert_eq!(std::mem::size_of::<dlmm_pro::accounts::PositionArray>() + 8, POSITION_HEADER);
    let header = bytemuck::pod_read_unaligned(&data[8..POSITION_HEADER]);
    let body = &data[POSITION_HEADER..];
    assert_eq!(body.len() % POSITION_LEN, 0, "whole positions");
    let positions = body
        .chunks(POSITION_LEN)
        .map(|p| DlmmPosition {
            unlocked_liquidity: u128_at(p, 0),
            permanent_locked_liquidity: u128_at(p, 16),
            vesting_liquidity: u128_at(p, 32),
            fee_pending_x: u64_at(p, 96),
            fee_pending_y: u64_at(p, 104),
            tick_lower: i32_at(p, 112),
            tick_upper: i32_at(p, 116),
        })
        .collect();
    (header, positions)
}

/// The ticks of a tick array (`decodeTicksFromData`).
#[track_caller]
pub fn read_ticks(env: &Env, address: &Pubkey) -> (dlmm_pro::accounts::TickArray, Vec<DlmmTick>) {
    let data = dlmm_data::<dlmm_pro::accounts::TickArray>(env, address);
    assert_eq!(std::mem::size_of::<dlmm_pro::accounts::TickArray>() + 8, TICK_ARRAY_HEADER);
    let header = bytemuck::pod_read_unaligned(&data[8..TICK_ARRAY_HEADER]);
    let body = &data[TICK_ARRAY_HEADER..];
    assert_eq!(body.len() % TICK_LEN, 0, "whole ticks");
    let ticks = body
        .chunks(TICK_LEN)
        .map(|t| DlmmTick {
            sqrt_price: u128_at(t, 0),
            liquidity_net: i128::from_le_bytes(t[16..32].try_into().unwrap()),
            liquidity_gross: u128_at(t, 32),
            tick_id: i32_at(t, 88),
            open_order_amount: u64_at(t, 96),
        })
        .collect();
    (header, ticks)
}

/// The events of type `T` that a program sent to itself as an instruction
/// (`emit_cpi!`: Bench's on DLMM Pro, and all of DLMM Pro's), in order.
pub fn cpi_events<T: AnchorDeserialize + Discriminator>(meta: &TransactionMetadata) -> Vec<T> {
    meta.inner_instructions
        .iter()
        .flatten()
        .map(|inner| &inner.instruction.data)
        .filter(|data| {
            data.len() > 8 && data[..8] == *anchor_lang::event::EVENT_IX_TAG_LE && data[8..].starts_with(T::DISCRIMINATOR)
        })
        .map(|data| T::deserialize(&mut &data[8 + T::DISCRIMINATOR.len()..]).unwrap())
        .collect()
}

/// How often the transaction's programs sent exactly `event` to themselves.
pub fn times_sent(meta: &TransactionMetadata, event: &impl anchor_lang::Event) -> usize {
    let bytes = event.data();
    meta.inner_instructions
        .iter()
        .flatten()
        .map(|inner| &inner.instruction.data)
        .filter(|data| data.len() > 8 && data[..8] == *anchor_lang::event::EVENT_IX_TAG_LE && data[8..] == bytes[..])
        .count()
}

/// The transaction carries `event`, sent by a program to itself, exactly once.
#[track_caller]
pub fn sent(meta: &TransactionMetadata, event: &impl anchor_lang::Event) {
    assert_eq!(times_sent(meta, event), 1, "expected the event once; logs:\n{}", meta.logs.join("\n"));
}

/// What a sent transaction cost.
pub struct Cost {
    pub compute_units: u64,
    /// Top-level instructions plus every call below them: the runtime allows
    /// 64 per transaction.
    pub trace: usize,
    /// What the fee payer ended with less ...
    pub payer_spent: u64,
    /// ... or with more: lamports someone sent to `launch_payer` beforehand
    /// go to the fee payer with the lent rent.
    pub payer_gained: u64,
    pub meta: TransactionMetadata,
}

/// Tokens a buy of `net` lamports gets from the floor of a pool whose
/// position holds `liquidity` from the floor's price `p0` up:
/// `liquidity * (1/p0 - 1/p1)` with `p1 = p0 + net / liquidity`, which is
/// `net * liquidity * 2^128 / (p0 * (p0 * liquidity + net * 2^64))`, rounded
/// down, in two divisions that each fit (`floor(floor(a / b) / c)` is
/// `floor(a / (b * c))`).
pub fn dlmm_curve_tokens_from(floor_sqrt_price: u128, liquidity: u128, net: u64) -> u64 {
    let net = u128::from(net);
    let reach = floor_sqrt_price * liquidity + (net << 64);
    let first = U256::new(net * liquidity, 0).checked_div_u128(reach).unwrap();
    u64::try_from(first / floor_sqrt_price).unwrap()
}

/// The same from the planned template's floor.
pub fn dlmm_curve_tokens(liquidity: u128, net: u64) -> u64 {
    dlmm_curve_tokens_from(FLOOR_SQRT_PRICE, liquidity, net)
}

/// The fee step for a market cap of `m0` lamports: the largest with
/// `(10_000 + 19 * step)^2 * m0 <= 98_240 SOL * 10^8` (`docs/fee-schedule.md`),
/// 0 if not even a step of 1 fits. The template takes it for its floor's
/// market cap, and needs one of 1 or more for M0 itself.
pub fn fee_step_for(m0: u64) -> u32 {
    const LIMIT: u128 = 98_240_000_000_000 * 10_000 * 10_000;
    let fits = |step: u128| (10_000 + 19 * step).pow(2) * u128::from(m0) <= LIMIT;
    let (mut low, mut high) = (0u128, 1u128 << 31);
    while high - low > 1 {
        let middle = (low + high) / 2;
        if fits(middle) {
            low = middle;
        } else {
            high = middle;
        }
    }
    low as u32
}

/// DLMM Pro's fee on a buy of `lamports` at the start of Bench's schedule:
/// 1.5%, rounded up.
pub fn dlmm_presale_fee(lamports: u64) -> u64 {
    (u128::from(lamports) * 15_000_000).div_ceil(1_000_000_000) as u64
}

impl Launchpad {
    /// The token's addresses: in the pool its record names the config of (a
    /// launch pool where that is all zeros), or, before its first step, in
    /// the pool through Bench's config.
    pub fn dlmm_addresses(&self) -> DlmmAddresses {
        let token_state = token_state_pda(&self.owner.pubkey());
        match self.dlmm_record() {
            Some(record) if record.config == Pubkey::default() => DlmmAddresses::in_launch_pool(&self.mint, &token_state),
            Some(record) => DlmmAddresses::with_config(&self.mint, &token_state, record.config),
            None => DlmmAddresses::of(&self.mint, &token_state),
        }
    }

    /// The launch's first step, with the planned template's tick arrays.
    pub fn dlmm_create_pool_ix(&self, payer: &Pubkey, rent_budget: u64) -> Instruction {
        self.dlmm_create_pool_ix_with(payer, rent_budget, &self.dlmm_addresses())
    }

    pub fn dlmm_create_pool_ix_with(&self, payer: &Pubkey, rent_budget: u64, a: &DlmmAddresses) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::DlmmCreatePool {
                payer: *payer,
                dlmm_settings: dlmm_settings_pda(),
                dlmm_config: a.config,
                token_state: token_state_pda(&self.owner.pubkey()),
                dlmm_pool: a.dlmm_pool,
                mint: self.mint,
                wsol_mint: WSOL,
                launch_payer: a.launch_payer,
                launch_wsol: a.launch_wsol,
                pool_creator: a.pool_creator,
                token_vault: token_vault_pda(&self.mint),
                position_nft_mint: a.position_nft_mint,
                position_nft_account: a.position_nft_account,
                position: a.position,
                pool: a.pool,
                oracle: a.oracle,
                reserve_x: a.reserve_x,
                reserve_y: a.reserve_y,
                tick_array_lower: a.tick_array_lower,
                tick_array_upper: a.tick_array_upper,
                pool_authority: DLMM_POOL_AUTHORITY,
                dlmm_event_authority: dlmm_event_authority(),
                dlmm_program: DLMM_PRO,
                token_program: TOKEN_PROGRAM_ID,
                token_2022_program: TOKEN_2022,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM_PROGRAM_ID,
                event_authority: bench_event_authority(),
                program: PROGRAM_ID,
            }
            .to_account_metas(None),
            data: bench::instruction::DlmmCreatePool { rent_budget }.data(),
        }
    }

    /// The launch's second step, with the planned template's tick arrays.
    pub fn dlmm_launch_ix(&self, payer: &Pubkey) -> Instruction {
        self.dlmm_launch_ix_with(payer, &self.dlmm_addresses())
    }

    pub fn dlmm_launch_ix_with(&self, payer: &Pubkey, a: &DlmmAddresses) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::DlmmLaunch {
                payer: *payer,
                token_state: token_state_pda(&self.owner.pubkey()),
                dlmm_pool: a.dlmm_pool,
                launch_record: a.launch_record,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                payout_vault: a.payout_vault,
                launch_payer: a.launch_payer,
                launch_wsol: a.launch_wsol,
                pool: a.pool,
                oracle: a.oracle,
                reserve_x: a.reserve_x,
                reserve_y: a.reserve_y,
                position: a.position,
                position_nft_account: a.position_nft_account,
                tick_array_lower: a.tick_array_lower,
                tick_array_upper: a.tick_array_upper,
                bitmap_extension: a.bitmap_extension,
                pool_authority: DLMM_POOL_AUTHORITY,
                dlmm_event_authority: dlmm_event_authority(),
                dlmm_program: DLMM_PRO,
                memo_program: MEMO,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                fill_book: super::fill::fill_book_pda(&self.mint, self.state().closed_at),
                event_authority: bench_event_authority(),
                program: PROGRAM_ID,
            }
            .to_account_metas(None),
            data: bench::instruction::DlmmLaunch {}.data(),
        }
    }

    /// Bench's DLMM Pro settings, if they exist.
    pub fn dlmm_settings(&self) -> Option<DlmmSettings> {
        let account = self.env.svm.get_account(&dlmm_settings_pda())?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(DlmmSettings::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    /// Turns this live token into one of devnet's retired tokens, which
    /// launched on Meteora DAMM v2 while the program also launched there. No
    /// instruction leads there any more, so the accounts are written: the
    /// launch record says `amm = 0`. With `dlmm_record` false the token's
    /// DLMM Pro record is gone too, as for a token that launched on DAMM v2
    /// alone (devnet's TT 16); with it true the record stays beside the
    /// launch record (the hybrid: a token whose DLMM Pro pool the previous
    /// build created before its switch sent the launch to DAMM v2).
    pub fn retire_to_damm_v2(&mut self, dlmm_record: bool) {
        self.rewrite::<bench::LaunchRecord>(launch_record_pda(&self.mint), |record| record.amm = 0);
        if !dlmm_record {
            let gone = solana_sdk::account::Account::default();
            self.env.svm.set_account(dlmm_pool_pda(&self.mint), gone).unwrap();
        }
        assert_eq!(self.record().unwrap().amm, 0);
        assert_eq!(self.dlmm_record().is_some(), dlmm_record);
    }

    /// The token's DLMM Pro record, if the first step has run.
    pub fn dlmm_record(&self) -> Option<DlmmPool> {
        let account = self.env.svm.get_account(&dlmm_pool_pda(&self.mint))?;
        if account.data.is_empty() || account.owner != PROGRAM_ID {
            return None;
        }
        Some(DlmmPool::try_deserialize(&mut account.data.as_slice()).unwrap())
    }

    /// The token's pool, as DLMM Pro stores it, and its access extension.
    #[track_caller]
    pub fn dlmm_pool(&self) -> (dlmm_pro::accounts::Pool, Access) {
        read_pool(&self.env, &self.dlmm_addresses().pool)
    }

    /// The program's position: the only one in its position array.
    #[track_caller]
    pub fn dlmm_position(&self) -> DlmmPosition {
        let (_, positions) = read_positions(&self.env, &self.dlmm_addresses().position);
        assert_eq!(positions.len(), 1, "one position in the array");
        positions.into_iter().next().unwrap()
    }
}

fn cost_of(pad: &Launchpad, payer: &Pubkey, before: u64, top_level: usize, meta: TransactionMetadata) -> Cost {
    let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
    let after = pad.env.balance(payer);
    Cost {
        compute_units: meta.compute_units_consumed,
        trace: top_level + inner,
        payer_spent: before.saturating_sub(after),
        payer_gained: after.saturating_sub(before),
        meta,
    }
}

/// Sends the launch's first step as a version 1 transaction paid by `payer`:
/// it is instruction 0.
pub fn try_dlmm_create_pool(pad: &mut Launchpad, payer: &Keypair, rent_budget: u64) -> TxResult {
    let ix = pad.dlmm_create_pool_ix(&payer.pubkey(), rent_budget);
    send_v1(pad, payer, &[ix])
}

/// Sends the launch's second step as a version 1 transaction paid by
/// `payer`: it is instruction 0. The orders are revealed and filled before,
/// in transactions of their own, where the pool's record exists for the fill.
pub fn try_dlmm_launch(pad: &mut Launchpad, payer: &Keypair) -> TxResult {
    pad.prepare_fill();
    let complete = pad.fill_book().is_some_and(|book| book.count == book.capacity);
    if pad.close_is_current() && pad.dlmm_record().is_some() && complete && !pad.is_filled() {
        pad.fill_all();
    }
    let ix = pad.dlmm_launch_ix(&payer.pubkey());
    send_v1(pad, payer, &[ix])
}

/// Sends the launch in one version 1 transaction paid by `payer`, as Bench's
/// backend does where it fits: the first step (instruction 0), the fill
/// (instruction 1), the second step (instruction 2). The orders are revealed
/// before, in transactions of their own.
pub fn try_dlmm_launch_in_one(pad: &mut Launchpad, payer: &Keypair, rent_budget: u64) -> TxResult {
    pad.prepare_fill();
    let ixs = [
        pad.dlmm_create_pool_ix(&payer.pubkey(), rent_budget),
        pad.fill_orders_ix(u32::MAX),
        pad.dlmm_launch_ix(&payer.pubkey()),
    ];
    send_v1(pad, payer, &ixs)
}

/// The first step, expected to land.
pub fn send_dlmm_create_pool(pad: &mut Launchpad, payer: &Keypair) -> Cost {
    let before = pad.env.balance(&payer.pubkey());
    let meta = ok(try_dlmm_create_pool(pad, payer, DLMM_RENT_BUDGET));
    cost_of(pad, &payer.pubkey(), before, 1, meta)
}

/// The second step, expected to land. The orders are filled before, and the
/// cost is the second step's alone.
pub fn send_dlmm_second_step(pad: &mut Launchpad, payer: &Keypair) -> Cost {
    pad.prepare_fill();
    if !pad.is_filled() {
        pad.fill_all();
    }
    let before = pad.env.balance(&payer.pubkey());
    let meta = ok(try_dlmm_launch(pad, payer));
    cost_of(pad, &payer.pubkey(), before, 1, meta)
}

/// Both steps in one transaction, with the fill between them, expected to
/// land. The cost is that transaction's: the book's opening and the reveals
/// before it aren't counted.
pub fn send_dlmm_launch(pad: &mut Launchpad, payer: &Keypair) -> Cost {
    pad.prepare_fill();
    let before = pad.env.balance(&payer.pubkey());
    let meta = ok(try_dlmm_launch_in_one(pad, payer, DLMM_RENT_BUDGET));
    cost_of(pad, &payer.pubkey(), before, 3, meta)
}

// ------------------------------------------------------------------ trading

use super::pulls::Trader;

impl Launchpad {
    /// The tick arrays a swap names, by the SDK's rule (`tickArraysForSwap`)
    /// for a pool whose only liquidity is the program's position: from the
    /// array the price is in, the arrays that hold liquidity in the swap's
    /// direction. The floor's and the top's are the only two. For a pool
    /// whose position holds nothing the SDK names none; this still names
    /// them (`spike/scripts/23-dlmm-recorded.ts` holds every recorded
    /// trade's against the SDK and says so for that one).
    pub fn dlmm_swap_arrays(&self, selling: bool) -> Vec<Pubkey> {
        let a = self.dlmm_addresses();
        let (pool, _) = self.dlmm_pool();
        let current = pool.tick_current_id.div_euclid(i32::from(TICK_SPACING)).div_euclid(128);
        match (selling, current) {
            (true, index) if index >= TOP_ARRAY => vec![a.tick_array_upper, a.tick_array_lower],
            (true, _) => vec![a.tick_array_lower],
            (false, index) if index <= FLOOR_ARRAY => vec![a.tick_array_lower, a.tick_array_upper],
            (false, _) => vec![a.tick_array_upper],
        }
    }

    /// A swap sent straight to DLMM Pro, as a trader sends it: `amount` of
    /// `input` for at least `minimum_output` of `output`, through `arrays`,
    /// with the pool's bitmap extension if it has one.
    pub fn dlmm_swap_ix(
        &self,
        trader: &Trader,
        input: Pubkey,
        output: Pubkey,
        amount: u64,
        minimum_output: u64,
        arrays: &[Pubkey],
    ) -> Instruction {
        Instruction {
            program_id: DLMM_PRO,
            accounts: self.dlmm_swap_accounts(trader, input, output, arrays),
            data: dlmm_pro::client::args::Swap {
                parameters: dlmm_pro::types::SwapExactInParameters { input_amount: amount, minimum_output_amount: minimum_output },
                remaining_accounts_info: dlmm_pro::types::RemainingAccountsInfo { slices: vec![] },
            }
            .data(),
        }
    }

    /// DLMM Pro 0.2.0's other swap, `swap_partial_fill`, as anyone can send
    /// it: up to `amount` of `input`, stopping where the price reaches
    /// `tick_limit` (the SDK's `swapPartialFill`; no limits on the fee). It
    /// takes the accounts `swap` takes. Through a stretch that holds no
    /// liquidity it moves the price and takes nothing.
    pub fn dlmm_partial_fill_ix(
        &self,
        trader: &Trader,
        input: Pubkey,
        output: Pubkey,
        amount: u64,
        tick_limit: Option<i32>,
        arrays: &[Pubkey],
    ) -> Instruction {
        Instruction {
            program_id: DLMM_PRO,
            accounts: self.dlmm_swap_accounts(trader, input, output, arrays),
            data: dlmm_pro::client::args::SwapPartialFill {
                parameters: dlmm_pro::types::SwapPartialFillParameters {
                    input_amount: amount,
                    minimum_output_amount: 0,
                    tick_id_limit: tick_limit,
                    fee_limit: dlmm_pro::types::FeeLimit {
                        max_transfer_fee_input_mint_bps: None,
                        max_transfer_fee_output_mint_bps: None,
                        max_trading_fee_numerator: None,
                    },
                },
                remaining_accounts_info: dlmm_pro::types::RemainingAccountsInfo { slices: vec![] },
            }
            .data(),
        }
    }

    /// The accounts of either swap: `swap_partial_fill` names exactly what
    /// `swap` names (`anchor/idls/dlmm_pro.json`).
    fn dlmm_swap_accounts(&self, trader: &Trader, input: Pubkey, output: Pubkey, arrays: &[Pubkey]) -> Vec<AccountMeta> {
        let a = self.dlmm_addresses();
        let (pool, _) = self.dlmm_pool();
        let mut accounts = dlmm_pro::client::accounts::Swap {
            pool: a.pool,
            pool_authority: DLMM_POOL_AUTHORITY,
            tick_array_bitmap_extension: (pool.is_bitmap_extension_initialized == 1).then_some(a.bitmap_extension),
            reserve_x: a.reserve_x,
            reserve_y: a.reserve_y,
            user_token_in: input,
            user_token_out: output,
            referral: None,
            token_x_mint: self.mint,
            token_y_mint: WSOL,
            oracle: a.oracle,
            user: trader.wallet.pubkey(),
            token_x_program: TOKEN_PROGRAM_ID,
            token_y_program: TOKEN_PROGRAM_ID,
            memo_program: MEMO,
            event_authority: dlmm_event_authority(),
            program: DLMM_PRO,
        }
        .to_account_metas(None);
        accounts.extend(arrays.iter().map(|array| AccountMeta::new(*array, false)));
        accounts
    }

    /// The trader's buy with `lamports`, as sent; the swap is instruction 0.
    pub fn try_dlmm_buy(&mut self, trader: &Trader, lamports: u64) -> TxResult {
        self.fund_wsol(trader, lamports);
        let arrays = self.dlmm_swap_arrays(false);
        let ix = self.dlmm_swap_ix(trader, trader.wsol, trader.tokens, lamports, 0, &arrays);
        send_v1(self, &trader.wallet.insecure_clone(), &[ix])
    }

    /// The trader buys with `lamports`; returns the tokens bought.
    #[track_caller]
    pub fn dlmm_buy(&mut self, trader: &Trader, lamports: u64) -> u64 {
        let before = self.token_amount(&trader.tokens);
        ok(self.try_dlmm_buy(trader, lamports));
        self.token_amount(&trader.tokens) - before
    }

    /// The trader's sale of `tokens`, as sent; the swap is instruction 0.
    pub fn try_dlmm_sell(&mut self, trader: &Trader, tokens: u64) -> TxResult {
        let arrays = self.dlmm_swap_arrays(true);
        let ix = self.dlmm_swap_ix(trader, trader.tokens, trader.wsol, tokens, 0, &arrays);
        send_v1(self, &trader.wallet.insecure_clone(), &[ix])
    }

    /// The trader sells `tokens`; returns the lamports received.
    #[track_caller]
    pub fn dlmm_sell(&mut self, trader: &Trader, tokens: u64) -> u64 {
        let before = self.token_amount(&trader.wsol);
        ok(self.try_dlmm_sell(trader, tokens));
        self.token_amount(&trader.wsol) - before
    }
}

// ------------------------------------------------------------------ fee claims and the pull

use super::pulls::{pull_wsol_pda, FeeOutcome, PullOutcome};
use solana_sdk::message::{v1, VersionedMessage};
use solana_sdk::transaction::VersionedTransaction;

/// Sends `ixs` as a version 1 transaction that `payer` pays for and that
/// `signers` sign with it.
pub fn send_v1_signed(pad: &mut Launchpad, payer: &Keypair, signers: &[&Keypair], ixs: &[Instruction]) -> TxResult {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(1_400_000)
        .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);
    let message =
        v1::Message::try_compile_with_config(&payer.pubkey(), ixs, pad.env.svm.latest_blockhash(), config).unwrap();
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend(signers.iter().copied().filter(|signer| signer.pubkey() != payer.pubkey()));
    let tx = VersionedTransaction::try_new(VersionedMessage::V1(message), &all).unwrap();
    let result = pad.env.svm.send_transaction(tx);
    pad.env.svm.expire_blockhash();
    result
}

/// `ixs` as `send_v1_signed` sends them, but as a durable-nonce transaction:
/// `AdvanceNonceAccount` first, which `payer` advances, and the stored nonce
/// as its lifetime, as a signature made long ago and sent now would be.
pub fn send_v1_on_nonce(
    pad: &mut Launchpad,
    nonce: &Pubkey,
    payer: &Keypair,
    signers: &[&Keypair],
    ixs: &[Instruction],
) -> TxResult {
    let config = v1::TransactionConfig::empty()
        .with_compute_unit_limit(1_400_000)
        .with_loaded_accounts_data_size_limit(4 * 1024 * 1024);
    let mut all_ixs = vec![advance_nonce_ix(nonce, &payer.pubkey())];
    all_ixs.extend_from_slice(ixs);
    let lifetime = stored_nonce(&pad.env, nonce);
    let message = v1::Message::try_compile_with_config(&payer.pubkey(), &all_ixs, lifetime, config).unwrap();
    let mut all: Vec<&Keypair> = vec![payer];
    all.extend(signers.iter().copied().filter(|signer| signer.pubkey() != payer.pubkey()));
    let tx = VersionedTransaction::try_new(VersionedMessage::V1(message), &all).unwrap();
    let result = pad.env.svm.send_transaction(tx);
    pad.env.svm.expire_blockhash();
    result
}

impl Launchpad {
    pub fn dlmm_withdraw_all_ix(&self, payer: &Pubkey, approval: PasskeyApproval) -> Instruction {
        let a = self.dlmm_addresses();
        let owner = self.owner.pubkey();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::DlmmWithdrawAll {
                payer: *payer,
                owner,
                global: global_pda(),
                pull_keys: pull_keys_pda(&owner),
                token_state: token_state_pda(&owner),
                launch_record: a.launch_record,
                dlmm_pool: a.dlmm_pool,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                bench_fees: bench_fees_pda(),
                pool: a.pool,
                oracle: a.oracle,
                reserve_x: a.reserve_x,
                reserve_y: a.reserve_y,
                position: a.position,
                position_nft_account: a.position_nft_account,
                tick_array_lower: a.tick_array_lower,
                tick_array_upper: a.tick_array_upper,
                bitmap_extension: a.bitmap_extension,
                order_nft_mint: a.order_nft_mint,
                order_nft_account: a.order_nft_account,
                limit_order: a.limit_order,
                pool_authority: DLMM_POOL_AUTHORITY,
                dlmm_event_authority: dlmm_event_authority(),
                dlmm_program: DLMM_PRO,
                memo_program: MEMO,
                token_program: TOKEN_PROGRAM_ID,
                token_2022_program: TOKEN_2022,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM_PROGRAM_ID,
                instructions: INSTRUCTIONS_SYSVAR_ID,
                event_authority: bench_event_authority(),
                program: PROGRAM_ID,
            }
            .to_account_metas(None),
            data: bench::instruction::DlmmWithdrawAll { approval }.data(),
        }
    }

    pub fn dlmm_claim_fees_ix(&self, payer: &Pubkey) -> Instruction {
        let a = self.dlmm_addresses();
        let owner = self.owner.pubkey();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::DlmmClaimFees {
                payer: *payer,
                owner,
                token_state: token_state_pda(&owner),
                launch_record: a.launch_record,
                dlmm_pool: a.dlmm_pool,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                bench_fees: bench_fees_pda(),
                pool: a.pool,
                reserve_x: a.reserve_x,
                reserve_y: a.reserve_y,
                position: a.position,
                position_nft_account: a.position_nft_account,
                tick_array_lower: a.tick_array_lower,
                tick_array_upper: a.tick_array_upper,
                pool_authority: DLMM_POOL_AUTHORITY,
                dlmm_event_authority: dlmm_event_authority(),
                dlmm_program: DLMM_PRO,
                memo_program: MEMO,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                event_authority: bench_event_authority(),
                program: PROGRAM_ID,
            }
            .to_account_metas(None),
            data: bench::instruction::DlmmClaimFees {}.data(),
        }
    }

    pub fn dlmm_collect_fees_ix(&self, payer: &Pubkey) -> Instruction {
        let a = self.dlmm_addresses();
        Instruction {
            program_id: PROGRAM_ID,
            accounts: bench::accounts::DlmmCollectFees {
                payer: *payer,
                token_state: token_state_pda(&self.owner.pubkey()),
                launch_record: a.launch_record,
                dlmm_pool: a.dlmm_pool,
                mint: self.mint,
                wsol_mint: WSOL,
                token_vault: token_vault_pda(&self.mint),
                sale_vault: sale_vault_pda(&self.mint),
                pull_wsol: pull_wsol_pda(&self.mint),
                bench_fees: bench_fees_pda(),
                pool: a.pool,
                reserve_x: a.reserve_x,
                reserve_y: a.reserve_y,
                position: a.position,
                position_nft_account: a.position_nft_account,
                tick_array_lower: a.tick_array_lower,
                tick_array_upper: a.tick_array_upper,
                pool_authority: DLMM_POOL_AUTHORITY,
                dlmm_event_authority: dlmm_event_authority(),
                dlmm_program: DLMM_PRO,
                memo_program: MEMO,
                token_program: TOKEN_PROGRAM_ID,
                system_program: SYSTEM_PROGRAM_ID,
                event_authority: bench_event_authority(),
                program: PROGRAM_ID,
            }
            .to_account_metas(None),
            data: bench::instruction::DlmmCollectFees {}.data(),
        }
    }

    /// The pull as Bench sends it: the passkey check, then
    /// `dlmm_withdraw_all`, in a version 1 transaction that Bench's payer
    /// pays for and the owner signs. The pull is instruction 1.
    pub fn try_dlmm_pull_with(&mut self, opts: &Opts) -> TxResult {
        let (check, approval) = self.pull_approval(opts);
        let owner = self.owner.insecure_clone();
        let payer = self.env.payer.insecure_clone();
        let ix = self.dlmm_withdraw_all_ix(&payer.pubkey(), approval);
        send_v1_signed(self, &payer, &[&owner], &[check, ix])
    }

    pub fn try_dlmm_pull(&mut self) -> TxResult {
        self.try_dlmm_pull_with(&Opts::default())
    }

    /// A pull that must land, with what it moved.
    #[track_caller]
    pub fn dlmm_pull(&mut self) -> PullOutcome {
        let owner = self.owner.pubkey();
        let payer = self.env.payer.pubkey();
        let (owner_before, bench_before, payer_before) =
            (self.env.balance(&owner), self.env.balance(&bench_fees_pda()), self.env.balance(&payer));
        let meta = ok(self.try_dlmm_pull());
        let inner: usize = meta.inner_instructions.iter().map(|list| list.len()).sum();
        PullOutcome {
            owner_gained: self.env.balance(&owner) - owner_before,
            bench_gained: self.env.balance(&bench_fees_pda()) - bench_before,
            // Never negative in practice; a gift to an address the pull
            // creates can leave the payer with more than before.
            payer_spent: payer_before.saturating_sub(self.env.balance(&payer)),
            trace: 2 + inner,
            meta,
        }
    }

    /// The owner's claim as Bench relays it: paid by Bench's payer, signed
    /// by the owner. The claim is instruction 0.
    pub fn try_dlmm_claim(&mut self) -> TxResult {
        let owner = self.owner.insecure_clone();
        let payer = self.env.payer.insecure_clone();
        let ix = self.dlmm_claim_fees_ix(&payer.pubkey());
        send_v1_signed(self, &payer, &[&owner], &[ix])
    }

    /// `dlmm_collect_fees`, sent by Bench's payer alone: instruction 0.
    pub fn try_dlmm_collect(&mut self) -> TxResult {
        let payer = self.env.payer.insecure_clone();
        let ix = self.dlmm_collect_fees_ix(&payer.pubkey());
        send_v1(self, &payer, &[ix])
    }

    /// A claim that must land, with what it moved.
    #[track_caller]
    pub fn dlmm_claim(&mut self) -> FeeOutcome {
        self.dlmm_fee_outcome(|pad| pad.try_dlmm_claim())
    }

    /// A collection that must land, with what it moved.
    #[track_caller]
    pub fn dlmm_collect(&mut self) -> FeeOutcome {
        self.dlmm_fee_outcome(|pad| pad.try_dlmm_collect())
    }

    /// Sends a claim or a collection that must land and measures it.
    #[track_caller]
    pub fn dlmm_fee_outcome(&mut self, send: impl FnOnce(&mut Self) -> TxResult) -> FeeOutcome {
        let owner = self.owner.pubkey();
        let payer = self.env.payer.pubkey();
        let sale_vault = sale_vault_pda(&self.mint);
        let pool_sol = self.dlmm_addresses().reserve_y;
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
}
