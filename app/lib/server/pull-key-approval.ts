import "server-only";
import { passkeys } from "@bench-network/db";
import { getBase64Decoder, type Address } from "@solana/kit";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { readChainTime } from "../pull/chain";
import {
  hexToBytes,
  KEY_APPROVAL_LIFETIME,
  KeyApprovalStep,
  sameKey,
} from "../pull-keys/encoding";
import { approvalInstruction, signKeyApproval } from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import type { Database } from "./db";
import { effectivePasskeys, type PasskeyState } from "./passkey-rules";
import { publicKeyOf, type StoredPasskey } from "./passkey-store";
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
 * new key's proof. Bench signs one only for one of the member's usable
 * sign-in passkeys, which a copied signing session can't add: a new
 * sign-in passkey needs a current one's approval, or X, a code to the
 * member's email and 7 days (passkey-flows.ts). So the wallet's signature
 * alone, such as one a copied Turnkey session makes, gives nobody a pull
 * key, and starts no replacement with a key of its own.
 *
 * POST /api/pull-keys/approval (app/api/pull-keys/approval/route.ts passes
 * the real dependencies; tests pass their own), guarded as the relay's
 * route is (relay-handler.ts):
 * - same-origin requests only;
 * - the member is the signed-in one (Bench's session), never one the
 *   request names, and must be a network member;
 * - its own rate limit per member (rate-limit.ts: allowPullKeyApproval);
 * - a first key only for a member who finished signing up and accepted the
 *   terms as they stand now, as the relay asks before relaying one. A
 *   replacement asks neither, as in the relay: it protects a pull;
 * - the key must be one of the member's usable sign-in passkeys now
 *   (passkey-rules.ts: effectivePasskeys), over their rows read plainly:
 *   nothing is written, so asking never settles a matured replacement or
 *   ends the member's sessions, which passkey-store.ts's lockedPasskeys
 *   does. A replacement that still waits, or whose mail never went out,
 *   counts for nothing; one whose date has passed is the only one that
 *   counts, as at a sign-in.
 *
 * Body: `{ step: "first_key" | "replacement", key }`, the key compressed
 * (0x02 or 0x03, then x) as 66 lower-case hex digits. Answers
 * `{ instructionData, expiresAt, signer }`: the Ed25519 instruction's data
 * (base64), which the browser puts first in the transaction; its expiry, in
 * Unix seconds on the chain's clock, KEY_APPROVAL_LIFETIME (240 s) ahead of
 * it, of the 300 the program allows; and the approval key's address. Errors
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
  /** The key isn't one of the member's usable sign-in passkeys. */
  | "not_sign_in_passkey"
  /** The approval key, the chain's clock or Bench's database can't be reached: nothing was signed. */
  | "unavailable";

export const KEY_APPROVAL_STATUS: Record<KeyApprovalErrorCode, number> = {
  forbidden: 403,
  bad_request: 400,
  signed_out: 401,
  not_in_network: 403,
  rate_limited: 429,
  not_set_up: 403,
  unknown_member: 404,
  not_sign_in_passkey: 409,
  unavailable: 503,
};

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
  /** Every one of the member's sign-in passkey rows, read plainly (`passkeyRowsOf`). */
  passkeyRows(memberId: string): Promise<readonly StoredPasskey[]>;
  /** Bench's approval key (approval-signer.ts: approvalSigner), the one deposits use. */
  approvalKey(): Promise<MessageSigner>;
  /** The chain's clock now, in Unix seconds (`chainClock`): the approval's expiry counts from it. */
  chainTime(): Promise<bigint>;
  /** The server's clock, which says which sign-in passkeys count (passkey-rules.ts). Default: now. */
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
  const parsed = requestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!parsed.success)
    return errorResponse(
      "bad_request",
      'Expected { step: "first_key" | "replacement", key }'
    );

  try {
    const user = await deps.sessionUser();
    if (!user) return errorResponse("signed_out", "Sign in first");
    if (!(await deps.isNetworkMember(user)))
      return errorResponse(
        "not_in_network",
        "Pull keys are for network members: you need an invitation first"
      );
    if (!deps.allow(user.id))
      return refused(
        "rate_limited",
        "Too many requests for Bench's approval; try again in a few minutes"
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

    // One of the member's usable sign-in passkeys, by its key.
    const key = hexToBytes(parsed.data.key);
    const { usable } = effectivePasskeys(
      await deps.passkeyRows(user.id),
      deps.now?.() ?? new Date()
    );
    if (!usable.some((row) => sameKey(publicKeyOf(row), key)))
      return refused(
        "not_sign_in_passkey",
        "Bench approves only one of your sign-in passkeys for pulls"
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
    const approval = await signKeyApproval(
      {
        programId: deps.programAddress ?? BENCH_PROGRAM_ADDRESS,
        owner: wallet,
        key,
        step,
        expiresAt: chainNow + BigInt(KEY_APPROVAL_LIFETIME),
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
    // The session's or the member's reads, or a passkey row that can't be
    // opened: nothing was signed.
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
