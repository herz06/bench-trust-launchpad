import "server-only";
import { z } from "zod";
import type {
  ConnectionsErrorCode,
  ConnectionsErrorPayload,
  ConnectionsLimits,
  ConnectionsOverview,
  ConnectionsOverviewPayload,
  ConnectionsSearchPayload,
  InviteAcceptedPayload,
  InviteSentPayload,
} from "../connections/types";
import { InviteError, type Invitee, type InviteMember } from "./invites";
import { bodyTooLarge, readJsonBody } from "./read-body";

/**
 * The Connections page's four routes (the route files pass the real
 * dependencies; tests pass their own):
 *
 *   GET  /api/connections          the member's invites and connections
 *   GET  /api/connections/search   X accounts for what they typed, or
 *                                  (`&exact=1`) the one that holds it as a handle
 *   POST /api/connections/invites  { handle }: invite that X account
 *   POST /api/connections/accept   { requestId }: accept an invite
 *
 * - **Every one checks who asks, on the server**
 *   (docs/connections-and-approvals.md, section 1): the signed-in member,
 *   who has finished signing up (the terms, a Bench handle, a confirmed
 *   email) and is in the network (a founder, or invited at least once).
 *   Hiding the page isn't the check.
 * - **The two POSTs come from Bench's own pages:** a request without
 *   Bench's origin is refused before the session is read. The GETs change
 *   nothing, and a browser sends no origin with its own page's GET.
 * - **An invite goes to the X account that a lookup of the handle gives,**
 *   by its id: a browser sends a handle and nothing else, and never learns
 *   the id. Whether that account is on Bench is not said, here or in the
 *   search.
 * - **Accepting answers at once,** and the two members' tokens are opened
 *   afterwards (`openTokens` runs once the answer is out): opening one can
 *   take minutes.
 * - Every answer is the member's own: `private, no-store`.
 *
 * Errors answer `{ error: { code, message } }`. Logs carry codes only:
 * never a member, a handle or an X account.
 */

/** The member who asks, as these routes need them. */
export type ConnectionsMember = InviteMember & {
  /** Whether they accepted the terms and finished signing up. */
  setUp: boolean;
};

/** What a lookup of an X handle came to. */
export type XLookup =
  | { kind: "found"; account: Invitee & { followers: number | null } }
  | { kind: "none" }
  | { kind: "busy" }
  | { kind: "unavailable" };

export type ConnectionsHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  /** The signed-in member; null if nobody is signed in. */
  member(): Promise<ConnectionsMember | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Whether this member may ask this once more now (their rate limit). */
  allow(memberId: string, what: ConnectionsAction): boolean;
  overview(
    me: InviteMember,
    limits: ConnectionsLimits
  ): Promise<ConnectionsOverview>;
  /** A handle as a member typed it, as X writes it; null if it is none. */
  normalizeHandle(typed: string): string | null;
  /** Rejects with the day's `InviteError` if the member has no invite left today (invites.ts). Asked before the lookup. */
  assertInvitesLeft(memberId: string): Promise<void>;
  /** The X account that holds a handle now (x-directory.ts). Never rejects. */
  lookUp(handle: string): Promise<XLookup>;
  /** X accounts that match what a member typed; null if the search failed. Never rejects. */
  search(query: string): Promise<ConnectionsSearchPayload["accounts"] | null>;
  sendInvite(
    me: InviteMember,
    invitee: Invitee
  ): Promise<{ requestId: string; mailTo: string | null }>;
  acceptInvite(
    me: InviteMember,
    requestId: string
  ): Promise<{ otherMemberId: string }>;
  /** Mails a member that an invitation is waiting, once the answer is out. Never throws, and nothing waits for it. */
  mailInvitation(to: string): void;
  /** Opens the two members' tokens once the answer is out (token-opening.ts). Never throws, and nothing waits for it. */
  openTokens(memberA: string, memberB: string): void;
  /** The server's clock, in milliseconds. */
  now(): number;
};

export type ConnectionsAction = "list" | "search" | "invite" | "accept";

/** The actions that change something: the two POSTs. */
const CHANGES: ReadonlySet<ConnectionsAction> = new Set(["invite", "accept"]);

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: ConnectionsErrorCode,
  message: string
) {
  const body: ConnectionsErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: PRIVATE });
}

/** The longest a member may type into the search. */
const SEARCH_MAX = 50;

const inviteSchema = z.strictObject({ handle: z.string().min(1).max(64) });
const acceptSchema = z.strictObject({ requestId: z.string().min(1).max(64) });

/**
 * Who asks, and whether they may: the member, or the refusal. The checks
 * every route makes, in one place.
 */
async function memberOf(
  request: Request,
  deps: ConnectionsHandlerDependencies,
  what: ConnectionsAction
): Promise<ConnectionsMember | Response> {
  // What changes something must come from Bench's own page. A read needn't
  // say where it comes from, and a browser doesn't say it for its own page.
  if (CHANGES.has(what) && !deps.sameOrigin(request))
    return errorResponse(
      403,
      "forbidden",
      "Send connections requests from Bench's own page"
    );
  const member = await deps.member();
  if (!member) return errorResponse(401, "signed_out", "Sign in first");
  if (!member.setUp)
    return errorResponse(403, "not_set_up", "Finish signing up first");
  if (!(await deps.isNetworkMember({ xUserId: member.xUserId })))
    return errorResponse(
      403,
      "not_in_network",
      "The network is invite-only: you need an invitation first"
    );
  if (!deps.allow(member.id, what))
    return errorResponse(
      429,
      "rate_limited",
      "Too many requests. Try again shortly."
    );
  return member;
}

/** Runs a route: its checks, then `answer`; whatever isn't a known refusal is logged as a fixed line. */
async function handle(
  request: Request,
  deps: ConnectionsHandlerDependencies,
  what: ConnectionsAction,
  answer: (member: ConnectionsMember) => Promise<Response>
): Promise<Response> {
  try {
    const member = await memberOf(request, deps, what);
    if (member instanceof Response) return member;
    return await answer(member);
  } catch (error) {
    if (error instanceof InviteError) {
      console.error(`[connections] ${what} refused: ${error.code}`);
      return errorResponse(error.status, error.code, error.message);
    }
    console.error(`[connections] ${what} failed`);
    return errorResponse(
      503,
      "unavailable",
      "Connections aren't available right now"
    );
  }
}

/** A list's size as a query names it; 0 (the handler's default) for anything else. */
function limitOf(value: string | null): number {
  if (value === null || !/^[0-9]{1,5}$/.test(value)) return 0;
  return Number(value);
}

/** GET /api/connections (see above). `?received=&sent=&connected=` ask for more rows of a list. */
export function handleConnectionsOverview(
  request: Request,
  deps: ConnectionsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "list", async (member) => {
    const query = new URL(request.url).searchParams;
    const overview = await deps.overview(
      { id: member.id, xUserId: member.xUserId },
      {
        received: limitOf(query.get("received")),
        sent: limitOf(query.get("sent")),
        connected: limitOf(query.get("connected")),
      }
    );
    const body: ConnectionsOverviewPayload = {
      ...overview,
      readAt: Math.floor(deps.now() / 1000),
    };
    return Response.json(body, { headers: PRIVATE });
  });
}

/**
 * The account that holds `handle` now, as a suggestion: [] if nobody holds
 * it, null if the lookup failed. Nobody is invited from it: the invite
 * looks its handle up again.
 */
async function accountHolding(
  deps: ConnectionsHandlerDependencies,
  handle: string
): Promise<ConnectionsSearchPayload["accounts"] | null> {
  const found = await deps.lookUp(handle);
  if (found.kind === "none") return [];
  return found.kind === "found" ? [found.account] : null;
}

/**
 * GET /api/connections/search?q= (see above). Fewer than two characters
 * find nothing. With `&exact=1` the answer is the account that holds what
 * was typed as a handle, if anyone does, and nothing for what isn't a
 * handle: the page asks for it beside the search and shows it first, as
 * soon as it comes (the user, 2026-12-09: "it should show accounts
 * faster"). A lookup by handle is one profile; a search, a page of them.
 */
export function handleConnectionsSearch(
  request: Request,
  deps: ConnectionsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "search", async () => {
    const asked = new URL(request.url).searchParams;
    const typed = (asked.get("q") ?? "").trim().replace(/^@/, "");
    if (typed.length > SEARCH_MAX)
      return errorResponse(400, "bad_request", "That is too long for a handle");
    let accounts: ConnectionsSearchPayload["accounts"] | null = [];
    if (asked.get("exact") === "1") {
      const handleText = typed.length < 2 ? null : deps.normalizeHandle(typed);
      if (handleText !== null)
        accounts = await accountHolding(deps, handleText);
    } else if (typed.length >= 2) accounts = await deps.search(typed);
    if (accounts === null)
      return errorResponse(
        503,
        "x_unavailable",
        "X accounts can't be searched right now. Type the whole handle instead."
      );
    const body: ConnectionsSearchPayload = {
      // Written out: an account's id, and whatever else a lookup holds,
      // stay on the server.
      accounts: accounts.map((account) => ({
        handle: account.handle,
        name: account.name,
        avatarUrl: account.avatarUrl,
        followers: account.followers,
      })),
    };
    return Response.json(body, { headers: PRIVATE });
  });
}

/** POST /api/connections/invites (see above). */
export function handleInvite(
  request: Request,
  deps: ConnectionsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "invite", async (member) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = inviteSchema.safeParse(requestBody.value);
    const handleText = parsed.success
      ? deps.normalizeHandle(parsed.data.handle)
      : null;
    if (handleText === null)
      return errorResponse(
        400,
        "bad_request",
        "X handles use 1 to 15 letters, numbers or underscores"
      );
    // Before the lookup: someone past the day's limit costs none.
    await deps.assertInvitesLeft(member.id);
    const found = await deps.lookUp(handleText);
    if (found.kind === "none")
      return errorResponse(
        404,
        "no_such_account",
        `There is no X account @${handleText}`
      );
    if (found.kind === "busy")
      return errorResponse(
        429,
        "x_busy",
        "X is busy right now. Try again in a moment."
      );
    if (found.kind === "unavailable")
      return errorResponse(
        503,
        "x_unavailable",
        "Couldn't reach X to check that handle. Please try again."
      );
    const { account } = found;
    const sent = await deps.sendInvite(
      { id: member.id, xUserId: member.xUserId },
      {
        id: account.id,
        handle: account.handle,
        name: account.name,
        avatarUrl: account.avatarUrl,
      }
    );
    // After the invite is stored, so it stands even if the mail fails.
    if (sent.mailTo) deps.mailInvitation(sent.mailTo);
    const body: InviteSentPayload = { handle: account.handle };
    return Response.json(body, { headers: PRIVATE });
  });
}

/** POST /api/connections/accept (see above). */
export function handleAccept(
  request: Request,
  deps: ConnectionsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "accept", async (member) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = acceptSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Name the invite to accept");
    const { otherMemberId } = await deps.acceptInvite(
      { id: member.id, xUserId: member.xUserId },
      parsed.data.requestId
    );
    // A first connection opens a token, for either of the two: not inside
    // the request, it can take minutes.
    deps.openTokens(member.id, otherMemberId);
    const body: InviteAcceptedPayload = { ok: true };
    return Response.json(body, { headers: PRIVATE });
  });
}
