/**
 * What the watcher makes of one of Turnkey's activities: pure, with no
 * server-only code, so that Bench's site (app/lib/server/turnkey-watch.ts,
 * which says what is watched and why) and the watcher that runs apart from
 * it (deploy/watcher/worker.ts; docs/docs-index.md, step 26) classify a
 * delivery with the same code.
 */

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
/** What Bench's own server does in the parent organization: the two steps of sign-ins' X exchange, sign-ups' sub-organizations. */
const PARENT_QUIET = new Set([
  "INIT_OAUTH2_AUTHENTICATE",
  "OAUTH2_AUTHENTICATE",
  "CREATE_SUB_ORGANIZATION",
]);
/**
 * The X exchange's first version, which Turnkey ends on 2027-01-23 and Bench's
 * server no longer uses: whatever still does would stop working that day, or
 * isn't Bench's.
 */
const OLD_X_EXCHANGE = "ACTIVITY_TYPE_OAUTH2_AUTHENTICATE";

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
  if (parent) {
    if (activity.type === OLD_X_EXCHANGE)
      return alert("the old X exchange, which ends on 2027-01-23");
    return PARENT_QUIET.has(kind)
      ? { kind: "quiet" }
      : alert("parent organization");
  }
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
