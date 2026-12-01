import "../server/test-env";
import { describe, expect, test } from "bun:test";
import { verifyTurnkeyWebhookSignature } from "@turnkey/crypto";
import { webhookKeysOf } from "../server/turnkey-watch-runtime";
import {
  verifyWebhookSignature,
  webhookKeysOfJwks,
  type WebhookKey,
} from "./webhook-signature";

const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const NOW = 1_800_000_000_000;
const MAX_AGE = 5 * 60_000;

/** A webhook key pair as Turnkey holds one: Ed25519. */
async function keyPair(keyId: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicKey = hex(
    new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  );
  return { keyId, publicKey, privateKey: pair.privateKey };
}

/** A delivery signed as Turnkey signs one; `over` replaces a header afterwards. */
async function delivery(
  key: Awaited<ReturnType<typeof keyPair>>,
  body: string,
  over: Record<string, string | null> = {},
  timestamp = String(NOW - 1_000)
) {
  const eventId = "event-1";
  const signed = new TextEncoder().encode(
    `v1.ed25519.${key.keyId}.${timestamp}.${eventId}.${body}`
  );
  const signature = hex(
    new Uint8Array(
      await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, signed)
    )
  );
  const headers = new Headers({
    "x-turnkey-timestamp": timestamp,
    "x-turnkey-event-id": eventId,
    "x-turnkey-signature-key-id": key.keyId,
    "x-turnkey-signature-algorithm": "ed25519",
    "x-turnkey-signature-version": "v1",
    "x-turnkey-signature": signature,
  });
  for (const [name, value] of Object.entries(over))
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  return { headers, body };
}

/** What Turnkey's own helper and the watcher's port each say of one delivery. */
async function both(
  sent: { headers: Headers; body: string },
  keys: WebhookKey[],
  nowMs = NOW,
  maxAgeMs = MAX_AGE
) {
  const theirs = verifyTurnkeyWebhookSignature({
    headers: sent.headers,
    body: sent.body,
    verificationKeys: keys as Parameters<
      typeof verifyTurnkeyWebhookSignature
    >[0]["verificationKeys"],
    maxTimestampAgeMs: maxAgeMs,
    nowMs,
  });
  const ours = await verifyWebhookSignature({
    headers: sent.headers,
    body: sent.body,
    keys,
    maxAgeMs,
    nowMs,
  });
  return { theirs, ours };
}

describe("the watcher's check of a delivery's signature, held against Turnkey's own helper", () => {
  test("a delivery signed by one of the keys verifies, with the same answer from both", async () => {
    const key = await keyPair("key-1");
    const other = await keyPair("key-0");
    const body = JSON.stringify({
      activity: { id: "a", type: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2" },
      note: "ünïcödé ✓",
    });
    const { theirs, ours } = await both(await delivery(key, body), [
      other,
      key,
    ]);
    expect(theirs).toEqual({
      ok: true,
      eventId: "event-1",
      keyId: "key-1",
      timestampMs: NOW - 1_000,
    });
    expect(ours).toEqual(theirs);
  });

  test("whatever doesn't verify is refused by both, for the same reason", async () => {
    const key = await keyPair("key-1");
    const stranger = await keyPair("key-1");
    const body = '{"activity":{"id":"a"}}';
    const good = await delivery(key, body);
    const keys = [key];
    const flipped = good.headers.get("x-turnkey-signature")!;
    const tampered = `${flipped.slice(0, -2)}${flipped.endsWith("00") ? "01" : "00"}`;
    const cases: [
      string,
      { headers: Headers; body: string },
      WebhookKey[],
      number?,
      number?,
    ][] = [
      ["a body changed by one byte", { ...good, body: `${body} ` }, keys],
      [
        "a signature changed",
        await delivery(key, body, { "x-turnkey-signature": tampered }),
        keys,
      ],
      ["another key under the same id", good, [stranger]],
      [
        "an event id changed",
        await delivery(key, body, { "x-turnkey-event-id": "event-2" }),
        keys,
      ],
      [
        "a timestamp changed",
        await delivery(key, body, {
          "x-turnkey-timestamp": String(NOW - 2_000),
        }),
        keys,
      ],
      [
        "a key id that isn't on the list",
        await delivery(key, body, { "x-turnkey-signature-key-id": "key-9" }),
        keys,
      ],
      ["no key at all", good, []],
      ["too old", good, keys, NOW + MAX_AGE],
      ["from the future", good, keys, NOW - MAX_AGE - 2_000],
      [
        "a timestamp that is no number",
        await delivery(key, body, { "x-turnkey-timestamp": "12a" }),
        keys,
      ],
      [
        "a timestamp past every number",
        await delivery(key, body, { "x-turnkey-timestamp": "9".repeat(30) }),
        keys,
      ],
      [
        "another version",
        await delivery(key, body, { "x-turnkey-signature-version": "v2" }),
        keys,
      ],
      [
        "another algorithm",
        await delivery(key, body, { "x-turnkey-signature-algorithm": "ecdsa" }),
        keys,
      ],
      [
        "a signature too short",
        await delivery(key, body, { "x-turnkey-signature": "abcd" }),
        keys,
      ],
      [
        "a signature that is no hex",
        await delivery(key, body, { "x-turnkey-signature": "zz".repeat(64) }),
        keys,
      ],
      ["a key of another algorithm", good, [{ ...key, algorithm: "p256" }]],
      [
        "a key too short",
        good,
        [{ keyId: "key-1", publicKey: "ab".repeat(31) }],
      ],
      ["a replay window that is no number", good, keys, NOW, Number.NaN],
      ["a negative replay window", good, keys, NOW, -1],
      ["a clock that is no number", good, keys, Number.POSITIVE_INFINITY],
      ...(
        [
          "x-turnkey-timestamp",
          "x-turnkey-event-id",
          "x-turnkey-signature-key-id",
          "x-turnkey-signature-algorithm",
          "x-turnkey-signature-version",
          "x-turnkey-signature",
        ] as const
      ).flatMap((name) => [
        [
          `without ${name}`,
          {
            headers: (() => {
              const h = new Headers(good.headers);
              h.delete(name);
              return h;
            })(),
            body,
          },
          keys,
        ] as [string, { headers: Headers; body: string }, WebhookKey[]],
        [
          `with an empty ${name}`,
          {
            headers: (() => {
              const h = new Headers(good.headers);
              h.set(name, "");
              return h;
            })(),
            body,
          },
          keys,
        ] as [string, { headers: Headers; body: string }, WebhookKey[]],
      ]),
    ];
    const reasons = new Set<string>();
    for (const [what, sent, with_, nowMs, maxAgeMs] of cases) {
      const { theirs, ours } = await both(sent, with_, nowMs, maxAgeMs);
      expect([what, theirs.ok]).toEqual([what, false]);
      expect([what, ours]).toEqual([what, theirs as typeof ours]);
      if (!ours.ok) reasons.add(ours.reason);
    }
    // Every reason Turnkey's helper has was met, bar none.
    expect([...reasons].sort()).toEqual([
      "invalid_max_timestamp_age",
      "invalid_now",
      "invalid_signature",
      "invalid_timestamp",
      "invalid_verification_key",
      "invalid_verification_key_algorithm",
      "missing_header",
      "missing_key",
      "stale_timestamp",
      "unsupported_signature_algorithm",
      "unsupported_signature_version",
    ]);
  });

  test("the edge of the replay window is the same edge", async () => {
    const key = await keyPair("key-1");
    const good = await delivery(key, "{}");
    for (const nowMs of [
      NOW - 1_000 + MAX_AGE,
      NOW - 1_000 + MAX_AGE + 1,
      NOW - 1_000 - MAX_AGE,
      NOW - 1_000 - MAX_AGE - 1,
    ]) {
      const { theirs, ours } = await both(good, [key], nowMs);
      expect([nowMs, ours]).toEqual([nowMs, theirs as typeof ours]);
    }
    expect((await both(good, [key], NOW - 1_000 + MAX_AGE)).ours.ok).toBe(true);
    expect((await both(good, [key], NOW - 1_000 + MAX_AGE + 1)).ours.ok).toBe(
      false
    );
  });

  test("Turnkey's key list is read as the site reads it", () => {
    const x = Buffer.from(new Uint8Array(32).fill(7)).toString("base64url");
    const lists: unknown[] = [
      { keys: [{ kid: "a", kty: "OKP", crv: "Ed25519", x }] },
      {
        keys: [
          { kid: "a", kty: "OKP", crv: "Ed25519", x },
          { kid: "b", kty: "EC", crv: "P-256", x },
          { kid: "c", kty: "OKP", crv: "X25519", x },
          { kid: 7, kty: "OKP", crv: "Ed25519", x },
          { kid: "short", kty: "OKP", crv: "Ed25519", x: "AAAA" },
          { kid: "junk", kty: "OKP", crv: "Ed25519", x: "not base64!" },
          null,
          "text",
        ],
      },
      { keys: "none" },
      {},
      null,
      "text",
    ];
    for (const list of lists)
      expect(webhookKeysOfJwks(list)).toEqual(webhookKeysOf(list));
    expect(webhookKeysOfJwks(lists[1])).toEqual([
      { keyId: "a", publicKey: "07".repeat(32), algorithm: "ed25519" },
    ]);
  });
});
