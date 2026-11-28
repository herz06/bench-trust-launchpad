import "server-only";
import { z } from "zod";
import { bodyTooLarge, readJsonBody } from "./read-body";

/**
 * POST /api/profile/publish (the route file passes the real dependencies;
 * tests pass their own): the signed-in member publishes their own profile,
 * for good (docs/connections-and-approvals.md, section 1; the column and
 * its trigger: profile.ts).
 *
 * - **The page asks twice; the server just publishes.** Publishing can't
 *   be undone, so My Token's page asks the member twice before it sends
 *   this. The request names nothing (`{}`): whose profile it is comes from
 *   the session and from nothing a browser sends.
 * - **From Bench's own pages only:** a request without Bench's origin is
 *   refused before the session is read.
 * - **For a member who is set up and in the network:** who has finished
 *   signing up and accepted the terms as they stand now (`not_set_up`), as
 *   on the Connections page (connections-runtime.ts), and is a founder or
 *   has been invited (`not_in_network`). Only network members have a token
 *   whose owner a profile names.
 * - **A limit per member**, asked once the sign-up's check has passed and
 *   before the network's database read; the body last, with a cap
 *   (read-body.ts; the second review's H-14).
 * - **Once is final.** The time is set only where it is still empty, so a
 *   second publish changes nothing, and the answer is the same either way:
 *   `{ publishedAt }`, Unix seconds, when the profile was published, now or
 *   before.
 * - Every answer is `private, no-store`.
 *
 * Who sees a published profile is decided in visibility.ts, and the public
 * list of profiles (`GET /api/market/people`) is read again from the
 * database at most every 15 seconds (market-runtime.ts), so a publish shows
 * there within that, and within as long again where a browser or a CDN
 * kept the list's last answer (people-handlers.ts: 15 seconds). Nothing
 * here clears anything: a profile only ever turns public, so a list that
 * is read late is only late.
 *
 * Errors answer `{ error: { code, message } }`. A database that can't be
 * read answers 503, logged as one fixed line: never a member, an id or an
 * error's own text.
 */

/** The member who asks, as this route needs them. */
export type PublishMember = {
  id: string;
  xUserId: string;
  /** Whether they finished signing up and accepted the terms as they stand now. */
  setUp: boolean;
};

export type ProfileHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  /** The signed-in member; null if nobody is signed in. */
  member(): Promise<PublishMember | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Whether this member may ask once more now (their rate limit). Asking counts. */
  allow(memberId: string): boolean;
  /**
   * Publishes the member's profile if it is still private (profile.ts:
   * publishProfile): when it was published, now or before; null if there is
   * no such member.
   */
  publish(memberId: string): Promise<Date | null>;
};

/** What a publish answers. */
export type PublishedPayload = {
  /** Unix seconds: when the profile was published, now or before. */
  publishedAt: number;
};

export type ProfileErrorCode =
  | "forbidden"
  | "signed_out"
  | "not_set_up"
  | "not_in_network"
  | "rate_limited"
  | "bad_request"
  | "unavailable";

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: ProfileErrorCode,
  message: string
) {
  return Response.json(
    { error: { code, message } },
    { status, headers: PRIVATE }
  );
}

const signedOut = () => errorResponse(401, "signed_out", "Sign in first");

/** Nothing: whose profile it is, is the session's to say. */
const publishSchema = z.strictObject({});

/** POST /api/profile/publish (see above). */
export async function handlePublishProfile(
  request: Request,
  deps: ProfileHandlerDependencies
): Promise<Response> {
  try {
    if (!deps.sameOrigin(request))
      return errorResponse(
        403,
        "forbidden",
        "Publish your profile from Bench's own page"
      );
    const member = await deps.member();
    if (!member || !member.id) return signedOut();
    if (!member.setUp)
      return errorResponse(403, "not_set_up", "Finish signing up first");
    if (!deps.allow(member.id))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again later."
      );
    if (!(await deps.isNetworkMember({ xUserId: member.xUserId })))
      return errorResponse(
        403,
        "not_in_network",
        "Only network members have a token: you need an invitation first"
      );
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    if (!publishSchema.safeParse(requestBody.value).success)
      return errorResponse(400, "bad_request", "Send an empty object");
    const at = await deps.publish(member.id);
    // A session for a member the database doesn't have is nobody's.
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) return signedOut();
    const body: PublishedPayload = {
      publishedAt: Math.floor(at.getTime() / 1000),
    };
    return Response.json(body, { headers: PRIVATE });
  } catch {
    // The kind of failure only: an error's text can name what it failed on.
    console.error("[profile] publish failed");
    return errorResponse(
      503,
      "unavailable",
      "Your profile can't be published right now. Please try again."
    );
  }
}
