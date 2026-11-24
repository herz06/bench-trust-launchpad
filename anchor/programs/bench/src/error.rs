use anchor_lang::prelude::*;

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
    #[msg("Bench's payer can't be the all-zero key or this program")]
    InvalidBenchPayer,
    #[msg("The admin hasn't set Bench's payer yet")]
    BenchPayerNotSet,
    #[msg("Only Bench's payer can create tokens")]
    NotBenchPayer,
    #[msg("Token numbers run from 1 to 99,999,999")]
    InvalidTokenNumber,
    #[msg("The metadata link must be https://arweave.net/ followed by a 43-character Arweave id")]
    InvalidMetadataUri,
    #[msg("The mint's address must sort before wrapped SOL's, so the token is always token A")]
    MintNotBeforeWsol,
    #[msg("The owner must be a wallet: an account of the System Program")]
    OwnerNotSystemOwned,
    #[msg("The owner must be a wallet: an account without data")]
    OwnerHasData,
    #[msg("Bench's payer can't own a token")]
    OwnerIsBenchPayer,
    #[msg("The owner must be a wallet key, not a program address")]
    OwnerNotWalletKey,
    // Trusted sale (step 4). New codes only at the end, so earlier ones keep their numbers.
    #[msg("The approval signer can't be the all-zero key")]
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
    // Close and launch (step 5). New codes only at the end.
    #[msg("The trusted sale isn't closed, or the token is already live")]
    SaleNotClosed,
    #[msg("The close lapsed: the owner has to close the trusted sale again")]
    CloseLapsed,
    #[msg("The admin hasn't set the DAMM v2 config and the template yet")]
    LaunchSettingsNotSet,
    #[msg("The trusted sale is empty")]
    EmptySale,
    #[msg("Not this token's mint, or not wrapped SOL")]
    WrongMint,
    #[msg("Not the DAMM v2 program")]
    WrongDammProgram,
    #[msg("Not Bench's DAMM v2 config")]
    WrongDammConfig,
    #[msg("Not DAMM v2's pool authority")]
    WrongPoolAuthority,
    #[msg("The pool didn't take the full supply")]
    SupplyNotInPool,
    #[msg("The presale swap didn't use the whole presale")]
    PresaleNotFullyUsed,
    #[msg("The presale swap bought no tokens")]
    NothingBought,
    // Settings and the close.
    #[msg("Not a DAMM v2 config whose pool creator authority is this program's PDA")]
    InvalidDammConfig,
    #[msg("The starting price or the fee step doesn't follow from the starting market cap")]
    InvalidTemplate,
    #[msg("The template is frozen")]
    TemplateIsFrozen,
    #[msg("Launches are already open")]
    LaunchesAlreadyOpen,
    #[msg("Launches aren't open yet")]
    LaunchesNotOpen,
    // The payout.
    #[msg("Payout accounts come in pairs: a ticket and a token account")]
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
    // The pull and the restart.
    #[msg("The token isn't live")]
    NotLive,
    #[msg("Not this token's pool")]
    WrongPool,
    #[msg("Not this token's position")]
    WrongPosition,
    #[msg("A restart is pending: reseed has to run before the next pull")]
    RestartPending,
    #[msg("No restart is pending")]
    NoRestartPending,
    #[msg("The price isn't at the pool's minimum: the finishing sell wasn't enough")]
    PriceNotAtMinimum,
    #[msg("Not a DAMM v2 pool")]
    InvalidPool,
    // Fee claims (step 7). New codes only at the end.
    #[msg("Nothing to claim: no fees, and nothing waiting for the owner")]
    NothingToClaim,
    #[msg("The owner's wallet would hold less than its rent minimum: claim again once more has collected")]
    OwnerBelowRent,
    #[msg("Nothing to collect for Bench")]
    NothingToCollect,
    // Bench's payer in two steps (step 10). New codes only at the end.
    #[msg("No new payer waits to confirm")]
    NoPendingBenchPayer,
    #[msg("Only the payer the admin named can confirm it")]
    NotPendingBenchPayer,
    #[msg("Bench's payer must be a wallet: an account of the System Program without data")]
    BenchPayerNotWallet,
    // Before the audit (step 10, part 6). New codes only at the end.
    #[msg("Not this pool's vault")]
    WrongPoolVault,
    #[msg("Not the account holding this position's NFT for the token")]
    WrongPositionNftAccount,
    #[msg("Not DAMM v2's event authority")]
    WrongEventAuthority,
    #[msg("The pool's prices aren't where DAMM v2 keeps them: its layout or its rules have changed")]
    UnexpectedPoolPrices,
    #[msg("DAMM v2 took more from Bench's accounts than it was offered")]
    DammTookTooMuch,
    #[msg("The sale reopened less than a day ago: depositors have until then to withdraw")]
    SaleJustReopened,
    #[msg("No new admin waits to confirm")]
    NoPendingAdmin,
    #[msg("Only the admin the current one named can confirm it")]
    NotPendingAdmin,
    #[msg("Not an address that can be Bench's admin")]
    InvalidAdmin,
    // Two AMMs side by side (step 11, `docs/dlmm-pro.md`). New codes only at the end.
    #[msg("New launches don't go to this AMM: the settings name the other one")]
    WrongLaunchAmm,
    #[msg("The token's pool is on the other AMM: this instruction is not for it")]
    WrongAmm,
    // DLMM Pro's settings, pool and launch (step 11, part 2). New codes only at the end.
    #[msg("Not an AMM a launch can go to")]
    InvalidLaunchAmm,
    #[msg("New launches can go to DLMM Pro only once its template is set for the current starting market cap")]
    LaunchAmmNotReady,
    // Retired 2026-11-24 with Bench's DLMM Pro config (its pools are launch
    // pools): nothing returns it. Kept so that the codes after it keep their
    // numbers until the errors are numbered anew.
    #[msg("Retired: Bench has no DLMM Pro config")]
    InvalidDlmmConfig,
    #[msg("These values aren't the DLMM Pro template for the starting market cap in the settings")]
    InvalidDlmmTemplate,
    #[msg("Bench's DLMM Pro template isn't set")]
    DlmmSettingsNotSet,
    #[msg("The DLMM Pro template was set for another starting market cap: set it again")]
    DlmmTemplateStale,
    // Retired 2026-11-24, as `InvalidDlmmConfig` above.
    #[msg("Retired: Bench has no DLMM Pro config")]
    WrongDlmmConfig,
    #[msg("Not the DLMM Pro account this token's record or DLMM Pro itself names")]
    WrongDlmmAccount,
    #[msg("The DLMM Pro pool isn't what Bench created: its layout or its rules have changed")]
    UnexpectedDlmmPool,
    #[msg("DLMM Pro took more than it was offered: from Bench's accounts, or from whoever lent a pull's rent")]
    DlmmTookTooMuch,
    #[msg("The pull's sale didn't end on the pool's starting price")]
    DlmmNotOnFloor,
    #[msg("A fee claim moved the DLMM Pro pool's price or liquidity")]
    DlmmPoolMoved,
}
