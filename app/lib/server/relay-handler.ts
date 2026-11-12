import "server-only";
import { z } from "zod";
import {
  RelayError,
  relayPullKeyTransaction,
  STATUS,
  type RelayDependencies,
  type RelayErrorCode,
} from "./pull-key-relay";

/**
 * POST /api/pull-keys/relay (app/api/pull-keys/relay/route.ts passes the real
 * dependencies; tests pass their own).
 * - The member is the signed-in one (Bench's session), and must be a network
 *   member: Bench pays these transactions, and only network members have a
 *   token to protect. Their transaction must carry their own signature, made
 *   in their browser with their Turnkey wallet: no server-side signer.
 * - Dev builds with dev mocks also take a dev member's id instead, and sign
 *   for that dev wallet on the server.
 * Same-origin requests only. Logs carry error codes only, never a member with
 * a wallet.
 */

export type RelayHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<{ id: string; xUserId: string } | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Dev builds with dev mocks only; null otherwise. */
  devMembers(): Promise<{
    isDevMember(memberId: string): Promise<boolean>;
    signAsDevMember: NonNullable<RelayDependencies["signAsMember"]>;
  } | null>;
  /** Everything the relay needs except a member signer. */
  relay(): Promise<Omit<RelayDependencies, "signAsMember">>;
  /**
   * A replacement of a signed-in member's passkeys has landed: Bench tells
   * them by mail, so a replacement someone else started doesn't go unseen
   * (docs/connections-and-approvals.md, Wallet authority 4). Never throws,
   * and nothing waits for it: the answer is out by then.
   */
  replacementStarted(memberId: string): void;
};

const requestSchema = z.object({
  /** Dev builds with dev mocks only: a dev member (`dev_<handle>`) instead of the session. */
  memberId: z.uuid().optional(),
  transaction: z.string().min(1).max(4096),
});

function errorResponse(
  code: RelayErrorCode,
  message: string,
  logs?: readonly string[]
) {
  return Response.json(
    { error: { code, message, ...(logs ? { logs } : {}) } },
    { status: STATUS[code] }
  );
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

  try {
    let memberId: string;
    let signAsMember: RelayDependencies["signAsMember"];
    if (parsed.data.memberId) {
      const dev = await deps.devMembers();
      if (!dev) return errorResponse("bad_request", "Expected { transaction }");
      if (!(await dev.isDevMember(parsed.data.memberId)))
        return errorResponse("unknown_member", "Not a dev member");
      memberId = parsed.data.memberId;
      signAsMember = dev.signAsDevMember;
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
    }

    const result = await relayPullKeyTransaction(
      { memberId, transaction: parsed.data.transaction },
      { ...(await deps.relay()), signAsMember }
    );
    // A member's own keys, not a dev member's: only they have an address.
    if (result.action === "startPullKeyRecovery" && !parsed.data.memberId)
      deps.replacementStarted(memberId);
    return Response.json({ signature: result.signature });
  } catch (error) {
    if (error instanceof RelayError) {
      console.error(`[pull-keys] relay refused: ${error.code}`);
      return errorResponse(error.code, error.message, error.logs);
    }
    console.error("[pull-keys] relay failed");
    return errorResponse("send_failed", "The relay failed");
  }
}
