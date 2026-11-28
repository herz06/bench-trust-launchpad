import "server-only";
import { z } from "zod";
import {
  RelayError,
  relayPullKeyTransaction,
  STATUS,
  type RelayDependencies,
  type RelayErrorCode,
  type SentPullKeyChange,
} from "./pull-key-relay";

/**
 * POST /api/pull-keys/relay (app/api/pull-keys/relay/route.ts passes the real
 * dependencies; tests pass their own).
 * - The member is the signed-in one (Bench's session), and must be a network
 *   member: Bench pays these transactions, and only network members have a
 *   token to protect. Their transaction must carry their own signature, made
 *   in their browser with their Turnkey wallet: no server-side signer.
 * - A first passkey only for a member who has finished signing up and
 *   accepted the terms as they stand now (decided 2026-11-12): Bench pays the
 *   rent of its account. The relay asks once it knows the change, before
 *   anything is signed or sent (pull-key-relay.ts: `isSetUp`). Adding or
 *   removing a passkey, and starting or stopping a replacement, ask for
 *   neither: they protect a pull, and Bench must not stand in their way.
 * - Dev builds with dev mocks also take a dev member's id instead, and sign
 *   for that dev wallet on the server. Nothing more is asked of them, and
 *   nobody is mailed about their keys.
 * - A replacement of a signed-in member's passkeys is mailed to them once it
 *   has landed: after the answer where the relay saw it land, and otherwise,
 *   where it was handed to the RPC and may still land (`send_failed` after
 *   the send, `not_confirmed`), once a watch after the answer has seen it
 *   land (passkey-notice.ts). It was mailed already when Bench approved it
 *   (pull-key-approval.ts), which every replacement needs, sent through
 *   this relay or not.
 * - Every answer is the member's own: `private, no-store`.
 * Same-origin requests only. Logs carry error codes only, never a member with
 * a wallet.
 */

export type RelayHandlerDependencies = {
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
   * (onboarding.ts: hasAcceptedTerms with TERMS_VERSION). Asked before a
   * first passkey only, and only of a member who finished signing up.
   */
  acceptedTerms(memberId: string): Promise<boolean>;
  /** Dev builds with dev mocks only; null otherwise. */
  devMembers(): Promise<{
    isDevMember(memberId: string): Promise<boolean>;
    signAsDevMember: NonNullable<RelayDependencies["signAsMember"]>;
  } | null>;
  /** Everything the relay needs except a member signer and the sign-up's check. */
  relay(): Promise<Omit<RelayDependencies, "signAsMember" | "isSetUp">>;
  /**
   * A replacement of a signed-in member's passkeys has landed: Bench tells
   * them by mail, so a replacement someone else started doesn't go unseen
   * (docs/connections-and-approvals.md, Wallet authority 4). Never throws,
   * and nothing waits for it: the answer is out by then.
   */
  replacementStarted(memberId: string): void;
  /**
   * A replacement of a signed-in member's passkeys was handed to the RPC,
   * and the relay didn't see it land in its time: it may still land. Bench
   * follows it after the answer, and tells the member as above once it has
   * landed. Never throws, and nothing waits for it.
   */
  replacementUnconfirmed(memberId: string, change: SentPullKeyChange): void;
};

const requestSchema = z.object({
  /** Dev builds with dev mocks only: a dev member (`dev_<handle>`) instead of the session. */
  memberId: z.uuid().optional(),
  transaction: z.string().min(1).max(4096),
});

/** Every answer: one member's own, kept by nobody. */
const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  code: RelayErrorCode,
  message: string,
  logs?: readonly string[]
) {
  return Response.json(
    { error: { code, message, ...(logs ? { logs } : {}) } },
    { status: STATUS[code], headers: PRIVATE }
  );
}

/**
 * Hands a notice its member. A notice never throws; one that did anyway
 * must not turn a change that went through, or one that may still land,
 * into another answer than its own.
 */
function notify(tell: () => void) {
  try {
    tell();
  } catch {
    console.error("[pull-keys] replacement notice: not scheduled");
  }
}

export async function handleRelayRequest(
  request: Request,
  deps: RelayHandlerDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(
      "forbidden",
      "Send pull-key changes from Bench's own page"
    );
  const parsed = requestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!parsed.success)
    return errorResponse("bad_request", "Expected { transaction }");

  /** The signed-in member, once known: only they are told of a replacement (a dev member has no address). */
  let signedIn: string | null = null;
  try {
    let memberId: string;
    let signAsMember: RelayDependencies["signAsMember"];
    let isSetUp: RelayDependencies["isSetUp"];
    if (parsed.data.memberId) {
      const dev = await deps.devMembers();
      if (!dev) return errorResponse("bad_request", "Expected { transaction }");
      if (!(await dev.isDevMember(parsed.data.memberId)))
        return errorResponse("unknown_member", "Not a dev member");
      memberId = parsed.data.memberId;
      signAsMember = dev.signAsDevMember;
      isSetUp = undefined;
    } else {
      const user = await deps.sessionUser();
      if (!user) return errorResponse("signed_out", "Sign in first");
      if (!(await deps.isNetworkMember(user)))
        return errorResponse(
          "not_in_network",
          "Pull keys are for network members: you need an invitation first"
        );
      memberId = user.id;
      signAsMember = undefined;
      // Both steps of the sign-up: the terms are read only for a member who
      // finished signing up.
      isSetUp = async () =>
        user.onboardedAt !== null && (await deps.acceptedTerms(user.id));
      signedIn = user.id;
    }

    const result = await relayPullKeyTransaction(
      { memberId, transaction: parsed.data.transaction },
      { ...(await deps.relay()), signAsMember, isSetUp }
    );
    if (result.action === "startPullKeyRecovery" && signedIn !== null) {
      const member = signedIn;
      notify(() => deps.replacementStarted(member));
    }
    return Response.json({ signature: result.signature }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof RelayError) {
      // A replacement that was handed to the RPC may still land: it is
      // followed after the answer, and its member told if it does.
      const change = error.sent;
      if (change?.action === "startPullKeyRecovery" && signedIn !== null) {
        const member = signedIn;
        notify(() => deps.replacementUnconfirmed(member, change));
      }
      console.error(`[pull-keys] relay refused: ${error.code}`);
      return errorResponse(error.code, error.message, error.logs);
    }
    console.error("[pull-keys] relay failed");
    return errorResponse("send_failed", "The relay failed");
  }
}
