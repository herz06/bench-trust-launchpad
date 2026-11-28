/**
 * A member's pull key, from their own browser (docs/README__Bench.md,
 * Settings; docs/connections-and-approvals.md, Wallet authority 2 to 4).
 * The program keeps the owner's pull key: a pull asks for it, and nothing
 * else on Bench does. It is the member's sign-in passkey: one per member
 * since 2026-11-28, so adding and removing keys were removed.
 *
 *   setUpPasskey(input)        the first key (register_pull_key)
 *   startReplacement(input)    a new key, for a lost passkey or a new
 *                              device: it takes effect after 7 days
 *                              (start_pull_key_recovery)
 *   cancelReplacement(input)   stops a replacement (cancel_pull_key_recovery)
 *
 * Each builds one transaction here, has a passkey approve it, has the
 * member's wallet sign it where the program asks for the wallet, and hands
 * it to Bench's relay, which checks it, pays for it and sends it
 * (POST /api/pull-keys/relay). Resolves with the transaction's signature
 * once it is confirmed.
 *
 * - **The key is the member's sign-in passkey, with Bench's approval**
 *   (since 2026-11-26, the audit's findings H003 and H002): the first key
 *   and a replacement are `existing`, a passkey the member already has,
 *   which nothing here creates. It signs its own proof, in a prompt that
 *   offers it alone. The program takes the key only with Bench's approval,
 *   which Bench gives only for the member's sign-in passkey, so the
 *   wallet's signature alone gives nobody a pull key. Once the passkey has
 *   proved itself, Bench is asked (POST /api/pull-keys/approval,
 *   `fetchKeyApproval`), and its approval is held to its terms before the
 *   wallet signs: it must name this program, this wallet, this key and this
 *   step, and be valid now by the chain's clock. It goes first in the
 *   transaction.
 * - **A replacement needs nothing of the old key:** that is its point. It
 *   waits 7 days, during which the old key still works and can cancel it.
 *   Cancelling needs the old key alone, not the wallet, so a member who has
 *   lost their X account can still stop a hostile replacement.
 * - **Which key signed is always worked out from the signature** (the
 *   verification round's N-28): the prompt for the old key's approval is
 *   narrowed to the member's passkeys as Bench lists them
 *   (`knownPasskeys`), never to a note in the browser.
 * - **An approval's expiry counts from the earlier of the chain's clock and
 *   this device's** (encoding.ts: approvalStart; N-20), so a browser RPC
 *   that answers a clock ahead can't make an approval last longer.
 *
 * The device, the wallet's signature, the chain and `fetch` are parameters,
 * so tests and the end-to-end test pass their own. No server-only code.
 */
import {
  address,
  createSolanaRpc,
  estimateResourceLimitsFactory,
  getBase64Decoder,
  getBase64Encoder,
  type Address,
  type Blockhash,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { readGlobalBenchPayer } from "../chain/global";
import { createPullChainReader, readChainTime } from "../pull/chain";
import {
  usablePullKeys,
  type FetchLike,
  type PullKeysState,
} from "../pull/client";
import { approvalMessageOf } from "../trusted-sale/approval";
import {
  approvalExpiry,
  approvalStart,
  bytesToHex,
  derToLowS,
  findSigningKey,
  KeyApprovalStep,
  KeyChangeAction,
  keyChangeChallenge,
  MAX_KEY_APPROVAL_LIFETIME,
  pullKeyChallenge,
  readKeyApprovalMessage,
  RECOVERY_DELAY,
  sameKey,
  signedMessage,
  toSignedApproval,
  type SignedPasskeyApproval,
} from "./encoding";
import {
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  type BenchKeyApproval,
  type EstimateResourceLimits,
  type PullKeyTransactionContext,
} from "./transactions";
import type { PasskeyAssertion } from "./webauthn";

/** What `GET /api/pull-keys/config` answers: where the chain is reached and what the passkeys sign for. */
export type PasskeyConfig = {
  rpcUrl: string;
  programId: Address;
  /** Bench's payer: the fee payer of every change, and the rent payer of the first. */
  benchPayer: Address;
  /** The passkeys' relying party and Bench's origin. */
  rpId: string;
  origin: string;
};

/** Where a change stands: the passkey and the transaction, the wallet's signature, Bench's relay. */
export type PasskeyStage = "preparing" | "signing" | "confirming";

/** The device's passkeys (WebAuthn), as far as a change uses them: nothing here creates one. */
export type PasskeyDevice = {
  approve(options: {
    rpId: string;
    challenge: Uint8Array;
    allowCredentialIds?: readonly Uint8Array[];
  }): Promise<PasskeyAssertion>;
};

/** A passkey the member already has (a sign-in passkey): its credential id, and its compressed P-256 key. */
export type ExistingPasskey = {
  credentialId: Uint8Array;
  publicKey: Uint8Array;
};

/** What a change is made for. */
export type PasskeyChangeInput = {
  config: PasskeyConfig;
  /** The member's own wallet: the owner of the keys. */
  wallet: Address;
  /** Their keys as the chain has them now (app/lib/pull/chain.ts: readPullKeysState); null if none is set up. */
  state: PullKeysState | null;
  /**
   * For setting up and a replacement: the passkey to register, the member's
   * sign-in passkey. Nothing is created; it proves itself. Both need it:
   * Bench approves no other key.
   */
  existing?: ExistingPasskey;
  /**
   * The member's passkeys as Bench lists them (Settings): the prompt for the
   * old key's approval offers those of them that are registered, where every
   * registered key is among them; else every passkey the device has for
   * Bench. Which key signed is worked out from the signature either way.
   */
  knownPasskeys?: readonly ExistingPasskey[];
};

export type PasskeyClientDeps = {
  fetch?: FetchLike;
  /** Default: this browser's WebAuthn (webauthn.ts). */
  device?: PasskeyDevice;
  /** Default: the member's Turnkey session. */
  signTransaction?: (wire: string, wallet: Address) => Promise<string>;
  /** Default: the config's RPC: a recent blockhash, the budget measured by simulation, the chain's clock, and Bench's payer as the program's settings name it. */
  chain?: {
    latestBlockhash(): Promise<{
      blockhash: Blockhash;
      lastValidBlockHeight: bigint;
    }>;
    estimateResourceLimits: EstimateResourceLimits;
    /**
     * The chain's clock now, in Unix seconds (pull/chain.ts:
     * readChainTime): an approval's expiry counts from it, not from this
     * device's clock.
     */
    chainTime(): Promise<bigint>;
    /**
     * Bench's payer as `programId`'s global settings name it; null where
     * they can't be read or name none (../chain/global.ts). The only key a
     * change may be paid by, and a first key's rent lent by (the second
     * review's H-37): never the one Bench's config names, where the two
     * differ.
     */
    benchPayer(programId: Address): Promise<Address | null>;
  };
  /**
   * Milliseconds: this device's clock, which the chain's is held to
   * (encoding.ts: approvalStart), and which decides whether a replacement
   * still waits. Tests inject.
   */
  now?: () => number;
  /** Told as each stage begins. */
  onStage?: (stage: PasskeyStage) => void;
};

/**
 * A change that wasn't made: Bench's refusal with its code, or one of this
 * module's own:
 * - `already_set_up`: a first passkey is asked for where there is one;
 * - `already_registered`: the passkey to replace the key with is the
 *   wallet's key already;
 * - `not_set_up`: a change of keys where none is set up;
 * - `no_replacement`: nothing to cancel;
 * - `unknown_passkey`: the passkey that approved isn't the wallet's key;
 * - `clock_behind`: the chain's clock, as the browser's RPC answers it, is
 *   more than CLOCK_TOLERANCE seconds ahead of this device's (N-20);
 * - `not_sign_in_passkey`: a first key or a replacement without one of the
 *   member's sign-in passkeys (`existing`): Bench approves no other;
 * - `wrong_program`: the config names another program than this page's;
 * - `request_failed`: Bench gave no answer that can be read.
 */
export class PasskeyChangeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 0,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "PasskeyChangeError";
  }
}

/**
 * Bench gave no approval of the key (POST /api/pull-keys/approval), or its
 * approval doesn't hold up: thrown while preparing, once the passkey has
 * proved itself and before the wallet signs anything, so nothing was
 * signed or sent. `code` is the route's (app/lib/server/pull-key-approval.ts:
 * `not_sign_in_passkey`, `not_set_up`, `rate_limited`, `unavailable`, ...),
 * `wrong_approval` for an approval this page's check refused
 * (`fetchKeyApproval`), or `request_failed` for an answer that can't be
 * read.
 */
export class KeyApprovalError extends PasskeyChangeError {
  constructor(code: string, message: string, status = 0) {
    super(code, message, status);
    this.name = "KeyApprovalError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** The config a page loads once: refused if it names another program than this page was built with. */
export async function fetchPasskeyConfig(
  deps: { fetch?: FetchLike } = {}
): Promise<PasskeyConfig> {
  let response;
  try {
    response = await (deps.fetch ?? defaultFetch)("/api/pull-keys/config", {
      method: "GET",
      cache: "no-store",
    });
  } catch {
    throw new PasskeyChangeError("request_failed", "Bench didn't answer");
  }
  const body = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  const text = (value: unknown) =>
    typeof value === "string" && value !== "" ? value : null;
  const [rpcUrl, programId, benchPayer, rpId, origin] = [
    text(body?.rpcUrl),
    text(body?.programId),
    text(body?.benchPayer),
    text(body?.rpId),
    text(body?.origin),
  ];
  if (
    !response.ok ||
    rpcUrl === null ||
    programId === null ||
    benchPayer === null ||
    rpId === null ||
    origin === null
  )
    throw new PasskeyChangeError(
      "request_failed",
      "Bench's answer can't be read",
      response.status
    );
  // A page builds for the program it was generated for, and no other.
  if (programId !== BENCH_PROGRAM_ADDRESS)
    throw new PasskeyChangeError(
      "wrong_program",
      "Bench named another program than this page's",
      response.status
    );
  let payer: Address;
  try {
    payer = address(benchPayer);
  } catch {
    throw new PasskeyChangeError(
      "request_failed",
      "Bench's answer can't be read",
      response.status
    );
  }
  return {
    rpcUrl,
    programId: programId as Address,
    benchPayer: payer,
    rpId,
    origin,
  };
}

/**
 * A replacement that is waiting at `nowMs`: its key, and when it takes
 * effect (Unix seconds). null if none was started, or its 7 days have
 * passed: it then stands as the wallet's only passkey.
 */
export function replacementOf(
  state: PullKeysState,
  nowMs: number
): { key: Uint8Array; takesEffectAt: number } | null {
  if (state.recoveryStartedAt === 0n) return null;
  const takesEffectAt = Number(state.recoveryStartedAt) + RECOVERY_DELAY;
  if (Math.floor(nowMs / 1000) >= takesEffectAt) return null;
  return { key: state.recoveryKey, takesEffectAt };
}

/** Everything a change works with, the defaults filled in. */
type Working = {
  input: PasskeyChangeInput;
  fetch: FetchLike;
  device: PasskeyDevice;
  sign: (wire: string, wallet: Address) => Promise<string>;
  chain: NonNullable<PasskeyClientDeps["chain"]>;
  now: () => number;
  stage: (stage: PasskeyStage) => void;
};

async function signWithTurnkeySession(
  wire: string,
  wallet: Address
): Promise<string> {
  const { signWithTurnkey } = await import("../turnkey/client");
  return getBase64Decoder().decode(
    await signWithTurnkey(wallet, getBase64Encoder().encode(wire))
  );
}

async function browserDevice(): Promise<PasskeyDevice> {
  const { approveWithPasskey } = await import("./webauthn");
  return { approve: approveWithPasskey };
}

/** What a change asks the chain, through the config's RPC: the default of `deps.chain`. */
export function rpcChain(
  rpcUrl: string
): NonNullable<PasskeyClientDeps["chain"]> {
  const rpc = createSolanaRpc(rpcUrl);
  const reader = createPullChainReader(rpcUrl);
  return {
    latestBlockhash: async () =>
      (await rpc.getLatestBlockhash({ commitment: "confirmed" }).send()).value,
    estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
    chainTime: () => readChainTime(reader),
    benchPayer: (programId) => readGlobalBenchPayer(reader, programId),
  };
}

async function working(
  input: PasskeyChangeInput,
  deps: PasskeyClientDeps
): Promise<Working> {
  return {
    input,
    fetch: deps.fetch ?? defaultFetch,
    device: deps.device ?? (await browserDevice()),
    sign: deps.signTransaction ?? signWithTurnkeySession,
    chain: deps.chain ?? rpcChain(input.config.rpcUrl),
    now: deps.now ?? Date.now,
    stage: deps.onStage ?? (() => {}),
  };
}

/**
 * Bench's payer as the program's settings name it, read from the chain
 * before any prompt (the second review's H-37). A config that names
 * another, or settings that can't be read, stop the change here: nothing
 * was asked of the passkey, the wallet or Bench.
 */
async function chainPayer(w: Working): Promise<Address> {
  const payer = await w.chain
    .benchPayer(w.input.config.programId)
    .catch(() => null);
  if (!payer)
    throw new PasskeyChangeError(
      "settings_unread",
      "Bench's settings can't be read from the chain, so the change can't be built"
    );
  if (payer !== w.input.config.benchPayer)
    throw new PasskeyChangeError(
      "wrong_payer",
      "Bench's config names another payer than the program's settings do, so nothing is changed"
    );
  return payer;
}

async function contextOf(
  w: Working,
  benchPayer: Address
): Promise<PullKeyTransactionContext> {
  return {
    programId: w.input.config.programId,
    benchPayer,
    owner: w.input.wallet,
    lifetime: await w.chain.latestBlockhash(),
    estimateResourceLimits: w.chain.estimateResourceLimits,
  };
}

/** The keys an approval may come from now: a replacement whose 7 days have passed stands alone. */
function registeredKeys(w: Working): readonly Uint8Array[] {
  const { state } = w.input;
  if (!state) return [];
  return usablePullKeys(state, BigInt(Math.floor(w.now() / 1000)));
}

/**
 * The chain's clock now (Unix seconds), as the browser's RPC answers it,
 * held to this device's (N-20): more than CLOCK_TOLERANCE seconds ahead of
 * it, nothing is approved or signed.
 */
async function chainClock(w: Working): Promise<bigint> {
  const chain = await w.chain.chainTime();
  if (approvalStart(chain, deviceSeconds(w)) === null) throw clockBehind();
  return chain;
}

/** What an approval's expiry counts from: the earlier of the chain's clock and this device's (encoding.ts: approvalStart), each read once. */
async function expiryStart(w: Working): Promise<bigint> {
  const start = approvalStart(await w.chain.chainTime(), deviceSeconds(w));
  if (start === null) throw clockBehind();
  return start;
}

const clockBehind = () =>
  new PasskeyChangeError(
    "clock_behind",
    "This device's clock is behind the network's: set it to the right time, then try again"
  );

function deviceSeconds(w: Working): bigint {
  return BigInt(Math.floor(w.now() / 1000));
}

/** The key to register, signing its own challenge: the prompt offers that passkey alone. */
async function proofOf(
  w: Working,
  passkey: ExistingPasskey
): Promise<SignedPasskeyApproval> {
  const { config, wallet } = w.input;
  // From the clocks, read just before the prompt opens.
  const expiresAt = approvalExpiry(await expiryStart(w));
  const challenge = pullKeyChallenge(
    config.programId,
    wallet,
    passkey.publicKey,
    expiresAt
  );
  const assertion = await w.device.approve({
    rpId: config.rpId,
    challenge,
    allowCredentialIds: [passkey.credentialId],
  });
  return toSignedApproval({
    publicKey: passkey.publicKey,
    assertion,
    challenge,
    origin: config.origin,
    expiresAt,
  });
}

/** The step as POST /api/pull-keys/approval names it. */
const STEP_NAMES: Record<KeyApprovalStep, "first_key" | "replacement"> = {
  [KeyApprovalStep.FirstKey]: "first_key",
  [KeyApprovalStep.Replacement]: "replacement",
};

/**
 * Bench's approval of `key` as `wallet`'s first pull key or a replacement of
 * its keys (POST /api/pull-keys/approval; docs/connections-and-approvals.md,
 * Wallet authority 2 and 4), which Bench gives only for one of the member's
 * sign-in passkeys. Before anything is built with it, it is held to its
 * terms as the program reads them (anchor/programs/bench/src/approval.rs):
 * an Ed25519 check of exactly one signature, all inside it
 * (trusted-sale/approval.ts: approvalMessageOf), over a key approval that
 * names this program, this wallet, this key and this step
 * (encoding.ts: readKeyApprovalMessage), valid now by the chain's clock and
 * for at most MAX_KEY_APPROVAL_LIFETIME seconds more. Its key and its
 * signature are the program's and the precompile's to check: an approval
 * signed with another key fails on the chain, and changes nothing.
 * Anything else is refused as `wrong_approval`, and nothing is signed.
 */
export async function fetchKeyApproval(
  input: {
    programId: Address;
    wallet: Address;
    key: Uint8Array;
    step: KeyApprovalStep;
  },
  deps: {
    fetch?: FetchLike;
    /** The chain's clock now, read once Bench has answered (pull/chain.ts: readChainTime). */
    chainTime(): Promise<bigint>;
  }
): Promise<BenchKeyApproval> {
  const response = await (deps.fetch ?? defaultFetch)(
    "/api/pull-keys/approval",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        step: STEP_NAMES[input.step],
        key: bytesToHex(input.key),
      }),
      cache: "no-store",
    }
  );
  const answer = (await response.json().catch(() => null)) as {
    instructionData?: unknown;
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok || typeof answer?.instructionData !== "string")
    throw new KeyApprovalError(
      answer?.error?.code ?? "request_failed",
      answer?.error?.message ?? `Bench answered ${response.status}`,
      response.status
    );
  const wrong = (why: string) =>
    new KeyApprovalError(
      "wrong_approval",
      `Bench's approval isn't one for this passkey: ${why}`,
      response.status
    );
  let instructionData: Uint8Array;
  try {
    instructionData = Uint8Array.from(
      getBase64Encoder().encode(answer.instructionData)
    );
  } catch {
    throw wrong("it can't be read");
  }
  const message = approvalMessageOf(instructionData);
  if (!message) throw wrong("it isn't a check of one signature of its own");
  const terms = readKeyApprovalMessage(message);
  if (!terms || terms.programId !== input.programId)
    throw wrong("it isn't one of this program's key approvals");
  if (terms.owner !== input.wallet) throw wrong("it is for another wallet");
  if (!sameKey(terms.key, input.key)) throw wrong("it is for another passkey");
  if (terms.step !== input.step) throw wrong("it is for another step");
  // The program's window, by the chain's clock as it is now.
  const now = await deps.chainTime();
  if (terms.expiresAt < now)
    throw wrong("it has expired by the network's clock");
  if (terms.expiresAt > now + BigInt(MAX_KEY_APPROVAL_LIFETIME))
    throw wrong("it would last longer than the program allows");
  return { instructionData };
}

/** Bench's approval of the key a change registers, asked once its proof is made (`fetchKeyApproval`). */
function benchApprovalOf(
  w: Working,
  passkey: ExistingPasskey,
  step: KeyApprovalStep
): Promise<BenchKeyApproval> {
  return fetchKeyApproval(
    {
      programId: w.input.config.programId,
      wallet: w.input.wallet,
      key: passkey.publicKey,
      step,
    },
    { fetch: w.fetch, chainTime: () => chainClock(w) }
  );
}

/**
 * The passkey a first key or a replacement registers: the member's sign-in
 * passkey, which nothing creates. Bench approves no other key, so a change
 * without it is refused before the device is asked anything.
 */
function signInPasskeyOf(input: PasskeyChangeInput): ExistingPasskey {
  if (!input.existing)
    throw new PasskeyChangeError(
      "not_sign_in_passkey",
      "Bench approves only your sign-in passkey for pulls"
    );
  return input.existing;
}

/** A passkey that is the wallet's key already is no replacement. */
function refuseRegistered(w: Working): void {
  const { existing } = w.input;
  if (
    existing &&
    registeredKeys(w).some((candidate) =>
      sameKey(candidate, existing.publicKey)
    )
  )
    throw new PasskeyChangeError(
      "already_registered",
      "That passkey is this wallet's key already"
    );
}

/**
 * A registered passkey's approval of one change of the keys (since
 * 2026-11-28 only a replacement's cancel). The prompt offers the member's
 * passkeys as Bench lists them (`knownPasskeys`) where every registered key
 * is among them, or else every passkey the device has for Bench. Which key
 * signed is always worked out from the signature (the verification round's
 * N-28: no note in the browser decides it).
 */
async function approvalByRegisteredKey(
  w: Working,
  action: KeyChangeAction,
  key: Uint8Array
): Promise<SignedPasskeyApproval> {
  const { config, wallet, state, knownPasskeys = [] } = w.input;
  const registered = registeredKeys(w);
  if (!state || registered.length === 0)
    throw new PasskeyChangeError("not_set_up", "No passkey is set up yet");
  // From the clocks, read just before the prompt opens.
  const expiresAt = approvalExpiry(await expiryStart(w));
  const challenge = keyChangeChallenge(
    config.programId,
    wallet,
    action,
    key,
    state.counter,
    expiresAt
  );
  const offered = knownPasskeys.filter((known) =>
    registered.some((candidate) => sameKey(candidate, known.publicKey))
  );
  // The prompt names passkeys only where Bench's list has every registered
  // one: a key it doesn't list (one from before a member's single passkey)
  // may be the one this device holds.
  const everyOneKnown = registered.every((candidate) =>
    offered.some((known) => sameKey(known.publicKey, candidate))
  );
  const assertion = await w.device.approve({
    rpId: config.rpId,
    challenge,
    allowCredentialIds: everyOneKnown
      ? offered.map((known) => known.credentialId)
      : undefined,
  });
  const publicKey = await findSigningKey(
    registered,
    derToLowS(assertion.signatureDer),
    signedMessage(assertion.authenticatorData, assertion.clientDataJSON)
  );
  // The device answered with a passkey this wallet doesn't have (one the
  // prompt offered among the device's own): another can be picked.
  if (!publicKey)
    throw new PasskeyChangeError(
      "unknown_passkey",
      "That passkey isn't this wallet's key"
    );
  return toSignedApproval({
    publicKey,
    assertion,
    challenge,
    origin: config.origin,
    expiresAt,
  });
}

/** The wallet's signature where the change needs it, then Bench's relay. */
async function send(
  w: Working,
  transaction: string,
  ownerSigns: boolean
): Promise<{ signature: string }> {
  let wire = transaction;
  if (ownerSigns) {
    w.stage("signing");
    wire = await w.sign(transaction, w.input.wallet);
  }
  // From here on Bench's relay may have sent it, whatever comes back.
  w.stage("confirming");
  const response = await w.fetch("/api/pull-keys/relay", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: wire }),
    cache: "no-store",
  });
  const answer = (await response.json().catch(() => null)) as {
    signature?: unknown;
    error?: { code?: string; message?: string; logs?: unknown };
  } | null;
  if (response.ok && typeof answer?.signature === "string")
    return { signature: answer.signature };
  throw new PasskeyChangeError(
    answer?.error?.code ?? "request_failed",
    answer?.error?.message ?? `Bench answered ${response.status}`,
    response.status,
    Array.isArray(answer?.error?.logs)
      ? answer.error.logs.map(String)
      : undefined
  );
}

/**
 * The member's first passkey: their `existing` one, a sign-in passkey. It
 * proves itself, Bench approves it, and the wallet signs; Bench pays the
 * keys' account.
 */
export async function setUpPasskey(
  input: PasskeyChangeInput,
  deps: PasskeyClientDeps = {}
): Promise<{ signature: string }> {
  if (input.state)
    throw new PasskeyChangeError(
      "already_set_up",
      "A passkey is set up already"
    );
  const passkey = signInPasskeyOf(input);
  const w = await working(input, deps);
  w.stage("preparing");
  const benchPayer = await chainPayer(w);
  const proof = await proofOf(w, passkey);
  // Asked once the prompt is over: the approval's minutes are left for the
  // wallet's signature and the landing.
  const benchApproval = await benchApprovalOf(
    w,
    passkey,
    KeyApprovalStep.FirstKey
  );
  return send(
    w,
    await buildRegisterPullKeyTransaction(await contextOf(w, benchPayer), {
      key: passkey.publicKey,
      proof,
      benchApproval,
    }),
    true
  );
}

/**
 * A new pull key, for a lost passkey or a new device: the member's
 * `existing` one, their sign-in passkey, set with the wallet and Bench's
 * approval and nothing of the old key, that becomes the only key 7 days
 * from now. Starting again replaces a pending replacement and restarts the
 * 7 days.
 */
export async function startReplacement(
  input: PasskeyChangeInput,
  deps: PasskeyClientDeps = {}
): Promise<{ signature: string }> {
  if (!input.state)
    throw new PasskeyChangeError("not_set_up", "No passkey is set up yet");
  const passkey = signInPasskeyOf(input);
  const w = await working(input, deps);
  refuseRegistered(w);
  w.stage("preparing");
  const benchPayer = await chainPayer(w);
  const proof = await proofOf(w, passkey);
  const benchApproval = await benchApprovalOf(
    w,
    passkey,
    KeyApprovalStep.Replacement
  );
  return send(
    w,
    await buildStartPullKeyRecoveryTransaction(await contextOf(w, benchPayer), {
      newKey: passkey.publicKey,
      proof,
      benchApproval,
    }),
    true
  );
}

/** Stops a pending replacement with the key still held. The wallet doesn't sign. */
export async function cancelReplacement(
  input: PasskeyChangeInput,
  deps: PasskeyClientDeps = {}
): Promise<{ signature: string }> {
  const { state } = input;
  if (!state)
    throw new PasskeyChangeError("not_set_up", "No passkey is set up yet");
  const w = await working(input, deps);
  // A replacement whose 7 days have passed has taken effect: nothing to cancel.
  if (replacementOf(state, w.now()) === null)
    throw new PasskeyChangeError("no_replacement", "No replacement is waiting");
  w.stage("preparing");
  const benchPayer = await chainPayer(w);
  const approval = await approvalByRegisteredKey(
    w,
    KeyChangeAction.CancelRecovery,
    state.recoveryKey
  );
  return send(
    w,
    await buildCancelPullKeyRecoveryTransaction(
      await contextOf(w, benchPayer),
      {
        approval,
      }
    ),
    false
  );
}
