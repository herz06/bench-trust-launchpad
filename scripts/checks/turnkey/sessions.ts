/**
 * Runnable checks K1, K2, K4 (in part), K5 (in part), K6 and K7 of the second
 * security review (2026-11-27; the plan's group E). On the user's TEST
 * Turnkey organization only: settings from `.env.turnkey-test` through
 * `~/.config/bench/turnkey-test/run.sh repo <worktree> <this file>`, never
 * `.env.local`. Every check works in scratch sub-organizations made here and
 * deleted at the end. Prints no key. Bench's own sign-in logs in with X
 * (OAUTH_LOGIN); here a sub-organization's root API key logs in with
 * STAMP_LOGIN, the same login activity without X.
 *
 * - K1 (H-09, H-10): does a login with `invalidateExisting` end the older
 *   session's key? Two logins under the profile; a read-write login, then a
 *   profile login; a key a read-write session made with CREATE_API_KEYS
 *   (expiry 3600 s, and "0"); and whether an expired session key is listed.
 * - K2 (H-10): what the root user's key list shows of keys made with expiry
 *   "0" and ten years.
 * - K4 (H-07): a read-write session (a login without the profile) exports
 *   the wallet; the parent key lists the OAuth 2.0 credentials, the
 *   sub-organizations, and a sub-organization's activities.
 * - K5 and K7 (H-12, H-38): what a profile session signs of version 1
 *   transactions that start with AdvanceNonceAccount but carry a lone
 *   priority-fee bit (with 0, 4 and 8 value bytes), an unknown mask bit, an
 *   unknown version or a cut message, and (the verification round's
 *   R-S001-V1) well-formed ones with masks 0b00100, 0b01000, 0b01100,
 *   0b10000, 0b11100 and 0b11111. Anything signed there is a finding.
 * - K6 (H-24): a profile session signs Bench's order-secret transaction; can
 *   the parent read the signed transaction back from the activities?
 * - K11 (2026-11-30): a profile session signs Bench's close as it is built
 *   since that day, a version 1 message whose config carries a priority
 *   fee: the first message of Bench's a member signs that does. Turnkey's
 *   docs say it reads version 1's config, the priority fee included
 *   (features/networks/solana-transactions); a refusal here would mean no
 *   owner can close. Runs with K5 and K6, or alone with `--only k11`: one
 *   signature of the organization's allowance.
 * - K8 (the passkey review's open point 1): two profile logins with
 *   `invalidateExisting` at the same moment (two devices at once): do both
 *   keys stay live? Three rounds.
 * - K10 (the verification round's N-18): what getUsers lists of a session
 *   key made with Bench's profile and of one made without it: whether its
 *   credential names the profile, which the drift check now requires.
 * - K9 (its open point 2): 75 s after a 60 s session, does the parent's
 *   `getUsers` (what the X step's drift check reads) still list the key, and
 *   with its creation time?
 *
 * Needs the profile Bench makes (`bench-signing-v3`) in the organization:
 * `scripts/turnkey-session-profile.ts --create` makes it. Exit code 0 when
 * every check ran; what each found is printed, since several are questions.
 */
import { Turnkey } from "@turnkey/sdk-server";
import { generateP256KeyPair } from "@turnkey/crypto";
import {
  address,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getAddressEncoder,
  getTransactionEncoder,
  pipe,
  appendTransactionMessageInstruction,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";
import {
  buildCloseSaleTransaction,
  CLOSE_SALE_BUDGET,
} from "../../../app/lib/close-sale/transactions";
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
} from "../../../app/lib/server/session-profile";
import { secretTransaction } from "../../../app/lib/trusted-sale/seal";
import { encodeV1, type V1 } from "../../../app/lib/testing/v1-wire";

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
type Client = ReturnType<typeof client>;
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
/** Turnkey's error text, cut short; it never holds a private key. */
const why = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const line = (check: string, text: string) =>
  console.log(`${check.padEnd(4)} ${text}`);
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const made: Array<{ id: string; root: Client }> = [];

/** A scratch sub-organization with one Solana wallet; its root user is an API key kept in memory. */
async function subOrganization(label: string) {
  const rootKey = generateP256KeyPair();
  const result = await parent.createSubOrganization({
    organizationId,
    subOrganizationName: `bench-review-check-${label}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    rootQuorumThreshold: 1,
    rootUsers: [
      {
        userName: "review check",
        apiKeys: [
          {
            apiKeyName: "review check root",
            publicKey: rootKey.publicKey,
            curveType: "API_KEY_CURVE_P256",
          },
        ],
        authenticators: [],
        oauthProviders: [],
      },
    ],
    wallet: {
      walletName: "review check",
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
  const id = result.subOrganizationId;
  const root = client(id, rootKey);
  made.push({ id, root });
  const { userId } = await root.getWhoami({ organizationId: id });
  return {
    id,
    root,
    userId,
    wallet: result.wallet!.addresses[0] as Address,
    walletId: result.wallet!.walletId,
  };
}

/** A session made by the root key's STAMP_LOGIN: with the profile, or read-write without it. */
async function login(
  sub: { id: string; root: Client },
  options: { profile?: string; invalidate: boolean; seconds?: string }
) {
  const key = generateP256KeyPair();
  const made = await sub.root.stampLogin({
    organizationId: sub.id,
    publicKey: key.publicKey,
    expirationSeconds: options.seconds ?? "900",
    invalidateExisting: options.invalidate,
    ...(options.profile ? { sessionProfileId: options.profile } : {}),
  });
  const token = (made as { session?: string }).session ?? "";
  const session = client(sub.id, key);
  // Turnkey knows a new session's key a moment later.
  for (let tries = 0; tries < 20; tries++) {
    try {
      await session.getWhoami({ organizationId: sub.id });
      break;
    } catch {
      await pause(500);
    }
  }
  return { key, session, token };
}

/** A session token's claims, from its middle part (a JWT); the token itself is never printed. */
function claims(token: string): Record<string, unknown> {
  const middle = token.split(".")[1] ?? "";
  try {
    return JSON.parse(
      Buffer.from(middle, "base64url").toString("utf8")
    ) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** An ordinary memo transaction from the wallet (version 0), unsigned, in hex. */
function memoTransaction(wallet: Address) {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(wallet, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash("11111111111111111111111111111111"),
          lastValidBlockHeight: 0n,
        },
        m
      ),
    (m) =>
      appendTransactionMessageInstruction(
        {
          programAddress: MEMO,
          data: new TextEncoder().encode("review check"),
        },
        m
      )
  );
  return Buffer.from(
    getTransactionEncoder().encode(compileTransaction(message))
  ).toString("hex");
}

/** "signs" or "refused: …": what `session` does with `hex`. */
async function signs(
  session: Client,
  sub: string,
  wallet: Address,
  hex: string
) {
  try {
    await session.signTransaction({
      organizationId: sub,
      signWith: wallet,
      unsignedTransaction: hex,
      type: "TRANSACTION_TYPE_SOLANA",
    });
    return "signs";
  } catch (error) {
    return `refused: ${why(error)}`;
  }
}

/** The root user's API keys, as Turnkey lists them. */
async function keys(sub: { id: string; root: Client; userId: string }) {
  const { apiKeys } = await sub.root.getApiKeys({
    organizationId: sub.id,
    userId: sub.userId,
  });
  return apiKeys;
}

/** A version 1 transaction that starts with AdvanceNonceAccount, with `mask` and value bytes as given. */
/**
 * Every value a mask names, well formed (the verification round's
 * R-S001-V1): the priority fee's u64 for both its bits, then the compute
 * unit limit, the loaded data's limit and the heap, a u32 each.
 */
function configFor(mask: number): V1["config"] {
  return {
    ...((mask & 0b11) === 0b11 ? { priorityFee: 1n } : {}),
    ...(mask & 0b100 ? { computeUnitLimit: 200_000 } : {}),
    ...(mask & 0b1000 ? { loadedAccountsDataSizeLimit: 64 * 1024 } : {}),
    ...(mask & 0b10000 ? { heapSize: 32 * 1024 } : {}),
  };
}

function nonceFirstV1(
  wallet: Address,
  mask: number,
  values: "none" | "u32" | "u64" | "all"
) {
  const a = getAddressEncoder();
  const tx: V1 = {
    header: { signers: 1, readonlySigners: 0, readonlyNonSigners: 3 },
    configMask: mask,
    config:
      values === "all"
        ? configFor(mask)
        : values === "u32"
          ? { computeUnitLimit: 200_000 }
          : values === "u64"
            ? { priorityFee: 1n }
            : {},
    lifetime: new Uint8Array(32).fill(7),
    accounts: [
      new Uint8Array(a.encode(wallet)),
      new Uint8Array(
        a.encode(address("Dest1111111111111111111111111111111111111111"))
      ),
      new Uint8Array(
        a.encode(address("SysvarRecentB1ockHashes11111111111111111111"))
      ),
      new Uint8Array(a.encode(address("11111111111111111111111111111111"))),
      new Uint8Array(a.encode(MEMO)),
    ],
    instructions: [
      { program: 3, accounts: [1, 2, 0], data: Uint8Array.of(4, 0, 0, 0) },
      {
        program: 4,
        accounts: [],
        data: new TextEncoder().encode("review check"),
      },
    ],
    signatures: [new Uint8Array(64)],
  };
  return encodeV1(tx);
}

async function main() {
  const { sessionProfiles } = await parent.getSessionProfiles({
    organizationId,
  });
  const profile = sessionProfiles.find(
    (p) =>
      p.sessionProfileName === SESSION_PROFILE_NAME &&
      p.scope === SESSION_PROFILE_SCOPE
  );
  if (!profile) {
    console.error(
      `No "${SESSION_PROFILE_NAME}" profile with Bench's scope here: make it with scripts/turnkey-session-profile.ts --create.`
    );
    process.exit(2);
  }
  const profileId = profile.sessionProfileId;
  line("", `profile "${SESSION_PROFILE_NAME}" found`);
  // `--only k1,k4,…` runs those checks alone (K2 runs with K1).
  const onlyAt = process.argv.indexOf("--only");
  const want = (check: string) =>
    onlyAt < 0 || process.argv[onlyAt + 1].split(",").includes(check);
  if (want("k1")) {
    // K1 (a): two logins under the profile.
    const a = await subOrganization("k1a");
    const first = await login(a, { profile: profileId, invalidate: true });
    const second = await login(a, { profile: profileId, invalidate: true });
    line(
      "K1a",
      `after a second profile login with invalidateExisting, the first session ${await signs(first.session, a.id, a.wallet, memoTransaction(a.wallet))}; the second ${await signs(second.session, a.id, a.wallet, memoTransaction(a.wallet))}`
    );
    const listedA = (await keys(a)).map((k) => k.credential.publicKey);
    line(
      "K1a",
      `the key list holds the first session's key: ${listedA.includes(first.key.publicKey)}; the second's: ${listedA.includes(second.key.publicKey)}`
    );

    // K1 (b): a read-write login, then a profile login.
    const b = await subOrganization("k1b");
    const readWrite = await login(b, { invalidate: false });
    const after = await login(b, { profile: profileId, invalidate: true });
    line(
      "K1b",
      `after a profile login with invalidateExisting, the earlier read-write session ${await signs(readWrite.session, b.id, b.wallet, memoTransaction(b.wallet))}; the new one ${await signs(after.session, b.id, b.wallet, memoTransaction(b.wallet))}`
    );

    // K1 (c) and K2: keys a read-write session makes, and a login after them.
    const c = await subOrganization("k1c");
    const writer = await login(c, { invalidate: false });
    const made3600 = generateP256KeyPair();
    const made0 = generateP256KeyPair();
    const madeDecade = generateP256KeyPair();
    for (const [key, seconds] of [
      [made3600, "3600"],
      [made0, "0"],
      [madeDecade, String(10 * 365 * 24 * 3600)],
    ] as const) {
      try {
        await writer.session.createApiKeys({
          organizationId: c.id,
          userId: c.userId,
          apiKeys: [
            {
              apiKeyName: `made ${seconds}`,
              publicKey: key.publicKey,
              curveType: "API_KEY_CURVE_P256",
              expirationSeconds: seconds,
            },
          ],
        });
        line("K2", `a read-write session made a key with expiry "${seconds}"`);
      } catch (error) {
        line(
          "K2",
          `a read-write session can't make a key with expiry "${seconds}": ${why(error)}`
        );
      }
    }
    for (const listed of await keys(c)) {
      const which =
        listed.credential.publicKey === made3600.publicKey
          ? "3600"
          : listed.credential.publicKey === made0.publicKey
            ? "0"
            : listed.credential.publicKey === madeDecade.publicKey
              ? "ten years"
              : null;
      if (which)
        line(
          "K2",
          `listed: the key made with expiry ${which}: name "${listed.apiKeyName}", created ${listed.createdAt?.seconds ?? "?"}, expiry ${listed.expirationSeconds ?? "none shown"}`
        );
    }
    await login(c, { profile: profileId, invalidate: true });
    for (const [key, seconds] of [
      [made3600, "3600"],
      [made0, "0"],
      [madeDecade, "ten years"],
    ] as const) {
      line(
        "K1c",
        `after a profile login with invalidateExisting, the key made with expiry ${seconds} ${await signs(client(c.id, key), c.id, c.wallet, memoTransaction(c.wallet))}`
      );
    }

    // K1 (d): is an expired session key still listed?
    const d = await subOrganization("k1d");
    const short = await login(d, {
      profile: profileId,
      invalidate: true,
      seconds: "60",
    });
    await pause(70_000);
    const listedD = (await keys(d)).map((k) => k.credential.publicKey);
    line(
      "K1d",
      `70 s after a 60 s session began, its key is listed: ${listedD.includes(short.key.publicKey)}; it ${await signs(short.session, d.id, d.wallet, memoTransaction(d.wallet))}`
    );
  }

  if (want("token")) {
    // What a profile session's token carries, for the server's check of it
    // (H-12): its session_type and scope must be Bench's profile name and scope.
    const t = await subOrganization("token");
    const profiled = await login(t, { profile: profileId, invalidate: true });
    const seen = claims(profiled.token);
    line(
      "TOK",
      `the token's claims: ${Object.keys(seen).sort().join(", ") || "none read"}`
    );
    line(
      "TOK",
      `session_type ${JSON.stringify(seen.session_type)}: ${seen.session_type === SESSION_PROFILE_NAME ? "= Bench's profile name" : "NOT Bench's profile name"}`
    );
    line(
      "TOK",
      `scope ${seen.scope === SESSION_PROFILE_SCOPE ? "= Bench's SESSION_PROFILE_SCOPE" : `NOT Bench's: ${JSON.stringify(seen.scope)}`}`
    );
    const own = (await keys(t)).find(
      (k) => k.credential.publicKey === profiled.key.publicKey
    );
    line(
      "TOK",
      `the session key's credential type: ${own?.credential.type ?? "not listed"}`
    );
  }

  if (want("k4")) {
    // K4 (in part): an export from a fresh read-write session, and what the parent key reads.
    const e = await subOrganization("k4");
    const exporter = await login(e, { invalidate: false });
    try {
      const target = generateP256KeyPair();
      const exported = await exporter.session.exportWallet({
        organizationId: e.id,
        walletId: e.walletId,
        targetPublicKey: target.publicKeyUncompressed,
      });
      line(
        "K4",
        `a read-write session exports the wallet: ${exported.exportBundle ? "yes, a bundle came back" : "no bundle"}`
      );
    } catch (error) {
      line("K4", `a read-write session can't export the wallet: ${why(error)}`);
    }
    try {
      const { oauth2Credentials } = await parent.listOauth2Credentials({
        organizationId,
      });
      line(
        "K4",
        `the parent key lists ${oauth2Credentials.length} OAuth 2.0 credential(s)`
      );
    } catch (error) {
      line(
        "K4",
        `the parent key can't list OAuth 2.0 credentials: ${why(error)}`
      );
    }
    try {
      const { organizationIds } = await parent.getSubOrgIds({ organizationId });
      line(
        "K4",
        `the parent key lists ${organizationIds.length} sub-organization(s)`
      );
    } catch (error) {
      line("K4", `the parent key can't list sub-organizations: ${why(error)}`);
    }
    try {
      const { activities } = await parent.getActivities({
        organizationId: e.id,
      });
      line(
        "K4",
        `the parent key reads ${activities.length} activities of a sub-organization (${[...new Set(activities.map((x) => x.type))].join(", ")})`
      );
    } catch (error) {
      line(
        "K4",
        `the parent key can't read a sub-organization's activities: ${why(error)}`
      );
    }
  }

  if (want("k5") || want("k6") || want("k11")) {
    // K5 and K7: nonce-first version 1 transactions with odd masks, to a profile session.
    // `--only k11` signs the close alone: one signature of the organization's allowance.
    const k = await subOrganization("k5");
    const signer = await login(k, { profile: profileId, invalidate: true });
    const variants: Array<[string, Uint8Array]> = [
      [
        "both priority-fee bits, 8 bytes (a well-formed fee; control)",
        nonceFirstV1(k.wallet, 0b11, "u64"),
      ],
      [
        "the low priority-fee bit alone, no value",
        nonceFirstV1(k.wallet, 0b01, "none"),
      ],
      [
        "the low priority-fee bit alone, 4 bytes",
        nonceFirstV1(k.wallet, 0b01, "u32"),
      ],
      [
        "the low priority-fee bit alone, 8 bytes",
        nonceFirstV1(k.wallet, 0b01, "u64"),
      ],
      [
        "the high priority-fee bit alone, no value",
        nonceFirstV1(k.wallet, 0b10, "none"),
      ],
      [
        "the high priority-fee bit alone, 4 bytes",
        nonceFirstV1(k.wallet, 0b10, "u32"),
      ],
      [
        "the high priority-fee bit alone, 8 bytes",
        nonceFirstV1(k.wallet, 0b10, "u64"),
      ],
      [
        "an unknown mask bit (0b100000)",
        nonceFirstV1(k.wallet, 0b100000, "none"),
      ],
      // The verification round's R-S001-V1: well-formed messages with the
      // other settings a version 1 message can carry, each value present.
      ...[0b00100, 0b01000, 0b01100, 0b10000, 0b11100, 0b11111].map(
        (mask): [string, Uint8Array] => [
          `well formed, mask 0b${mask.toString(2).padStart(5, "0")} with every value it names`,
          nonceFirstV1(k.wallet, mask, "all"),
        ]
      ),
    ];
    const plain = nonceFirstV1(k.wallet, 0, "none");
    variants.push([
      "an unknown version (0x82)",
      Uint8Array.of(0x82, ...plain.subarray(1)),
    ]);
    variants.push([
      "a message cut short by 10 bytes",
      plain.subarray(0, plain.length - 64 - 10),
    ]);
    for (const [what, bytes] of want("k5") ? variants : []) {
      const result = await signs(
        signer.session,
        k.id,
        k.wallet,
        Buffer.from(bytes).toString("hex")
      );
      line(
        result === "signs" ? "K5!" : "K5",
        `nonce first, ${what}: ${result}`
      );
    }

    // K6: the order secret (the kind a new deposit signs: v2, a first
    // sale's round), then the parent's view of the activities.
    const secretHex = Buffer.from(
      secretTransaction(
        address("So11111111111111111111111111111111111111112"),
        k.wallet,
        { version: 2, round: 0n }
      )
    ).toString("hex");
    if (want("k6"))
      line(
        "K6",
        `a profile session signing Bench's order-secret transaction: ${await signs(signer.session, k.id, k.wallet, secretHex)}`
      );
    // K11: Bench's close for this wallet, as prepare builds it (the payer
    // here is a stand-in: only the member's signature is asked for).
    const close = await buildCloseSaleTransaction({
      benchPayer: address("So11111111111111111111111111111111111111112"),
      owner: k.wallet,
      lifetime: {
        blockhash: blockhash("11111111111111111111111111111111"),
        lastValidBlockHeight: 0n,
      },
      config: CLOSE_SALE_BUDGET,
    });
    const closeResult = await signs(
      signer.session,
      k.id,
      k.wallet,
      Buffer.from(getTransactionEncoder().encode(close)).toString("hex")
    );
    line(
      closeResult === "signs" ? "K11" : "K11!",
      `a profile session signing Bench's close, version 1 with its priority fee of ${CLOSE_SALE_BUDGET.priorityFeeLamports} lamports: ${closeResult}`
    );
    if (want("k6"))
      try {
        const { activities } = await parent.getActivities({
          organizationId: k.id,
        });
        const signed = activities.filter((x) =>
          x.type.includes("SIGN_TRANSACTION")
        );
        const withResult = signed.filter((x) =>
          JSON.stringify(x.result ?? {}).includes("signedTransaction")
        );
        line(
          "K6",
          `the parent key reads ${activities.length} activities of the sub-organization; ${signed.length} sign activities, ${withResult.length} with the signed transaction in them`
        );
      } catch (error) {
        line(
          "K6",
          `the parent key can't read the sub-organization's activities: ${why(error)}`
        );
      }
  }
  if (want("k8")) {
    // K8 (the passkey review's open point 1): two profile logins with
    // invalidateExisting at the same moment, as two devices signing in at
    // once. If both keys stay live, the X step's one-live-key rule refuses
    // that member's every later sign-in until one key expires.
    for (let round = 1; round <= 3; round++) {
      const s = await subOrganization(`k8-${round}`);
      const both = await Promise.all([
        login(s, { profile: profileId, invalidate: true }),
        login(s, { profile: profileId, invalidate: true }),
      ]);
      const live: string[] = [];
      for (const [at, { session }] of both.entries()) {
        try {
          await session.getWhoami({ organizationId: s.id });
          live.push(`login ${at + 1} live`);
        } catch (error) {
          live.push(`login ${at + 1} ${why(error)}`);
        }
      }
      const { users } = await parent.getUsers({ organizationId: s.id });
      const sessionKeys = (users[0]?.apiKeys ?? []).filter(
        (key) => key.apiKeyName !== "review check root"
      );
      line(
        "K8",
        `round ${round}: two logins at once: ${live.join("; ")}; the parent's getUsers lists ${sessionKeys.length} session key(s)`
      );
    }
  }
  if (want("k9")) {
    // K9 (the passkey review's open point 2): what getUsers, which the X
    // step's drift check reads with the parent key, says of a session key
    // after it expired: still listed, and with its creation time?
    const s = await subOrganization("k9");
    const { session } = await login(s, {
      profile: profileId,
      invalidate: true,
      seconds: "60",
    });
    await pause(75_000);
    let after: string;
    try {
      await session.getWhoami({ organizationId: s.id });
      after = "still authenticates";
    } catch (error) {
      after = why(error);
    }
    const { users } = await parent.getUsers({ organizationId: s.id });
    for (const key of users[0]?.apiKeys ?? []) {
      if (key.apiKeyName === "review check root") continue;
      line(
        "K9",
        `75 s after a 60 s session: the session key ${after}; getUsers lists it with createdAt.seconds ${key.createdAt?.seconds ?? "missing"}, expirationSeconds ${key.expirationSeconds ?? "missing"}, credential ${key.credential?.type ?? "missing"}`
      );
    }
  }
  if (want("k10")) {
    // K10 (the verification round's N-18, its [VERIFY]): what getUsers lists
    // of a session key made under Bench's profile, and of one made without
    // it: its credential's fields, its type and the profile it names. Since
    // round 3 the X step's drift check (turnkey-wallet.ts:
    // assertOnlyBenchCredentials) counts a live key only as a login whose
    // credential names Bench's profile: if Turnkey lists no profile here,
    // that rule would refuse every returning member.
    const s = await subOrganization("k10");
    await login(s, { profile: profileId, invalidate: false, seconds: "300" });
    await login(s, { invalidate: false, seconds: "300" });
    const { users } = await parent.getUsers({ organizationId: s.id });
    for (const key of users[0]?.apiKeys ?? []) {
      if (key.apiKeyName === "review check root") continue;
      const credential = (key.credential ?? {}) as Record<string, unknown>;
      const profile =
        credential.sessionProfileId === undefined ||
        credential.sessionProfileId === ""
          ? "none listed"
          : credential.sessionProfileId === profileId
            ? "Bench's profile"
            : "another profile";
      line(
        "K10",
        `a session key: credential fields ${JSON.stringify(Object.keys(credential).sort())}, type ${String(credential.type ?? "missing")}, profile ${profile}, expirationSeconds ${key.expirationSeconds ?? "missing"}`
      );
    }
  }
}

main()
  .catch((error: unknown) => {
    console.error(`stopped: ${why(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const { id, root } of made) {
      try {
        await root.deleteSubOrganization({
          organizationId: id,
          deleteWithoutExport: true,
        });
      } catch (error) {
        console.log(`note: the sub-organization ${id} stays: ${why(error)}`);
      }
    }
    console.log(`deleted ${made.length} scratch sub-organization(s)`);
  });
