import "server-only";
import type { Address } from "@solana/kit";
import { z } from "zod";
import { ALL_CLOSES_PAUSED_CODE } from "../close-sale/paused";
import type {
  AnnouncedPayload,
  ClosingSoonErrorCode,
  ClosingSoonErrorPayload,
  ClosingSoonPayload,
} from "../closing-soon/types";
import { endSeconds, type Press } from "./closing-soon";
import { bodyTooLarge, readJsonBody } from "./read-body";

/**
 * My Token's "closing soon" routes (the route files pass the real
 * dependencies; tests pass their own; docs/creator-withdrawal-model.md,
 * Closing the trusted sale, rule 7):
 *
 *   GET  /api/my-token/closing-soon              the owner's own signal
 *   POST /api/my-token/closing-soon/announce {}  the owner tells their connections
 *
 * - **The owner's own only.** Whose signal it is comes from the session and
 *   from nothing a browser sends: a press names nothing (`{}`), and their
 *   token is found from their own wallet on the chain.
 * - **Who asks:** the signed-in member (`signed_out`), within their limit
 *   (`rate_limited`), in the network (`not_in_network`: only network members
 *   have a token), in that order: the limit before the network's database
 *   read, and a body is read last, with a cap (read-body.ts; the second
 *   review's H-14). A press also needs Bench's own origin
 *   (`forbidden`, before the session is read), and a member who has
 *   finished signing up and accepted the terms as they stand now
 *   (`not_set_up`), as publishing does (profile-handlers.ts).
 * - **A press needs an open sale and open launches,** as the chain says
 *   now: the token exists (`no_token`), its sale is open, or open again
 *   because a close lapsed (`sale_not_open` for a sale that is closed or a
 *   token that is live), and Bench has opened launches (`launches_not_open`:
 *   before that nobody can close, so "closing soon" would mislead). For the
 *   same reason no press is taken while Bench has paused closing for
 *   everyone (`all_closes_paused`; close-sale/paused.ts), asked before the
 *   chain is read; a signal that shows already runs its 3 days. The read
 *   says whether closing is paused, which is how My Token knows.
 * - **Then the press** (closing-soon.ts), which starts a signal unless one
 *   of the owner's is active (`already_active`, with when it ends). Its
 *   mails go to the owner's connections with a confirmed address, once the
 *   answer is out (`mail`): the press stands whatever becomes of them. The
 *   addresses are read before the press, so a press that couldn't read them
 *   starts nothing. `{ until, mailed }`: until when the signal shows, in Unix
 *   seconds, and how many mails go out.
 * - Every answer is `private, no-store`.
 *
 * Errors answer `{ error: { code, message } }`. Logs are fixed lines: never
 * a member, a wallet, an address or an error's own text.
 */

/** The member who asks, as these routes need them. */
export type ClosingSoonMember = {
  id: string;
  xUserId: string;
  /** Whether they finished signing up and accepted the terms as they stand now. */
  setUp: boolean;
};

/** Where the sale of a wallet's token stands, as the chain says now. */
export type OwnSaleState =
  /** The wallet owns no token yet: it opens with the first connection. */
  | { kind: "none" }
  /** Open, or open again after a close lapsed. `launchesOpen`: whether Bench has opened launches. */
  | { kind: "open"; launchesOpen: boolean }
  /** Closed: the launch is on its way. */
  | { kind: "closed" }
  | { kind: "live" };

export type ClosingSoonAction = "read" | "announce";

export type ClosingSoonHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  /** The signed-in member; null if nobody is signed in. */
  member(): Promise<ClosingSoonMember | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Whether this member may ask this once more now (their rate limit). Asking counts. */
  allow(memberId: string, what: ClosingSoonAction): boolean;
  /** The member's own wallet (wallets.ts); null if they have none. */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Where the sale of the token `wallet` owns stands. Rejects if the chain can't be read. */
  saleOf(wallet: Address): Promise<OwnSaleState>;
  /** The member's press at `now` (closing-soon.ts: pressClosingSoon). */
  press(memberId: string, now: Date): Promise<Press>;
  /** Until when the member's signal shows, if one is active at `now` (closing-soon.ts). */
  until(memberId: string, now: Date): Promise<Date | null>;
  /** The confirmed addresses of the member's connections (closing-soon.ts). */
  recipients(memberId: string): Promise<string[]>;
  /**
   * Mails each address that a connection is closing soon, once the answer
   * is out, if `stillOpen()` says the sale is open still when the mails
   * are about to go (the verification round's N-27: the press read the sale
   * once, from one node). Never throws, and nothing waits for it.
   */
  mail(addresses: readonly string[], stillOpen: () => Promise<boolean>): void;
  /** The server's clock, in milliseconds. */
  now(): number;
  /** Whether Bench has paused closing for everyone (env.ts: CLOSES_PAUSED). */
  closesPaused(): boolean;
};

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: ClosingSoonErrorCode,
  message: string,
  until?: number
) {
  const body: ClosingSoonErrorPayload = {
    error: { code, message, ...(until === undefined ? {} : { until }) },
  };
  return Response.json(body, { status, headers: PRIVATE });
}

const signedOut = () => errorResponse(401, "signed_out", "Sign in first");
const notInNetwork = () =>
  errorResponse(
    403,
    "not_in_network",
    "Only network members have a token: you need an invitation first"
  );
const rateLimited = () =>
  errorResponse(429, "rate_limited", "Too many requests. Try again later.");
const noToken = () =>
  errorResponse(
    404,
    "no_token",
    "You have no token yet: it opens with your first connection"
  );

/** Nothing: whose signal it is, is the session's to say. */
const pressSchema = z.strictObject({});

/** GET /api/my-token/closing-soon (see above). */
export async function handleClosingSoon(
  deps: ClosingSoonHandlerDependencies
): Promise<Response> {
  try {
    const member = await deps.member();
    if (!member || !member.id) return signedOut();
    if (!deps.allow(member.id, "read")) return rateLimited();
    if (!(await deps.isNetworkMember({ xUserId: member.xUserId })))
      return notInNetwork();
    const until = await deps.until(member.id, new Date(deps.now()));
    const body: ClosingSoonPayload = {
      until: until ? endSeconds(until) : null,
      allClosesPaused: deps.closesPaused(),
    };
    return Response.json(body, { headers: PRIVATE });
  } catch {
    // The kind of failure only: an error's text can name what it failed on.
    console.error("[closing-soon] read failed");
    return errorResponse(
      503,
      "unavailable",
      "Your announcement can't be read right now"
    );
  }
}

/** POST /api/my-token/closing-soon/announce (see above). */
export async function handleAnnounceClosingSoon(
  request: Request,
  deps: ClosingSoonHandlerDependencies
): Promise<Response> {
  try {
    if (!deps.sameOrigin(request))
      return errorResponse(
        403,
        "forbidden",
        "Announce your close from Bench's own page"
      );
    const member = await deps.member();
    if (!member || !member.id) return signedOut();
    if (!member.setUp)
      return errorResponse(403, "not_set_up", "Finish signing up first");
    if (!deps.allow(member.id, "announce")) return rateLimited();
    if (!(await deps.isNetworkMember({ xUserId: member.xUserId })))
      return notInNetwork();
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    if (!pressSchema.safeParse(requestBody.value).success)
      return errorResponse(400, "bad_request", "Send an empty object");
    if (deps.closesPaused())
      return errorResponse(
        409,
        ALL_CLOSES_PAUSED_CODE,
        "Closing is paused right now, so a close can't be announced"
      );

    const wallet = await deps.memberWallet(member.id);
    if (!wallet) return noToken();
    const sale = await deps.saleOf(wallet);
    if (sale.kind === "none") return noToken();
    if (sale.kind === "closed")
      return errorResponse(
        409,
        "sale_not_open",
        "Your Trusted Sale is closed already: your token is launching"
      );
    if (sale.kind === "live")
      return errorResponse(409, "sale_not_open", "Your token is live already");
    if (!sale.launchesOpen)
      return errorResponse(
        409,
        "launches_not_open",
        "Bench hasn't opened launches yet, so no Trusted Sale can close"
      );

    const addresses = await deps.recipients(member.id);
    const press = await deps.press(member.id, new Date(deps.now()));
    if (!press.activated)
      return errorResponse(
        409,
        "already_active",
        "Your connections were told less than 3 days ago: you can announce it again once those 3 days are over",
        endSeconds(press.until)
      );
    // After the press is stored, so it stands whatever becomes of the mails.
    // The sale is read again just before they go: one closed meanwhile, or
    // that a node behind called open, mails nobody (N-27).
    if (addresses.length > 0)
      deps.mail(
        addresses,
        async () => (await deps.saleOf(wallet)).kind === "open"
      );
    const body: AnnouncedPayload = {
      until: endSeconds(press.until),
      mailed: addresses.length,
    };
    return Response.json(body, { headers: PRIVATE });
  } catch {
    // The kind of failure only: an error's text can name the RPC URL or a member.
    console.error("[closing-soon] announce failed");
    return errorResponse(
      503,
      "unavailable",
      "Your connections can't be told right now. Please try again."
    );
  }
}
