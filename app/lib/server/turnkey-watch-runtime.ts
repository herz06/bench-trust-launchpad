import "server-only";
import type { TurnkeyWebhookVerificationKey } from "@turnkey/crypto";
import { serverEnv } from "./env";
import { membersWithWallets } from "./turnkey-drift-sweep";
import { lineBudget } from "./turnkey-refusal-report";
import { createFloodCounter, type WebhookDependencies } from "./turnkey-watch";

/**
 * POST /api/turnkey/activity's dependencies for this server (turnkey-watch.ts):
 * Turnkey's webhook keys from its public key list, cached; which member a
 * sub-organization is, from Bench's database (each member's wallet opened
 * in memory, only the pairing of ids kept); the alerts into the log.
 */

/** Turnkey's public list of its webhook keys (features/webhooks/verify-signatures.mdx). */
export function webhookKeysUrl(apiUrl: string = serverEnv.TURNKEY_API_URL) {
  return `${apiUrl}/public/v1/discovery/webhooks/jwks`;
}

/** How long the key list is kept, and how often at most it is asked for again. */
const KEYS_FOR_MS = 60 * 60_000;
const KEYS_AGAIN_MS = 60_000;

/** Turnkey's webhook keys, as its key list gives them (a JSON Web Key Set of Ed25519 keys). */
export function webhookKeysOf(jwks: unknown): TurnkeyWebhookVerificationKey[] {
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
      typeof x !== "string"
    )
      return [];
    const publicKey = Buffer.from(x, "base64url").toString("hex");
    return publicKey.length === 64
      ? [{ keyId: kid, publicKey, algorithm: "ed25519" as const }]
      : [];
  });
}

/** The key list, kept for an hour; asked again for an unknown key at most once a minute. */
export function createWebhookKeys(
  fetchList: () => Promise<unknown> = async () => {
    const response = await fetch(webhookKeysUrl(), {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    return response.json();
  },
  now: () => number = () => performance.now()
) {
  let keys: TurnkeyWebhookVerificationKey[] | undefined;
  let readAt = -Infinity;
  return async (refresh: boolean) => {
    const at = now();
    const stale = at - readAt >= KEYS_FOR_MS || at < readAt;
    const again = refresh && at - readAt >= KEYS_AGAIN_MS;
    if (!keys || stale || again) {
      keys = webhookKeysOf(await fetchList());
      readAt = at;
    }
    return keys;
  };
}

/** Which member each sub-organization is: built from the database, again at most once a minute for one it doesn't know. */
export function createMemberDirectory(
  members: () => Promise<
    readonly { id: string; wallet: { turnkeySubOrganizationId: string } }[]
  > = () => membersWithWallets(),
  now: () => number = () => performance.now()
) {
  let bySubOrganization: Map<string, string> | undefined;
  let builtAt = -Infinity;
  const build = async () => {
    const map = new Map<string, string>();
    for (const member of await members())
      if (member.wallet.turnkeySubOrganizationId)
        map.set(member.wallet.turnkeySubOrganizationId, member.id);
    bySubOrganization = map;
    builtAt = now();
  };
  return async (subOrganizationId: string): Promise<string | null> => {
    if (!bySubOrganization) await build();
    let found = bySubOrganization!.get(subOrganizationId);
    const at = now();
    if (found === undefined && (at - builtAt >= 60_000 || at < builtAt)) {
      await build();
      found = bySubOrganization!.get(subOrganizationId);
    }
    return found ?? null;
  };
}

/** The event ids already seen, the newest `max` of them. */
export function createSeenEvents(max = 10_000) {
  const seen = new Set<string>();
  return (eventId: string): boolean => {
    if (seen.has(eventId)) return true;
    seen.add(eventId);
    if (seen.size > max) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    return false;
  };
}

const webhookKeys = createWebhookKeys();
const memberOf = createMemberDirectory();
const flood = createFloodCounter();
const seen = createSeenEvents();
/** The watcher's own notes: at most 60 a minute, so junk sent to the route can't flood the log. */
const note = lineBudget((line) => console.warn(line), 60);
let firstVerified = false;

/** The webhook's dependencies, with the route's `after` (Next's). */
export function turnkeyWebhookDependencies(
  after: (task: () => Promise<void>) => void
): WebhookDependencies {
  return {
    parentOrganizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
    sessionProfileId: serverEnv.TURNKEY_SESSION_PROFILE_ID,
    verificationKeys: webhookKeys,
    memberOf,
    later: (task) =>
      after(async () => {
        await task();
      }),
    alert: (line) => console.error(line),
    note,
    now: () => Date.now(),
    flood,
    seen,
    verified: () => {
      if (firstVerified) return;
      firstVerified = true;
      console.info(
        "[turnkey-watch] Turnkey's deliveries arrive and verify (the first of this process)"
      );
    },
  };
}
