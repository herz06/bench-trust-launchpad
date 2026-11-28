/**
 * Runnable check K3 of the second security review (2026-11-27; the plan's
 * group E; for H-02: one member's session using up Turnkey's budget for
 * everyone). On the user's TEST Turnkey organization only, through
 * `~/.config/bench/turnkey-test/run.sh repo <worktree> <this file>`.
 *
 * In a scratch sub-organization (deleted at the end), session A asks
 * `getWallets` 5 times a second for 60 s, while session B and the parent key
 * each ask once a second. It counts each caller's answers by kind: whether
 * Turnkey limits per key, per sub-organization or per organization. Reads
 * only: no signature, so it runs even while signing is over its quota (the
 * quota half of K3 waits for that). Prints no key.
 */
import { Turnkey } from "@turnkey/sdk-server";
import { generateP256KeyPair } from "@turnkey/crypto";

const organizationId = process.env.TURNKEY_ORGANIZATION_ID ?? "";
const apiPublicKey = process.env.TURNKEY_API_PUBLIC_KEY ?? "";
const apiPrivateKey = process.env.TURNKEY_API_PRIVATE_KEY ?? "";
const apiBaseUrl = (
  process.env.TURNKEY_API_URL || "https://api.turnkey.com"
).replace(/\/+$/, "");
if (!organizationId || !apiPublicKey || !apiPrivateKey) {
  console.error(
    "Missing TURNKEY_ORGANIZATION_ID, TURNKEY_API_PUBLIC_KEY or TURNKEY_API_PRIVATE_KEY."
  );
  process.exit(2);
}
type Key = { publicKey: string; privateKey: string };
const client = (organization: string, key: Key) =>
  new Turnkey({
    apiBaseUrl,
    defaultOrganizationId: organization,
    apiPublicKey: key.publicKey,
    apiPrivateKey: key.privateKey,
  }).apiClient();
const parent = client(organizationId, {
  publicKey: apiPublicKey,
  privateKey: apiPrivateKey,
});
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function main() {
  const rootKey = generateP256KeyPair();
  const made = await parent.createSubOrganization({
    organizationId,
    subOrganizationName: `bench-review-limits-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    rootQuorumThreshold: 1,
    rootUsers: [
      {
        userName: "limits check",
        apiKeys: [
          {
            apiKeyName: "limits check root",
            publicKey: rootKey.publicKey,
            curveType: "API_KEY_CURVE_P256",
          },
        ],
        authenticators: [],
        oauthProviders: [],
      },
    ],
    wallet: {
      walletName: "limits check",
      accounts: [
        {
          curve: "CURVE_ED25519",
          pathFormat: "PATH_FORMAT_BIP32",
          path: "m/44'/501'/0'/0'",
          addressFormat: "ADDRESS_FORMAT_SOLANA",
        },
      ],
    },
  });
  const sub = made.subOrganizationId;
  const root = client(sub, rootKey);
  try {
    const session = async () => {
      const key = generateP256KeyPair();
      await root.stampLogin({
        organizationId: sub,
        publicKey: key.publicKey,
        expirationSeconds: "900",
        invalidateExisting: false,
      });
      await pause(1500);
      return client(sub, key);
    };
    const a = await session();
    const b = await session();
    const counts: Record<string, Record<string, number>> = {
      "session A (5/s)": {},
      "session B (1/s)": {},
      "parent (1/s)": {},
    };
    const tally = async (who: string, call: () => Promise<unknown>) => {
      let kind = "ok";
      try {
        await call();
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        kind = /429|rate|too many|exhaust/i.test(text)
          ? "limited"
          : `error: ${text.slice(0, 60)}`;
      }
      counts[who][kind] = (counts[who][kind] ?? 0) + 1;
    };
    const end = Date.now() + 60_000;
    const loop = async (
      who: string,
      every: number,
      call: () => Promise<unknown>
    ) => {
      while (Date.now() < end) {
        void tally(who, call);
        await pause(every);
      }
    };
    await Promise.all([
      loop("session A (5/s)", 200, () => a.getWallets({ organizationId: sub })),
      loop("session B (1/s)", 1000, () =>
        b.getWallets({ organizationId: sub })
      ),
      loop("parent (1/s)", 1000, () => parent.getWallets({ organizationId })),
    ]);
    await pause(3000);
    for (const [who, kinds] of Object.entries(counts))
      console.log(
        `K3  ${who}: ${Object.entries(kinds)
          .map(([k, n]) => `${n} ${k}`)
          .join(", ")}`
      );
  } finally {
    try {
      await root.deleteSubOrganization({
        organizationId: sub,
        deleteWithoutExport: true,
      });
      console.log("deleted the scratch sub-organization");
    } catch {
      console.log(`note: the sub-organization ${sub} stays`);
    }
  }
}

main().catch((error: unknown) => {
  console.error(
    `stopped: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`
  );
  process.exit(1);
});
