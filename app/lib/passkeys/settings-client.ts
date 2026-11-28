/**
 * A member's sign-in passkeys on the Settings page, from their own browser
 * (the routes and their bodies are in wire.ts; Bench's server checks every
 * answer):
 *
 *   fetchPasskeyList()          the member's passkeys (GET /api/passkeys)
 *   addSignInPasskey()          a new passkey on this device, approved by a
 *                               current one (none for a member without any)
 *   removeSignInPasskey(id)     approved by any current passkey, the one
 *                               removed included; never the last
 *   stopWaitingReplacement()    stops a new passkey that waits to replace
 *                               the others, approved by a current passkey
 *   approveEmailChange(email)   a current passkey's approval of a new email
 *                               address, for app/lib/settings/client.ts
 *
 * Each change asks Bench for its options (a challenge that lasts 5 minutes),
 * has the device answer them, and sends the answer. Every change answers the
 * member's passkeys as they stand, so a page needs no second request. While
 * a replacement waits, Bench stops it with any change a passkey approved
 * here (the page says so before the member confirms).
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
import {
  approveChallenge,
  createPasskeyFromOptions,
  type CreatedPasskey,
  type PasskeyApproval,
} from "./browser";
import {
  addApprovalChallenge,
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
  type CreationOptionsJSON,
  type PasskeyErrorCode,
  type PasskeyList,
  type PasskeyOptionsRequest,
} from "./wire";

/** The device's passkeys, as far as Settings uses them (browser.ts by default). */
export type PasskeySettingsDevice = {
  create(options: CreationOptionsJSON): Promise<CreatedPasskey>;
  /** Signs `challenge` with one of the passkeys `options` allow. */
  approve(
    options: ApprovalOptionsJSON,
    challenge: Uint8Array
  ): Promise<PasskeyApproval>;
};

/**
 * This browser's note of the sign-in passkeys it made or used (their
 * credential ids, nothing secret), so the page can say "on this device".
 * Without it everything still works; the page just can't say so.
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
 * Where it failed: reading the list, Bench's options, the device's prompt
 * (making a passkey, or approving), or sending the answer.
 */
export type PasskeySettingsStage =
  "read" | "options" | "create" | "approve" | "send";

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
  create: createPasskeyFromOptions,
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
  approvesFrom: moment.nullable(),
});

/** A member's passkeys: these fields, and nothing else an answer holds. */
const listSchema = z.object({
  passkeys: z.array(summarySchema).max(16),
  replacement: z
    .object({ requestedAt: moment, activatesAt: moment })
    .nullable(),
  canAdd: z.boolean(),
  canRemove: z.boolean(),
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
const creationOptionsSchema = z.object({
  challenge: challengeSchema,
  rpId: rpIdSchema,
  rpName: z.string().min(1).max(64),
  user: z.object({
    // 1 to 64 bytes (WebAuthn's user handle).
    id: z
      .string()
      .min(2)
      .max(86)
      .regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().min(1).max(256),
    displayName: z.string().max(256),
  }),
  excludeCredentials: z.array(descriptorSchema).max(16),
  timeoutMs: timeoutSchema,
});
const addOptionsSchema = z.object({
  purpose: z.literal("add"),
  creation: creationOptionsSchema,
  approval: approvalOptionsSchema.nullable(),
});
const assertOptionsSchema = z.object({
  purpose: z.enum(["remove", "stop", "email"]),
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

/** Bench's options for an add: the new passkey's, and which passkeys may approve it. */
function addOptions(deps: PasskeySettingsDeps) {
  return ask(deps, "options", PASSKEY_ROUTES.options, addOptionsSchema, {
    purpose: "add",
  } satisfies PasskeyOptionsRequest);
}

/** Bench's options for a change a current passkey approves. */
async function assertionOptions(
  deps: PasskeySettingsDeps,
  request: Exclude<PasskeyOptionsRequest, { purpose: "add" }>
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
  stage: "create" | "approve",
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

/** A current passkey's answer to `options`, noted as used in this browser. */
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

/** The signed-in member's passkeys: the usable ones, and one that waits after them. */
export async function fetchPasskeyList(
  deps: PasskeySettingsDeps = {}
): Promise<PasskeyList> {
  return ask(deps, "read", PASSKEY_ROUTES.list, listSchema);
}

/**
 * A new passkey, made on this device. A current passkey approves exactly
 * that new one (wire.ts: addApprovalChallenge), so it takes two touches. A
 * member without any passkey makes their first at sign-in, not here: Bench
 * refuses it (`no_passkey`).
 */
export async function addSignInPasskey(
  deps: PasskeySettingsDeps = {}
): Promise<PasskeyList> {
  const { creation, approval: approvalOptions } = await addOptions(deps);
  const device = deps.device ?? browserDevice;
  const created = await atDevice("create", () => device.create(creation));
  let approved: PasskeyApproval | null = null;
  if (approvalOptions) {
    const challenge = addApprovalChallenge({
      creationChallenge: fromBase64url(creation.challenge),
      credentialId: created.credentialId,
      publicKey: created.publicKey,
    });
    approved = await atDevice("approve", () =>
      device.approve(approvalOptions, challenge)
    );
    // The new passkey can't approve itself: Bench would refuse it.
    if (base64url(approved.credentialId) === base64url(created.credentialId))
      throw new PasskeySettingsError(
        "wrong_passkey",
        "Approve with one of the passkeys you have, not the new one",
        0,
        "approve"
      );
  }
  const list = await ask(deps, "send", PASSKEY_ROUTES.add, listSchema, {
    attestation: created.attestation,
    approval: approved?.assertion ?? null,
  });
  const note = deps.note ?? browserPasskeyNote;
  note.remember(created.credentialId);
  if (approved) note.remember(approved.credentialId);
  return list;
}

/** Removes one of the member's passkeys, approved by any current one (that one included). Never the last. */
export async function removeSignInPasskey(
  passkeyId: string,
  deps: PasskeySettingsDeps = {}
): Promise<PasskeyList> {
  const options = await assertionOptions(deps, {
    purpose: "remove",
    passkeyId,
  });
  const approved = await approveWith(deps, options);
  return ask(deps, "send", PASSKEY_ROUTES.remove, listSchema, {
    passkeyId,
    approval: approved.assertion,
  });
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
 * Stops a new passkey that waits to replace the member's passkeys, approved
 * by a current one: over `prepared` (`stopOptionsAhead`), or a challenge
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
 * A current passkey's approval of changing the email address to `email`:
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
