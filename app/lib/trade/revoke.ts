/**
 * What a member can put right on their own token accounts from the page,
 * in one signature of their wallet, in their own browser, the way a trade
 * is made (client.ts, send.ts: simulated first, signed, sent and followed;
 * the wallet pays the network fee): the second review's H-04, 2026-11-27.
 *
 * - **Revoke** takes back every delegate on the accounts named: someone a
 *   copied session let move tokens out of them, without the member's
 *   signature, for as long as the delegate stands. The Token program's
 *   `Revoke`, one for each account, all in one transaction (up to
 *   `REVOKE_MOST_ACCOUNTS`; a page with more revokes them that many at a
 *   time).
 * - **A close authority can't be taken back by the member:** only the one
 *   who holds it can change it. The remedy is a new account of the
 *   member's: what Bench's program pays waits, and is claimed into any
 *   clean account they hold (`claim_tokens`). **Receive in a new account**
 *   (`receiveTokens`) opens one and claims into it, in one transaction: for
 *   tokens that wait because the associated account has someone else's
 *   close authority, or another wallet holds it. The new account is the
 *   member's at their receive address; where something else holds that
 *   address (a copied session can occupy it for good: the verification
 *   round's R-H-04-V1), at an address drawn for this Receive
 *   (instructions.ts: newReceiveSeed), which the trade box and the
 *   portfolio find again by listing the wallet's accounts of the mint.
 * - **Opening an account:** the member's associated token account for a
 *   token whose trusted-sale tokens wait because there is none. The
 *   Associated Token program's idempotent creation, the rent paid by the
 *   wallet. Bench's settle job then pays the tokens into it.
 *
 * None of these is a System Program `AdvanceNonceAccount`, which is all
 * Bench's Turnkey session refuses to sign first
 * (docs/connections-and-approvals.md, signing-only sessions).
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getRevokeInstruction,
} from "@solana-program/token";
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import {
  BENCH_ERROR__DESTINATION_NOT_CLEAN,
  BENCH_ERROR__TOKENS_NOT_WAITING,
  BENCH_ERROR__WALLET_NOT_SYSTEM_OWNED,
  findGlobalPda,
  findTokenVaultPda,
  getClaimTokensInstructionAsync,
  getGlobalDecoder,
  getGlobalSize,
  GLOBAL_DISCRIMINATOR,
  LAUNCH_SEED,
  PAYOUT_VAULT_SEED,
} from "../../generated/bench";
import {
  decodeTokenAccount,
  TOKEN_ACCOUNT_INITIALIZED,
} from "../chain/token-account";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import { findTicketAddress } from "../trusted-sale/ticket";
import {
  findReceiveAccount,
  findSeededTokenAccount,
  findTraderAccounts,
  newReceiveSeed,
  openSeededTokenAccount,
  receiveSeedOf,
} from "./instructions";
import {
  sendTrade,
  TradeSendError,
  type TradeNetwork,
  type TradeStage,
} from "./send";

/**
 * The most accounts one Revoke takes back: with 20, the transaction is 958
 * bytes (revoke.test.ts), within a legacy packet's 1,232 as well as a
 * version 1 transaction's 4,096, at a few thousand compute units each.
 */
export const REVOKE_MOST_ACCOUNTS = 20;

/**
 * The Token program's `Revoke` of each of `accounts`, signed by `owner`,
 * their holder: one instruction for each, in the order given. Throws for
 * none, for more than `REVOKE_MOST_ACCOUNTS`, and for an account named
 * twice.
 */
export function revokeInstructions(
  owner: TransactionSigner,
  accounts: readonly Address[]
): Instruction[] {
  checkRevoked(accounts);
  return accounts.map((source) => getRevokeInstruction({ source, owner }));
}

/** Throws for a list of accounts one Revoke doesn't take (`revokeInstructions`). */
function checkRevoked(accounts: readonly Address[]): void {
  if (accounts.length === 0) throw new RangeError("A revoke names an account");
  if (accounts.length > REVOKE_MOST_ACCOUNTS)
    throw new RangeError(
      `A revoke takes back at most ${REVOKE_MOST_ACCOUNTS} accounts`
    );
  if (new Set(accounts).size !== accounts.length)
    throw new RangeError("An account is named twice");
}

/** The idempotent creation of `owner`'s associated token account for `mint`, its rent paid by them. */
export async function openAccountInstruction(
  owner: TransactionSigner,
  mint: Address
): Promise<Instruction> {
  const { tokens } = await findTraderAccounts(owner.address, mint);
  return getCreateAssociatedTokenIdempotentInstruction({
    payer: owner,
    ata: tokens,
    owner: owner.address,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
}

/** What putting an account right is made with; tests replace each. */
export type AccountFixDeps = {
  network: TradeNetwork;
  /** Signs a wire transaction with the member's wallet (turnkey/client.ts: signWithTurnkey). */
  sign(wallet: Address, transaction: Uint8Array): Promise<Uint8Array>;
  /** Told where it stands, from its simulation on. */
  onStage?(stage: TradeStage): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
};

/**
 * Takes back every delegate on `accounts`, which `wallet` holds (see
 * above). Resolves with the transaction's signature once it is confirmed;
 * rejects with a `TradeSendError` (send.ts) otherwise, and with a
 * RangeError, before anything is built, for a list `revokeInstructions`
 * refuses.
 */
export async function revokeDelegates(
  deps: AccountFixDeps,
  request: { wallet: Address; accounts: readonly Address[] }
): Promise<Signature> {
  // Refused before anything is asked of the network.
  checkRevoked(request.accounts);
  return sendTrade(deps, {
    wallet: request.wallet,
    instructions: async (owner) => revokeInstructions(owner, request.accounts),
  });
}

/**
 * Opens `wallet`'s associated token account for `mint`, if it isn't there
 * (see above). Resolves and rejects as `revokeDelegates` does.
 */
export async function openTokenAccount(
  deps: AccountFixDeps,
  request: { wallet: Address; mint: Address }
): Promise<Signature> {
  return sendTrade(deps, {
    wallet: request.wallet,
    instructions: async (owner) => [
      await openAccountInstruction(owner, request.mint),
    ],
  });
}

// ---------------------------------------------------------------- Receive in a new account

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

/** The accounts of a sale `claim_tokens` names, besides the member's two. */
export type ClaimAccounts = {
  /** Bench's program. */
  programId: Address;
  mint: Address;
  /** The sale's token state, the payout vault's authority (holdings.ts: HeldWaiting.tokenState). */
  tokenState: Address;
  /** Bench's payer, from Bench's settings: the ticket's rent goes back to it. */
  benchPayer: Address;
};

/**
 * Bench's `claim_tokens` for `owner`'s ticket in the sale of `accounts.mint`,
 * paying the tokens that wait into `destination`. The depositor signs
 * (`signs`): the program pays into another account than their associated
 * one only with their signature (`OtherAccountNeedsDepositor`).
 */
export async function claimTokensInstruction(
  owner: TransactionSigner,
  accounts: ClaimAccounts,
  destination: Address,
  signs: boolean
): Promise<Instruction> {
  const { programId, mint } = accounts;
  const of = (seed: ReadonlyUint8Array) =>
    getProgramDerivedAddress({
      programAddress: programId,
      seeds: [seed, getAddressEncoder().encode(mint)],
    }).then(([found]) => found);
  const [launchRecord, payoutVault, [tokenVault], ticket] = await Promise.all([
    of(LAUNCH_SEED),
    of(PAYOUT_VAULT_SEED),
    findTokenVaultPda({ mint }, { programAddress: programId }),
    findTicketAddress(mint, owner.address, programId),
  ]);
  return getClaimTokensInstructionAsync(
    {
      benchPayer: accounts.benchPayer,
      tokenState: accounts.tokenState,
      launchRecord,
      payoutVault,
      tokenVault,
      ticket,
      // The interface reads it as an account that doesn't sign; the program
      // asks for its signature for another destination.
      depositor: signs
        ? {
            address: owner.address,
            role: AccountRole.READONLY_SIGNER,
            signer: owner,
          }
        : owner.address,
      destination,
    },
    { programAddress: programId }
  );
}

/**
 * Receive in a new account, as one transaction of the member's (see
 * above): their account of the mint at `seed` opened, unless it is open
 * already (`opened`), with `rent` lamports from the wallet
 * (instructions.ts: openSeededTokenAccount), then the sale's tokens that
 * wait claimed into it, the member signing. The seed is the receive
 * address's (`receiveSeedOf`) unless given.
 */
export async function receiveInstructions(input: {
  owner: TransactionSigner;
  accounts: ClaimAccounts;
  /** The account is there already, a clean one of the mint the wallet holds: it is only claimed into. */
  opened: boolean;
  rent: bigint;
  /** Where the account is: the receive address's seed by default, or one drawn because that address is taken. */
  seed?: string;
}): Promise<Instruction[]> {
  const { owner, accounts } = input;
  const seed = input.seed ?? receiveSeedOf(accounts.mint);
  const account = await findSeededTokenAccount(owner.address, seed);
  return [
    ...(input.opened
      ? []
      : openSeededTokenAccount({
          owner,
          account,
          seed,
          mint: accounts.mint,
          lamports: input.rent,
        })),
    await claimTokensInstruction(owner, accounts, account, true),
  ];
}

/** Why Receive in a new account isn't built: what the chain says before anything is signed. */
export type ReceiveRefusal =
  /** The wallet isn't the System Program's any more: the program refuses to pay it (`WalletNotSystemOwned`). */
  | "wallet_not_system"
  /** Something other than a clean account of the mint held by the wallet is at the new account's address, a drawn one too (it never is: a seed a guess can't hit). */
  | "account_taken"
  /** Bench's settings name no payer, or can't be read as Bench's. */
  | "not_ready";

/** Receive in a new account was refused before anything was built or signed. */
export class ReceiveRefusedError extends Error {
  constructor(readonly reason: ReceiveRefusal) {
    super(`Receiving was refused: ${reason}`);
    this.name = "ReceiveRefusedError";
  }
}

/** What Receive reads: several accounts as they were at one moment (the trade box's reader, chain.ts). */
export type ReceiveReader = {
  accounts(
    addresses: readonly Address[]
  ): Promise<({ owner: Address; data: Uint8Array } | null)[]>;
};

/** What an address a Receive would open its account at holds (see `receiveTokens`). */
function receiveSlot(
  account: { owner: Address; data: Uint8Array } | null,
  mint: Address,
  wallet: Address
): "open" | "clean" | "taken" {
  // Nothing there, or only lamports someone sent (anyone can, and
  // AllocateWithSeed takes such an account): it can be opened.
  if (
    !account ||
    (account.owner === SYSTEM_PROGRAM && account.data.length === 0)
  )
    return "open";
  const read =
    account.owner === TOKEN_PROGRAM_ADDRESS
      ? decodeTokenAccount(account.data)
      : null;
  return read &&
    read.mint === mint &&
    read.owner === wallet &&
    read.state === TOKEN_ACCOUNT_INITIALIZED &&
    read.delegate === null &&
    read.closeAuthority === null
    ? "clean"
    : "taken";
}

/**
 * Receive in a new account (see above), for `wallet`'s tokens that wait in
 * `mint`'s sale. Reads Bench's settings (its payer), the wallet and the
 * receive address in one request first; refuses with a
 * `ReceiveRefusedError` a wallet that isn't the System Program's and
 * settings without a payer. Where something else holds the receive
 * address, the account goes to an address drawn now (`receiveSeed`;
 * R-H-04-V1), read first too. Then one transaction, simulated, signed by
 * the wallet, which pays its fee and the account's `rent`, sent and
 * followed (send.ts). Resolves with its signature once it is confirmed.
 */
export async function receiveTokens(
  deps: AccountFixDeps & {
    reader: ReceiveReader;
    /** Draws the seed of a new account where the receive address is taken. Default: a random one (instructions.ts: newReceiveSeed). */
    receiveSeed?(): string;
  },
  request: {
    wallet: Address;
    programId: Address;
    mint: Address;
    tokenState: Address;
    /** What the cluster asks a token account to hold (165 bytes). */
    rent: bigint;
  }
): Promise<Signature> {
  const { wallet, programId, mint } = request;
  const [[global], account] = await Promise.all([
    findGlobalPda({ programAddress: programId }),
    findReceiveAccount(wallet, mint),
  ]);
  const [settings, walletAccount, receive] = await deps.reader.accounts([
    global,
    wallet,
    account,
  ]);
  if (walletAccount && walletAccount.owner !== SYSTEM_PROGRAM)
    throw new ReceiveRefusedError("wallet_not_system");
  if (
    !settings ||
    settings.owner !== programId ||
    settings.data.length !== getGlobalSize() ||
    !GLOBAL_DISCRIMINATOR.every((byte, i) => settings.data[i] === byte)
  )
    throw new ReceiveRefusedError("not_ready");
  const { benchPayer } = getGlobalDecoder().decode(settings.data);
  if (benchPayer === SYSTEM_PROGRAM) throw new ReceiveRefusedError("not_ready");
  // The receive address: opened by this transaction where nothing is there
  // (or only lamports someone sent), claimed into as it is where it is a
  // clean account of the mint the wallet holds. Anything else there: a new
  // account at an address drawn now, which nobody can have taken ahead.
  let seed = receiveSeedOf(mint);
  let slot = receiveSlot(receive, mint, wallet);
  if (slot === "taken") {
    seed = (deps.receiveSeed ?? newReceiveSeed)();
    const [fresh] = await deps.reader.accounts([
      await findSeededTokenAccount(wallet, seed),
    ]);
    slot = receiveSlot(fresh, mint, wallet);
    if (slot === "taken") throw new ReceiveRefusedError("account_taken");
  }
  const opened = slot === "clean";
  return sendTrade(deps, {
    wallet,
    instructions: (owner) =>
      receiveInstructions({
        owner,
        accounts: {
          programId,
          mint,
          tokenState: request.tokenState,
          benchPayer,
        },
        opened,
        rent: request.rent,
        seed,
      }),
  });
}

/** The Token program's and the System Program's "not enough": both are their error 1. */
const NOT_ENOUGH = 1;

/** What the wallet can't be paid while it isn't the System Program's (`WalletNotSystemOwned`). */
export const WALLET_NOT_SYSTEM_TEXT =
  "Your wallet was changed into another kind of account, and Bench can't pay tokens into it while it is one.";

/**
 * What to tell the member about a revoke, an opening of an account, or
 * Receive in a new account, that didn't go through. Never an error's own
 * text.
 */
export function accountFixErrorMessage(
  error: unknown,
  action: "revoke" | "open" | "receive"
): string {
  const what =
    action === "revoke"
      ? "The revoke"
      : action === "open"
        ? "Opening the account"
        : "Receiving your tokens";
  if (error instanceof ReceiveRefusedError)
    switch (error.reason) {
      case "wallet_not_system":
        return `${WALLET_NOT_SYSTEM_TEXT} Nothing was sent.`;
      case "account_taken":
        return "The new account for your tokens is taken by something else, so nothing was sent.";
      case "not_ready":
        return "Bench can't pay tokens out right now, so nothing was sent.";
    }
  if (!(error instanceof TradeSendError))
    return `${what} couldn't be made. Nothing was sent.`;
  const short =
    error.programError === NOT_ENOUGH
      ? "Your wallet doesn't hold enough for it."
      : error.programError === BENCH_ERROR__WALLET_NOT_SYSTEM_OWNED
        ? WALLET_NOT_SYSTEM_TEXT
        : error.programError === BENCH_ERROR__TOKENS_NOT_WAITING
          ? "No tokens wait for you any more: they were paid already."
          : error.programError === BENCH_ERROR__DESTINATION_NOT_CLEAN
            ? "The new account for your tokens can't take them."
            : null;
  switch (error.failure) {
    case "unchecked":
      return `The network couldn't be reached to check this, so it wasn't sent. Nothing was signed, and nothing was paid.`;
    case "refused":
      return `${short ?? "The network would refuse this, so it wasn't sent."} Nothing was signed, and nothing was paid.`;
    case "not_signed":
      return "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was sent.";
    case "not_sent":
      return `${short ?? "The network didn't take it."} Nothing changed.`;
    case "failed":
      return `${short ?? `${what} was refused on the chain.`} Only the network fee was paid.`;
    case "expired":
      return `${what} didn't land in time and can't any more. Nothing changed.`;
    case "unknown":
      return `${what} was sent, but it couldn't be followed from here. Look again in a minute: it may still land.`;
  }
}
