/**
 * What the browser and Bench's server send each other about sign-in
 * passkeys: the step after X, a lost passkey's replacement, the stop page and
 * Settings (docs/connections-and-approvals.md, Wallet authority). One passkey
 * per member (decided 2026-11-28): a new one, for a lost phone or a new
 * device, comes only as a replacement, after X and a code to the member's
 * address, and replaces the old one 7 days later.
 *
 * Shared by both sides, so nothing here is server-only. Bytes travel as
 * base64url without padding, as WebAuthn encodes them; public keys as the
 * 33-byte compressed P-256 key in lowercase hex, as pull keys are.
 */
import { z } from "zod";
import { base64url, fromBase64url } from "../pull-keys/encoding";

// ---------------------------------------------------------------- rules

/** A new passkey (a replacement) works this long after it was asked for, and then replaces the old one. */
export const REPLACEMENT_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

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
      /**
       * A member who hasn't finished signing up: the first passkey comes
       * with the sign-up's form, its fields filled in with what Bench holds
       * (since 2026-11-30, UI round 10). Null for a member who has finished
       * (a phase-1 member's first passkey): the passkey alone.
       */
      signUp: SignUpPrefill | null;
      /**
       * A member who has finished signing up (a phase-1 member) with no
       * address Bench proved: an email field beside the passkey's line, and
       * neither can be skipped (since 2026-11-30). The member types the
       * address, the passkey approves it, and once signed in they confirm
       * it with the code mailed to it. Nothing of an address on file is
       * sent: it may be a look-alike (T-02-1-V1).
       */
      emailToConfirm: boolean;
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
  /**
   * The passkey that signed in is a replacement that took over: an owner's
   * pull key may still be the old passkey, and the page looks
   * (app/lib/passkeys/pull-key-follow-up.ts).
   */
  replaced: boolean;
};

/** The end of a lost-passkey request: no session; the new passkey works from `activatesAt`. */
export type ReplacementRequested = {
  step: "recovery_requested";
  activatesAt: string;
};

/** Cloudflare Turnstile's answer, as its widget hands it to the page (at most 2,048 characters). */
export const botCheckTokenSchema = z.string().min(1).max(2048);

export const signInPasskeyRequestSchema = z.object({
  assertion: assertionSchema,
  publicKey: sessionPublicKeySchema,
});
/** What the sign-up's form starts with: the handle and the name Bench holds, or the X account's. */
export type SignUpPrefill = { benchHandle: string; name: string };

/**
 * The sign-up's form, sent with a first passkey (since 2026-11-30): the
 * terms' version the browser accepted before signing in, the Bench handle,
 * the display name and the email address. Bench's own rules check each
 * (app/lib/onboarding/rules.ts): these bounds only keep the body small.
 */
export const signUpRequestSchema = z.object({
  termsVersion: z.string().min(1).max(64),
  benchHandle: z.string().max(64),
  name: z.string().max(200),
  email: z.string().max(320),
});
export type SignUpRequest = z.infer<typeof signUpRequestSchema>;

export const signInCreateRequestSchema = z
  .object({
    attestation: attestationSchema,
    publicKey: sessionPublicKeySchema,
    /** A new member's sign-up form. */
    signUp: signUpRequestSchema.optional(),
    /** A phase-1 member's typed address (the step's `emailToConfirm`). */
    email: z.string().max(320).optional(),
  })
  .refine((body) => !(body.signUp && body.email !== undefined), {
    message: "Send the sign-up's form or an address, not both",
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
};

/** The member's passkey for their Settings page (GET /api/passkeys). */
export type PasskeyList = {
  /** The member's passkey (one, or none yet), and a waiting replacement after it. */
  passkeys: PasskeySummary[];
  replacement: PendingReplacement | null;
};

export const passkeyPurposeSchema = z.enum(["stop", "email"]);
export type PasskeyPurpose = z.infer<typeof passkeyPurposeSchema>;

/**
 * POST /api/passkeys/options: a challenge the member's passkey answers, for
 * a stop of a waiting replacement or for an email change (`email` names the
 * new address the approval is for).
 */
export const passkeyOptionsRequestSchema = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("stop") }),
  z.object({ purpose: z.literal("email"), email: z.string().min(3).max(254) }),
]);
export type PasskeyOptionsRequest = z.infer<typeof passkeyOptionsRequestSchema>;

/** The approval's options without a challenge. */
export type ApprovalOptionsJSON = Omit<AssertionOptionsJSON, "challenge">;

export type PasskeyOptions = {
  purpose: "stop" | "email";
  options: AssertionOptionsJSON;
};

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
  /** No proven address: none, or one Bench's own code didn't confirm (it is confirmed in Settings). */
  "no_email",
  /**
   * The address was confirmed less than 7 days ago and the member has a
   * passkey: it gets no lost-passkey code until then (the verification
   * round's R-H-08-V1).
   */
  "address_new",
  "code_wrong",
  "code_expired",
  "code_limit",
  "mail_unavailable",
  /** Settings, for a member who never had a passkey: it is made at sign-in, after X. */
  "no_passkey",
  /** X sign-in: the bot check (Cloudflare Turnstile) didn't pass. */
  "bot_check",
  "wallet_mismatch",
  /** A member Bench barred (scripts/bar-member.ts): no sign-in. */
  "barred",
  /**
   * The sign-up's form, sent with a first passkey, isn't one Bench takes (a
   * handle that is taken, an address with no mail server, new terms...):
   * the step stays, and so does the passkey just made.
   */
  "sign_up_refused",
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
