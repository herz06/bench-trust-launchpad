import "./test-env";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressDecoder,
  getAddressFromPublicKey,
  getBase64Decoder,
  signBytes,
  type Address,
} from "@solana/kit";
import {
  benchHandleOf,
  displayNameOf,
  emailCodeOf,
  emailOf,
} from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import type { OnboardingState } from "../onboarding/types";
import { propertyOptions } from "../property-testing";
import type { AccountSettings } from "../settings/types";
import {
  handleCancelEmailChange,
  handleConfirmEmailOnFile,
  handleChangeDisplayName,
  handleConfirmEmailChange,
  handleStartEmailChange,
  handleUndoEmailChange,
  type SettingsHandlerDependencies,
} from "./account-settings-handlers";
import { handleLogout } from "./auth-handlers";
import type { MessageSigner } from "./bench-payer";
import {
  handleClaimFeesPrepare,
  handleClaimFeesRelay,
  type ClaimFeesHandlerDependencies,
} from "./claim-fees-handlers";
import {
  handleCloseSalePrepare,
  handleCloseSaleRelay,
  type CloseSaleHandlerDependencies,
} from "./close-sale-handlers";
import type { CloseSaleDependencies } from "./close-sale-relay";
import {
  handleAnnounceClosingSoon,
  type ClosingSoonHandlerDependencies,
} from "./closing-soon-handlers";
import {
  handleAccept,
  handleInvite,
  type ConnectionsHandlerDependencies,
} from "./connections-handlers";
import { InviteError } from "./invites";
import {
  handleAcceptTerms,
  handleConfirmEmail,
  handleSignUpProfile,
  type OnboardingHandlerDependencies,
} from "./onboarding-handlers";
import {
  handlePublishProfile,
  type ProfileHandlerDependencies,
} from "./profile-handlers";
import {
  handlePasskeyOptions,
  handleRecoveryCode,
  handleRecoveryConfirm,
  handleRecoveryPasskey,
  handleSignInCreate,
  handleSignInPasskey,
  handleSignInX,
  handleStop,
  handleStopFromSettings,
  handleStopOptions,
  type PasskeyRouteDependencies,
} from "./passkey-handlers";
import {
  assertionSchema,
  passkeyOptionsRequestSchema,
  recoveryConfirmRequestSchema,
  recoveryPasskeyRequestSchema,
  signInCreateRequestSchema,
  signInPasskeyRequestSchema,
  stopFromSettingsRequestSchema,
  stopRequestSchema,
} from "../passkeys/wire";
import { handlePullRelay, type PullHandlerDependencies } from "./pull-handler";
import { sealPasskeyKey } from "./passkey-crypto";
import {
  handleKeyApprovalRequest,
  type KeyApprovalHandlerDependencies,
} from "./pull-key-approval";
import {
  handleRelayRequest as handlePullKeyRelay,
  type RelayHandlerDependencies,
} from "./relay-handler";
import { setupDlmmClaim as claimWorld } from "./test-dlmm-claim-fees";
import { setupDlmm as pullWorld } from "./test-dlmm-pull";
import { MEMBER } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  writeToken,
} from "./test-token-chain";
import { createMemoryTrustLevels } from "./trust-levels";
import type { DepositRequester } from "./trusted-sale-access";
import {
  handlePrepareRequest as handleTrustedSalePrepare,
  handleRelayRequest as handleTrustedSaleRelay,
  type TrustedSaleHandlerDependencies,
} from "./trusted-sale-handlers";
import type { TrustedSaleDependencies } from "./trusted-sale-relay";

/**
 * Every production POST route under app/api (app/api/dev is dev-only), fed
 * random bodies through its handler, with fakes for the session, the
 * database, the chain, the RPC and every key: random JSON, wrong types for
 * each field the route knows, huge strings, missing and extra fields, nested
 * junk, text that isn't JSON, and no body at all, under various content
 * types.
 *
 * The member asking is signed in, same-origin, has finished signing up,
 * accepted the terms and is in the network, so a body reaches the deepest
 * parsing a route does. For every body: the handler answers (it never
 * throws), never 5xx, and a body that isn't the route's documented one is a
 * 4xx with an error code. No key signs (Bench's payer, the approval key,
 * the X/Turnkey sign-in) and nothing is simulated or sent for such a body.
 * The pull-keys route runs as a production build does: without dev members.
 *
 * A body that is the route's documented one may go through: that is the
 * route's job (a valid deposit body is the one case where the approval key
 * signs, in prepare, as documented). Logout reads no body: any same-origin
 * POST signs out (auth-handlers.ts), which is asserted as such.
 */

const ORIGIN = "http://localhost:3002";
const ME = "11111111-1111-4111-8111-111111111111";
const OWNER_ID = "22222222-2222-4222-8222-222222222222";
const TIMEOUT_MS = 600_000;
const SOL = 1_000_000_000n;

// ---------------------------------------------------------------- what is sent

type Body =
  | { kind: "json"; value: unknown }
  | { kind: "text"; text: string }
  | { kind: "empty" };
type Sent = { body: Body; contentType: string | null };

function requestOf(path: string, sent: Sent): Request {
  const headers: Record<string, string> = { origin: ORIGIN };
  if (sent.contentType !== null) headers["content-type"] = sent.contentType;
  const text =
    sent.body.kind === "json"
      ? JSON.stringify(sent.body.value)
      : sent.body.kind === "text"
        ? sent.body.text
        : undefined;
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    ...(text === undefined ? {} : { body: text }),
  });
}

/** What the body is, as a handler's `request.json()` reads it; undefined where it can't. */
function parsedBody(sent: Sent): unknown {
  const text =
    sent.body.kind === "json"
      ? JSON.stringify(sent.body.value)
      : sent.body.kind === "text"
        ? sent.body.text
        : "";
  try {
    return JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
}

/** A short text for a case's report. */
function describeSent(sent: Sent): string {
  const text =
    sent.body.kind === "json"
      ? JSON.stringify(sent.body.value)
      : sent.body.kind === "text"
        ? JSON.stringify(sent.body.text)
        : "(no body)";
  const shown =
    text === undefined
      ? "undefined"
      : text.length > 300
        ? `${text.slice(0, 300)}… (${text.length} characters)`
        : text;
  return `${sent.contentType ?? "no content type"}: ${shown}`;
}

/** A huge string: 4 KB to 100 KB of one character, or of random ones. */
const huge = fc.oneof(
  fc
    .tuple(
      fc.integer({ min: 4_097, max: 100_000 }),
      fc.constantFrom("A", "a", "0", "1", "/", "+", "=", "é", "\u0000", " ")
    )
    .map(([length, character]) => character.repeat(length)),
  fc.string({ minLength: 4_097, maxLength: 9_000 })
);

/** A value of any JSON type, deep or flat. */
const anyJson = fc.oneof(
  fc.jsonValue({ maxDepth: 3 }),
  fc.jsonValue({ maxDepth: 12, depthSize: "large" })
);

/** A value of a type a field won't take, or of the right type but out of shape. */
const wrongValue = fc.oneof(
  fc.integer(),
  fc.double({ noNaN: false }),
  fc.boolean(),
  fc.constant(null),
  fc.array(fc.jsonValue({ maxDepth: 2 }), { maxLength: 5 }),
  fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue({ maxDepth: 2 }), {
    maxKeys: 4,
  }),
  fc.string({ maxLength: 80 }),
  fc.constantFrom("", " ", "null", "undefined", "0", "-1", "1e999", "NaN"),
  huge
);

/** Keys a body may carry besides the route's own, those that trick objects included. */
const extraKey = fc.oneof(
  fc.string({ maxLength: 12 }),
  fc.constantFrom(
    "__proto__",
    "constructor",
    "prototype",
    "toString",
    "hasOwnProperty",
    "memberId",
    "wallet",
    "owner",
    "transaction",
    "action"
  )
);

/** Text that isn't (one) JSON value, or JSON a route can't take. */
const notJson = fc.oneof(
  fc.string({ maxLength: 200 }),
  fc.constantFrom(
    "",
    " ",
    "{",
    "}",
    "[",
    "]",
    "null",
    "true",
    "0",
    "-0",
    "1e999",
    "NaN",
    "undefined",
    '{"a":',
    '{"transaction":}',
    '{"transaction": "x",}',
    "\u0000",
    "﻿{}",
    "{}{}",
    '"string"',
    "[{}]"
  ),
  fc
    .integer({ min: 1, max: 20_000 })
    .map((depth) => "[".repeat(depth) + "]".repeat(depth)),
  fc
    .integer({ min: 1, max: 20_000 })
    .map((depth) => '{"a":'.repeat(depth) + "1" + "}".repeat(depth)),
  huge
);

const contentType = fc.constantFrom(
  "application/json",
  "application/json; charset=utf-8",
  "text/plain",
  "application/x-www-form-urlencoded",
  "multipart/form-data; boundary=x",
  null
);

/**
 * Bodies for a route whose fields are `fields`: each field's arbitrary gives
 * values close to what the route takes, so that the bodies reach its
 * deeper checks.
 */
function bodies(
  fields: Record<string, fc.Arbitrary<unknown>>,
  /** Bodies of the route's own shape, to reach its checks past the schema. */
  shaped?: fc.Arbitrary<Record<string, unknown>>
): fc.Arbitrary<Sent> {
  const names = Object.keys(fields);
  const field = (name: string) =>
    fc.oneof(
      { weight: 3, arbitrary: fields[name] },
      { weight: 2, arbitrary: wrongValue }
    );
  const nearlyRight = names.length
    ? fc.record(
        Object.fromEntries(names.map((name) => [name, field(name)])) as Record<
          string,
          fc.Arbitrary<unknown>
        >,
        { requiredKeys: [] }
      )
    : fc.constant({});
  const withExtra = fc
    .tuple(
      nearlyRight,
      fc.array(fc.tuple(extraKey, anyJson), { minLength: 1, maxLength: 3 })
    )
    .map(([object, extra]) => {
      const out: Record<string, unknown> = { ...(object as object) };
      // As an own property, as JSON.parse would give it, "__proto__" included.
      for (const [key, value] of extra)
        Object.defineProperty(out, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      return out;
    });
  const json = fc.oneof(
    { weight: 2, arbitrary: anyJson },
    { weight: 4, arbitrary: nearlyRight },
    { weight: 2, arbitrary: withExtra },
    { weight: 1, arbitrary: fc.array(nearlyRight, { maxLength: 3 }) },
    ...(shaped ? [{ weight: 4, arbitrary: shaped }] : [])
  );
  return fc.record({
    body: fc.oneof(
      {
        weight: 6,
        arbitrary: json.map((value): Body => ({ kind: "json", value })),
      },
      {
        weight: 2,
        arbitrary: notJson.map((text): Body => ({ kind: "text", text })),
      },
      { weight: 1, arbitrary: fc.constant<Body>({ kind: "empty" }) }
    ),
    contentType,
  });
}

// ---------------------------------------------------------------- values close to the documented ones

const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const base58Text = (min: number, max: number) =>
  fc
    .array(fc.constantFrom(...base58), { minLength: min, maxLength: max })
    .map((characters) => characters.join(""));
const base64Of = (bytes: fc.Arbitrary<Uint8Array>) =>
  bytes.map((b) => getBase64Decoder().decode(b));

/**
 * Strings a relay's `transaction` field might hold: base64 of random bytes,
 * of bytes that start like a version 1 transaction (0x81, a signature
 * count), of nothing at all, and text that isn't base64.
 */
const transactionText = fc.oneof(
  base64Of(fc.uint8Array({ maxLength: 1_300 })),
  base64Of(
    fc
      .tuple(
        fc.constantFrom(0x80, 0x81, 0x82, 0x01, 0x00),
        fc.nat({ max: 4 }),
        fc.uint8Array({ maxLength: 400 })
      )
      .map(([version, signers, rest]) =>
        Uint8Array.from([version, signers, ...rest])
      )
  ),
  fc.string({ minLength: 1, maxLength: 100 }),
  fc.constantFrom("A", "AA==", "====", "gQA=", "gQAA", "gQEA", "not base64!")
);

const sixDigits = fc
  .array(fc.constantFrom(..."0123456789"), { minLength: 6, maxLength: 6 })
  .map((digits) => digits.join(""));
const codeText = fc.oneof(
  sixDigits,
  sixDigits.map((code) => ` ${code.slice(0, 3)} ${code.slice(3)} `),
  fc.string({ maxLength: 70 })
);
const handleText = fc.oneof(
  fc
    .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_"), {
      minLength: 1,
      maxLength: 20,
    })
    .map((characters) => characters.join("")),
  fc.string({ maxLength: 70 })
);
const emailText = fc.oneof(fc.emailAddress(), fc.string({ maxLength: 70 }));
const nameText = fc.oneof(
  fc.string({ minLength: 2, maxLength: 50 }),
  fc.string({ maxLength: 120 })
);

// ---------------------------------------------------------------- keys and counters

/** An Ed25519 key from a seed number. */
async function keyOf(seed: number) {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, seed);
  bytes[31] = 0x5e;
  const keys = await createKeyPairFromPrivateKeyBytes(bytes);
  return { keys, address: await getAddressFromPublicKey(keys.publicKey) };
}

/** A key that counts what it signs. */
function countingSigner(
  key: { keys: CryptoKeyPair; address: Address },
  count: { signed: number }
): MessageSigner {
  return {
    address: key.address,
    sign: (message) => {
      count.signed += 1;
      return signBytes(key.keys.privateKey, message);
    },
  };
}

/** What a body may not reach: any signature, any RPC call that sends or simulates. */
type Touches = { signed: number; sent: number; simulated: number };
const untouched = (): Touches => ({ signed: 0, sent: 0, simulated: 0 });

/** A refusal's JSON: `{ error: { code, message } }` with a string code. */
async function refusalCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as {
      error?: { code?: unknown; message?: unknown };
    };
    return typeof body?.error?.code === "string" &&
      typeof body.error.message === "string"
      ? body.error.code
      : null;
  } catch {
    return null;
  }
}

/**
 * The property every route shares: whatever `bodies` gives, the handler
 * answers; never 5xx; a body that isn't `documented` is a 4xx with an error
 * code, and leaves `touches` as it was. `allowedTouches` says what a
 * documented body may do.
 */
function holds(input: {
  sent: Sent;
  call: (request: Request) => Promise<Response>;
  path: string;
  touches: Touches;
  documented?: (body: unknown) => boolean;
  allowedTouches?: (body: unknown) => Partial<Touches>;
}): Promise<void> {
  return throughCounters({
    sent: input.sent,
    path: input.path,
    read: () => ({ ...input.touches }),
    handler: input.call,
    documented: input.documented,
    allowed: input.allowedTouches,
  });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** An object with exactly these keys (a strict schema's shape). */
const hasExactly = (value: unknown, keys: string[]) =>
  isObject(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const isText = (value: unknown, min = 0, max = Infinity): value is string =>
  typeof value === "string" && value.length >= min && value.length <= max;

// ---------------------------------------------------------------- the console

/** The handlers log refusals' codes; the tests keep the output clean. The pull's route logs nothing at all. */
let logged: Array<ReturnType<typeof spyOn>>;
beforeAll(() => {
  logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {})
  );
});
afterAll(() => {
  for (const spy of logged) spy.mockRestore();
  if (TALLY)
    console.log(
      [...tally.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, count]) => `${count}× ${key}`)
        .join("\n")
    );
});

/** ROUTES_TALLY=1: print how often each route answered what, to see that bodies reach each route's checks. */
const TALLY = process.env.ROUTES_TALLY === "1";
const tally = new Map<string, number>();

// ---------------------------------------------------------------- the sign-in routes

describe("POST /api/auth/logout", () => {
  test(
    "auth/logout reads no body: any same-origin POST signs out, as documented",
    async () => {
      let destroyed = 0;
      await fc.assert(
        fc.asyncProperty(bodies({}), async (sent) => {
          const before = destroyed;
          const response = await handleLogout(
            requestOf("/api/auth/logout", sent),
            {
              sameOrigin: () => true,
              destroySession: async () => {
                destroyed += 1;
              },
            }
          );
          expect(response.status).toBe(200);
          expect(await response.json()).toEqual({ signedOut: true });
          expect(destroyed - before).toBe(1);
        }),
        propertyOptions(100)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- connections

describe("POST /api/connections/invites and /accept", () => {
  /** Nobody to invite, no invite to accept: the database and X know nothing. */
  function deps(touches: Touches): ConnectionsHandlerDependencies {
    return {
      sameOrigin: () => true,
      member: async () => ({ id: ME, xUserId: "1001", setUp: true }),
      isNetworkMember: async () => true,
      allow: () => true,
      overview: async () => {
        throw new Error("not asked here");
      },
      normalizeHandle: (typed) => {
        const handle = typed.trim().replace(/^@/, "").toLowerCase();
        return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : null;
      },
      assertInvitesLeft: async () => {},
      lookUp: async () => ({ kind: "none" }),
      search: async () => [],
      sendInvite: async () => {
        touches.sent += 1;
        return { requestId: "r", mailTo: null };
      },
      acceptInvite: async () => {
        throw new InviteError(
          "not_found",
          404,
          "This invite is no longer available"
        );
      },
      mailInvitation: () => {
        touches.sent += 1;
      },
      openTokens: () => {
        touches.sent += 1;
      },
      now: () => 1_762_900_000_000,
    };
  }

  test(
    "invites: every body is a 4xx; no invite is stored or mailed",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({ handle: handleText }), (sent) =>
          holds({
            sent,
            call: (request) => handleInvite(request, deps(touches)),
            path: "/api/connections/invites",
            touches,
          })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );

  test(
    "accept: every body is a 4xx; no token is opened",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(
          bodies({
            requestId: fc.oneof(fc.uuid(), fc.string({ maxLength: 80 })),
          }),
          (sent) =>
            holds({
              sent,
              call: (request) => handleAccept(request, deps(touches)),
              path: "/api/connections/accept",
              touches,
            })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- signing up

const STATE: OnboardingState = {
  terms: { version: TERMS_VERSION, accepted: true },
  onboarded: false,
  profile: {
    benchHandle: "lena.k",
    name: "Lena K.",
    xHandle: "lena_on_x",
    xName: "Lena on X",
  },
  pendingEmail: "lena@example.com",
  codeExpiresAt: 1_794_400_600,
  resendAt: 1_794_400_060,
};

describe("POST /api/onboarding/terms, /profile and /confirm", () => {
  function deps(touches: Touches): OnboardingHandlerDependencies {
    return {
      sameOrigin: () => true,
      memberId: async () => ME,
      allow: () => true,
      state: async () => STATE,
      acceptTerms: async () => {
        touches.sent += 1;
      },
      startSignUp: async () => {
        touches.sent += 1;
      },
      confirmSignUp: async () => {
        touches.sent += 1;
      },
    };
  }

  test(
    "terms: junk is a 4xx and accepts nothing",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(
          bodies({
            version: fc.oneof(
              fc.constant(TERMS_VERSION),
              fc.string({ maxLength: 70 })
            ),
          }),
          (sent) =>
            holds({
              sent,
              call: (request) => handleAcceptTerms(request, deps(touches)),
              path: "/api/onboarding/terms",
              touches,
              documented: (body) =>
                hasExactly(body, ["version"]) &&
                (body as { version: unknown }).version === TERMS_VERSION,
              allowedTouches: () => ({ sent: 1 }),
            })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );

  test(
    "profile: junk is a 4xx and starts no sign-up",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(
          bodies({ benchHandle: handleText, name: nameText, email: emailText }),
          (sent) =>
            holds({
              sent,
              call: (request) => handleSignUpProfile(request, deps(touches)),
              path: "/api/onboarding/profile",
              touches,
              documented: (body) => {
                if (!hasExactly(body, ["benchHandle", "name", "email"]))
                  return false;
                const { benchHandle, name, email } = body as Record<
                  string,
                  unknown
                >;
                return (
                  typeof benchHandle === "string" &&
                  typeof name === "string" &&
                  typeof email === "string" &&
                  benchHandleOf(benchHandle) !== null &&
                  displayNameOf(name) !== null &&
                  emailOf(email) !== null
                );
              },
              allowedTouches: () => ({ sent: 1 }),
            })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );

  test(
    "confirm: junk is a 4xx and no code is tried",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({ code: codeText }), (sent) =>
          holds({
            sent,
            call: (request) => handleConfirmEmail(request, deps(touches)),
            path: "/api/onboarding/confirm",
            touches,
            documented: (body) =>
              hasExactly(body, ["code"]) &&
              isText((body as { code: unknown }).code, 1, 64) &&
              emailCodeOf((body as { code: string }).code) !== null,
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- the profile

describe("POST /api/profile/publish", () => {
  test(
    "anything but {} is a 4xx and publishes nothing",
    async () => {
      const touches = untouched();
      const deps: ProfileHandlerDependencies = {
        sameOrigin: () => true,
        member: async () => ({ id: ME, xUserId: "1001", setUp: true }),
        isNetworkMember: async () => true,
        allow: () => true,
        publish: async () => {
          touches.sent += 1;
          return new Date(1_794_400_000_000);
        },
      };
      await fc.assert(
        fc.asyncProperty(bodies({}), (sent) =>
          holds({
            sent,
            call: (request) => handlePublishProfile(request, deps),
            path: "/api/profile/publish",
            touches,
            documented: (body) => hasExactly(body, []),
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(150)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- closing soon

describe("POST /api/my-token/closing-soon/announce", () => {
  test(
    "anything but {} is a 4xx, and presses and mails nothing",
    async () => {
      const touches = untouched();
      const deps: ClosingSoonHandlerDependencies = {
        sameOrigin: () => true,
        member: async () => ({ id: ME, xUserId: "1001", setUp: true }),
        isNetworkMember: async () => true,
        allow: () => true,
        memberWallet: async () =>
          "C5xBzwzBf4borMcPaChggaLCQZSmh2zGTqL8h5nZHJom" as Address,
        saleOf: async () => ({ kind: "open", launchesOpen: true }),
        recipients: async () => ["mira@member.example"],
        press: async () => {
          touches.sent += 1;
          return { activated: true, until: new Date(1_794_400_000_000) };
        },
        until: async () => null,
        mail: () => {
          touches.sent += 1;
        },
        now: () => 1_794_140_800_000,
      };
      await fc.assert(
        fc.asyncProperty(bodies({}), (sent) =>
          holds({
            sent,
            call: (request) => handleAnnounceClosingSoon(request, deps),
            path: "/api/my-token/closing-soon/announce",
            touches,
            documented: (body) => hasExactly(body, []),
            // The press, and its mails.
            allowedTouches: () => ({ sent: 2 }),
          })
        ),
        propertyOptions(150)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- settings

const SETTINGS: AccountSettings = {
  benchHandle: "lena.k",
  name: "Lena K.",
  email: "lena@old.example",
  emailProven: true,
  emailOnFile: false,
  emailOnFileMasked: null,
  emailNewUntil: null,
  pendingEmail: "lena@new.example",
  codeExpiresAt: 1_794_400_600,
  resendAt: 1_794_400_060,
};

describe("POST /api/settings/name, /email, /email/confirm, /email/cancel and /email/on-file", () => {
  function deps(touches: Touches): SettingsHandlerDependencies {
    return {
      sameOrigin: () => true,
      member: async () => ({ id: ME, setUp: true }),
      allow: () => true,
      settings: async () => SETTINGS,
      changeDisplayName: async () => {
        touches.sent += 1;
      },
      startEmailChange: async () => {
        touches.sent += 1;
      },
      confirmEmailChange: async () => {
        touches.sent += 1;
        return { previousEmail: null, undo: null };
      },
      cancelEmailChange: async () => {
        touches.sent += 1;
      },
      confirmOnFile: async () => {
        touches.sent += 1;
      },
      mailEmailChanged: async () => {
        touches.sent += 1;
        return true;
      },
      undoEmailChange: async () => {
        touches.sent += 1;
        return { replaced: null };
      },
      mailEmailChangedBack: async () => {
        touches.sent += 1;
        return true;
      },
      allowUndo: () => true,
    };
  }

  test(
    "undo: junk is a 4xx and changes nothing; a link's two parts reach the undo once",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(
          bodies({
            member: fc.oneof(fc.uuid(), fc.string({ maxLength: 40 })),
            token: fc.oneof(
              fc.stringMatching(/^[A-Za-z0-9_-]{43}$/),
              fc.string({ maxLength: 50 })
            ),
          }),
          (sent) =>
            holds({
              sent,
              call: (request) => handleUndoEmailChange(request, deps(touches)),
              path: "/api/settings/email/undo",
              touches,
              documented: (body) =>
                hasExactly(body, ["member", "token"]) &&
                typeof (body as { member: unknown }).member === "string" &&
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                  (body as { member: string }).member
                ) &&
                typeof (body as { token: unknown }).token === "string" &&
                /^[A-Za-z0-9_-]{43}$/.test((body as { token: string }).token),
              allowedTouches: () => ({ sent: 1 }),
            })
        ),
        propertyOptions(200)
      );
    },
    TIMEOUT_MS
  );

  test(
    "name: junk is a 4xx and changes nothing",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({ name: nameText }), (sent) =>
          holds({
            sent,
            call: (request) => handleChangeDisplayName(request, deps(touches)),
            path: "/api/settings/name",
            touches,
            documented: (body) =>
              hasExactly(body, ["name"]) &&
              typeof (body as { name: unknown }).name === "string" &&
              displayNameOf((body as { name: string }).name) !== null,
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(200)
      );
    },
    TIMEOUT_MS
  );

  test(
    "email: junk is a 4xx and mails no code",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({ email: emailText }), (sent) =>
          holds({
            sent,
            call: (request) => handleStartEmailChange(request, deps(touches)),
            path: "/api/settings/email",
            touches,
            // { email } or { email, approval }: a passkey's approval, or null
            // (passkeys/wire.ts); the fake approves any well-formed one.
            documented: (body) =>
              (hasExactly(body, ["email"]) ||
                (hasExactly(body, ["email", "approval"]) &&
                  ((body as { approval: unknown }).approval === null ||
                    assertionSchema.safeParse(
                      (body as { approval: unknown }).approval
                    ).success))) &&
              typeof (body as { email: unknown }).email === "string" &&
              emailOf((body as { email: string }).email) !== null,
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(200)
      );
    },
    TIMEOUT_MS
  );

  test(
    "email/confirm: junk is a 4xx and no code is tried",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({ code: codeText }), (sent) =>
          holds({
            sent,
            call: (request) => handleConfirmEmailChange(request, deps(touches)),
            path: "/api/settings/email/confirm",
            touches,
            documented: (body) =>
              hasExactly(body, ["code"]) &&
              isText((body as { code: unknown }).code, 0, 64) &&
              emailCodeOf((body as { code: string }).code) !== null,
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(200)
      );
    },
    TIMEOUT_MS
  );

  test(
    "email/cancel: anything but {} is a 4xx and cancels nothing",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({}), (sent) =>
          holds({
            sent,
            call: (request) => handleCancelEmailChange(request, deps(touches)),
            path: "/api/settings/email/cancel",
            touches,
            documented: (body) => hasExactly(body, []),
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(150)
      );
    },
    TIMEOUT_MS
  );

  test(
    "email/on-file: anything but {} is a 4xx and mails no code",
    async () => {
      const touches = untouched();
      await fc.assert(
        fc.asyncProperty(bodies({}), (sent) =>
          holds({
            sent,
            call: (request) => handleConfirmEmailOnFile(request, deps(touches)),
            path: "/api/settings/email/on-file",
            touches,
            documented: (body) => hasExactly(body, []),
            allowedTouches: () => ({ sent: 1 }),
          })
        ),
        propertyOptions(150)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- the fee claim

describe("POST /api/claim-fees/prepare and /relay", () => {
  type ClaimWorld = Awaited<ReturnType<typeof claimWorld>>;
  let world: ClaimWorld;
  beforeAll(async () => {
    world = await claimWorld();
  });
  const deps = (): ClaimFeesHandlerDependencies => ({
    sameOrigin: () => true,
    sessionUser: async () => ({ id: MEMBER, xUserId: "x_owner" }),
    isNetworkMember: async () => true,
    allow: () => true,
    dependencies: async () => world.deps,
  });
  /** Bench's payer's signatures and the RPC's sends and simulations. */
  const read = () => ({
    signed: world.payer.signed.length,
    sent: world.sent.length,
    simulated: world.simulated.length,
  });

  test(
    "prepare: anything but {} is a 4xx, and no body makes Bench's payer sign or anything be sent",
    async () => {
      await fc.assert(
        fc.asyncProperty(bodies({}), (sent) =>
          throughCounters({
            sent,
            path: "/api/claim-fees/prepare",
            read,
            handler: (request) => handleClaimFeesPrepare(request, deps()),
            documented: (body) => hasExactly(body, []),
            // Prepare simulates the claim it builds; it signs and sends nothing.
            allowed: () => ({ simulated: 1 }),
          })
        ),
        propertyOptions(120)
      );
    },
    TIMEOUT_MS
  );

  test(
    "relay: every body is a 4xx; Bench's payer signs nothing and nothing is simulated or sent",
    async () => {
      await fc.assert(
        fc.asyncProperty(bodies({ transaction: transactionText }), (sent) =>
          throughCounters({
            sent,
            path: "/api/claim-fees/relay",
            read,
            handler: (request) => handleClaimFeesRelay(request, deps()),
          })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

/** How much each counter grew. */
function grownSince(before: Touches, after: Touches): Touches {
  return {
    signed: after.signed - before.signed,
    sent: after.sent - before.sent,
    simulated: after.simulated - before.simulated,
  };
}

/** `holds`, for a route whose counters are read around the call. */
async function judgeAfter(input: {
  sent: Sent;
  response: Response;
  path: string;
  grown: Touches;
  documented: boolean;
  allowed: Partial<Touches>;
}): Promise<void> {
  const { sent, response, documented, grown } = input;
  if (TALLY) {
    const code = await refusalCode(response.clone());
    const key = `${input.path} ${response.status}${code ? ` ${code}` : ""}${documented ? " (documented body)" : ""}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const report = (what: string) =>
    `${input.path} ${what} for ${describeSent(sent)}${documented ? " (a documented body)" : ""}`;
  if (response.status >= 500)
    throw new Error(
      report(
        `answered ${response.status} ${await refusalCode(response.clone())}`
      )
    );
  if (!documented) {
    if (response.status < 400)
      throw new Error(report(`answered ${response.status}`));
    if ((await refusalCode(response)) === null)
      throw new Error(report("answered without an error code"));
  }
  const allowed = documented ? input.allowed : {};
  for (const what of ["signed", "sent", "simulated"] as const)
    if (grown[what] > (allowed[what] ?? 0))
      throw new Error(report(`${what} ${grown[what]} time(s)`));
}

/** Runs `handler` on `sent` with counters read around it, and judges the answer. */
async function throughCounters(input: {
  sent: Sent;
  path: string;
  read: () => Touches;
  handler: (request: Request) => Promise<Response>;
  documented?: (body: unknown) => boolean;
  allowed?: (body: unknown) => Partial<Touches>;
}): Promise<void> {
  const before = input.read();
  let response: Response;
  try {
    response = await input.handler(requestOf(input.path, input.sent));
  } catch (error) {
    throw new Error(
      `${input.path} threw ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)} for ${describeSent(input.sent)}`
    );
  }
  const body = parsedBody(input.sent);
  const documented =
    body !== undefined && input.documented ? input.documented(body) : false;
  await judgeAfter({
    sent: input.sent,
    response,
    path: input.path,
    grown: grownSince(before, input.read()),
    documented,
    allowed: documented ? (input.allowed?.(body) ?? {}) : {},
  });
}

// ---------------------------------------------------------------- the close

describe("POST /api/close-sale/prepare and /relay", () => {
  const counts = { signed: 0, sent: 0, simulated: 0, launched: 0 };
  let relayDeps: CloseSaleDependencies;

  beforeAll(async () => {
    const payer = await keyOf(1);
    const owner = await keyOf(2);
    const chain = createFakeChain();
    await deployPrograms(chain, { benchPayer: payer.address });
    chain.set({
      address: payer.address,
      owner: "11111111111111111111111111111111" as Address,
      lamports: SOL,
      executable: false,
      data: new Uint8Array(),
    });
    relayDeps = {
      accounts: chain.reader,
      memberWallet: async (id) => (id === ME ? owner.address : null),
      allow: () => true,
      benchPayer: countingSigner(payer, counts),
      rpc: {
        latestBlockhash: async () => ({
          blockhash: "11111111111111111111111111111111",
          lastValidBlockHeight: 1_000n,
        }),
        simulate: async () => {
          counts.simulated += 1;
          return { err: null, logs: [] };
        },
        // Below the close's last valid block height: it can land.
        chainHeight: async () => ({ blockHeight: 900n, slot: 5_000_900n }),
        signatureStatus: async () => null,
      },
      sender: {
        submit: async () => {
          counts.sent += 1;
          return { status: "unknown" };
        },
      },
      launch: async () => {
        counts.launched += 1;
        return "launched";
      },
      now: () => 1_800_000_000n,
      timing: { launchWaitMs: 5_000 },
    };
  });

  const deps = (): CloseSaleHandlerDependencies => ({
    sameOrigin: () => true,
    sessionUser: async () => ({
      id: ME,
      xUserId: "1001",
      onboardedAt: new Date("2026-11-01T00:00:00Z"),
    }),
    isNetworkMember: async () => true,
    acceptedTerms: async () => true,
    allow: () => true,
    dependencies: async () => relayDeps,
  });
  const read = () => ({
    signed: counts.signed,
    sent: counts.sent + counts.launched,
    simulated: counts.simulated,
  });

  test(
    "prepare: anything but {} is a 4xx; no body makes Bench's payer sign or anything be sent",
    async () => {
      await fc.assert(
        fc.asyncProperty(bodies({}), (sent) =>
          throughCounters({
            sent,
            path: "/api/close-sale/prepare",
            read,
            handler: (request) => handleCloseSalePrepare(request, deps()),
            documented: (body) => hasExactly(body, []),
            // Prepare simulates the close it builds (here the member has no token, so it doesn't get that far).
            allowed: () => ({ simulated: 1 }),
          })
        ),
        propertyOptions(120)
      );
    },
    TIMEOUT_MS
  );

  test(
    "relay: every body is a 4xx; Bench's payer signs nothing and nothing is simulated, sent or launched",
    async () => {
      await fc.assert(
        fc.asyncProperty(bodies({ transaction: transactionText }), (sent) =>
          throughCounters({
            sent,
            path: "/api/close-sale/relay",
            read,
            handler: (request) => handleCloseSaleRelay(request, deps()),
          })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- the pull

describe("POST /api/pull/relay", () => {
  type PullWorld = Awaited<ReturnType<typeof pullWorld>>;
  let world: PullWorld;
  beforeAll(async () => {
    world = await pullWorld({ tip: false });
  });
  const deps = (): PullHandlerDependencies => ({
    sameOrigin: () => true,
    sessionUser: async () => ({ id: MEMBER, xUserId: "x_1" }),
    isNetworkMember: async () => true,
    allow: () => true,
    dependencies: async () => world.deps,
  });
  const read = () => ({
    signed: world.payer.signed.length,
    sent: world.submissions.length,
    simulated: world.simulated.length,
  });

  test(
    "every body is a 4xx; Bench's payer signs nothing, nothing is simulated or submitted, and nothing is logged",
    async () => {
      const calls = () =>
        logged.reduce((n, spy) => n + spy.mock.calls.length, 0);
      await fc.assert(
        fc.asyncProperty(
          bodies({ transaction: transactionText }),
          async (sent) => {
            const before = calls();
            await throughCounters({
              sent,
              path: "/api/pull/relay",
              read,
              handler: (request) => handlePullRelay(request, deps()),
            });
            if (calls() !== before)
              throw new Error(
                `/api/pull/relay logged something for ${describeSent(sent)}`
              );
          }
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- pull keys

describe("POST /api/pull-keys/relay", () => {
  const counts = { signed: 0, sent: 0, simulated: 0 };
  let relay: Awaited<ReturnType<RelayHandlerDependencies["relay"]>>;
  beforeAll(async () => {
    const payer = await keyOf(11);
    const wallet = await keyOf(12);
    relay = {
      memberWallet: async () => wallet.address,
      benchPayer: countingSigner(payer, counts),
      approvalSigner: async () => (await keyOf(13)).address,
      chainTime: async () => 1_800_000_000n,
      // This server's clock agrees with the chain's (pull-key-relay.ts).
      serverTime: () => 1_800_000_000n,
      rpc: {
        simulate: async () => {
          counts.simulated += 1;
          return { err: null, logs: [] };
        },
        send: async () => {
          counts.sent += 1;
        },
        confirm: async () => ({ err: null }),
      },
    };
  });
  const deps = (): RelayHandlerDependencies => ({
    sameOrigin: () => true,
    sessionUser: async () => ({
      id: ME,
      xUserId: "x-member-1",
      onboardedAt: new Date("2026-11-01T12:00:00Z"),
    }),
    isNetworkMember: async () => true,
    allow: () => true,
    acceptedTerms: async () => true,
    // A production build: no dev members, so a body naming one is a bad request.
    devMembers: async () => null,
    relay: async () => relay,
    replacementStarted: () => {
      counts.sent += 1;
    },
    replacementUnconfirmed: () => {
      counts.sent += 1;
    },
  });
  const read = () => ({ ...counts });

  test(
    "every body is a 4xx; Bench's payer signs nothing and nothing is simulated or sent",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          bodies(
            {
              transaction: transactionText,
              memberId: fc.oneof(fc.uuid(), fc.string({ maxLength: 40 })),
            },
            fc.record({ transaction: transactionText })
          ),
          (sent) =>
            throughCounters({
              sent,
              path: "/api/pull-keys/relay",
              read,
              handler: (request) => handlePullKeyRelay(request, deps()),
            })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

describe("POST /api/pull-keys/approval", () => {
  const counts = { signed: 0, sent: 0, simulated: 0 };
  /** The member's one sign-in passkey: Bench approves this key, and no other. */
  const SIGN_IN_KEY = "03" + "ab".repeat(32);
  let deps: KeyApprovalHandlerDependencies;
  beforeAll(async () => {
    const approvalKey = await keyOf(31);
    const wallet = await keyOf(32);
    const credentialId = "credential-of-the-member";
    const key = Uint8Array.from(Buffer.from(SIGN_IN_KEY, "hex"));
    deps = {
      sameOrigin: () => true,
      sessionUser: async () => ({
        id: ME,
        xUserId: "x-member-1",
        onboardedAt: new Date("2026-11-01T12:00:00Z"),
      }),
      isNetworkMember: async () => true,
      acceptedTerms: async () => true,
      allow: () => true,
      memberWallet: async () => wallet.address,
      ownsToken: async () => true,
      // The wallet's pull key on the chain: an older one, not the sign-in
      // passkey, which a replacement may then name.
      pullKeysOf: async () => ({
        keys: [Uint8Array.from(Buffer.from("02" + "11".repeat(32), "hex"))],
        recoveryKey: new Uint8Array(33),
        recoveryStartedAt: 0n,
      }),
      passkeyRows: async () => [
        {
          id: "00000000-0000-4000-8000-000000000001",
          userId: ME,
          credentialId,
          keyCiphertext: sealPasskeyKey(ME, credentialId, key),
          transports: [],
          state: "active",
          activatesAt: null,
          announcedAt: null,
          createdAt: new Date("2026-11-01T12:00:00Z"),
          lastUsedAt: null,
        },
      ],
      approvalKey: async () => countingSigner(approvalKey, counts),
      chainTime: async () => 1_800_000_000n,
      mailReplacement: async () => "sent",
      now: () => new Date("2026-12-01T12:00:00Z"),
    };
  });
  const read = () => ({ ...counts });
  const hex = (length: number) =>
    fc
      .array(fc.constantFrom(..."0123456789abcdef"), {
        minLength: length,
        maxLength: length,
      })
      .map((digits) => digits.join(""));
  /** A key: the member's own sign-in passkey, another one, and things near them. */
  const keyText = fc.oneof(
    fc.constant(SIGN_IN_KEY),
    fc.constant(SIGN_IN_KEY.toUpperCase()),
    fc.constant(`0x${SIGN_IN_KEY}`),
    fc
      .constantFrom("02", "03")
      .chain((prefix) => hex(64).map((rest) => prefix + rest)),
    fc.integer({ min: 0, max: 80 }).chain(hex),
    fc.string({ minLength: 66, maxLength: 66 })
  );

  test(
    "every body that isn't the route's is a 4xx and no key signs; only the member's own sign-in passkey gets the approval key's signature, once",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          bodies(
            {
              step: fc.constantFrom(
                "first_key",
                "replacement",
                "First_key",
                "first",
                ""
              ),
              key: keyText,
            },
            fc.record({
              step: fc.constantFrom("first_key", "replacement"),
              key: keyText,
            })
          ),
          (sent) =>
            throughCounters({
              sent,
              path: "/api/pull-keys/approval",
              read,
              handler: (request) => handleKeyApprovalRequest(request, deps),
              // The route's schema (pull-key-approval.ts): extra keys ignored.
              documented: (body) =>
                isObject(body) &&
                (body.step === "first_key" || body.step === "replacement") &&
                typeof body.key === "string" &&
                /^0[23][0-9a-f]{64}$/.test(body.key),
              // Signed once, and only for the member's own sign-in passkey.
              allowed: (body) =>
                isObject(body) && body.key === SIGN_IN_KEY ? { signed: 1 } : {},
            })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- the trusted sale

describe("POST /api/trusted-sale/prepare and /relay", () => {
  const counts = { signed: 0, approved: 0, sent: 0, simulated: 0 };
  let saleDeps: TrustedSaleDependencies;
  let mint: Address;

  beforeAll(async () => {
    const payer = await keyOf(21);
    const approvalKey = await keyOf(22);
    const buyer = await keyOf(23);
    const owner = await keyOf(24);
    mint = (await keyOf(25)).address;
    const chain = createFakeChain();
    await deployPrograms(chain, { benchPayer: payer.address });
    await writeToken(chain, {
      owner: owner.address,
      mint,
      number: 61,
      uri: `https://arweave.net/${"E".repeat(43)}`,
    });
    const wallets: Record<string, Address> = {
      [ME]: buyer.address,
      [OWNER_ID]: owner.address,
    };
    const approvals = { signed: 0 };
    saleDeps = {
      accounts: chain.reader,
      memberBarred: async () => false,
      memberIdForWallet: async (wallet) =>
        Object.entries(wallets).find(([, w]) => w === wallet)?.[0] ?? null,
      areConnected: async (a, b) =>
        [a, b].sort().join(" ") === [ME, OWNER_ID].sort().join(" "),
      acceptedTerms: async () => true,
      memberWallet: async (id) => wallets[id] ?? null,
      allow: () => true,
      benchPayer: countingSigner(payer, counts),
      approvalKey: async () => ({
        address: approvalKey.address,
        sign: (message: Uint8Array) => {
          counts.approved += 1;
          approvals.signed += 1;
          return signBytes(approvalKey.keys.privateKey, message);
        },
      }),
      trustLevels: createMemoryTrustLevels(),
      now: () => 1_800_000_000n,
      rpc: {
        latestBlockhash: async () => ({
          blockhash: getAddressDecoder().decode(new Uint8Array(32).fill(3)),
          lastValidBlockHeight: 1_000n,
        }),
        simulate: async () => {
          counts.simulated += 1;
          return { err: null, logs: [] };
        },
        send: async () => {
          counts.sent += 1;
        },
        confirm: async () => ({ err: null }),
      },
    };
  });

  const requester: DepositRequester = {
    id: ME,
    onboardedAt: new Date("2026-01-01T00:00:00Z"),
    walletCiphertext: "sealed",
  };
  const deps = (): TrustedSaleHandlerDependencies => ({
    sameOrigin: () => true,
    sessionUser: async () => requester,
    allow: () => true,
    dependencies: async () => saleDeps,
  });

  test(
    "prepare: junk is a 4xx and no key signs; only a documented deposit body gets an approval, and Bench's payer never signs",
    async () => {
      const read = () => ({
        signed: counts.signed + counts.approved,
        sent: counts.sent,
        simulated: counts.simulated,
      });
      const lamports = fc.oneof(
        fc.bigInt({ min: 1n, max: 2n ** 64n + 5n }).map(String),
        fc.constantFrom("0", "01", "-1", "1.5", "1e9", " 1000000", "1000000 "),
        fc.integer().map(String),
        // A number, as JSON carries one: past 2^53 it is rounded.
        fc.bigInt({ min: 0n, max: 2n ** 70n }).map(Number)
      );
      // The order's trust level, "none" or lamports, and things near both.
      const level = fc.oneof(
        fc.constant("none"),
        fc.bigInt({ min: 0n, max: 2n ** 64n + 5n }).map(String),
        fc.constantFrom("None", "NONE", "", "0", "01", "-1", "1.5", "none "),
        fc.bigInt({ min: 0n, max: 2n ** 70n }).map(Number)
      );
      const hex = (length: number) =>
        fc
          .array(fc.constantFrom(..."0123456789abcdef"), {
            minLength: length,
            maxLength: length,
          })
          .map((digits) => digits.join(""));
      // The order's secret: 64 lower-case hex digits, and things near them.
      const secret = fc.oneof(
        hex(64),
        hex(64).map((text) => text.toUpperCase()),
        fc.integer({ min: 0, max: 80 }).chain(hex),
        hex(62).map((text) => `0x${text}`),
        fc.string({ minLength: 64, maxLength: 64 })
      );
      // What the member typed: { text, unit } or null, and things near them.
      const typed = fc.oneof(
        fc.constant(null),
        fc.record(
          {
            text: fc.oneof(
              fc.constantFrom("6000", " 6000 ", "1500.50", ".5", "1,500", ""),
              fc.string({ maxLength: 70 })
            ),
            unit: fc.constantFrom("usd", "sol", "eur", "USD"),
          },
          { requiredKeys: [] }
        ),
        fc.constantFrom("6000", 6000, [], true)
      );
      await fc.assert(
        fc.asyncProperty(
          bodies(
            {
              action: fc.constantFrom(
                "deposit",
                "withdraw",
                "Deposit",
                "close"
              ),
              mint: fc.oneof(
                fc.constant(mint),
                base58Text(32, 44),
                fc.string({ minLength: 32, maxLength: 44 })
              ),
              lamports,
              level,
              secret,
              typed,
            },
            fc.oneof(
              // The member's own deposit in a sale they may enter, as their
              // browser sends one: every field there.
              fc.record({
                action: fc.constant("deposit"),
                mint: fc.constant(mint),
                lamports: fc
                  .bigInt({ min: 1_000_000n, max: 10n ** 15n })
                  .map(String),
                level: fc.oneof(
                  fc.constant("none"),
                  fc.bigInt({ min: 1_000_000n, max: 10n ** 15n }).map(String)
                ),
                secret: hex(64),
                typed: fc.oneof(
                  fc.constant(null),
                  fc.record({
                    text: fc.constantFrom("6000", "0.25", " 12 "),
                    unit: fc.constantFrom("usd", "sol"),
                  })
                ),
              }),
              // The member's own deposit or take-back, any field missing or off.
              fc.record(
                {
                  action: fc.constantFrom("deposit", "withdraw"),
                  mint: fc.constant(mint),
                  lamports: fc.oneof(
                    fc.bigInt({ min: 1_000_000n, max: 10n ** 15n }).map(String),
                    lamports
                  ),
                  level: fc.oneof(
                    fc.constant("none"),
                    fc.bigInt({ min: 1_000_000n, max: 10n ** 15n }).map(String),
                    level
                  ),
                  secret: fc.oneof(hex(64), secret),
                  typed: fc.oneof(
                    fc.constant(null),
                    fc.record({
                      text: fc.constantFrom("6000", "0.25", " 12 "),
                      unit: fc.constantFrom("usd", "sol"),
                    }),
                    typed
                  ),
                },
                { requiredKeys: ["action", "mint"] }
              )
            )
          ),
          (sent) =>
            throughCounters({
              sent,
              path: "/api/trusted-sale/prepare",
              read,
              handler: (request) => handleTrustedSalePrepare(request, deps()),
              // prepare's schema (trusted-sale-handlers.ts): extra keys ignored.
              documented: (body) => {
                if (!isObject(body) || !isText(body.mint, 32, 44)) return false;
                if (body.action === "withdraw") return true;
                const u64 = (value: unknown) =>
                  typeof value === "string" &&
                  /^(?:0|[1-9][0-9]{0,19})$/.test(value) &&
                  BigInt(value) <= 2n ** 64n - 1n;
                const typed = body.typed;
                return (
                  body.action === "deposit" &&
                  u64(body.lamports) &&
                  (body.level === "none" || u64(body.level)) &&
                  typeof body.secret === "string" &&
                  /^[0-9a-f]{64}$/.test(body.secret) &&
                  (typed === undefined ||
                    typed === null ||
                    (isObject(typed) &&
                      isText(typed.text, 0, 64) &&
                      (typed.unit === "usd" || typed.unit === "sol")))
                );
              },
              // A deposit's approval, signed once; Bench's payer signs in the relay only.
              allowed: (body) =>
                isObject(body) && body.action === "deposit"
                  ? { signed: 1 }
                  : {},
            })
        ),
        propertyOptions(250)
      );
      // The payer never signed, whatever went through.
      expect(counts.signed).toBe(0);
    },
    TIMEOUT_MS
  );

  test(
    "relay: every body is a 4xx; no key signs and nothing is simulated or sent",
    async () => {
      const read = () => ({
        signed: counts.signed + counts.approved,
        sent: counts.sent,
        simulated: counts.simulated,
      });
      await fc.assert(
        fc.asyncProperty(bodies({ transaction: transactionText }), (sent) =>
          throughCounters({
            sent,
            path: "/api/trusted-sale/relay",
            read,
            handler: (request) => handleTrustedSaleRelay(request, deps()),
          })
        ),
        propertyOptions(250)
      );
    },
    TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- sign-in passkeys

describe("POST the passkey routes (sign-in steps, the stop page, Settings)", () => {
  /** Every flow a route can reach, counted as `signed`: a body that isn't documented reaches none. */
  const touches = untouched();
  const reached =
    <T>(value: T) =>
    async () => {
      touches.signed += 1;
      return value;
    };
  const options = {
    challenge: "A".repeat(43),
    rpId: "localhost",
    allowCredentials: [],
    timeoutMs: 1,
  };
  const list = {
    passkeys: [],
    replacement: null,
  };
  const signedIn = {
    userId: "6f0c6a4e-1f7e-4c55-9a39-7c2a0c3f1b11",
    sessionJwt: "jwt",
    expiresAt: new Date(0).toISOString(),
    replacement: null,
    replaced: false,
  };
  const deps: PasskeyRouteDependencies = {
    sameOrigin: () => true,
    configured: true,
    allow: () => true,
    clientOf: () => "203.0.113.7",
    // The bot check passes here: its own tests are bot-check.test.ts and passkey-handlers.test.ts.
    botCheck: async () => true,
    stepToken: async () => "step-token",
    setStepToken: async () => {},
    clearStepToken: async () => {},
    member: async () => ({ id: signedIn.userId }),
    createSession: async () => {},
    beginXSignIn: reached({
      userId: signedIn.userId,
      oidcToken: "token",
      xHandle: "lena",
      tokenExpiresAt: null,
    }),
    startStep: async () => ({
      token: "t",
      expiresAt: new Date(0),
      step: {
        step: "create" as const,
        handle: "lena",
        options: {
          ...options,
          rpName: "Bench",
          user: { id: "AAAA", name: "@lena", displayName: "@lena" },
          excludeCredentials: [],
        },
        signUp: null,
        emailOnFile: null,
        expiresAt: new Date(0).toISOString(),
      },
    }),
    currentStep: reached({
      step: "recovery_code" as const,
      handle: "lena",
      sentTo: "l••@example.com",
      resendAt: new Date(0).toISOString(),
      expiresAt: new Date(0).toISOString(),
    }),
    signIn: reached(signedIn),
    signInFirst: reached(signedIn),
    requestCode: reached({
      step: "recovery_code" as const,
      handle: "lena",
      sentTo: "l••@example.com",
      resendAt: new Date(0).toISOString(),
      expiresAt: new Date(0).toISOString(),
    }),
    confirmCode: reached({
      step: "recovery_code" as const,
      handle: "lena",
      sentTo: "l••@example.com",
      resendAt: new Date(0).toISOString(),
      expiresAt: new Date(0).toISOString(),
    }),
    finishRecovery: reached({
      step: "recovery_requested" as const,
      activatesAt: new Date(0).toISOString(),
    }),
    stopOptions: reached({ options }),
    stopFromPage: reached({ stopped: null }),
    list: reached(list),
    options: reached({ purpose: "stop" as const, options }),
    stop: reached(list),
  };

  const base64url = (min: number, max: number) =>
    fc
      .array(
        fc.constantFrom(
          ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        ),
        { minLength: min, maxLength: max }
      )
      .map((characters) => characters.join(""));
  const assertion = fc.oneof(
    fc.record({
      credentialId: base64url(1, 40),
      authenticatorData: base64url(1, 60),
      clientDataJSON: base64url(1, 60),
      signature: base64url(1, 100),
    }),
    anyJson
  );
  const attestation = fc.oneof(
    fc.record({
      credentialId: base64url(1, 40),
      clientDataJSON: base64url(1, 60),
      attestationObject: base64url(1, 80),
      transports: fc.array(
        fc.constantFrom("internal", "usb", "hybrid", "ble", "nfc", "x"),
        { maxLength: 8 }
      ),
    }),
    anyJson
  );
  const publicKey = fc.oneof(
    fc
      .tuple(
        fc.constantFrom("02", "03"),
        fc.array(fc.constantFrom(..."0123456789abcdef"), {
          minLength: 64,
          maxLength: 64,
        })
      )
      .map(([prefix, hex]) => prefix + hex.join("")),
    fc.string({ maxLength: 70 })
  );
  const valid =
    (schema: { safeParse(value: unknown): { success: boolean } }) =>
    (body: unknown) =>
      schema.safeParse(body).success;
  const empty = (body: unknown) =>
    isObject(body) && Object.keys(body).length === 0;

  const routes: Array<{
    path: string;
    handler: (
      request: Request,
      deps: PasskeyRouteDependencies
    ) => Promise<Response>;
    fields: Record<string, fc.Arbitrary<unknown>>;
    documented: (body: unknown) => boolean;
  }> = [
    {
      path: "/api/auth/x",
      handler: handleSignInX,
      fields: {
        code: fc.string({ minLength: 1, maxLength: 40 }),
        codeVerifier: fc.string({ minLength: 40, maxLength: 130 }),
        publicKey,
        turnstileToken: fc.oneof(
          fc.string({ minLength: 1, maxLength: 60 }),
          fc.string({ maxLength: 0 }),
          fc.integer()
        ),
      },
      documented: (body) =>
        isObject(body) &&
        isText(body.code, 1, 2048) &&
        typeof body.codeVerifier === "string" &&
        /^[A-Za-z0-9\-._~]{43,128}$/.test(body.codeVerifier) &&
        typeof body.publicKey === "string" &&
        /^0[23][0-9a-f]{64}$/.test(body.publicKey) &&
        (body.turnstileToken === undefined ||
          isText(body.turnstileToken, 1, 2048)),
    },
    {
      path: "/api/auth/passkey",
      handler: handleSignInPasskey,
      fields: { assertion, publicKey },
      documented: valid(signInPasskeyRequestSchema),
    },
    {
      path: "/api/auth/passkey/create",
      handler: handleSignInCreate,
      fields: { attestation, publicKey },
      documented: valid(signInCreateRequestSchema),
    },
    {
      path: "/api/auth/recovery/code",
      handler: handleRecoveryCode,
      fields: {},
      documented: empty,
    },
    {
      path: "/api/auth/recovery/confirm",
      handler: handleRecoveryConfirm,
      fields: {
        code: fc.oneof(
          fc
            .integer({ min: 0, max: 99_999_999 })
            .map((n) => String(n).padStart(8, "0")),
          fc
            .integer({ min: 0, max: 999_999 })
            .map((n) => String(n).padStart(6, "0")),
          fc.string({ maxLength: 10 })
        ),
      },
      documented: valid(recoveryConfirmRequestSchema),
    },
    {
      path: "/api/auth/recovery/passkey",
      handler: handleRecoveryPasskey,
      fields: { attestation },
      documented: valid(recoveryPasskeyRequestSchema),
    },
    {
      path: "/api/passkey-stop/options",
      handler: handleStopOptions,
      fields: {},
      documented: empty,
    },
    {
      path: "/api/passkey-stop",
      handler: handleStop,
      fields: { assertion },
      documented: valid(stopRequestSchema),
    },
    {
      path: "/api/passkeys/options",
      handler: handlePasskeyOptions,
      fields: {
        // An add and a removal are no purpose any more (one passkey per member).
        purpose: fc.constantFrom("add", "remove", "stop", "email", "other"),
        passkeyId: fc.oneof(fc.uuid(), fc.string({ maxLength: 10 })),
        email: fc.oneof(fc.emailAddress(), fc.string({ maxLength: 300 })),
      },
      documented: valid(passkeyOptionsRequestSchema),
    },
    {
      path: "/api/passkeys/stop",
      handler: handleStopFromSettings,
      fields: { approval: assertion },
      documented: valid(stopFromSettingsRequestSchema),
    },
  ];

  for (const route of routes) {
    test(
      `${route.path}: never 5xx; a body that isn't the route's is a 4xx and reaches no flow`,
      async () => {
        await fc.assert(
          fc.asyncProperty(bodies(route.fields), (sent) =>
            holds({
              sent,
              call: (request) => route.handler(request, deps),
              path: route.path,
              touches,
              documented: route.documented,
              // The documented body reaches its flow once.
              allowedTouches: () => ({ signed: 1 }),
            })
          ),
          propertyOptions(150)
        );
      },
      TIMEOUT_MS
    );
  }
});
