/**
 * The check of a Turnkey webhook delivery's signature, for the watcher that
 * runs apart from Bench's site (deploy/watcher/worker.ts).
 *
 * Bench's site checks a delivery with Turnkey's own helper
 * (`@turnkey/crypto`: verifyTurnkeyWebhookSignature). That package's one
 * entry point pulls in code a Cloudflare Worker has no use for (X.509,
 * Borsh, a curve library), so the watcher has this port: the same checks in
 * the same order with the same reasons, and the signature itself checked by
 * the runtime's own Ed25519 (WebCrypto). A test holds the two together on
 * the same deliveries (webhook-signature.test.ts).
 *
 * What is signed is `v1.ed25519.<key id>.<timestamp>.<event id>.` followed
 * by the body's exact bytes. Nothing of a delivery is read before this has
 * passed.
 */

export type WebhookKey = {
  keyId: string;
  /** The Ed25519 public key, 64 hex digits. */
  publicKey: string;
  algorithm?: string;
};

export type WebhookVerification =
  | { ok: true; eventId: string; keyId: string; timestampMs: number }
  | { ok: false; reason: string; headerName?: string };

const HEADERS = {
  timestamp: "x-turnkey-timestamp",
  eventId: "x-turnkey-event-id",
  keyId: "x-turnkey-signature-key-id",
  algorithm: "x-turnkey-signature-algorithm",
  version: "x-turnkey-signature-version",
  signature: "x-turnkey-signature",
} as const;

const invalid = (reason: string, headerName?: string): WebhookVerification =>
  headerName ? { ok: false, reason, headerName } : { ok: false, reason };

/** `hex` as bytes if it is exactly `length` bytes of hex; else null. */
function bytesOfHex(
  hex: string,
  length: number
): Uint8Array<ArrayBuffer> | null {
  if (hex.length !== length * 2 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const bytes = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/**
 * Whether a delivery is Turnkey's: signed by one of `keys`, over these
 * headers and this body, at a time no further than `maxAgeMs` from `nowMs`.
 * Never throws: what doesn't verify is a reason, as Turnkey's helper gives
 * it.
 */
export async function verifyWebhookSignature(input: {
  headers: Headers;
  /** The body exactly as it came. */
  body: string;
  keys: readonly WebhookKey[];
  maxAgeMs: number;
  nowMs: number;
}): Promise<WebhookVerification> {
  const { headers, body, keys, maxAgeMs, nowMs } = input;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0)
    return invalid("invalid_max_timestamp_age");
  if (!Number.isFinite(nowMs)) return invalid("invalid_now");
  const read: Record<keyof typeof HEADERS, string> = {
    timestamp: "",
    eventId: "",
    keyId: "",
    algorithm: "",
    version: "",
    signature: "",
  };
  // In the order Turnkey's helper asks for them: the first one missing is named.
  for (const name of Object.keys(HEADERS) as (keyof typeof HEADERS)[]) {
    const value = headers.get(HEADERS[name]);
    if (value === null || value === "")
      return invalid("missing_header", HEADERS[name]);
    read[name] = value;
  }
  if (!/^[0-9]+$/.test(read.timestamp)) return invalid("invalid_timestamp");
  const timestampMs = Number(read.timestamp);
  if (!Number.isSafeInteger(timestampMs)) return invalid("invalid_timestamp");
  if (Math.abs(nowMs - timestampMs) > maxAgeMs)
    return invalid("stale_timestamp");
  if (read.version !== "v1") return invalid("unsupported_signature_version");
  if (read.algorithm !== "ed25519")
    return invalid("unsupported_signature_algorithm");
  const key = keys.find((candidate) => candidate.keyId === read.keyId);
  if (!key) return invalid("missing_key");
  if (key.algorithm !== undefined && key.algorithm !== "ed25519")
    return invalid("invalid_verification_key_algorithm");
  const publicKey = bytesOfHex(key.publicKey, 32);
  if (!publicKey) return invalid("invalid_verification_key");
  const signature = bytesOfHex(read.signature, 64);
  if (!signature) return invalid("invalid_signature");
  const encoder = new TextEncoder();
  const prefix = encoder.encode(
    `${read.version}.${read.algorithm}.${read.keyId}.${read.timestamp}.${read.eventId}.`
  );
  const bodyBytes = encoder.encode(body);
  const signed = new Uint8Array(
    new ArrayBuffer(prefix.length + bodyBytes.length)
  );
  signed.set(prefix, 0);
  signed.set(bodyBytes, prefix.length);
  let verified = false;
  try {
    const imported = await crypto.subtle.importKey(
      "raw",
      publicKey,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    verified = await crypto.subtle.verify(
      { name: "Ed25519" },
      imported,
      signature,
      signed
    );
  } catch {
    // A key or a signature the runtime won't take is one that doesn't verify.
    return invalid("invalid_signature");
  }
  if (!verified) return invalid("invalid_signature");
  return {
    ok: true,
    eventId: read.eventId,
    keyId: read.keyId,
    timestampMs,
  };
}

/**
 * Turnkey's webhook keys as its public key list gives them: a JSON Web Key
 * Set of Ed25519 keys (the site's reading, turnkey-watch-runtime.ts:
 * webhookKeysOf, without Node's Buffer).
 */
export function webhookKeysOfJwks(jwks: unknown): WebhookKey[] {
  const keys =
    jwks && typeof jwks === "object"
      ? (jwks as { keys?: unknown }).keys
      : undefined;
  if (!Array.isArray(keys)) return [];
  return keys.flatMap((key) => {
    if (!key || typeof key !== "object") return [];
    const { kid, kty, crv, x } = key as Record<string, unknown>;
    if (
      typeof kid !== "string" ||
      kty !== "OKP" ||
      crv !== "Ed25519" ||
      typeof x !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(x)
    )
      return [];
    let raw: string;
    try {
      raw = atob(x.replace(/-/g, "+").replace(/_/g, "/"));
    } catch {
      return [];
    }
    if (raw.length !== 32) return [];
    let publicKey = "";
    for (let i = 0; i < raw.length; i++)
      publicKey += raw.charCodeAt(i).toString(16).padStart(2, "0");
    return [{ keyId: kid, publicKey, algorithm: "ed25519" }];
  });
}
