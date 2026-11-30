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
 *   POST /api/settings/email/on-file  {}: mail a code to the address on
 *                                     file Bench never proved (since
 *                                     2026-11-30), to confirm it as it is
 *   POST /api/settings/email/undo     { member, token }: change a confirmed
 *                                     change back, with the link mailed to
 *                                     the address it replaced (signed out
 *                                     too)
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
 * - **Before a new address is confirmed, the address it replaces is told**
 *   (mailer.ts: emailChangedMail), proven or not (the follow-up round's
 *   F-R-H-08-V1), with the link that changes it back for 7 days only where
 *   Bench proved it (the verification round's R-H-08-V1), and the change
 *   stands only once that mail went out (05-2): one that didn't changes
 *   nothing, the code still works, and the answer is `notice_unavailable`
 *   (account-settings.ts: confirmEmailChange). Once a change is undone, the
 *   address it had put there is told (`emailChangedBackMail`), after the
 *   undo; one that didn't go out changes nothing there.
 * - **The undo is no member's session:** whoever holds the link's token,
 *   mailed to the replaced address alone, may use it, once, within its
 *   days; it is limited per browser (`allowUndo`), and its body is read
 *   with the usual cap.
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

/** A confirmed change's undo link, as the replaced address's mail carries it (account-settings.ts: EmailUndo). */
export type EmailUndoLink = { member: string; token: string; until: Date };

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
  /**
   * Confirms the change, after telling the address it replaces with
   * `tellReplaced` (account-settings.ts: confirmEmailChange): the change
   * stands only once that mail went out. Answers the address replaced,
   * proven or not, null if none, and the undo link its mail carried (only
   * for a proven one).
   */
  confirmEmailChange(
    memberId: string,
    code: string,
    tellReplaced: (to: string, undo: EmailUndoLink | null) => Promise<boolean>
  ): Promise<{ previousEmail: string | null; undo: EmailUndoLink | null }>;
  cancelEmailChange(memberId: string): Promise<void>;
  /** A code to the address on file Bench never proved (account-settings.ts: startConfirmOnFile). */
  confirmOnFile(memberId: string): Promise<void>;
  /**
   * Mails the address that was replaced that the account's address was
   * changed, with the undo link where there is one. Whether the mail went
   * out. Never throws.
   */
  mailEmailChanged(to: string, undo: EmailUndoLink | null): Promise<boolean>;
  /** The undo of a change, by the link's member and token (account-settings.ts: undoEmailChange). */
  undoEmailChange(
    member: string,
    token: string
  ): Promise<{ replaced: string | null }>;
  /** Mails the address an undone change had put there that it was changed back. Never throws. */
  mailEmailChangedBack(to: string): Promise<boolean>;
  /** Whether this browser may use an undo link once more now (per client address). Asking counts. */
  allowUndo(request: Request): boolean;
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
// The undo link's two parts, as its page reads them from the link.
const undoSchema = z.strictObject({
  member: z.uuid(),
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/** A member's settings, as the routes send them: these fields, and nothing else that came with them. */
function settingsOf(settings: AccountSettings): AccountSettings {
  return {
    benchHandle: settings.benchHandle,
    name: settings.name,
    email: settings.email,
    emailProven: settings.emailProven,
    emailOnFile: settings.emailOnFile,
    emailOnFileMasked: settings.emailOnFileMasked,
    emailNewUntil: settings.emailNewUntil,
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
    // The address it replaces is told before the change is made, and the
    // change stands only once that mail went out (the follow-up round's
    // 05-2): `notice_unavailable` otherwise.
    await deps.confirmEmailChange(memberId, code, (to, undo) =>
      deps.mailEmailChanged(to, undo)
    );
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

/** POST /api/settings/email/on-file (see above): counted as asking for a code. */
export function handleConfirmEmailOnFile(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "email", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = cancelSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Send an empty object");
    await deps.confirmOnFile(memberId);
    return settingsResponse(deps, memberId);
  });
}

/**
 * POST /api/settings/email/undo (see above): no session asked, only the
 * link's member and token. Answers `{ undone: true }`; the member's sessions
 * have ended, so no settings follow.
 */
export async function handleUndoEmailChange(
  request: Request,
  deps: SettingsHandlerDependencies
): Promise<Response> {
  try {
    if (!deps.sameOrigin(request))
      return errorResponse(
        403,
        "forbidden",
        "Send settings requests from Bench's own page"
      );
    if (!deps.allowUndo(request))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again later."
      );
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = undoSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(
        410,
        "undo_expired",
        "This link doesn't change anything any more. Sign in to Bench and look at your settings."
      );
    const { replaced } = await deps.undoEmailChange(
      parsed.data.member,
      parsed.data.token
    );
    // Undone: the address it had put there is told, whatever becomes of that mail.
    if (replaced !== null) {
      let sent = false;
      try {
        sent = (await deps.mailEmailChangedBack(replaced)) === true;
      } catch {
        // A mailer never throws (mailer.ts). One that did sent nothing.
      }
      if (!sent) console.error("[settings] notice not sent");
    }
    return Response.json({ undone: true }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof SettingsError) {
      console.error(`[settings] undo refused: ${error.code}`);
      return errorResponse(error.status, error.code, error.message);
    }
    console.error("[settings] undo failed");
    return errorResponse(
      503,
      "unavailable",
      "Your settings aren't available right now. Please try again."
    );
  }
}
