import "server-only";
import {
  verifyTurnkeyWebhookSignature,
  type TurnkeyWebhookVerificationKey,
} from "@turnkey/crypto";
import { readBodyText } from "./read-body";
import {
  TURNKEY_ALERT_PREFIX,
  whoOf,
  type TurnkeyMember,
} from "./turnkey-alerts";

/**
 * The go-live watcher of Bench's Turnkey organization (the verification
 * round's R-H-07 and N01-X1; docs/connections-and-approvals.md, Keeping
 * Bench's site from being taken over, the watcher). Whoever holds Bench's
 * parent key and a member's X login can open a session without Bench's
 * profile, make an API key, or export the wallet, in that member's
 * organization, and nothing of Bench's takes part. Turnkey tells of every
 * activity: a webhook endpoint of the parent organization receives the
 * activities of every sub-organization ("ACTIVITY_UPDATES"; Turnkey's
 * features/webhooks/overview.mdx and security/securing-your-integration.mdx,
 * read offline 2026-11-28). This reads each delivery and alerts
 * (turnkey-alerts.ts) on:
 *
 * - **an export** of a wallet, an account or a private key;
 * - **a new API key or user** (CREATE_API_KEYS, CREATE_USERS, ...);
 * - **a login without Bench's profile**: an OAUTH_LOGIN under another
 *   profile or none, and every other kind of login (STAMP_LOGIN, OTP, email,
 *   read-write sessions), which Bench never makes;
 * - **a new way in**: authenticators, OAuth providers, an email or phone,
 *   recovery, the root quorum, policies;
 * - **anything else Bench never does** in a member's organization, and, in
 *   the parent organization, anything but its sign-ins' OAuth exchange and
 *   its sign-ups' sub-organizations (the Auth Proxy switched on, a webhook
 *   deleted, a key made, a policy changed);
 * - **a member signing far more than Bench's pages do**
 *   (`SIGNING_FLOOD_COUNT` in `SIGNING_FLOOD_MS`): a loop that spends the
 *   organization's signing quota (N-01), named, so Bench knows whom to report.
 *
 * Done ones as such, refused ones as attempts (a copied session trying to
 * export is refused by Bench's profile, and still worth knowing). Bench's
 * own activities pass quietly: OAUTH_LOGIN under Bench's profile and
 * SIGN_TRANSACTION in members' organizations, OAUTH2_AUTHENTICATE and
 * CREATE_SUB_ORGANIZATION in the parent.
 *
 * What a delivery carries is the whole activity, results included: an X
 * identity token, a signed order secret (N-03), an export bundle. None of it
 * is kept or logged: only its type, status and organization are read, and,
 * for a login, the profile it named.
 *
 * Deliveries are best effort (Turnkey tries twice, then gives up), so the
 * watcher is no proof that nothing happened; the drift sweep reads what
 * stays (turnkey-drift-sweep.ts).
 *
 * Whose a delivery is: Turnkey signs every customer's deliveries with its
 * same keys, and the organization header isn't signed, so anyone could send
 * Bench a delivery of their own organization's. Only the signed body counts:
 * a `parentOrganizationId` in it must be Bench's, and an activity's
 * organization must be Bench's parent or a member's sub-organization Bench
 * knows. Anything else is a note, never an alert.
 */

/** A member signing this many times within SIGNING_FLOOD_MS is far past Bench's pages (a deposit signs twice). */
export const SIGNING_FLOOD_COUNT = 40;
export const SIGNING_FLOOD_MS = 10 * 60_000;

/** A delivery's body, at most: a whole activity, signed transactions included. */
export const WEBHOOK_MAX_BYTES = 512 * 1024;

/** How old a delivery's signed time may be (Turnkey's helper's replay window). */
export const WEBHOOK_MAX_AGE_MS = 5 * 60_000;

/** What a delivery's activity says, as far as the watcher reads it. */
export type WatchedActivity = {
  id: string;
  organizationId: string;
  type: string;
  status: string;
  /** The profile a login named; "" for none; undefined for an activity that isn't a login. */
  sessionProfileId?: string;
};

/** What the watcher makes of one activity. */
export type Finding =
  | { kind: "quiet" }
  /** A member's signature, counted for floods. */
  | { kind: "signature"; organizationId: string }
  | {
      kind: "alert";
      /** What happened, in a few words. */
      what: string;
      organizationId: string;
      /** In the parent organization, not a member's. */
      parent: boolean;
      /** Done, or refused (an attempt). */
      outcome: "done" | "refused";
      type: string;
    };

const DONE = "ACTIVITY_STATUS_COMPLETED";
const REFUSED = new Set(["ACTIVITY_STATUS_FAILED", "ACTIVITY_STATUS_REJECTED"]);

/** An activity type without its version: ACTIVITY_TYPE_CREATE_API_KEYS_V2 → CREATE_API_KEYS. */
export function activityKind(type: string): string {
  return type.replace(/^ACTIVITY_TYPE_/, "").replace(/_V\d+$/, "");
}

const EXPORTS = new Set([
  "EXPORT_WALLET",
  "EXPORT_WALLET_ACCOUNT",
  "EXPORT_PRIVATE_KEY",
]);
const NEW_KEYS = new Set([
  "CREATE_API_KEYS",
  "CREATE_API_ONLY_USERS",
  "CREATE_USERS",
]);
const LOGINS = new Set([
  "OAUTH_LOGIN",
  "STAMP_LOGIN",
  "OTP_LOGIN",
  "OTP_AUTH",
  "EMAIL_AUTH",
  "OAUTH",
  "CREATE_READ_WRITE_SESSION",
  "CREATE_READ_ONLY_SESSION",
]);
const NEW_WAYS_IN = new Set([
  "CREATE_AUTHENTICATORS",
  "CREATE_OAUTH_PROVIDERS",
  "CREATE_WALLET_AUTHENTICATORS",
  "UPDATE_ROOT_QUORUM",
  "UPDATE_USER",
  "UPDATE_USER_EMAIL",
  "UPDATE_USER_PHONE_NUMBER",
  "INIT_USER_EMAIL_RECOVERY",
  "RECOVER_USER",
  "INIT_OTP",
  "INIT_OTP_AUTH",
  "VERIFY_OTP",
  "CREATE_POLICY",
  "CREATE_POLICIES",
  "UPDATE_POLICY",
  "DELETE_POLICY",
  "DELETE_POLICIES",
  "CREATE_MFA_POLICY",
  "UPDATE_MFA_POLICY",
  "DELETE_MFA_POLICY",
  "IMPORT_WALLET",
  "IMPORT_PRIVATE_KEY",
]);
/** What Bench's own server does in the parent organization: sign-ins' X exchange, sign-ups' sub-organizations. */
const PARENT_QUIET = new Set([
  "OAUTH2_AUTHENTICATE",
  "CREATE_SUB_ORGANIZATION",
]);

/**
 * What the watcher makes of `activity` (see the top of this file):
 * `parentOrganizationId` Bench's parent organization, `sessionProfileId`
 * Bench's session profile.
 */
export function classifyActivity(
  activity: WatchedActivity,
  bench: { parentOrganizationId: string; sessionProfileId: string }
): Finding {
  const done = activity.status === DONE;
  if (!done && !REFUSED.has(activity.status)) return { kind: "quiet" };
  const kind = activityKind(activity.type);
  const parent = activity.organizationId === bench.parentOrganizationId;
  const alert = (what: string): Finding => ({
    kind: "alert",
    what,
    organizationId: activity.organizationId,
    parent,
    outcome: done ? "done" : "refused",
    type: kind,
  });
  if (parent)
    return PARENT_QUIET.has(kind)
      ? { kind: "quiet" }
      : alert("parent organization");
  if (kind === "SIGN_TRANSACTION")
    return done
      ? { kind: "signature", organizationId: activity.organizationId }
      : { kind: "quiet" };
  if (EXPORTS.has(kind)) return alert("an export");
  if (NEW_KEYS.has(kind)) return alert("a new API key or user");
  if (LOGINS.has(kind)) {
    if (
      kind === "OAUTH_LOGIN" &&
      bench.sessionProfileId &&
      activity.sessionProfileId === bench.sessionProfileId
    )
      return { kind: "quiet" };
    return alert("a login without Bench's profile");
  }
  if (NEW_WAYS_IN.has(kind)) return alert("a new way in");
  return alert("an activity Bench never makes");
}

/**
 * The activity in a delivery's body, as far as the watcher reads it, or
 * null where there is none. Turnkey's docs say an ACTIVITY_UPDATES
 * delivery "contains the full activity object" without its envelope's
 * shape, so this takes it at the top, under `activity`, or under `msg`.
 */
export function activityOfDelivery(body: unknown): WatchedActivity | null {
  const candidates: unknown[] = [];
  if (body && typeof body === "object") {
    const top = body as Record<string, unknown>;
    candidates.push(top.activity, top.msg);
    if (top.msg && typeof top.msg === "object")
      candidates.push((top.msg as Record<string, unknown>).activity);
    candidates.push(top);
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const activity = candidate as Record<string, unknown>;
    const { id, organizationId, type, status, intent } = activity;
    if (
      typeof id !== "string" ||
      typeof organizationId !== "string" ||
      typeof type !== "string" ||
      typeof status !== "string"
    )
      continue;
    return {
      id,
      organizationId,
      type,
      status,
      sessionProfileId: loginProfileOf(intent),
    };
  }
  return null;
}

/** The profile a login's intent names ("" for none), or undefined for an intent that isn't a login's. */
function loginProfileOf(intent: unknown): string | undefined {
  if (!intent || typeof intent !== "object") return undefined;
  for (const [name, value] of Object.entries(intent))
    if (/LoginIntent/i.test(name) && value && typeof value === "object") {
      const profile = (value as { sessionProfileId?: unknown })
        .sessionProfileId;
      return typeof profile === "string" ? profile : "";
    }
  return undefined;
}

/** Counts members' signatures in a sliding window, and says when one crosses the flood mark. */
export function createFloodCounter(
  count = SIGNING_FLOOD_COUNT,
  windowMs = SIGNING_FLOOD_MS,
  maxOrganizations = 50_000
) {
  const seen = new Map<string, number[]>();
  /** When a flood was last said for an organization: once a window. */
  const said = new Map<string, number>();
  return (organizationId: string, now: number): boolean => {
    const times = (seen.get(organizationId) ?? []).filter(
      (at) => now - at < windowMs && at <= now
    );
    times.push(now);
    seen.delete(organizationId);
    if (seen.size >= maxOrganizations) {
      const oldest = seen.keys().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    seen.set(organizationId, times.slice(-count));
    if (times.length < count) return false;
    const last = said.get(organizationId);
    if (last !== undefined && now - last < windowMs && last <= now)
      return false;
    said.set(organizationId, now);
    if (said.size > maxOrganizations) {
      const oldest = said.keys().next().value;
      if (oldest !== undefined) said.delete(oldest);
    }
    return true;
  };
}

/** The alert line for a finding: what, its type and outcome, and whose organization it was. */
export function watchAlertLine(
  finding: Extract<Finding, { kind: "alert" }>,
  member: TurnkeyMember
): string {
  const outcome = finding.outcome === "done" ? "done" : "refused, an attempt";
  if (finding.parent)
    return `${TURNKEY_ALERT_PREFIX} watcher: ${finding.what}: ${finding.type} (${outcome})`;
  return `${TURNKEY_ALERT_PREFIX} watcher: ${finding.what}: ${finding.type} (${outcome}); ${whoOf(member)}`;
}

/** The alert line for a member's flood of signatures. */
export function floodAlertLine(member: TurnkeyMember): string {
  return `${TURNKEY_ALERT_PREFIX} watcher: a signing flood: ${SIGNING_FLOOD_COUNT} signatures or more in ${SIGNING_FLOOD_MS / 60_000} minutes; ${whoOf(member)}`;
}

export type WebhookDependencies = {
  parentOrganizationId: string;
  sessionProfileId: string;
  /** Turnkey's webhook keys (its JWKS); `refresh` asks again, for a key the cache doesn't know. */
  verificationKeys(refresh: boolean): Promise<TurnkeyWebhookVerificationKey[]>;
  /** Which member a sub-organization is, by internal id; null for none Bench knows. */
  memberOf(subOrganizationId: string): Promise<string | null>;
  /** Runs `task` after the answer: Turnkey waits about 1.5 s for one. */
  later(task: () => Promise<void>): void;
  /** Where alerts go (turnkey-alerts.ts). */
  alert(line: string): void;
  /** Where the watcher's own notes go: deliveries it couldn't read. */
  note(line: string): void;
  now(): number;
  /** Signature flood counting (createFloodCounter). */
  flood(organizationId: string, now: number): boolean;
  /** Whether a delivery was seen already (by its event id): Turnkey may send one twice. */
  seen(eventId: string): boolean;
  /** Told of each delivery that verified: the runtime notes the process's first, so the endpoint is seen to work. */
  verified?(): void;
};

/**
 * POST /api/turnkey/activity: one of Turnkey's signed deliveries (see the
 * top of this file). The signature is checked over the body's exact bytes
 * before anything of it is read; a delivery that doesn't verify is 401 and
 * a note. The answer comes at once; looking the member up and writing the
 * alert come after it.
 */
export async function handleTurnkeyWebhook(
  request: Request,
  deps: WebhookDependencies
): Promise<Response> {
  const body = await readBodyText(request, WEBHOOK_MAX_BYTES);
  if (body.tooLarge) {
    deps.note("[turnkey-watch] a delivery over its size cap, not read");
    return new Response(null, { status: 413 });
  }
  const verify = async (refresh: boolean) =>
    verifyTurnkeyWebhookSignature({
      headers: request.headers,
      body: body.text,
      verificationKeys: await deps.verificationKeys(refresh),
      maxTimestampAgeMs: WEBHOOK_MAX_AGE_MS,
      nowMs: deps.now(),
    });
  let verified: Awaited<ReturnType<typeof verify>>;
  try {
    verified = await verify(false);
    if (!verified.ok && verified.reason === "missing_key")
      verified = await verify(true);
  } catch {
    // Turnkey's keys can't be read: Turnkey tries again on a 5xx.
    deps.note("[turnkey-watch] Turnkey's webhook keys can't be read");
    return new Response(null, { status: 503 });
  }
  if (!verified.ok) {
    deps.note(
      `[turnkey-watch] a delivery whose signature doesn't verify: ${verified.reason}`
    );
    return new Response(null, { status: 401 });
  }
  deps.verified?.();
  if (deps.seen(verified.eventId)) return new Response(null, { status: 200 });
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    parsed = undefined;
  }
  // A delivery of another parent organization's: not Bench's to read.
  const claimed =
    parsed && typeof parsed === "object"
      ? (parsed as { parentOrganizationId?: unknown }).parentOrganizationId
      : undefined;
  if (typeof claimed === "string" && claimed !== deps.parentOrganizationId) {
    deps.note("[turnkey-watch] a delivery of another organization's, not read");
    return new Response(null, { status: 200 });
  }
  const activity = activityOfDelivery(parsed);
  if (!activity) {
    // Not an activity's update (another event type), or a shape this doesn't know.
    const keys =
      parsed && typeof parsed === "object"
        ? Object.keys(parsed).slice(0, 8).join(", ")
        : typeof parsed;
    deps.note(
      `[turnkey-watch] a delivery without an activity it can read (${keys})`
    );
    return new Response(null, { status: 200 });
  }
  const finding = classifyActivity(activity, deps);
  if (finding.kind === "quiet") return new Response(null, { status: 200 });
  const now = deps.now();
  if (finding.kind === "signature" && !deps.flood(finding.organizationId, now))
    return new Response(null, { status: 200 });
  deps.later(async () => {
    const organizationId = finding.organizationId;
    if (organizationId === deps.parentOrganizationId) {
      if (finding.kind === "alert")
        deps.alert(
          watchAlertLine(finding, { memberId: null, subOrganizationId: null })
        );
      return;
    }
    let memberId: string | null;
    try {
      memberId = await deps.memberOf(organizationId);
    } catch {
      // The member can't be looked up now: the alert names the organization.
      deps.alert(
        finding.kind === "alert"
          ? watchAlertLine(finding, {
              memberId: null,
              subOrganizationId: organizationId,
            })
          : floodAlertLine({
              memberId: null,
              subOrganizationId: organizationId,
            })
      );
      return;
    }
    if (!memberId) {
      deps.note(
        `[turnkey-watch] an activity in an organization that is no member Bench knows: ${finding.kind === "alert" ? finding.type : "SIGN_TRANSACTION"}`
      );
      return;
    }
    const member = { memberId, subOrganizationId: organizationId };
    deps.alert(
      finding.kind === "alert"
        ? watchAlertLine(finding, member)
        : floodAlertLine(member)
    );
  });
  return new Response(null, { status: 200 });
}
