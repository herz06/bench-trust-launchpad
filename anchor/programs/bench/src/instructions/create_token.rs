//! Token creation, which opens the owner's trusted sale
//! (`docs/creator-withdrawal-model.md`, Token creation and trusted sale
//! opening).
//!
//! `handle_create_token` is the instruction's body; its rules are on its entry
//! point in `lib.rs`.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::metadata::{
    create_metadata_accounts_v3, mpl_token_metadata::types::DataV2, CreateMetadataAccountsV3,
    Metadata,
};
use anchor_spl::token::{
    self, spl_token::instruction::AuthorityType, Mint, MintTo, SetAuthority, Token, TokenAccount,
};

use crate::error::BenchError;
use crate::events::TokenCreated;
use crate::state::{Global, SalePhase, TokenNumber, TokenState};
use crate::token_rules::{
    is_metadata_uri, is_valid_token_number, is_wallet_key, sorts_before_wsol, token_name,
    token_symbol,
};
use crate::{
    GLOBAL_SEED, METADATA_SEED, SALE_VAULT_SEED, TOKEN_DECIMALS, TOKEN_NUMBER_SEED,
    TOKEN_STATE_SEED, TOKEN_VAULT_SEED, TOTAL_SUPPLY,
};

pub fn handle_create_token(ctx: Context<CreateToken>, number: u32, uri: String) -> Result<()> {
    require!(is_valid_token_number(number), BenchError::InvalidTokenNumber);
    require!(is_metadata_uri(uri.as_bytes()), BenchError::InvalidMetadataUri);

    let owner = ctx.accounts.owner.key();
    let mint = ctx.accounts.mint.key();
    let state_bump = [ctx.bumps.token_state];
    let state_seeds: &[&[u8]] = &[TOKEN_STATE_SEED, owner.as_ref(), &state_bump];
    let signer: &[&[&[u8]]] = &[state_seeds];

    // Metadata nobody can change, Bench included: no creators, no
    // collection, no royalties; the token state is its update authority.
    create_metadata_accounts_v3(
        CpiContext::new_with_signer(
            ctx.accounts.token_metadata_program.key(),
            CreateMetadataAccountsV3 {
                metadata: ctx.accounts.metadata.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                mint_authority: ctx.accounts.token_state.to_account_info(),
                payer: ctx.accounts.bench_payer.to_account_info(),
                update_authority: ctx.accounts.token_state.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
                rent: ctx.accounts.rent.to_account_info(),
            },
            signer,
        ),
        DataV2 {
            name: token_name(number),
            symbol: token_symbol(number),
            uri,
            seller_fee_basis_points: 0,
            creators: None,
            collection: None,
            uses: None,
        },
        false,
        true,
        None,
    )?;

    // The full supply into the program's vault; then nobody can mint again.
    token::mint_to(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            MintTo {
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.token_vault.to_account_info(),
                authority: ctx.accounts.token_state.to_account_info(),
            },
            signer,
        ),
        TOTAL_SUPPLY,
    )?;
    token::set_authority(
        CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            SetAuthority {
                current_authority: ctx.accounts.token_state.to_account_info(),
                account_or_mint: ctx.accounts.mint.to_account_info(),
            },
            signer,
        ),
        AuthorityType::MintTokens,
        None,
    )?;

    // The trusted sale's SOL vault exists from now on: topped up to the
    // rent-exempt minimum (it may already hold lamports someone sent).
    let missing = Rent::get()?
        .minimum_balance(0)
        .saturating_sub(ctx.accounts.sale_vault.lamports());
    if missing > 0 {
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.bench_payer.to_account_info(),
                    to: ctx.accounts.sale_vault.to_account_info(),
                },
            ),
            missing,
        )?;
    }

    let token_state = &mut ctx.accounts.token_state;
    token_state.owner = owner;
    token_state.mint = mint;
    token_state.number = number;
    token_state.phase = SalePhase::Open;
    token_state.created_at = Clock::get()?.unix_timestamp;
    token_state.bump = ctx.bumps.token_state;
    token_state.token_vault_bump = ctx.bumps.token_vault;
    token_state.sale_vault_bump = ctx.bumps.sale_vault;
    token_state.presale_total = 0;
    token_state.depositors = 0;
    token_state.closed_at = 0;
    token_state.reopened_at = 0;
    token_state.reserved = [0u8; 36];

    let token_number = &mut ctx.accounts.token_number;
    token_number.mint = mint;
    token_number.bump = ctx.bumps.token_number;

    emit!(TokenCreated { mint, owner, number });
    Ok(())
}

#[derive(Accounts)]
#[instruction(number: u32)]
pub struct CreateToken<'info> {
    /// Bench's payer, the only signer besides the new mint: pays the rent,
    /// Metaplex's fee and the transaction fee.
    #[account(mut)]
    pub bench_payer: Signer<'info>,
    #[account(
        seeds = [GLOBAL_SEED],
        bump = global.bump,
        constraint = global.has_bench_payer() @ BenchError::BenchPayerNotSet,
        constraint = global.bench_payer == bench_payer.key() @ BenchError::NotBenchPayer
    )]
    pub global: Box<Account<'info, Global>>,
    /// The owner's wallet (the member's Turnkey wallet), not a signer: Bench
    /// created it at sign-up and knows its address. It must be a wallet: a
    /// System Program account without data, not Bench's payer, and a key on the
    /// ed25519 curve, so never a program address such as another token's vault.
    /// CHECK: the constraints below.
    #[account(
        constraint = *owner.owner == system_program::ID @ BenchError::OwnerNotSystemOwned,
        constraint = owner.data_is_empty() @ BenchError::OwnerHasData,
        constraint = owner.key() != bench_payer.key() @ BenchError::OwnerIsBenchPayer,
        constraint = is_wallet_key(&owner.key()) @ BenchError::OwnerNotWalletKey
    )]
    pub owner: UncheckedAccount<'info>,
    /// One token per owner wallet. Mint authority until it's revoked here,
    /// the vault's authority and the metadata's update authority.
    #[account(
        init,
        payer = bench_payer,
        space = TokenState::SPACE,
        seeds = [TOKEN_STATE_SEED, owner.key().as_ref()],
        bump
    )]
    pub token_state: Box<Account<'info, TokenState>>,
    /// One token per number.
    #[account(
        init,
        payer = bench_payer,
        space = TokenNumber::SPACE,
        seeds = [TOKEN_NUMBER_SEED, number.to_le_bytes().as_ref()],
        bump
    )]
    pub token_number: Box<Account<'info, TokenNumber>>,
    /// The new mint: a fresh keypair whose address sorts before wrapped SOL's.
    #[account(
        init,
        payer = bench_payer,
        mint::decimals = TOKEN_DECIMALS,
        mint::authority = token_state,
        mint::token_program = token_program,
        constraint = sorts_before_wsol(&mint.key()) @ BenchError::MintNotBeforeWsol
    )]
    pub mint: Box<Account<'info, Mint>>,
    /// The full supply, held by the program until launch.
    #[account(
        init,
        payer = bench_payer,
        seeds = [TOKEN_VAULT_SEED, mint.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = token_state,
        token::token_program = token_program
    )]
    pub token_vault: Box<Account<'info, TokenAccount>>,
    /// The trusted sale's SOL: a System Program account without data.
    #[account(
        mut,
        seeds = [SALE_VAULT_SEED, mint.key().as_ref()],
        bump
    )]
    pub sale_vault: SystemAccount<'info>,
    /// The mint's Metaplex metadata account, created by the Token Metadata program.
    /// CHECK: address checked (Metaplex's PDA for the mint).
    #[account(
        mut,
        seeds = [METADATA_SEED, token_metadata_program.key().as_ref(), mint.key().as_ref()],
        bump,
        seeds::program = token_metadata_program.key()
    )]
    pub metadata: UncheckedAccount<'info>,
    pub token_metadata_program: Program<'info, Metadata>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}
