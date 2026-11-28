/**
 * What the browser and Bench's server send each other about sign-in
 * passkeys: the step after X, a lost passkey's replacement, the stop page and
 * the Settings list (docs/connections-and-approvals.md, Wallet authority).
 *
 * Shared by both sides, so nothing here is server-only. Bytes travel as
 * base64url without padding, as WebAuthn encodes them; public keys as the
 * 33-byte compressed P-256 key in lowercase hex, as pull keys are.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { z } from "zod";
import { base64url, fromBase64url } from "../pull-keys/encoding";

// ---------------------------------------------------------------- rules

/** At most this many passkeys a member can use, as on-chain (`pull_keys` holds 4). */
export const MAX_PASSKEYS = 4;

/** A new passkey made after losing every passkey works this long after the request. */
export const REPLACEMENT_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A passkey added in Settings signs in at once, but approves nothing for
 * this long after it was added: no pull key, no change of the passkeys or
 * the email, no stop (the second review's H-05, decided 2026-11-27). Six
 * days since 2026-11-28, a day less than `REPLACEMENT_DELAY_MS`: a passkey
 * added when a replacement is asked for still has a day to stop it.
 */
export const PASSKEY_HOLD_MS = 6 * 24 * 60 * 60 * 1000;

/** How long the step between X and the passkey lasts at most. */
export const SIGN_IN_STEP_MS = 10 * 60 * 1000;

/** How long a passkey prompt stays open in the browser. */
export const PASSKEY_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------- bytes on the wire

const base64urlText = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .regex(/^[A-Za-z0-9_-]+$/, "must be base64url without padding");

/** A credential id: 16 to 1023 bytes by the WebAuthn spec, so at most 1,364 characters. */
export const credentialIdSchema = base64urlText(1364);

/** A server-made challenge: 32 bytes. */
export const challengeSchema = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]+$/, "must be base64url without padding");

/** The browser's Turnkey session key (x-oauth.ts has the same rule for the server). */
export const sessionPublicKeySchema = z
  .string()
  .regex(/^0[23][0-9a-f]{64}$/, "must be a compressed P-256 public key");

export const transportSchema = z.enum([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);
export type PasskeyTransport = z.infer<typeof transportSchema>;

/** `navigator.credentials.get()`'s answer, as JSON. */
export const assertionSchema = z.object({
  credentialId: credentialIdSchema,
  authenticatorData: base64urlText(1400),
  clientDataJSON: base64urlText(2800),
  /** ES256 in ASN.1 DER, as WebAuthn returns it (at most 72 bytes). */
  signature: base64urlText(100),
});
export type AssertionJSON = z.infer<typeof assertionSchema>;

/** `navigator.credentials.create()`'s answer, as JSON. */
export const attestationSchema = z.object({
  credentialId: credentialIdSchema,
  clientDataJSON: base64urlText(2800),
  attestationObject: base64urlText(12000),
  transports: z.array(transportSchema).max(7),
});
export type AttestationJSON = z.infer<typeof attestationSchema>;

/**
 * A lost passkey's code from its mail: eight digits (the second review's
 * H-19). Wrong codes count per step, five a code, so whoever holds the X
 * account gets at most 15 guesses a day: eight digits keep that far from a
 * hit, where six would not. The sign-up's and Settings' codes stay six.
 */
export const RECOVERY_CODE_DIGITS = 8;
export const recoveryCodeSchema = z
  .string()
  .regex(new RegExp(`^[0-9]{${RECOVERY_CODE_DIGITS}}$`));

// ---------------------------------------------------------------- what the server asks the browser to do

export type CredentialDescriptorJSON = {
  id: string;
  transports?: PasskeyTransport[];
};

/** What `navigator.credentials.get()` needs. An empty `allowCredentials` lets the device offer every Bench passkey. */
export type AssertionOptionsJSON = {
  challenge: string;
  rpId: string;
  allowCredentials: CredentialDescriptorJSON[];
  timeoutMs: number;
};

/** What `navigator.credentials.create()` needs (ES256, discoverable, user verification required). */
export type CreationOptionsJSON = {
  challenge: string;
  rpId: string;
  rpName: string;
  /** `user.id` is random per passkey, so a second passkey on one device is a separate credential. */
  user: { id: string; name: string; displayName: string };
  excludeCredentials: CredentialDescriptorJSON[];
  timeoutMs: number;
};

/** A replacement that waits: the new passkey works from `activatesAt`, unless it is stopped. */
export type PendingReplacement = { requestedAt: string; activatesAt: string };

// ---------------------------------------------------------------- sign-in steps

/**
 * The step after X (POST /api/auth/x, and GET /api/auth/pending to resume it).
 * `expiresAt` is when the step runs out and the member signs in with X again.
 */
export type SignInStep =
  | {
      step: "passkey";
      /** The X handle, to greet the member on the step. */
      handle: string;
      options: AssertionOptionsJSON;
      /** A replacement that waits, so the member can stop it right here. */
      replacement: PendingReplacement | null;
      /** Where a recovery code would go (masked), or null when no email is confirmed. */
      recoveryEmail: string | null;
      expiresAt: string;
    }
  | {
      step: "create";
      handle: string;
      options: CreationOptionsJSON;
      expiresAt: string;
    }
  | {
      step: "recovery_code";
      handle: string;
      /** The masked address the code went to. */
      sentTo: string;
      /** When another code can be asked for. */
      resendAt: string;
      expiresAt: string;
    }
  | {
      step: "recovery_passkey";
      handle: string;
      options: CreationOptionsJSON;
      expiresAt: string;
    };

/** The end of a sign-in: Turnkey's session token for the browser to store (the Bench cookie is set too). */
export type SignedIn = {
  sessionJwt: string;
  expiresAt: string;
  /** A replacement that waits: shown after sign-in, with a way to stop it. */
  replacement: PendingReplacement | null;
};

/** The end of a lost-passkey request: no session; the new passkey works from `activatesAt`. */
export type ReplacementRequested = {
  step: "recovery_requested";
  activatesAt: string;
};

export const signInPasskeyRequestSchema = z.object({
  assertion: assertionSchema,
  publicKey: sessionPublicKeySchema,
});
export const signInCreateRequestSchema = z.object({
  attestation: attestationSchema,
  publicKey: sessionPublicKeySchema,
});
export const recoveryConfirmRequestSchema = z.object({
  code: recoveryCodeSchema,
});
export const recoveryPasskeyRequestSchema = z.object({
  attestation: attestationSchema,
});

// ---------------------------------------------------------------- the stop page (signed out)

export type StopOptions = { options: AssertionOptionsJSON };

/** `stopped` is the request that was stopped, or null when none was waiting. */
export type StopResult = { stopped: PendingReplacement | null };

export const stopRequestSchema = z.object({ assertion: assertionSchema });

// ---------------------------------------------------------------- Settings (signed in)

export type PasskeySummary = {
  id: string;
  credentialId: string;
  /** Compressed P-256 key (hex): what goes on-chain when the passkey becomes a pull key. */
  publicKey: string;
  state: "active" | "pending";
  createdAt: string;
  lastUsedAt: string | null;
  /** Only for the pending one. */
  activatesAt: string | null;
  /**
   * A passkey added in Settings, in its first 6 days: when it starts to
   * approve (it signs in already). null for one that approves now, and for
   * the pending one.
   */
  approvesFrom: string | null;
};

export type PasskeyList = {
  /** The usable passkeys, and a pending one after them. */
  passkeys: PasskeySummary[];
  replacement: PendingReplacement | null;
  canAdd: boolean;
  canRemove: boolean;
};

export const passkeyPurposeSchema = z.enum(["add", "remove", "stop", "email"]);
export type PasskeyPurpose = z.infer<typeof passkeyPurposeSchema>;

/**
 * POST /api/passkeys/options. `add` answers creation options (the approval
 * then signs `addApprovalChallenge`); the others answer assertion options.
 * `remove` names the passkey; `email` names the new address the approval is for.
 */
export const passkeyOptionsRequestSchema = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("add") }),
  z.object({ purpose: z.literal("remove"), passkeyId: z.uuid() }),
  z.object({ purpose: z.literal("stop") }),
  z.object({ purpose: z.literal("email"), email: z.string().min(3).max(254) }),
]);
export type PasskeyOptionsRequest = z.infer<typeof passkeyOptionsRequestSchema>;

/** The approval's options without a challenge: for an add, the browser computes it (`addApprovalChallenge`). */
export type ApprovalOptionsJSON = Omit<AssertionOptionsJSON, "challenge">;

export type PasskeyOptions =
  | {
      purpose: "add";
      creation: CreationOptionsJSON;
      /** Which passkeys may approve the add; null for a member without any. */
      approval: ApprovalOptionsJSON | null;
    }
  | {
      purpose: "remove" | "stop" | "email";
      options: AssertionOptionsJSON;
    };

export const addPasskeyRequestSchema = z.object({
  attestation: attestationSchema,
  /** A usable passkey's approval of exactly this new passkey; null only for a member without any. */
  approval: assertionSchema.nullable(),
});
export const removePasskeyRequestSchema = z.object({
  passkeyId: z.uuid(),
  approval: assertionSchema,
});
export const stopFromSettingsRequestSchema = z.object({
  approval: assertionSchema,
});

// ---------------------------------------------------------------- errors

export const PASSKEY_ERROR_CODES = [
  "bad_request",
  "forbidden",
  "not_configured",
  "signed_out",
  "rate_limited",
  /** The step after X ran out or is gone: sign in with X again. */
  "step_expired",
  /** The passkey isn't one of this member's usable passkeys, or didn't sign this. */
  "wrong_passkey",
  "too_many_tries",
  /** The answer from the passkey isn't one Bench accepts (origin, flags, key type, ...). */
  "passkey_refused",
  /** A first passkey, but the member already has (or had) one. */
  "has_passkey",
  "no_email",
  "code_wrong",
  "code_expired",
  "code_limit",
  "mail_unavailable",
  "limit_reached",
  "last_passkey",
  /** The last passkey that approves, while the member's others are in their first 6 days. */
  "last_approver",
  /** A passkey added in Settings, in its first 6 days: it signs in, but approves nothing yet. */
  "passkey_held",
  "not_found",
  /** Settings, for a member who never had a passkey: it is made at sign-in, after X. */
  "no_passkey",
  "wallet_mismatch",
  /** A member Bench barred (scripts/bar-member.ts): no sign-in. */
  "barred",
  "sign_in_failed",
] as const;
export type PasskeyErrorCode = (typeof PASSKEY_ERROR_CODES)[number];

/** Every error answer: the member reads `message`; the page decides by `code`. */
export type PasskeyErrorBody = {
  error: { code: PasskeyErrorCode; message: string };
};

// ---------------------------------------------------------------- routes

export const PASSKEY_ROUTES = {
  signInX: "/api/auth/x",
  pending: "/api/auth/pending",
  signInPasskey: "/api/auth/passkey",
  signInCreate: "/api/auth/passkey/create",
  recoveryCode: "/api/auth/recovery/code",
  recoveryConfirm: "/api/auth/recovery/confirm",
  recoveryPasskey: "/api/auth/recovery/passkey",
  stopOptions: "/api/passkey-stop/options",
  stop: "/api/passkey-stop",
  list: "/api/passkeys",
  options: "/api/passkeys/options",
  add: "/api/passkeys/add",
  remove: "/api/passkeys/remove",
  stopFromSettings: "/api/passkeys/stop",
} as const;

/** The signed-out page whose link the replacement mail carries. */
export const STOP_PAGE_PATH = "/passkey/stop";

// ---------------------------------------------------------------- conversions and challenges

/** An assertion's bytes as JSON. */
export function toAssertionJSON(parts: {
  credentialId: Uint8Array;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signatureDer: Uint8Array;
}): AssertionJSON {
  return {
    credentialId: base64url(parts.credentialId),
    authenticatorData: base64url(parts.authenticatorData),
    clientDataJSON: base64url(parts.clientDataJSON),
    signature: base64url(parts.signatureDer),
  };
}

/** An attestation's bytes as JSON. */
export function toAttestationJSON(parts: {
  credentialId: Uint8Array;
  clientDataJSON: Uint8Array;
  attestationObject: Uint8Array;
  transports: readonly string[];
}): AttestationJSON {
  return {
    credentialId: base64url(parts.credentialId),
    clientDataJSON: base64url(parts.clientDataJSON),
    attestationObject: base64url(parts.attestationObject),
    transports: parts.transports.filter(
      (transport): transport is PasskeyTransport =>
        transportSchema.safeParse(transport).success
    ),
  };
}

export { base64url, fromBase64url };

const ADD_APPROVAL_DOMAIN = "bench-passkey-add-v1";

/**
 * What a usable passkey signs to approve adding a new one: the add's own
 * challenge, the new credential's id and its key, hashed. So the approval
 * holds for exactly that new passkey and nothing else (both sides compute it).
 */
export function addApprovalChallenge(input: {
  creationChallenge: Uint8Array;
  credentialId: Uint8Array;
  publicKey: Uint8Array;
}): Uint8Array {
  const { creationChallenge, credentialId, publicKey } = input;
  if (creationChallenge.length !== 32)
    throw new Error("the add's challenge is 32 bytes");
  if (publicKey.length !== 33)
    throw new Error("a passkey's key is 33 bytes, compressed");
  if (credentialId.length < 1 || credentialId.length > 1023)
    throw new Error("a credential id is 1 to 1023 bytes");
  const idLength = Uint8Array.of(
    credentialId.length >> 8,
    credentialId.length & 0xff
  );
  return sha256(
    concatBytes(
      utf8ToBytes(ADD_APPROVAL_DOMAIN),
      creationChallenge,
      idLength,
      credentialId,
      publicKey
    )
  );
}
