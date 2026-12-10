use anchor_lang::prelude::*;

/// The program's errors, numbered from 6000 in this order. The numbers were
/// set anew when DLMM Pro became the only AMM (step 12, the second release;
/// the table from the old numbers is in `docs/docs-index.md`). From here on a
/// new error goes at the end, so that none of these moves again.
#[error_code]
pub enum BenchError {
    #[msg("Only the program's upgrade authority may initialize the global settings")]
    NotUpgradeAuthority,
    #[msg("Only the admin may change the global settings")]
    NotAdmin,
    #[msg("The origin must be 1-64 printable ASCII characters without spaces, quotes or backslashes")]
    InvalidOrigin,
    #[msg("This instruction must be called directly in the transaction, not through another program")]
    NotTopLevel,
    #[msg("Not the Instructions sysvar")]
    WrongSysvar,
    #[msg("No secp256r1 instruction where the passkey signature should be")]
    MissingPasskeySignature,
    #[msg("The secp256r1 instruction must verify exactly one signature, all inside itself")]
    BadPasskeySignature,
    #[msg("The signed message is not WebAuthn authenticator data plus a client data hash")]
    BadPasskeyMessage,
    #[msg("The passkey approval lacks user presence or user verification")]
    PasskeyNotVerified,
    #[msg("The passkey approval is not for this challenge")]
    WrongPasskeyChallenge,
    #[msg("The passkey's client data is not from Bench's site")]
    WrongClientData,
    #[msg("The passkey approval has expired")]
    ApprovalExpired,
    #[msg("The passkey approval is valid for too long")]
    ApprovalTooLong,
    #[msg("The proof is not signed by the key being registered")]
    WrongPasskey,
    #[msg("The approving passkey is not one of the owner's pull keys")]
    UnknownPasskey,
    #[msg("This key is already one of the owner's pull keys")]
    PullKeyAlreadyRegistered,
    // The next three were the refusals of adding and removing keys, removed
    // on 2026-11-28. Nothing returns them; they stay so that no later
    // error's number moves.
    #[msg("This key is not one of the owner's pull keys")]
    PullKeyNotRegistered,
    #[msg("The owner already has the maximum number of pull keys")]
    TooManyPullKeys,
    #[msg("The last pull key can't be removed")]
    LastPullKey,
    #[msg("No pull-key recovery is pending")]
    NoRecoveryPending,
    #[msg("These pull keys belong to another owner")]
    WrongOwner,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Bench's payer can't be the all-zero key, this program, the approval signer or a published test key")]
    InvalidBenchPayer,
    #[msg("The admin hasn't set Bench's payer yet")]
    BenchPayerNotSet,
    #[msg("Only Bench's payer can create tokens")]
    NotBenchPayer,
    #[msg("Token numbers run from 1 to 99,999,999")]
    InvalidTokenNumber,
    #[msg("The metadata link must be https://arweave.net/ followed by a 43-character Arweave id")]
    InvalidMetadataUri,
    #[msg("The mint's address must sort before wrapped SOL's, so every pool has its two tokens in the same order")]
    MintNotBeforeWsol,
    #[msg("The owner must be a wallet: an account of the System Program")]
    OwnerNotSystemOwned,
    #[msg("The owner must be a wallet: an account without data")]
    OwnerHasData,
    #[msg("Bench's payer can't own a token")]
    OwnerIsBenchPayer,
    #[msg("The owner must be a wallet key, not a program address")]
    OwnerNotWalletKey,
    // The trusted sale.
    #[msg("The approval signer can't be the all-zero key, this program, Bench's payer or a published test key")]
    InvalidApprovalSigner,
    #[msg("The admin hasn't set the approval signer yet")]
    ApprovalSignerNotSet,
    #[msg("No Ed25519 approval directly before the deposit")]
    MissingApproval,
    #[msg("The Ed25519 instruction must verify exactly one signature, all inside itself")]
    BadApprovalSignature,
    #[msg("The approval isn't signed by Bench's approval key")]
    WrongApprovalSigner,
    #[msg("The approval isn't a Bench deposit approval for this program")]
    BadApprovalMessage,
    #[msg("The approval is for another wallet")]
    ApprovalNotForThisWallet,
    #[msg("The approval is for another token")]
    ApprovalNotForThisToken,
    #[msg("The deposit approval has expired")]
    DepositApprovalExpired,
    #[msg("The deposit approval is valid for too long")]
    DepositApprovalTooLong,
    #[msg("This approval was already used: each deposit needs a new one")]
    ApprovalAlreadyUsed,
    #[msg("The trusted sale isn't open")]
    SaleNotOpen,
    #[msg("The owner can't deposit into their own trusted sale")]
    OwnerCantDeposit,
    #[msg("A deposit must be at least 0.001 SOL")]
    DepositTooSmall,
    #[msg("This ticket belongs to another depositor or token")]
    WrongTicket,
    #[msg("Nothing to withdraw: the ticket is empty")]
    EmptyTicket,
    #[msg("The ticket still holds a deposit")]
    TicketNotEmpty,
    #[msg("The ticket's last approval hasn't expired yet")]
    TicketApprovalLive,
    // The close and the launch.
    #[msg("The trusted sale isn't closed, or the token is already live")]
    SaleNotClosed,
    #[msg("The close lapsed: the owner has to close the trusted sale again")]
    CloseLapsed,
    #[msg("The sale reopened less than a day ago: depositors have until then to withdraw")]
    SaleJustReopened,
    #[msg("The admin hasn't set the template yet")]
    LaunchSettingsNotSet,
    #[msg("The trusted sale is empty")]
    EmptySale,
    #[msg("Not this token's mint, or not wrapped SOL")]
    WrongMint,
    #[msg("The pool didn't take the full supply")]
    SupplyNotInPool,
    #[msg("The presale swap didn't use the whole presale")]
    PresaleNotFullyUsed,
    #[msg("The presale swap bought no tokens")]
    NothingBought,
    // The launch settings.
    #[msg("The template is frozen")]
    TemplateIsFrozen,
    #[msg("Launches are already open")]
    LaunchesAlreadyOpen,
    #[msg("Launches aren't open yet")]
    LaunchesNotOpen,
    // The payout.
    #[msg("Payout accounts come in threes: a ticket, its depositor's wallet and token account")]
    OddPayoutAccounts,
    #[msg("Not a ticket of this token's trusted sale")]
    WrongPayoutTicket,
    #[msg("The token account isn't the depositor's, or holds another token")]
    WrongPayoutDestination,
    // The treasury.
    #[msg("The treasury can't be the zero address or the account the fees collect in")]
    InvalidTreasury,
    #[msg("The treasury isn't set")]
    TreasuryNotSet,
    #[msg("Not the treasury in the settings")]
    WrongTreasury,
    #[msg("Nothing to forward to the treasury")]
    NothingToSweep,
    #[msg("The treasury would hold less than its rent minimum")]
    TreasuryBelowRent,
    // The pull and the fee claims.
    #[msg("The token isn't live")]
    NotLive,
    #[msg("Nothing to claim: no fees, and nothing waiting for the owner")]
    NothingToClaim,
    #[msg("The owner's wallet would hold less than its rent minimum: claim again once more has collected")]
    OwnerBelowRent,
    #[msg("Nothing to collect for Bench")]
    NothingToCollect,
    // Bench's payer and the admin, each named and then confirmed.
    #[msg("No new payer waits to confirm")]
    NoPendingBenchPayer,
    #[msg("Only the payer the admin named can confirm it")]
    NotPendingBenchPayer,
    #[msg("Bench's payer must be a wallet: an account of the System Program without data")]
    BenchPayerNotWallet,
    #[msg("No new admin waits to confirm")]
    NoPendingAdmin,
    #[msg("Only the admin the current one named can confirm it")]
    NotPendingAdmin,
    #[msg("Not an address that can be Bench's admin")]
    InvalidAdmin,
    // Meteora DLMM Pro (`docs/dlmm-pro.md`).
    #[msg("The token's launch record isn't DLMM Pro's: it is from before DLMM Pro became Bench's only AMM, and the token is retired")]
    WrongAmm,
    #[msg("These values aren't the template for this starting market cap")]
    InvalidDlmmTemplate,
    #[msg("Not the DLMM Pro account this token's record or DLMM Pro itself names")]
    WrongDlmmAccount,
    #[msg("Not the account holding this position's NFT for the token")]
    WrongPositionNftAccount,
    #[msg("The DLMM Pro pool isn't what Bench created: its layout or its rules have changed")]
    UnexpectedDlmmPool,
    #[msg("DLMM Pro took more than it was offered: from Bench's accounts, or from whoever lent a pull's rent")]
    DlmmTookTooMuch,
    #[msg("The pull's sale didn't end on the pool's starting price")]
    DlmmNotOnFloor,
    #[msg("A fee claim moved the DLMM Pro pool's price or liquidity")]
    DlmmPoolMoved,
    // The bottom-up fill (step 15).
    #[msg("A deposit's seal can't be all zero or the mark of a waiting refund")]
    BadSeal,
    #[msg("The level and the secret don't match the order's seal")]
    WrongSeal,
    #[msg("Not the orders account of this token's close, or it isn't at its full size yet")]
    WrongFillOrders,
    #[msg("The fill book is at its full size already")]
    FillBookFull,
    #[msg("More orders than the fill book has room for")]
    TooManyOrders,
    #[msg("The fill has started: no more orders can be revealed")]
    RevealClosed,
    #[msg("Orders are still unrevealed, and the reveal deadline hasn't passed")]
    RevealPending,
    #[msg("No order has been revealed")]
    NothingRevealed,
    #[msg("The sale's orders aren't filled yet")]
    NotFilled,
    #[msg("The sale's orders are filled already")]
    AlreadyFilled,
    #[msg("One level and one secret for each ticket")]
    BadRevealData,
    #[msg("Not the wallet of the ticket's depositor")]
    WrongPayoutWallet,
    #[msg("No refund waits in this ticket")]
    RefundNotWaiting,
    #[msg("The wallet would hold less than its rent minimum: it needs some SOL first")]
    WalletBelowRent,
    #[msg("This fill book belongs to the token's current close")]
    FillBookInUse,
    // The audit's fixes (2026-11-26): signatures that can't be kept for
    // later, Bench's approval of a pull key, and SOL only to plain wallets.
    #[msg("This step can't be in a durable-nonce transaction: it must land while its signatures are fresh")]
    DurableNonceRefused,
    #[msg("No Ed25519 approval by Bench directly before the new passkey's proof")]
    MissingKeyApproval,
    #[msg("The approval isn't Bench's approval of a pull key for this step and this program")]
    BadKeyApproval,
    #[msg("The approval is for another passkey")]
    ApprovalNotForThisKey,
    #[msg("Bench's approval of the passkey has expired")]
    KeyApprovalExpired,
    #[msg("Bench's approval of the passkey is valid for too long")]
    KeyApprovalTooLong,
    #[msg("The wallet must be a plain wallet: an account of the System Program without data")]
    WalletNotPlain,
    // The second review's fixes (2026-11-27): launches only on a frozen
    // template, the token vault kept whole through DLMM Pro's calls, and
    // tokens that wait in their ticket when the depositor's account isn't
    // clean.
    #[msg("Freeze the template before opening launches")]
    TemplateNotFrozen,
    #[msg("The token vault must be held by the token state, with no delegate and no close authority")]
    VaultNotIntact,
    #[msg("No tokens wait in this ticket")]
    TokensNotWaiting,
    #[msg("Tokens still wait in this ticket: claim them first")]
    TokensStillWaiting,
    #[msg("The account must be the depositor's own token account of this mint, with no delegate and no close authority")]
    DestinationNotClean,
    #[msg("Only the depositor can have their tokens paid into an account other than their associated one")]
    OtherAccountNeedsDepositor,
    #[msg("The depositor's wallet isn't an account of the System Program any more: another program, or a token multisig, could act for it")]
    WalletNotSystemOwned,
    // Pools through Bench's DLMM Pro config (2026-12-10).
    #[msg("The account must be a DLMM Pro dynamic config whose pool creator authority is this program's PDA, with no permission and no partner share")]
    InvalidDlmmConfig,
    #[msg("Set Bench's DLMM Pro config before creating a pool")]
    DlmmConfigNotSet,
}
