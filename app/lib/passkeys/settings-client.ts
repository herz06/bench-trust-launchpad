/**
 * A member's sign-in passkey on the Settings page, from their own browser
 * (the routes and their bodies are in wire.ts; Bench's server checks every
 * answer). One passkey per member (decided 2026-11-28): a new one comes only
 * as a replacement, which starts at sign-in, after X (sign-in-steps.ts).
 *
 *   fetchPasskeyList()          the member's passkey (GET /api/passkeys)
 *   stopWaitingReplacement()    stops a new passkey that waits to replace
 *                               the member's, approved by their passkey
 *   approveEmailChange(email)   the passkey's approval of a new email
 *                               address, for app/lib/settings/client.ts
 *
 * Each change asks Bench for its options (a challenge that lasts 5 minutes),
 * has the device answer them, and sends the answer. While a replacement
 * waits, Bench stops it with any change the passkey approved here (the page
 * says so before the member confirms).
 *
 * Whatever goes wrong throws `PasskeySettingsError`, with the stage it came
 * in: Bench's refusal with its code and sentence, "request_failed" where
 * Bench gave no answer that can be read, or "device" where the passkey
 * prompt ended without an answer (the device's own error is its `cause`).
 *
 * The device, `fetch` and this browser's note are parameters, so tests pass
 * their own. No server-only code.
 */
import { z } from "zod";
import type { FetchLike } from "../trusted-sale/client";
import { approveChallenge, type PasskeyApproval } from "./browser";
import {
  base64url,
  challengeSchema,
  credentialIdSchema,
  fromBase64url,
  PASSKEY_ERROR_CODES,
  PASSKEY_ROUTES,
  transportSchema,
  type ApprovalOptionsJSON,
  type AssertionJSON,
  type AssertionOptionsJSON,
  type PasskeyErrorCode,
  type PasskeyList,
  type PasskeyOptionsRequest,
} from "./wire";

/** The device's passkey, as far as Settings uses it (browser.ts by default). */
export type PasskeySettingsDevice = {
  /** Signs `challenge` with the passkey `options` allow. */
  approve(
    options: ApprovalOptionsJSON,
    challenge: Uint8Array
  ): Promise<PasskeyApproval>;
};

/**
 * This browser's note of the sign-in passkeys it made or used (their
 * credential ids, nothing secret), so the page can say "on this device".
 * Without it everything still works; the page just can't say so. Cleared
 * at sign-out (app/lib/session/member-notes.ts).
 */
export type PasskeyNote = {
  known(): string[];
  remember(credentialId: Uint8Array | string): void;
};

export type PasskeySettingsDeps = {
  fetch?: FetchLike;
  /** Default: this browser's WebAuthn (browser.ts). */
  device?: PasskeySettingsDevice;
  /** Default: this browser's localStorage. */
  note?: PasskeyNote;
};

/**
 * Where it failed: reading the passkey, Bench's options, the device's
 * prompt, or sending the answer.
 */
export type PasskeySettingsStage = "read" | "options" | "approve" | "send";

/** A change or a read that didn't go through (see the module's comment). */
export class PasskeySettingsError extends Error {
  constructor(
    readonly code: PasskeyErrorCode | "request_failed" | "device",
    message: string,
    readonly status: number,
    readonly stage: PasskeySettingsStage,
    /** For "device": what the prompt threw (browser.ts words it). */
    readonly cause?: unknown
  ) {
    super(message);
    this.name = "PasskeySettingsError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const browserDevice: PasskeySettingsDevice = {
  approve: approveChallenge,
};

const NOTE_KEY = "bench-sign-in-passkeys";
/** The most credential ids the note keeps: the newest ones. */
const NOTE_LIMIT = 16;
const isCredentialId = (value: unknown): value is string =>
  credentialIdSchema.safeParse(value).success;

/** The note in this browser's localStorage. A browser without storage simply knows none. */
export const browserPasskeyNote: PasskeyNote = {
  known() {
    try {
      const parsed: unknown = JSON.parse(
        window.localStorage.getItem(NOTE_KEY) ?? "[]"
      );
      return Array.isArray(parsed) ? parsed.filter(isCredentialId) : [];
    } catch {
      return [];
    }
  },
  remember(credentialId) {
    try {
      const id =
        typeof credentialId === "string"
          ? credentialId
          : base64url(credentialId);
      if (!isCredentialId(id)) return;
      const entries = browserPasskeyNote
        .known()
        .filter((entry) => entry !== id);
      entries.push(id);
      window.localStorage.setItem(
        NOTE_KEY,
        JSON.stringify(entries.slice(-NOTE_LIMIT))
      );
    } catch {
      // Storage blocked: the page just can't say which passkey is here.
    }
  },
};

// ---------------------------------------------------------------- what Bench answers

const moment = z
  .string()
  .max(40)
  .refine((text) => Number.isFinite(Date.parse(text)), "must be a time");
const publicKeyHex = z
  .string()
  .regex(/^0[23][0-9a-f]{64}$/, "must be a compressed P-256 public key");

const summarySchema = z.object({
  id: z.string().min(1).max(64),
  credentialId: credentialIdSchema,
  publicKey: publicKeyHex,
  state: z.enum(["active", "pending"]),
  createdAt: moment,
  lastUsedAt: moment.nullable(),
  activatesAt: moment.nullable(),
});

/** A member's passkey: these fields, and nothing else an answer holds. */
const listSchema = z.object({
  passkeys: z.array(summarySchema).max(16),
  replacement: z
    .object({ requestedAt: moment, activatesAt: moment })
    .nullable(),
});

const descriptorSchema = z.object({
  id: credentialIdSchema,
  transports: z.array(transportSchema).max(7).optional(),
});
const rpIdSchema = z.string().min(1).max(253);
const timeoutSchema = z.number().int().positive().max(600_000);
const approvalOptionsSchema = z.object({
  rpId: rpIdSchema,
  allowCredentials: z.array(descriptorSchema).max(16),
  timeoutMs: timeoutSchema,
});
const assertionOptionsSchema = approvalOptionsSchema.extend({
  challenge: challengeSchema,
});
const assertOptionsSchema = z.object({
  purpose: z.enum(["stop", "email"]),
  options: assertionOptionsSchema,
});

const KNOWN_CODES: ReadonlySet<string> = new Set(PASSKEY_ERROR_CODES);

/** One request: what Bench answers, read by `schema`, or the refusal it gave, failing at `at`. */
async function ask<T>(
  deps: PasskeySettingsDeps,
  at: "read" | "options" | "send",
  path: string,
  schema: z.ZodType<T>,
  body?: unknown
): Promise<T> {
  let response;
  try {
    response = await (deps.fetch ?? defaultFetch)(
      path,
      body === undefined
        ? { method: "GET", cache: "no-store" }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            cache: "no-store",
          }
    );
  } catch {
    throw new PasskeySettingsError(
      "request_failed",
      "Bench didn't answer. Check your connection and try again.",
      0,
      at
    );
  }
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (json as { error?: { code?: unknown; message?: unknown } })
      ?.error;
    const code =
      typeof error?.code === "string" && KNOWN_CODES.has(error.code)
        ? (error.code as PasskeyErrorCode)
        : "request_failed";
    const message =
      typeof error?.message === "string" &&
      error.message !== "" &&
      error.message.length <= 500
        ? error.message
        : `Bench answered ${response.status}`;
    throw new PasskeySettingsError(code, message, response.status, at);
  }
  const read = schema.safeParse(json);
  if (!read.success)
    throw new PasskeySettingsError(
      "request_failed",
      "Bench's answer can't be read",
      response.status,
      at
    );
  return read.data;
}

/** Bench's options for a change the member's passkey approves. */
async function assertionOptions(
  deps: PasskeySettingsDeps,
  request: PasskeyOptionsRequest
): Promise<AssertionOptionsJSON> {
  const answer = await ask(
    deps,
    "options",
    PASSKEY_ROUTES.options,
    assertOptionsSchema,
    request
  );
  // Options for another change than the one asked for are no options.
  if (answer.purpose !== request.purpose)
    throw new PasskeySettingsError(
      "request_failed",
      "Bench's answer can't be read",
      200,
      "options"
    );
  return answer.options;
}

/** The device's prompt: its failure is the "device" stage's, with what it threw. */
async function atDevice<T>(
  stage: "approve",
  prompt: () => Promise<T>
): Promise<T> {
  try {
    return await prompt();
  } catch (cause) {
    throw new PasskeySettingsError(
      "device",
      "The passkey prompt ended without an answer",
      0,
      stage,
      cause
    );
  }
}

/** The member's passkey's answer to `options`, noted as used in this browser. */
async function approveWith(
  deps: PasskeySettingsDeps,
  options: AssertionOptionsJSON
): Promise<PasskeyApproval> {
  const device = deps.device ?? browserDevice;
  const approved = await atDevice("approve", () =>
    device.approve(options, fromBase64url(options.challenge))
  );
  (deps.note ?? browserPasskeyNote).remember(approved.credentialId);
  return approved;
}

// ---------------------------------------------------------------- the reads and changes

/** The signed-in member's passkey, and one that waits to replace it after it. */
export async function fetchPasskeyList(
  deps: PasskeySettingsDeps = {}
): Promise<PasskeyList> {
  return ask(deps, "read", PASSKEY_ROUTES.list, listSchema);
}

/**
 * Bench's challenge for a stop, asked for ahead (`stopWaitingReplacement`'s
 * `prepared`): the press then opens the prompt at once, while the browser
 * still counts it as the member's own tap (Safari wants that for a passkey).
 * It lasts 5 minutes and works once.
 */
export function stopOptionsAhead(
  deps: PasskeySettingsDeps = {}
): Promise<AssertionOptionsJSON> {
  return assertionOptions(deps, { purpose: "stop" });
}

/**
 * Stops a new passkey that waits to replace the member's passkey, approved
 * by that passkey: over `prepared` (`stopOptionsAhead`), or a challenge
 * asked for now.
 */
export async function stopWaitingReplacement(
  deps: PasskeySettingsDeps = {},
  prepared: AssertionOptionsJSON | null = null
): Promise<PasskeyList> {
  const options =
    prepared ?? (await assertionOptions(deps, { purpose: "stop" }));
  const approved = await approveWith(deps, options);
  return ask(deps, "send", PASSKEY_ROUTES.stopFromSettings, listSchema, {
    approval: approved.assertion,
  });
}

/**
 * The member's passkey's approval of changing the email address to `email`:
 * what the email change's first request carries (app/lib/settings/client.ts:
 * startEmailChange). Bench binds it to that address.
 */
export async function approveEmailChange(
  email: string,
  deps: PasskeySettingsDeps = {}
): Promise<AssertionJSON> {
  const options = await assertionOptions(deps, { purpose: "email", email });
  return (await approveWith(deps, options)).assertion;
}
