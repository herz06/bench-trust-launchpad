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
    #[msg("Bench's payer can't be the all-zero key")]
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
}
