import { describe, expect, test } from "bun:test";
import { generateKeyPair, signBytes } from "@solana/kit";
import "./test-env";
import {
  activityOfDelivery,
  classifyActivity,
  createFloodCounter,
  handleTurnkeyWebhook,
  SIGNING_FLOOD_COUNT,
  SIGNING_FLOOD_MS,
  WEBHOOK_MAX_BYTES,
  type WatchedActivity,
  type WebhookDependencies,
} from "./turnkey-watch";
import {
  createMemberDirectory,
  createSeenEvents,
  createWebhookKeys,
  webhookKeysOf,
  webhookKeysUrl,
} from "./turnkey-watch-runtime";

// The go-live watcher (turnkey-watch.ts; the verification round's R-H-07 and
// N01-X1): Turnkey's signed deliveries of activities, read for what Bench
// never does in a member's organization.

const PARENT = "00000000-0000-4000-8000-0000000000aa";
const PROFILE = "11111111-1111-4111-8111-1111111111bb";
const SUB = "22222222-2222-4222-8222-2222222222cc";
const MEMBER = "33333333-3333-4333-8333-3333333333dd";
const bench = { parentOrganizationId: PARENT, sessionProfileId: PROFILE };

const activity = (
  type: string,
  overrides: Partial<WatchedActivity> = {}
): WatchedActivity => ({
  id: "activity-1",
  organizationId: SUB,
  type: `ACTIVITY_TYPE_${type}`,
  status: "ACTIVITY_STATUS_COMPLETED",
  ...overrides,
});

describe("what the watcher makes of an activity", () => {
  test("Bench's own pass quietly: its sessions' logins and signatures, its sign-ins' and sign-ups' in the parent", () => {
    expect(
      classifyActivity(
        activity("OAUTH_LOGIN", { sessionProfileId: PROFILE }),
        bench
      )
    ).toEqual({ kind: "quiet" });
    expect(classifyActivity(activity("SIGN_TRANSACTION_V2"), bench)).toEqual({
      kind: "signature",
      organizationId: SUB,
    });
    // The X exchange's two steps, refused too: a code X didn't take.
    for (const type of [
      "INIT_OAUTH2_AUTHENTICATE",
      "OAUTH2_AUTHENTICATE_V2",
      "CREATE_SUB_ORGANIZATION_V7",
    ])
      for (const status of [
        "ACTIVITY_STATUS_COMPLETED",
        "ACTIVITY_STATUS_FAILED",
      ])
        expect(
          classifyActivity(
            activity(type, { organizationId: PARENT, status }),
            bench
          )
        ).toEqual({ kind: "quiet" });
    // Not done yet, or a refused signature: nothing to say.
    for (const status of ["ACTIVITY_STATUS_CREATED", "ACTIVITY_STATUS_PENDING"])
      expect(
        classifyActivity(activity("EXPORT_WALLET", { status }), bench)
      ).toEqual({ kind: "quiet" });
    expect(
      classifyActivity(
        activity("SIGN_TRANSACTION_V2", { status: "ACTIVITY_STATUS_FAILED" }),
        bench
      )
    ).toEqual({ kind: "quiet" });
  });

  test("an export, a new key, a login without Bench's profile, a new way in, anything else: alerts, done or refused", () => {
    const what = (a: WatchedActivity) => {
      const finding = classifyActivity(a, bench);
      return finding.kind === "alert"
        ? [finding.what, finding.type, finding.outcome]
        : finding.kind;
    };
    expect(what(activity("EXPORT_WALLET"))).toEqual([
      "an export",
      "EXPORT_WALLET",
      "done",
    ]);
    expect(
      what(
        activity("EXPORT_WALLET_ACCOUNT", { status: "ACTIVITY_STATUS_FAILED" })
      )
    ).toEqual(["an export", "EXPORT_WALLET_ACCOUNT", "refused"]);
    expect(what(activity("CREATE_API_KEYS_V2"))).toEqual([
      "a new API key or user",
      "CREATE_API_KEYS",
      "done",
    ]);
    for (const sessionProfileId of [undefined, "", "another-profile"])
      expect(what(activity("OAUTH_LOGIN", { sessionProfileId }))).toEqual([
        "a login without Bench's profile",
        "OAUTH_LOGIN",
        "done",
      ]);
    // Bench never logs in with a stamp, whatever profile it names.
    expect(
      what(activity("STAMP_LOGIN", { sessionProfileId: PROFILE }))
    ).toEqual(["a login without Bench's profile", "STAMP_LOGIN", "done"]);
    expect(what(activity("CREATE_READ_WRITE_SESSION_V2"))).toEqual([
      "a login without Bench's profile",
      "CREATE_READ_WRITE_SESSION",
      "done",
    ]);
    expect(what(activity("CREATE_AUTHENTICATORS_V2"))).toEqual([
      "a new way in",
      "CREATE_AUTHENTICATORS",
      "done",
    ]);
    expect(
      what(activity("DELETE_API_KEYS", { status: "ACTIVITY_STATUS_REJECTED" }))
    ).toEqual(["an activity Bench never makes", "DELETE_API_KEYS", "refused"]);
    expect(
      what(activity("ENABLE_AUTH_PROXY", { organizationId: PARENT }))
    ).toEqual(["parent organization", "ENABLE_AUTH_PROXY", "done"]);
    // The X exchange's first version, which Bench's server left in 2026-12.
    expect(
      what(activity("OAUTH2_AUTHENTICATE", { organizationId: PARENT }))
    ).toEqual([
      "the old X exchange, which ends on 2027-01-23",
      "OAUTH2_AUTHENTICATE",
      "done",
    ]);
    // In a member's organization, neither step is anything of Bench's.
    for (const type of ["INIT_OAUTH2_AUTHENTICATE", "OAUTH2_AUTHENTICATE_V2"])
      expect(what(activity(type))[0]).toBe("an activity Bench never makes");
    // Without Bench's profile set, no login is Bench's.
    expect(
      classifyActivity(activity("OAUTH_LOGIN", { sessionProfileId: "" }), {
        parentOrganizationId: PARENT,
        sessionProfileId: "",
      }).kind
    ).toBe("alert");
  });

  test("the activity is found wherever the delivery puts it, and a login's profile with it", () => {
    const full = {
      id: "a",
      organizationId: SUB,
      type: "ACTIVITY_TYPE_OAUTH_LOGIN",
      status: "ACTIVITY_STATUS_COMPLETED",
      intent: {
        oauthLoginIntent: { sessionProfileId: PROFILE, oidcToken: "t" },
      },
      result: { oauthLoginResult: { session: "a-session-token" } },
    };
    const expected = {
      id: "a",
      organizationId: SUB,
      type: "ACTIVITY_TYPE_OAUTH_LOGIN",
      status: "ACTIVITY_STATUS_COMPLETED",
      sessionProfileId: PROFILE,
    };
    for (const body of [
      full,
      { activity: full },
      { msg: full },
      { msg: { activity: full }, organizationId: SUB },
    ])
      expect(activityOfDelivery(body)).toEqual(expected);
    expect(
      activityOfDelivery({ ...full, intent: { stampLoginIntent: {} } })
        ?.sessionProfileId
    ).toBe("");
    expect(
      activityOfDelivery({ ...full, intent: { exportWalletIntent: {} } })
        ?.sessionProfileId
    ).toBeUndefined();
    for (const junk of [null, "x", 3, [], {}, { activity: { id: 1 } }])
      expect(activityOfDelivery(junk)).toBeNull();
  });

  test("a member signing past the flood mark is said once a window, each member apart", () => {
    const flood = createFloodCounter(3, 1_000);
    expect([flood(SUB, 0), flood(SUB, 10), flood(SUB, 20)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(flood(SUB, 30)).toBe(false);
    expect(flood("other", 30)).toBe(false);
    // Past the window, and floods again: said again.
    expect([flood(SUB, 1_100), flood(SUB, 1_200), flood(SUB, 1_300)]).toEqual([
      false,
      false,
      true,
    ]);
    expect(SIGNING_FLOOD_COUNT).toBeGreaterThan(10);
    expect(SIGNING_FLOOD_MS).toBe(600_000);
  });
});

// ---------------------------------------------------------------- the webhook

const turnkeyKey = await generateKeyPair();
const turnkeyPublicHex = Buffer.from(
  await crypto.subtle.exportKey("raw", turnkeyKey.publicKey)
).toString("hex");
const KEY_ID = "turnkey-webhook-key-1";
const NOW = 1_800_000_000_000;

/** A delivery as Turnkey signs one (features/webhooks/verify-signatures.mdx). */
async function delivery(
  body: string,
  options: {
    eventId?: string;
    keyId?: string;
    at?: number;
    key?: CryptoKeyPair;
  } = {}
) {
  const keyId = options.keyId ?? KEY_ID;
  const at = String(options.at ?? NOW);
  const eventId = options.eventId ?? "event-1";
  const signed = new TextEncoder().encode(
    `v1.ed25519.${keyId}.${at}.${eventId}.${body}`
  );
  const signature = Buffer.from(
    await signBytes((options.key ?? turnkeyKey).privateKey, signed)
  ).toString("hex");
  return new Request("https://bench.example/api/turnkey/activity", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-turnkey-organization-id": PARENT,
      "x-turnkey-event-type": "ACTIVITY_UPDATES",
      "x-turnkey-timestamp": at,
      "x-turnkey-event-id": eventId,
      "x-turnkey-signature-key-id": keyId,
      "x-turnkey-signature-algorithm": "ed25519",
      "x-turnkey-signature-version": "v1",
      "x-turnkey-signature": signature,
    },
    body,
  });
}

function watcher(overrides: Partial<WebhookDependencies> = {}) {
  const alerts: string[] = [];
  const notes: string[] = [];
  const tasks: (() => Promise<void>)[] = [];
  const refreshes: boolean[] = [];
  const deps: WebhookDependencies = {
    parentOrganizationId: PARENT,
    sessionProfileId: PROFILE,
    verificationKeys: async (refresh) => {
      refreshes.push(refresh);
      return [{ keyId: KEY_ID, publicKey: turnkeyPublicHex }];
    },
    memberOf: async (sub) => (sub === SUB ? MEMBER : null),
    later: (task) => tasks.push(task),
    alert: (line) => alerts.push(line),
    note: (line) => notes.push(line),
    now: () => NOW,
    flood: createFloodCounter(),
    seen: createSeenEvents(),
    ...overrides,
  };
  return {
    deps,
    alerts,
    notes,
    refreshes,
    /** Runs what came after the answers. */
    settle: async () => {
      for (const task of tasks.splice(0)) await task();
    },
  };
}

const exportBody = JSON.stringify({
  activity: {
    id: "activity-9",
    organizationId: SUB,
    type: "ACTIVITY_TYPE_EXPORT_WALLET",
    status: "ACTIVITY_STATUS_COMPLETED",
    intent: { exportWalletIntent: { walletId: "w", targetPublicKey: "04ab" } },
    result: { exportWalletResult: { exportBundle: "a-secret-export-bundle" } },
  },
});

describe("Turnkey's deliveries (POST /api/turnkey/activity)", () => {
  test("a signed export in a member's organization: answered at once, then an alert naming the member, nothing of the activity's contents", async () => {
    let verified = 0;
    const w = watcher({ verified: () => verified++ });
    const response = await handleTurnkeyWebhook(
      await delivery(exportBody),
      w.deps
    );
    expect(verified).toBe(1);
    expect(response.status).toBe(200);
    expect(w.alerts).toEqual([]);
    await w.settle();
    expect(w.alerts).toEqual([
      `[turnkey-alert] watcher: an export: EXPORT_WALLET (done); member ${MEMBER}, sub-organization ${SUB}`,
    ]);
    expect(w.alerts.join(" ")).not.toContain("a-secret-export-bundle");
    expect(w.notes).toEqual([]);
  });

  test("a delivery whose signature doesn't verify, is stale, or comes with the body changed: 401, a note, nothing read", async () => {
    const forged = await generateKeyPair();
    const cases = [
      await delivery(exportBody, { key: forged }),
      await delivery(exportBody, { at: NOW - 10 * 60_000 }),
    ];
    const changed = await delivery(exportBody);
    cases.push(
      new Request(changed.url, {
        method: "POST",
        headers: changed.headers,
        body: exportBody.replace("EXPORT_WALLET", "SIGN_TRANSACTION_V2"),
      })
    );
    for (const request of cases) {
      let verified = 0;
      const w = watcher({ verified: () => verified++ });
      expect((await handleTurnkeyWebhook(request, w.deps)).status).toBe(401);
      expect(verified).toBe(0);
      await w.settle();
      expect(w.alerts).toEqual([]);
      expect(w.notes[0]).toStartWith(
        "[turnkey-watch] a delivery whose signature doesn't verify:"
      );
    }
  });

  test("a key the cache doesn't know is asked for again once; Turnkey's keys unreadable is 503", async () => {
    const rotated = await generateKeyPair();
    const rotatedHex = Buffer.from(
      await crypto.subtle.exportKey("raw", rotated.publicKey)
    ).toString("hex");
    const w = watcher({
      verificationKeys: async (refresh) => {
        w.refreshes.push(refresh);
        return refresh
          ? [{ keyId: "turnkey-webhook-key-2", publicKey: rotatedHex }]
          : [];
      },
    });
    const response = await handleTurnkeyWebhook(
      await delivery(exportBody, {
        keyId: "turnkey-webhook-key-2",
        key: rotated,
      }),
      w.deps
    );
    expect(response.status).toBe(200);
    expect(w.refreshes).toEqual([false, true]);
    const down = watcher({
      verificationKeys: async () => {
        throw new Error("fetch failed");
      },
    });
    expect(
      (await handleTurnkeyWebhook(await delivery(exportBody), down.deps)).status
    ).toBe(503);
    expect(down.notes).toEqual([
      "[turnkey-watch] Turnkey's webhook keys can't be read",
    ]);
  });

  test("a delivery seen already, another organization's, one in no member's organization, or one too large: no alert", async () => {
    const w = watcher();
    await handleTurnkeyWebhook(await delivery(exportBody), w.deps);
    await handleTurnkeyWebhook(await delivery(exportBody), w.deps);
    await w.settle();
    expect(w.alerts).toHaveLength(1);

    const foreign = watcher();
    const theirs = JSON.stringify({
      parentOrganizationId: "someone-else",
      ...JSON.parse(exportBody),
    });
    expect(
      (await handleTurnkeyWebhook(await delivery(theirs), foreign.deps)).status
    ).toBe(200);
    await foreign.settle();
    expect(foreign.alerts).toEqual([]);
    expect(foreign.notes).toEqual([
      "[turnkey-watch] a delivery of another organization's, not read",
    ]);

    const stranger = watcher({ memberOf: async () => null });
    await handleTurnkeyWebhook(await delivery(exportBody), stranger.deps);
    await stranger.settle();
    expect(stranger.alerts).toEqual([]);
    expect(stranger.notes).toEqual([
      "[turnkey-watch] an activity in an organization that is no member Bench knows: EXPORT_WALLET",
    ]);

    const large = watcher();
    const huge = await delivery("x".repeat(WEBHOOK_MAX_BYTES + 1));
    expect((await handleTurnkeyWebhook(huge, large.deps)).status).toBe(413);
  });

  test("a member's lookup that fails still alerts, naming the sub-organization; a parent activity names no member", async () => {
    const w = watcher({
      memberOf: async () => {
        throw new Error("database down");
      },
    });
    await handleTurnkeyWebhook(await delivery(exportBody), w.deps);
    const parentBody = JSON.stringify({
      id: "p-1",
      organizationId: PARENT,
      type: "ACTIVITY_TYPE_ENABLE_AUTH_PROXY",
      status: "ACTIVITY_STATUS_COMPLETED",
    });
    await handleTurnkeyWebhook(
      await delivery(parentBody, { eventId: "event-2" }),
      w.deps
    );
    await w.settle();
    expect(w.alerts).toEqual([
      `[turnkey-alert] watcher: an export: EXPORT_WALLET (done); member unknown, sub-organization ${SUB}`,
      "[turnkey-alert] watcher: parent organization: ENABLE_AUTH_PROXY (done)",
    ]);
  });

  test("a member's flood of signatures is one alert, naming them", async () => {
    const w = watcher();
    for (let i = 0; i < SIGNING_FLOOD_COUNT + 5; i++) {
      const body = JSON.stringify({
        id: `sign-${i}`,
        organizationId: SUB,
        type: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2",
        status: "ACTIVITY_STATUS_COMPLETED",
        result: {
          signTransactionResult: { signedTransaction: "a-signed-memo" },
        },
      });
      await handleTurnkeyWebhook(
        await delivery(body, { eventId: `event-sign-${i}` }),
        w.deps
      );
    }
    await w.settle();
    expect(w.alerts).toEqual([
      `[turnkey-alert] watcher: a signing flood: ${SIGNING_FLOOD_COUNT} signatures or more in 10 minutes; member ${MEMBER}, sub-organization ${SUB}`,
    ]);
    expect(w.alerts.join(" ")).not.toContain("a-signed-memo");
  });
});

describe("the watcher's runtime parts", () => {
  test("Turnkey's key list: the Ed25519 keys, by id, in hex; anything else left out", () => {
    const x = Buffer.from(turnkeyPublicHex, "hex").toString("base64url");
    expect(
      webhookKeysOf({
        keys: [
          { kid: "k1", kty: "OKP", crv: "Ed25519", x },
          { kid: "k2", kty: "EC", crv: "P-256", x },
          { kid: "k3", kty: "OKP", crv: "Ed25519", x: "c2hvcnQ" },
          "junk",
        ],
      })
    ).toEqual([
      { keyId: "k1", publicKey: turnkeyPublicHex, algorithm: "ed25519" },
    ]);
    expect(webhookKeysOf(null)).toEqual([]);
    expect(webhookKeysUrl("https://api.turnkey.com")).toBe(
      "https://api.turnkey.com/public/v1/discovery/webhooks/jwks"
    );
  });

  test("the key list is kept an hour, and asked again for an unknown key at most once a minute", async () => {
    let fetched = 0;
    let now = 0;
    const keys = createWebhookKeys(
      async () => {
        fetched++;
        return { keys: [] };
      },
      () => now
    );
    await keys(false);
    await keys(false);
    await keys(true);
    expect(fetched).toBe(1);
    now = 60_000;
    await keys(true);
    await keys(true);
    expect(fetched).toBe(2);
    now = 60_000 + 60 * 60_000;
    await keys(false);
    expect(fetched).toBe(3);
  });

  test("which member a sub-organization is: built once, again for one it doesn't know at most once a minute", async () => {
    let built = 0;
    let now = 0;
    const rows = [{ id: MEMBER, wallet: { turnkeySubOrganizationId: SUB } }];
    const memberOf = createMemberDirectory(
      async () => {
        built++;
        return rows;
      },
      () => now
    );
    expect(await memberOf(SUB)).toBe(MEMBER);
    expect(await memberOf("new-sub")).toBeNull();
    expect(built).toBe(1);
    rows.push({
      id: "new-member",
      wallet: { turnkeySubOrganizationId: "new-sub" },
    });
    now = 60_000;
    expect(await memberOf("new-sub")).toBe("new-member");
    expect(built).toBe(2);
  });

  test("event ids seen: the newest so many", () => {
    const seen = createSeenEvents(2);
    expect([seen("a"), seen("a"), seen("b"), seen("c"), seen("a")]).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
  });
});
