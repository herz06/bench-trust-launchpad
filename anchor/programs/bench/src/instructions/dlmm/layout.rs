//! Where Bench reads Meteora DLMM Pro's accounts, and what it checks there
//! (`docs/dlmm-pro.md`, section 2, item 5).
//!
//! Meteora can upgrade DLMM Pro at any time, and the token state signs every
//! call into it. So Bench looks at what DLMM Pro created or is about to be
//! given, and at what left Bench's own accounts after each call.
//!
//! Every offset is DLMM Pro's own layout, never a remembered one:
//! - a pool's header, a position's, a tick array's and an oracle's are the
//!   interface file's types (`anchor/idls/dlmm_pro.json`, SDK 0.2.0-rc.0), read
//!   through `declare_program!`'s structs and pinned at build time below;
//! - what follows a header isn't in the interface file. A pool's access
//!   extension and a tick array's ticks are laid out as the SDK decodes them
//!   (`src/helpers/layouts.ts`: `POOL_ACTIVATION_LAYOUT`, `TICK_LAYOUT`;
//!   `decodePoolExtensionsFromData`), and the tests read both from a real
//!   pool (`tests/dlmm_launch.rs`).

use anchor_lang::prelude::*;
use anchor_lang::Discriminator;
use core::mem::{offset_of, size_of};

use crate::dlmm_pro::{
    self,
    accounts::{Oracle, Pool, PositionArray, TickArray, TickArrayBitmapExtension},
    types::{BaseFeeConfig, DynamicFeeConfig, FeeConfig},
};
use crate::error::BenchError;
use crate::ASSOCIATED_TOKEN_PROGRAM;

/// DLMM Pro's pool authority (its PDA `["pool_auth"]`).
pub const DLMM_POOL_AUTHORITY: Pubkey = pubkey!("FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru");
/// DLMM Pro's event authority (its PDA `["__event_authority"]`).
pub const DLMM_EVENT_AUTHORITY: Pubkey = pubkey!("6D8NF9HL6eTrheURXz9fLvrL1L7Uzfy5JAA2bCAUEN13");
/// The SPL Memo program, which DLMM Pro's swap names.
pub const MEMO_PROGRAM: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/// The seed of a limit order's account, followed by the mint of the order's
/// NFT (the interface file's `open_limit_order`).
pub const LIMIT_ORDER_SEED: &[u8] = b"limit_order";

/// The two accounts of a limit order that DLMM Pro derives from the mint of
/// the order's NFT (the interface file's `open_limit_order`): the Token-2022
/// account that holds the NFT for `owner`, which is its associated token
/// account, and the order itself.
pub(super) fn order_addresses(owner: &Pubkey, nft_mint: &Pubkey) -> (Pubkey, Pubkey) {
    let (nft_account, _) = Pubkey::find_program_address(
        &[owner.as_ref(), anchor_spl::token_2022::ID.as_ref(), nft_mint.as_ref()],
        &ASSOCIATED_TOKEN_PROGRAM,
    );
    let (limit_order, _) = Pubkey::find_program_address(&[LIMIT_ORDER_SEED, nft_mint.as_ref()], &dlmm_pro::ID);
    (nft_account, limit_order)
}

/// DLMM Pro's pool extensions, as bits of `Pool.extensions`: bit 0 is
/// liquidity mining, bit 1 the access rule (the SDK's `PoolExtension`).
pub const EXTENSION_ACTIVATION_ACCESS: u8 = 1 << 1;
/// The access rule's two slot kinds a Bench pool uses (`ActivationMode`).
pub const ACTIVATION_OPEN: u8 = 0;
pub const ACTIVATION_BONDING_CURVE: u8 = 1;
/// The base fee by market cap, falling linearly
/// (`BaseFeeMode::MarketCapSchedulerLinear`).
pub const BASE_FEE_MARKET_CAP_LINEAR: u8 = 3;
/// Fees in token Y (wrapped SOL) only (`CollectFeeMode::OnlyY`).
pub const COLLECT_FEE_ONLY_Y: u8 = 1;
/// Activation by timestamp (`ActivationType::Timestamp`).
pub const ACTIVATION_TIMESTAMP: u8 = 1;
/// A pool made through a dynamic config (`PoolType::Dynamic`): keyed by the
/// config and its mint pair, with the config's pool creator authority as its
/// partner. DLMM Pro takes its protocol fee by this byte: a tenth of each fee
/// in such a pool (a fifth in a launch pool, `PoolType::LaunchPool`, which
/// Bench created before it had a config).
pub const POOL_TYPE_DYNAMIC: u8 = 1;

// A pool's header (discriminator included).
const POOL_TOKEN_X_MINT: usize = 8 + offset_of!(Pool, token_x_mint);
const POOL_TOKEN_Y_MINT: usize = 8 + offset_of!(Pool, token_y_mint);
const POOL_RESERVE_X: usize = 8 + offset_of!(Pool, reserve_x);
const POOL_RESERVE_Y: usize = 8 + offset_of!(Pool, reserve_y);
const POOL_CREATOR: usize = 8 + offset_of!(Pool, creator);
const POOL_FEE_CONFIG: usize = 8 + offset_of!(Pool, fee_config);
const POOL_BASE_FEE_MODE: usize =
    POOL_FEE_CONFIG + offset_of!(FeeConfig, base_fee) + offset_of!(BaseFeeConfig, base_fee_mode);
const POOL_BASE_FEE_DATA: usize =
    POOL_FEE_CONFIG + offset_of!(FeeConfig, base_fee) + offset_of!(BaseFeeConfig, data);
const POOL_DYNAMIC_FEE_INITIALIZED: usize =
    POOL_FEE_CONFIG + offset_of!(FeeConfig, dynamic_fee) + offset_of!(DynamicFeeConfig, initialized);
const POOL_PARTNER: usize = 8 + offset_of!(Pool, pool_partner);
const POOL_LIQUIDITY: usize = 8 + offset_of!(Pool, liquidity);
const POOL_INIT_SQRT_PRICE: usize = 8 + offset_of!(Pool, init_sqrt_price);
const POOL_SQRT_PRICE: usize = 8 + offset_of!(Pool, sqrt_price);
const POOL_ACTIVATION_POINT: usize = 8 + offset_of!(Pool, activation_point);
const POOL_TICK_CURRENT_ID: usize = 8 + offset_of!(Pool, tick_current_id);
const POOL_TICK_SPACING: usize = 8 + offset_of!(Pool, tick_spacing);
const POOL_PARTNER_FEE_BPS: usize = 8 + offset_of!(Pool, partner_fee_bps);
const POOL_TYPE: usize = 8 + offset_of!(Pool, pool_type);
const POOL_ACTIVATION_TYPE: usize = 8 + offset_of!(Pool, activation_type);
const POOL_COLLECT_FEE_MODE: usize = 8 + offset_of!(Pool, collect_fee_mode);
const POOL_EXTENSIONS: usize = 8 + offset_of!(Pool, extensions);
const POOL_HAS_BITMAP_EXTENSION: usize = 8 + offset_of!(Pool, is_bitmap_extension_initialized);
/// Where a pool's extensions begin.
const POOL_HEADER: usize = 8 + size_of::<Pool>();
const _: () = assert!(POOL_TOKEN_X_MINT == 8);
const _: () = assert!(POOL_TOKEN_Y_MINT == 40);
const _: () = assert!(POOL_RESERVE_X == 72);
const _: () = assert!(POOL_RESERVE_Y == 104);
const _: () = assert!(POOL_CREATOR == 136);
const _: () = assert!(POOL_BASE_FEE_MODE == 168);
const _: () = assert!(POOL_BASE_FEE_DATA == 169);
const _: () = assert!(POOL_DYNAMIC_FEE_INITIALIZED == 216);
const _: () = assert!(POOL_PARTNER == 280);
const _: () = assert!(POOL_LIQUIDITY == 328);
const _: () = assert!(POOL_INIT_SQRT_PRICE == 344);
const _: () = assert!(POOL_SQRT_PRICE == 360);
const _: () = assert!(POOL_ACTIVATION_POINT == 536);
const _: () = assert!(POOL_TICK_CURRENT_ID == 560);
const _: () = assert!(POOL_TICK_SPACING == 564);
const _: () = assert!(POOL_PARTNER_FEE_BPS == 568);
const _: () = assert!(POOL_TYPE == 570);
const _: () = assert!(POOL_ACTIVATION_TYPE == 573);
const _: () = assert!(POOL_COLLECT_FEE_MODE == 574);
const _: () = assert!(POOL_EXTENSIONS == 575);
const _: () = assert!(POOL_HAS_BITMAP_EXTENSION == 576);
const _: () = assert!(POOL_HEADER == 648);

// The access extension of a pool whose only extension it is: three addresses,
// then two slots of a mode byte and 15 bytes of data. A bonding-curve slot's
// data is a "reached" byte, six bytes of padding and the target (u64).
const ACCESS_WHITELISTED_SWAP: usize = POOL_HEADER;
const ACCESS_WHITELISTED_ADD: usize = POOL_HEADER + 32;
const ACCESS_WHITELISTED_REMOVE: usize = POOL_HEADER + 64;
const ACCESS_SLOT_0: usize = POOL_HEADER + 96;
const ACCESS_SLOT_1: usize = ACCESS_SLOT_0 + 16;
const ACCESS_TARGET_REACHED: usize = ACCESS_SLOT_1 + 1;
const ACCESS_TARGET: usize = ACCESS_SLOT_1 + 1 + 7;
/// A Bench pool's whole size: the header and the access extension.
pub const BENCH_POOL_LEN: usize = POOL_HEADER + 128;
const _: () = assert!(ACCESS_TARGET + 8 == BENCH_POOL_LEN);
const _: () = assert!(BENCH_POOL_LEN == 776);

// A position array's, a tick array's, an oracle's and a bitmap extension's
// header.
const POSITION_POOL: usize = 8 + offset_of!(PositionArray, pool);
const POSITION_NFT_MINT: usize = 8 + offset_of!(PositionArray, nft_mint);
const POSITION_HEADER: usize = 8 + size_of::<PositionArray>();
const TICK_ARRAY_POOL: usize = 8 + offset_of!(TickArray, pool);
const TICK_ARRAY_INDEX: usize = 8 + offset_of!(TickArray, tick_index);
const TICK_ARRAY_HEADER: usize = 8 + size_of::<TickArray>();
const ORACLE_POOL: usize = 8 + offset_of!(Oracle, pool);
const BITMAP_EXTENSION_POOL: usize = 8 + offset_of!(TickArrayBitmapExtension, pool);
const _: () = assert!(POSITION_POOL == 8);
const _: () = assert!(POSITION_NFT_MINT == 40);
const _: () = assert!(POSITION_HEADER == 144);
const _: () = assert!(TICK_ARRAY_POOL == 8);
const _: () = assert!(TICK_ARRAY_INDEX == 40);
const _: () = assert!(TICK_ARRAY_HEADER == 64);
const _: () = assert!(ORACLE_POOL == 8);
const _: () = assert!(BITMAP_EXTENSION_POOL == 8);

// A position in a position array (the SDK's `POSITION_LAYOUT`, 128 bytes):
// its unlocked, its permanently locked and its vesting liquidity first.
const POSITION_LEN: usize = 128;
const POSITION_UNLOCKED: usize = 0;
const POSITION_LOCKED: usize = 16;
const POSITION_VESTING: usize = 32;

// A tick in a tick array (the SDK's `TICK_LAYOUT`, 160 bytes): its price
// first, its id after five 16-byte numbers and one 8-byte one.
const TICK_LEN: usize = 160;
const TICK_SQRT_PRICE: usize = 0;
const TICK_ID: usize = 88;

// An SPL token account, of either token program: mint, holder, amount, and
// the tags of the two optional authorities (a `COption`: 4 bytes, 0 for none,
// then 32). A classic SPL token account is 165 bytes.
const TOKEN_ACCOUNT_MINT: usize = 0;
const TOKEN_ACCOUNT_HOLDER: usize = 32;
const TOKEN_ACCOUNT_AMOUNT: usize = 64;
const TOKEN_ACCOUNT_DELEGATE_TAG: usize = 72;
const TOKEN_ACCOUNT_CLOSE_AUTHORITY_TAG: usize = 129;
const TOKEN_ACCOUNT_LEN: usize = 165;

fn key_at(data: &[u8], offset: usize) -> Pubkey {
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&data[offset..offset + 32]);
    Pubkey::new_from_array(bytes)
}

fn u128_at(data: &[u8], offset: usize) -> u128 {
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&data[offset..offset + 16]);
    u128::from_le_bytes(bytes)
}

fn u64_at(data: &[u8], offset: usize) -> u64 {
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&data[offset..offset + 8]);
    u64::from_le_bytes(bytes)
}

fn i32_at(data: &[u8], offset: usize) -> i32 {
    let mut bytes = [0u8; 4];
    bytes.copy_from_slice(&data[offset..offset + 4]);
    i32::from_le_bytes(bytes)
}

/// Whether `account` is DLMM Pro's, begins with `discriminator` and is at
/// least `len` bytes long.
fn is_dlmm_account(account: &AccountInfo, data: &[u8], discriminator: &[u8], len: usize) -> bool {
    *account.owner == dlmm_pro::ID && data.len() >= len && data.starts_with(discriminator)
}

/// What Bench reads of a pool whose only extension is the access rule.
pub(super) struct BenchPool {
    pub token_x_mint: Pubkey,
    pub token_y_mint: Pubkey,
    pub reserve_x: Pubkey,
    pub reserve_y: Pubkey,
    pub creator: Pubkey,
    /// The base fee's mode and its 31 bytes of data, as DLMM Pro keeps them.
    pub base_fee_mode: u8,
    pub base_fee_data: [u8; 31],
    /// Whether the pool has a dynamic fee.
    pub has_dynamic_fee: bool,
    /// The pool's partner (the first field of `pool_partner`): the pool
    /// creator authority of the config a pool was made through, nobody's in
    /// a launch pool.
    pub partner: Pubkey,
    pub liquidity: u128,
    pub init_sqrt_price: u128,
    pub sqrt_price: u128,
    /// When the pool opened, in the unit of `activation_type`.
    pub activation_point: u64,
    /// The tick the pool counts its price in. On a tick's own price it is
    /// that tick after a move up to it and the one below after a move down,
    /// and only in the first does a range that begins there count as in range
    /// (the SDK's `swapWithPool`).
    pub tick_current_id: i32,
    pub tick_spacing: u16,
    pub partner_fee_bps: u16,
    pub pool_type: u8,
    pub activation_type: u8,
    pub collect_fee_mode: u8,
    pub has_bitmap_extension: bool,
    pub whitelisted_swap: Pubkey,
    pub whitelisted_add_liquidity: Pubkey,
    pub whitelisted_remove_liquidity: Pubkey,
    pub slot_0_mode: u8,
    pub slot_1_mode: u8,
    pub target_reached: bool,
    pub target: u64,
}

impl BenchPool {
    /// Reads `pool`, which must be an account of DLMM Pro with the pool's
    /// discriminator, exactly as long as a pool with the access extension
    /// alone, and say that this is its only extension. Anything else isn't a
    /// pool Bench created, or DLMM Pro's layout has changed:
    /// `UnexpectedDlmmPool`.
    pub fn read(pool: &AccountInfo) -> Result<Self> {
        let data = pool.try_borrow_data()?;
        require!(
            is_dlmm_account(pool, &data, Pool::DISCRIMINATOR, BENCH_POOL_LEN)
                && data.len() == BENCH_POOL_LEN
                && data[POOL_EXTENSIONS] == EXTENSION_ACTIVATION_ACCESS,
            BenchError::UnexpectedDlmmPool
        );
        let mut spacing = [0u8; 2];
        spacing.copy_from_slice(&data[POOL_TICK_SPACING..POOL_TICK_SPACING + 2]);
        let mut partner_fee = [0u8; 2];
        partner_fee.copy_from_slice(&data[POOL_PARTNER_FEE_BPS..POOL_PARTNER_FEE_BPS + 2]);
        let mut base_fee_data = [0u8; 31];
        base_fee_data.copy_from_slice(&data[POOL_BASE_FEE_DATA..POOL_BASE_FEE_DATA + 31]);
        Ok(Self {
            token_x_mint: key_at(&data, POOL_TOKEN_X_MINT),
            token_y_mint: key_at(&data, POOL_TOKEN_Y_MINT),
            reserve_x: key_at(&data, POOL_RESERVE_X),
            reserve_y: key_at(&data, POOL_RESERVE_Y),
            creator: key_at(&data, POOL_CREATOR),
            base_fee_mode: data[POOL_BASE_FEE_MODE],
            base_fee_data,
            has_dynamic_fee: data[POOL_DYNAMIC_FEE_INITIALIZED] != 0,
            partner: key_at(&data, POOL_PARTNER),
            liquidity: u128_at(&data, POOL_LIQUIDITY),
            init_sqrt_price: u128_at(&data, POOL_INIT_SQRT_PRICE),
            sqrt_price: u128_at(&data, POOL_SQRT_PRICE),
            activation_point: u64_at(&data, POOL_ACTIVATION_POINT),
            tick_current_id: i32_at(&data, POOL_TICK_CURRENT_ID),
            tick_spacing: u16::from_le_bytes(spacing),
            partner_fee_bps: u16::from_le_bytes(partner_fee),
            pool_type: data[POOL_TYPE],
            activation_type: data[POOL_ACTIVATION_TYPE],
            collect_fee_mode: data[POOL_COLLECT_FEE_MODE],
            has_bitmap_extension: data[POOL_HAS_BITMAP_EXTENSION] != 0,
            whitelisted_swap: key_at(&data, ACCESS_WHITELISTED_SWAP),
            whitelisted_add_liquidity: key_at(&data, ACCESS_WHITELISTED_ADD),
            whitelisted_remove_liquidity: key_at(&data, ACCESS_WHITELISTED_REMOVE),
            slot_0_mode: data[ACCESS_SLOT_0],
            slot_1_mode: data[ACCESS_SLOT_1],
            target_reached: data[ACCESS_TARGET_REACHED] != 0,
            target: u64_at(&data, ACCESS_TARGET),
        })
    }

    /// Whether this is a pool made through a config whose pool creator
    /// authority is `pool_creator`, with no partner share: the kind of pool
    /// Bench creates, in which DLMM Pro takes a tenth of each fee and nobody
    /// gets a partner's share of that. Checked when the pool is created, and
    /// only then: a pull must not depend on bytes Meteora could come to use
    /// otherwise, and a token created before Bench had a config keeps its
    /// launch pool.
    pub fn is_config_pool_of(&self, pool_creator: &Pubkey) -> bool {
        self.pool_type == POOL_TYPE_DYNAMIC
            && self.partner == *pool_creator
            && self.partner_fee_bps == 0
    }

    /// The access rule Bench gave the pool: `token_state` alone may add and
    /// remove liquidity (and place orders), nobody is named for swaps, swaps
    /// are open from the start (an open slot), and the rest opens only at a
    /// target (a bonding-curve slot).
    fn has_benchs_access_rule(&self, token_state: &Pubkey) -> bool {
        self.whitelisted_add_liquidity == *token_state
            && self.whitelisted_remove_liquidity == *token_state
            && self.whitelisted_swap == Pubkey::default()
            && self.slot_0_mode == ACTIVATION_OPEN
            && self.slot_1_mode == ACTIVATION_BONDING_CURVE
    }

    /// Whether the pool is closed to everyone but `token_state`: Bench's
    /// access rule, its target not reached.
    pub fn is_closed_to(&self, token_state: &Pubkey) -> bool {
        self.has_benchs_access_rule(token_state) && !self.target_reached
    }

    /// Whether DLMM Pro has opened the pool to everyone, which it does for
    /// good once a swap takes the price to the access rule's target, the top
    /// of the range (`docs/dlmm-pro.md`, section 2, item 6): Bench's access
    /// rule, its target reached.
    pub fn is_opened_from(&self, token_state: &Pubkey) -> bool {
        self.has_benchs_access_rule(token_state) && self.target_reached
    }
}

/// `position` is DLMM Pro's position array of `pool` whose NFT is `nft_mint`.
pub(super) fn check_position(position: &AccountInfo, pool: &Pubkey, nft_mint: &Pubkey) -> Result<()> {
    let data = position.try_borrow_data()?;
    require!(
        is_dlmm_account(position, &data, PositionArray::DISCRIMINATOR, 8 + size_of::<PositionArray>())
            && key_at(&data, POSITION_POOL) == *pool
            && key_at(&data, POSITION_NFT_MINT) == *nft_mint,
        BenchError::WrongDlmmAccount
    );
    Ok(())
}

/// The liquidity of the program's position: the first slot of its position
/// array, which `dlmm_create_pool` opened. All of it is unlocked: only the
/// token state could lock or vest any, and the program never does, so
/// anything else is `UnexpectedDlmmPool`. The account is the one the token's
/// record names; here it must still be DLMM Pro's position array.
pub(super) fn position_liquidity(position: &AccountInfo) -> Result<u128> {
    let data = position.try_borrow_data()?;
    require!(
        is_dlmm_account(position, &data, PositionArray::DISCRIMINATOR, POSITION_HEADER + POSITION_LEN)
            && u128_at(&data, POSITION_HEADER + POSITION_LOCKED) == 0
            && u128_at(&data, POSITION_HEADER + POSITION_VESTING) == 0,
        BenchError::UnexpectedDlmmPool
    );
    Ok(u128_at(&data, POSITION_HEADER + POSITION_UNLOCKED))
}

/// `nft_account` is a Token-2022 account holding exactly one of `nft_mint`
/// for `holder`: the position's NFT, in the token state's name.
pub(super) fn check_nft_account(nft_account: &AccountInfo, nft_mint: &Pubkey, holder: &Pubkey) -> Result<()> {
    let data = nft_account.try_borrow_data()?;
    require!(
        *nft_account.owner == anchor_spl::token_2022::ID
            && data.len() >= TOKEN_ACCOUNT_AMOUNT + 8
            && key_at(&data, TOKEN_ACCOUNT_MINT) == *nft_mint
            && key_at(&data, TOKEN_ACCOUNT_HOLDER) == *holder
            && u64_at(&data, TOKEN_ACCOUNT_AMOUNT) == 1,
        BenchError::WrongPositionNftAccount
    );
    Ok(())
}

/// `tick_array` is DLMM Pro's tick array number `index` of `pool`.
pub(super) fn check_tick_array(tick_array: &AccountInfo, pool: &Pubkey, index: i32) -> Result<()> {
    let data = tick_array.try_borrow_data()?;
    require!(
        is_dlmm_account(tick_array, &data, TickArray::DISCRIMINATOR, TICK_ARRAY_HEADER)
            && key_at(&data, TICK_ARRAY_POOL) == *pool
            && i32_at(&data, TICK_ARRAY_INDEX) == index,
        BenchError::WrongDlmmAccount
    );
    Ok(())
}

/// The price DLMM Pro keeps for `tick` in `tick_array`, if the array holds
/// that tick: a tick array is its header and then the ticks someone has used
/// in it, one after the other (the SDK's `decodeTicksFromData`). The array's
/// header is the caller's to check.
pub(super) fn tick_price(tick_array: &AccountInfo, tick: i32) -> Result<Option<u128>> {
    let data = tick_array.try_borrow_data()?;
    let mut offset = TICK_ARRAY_HEADER;
    while offset + TICK_LEN <= data.len() {
        if i32_at(&data, offset + TICK_ID) == tick {
            return Ok(Some(u128_at(&data, offset + TICK_SQRT_PRICE)));
        }
        offset += TICK_LEN;
    }
    Ok(None)
}

/// `oracle` is DLMM Pro's oracle of `pool`.
pub(super) fn check_oracle(oracle: &AccountInfo, pool: &Pubkey) -> Result<()> {
    let data = oracle.try_borrow_data()?;
    require!(
        is_dlmm_account(oracle, &data, Oracle::DISCRIMINATOR, 8 + size_of::<Oracle>())
            && key_at(&data, ORACLE_POOL) == *pool,
        BenchError::WrongDlmmAccount
    );
    Ok(())
}

/// The pool's tick array bitmap extension, where a call must name it: the
/// passed account if the pool says it has one (it must then be DLMM Pro's
/// extension of this pool), `None` if it has none. Anyone can create one for
/// any pool, so every instruction that swaps or adds carries the account.
pub(super) fn bitmap_extension_of<'a, 'info>(
    has_bitmap_extension: bool,
    extension: &'a AccountInfo<'info>,
    pool: &Pubkey,
) -> Result<Option<&'a AccountInfo<'info>>> {
    if !has_bitmap_extension {
        return Ok(None);
    }
    let data = extension.try_borrow_data()?;
    require!(
        is_dlmm_account(
            extension,
            &data,
            TickArrayBitmapExtension::DISCRIMINATOR,
            8 + size_of::<TickArrayBitmapExtension>()
        ) && key_at(&data, BITMAP_EXTENSION_POOL) == *pool,
        BenchError::WrongDlmmAccount
    );
    Ok(Some(extension))
}

/// The tokens in an SPL token account, read from its bytes: the balance as
/// it stands after a call into DLMM Pro, whatever was read before.
pub(super) fn token_amount(account: &AccountInfo) -> Result<u64> {
    let data = account.try_borrow_data()?;
    require!(
        *account.owner == anchor_spl::token::ID && data.len() >= TOKEN_ACCOUNT_AMOUNT + 8,
        BenchError::WrongDlmmAccount
    );
    Ok(u64_at(&data, TOKEN_ACCOUNT_AMOUNT))
}

/// The token vault is still whole: held by the token state, with no delegate
/// and no close authority, read from its bytes as they stand after a call
/// into DLMM Pro. Else `VaultNotIntact`.
///
/// The token state signs Bench's calls into DLMM Pro with the vault writable,
/// so a hostile or broken DLMM Pro build could use that signature to approve
/// a delegate, set a close authority or hand the vault to another holder,
/// none of which changes its balance (the first review's H012, 2026-11-27).
/// Checked after every such call, the change reverts with the instruction.
pub(super) fn token_vault_intact(token_vault: &AccountInfo, token_state: &Pubkey) -> Result<()> {
    let data = token_vault.try_borrow_data()?;
    require!(
        *token_vault.owner == anchor_spl::token::ID
            && data.len() == TOKEN_ACCOUNT_LEN
            && key_at(&data, TOKEN_ACCOUNT_HOLDER) == *token_state
            && data[TOKEN_ACCOUNT_DELEGATE_TAG..TOKEN_ACCOUNT_DELEGATE_TAG + 4] == [0; 4]
            && data[TOKEN_ACCOUNT_CLOSE_AUTHORITY_TAG..TOKEN_ACCOUNT_CLOSE_AUTHORITY_TAG + 4] == [0; 4],
        BenchError::VaultNotIntact
    );
    Ok(())
}

/// What Bench's token vault and its wrapped-SOL account hold: (tokens,
/// lamports of wrapped SOL). Every call also checks that the token vault is
/// still whole (`token_vault_intact`), so each read after a call into DLMM
/// Pro is that check too.
pub(super) fn balances(token_vault: &AccountInfo, wsol: &AccountInfo, token_state: &Pubkey) -> Result<(u64, u64)> {
    token_vault_intact(token_vault, token_state)?;
    Ok((token_amount(token_vault)?, token_amount(wsol)?))
}

/// After a call into DLMM Pro: at most `tokens` left the token vault and at
/// most `lamports` left the wrapped-SOL account, else `DlmmTookTooMuch`. The
/// token state signs every call and has authority over both accounts, or the
/// launch payer does for the launch's wrapped SOL.
pub(super) fn took_at_most(before: (u64, u64), after: (u64, u64), tokens: u64, lamports: u64) -> Result<()> {
    require!(
        after.0.saturating_add(tokens) >= before.0 && after.1.saturating_add(lamports) >= before.1,
        BenchError::DlmmTookTooMuch
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fixed_addresses_are_dlmm_pro_s() {
        // Seeds from the SDK (`src/helpers/pda.ts`, `src/constants.ts`:
        // `POOL_AUTHORITY_PREFIX`) and Anchor's event authority.
        assert_eq!(
            Pubkey::find_program_address(&[b"pool_auth"], &dlmm_pro::ID).0,
            DLMM_POOL_AUTHORITY
        );
        assert_eq!(
            Pubkey::find_program_address(&[b"__event_authority"], &dlmm_pro::ID).0,
            DLMM_EVENT_AUTHORITY
        );
    }

    #[test]
    fn a_limit_order_s_two_accounts_are_derived_as_the_interface_file_says() {
        let idl: serde_json::Value =
            serde_json::from_str(include_str!("../../../../../idls/dlmm_pro.json")).unwrap();
        let open = idl["instructions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|instruction| instruction["name"] == "open_limit_order")
            .unwrap();
        let account = |name: &str| {
            open["accounts"]
                .as_array()
                .unwrap()
                .iter()
                .find(|account| account["name"] == name)
                .unwrap()
                .clone()
        };
        let bytes = |value: &serde_json::Value| -> Vec<u8> {
            value.as_array().unwrap().iter().map(|byte| byte.as_u64().unwrap() as u8).collect()
        };
        // The order: `["limit_order", the NFT's mint]`, an address of DLMM
        // Pro's own.
        let order = account("limit_order");
        let seeds = order["pda"]["seeds"].as_array().unwrap();
        assert_eq!(seeds.len(), 2);
        assert_eq!(seeds[0]["kind"], "const");
        assert_eq!(bytes(&seeds[0]["value"]), LIMIT_ORDER_SEED);
        assert_eq!((seeds[1]["kind"].as_str(), seeds[1]["path"].as_str()), (Some("account"), Some("nft_mint")));
        assert!(order["pda"]["program"].is_null());
        // The NFT's account: the owner's associated token account under
        // Token-2022.
        let nft_account = account("nft_account");
        let seeds: Vec<(&str, &str)> = nft_account["pda"]["seeds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|seed| (seed["kind"].as_str().unwrap(), seed["path"].as_str().unwrap()))
            .collect();
        assert_eq!(seeds, [("account", "owner"), ("account", "token2022_program"), ("account", "nft_mint")]);
        assert_eq!(bytes(&nft_account["pda"]["program"]["value"]), ASSOCIATED_TOKEN_PROGRAM.to_bytes());
        assert_eq!(account("token2022_program")["address"], anchor_spl::token_2022::ID.to_string());

        // And the function gives those two.
        let (owner, mint) = (Pubkey::new_from_array([3; 32]), Pubkey::new_from_array([5; 32]));
        let (nft_account, limit_order) = order_addresses(&owner, &mint);
        assert_eq!(
            nft_account,
            Pubkey::find_program_address(
                &[owner.as_ref(), anchor_spl::token_2022::ID.as_ref(), mint.as_ref()],
                &ASSOCIATED_TOKEN_PROGRAM
            )
            .0
        );
        assert_eq!(limit_order, Pubkey::find_program_address(&[b"limit_order", mint.as_ref()], &dlmm_pro::ID).0);
    }

    #[test]
    fn the_access_extension_is_128_bytes_after_the_header() {
        // `POOL_ACTIVATION_LAYOUT`: three addresses and two 16-byte slots.
        assert_eq!(ACCESS_WHITELISTED_SWAP, 648);
        assert_eq!(ACCESS_WHITELISTED_ADD, 680);
        assert_eq!(ACCESS_WHITELISTED_REMOVE, 712);
        assert_eq!(ACCESS_SLOT_0, 744);
        assert_eq!(ACCESS_SLOT_1, 760);
        assert_eq!(ACCESS_TARGET_REACHED, 761);
        assert_eq!(ACCESS_TARGET, 768);
    }

    #[test]
    fn nothing_may_take_more_than_it_was_given() {
        assert!(took_at_most((10, 10), (10, 10), 0, 0).is_ok());
        assert!(took_at_most((10, 10), (4, 12), 6, 0).is_ok());
        assert!(took_at_most((10, 10), (3, 12), 6, 0).is_err());
        assert!(took_at_most((10, 10), (10, 9), 0, 0).is_err());
        assert!(took_at_most((10, 10), (10, 5), 0, 5).is_ok());
        assert!(took_at_most((u64::MAX, 0), (0, 0), u64::MAX, 0).is_ok());
    }
}
