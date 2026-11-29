import "server-only";
import { passkeys } from "@bench-network/db";
import { getBase64Decoder, type Address } from "@solana/kit";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  BENCH_PROGRAM_ADDRESS,
  findPullKeysPda,
  findTokenStatePda,
  getPullKeysDecoder,
  getPullKeysSize,
  PULL_KEYS_DISCRIMINATOR,
} from "../../generated/bench";
import { readChainTime } from "../pull/chain";
import {
  hexToBytes,
  KEY_APPROVAL_LIFETIME,
  KeyApprovalStep,
  RECOVERY_DELAY,
  sameKey,
} from "../pull-keys/encoding";
import { approvalInstruction, signKeyApproval } from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import type { Database } from "./db";
import { effectivePasskeys, type PasskeyState } from "./passkey-rules";
import { publicKeyOf, type StoredPasskey } from "./passkey-store";
import { bodyTooLarge, readJsonBody } from "./read-body";
import { RELAY_READ_TIMEOUT_MS } from "./relay-rpc";
import { createAccountReader } from "./token-chain";

/**
 * Bench's approval of a pull key (docs/connections-and-approvals.md, Wallet
 * authority 2 and 4; the audit's findings H003 and H002, 2026-11-26).
 *
 * The owner's first pull key (`register_pull_key`) and a replacement of
 * their keys (`start_pull_key_recovery`) need it on-chain: an Ed25519
 * signature by Bench's approval key over the 126-byte key approval
 * (app/lib/pull-keys/encoding.ts: keyApprovalMessage), directly before the
 * new key's proof. Bench signs one only for the member's usable sign-in
 * passkey: one per member since 2026-11-28, and a new one comes only with
 * X, a code to the member's proven address and 7 days (passkey-flows.ts).
 * So the wallet's signature alone, such as one a copied Turnkey session
 * makes, gives nobody a pull key, and starts no replacement with a key of
 * its own.
 *
 * POST /api/pull-keys/approval (app/api/pull-keys/approval/route.ts passes
 * the real dependencies; tests pass their own), guarded as the relay's
 * route is (relay-handler.ts):
 * - same-origin requests only;
 * - the member is the signed-in one (Bench's session), never one the
 *   request names;
 * - its own rate limit per member (rate-limit.ts: allowPullKeyApproval),
 *   then the network: the member must be a network member. All three come
 *   before the body, which is read with a cap (read-body.ts; the second
 *   review's H-14);
 * - a first key only for a member who finished signing up and accepted the
 *   terms as they stand now, as the relay asks before relaying one, and
 *   whose wallet owns a token on Bench (its token state is on the chain):
 *   Bench pays the rent of the key's account, which only an owner needs (the
 *   verification round's N-07). A replacement asks none of these, as in the
 *   relay: it protects a pull. It asks instead that the wallet has a pull
 *   key on the chain to replace (`no_pull_key`), before its mail, so nobody
 *   uses up the day's replacement mails with nothing to replace (the
 *   follow-up round's 01-7); and that the key isn't one the wallet's account
 *   registers already, as the program sees it at the chain's clock, a
 *   replacement whose 7 days are over standing alone
 *   (`already_registered`, before its mail: the program would refuse it,
 *   `PullKeyAlreadyRegistered`, and an owner asking again and again for
 *   their own key would spend everyone's replacement mails: the re-check
 *   round's 01-1). A key a waiting replacement names may be asked for
 *   again: starting again restarts its 7 days;
 * - the key must be one of the member's usable sign-in passkeys now
 *   (passkey-rules.ts: effectivePasskeys), over their rows read plainly:
 *   nothing is written, so asking never settles a matured replacement or
 *   ends the member's sessions, which passkey-store.ts's lockedPasskeys
 *   does. A replacement that still waits, or whose mail never went out,
 *   counts for nothing; one whose date has passed is the only one that
 *   counts, as at a sign-in; one written down as active before its date
 *   counts for nothing either (the verification round's N-04);
 * - a replacement's approval is mailed to the member before it is signed
 *   (passkey-notice.ts: approving; the second review's H-06): every
 *   replacement needs one, so every one is told of, through Bench's relay
 *   or not. A member gets no approval unless that mail went out, to their
 *   proven address, and none without one (`no_address`, before any mail
 *   and before anything is signed; the verification round's N-22, kept by
 *   the re-check round's 01-5): an address on file Bench hasn't proven may
 *   be a writer's, who would then hear of the replacement in the member's
 *   place. The notice once one has landed goes to the address on file where
 *   none is proven (F-H003-V1);
 * - the approval's expiry counts from the chain's clock, or from the
 *   server's where the RPC says the chain is ahead of it (H-35): an RPC
 *   that answers a clock hours ahead gets no approval that lives longer.
 *
 * Body: `{ step: "first_key" | "replacement", key }`, the key compressed
 * (0x02 or 0x03, then x) as 66 lower-case hex digits. Answers
 * `{ instructionData, expiresAt, signer }`: the Ed25519 instruction's data
 * (base64), which the browser puts first in the transaction; its expiry, in
 * Unix seconds, KEY_APPROVAL_LIFETIME (240 s) ahead of the earlier of the
 * chain's clock and the server's, of the 300 the program allows; and the
 * approval key's address. Errors
 * answer `{ error: { code, message } }`. Every answer is the member's own:
 * `private, no-store`. Logs carry codes only, never a member, a wallet or a
 * key.
 */

/** Why Bench gave no approval. */
export type KeyApprovalErrorCode =
  | "forbidden"
  | "bad_request"
  | "signed_out"
  | "not_in_network"
  | "rate_limited"
  /** A first key, for a member who hasn't finished signing up or accepted the terms as they stand now. */
  | "not_set_up"
  /** No wallet for the member. */
  | "unknown_member"
  /** A first key, for a member whose wallet owns no token: only an owner needs one. */
  | "no_token"
  /** A replacement, for a member without a proven address to mail it to (N-22; the re-check round's 01-5). */
  | "no_address"
  /** A replacement, for a wallet with no pull key on the chain to replace (01-7). */
  | "no_pull_key"
  /** A replacement by a key the wallet's pull keys' account registers already (the re-check round's 01-1). */
  | "already_registered"
  /** The key isn't one of the member's usable sign-in passkeys. */
  | "not_sign_in_passkey"
  /**
   * The approval key, the chain's clock or Bench's database can't be
   * reached, or a replacement's mail to the member didn't go out: nothing
   * was signed.
   */
  | "unavailable";

export const KEY_APPROVAL_STATUS: Record<KeyApprovalErrorCode, number> = {
  forbidden: 403,
  bad_request: 400,
  signed_out: 401,
  not_in_network: 403,
  rate_limited: 429,
  not_set_up: 403,
  unknown_member: 404,
  no_token: 409,
  no_address: 409,
  no_pull_key: 409,
  already_registered: 409,
  not_sign_in_passkey: 409,
  unavailable: 503,
};

/** What a wallet's pull keys' account holds that a replacement's approval is held to. */
export type PullKeysOnChain = {
  /** The registered keys, the account's first `key_count` (compressed P-256, 33 bytes each). */
  keys: readonly Uint8Array[];
  /** A waiting replacement's key, and when it started (Unix seconds); 0 when none waits. */
  recoveryKey: Uint8Array;
  recoveryStartedAt: bigint;
};

/**
 * The keys the program holds registered at `nowSeconds` (the chain's
 * clock): the account's, or, once a replacement's 7 days are over, its key
 * alone, as the program applies it before it looks at the keys (its
 * `settle`).
 */
export function registeredPullKeys(
  onChain: PullKeysOnChain,
  nowSeconds: bigint
): readonly Uint8Array[] {
  const matured =
    onChain.recoveryStartedAt !== 0n &&
    nowSeconds >= onChain.recoveryStartedAt + BigInt(RECOVERY_DELAY);
  return matured ? [onChain.recoveryKey] : onChain.keys;
}

/** The steps as the request names them. */
const STEPS = {
  first_key: KeyApprovalStep.FirstKey,
  replacement: KeyApprovalStep.Replacement,
} as const;

export type KeyApprovalHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<{
    id: string;
    xUserId: string;
    /** Set when the member finished signing up. */
    onboardedAt: Date | null;
  } | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /**
   * Whether the member accepted Bench's terms as they stand now
   * (onboarding.ts: hasAcceptedTerms with TERMS_VERSION). Asked for a first
   * key only, and only of a member who finished signing up.
   */
  acceptedTerms(memberId: string): Promise<boolean>;
  /** The route's rate limit per member (rate-limit.ts: allowPullKeyApproval). Asking counts. */
  allow(memberId: string): boolean;
  /** The member's wallet from the database (wallets.ts): the owner the approval names. */
  memberWallet(memberId: string): Promise<Address | null>;
  /**
   * Whether `wallet` owns a token on Bench: its token state is on the chain
   * (`tokenStateReader`). Asked for a first key only, once the wallet is
   * known; a read that fails throws, which is no refusal.
   */
  ownsToken(wallet: Address): Promise<boolean>;
  /**
   * The pull keys `wallet` has on the chain: its pull keys' account, where
   * it is there and holds a key (`pullKeyReader`); null otherwise. Asked for
   * a replacement only, before its mail; a read that fails throws, which is
   * no refusal.
   */
  pullKeysOf(wallet: Address): Promise<PullKeysOnChain | null>;
  /** Every one of the member's sign-in passkey rows, read plainly (`passkeyRowsOf`). */
  passkeyRows(memberId: string): Promise<readonly StoredPasskey[]>;
  /** Bench's approval key (approval-signer.ts: approvalSigner), the one deposits use. */
  approvalKey(): Promise<MessageSigner>;
  /**
   * The chain's clock now, in Unix seconds (`chainClock`): the approval's
   * expiry counts from it, or from the server's clock where that is earlier.
   */
  chainTime(): Promise<bigint>;
  /**
   * Mails the member that a replacement of their pull keys is being
   * approved (passkey-notice.ts: approving), before it is signed, to their
   * proven address alone: "sent", "no_address" for a member without one,
   * "failed" otherwise. Asked for a replacement only.
   */
  mailReplacement(memberId: string): Promise<"sent" | "no_address" | "failed">;
  /**
   * The server's clock, which says which sign-in passkeys count
   * (passkey-rules.ts), and bounds the approval's expiry. Default: now.
   */
  now?: () => Date;
  programAddress?: Address;
};

const requestSchema = z.object({
  step: z.enum(["first_key", "replacement"]),
  /** Compressed P-256: 0x02 or 0x03, then x, in lower-case hex. */
  key: z.string().regex(/^0[23][0-9a-f]{64}$/),
});

/** Every answer: one member's own, kept by nobody. */
const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(code: KeyApprovalErrorCode, message: string) {
  return Response.json(
    { error: { code, message } },
    { status: KEY_APPROVAL_STATUS[code], headers: PRIVATE }
  );
}

/** A refusal once the member is known, logged by its code alone. */
function refused(code: KeyApprovalErrorCode, message: string) {
  console.error(`[pull-keys] approval refused: ${code}`);
  return errorResponse(code, message);
}

/** POST /api/pull-keys/approval (see above). */
export async function handleKeyApprovalRequest(
  request: Request,
  deps: KeyApprovalHandlerDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(
      "forbidden",
      "Ask for Bench's approval from Bench's own page"
    );

  try {
    // The member, their limit and the network before the body.
    const user = await deps.sessionUser();
    if (!user) return errorResponse("signed_out", "Sign in first");
    if (!deps.allow(user.id))
      return refused(
        "rate_limited",
        "Too many requests for Bench's approval; try again in a few minutes"
      );
    if (!(await deps.isNetworkMember(user)))
      return errorResponse(
        "not_in_network",
        "Pull keys are for network members: you need an invitation first"
      );
    const body = await readJsonBody(request);
    if (body.tooLarge) return bodyTooLarge();
    const parsed = requestSchema.safeParse(body.value);
    if (!parsed.success)
      return errorResponse(
        "bad_request",
        'Expected { step: "first_key" | "replacement", key }'
      );
    const step = STEPS[parsed.data.step];
    // Both steps of the sign-up for a first key: the terms are read only
    // for a member who finished signing up.
    if (
      step === KeyApprovalStep.FirstKey &&
      !(user.onboardedAt !== null && (await deps.acceptedTerms(user.id)))
    )
      return refused("not_set_up", "Finish signing up first");
    const wallet = await deps.memberWallet(user.id);
    if (!wallet) return refused("unknown_member", "No member with a wallet");
    // Bench pays a first key's account: only an owner needs one.
    if (step === KeyApprovalStep.FirstKey && !(await deps.ownsToken(wallet)))
      return refused(
        "no_token",
        "A passkey approves pulls once you have a token on Bench"
      );
    // A replacement replaces a pull key: where the wallet has none, it is
    // refused before its mail, so nobody uses up the day's replacement mails
    // with nothing to replace (01-7).
    const onChain =
      step === KeyApprovalStep.Replacement
        ? await deps.pullKeysOf(wallet)
        : null;
    if (step === KeyApprovalStep.Replacement && onChain === null)
      return refused(
        "no_pull_key",
        "No passkey approves pulls for your wallet yet, so there is none to replace"
      );

    // One of the member's usable sign-in passkeys, by its key.
    const key = hexToBytes(parsed.data.key);
    const now = deps.now?.() ?? new Date();
    const rows = await deps.passkeyRows(user.id);
    const named = effectivePasskeys(rows, now).usable.find((row) =>
      sameKey(publicKeyOf(row), key)
    );
    if (!named)
      return refused(
        "not_sign_in_passkey",
        "Bench approves only your sign-in passkey for pulls"
      );

    let approvalKey: MessageSigner;
    try {
      approvalKey = await deps.approvalKey();
    } catch {
      return refused(
        "unavailable",
        "Bench's approval of passkeys isn't available right now"
      );
    }
    let chainNow: bigint;
    try {
      chainNow = await deps.chainTime();
    } catch {
      return refused(
        "unavailable",
        "The network's clock can't be read right now; try again in a minute"
      );
    }
    // From the earlier of the two clocks: an RPC can't make it live longer.
    const serverNow = BigInt(Math.floor(now.getTime() / 1000));
    const from = chainNow < serverNow ? chainNow : serverNow;
    // A key the wallet's account registers already, at the chain's clock,
    // is no replacement: the program would refuse it. Refused before its
    // mail, so asking for one's own key again and again spends nobody's
    // replacement mails (the re-check round's 01-1).
    if (
      onChain !== null &&
      registeredPullKeys(onChain, chainNow).some((registered) =>
        sameKey(registered, key)
      )
    )
      return refused(
        "already_registered",
        "That passkey approves pulls for your wallet already: there is nothing to replace"
      );
    // A replacement is told of first: it signs nothing unmailed that could be mailed.
    if (step === KeyApprovalStep.Replacement) {
      let mailed: "sent" | "no_address" | "failed";
      try {
        mailed = await deps.mailReplacement(user.id);
      } catch {
        mailed = "failed";
      }
      if (mailed === "failed")
        return refused(
          "unavailable",
          "The mail that tells you of a replacement couldn't be sent, so Bench approved nothing. Try again in a while."
        );
      // Nobody could be told of it at an address Bench proved: none is
      // approved, and nothing was mailed (N-22; the re-check round's 01-5).
      if (mailed === "no_address")
        return refused(
          "no_address",
          "Bench mails every replacement to your confirmed email address, and you have none yet: confirm one in Settings first"
        );
    }
    const approval = await signKeyApproval(
      {
        programId: deps.programAddress ?? BENCH_PROGRAM_ADDRESS,
        owner: wallet,
        key,
        step,
        expiresAt: from + BigInt(KEY_APPROVAL_LIFETIME),
      },
      approvalKey
    );
    return Response.json(
      {
        instructionData: getBase64Decoder().decode(
          approvalInstruction(approval).data!
        ),
        expiresAt: Number(approval.expiresAt),
        signer: approval.signer,
      },
      { headers: PRIVATE }
    );
  } catch {
    // The session's, the member's or the chain's reads, or a passkey row
    // that can't be opened: nothing was mailed or signed.
    console.error("[pull-keys] approval failed");
    return errorResponse(
      "unavailable",
      "Bench couldn't approve the passkey right now"
    );
  }
}

// ---------------------------------------------------------------- what the route reads

/** A passkey row as passkey-store.ts holds one. */
export function storedPasskeyOf(
  row: typeof passkeys.$inferSelect
): StoredPasskey {
  return {
    id: row.id,
    userId: row.userId,
    credentialId: row.credentialId,
    keyCiphertext: row.keyCiphertext,
    transports: row.transports,
    state: row.state as PasskeyState,
    activatesAt: row.activatesAt,
    announcedAt: row.announcedAt,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/**
 * Every passkey row of the member's, ended ones too, read plainly: no lock
 * is taken and nothing is written, unlike passkey-store.ts's lockedPasskeys,
 * which writes a matured replacement down and ends the member's sessions.
 * Which of them count is worked out from the rows (passkey-rules.ts), so a
 * request for an approval changes nothing of the member's.
 */
export async function passkeyRowsOf(
  database: Database,
  userId: string
): Promise<StoredPasskey[]> {
  const rows = await database
    .select()
    .from(passkeys)
    .where(eq(passkeys.userId, userId));
  return rows.map(storedPasskeyOf);
}

/**
 * The chain's clock on the server's RPC (SOLANA_RPC_URL, which may carry an
 * API key: its errors are never logged), in Unix seconds: the Clock sysvar,
 * read as a member's browser reads it (pull/chain.ts: readChainTime), each
 * read within RELAY_READ_TIMEOUT_MS. A key approval's expiry counts from it,
 * and the relay holds one to it, since the program does: the server's own
 * clock may be minutes away from the cluster's.
 */
export function chainClock(rpcUrl: string): () => Promise<bigint> {
  const reader = createAccountReader(rpcUrl, {
    timeoutMs: RELAY_READ_TIMEOUT_MS,
  });
  return () =>
    readChainTime({ account: (address) => reader.getAccount(address) });
}

/**
 * A wallet's pull keys on Bench, on the server's RPC (SOLANA_RPC_URL; its
 * errors are never logged): its pull keys' account, at
 * `["pull_keys", wallet]`, where it is on the chain, the program's own, of
 * its size and its kind, names the wallet as its owner and holds a key: the
 * keys it registers and a waiting replacement's (`PullKeysOnChain`). null
 * for anything else. Each read within RELAY_READ_TIMEOUT_MS.
 */
export function pullKeyReader(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): (wallet: Address) => Promise<PullKeysOnChain | null> {
  const reader = createAccountReader(rpcUrl, {
    timeoutMs: RELAY_READ_TIMEOUT_MS,
  });
  return async (wallet) => {
    const [address] = await findPullKeysPda(
      { owner: wallet },
      { programAddress }
    );
    const account = await reader.getAccount(address);
    if (
      account === null ||
      account.owner !== programAddress ||
      account.data.length !== getPullKeysSize() ||
      !PULL_KEYS_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
    )
      return null;
    const keys = getPullKeysDecoder().decode(account.data);
    if (keys.owner !== wallet || keys.keyCount === 0) return null;
    return {
      keys: keys.keys
        .slice(0, keys.keyCount)
        .map((key) => Uint8Array.from(key)),
      recoveryKey: Uint8Array.from(keys.recoveryKey),
      recoveryStartedAt: keys.recoveryStartedAt,
    };
  };
}

/**
 * Whether a wallet owns a token on Bench, on the server's RPC
 * (SOLANA_RPC_URL; its errors are never logged): its token state, the
 * account at `["token_state", wallet]`, is on the chain and the program's
 * own. Each read within RELAY_READ_TIMEOUT_MS.
 */
export function tokenStateReader(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): (wallet: Address) => Promise<boolean> {
  const reader = createAccountReader(rpcUrl, {
    timeoutMs: RELAY_READ_TIMEOUT_MS,
  });
  return async (wallet) => {
    const [state] = await findTokenStatePda(
      { owner: wallet },
      { programAddress }
    );
    const account = await reader.getAccount(state);
    return account !== null && account.owner === programAddress;
  };
}
