import "server-only";
import {
  generateKeyPairSigner,
  isAddress,
  isOffCurveAddress,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import {
  sendBenchTransaction,
  simulateBenchTransaction,
  type SendDependencies,
  type SendOptions,
  type SendOutcome,
} from "./bench-sender";
import { grindMint as grindMintKeypair } from "./mint-grinding";
import {
  uploadAndVerify,
  type PermanentStorage,
  type VerifyOptions,
} from "./permanent-storage";
import {
  buildCreateTokenInstruction,
  CREATE_TOKEN_COMPUTE_UNIT_LIMIT,
  CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  readChainState,
  verifyToken,
  type AccountReader,
  type ChainState,
} from "./token-chain";
import { tokenFileFor, type TokenFileStore } from "./token-files";
import {
  buildTokenMetadataJson,
  JSON_CONTENT_TYPE,
  MAX_TOKEN_NUMBER,
  MIN_TOKEN_NUMBER,
  type TokenImage,
} from "./token-metadata";
import { WalletMismatchError } from "./turnkey-wallet";
import type { WalletDetails } from "./wallet-crypto";

/**
 * Opening a member's token without their signature
 * (docs/connections-and-approvals.md §4, Opening tokens safely): at the
 * go-live job, and at every first connection.
 *
 * - One member row in, one token out: the wallet and the number come from the
 *   same row (`loadMember`), the wallet by decrypting it.
 * - Turnkey confirms the wallet is this member's before anything is sent.
 * - The chain allows one token per wallet and per number; the program builds
 *   the name from the number. A second attempt fails harmlessly.
 * - The metadata file is the one uploaded ahead for the number when there is
 *   one (token-files.ts), read back from the gateway and compared byte for
 *   byte now, like a new upload: a stored link is never taken on trust.
 * - After sending, the token is read back from the chain (owner wallet,
 *   number, everything else) before it counts as opened.
 * - Any failed check stops this creation before anything else is sent.
 *
 * Nothing here logs. Outcomes carry a status and a failure kind, never a
 * wallet, mint, URI or signature; `cause` is for tests and local dev tooling,
 * never logged, stored or sent. Database errors (the loader, the connection
 * query) aren't a member's condition: they throw.
 */

/** One member row, its wallet decrypted from that same row (docs §4.1). Memory only. */
export type OpeningMember = {
  id: string;
  xUserId: string;
  tokenNumber: number;
  wallet: WalletDetails;
};

export type LoadMemberResult =
  | { kind: "member"; member: OpeningMember }
  | { kind: "not-found" }
  | { kind: "no-wallet" };

export type OpeningDependencies = {
  /** The one-row loader (E: token-members.ts). */
  loadMember(memberId: string): Promise<LoadMemberResult>;
  /** At least one connection (E: token-members.ts). */
  hasConnection(memberId: string): Promise<boolean>;
  /** checkWalletWithTurnkey on a throttled client; throws WalletMismatchError on a mismatch. */
  checkWithTurnkey(member: {
    xUserId: string;
    wallet: WalletDetails;
  }): Promise<void>;
  storage: PermanentStorage;
  /** requireTokenImage(cluster, storage.kind), resolved by the wiring. */
  image: TokenImage;
  /** Token files uploaded ahead (token-files.ts). Without it, every opening uploads its file and waits for it. */
  files?: TokenFileStore;
  accounts: AccountReader;
  sender: SendDependencies;
  programAddress?: Address;
  /**
   * Bench's payer budget for openings (payer-budget.ts; the verification
   * round's N-07): asked for the opening's cost once every check has
   * passed, before anything is uploaded or sent; false, and nothing is
   * opened (`over-budget`). Rejects where it can't be read: nothing is
   * opened then either. Without it (the go-live job, which has its own
   * --max-sol), nothing is asked.
   */
  payFor?(member: OpeningMember): Promise<boolean>;
  /** Tests inject these. */
  grindMint?: () => Promise<KeyPairSigner>;
  uploadVerify?: VerifyOptions;
  /** How long a stored file may take to read back (token-files.ts: STORED_FILE_READ). */
  storedFileRead?: VerifyOptions;
  send?: SendOptions;
};

/**
 * Why a member's token wasn't opened:
 * - `not-found`, `no-wallet`, `no-connection`: the member row.
 * - `bad-wallet`: the row's wallet or number can't own a token (not an
 *   address, off the curve, or a number outside 1–99,999,999).
 * - `number-taken`: another wallet has this number's token.
 * - `turnkey-mismatch`: Turnkey's record isn't this member's wallet;
 *   `turnkey-error`: Turnkey couldn't be asked.
 * - `upload-failed`: the metadata JSON didn't upload, or didn't read back
 *   byte for byte; `grinding-failed`: no mint sorting before wrapped SOL.
 * - `send-failed`: the transaction didn't land, and no token exists.
 * - `read-back-failed`: a token exists, but doesn't read back as this
 *   member's (wrong owner, number, mint, vault, metadata or sale vault).
 * - `chain-error`: the chain couldn't be read.
 * - `over-budget`: the day's budget for openings is used up, or couldn't be
 *   read (payer-budget.ts): nothing was uploaded or sent. The catch-up job
 *   opens it later.
 */
export type OpeningFailureKind =
  | "over-budget"
  | "not-found"
  | "no-wallet"
  | "no-connection"
  | "bad-wallet"
  | "number-taken"
  | "turnkey-mismatch"
  | "turnkey-error"
  | "upload-failed"
  | "grinding-failed"
  | "send-failed"
  | "read-back-failed"
  | "chain-error";

export type OpeningFailure = {
  status: "failed";
  kind: OpeningFailureKind;
  /** Tests and local dev tooling only: never logged, stored or sent. */
  cause?: unknown;
};

export type CheckOutcome =
  { status: "ready" } | { status: "already-open" } | OpeningFailure;
export type OpenOutcome =
  { status: "opened" } | { status: "already-open" } | OpeningFailure;

const failed = (kind: OpeningFailureKind, cause?: unknown): OpeningFailure =>
  cause === undefined
    ? { status: "failed", kind }
    : { status: "failed", kind, cause };

/** After a confirmation, how long the chain may take to show the token (an RPC node behind by a few slots). */
const READ_BACK_ATTEMPTS = 10;
const READ_BACK_INTERVAL_MS = 1_000;

type Checked =
  | { outcome: { status: "ready" }; member: OpeningMember; wallet: Address }
  | { outcome: { status: "already-open" } | OpeningFailure };

/** Steps 1–4 of plan §2.4, in order; nothing is uploaded or sent. */
async function runChecks(
  memberId: string,
  deps: OpeningDependencies
): Promise<Checked> {
  // 1. One member row in: the wallet decrypted from it, the number from it.
  const loaded = await deps.loadMember(memberId);
  if (loaded.kind === "not-found") return { outcome: failed("not-found") };
  if (loaded.kind === "no-wallet") return { outcome: failed("no-wallet") };
  const { member } = loaded;
  if (member.id !== memberId) {
    return {
      outcome: failed(
        "not-found",
        new Error("The loader returned another member")
      ),
    };
  }
  const { tokenNumber } = member;
  if (
    !Number.isInteger(tokenNumber) ||
    tokenNumber < MIN_TOKEN_NUMBER ||
    tokenNumber > MAX_TOKEN_NUMBER
  ) {
    return {
      outcome: failed(
        "bad-wallet",
        new Error("The token number is out of range")
      ),
    };
  }
  const walletAddress = member.wallet.walletAddress;
  // The program takes only wallet keys (on the curve) as owners.
  if (!isAddress(walletAddress) || isOffCurveAddress(walletAddress)) {
    return {
      outcome: failed("bad-wallet", new Error("The wallet isn't a wallet key")),
    };
  }
  const wallet: Address = walletAddress;

  // 2. At least one connection.
  if (!(await deps.hasConnection(memberId)))
    return { outcome: failed("no-connection") };

  // 3. The chain: an existing token is read back; a taken number stops.
  let chain: ChainState;
  try {
    chain = await readChainState(
      deps.accounts,
      { wallet, number: tokenNumber },
      deps.programAddress
    );
  } catch (cause) {
    return { outcome: failed("chain-error", cause) };
  }
  if (chain.kind === "open") {
    return { outcome: await readBack(deps, { wallet, number: tokenNumber }) };
  }
  if (chain.kind === "number-taken") return { outcome: failed("number-taken") };

  // 4. Turnkey's independent record: this member's sub-organization holds
  //    this wallet.
  try {
    await deps.checkWithTurnkey({
      xUserId: member.xUserId,
      wallet: member.wallet,
    });
  } catch (cause) {
    return {
      outcome: failed(
        cause instanceof WalletMismatchError
          ? "turnkey-mismatch"
          : "turnkey-error",
        cause
      ),
    };
  }
  return { outcome: { status: "ready" }, member, wallet };
}

/** An existing token, read back as this member's: already-open, or read-back-failed. */
async function readBack(
  deps: OpeningDependencies,
  expected: { wallet: Address; number: number }
): Promise<{ status: "already-open" } | OpeningFailure> {
  try {
    const verified = await verifyToken(
      deps.accounts,
      expected,
      deps.programAddress
    );
    return verified.ok
      ? { status: "already-open" }
      : failed("read-back-failed", verified);
  } catch (cause) {
    return failed("chain-error", cause);
  }
}

/**
 * Every check, sending and uploading nothing: load and decrypt, at least one
 * connection, the chain (an existing token is read back: already-open; the
 * number taken: failed), then Turnkey. The job's dry run and first phase.
 */
export async function checkMemberForOpening(
  memberId: string,
  deps: OpeningDependencies
): Promise<CheckOutcome> {
  return (await runChecks(memberId, deps)).outcome;
}

/** One member row in, one token out (docs §4; plan §2.4 steps 1–7). Idempotent. */
export async function openToken(
  memberId: string,
  deps: OpeningDependencies
): Promise<OpenOutcome> {
  const checked = await runChecks(memberId, deps);
  if (!("member" in checked)) return checked.outcome;
  const { member, wallet } = checked;
  const number = member.tokenNumber;

  // Bench's payer pays for it: only within the day's budget (N-07).
  if (deps.payFor) {
    let paid: boolean;
    try {
      paid = await deps.payFor(member);
    } catch (cause) {
      return failed("over-budget", cause);
    }
    if (!paid) return failed("over-budget");
  }

  // 5. The metadata JSON on permanent storage, read back byte for byte now:
  //    the file uploaded ahead for this number when it serves exactly this
  //    file (token-files.ts), else a new upload.
  let uri: string;
  try {
    ({ uri } = deps.files
      ? await tokenFileFor(number, {
          storage: deps.storage,
          image: deps.image,
          files: deps.files,
          uploadVerify: deps.uploadVerify,
          storedRead: deps.storedFileRead,
        })
      : await uploadAndVerify(
          deps.storage,
          buildTokenMetadataJson(number, deps.image.uri),
          JSON_CONTENT_TYPE,
          deps.uploadVerify
        ));
  } catch (cause) {
    return failed("upload-failed", cause);
  }

  // 6. A mint whose address sorts before wrapped SOL's.
  let mint: KeyPairSigner;
  try {
    mint = await (deps.grindMint ?? grindMintKeypair)();
  } catch (cause) {
    return failed("grinding-failed", cause);
  }

  // 7. Send, then read the token back.
  const owner = { wallet, number };
  let sent: SendOutcome | { status: "error"; cause: unknown };
  try {
    const instruction = await buildCreateTokenInstruction(
      {
        benchPayer: deps.sender.benchPayer.address,
        owner: wallet,
        mint,
        number,
        uri,
      },
      deps.programAddress
    );
    sent = await sendBenchTransaction(
      {
        instructions: [instruction],
        signers: [mint],
        computeUnitLimit: CREATE_TOKEN_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit:
          CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        landed: async () =>
          (await readChainState(deps.accounts, owner, deps.programAddress))
            .kind === "open",
      },
      deps.sender,
      deps.send
    );
  } catch (cause) {
    sent = { status: "error", cause };
  }

  // Whatever the sender says, the chain decides.
  const sleep =
    deps.send?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let chain: ChainState | undefined;
  let chainError: unknown;
  // A confirmed transaction made the token; a lagging RPC node may not show it yet.
  const attempts = sent.status === "confirmed" ? READ_BACK_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(READ_BACK_INTERVAL_MS);
    try {
      chain = await readChainState(deps.accounts, owner, deps.programAddress);
      chainError = undefined;
    } catch (cause) {
      chainError = cause;
      continue;
    }
    if (chain.kind === "open") break;
  }
  if (chain === undefined) return failed("chain-error", chainError);
  if (chain.kind === "number-taken") return failed("number-taken");
  if (chain.kind === "none") {
    return failed(
      sent.status === "confirmed" ? "read-back-failed" : "send-failed",
      sent.status === "error" ? sent.cause : sent
    );
  }

  // A token exists: this attempt's (its mint and URI), or, if this attempt
  // didn't land, one a concurrent attempt opened.
  try {
    if (sent.status === "confirmed") {
      const verified = await verifyToken(
        deps.accounts,
        { ...owner, uri },
        deps.programAddress
      );
      if (!verified.ok) return failed("read-back-failed", verified);
      return verified.mint === mint.address
        ? { status: "opened" }
        : failed("read-back-failed", new Error("The token has another mint"));
    }
    const verified = await verifyToken(
      deps.accounts,
      owner,
      deps.programAddress
    );
    if (!verified.ok) return failed("read-back-failed", verified);
    if (verified.mint !== mint.address) return { status: "already-open" };
    // This attempt's mint, though the sender didn't see it confirm: its URI too.
    const exact = await verifyToken(
      deps.accounts,
      { ...owner, uri },
      deps.programAddress
    );
    return exact.ok ? { status: "opened" } : failed("read-back-failed", exact);
  } catch (cause) {
    return failed("chain-error", cause);
  }
}

/** The hook for a new connection: opens whichever of the two has no token. Sequential, no lock. */
export async function openTokensForConnection(
  memberA: string,
  memberB: string,
  deps: OpeningDependencies
): Promise<[OpenOutcome, OpenOutcome]> {
  // No lock: the chain allows one token per wallet and per number, so a
  // concurrent attempt for the same member ends as already-open.
  const first = await openToken(memberA, deps);
  const second = await openToken(memberB, deps);
  return [first, second];
}

/** A well-formed link nothing is stored under: the simulation never lands. */
const SIMULATION_URI = `https://arweave.net/${"0".repeat(43)}`;

/**
 * The dry run's one simulated creation: a throwaway owner wallet, token number
 * MAX_TOKEN_NUMBER and a well-formed dummy URI, so no member's wallet or number
 * reaches the RPC (approved detail 9). Sends and uploads nothing.
 *
 * If MAX_TOKEN_NUMBER ever has a token, the next lower free number is used.
 */
export async function simulateTokenCreation(
  deps: Pick<OpeningDependencies, "accounts" | "sender" | "programAddress">
): Promise<{ ok: boolean; unitsConsumed: bigint | null }> {
  try {
    const owner = (await generateKeyPairSigner()).address;
    let number = MAX_TOKEN_NUMBER;
    while (
      (
        await readChainState(
          deps.accounts,
          { wallet: owner, number },
          deps.programAddress
        )
      ).kind !== "none"
    ) {
      number--;
      if (number < MAX_TOKEN_NUMBER - 100)
        return { ok: false, unitsConsumed: null };
    }
    const mint = await grindMintKeypair();
    const instruction = await buildCreateTokenInstruction(
      {
        benchPayer: deps.sender.benchPayer.address,
        owner,
        mint,
        number,
        uri: SIMULATION_URI,
      },
      deps.programAddress
    );
    const { ok, unitsConsumed } = await simulateBenchTransaction(
      {
        instructions: [instruction],
        signers: [mint],
        computeUnitLimit: CREATE_TOKEN_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit:
          CREATE_TOKEN_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      },
      deps.sender
    );
    return { ok, unitsConsumed };
  } catch {
    return { ok: false, unitsConsumed: null };
  }
}
