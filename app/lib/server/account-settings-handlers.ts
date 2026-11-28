import "server-only";
import { z } from "zod";
import {
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
} from "../onboarding/rules";
import type {
  AccountSettings,
  SettingsErrorCode,
  SettingsErrorPayload,
} from "../settings/types";
import { assertionSchema, type AssertionJSON } from "../passkeys/wire";
import { SettingsError } from "./account-settings";
import { bodyTooLarge, readJsonBody } from "./read-body";

/**
 * A member's email address and display name on the Settings page: the five
 * routes (the route files pass the real dependencies; tests pass their
 * own):
 *
 *   GET  /api/settings                the member's settings
 *   POST /api/settings/name           { name }: save a new display name
 *   POST /api/settings/email          { email, approval }: mail a code
 *                                     to a new address, approved by a
 *                                     passkey of the member's
 *   POST /api/settings/email/confirm  { code }: confirm the new address
 *   POST /api/settings/email/cancel   {}: drop a change that is waiting
 *
 * - **Every one is the signed-in member's own.** Who that is comes from
 *   their session and from nothing a browser sends.
 * - **For a member who is set up:** who has finished signing up and
 *   accepted the terms as they stand (`not_set_up` otherwise). Being in the
 *   network is not asked for: anyone who signed up has an email address and
 *   a name.
 * - **The POSTs come from Bench's own pages:** a request without Bench's
 *   origin is refused before the session is read. The GET changes nothing,
 *   and a browser sends no origin with its own page's GET.
 * - **Each route has its own limit per member,** asked before anything of
 *   their settings is read or done. A request that is refused afterwards
 *   has counted.
 * - **What was typed is checked with the sign-up's own rules**
 *   (app/lib/onboarding/rules.ts), and passed on as those rules keep it.
 *   Text that can't be a code is refused as a bad request and never counted
 *   as a wrong guess.
 * - **Once a new address is confirmed, the address it replaced is told**
 *   (mailer.ts: emailChangedMail): after the change is committed, never
 *   before, and only where there was an address. A notice that didn't go
 *   out changes nothing: the answer is the same, and one fixed line notes
 *   it.
 * - **A POST that went through answers the member's settings as they stand
 *   now,** so the page needs no second request. Written out field by field:
 *   nothing else a dependency handed over can follow.
 * - Every answer is `private, no-store`.
 *
 * Errors answer `{ error: { code, message } }`, with `retryAfterSeconds`
 * where another code can't be asked for yet. Logs are fixed lines with a
 * route's name and a refusal's code: never an email address, a code, a
 * name, a member or an error's own text.
 */

export type SettingsAction = "state" | "name" | "email" | "confirm" | "cancel";

/** The member who asks, as these routes need them. */
export type SettingsMember = {
  id: string;
  /** Whether they finished signing up and accepted the terms as they stand. */
  setUp: boolean;
};

export type SettingsHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  /** The signed-in member; null if nobody is signed in. */
  member(): Promise<SettingsMember | null>;
  /** Whether this member may ask this once more now (their rate limit). */
  allow(memberId: string, what: SettingsAction): boolean;
  /** The member's settings (account-settings.ts: accountSettings); null if there is no such member. */
  settings(memberId: string): Promise<AccountSettings | null>;
  changeDisplayName(memberId: string, name: string): Promise<void>;
  startEmailChange(
    memberId: string,
    email: string,
    approval: AssertionJSON | null
  ): Promise<void>;
  /** Answers the address the new one replaced; null if the member had none. */
  confirmEmailChange(
    memberId: string,
    code: string
  ): Promise<{ previousEmail: string | null }>;
  cancelEmailChange(memberId: string): Promise<void>;
  /** Mails the address that was replaced that the account's address was changed. Whether the mail went out. Never throws. */
  mailEmailChanged(to: string): Promise<boolean>;
};

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: SettingsErrorCode,
  message: string,
  retryAfterSeconds?: number
) {
  const body: SettingsErrorPayload = {
    error:
      retryAfterSeconds === undefined
        ? { code, message }
        : { code, message, retryAfterSeconds },
  };
  return Response.json(body, { status, headers: PRIVATE });
}

const signedOut = () => errorResponse(401, "signed_out", "Sign in first");

// No lengths here: a field that is too long is that field's own refusal.
const nameSchema = z.strictObject({ name: z.string() });
const emailSchema = z.strictObject({
  email: z.string(),
  // A usable passkey's approval of exactly this address (passkeys/wire.ts);
  // a member who never had a passkey sends none.
  approval: assertionSchema.nullable().optional(),
});
const confirmSchema = z.strictObject({ code: z.string().max(64) });
// Nothing: whose change is dropped is the session's to say.
const cancelSchema = z.strictObject({});

/** A member's settings, as the routes send them: these fields, and nothing else that came with them. */
function settingsOf(settings: AccountSettings): AccountSettings {
  return {
    benchHandle: settings.benchHandle,
    name: settings.name,
    email: settings.email,
    pendingEmail: settings.pendingEmail,
    codeExpiresAt: settings.codeExpiresAt,
    resendAt: settings.resendAt,
  };
}

/** The answer of a route that went through: the member's settings as they stand now. */
async function settingsResponse(
  deps: SettingsHandlerDependencies,
  memberId: string
): Promise<Response> {
  const settings = await deps.settings(memberId);
  // A session for a member the database doesn't have is nobody's.
  if (!settings) return signedOut();
  return Response.json(settingsOf(settings), { headers: PRIVATE });
}

/**
 * Runs a route: who asks and whether they may, then `answer`. A refusal of
 * the settings themselves is answered as it is and noted by its code;
 * whatever else goes wrong is noted as one fixed line and answered 503.
 */
async function handle(
  request: Request,
  deps: SettingsHandlerDependencies,
  what: SettingsAction,
  answer: (memberId: string) => Promise<Response>
): Promise<Response> {
  try {
    if (what !== "state" && !deps.sameOrigin(request))
      return errorResponse(
        403,
        "forbidden",
        "Send settings requests from Bench's own page"
      );
    const member = await deps.member();
    if (!member || !member.id) return signedOut();
    if (!member.setUp)
      return errorResponse(403, "not_set_up", "Finish signing up first");
    if (!deps.allow(member.id, what))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again later."
      );
    return await answer(member.id);
  } catch (error) {
    if (error instanceof SettingsError) {
      console.error(`[settings] ${what} refused: ${error.code}`);
      return errorResponse(
        error.status,
        error.code,
        error.message,
        error.retryAfterSeconds
      );
    }
    console.error(`[settings] ${what} failed`);
    return errorResponse(
      503,
      "unavailable",
      "Your settings aren't available right now. Please try again."
    );
  }
}

/**
 * Tells the address that was replaced, once the change is committed. The
 * change stands whatever becomes of the notice: one that didn't go out is
 * noted as a fixed line without the address (the mailer has noted why).
 */
async function tellReplacedAddress(
  deps: SettingsHandlerDependencies,
  to: string
): Promise<void> {
  let sent = false;
  try {
    sent = (await deps.mailEmailChanged(to)) === true;
  } catch {
    // A mailer never throws (mailer.ts). One that did sent nothing.
  }
  if (!sent) console.error("[settings] notice not sent");
}

/** GET /api/settings (see above). */
export function handleAccountSettings(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "state", (memberId) =>
    settingsResponse(deps, memberId)
  );
}

/** POST /api/settings/name (see above). */
export function handleChangeDisplayName(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "name", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = nameSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Send a name");
    const name = displayNameOf(parsed.data.name);
    if (name === null)
      return errorResponse(400, "invalid_name", DISPLAY_NAME_RULE);
    await deps.changeDisplayName(memberId, name);
    return settingsResponse(deps, memberId);
  });
}

/** POST /api/settings/email (see above). */
export function handleStartEmailChange(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "email", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = emailSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Send an email address");
    const email = emailOf(parsed.data.email);
    if (email === null) return errorResponse(400, "invalid_email", EMAIL_RULE);
    await deps.startEmailChange(memberId, email, parsed.data.approval ?? null);
    return settingsResponse(deps, memberId);
  });
}

/** POST /api/settings/email/confirm (see above). */
export function handleConfirmEmailChange(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "confirm", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = confirmSchema.safeParse(requestBody.value);
    const code = parsed.success ? emailCodeOf(parsed.data.code) : null;
    // Not a wrong guess: nothing is counted for text that can't be a code.
    if (code === null)
      return errorResponse(
        400,
        "bad_request",
        "Enter the six-digit code from the mail"
      );
    const { previousEmail } = await deps.confirmEmailChange(memberId, code);
    // The change is committed: whatever follows, the notice comes first.
    if (previousEmail !== null) await tellReplacedAddress(deps, previousEmail);
    return settingsResponse(deps, memberId);
  });
}

/** POST /api/settings/email/cancel (see above). */
export function handleCancelEmailChange(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "cancel", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = cancelSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Send an empty object");
    await deps.cancelEmailChange(memberId);
    return settingsResponse(deps, memberId);
  });
}
