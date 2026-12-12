import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "../../app/lib/server/test-env";
import { BENCH_PROGRAM_ADDRESS } from "../../app/generated/bench";
import { programDataBytes } from "../../app/lib/watch/test-accounts";
import {
  CONFIG,
  issuance,
  MULTISIG,
  T0,
  VAULT,
  world,
} from "../../app/lib/watch/test-world";
import {
  createWatcher,
  DELIVERY_MAILS_IN_TEN_MINUTES,
  DELIVERY_MAX_BYTES,
  WEEKLY_CRON,
  type WatcherEnv,
} from "../../deploy/watcher/worker";

const ROOT = path.resolve(import.meta.dir, "../..");
const MINUTE = 60_000;
const RPC_URL = "https://rpc.example/?api-key=watcher-secret";
const PARENT = "parent-organization-id";
const PROFILE = "bench-session-profile";

const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** The watcher as Cloudflare runs it, over a stand-in world, a stand-in store and a stand-in mail provider. */
async function setUp() {
  const w = world();
  const stored = new Map<string, string>();
  let writes = 0;
  const mails: {
    key: string;
    from: string;
    to: string[];
    subject: string;
    text: string;
  }[] = [];
  const state = { time: T0, mailDown: false, jwksAsked: 0 };
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const x = Buffer.from(
    await crypto.subtle.exportKey("raw", pair.publicKey)
  ).toString("base64url");
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
    });
  const watcher = createWatcher({
    now: () => state.time,
    async fetch(input, init) {
      const url = new URL(input);
      if (input === RPC_URL) {
        const { method, params } = JSON.parse(String(init?.body));
        try {
          return json({
            jsonrpc: "2.0",
            id: 1,
            result: await w.deps.rpc(method, params),
          });
        } catch {
          return json({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: "no" },
          });
        }
      }
      if (url.host === "cloudflare-dns.com" || url.host === "dns.google")
        return json(
          await w.deps.dns(
            url.host === "dns.google" ? 1 : 0,
            url.searchParams.get("name")!,
            url.searchParams.get("type") as "NS"
          )
        );
      if (url.host === "api.certspotter.com")
        return json(
          await w.deps.issuances(
            url.searchParams.get("domain")!,
            url.searchParams.get("after")
          )
        );
      if (input === CONFIG.siteUrl) {
        const page = await w.deps.page(input);
        return new Response(page.text, { status: page.status });
      }
      if (url.host === "api.resend.com") {
        if (state.mailDown) return new Response("no", { status: 500 });
        const body = JSON.parse(String(init?.body));
        mails.push({
          key: (init?.headers as Record<string, string>).Authorization,
          ...body,
        });
        return json({ id: "mail" });
      }
      if (url.pathname === "/public/v1/discovery/webhooks/jwks") {
        state.jwksAsked += 1;
        return json({
          keys: [{ kid: "key-1", kty: "OKP", crv: "Ed25519", x }],
        });
      }
      throw new Error(`the watcher asked something it shouldn't: ${url.host}`);
    },
  });
  const env: WatcherEnv = {
    STATE: {
      get: async (key) => stored.get(key) ?? null,
      put: async (key, value) => {
        writes += 1;
        stored.set(key, value);
      },
    },
    RPC_URL,
    RESEND_API_KEY: "re_watcher-key",
    MAIL_FROM: "Bench watcher <watcher@watcher.example>",
    ALERT_EMAILS: " first@signers.example, second@signers.example ,",
    PROGRAM_ID: CONFIG.program,
    SQUADS_MULTISIG: CONFIG.multisig,
    DOMAIN: CONFIG.domain,
    SITE_URL: CONFIG.siteUrl,
    TURNKEY_API_URL: "https://api.turnkey.example/",
    TURNKEY_PARENT_ORGANIZATION_ID: PARENT,
    TURNKEY_SESSION_PROFILE_ID: PROFILE,
  };
  /** One minute's run. */
  const run = async (minutes = 1) => {
    state.time += minutes * MINUTE;
    await watcher.scheduled(
      { cron: "* * * * *", scheduledTime: state.time },
      env
    );
  };
  /** One of Turnkey's deliveries, signed as Turnkey signs them, and the watcher's answer. */
  async function deliver(
    body: unknown,
    over: {
      path?: string;
      method?: string;
      eventId?: string;
      signature?: string;
    } = {}
  ) {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    const eventId = over.eventId ?? `event-${Math.random()}`;
    const timestamp = String(state.time - 1_000);
    const signature = hex(
      new Uint8Array(
        await crypto.subtle.sign(
          { name: "Ed25519" },
          pair.privateKey,
          new TextEncoder().encode(
            `v1.ed25519.key-1.${timestamp}.${eventId}.${text}`
          )
        )
      )
    );
    const waiting: Promise<unknown>[] = [];
    const response = await watcher.fetch(
      new Request(
        `https://bench-watcher.example${over.path ?? "/api/turnkey/activity"}`,
        {
          method: over.method ?? "POST",
          ...(over.method === "GET" ? {} : { body: text }),
          headers: {
            "x-turnkey-timestamp": timestamp,
            "x-turnkey-event-id": eventId,
            "x-turnkey-signature-key-id": "key-1",
            "x-turnkey-signature-algorithm": "ed25519",
            "x-turnkey-signature-version": "v1",
            "x-turnkey-signature": over.signature ?? signature,
          },
        }
      ),
      env,
      { waitUntil: (task) => void waiting.push(task) }
    );
    await Promise.all(waiting);
    return response.status;
  }
  return {
    ...w,
    watcher,
    env,
    stored,
    mails,
    state,
    run,
    deliver,
    writes: () => writes,
  };
}

const activity = (type: string, organizationId: string, more: object = {}) => ({
  parentOrganizationId: PARENT,
  activity: {
    id: "activity-1",
    organizationId,
    type,
    status: "ACTIVITY_STATUS_COMPLETED",
    ...more,
  },
});

describe("the watcher's minute", () => {
  test("the first run keeps what it read and mails nobody; a quiet minute writes nothing", async () => {
    const t = await setUp();
    await t.run();
    expect(t.writes()).toBe(1);
    expect(t.mails).toEqual([]);
    expect(JSON.parse(t.stored.get("state")!)).toMatchObject({
      watch: { program: { deploySlot: "100", upgradeAuthority: VAULT } },
      unsent: [],
    });
    await t.run();
    await t.run();
    expect(t.writes()).toBe(1);
    // The node's address, with its key, is in nothing that is kept.
    expect(t.stored.get("state")).not.toContain("watcher-secret");
  });

  test("what changed is mailed to every signer at once, through the watcher's own key and sender, and then kept", async () => {
    const t = await setUp();
    await t.run();
    t.out.program = programDataBytes(250n, VAULT);
    t.out.page = { status: 200, text: '"b":"build-two-7654321"' };
    await t.run();
    expect(t.mails).toHaveLength(1);
    expect(t.mails[0]).toMatchObject({
      key: "Bearer re_watcher-key",
      from: "Bench watcher <watcher@watcher.example>",
      to: ["first@signers.example", "second@signers.example"],
      subject:
        "Bench watcher (bench.example): Bench's program was deployed anew: its last deploy was in slot 100, and is now in slot 250. (+1 more)",
    });
    expect(t.mails[0].text).toBe(
      [
        "Bench's program was deployed anew: its last deploy was in slot 100, and is now in slot 250.",
        "The site was deployed anew: its build was build-one-1234567, and is now build-two-7654321.",
        "",
        "Seen by Bench's watcher at 2026-12-01 09:02 UTC. It says each change once.",
        "",
      ].join("\n")
    );
    expect(t.writes()).toBe(2);
    await t.run();
    expect(t.mails).toHaveLength(1);
    expect(t.writes()).toBe(2);
  });

  test("findings the mail provider didn't take are kept, and sent with the next run's", async () => {
    const t = await setUp();
    await t.run();
    t.state.mailDown = true;
    t.out.program = programDataBytes(250n, VAULT);
    await t.run();
    expect(t.mails).toEqual([]);
    expect(JSON.parse(t.stored.get("state")!).unsent).toEqual([
      "Bench's program was deployed anew: its last deploy was in slot 100, and is now in slot 250.",
    ]);
    // Still down a minute later: kept, and nothing is written for a minute that changed nothing.
    const writes = t.writes();
    await t.run();
    expect(t.writes()).toBe(writes);
    t.state.mailDown = false;
    t.out.page = { status: 200, text: '"b":"build-two-7654321"' };
    await t.run();
    expect(t.mails).toHaveLength(1);
    expect(t.mails[0].text).toContain(
      "deployed anew: its last deploy was in slot 100"
    );
    expect(t.mails[0].text).toContain("build-two-7654321");
    expect(JSON.parse(t.stored.get("state")!).unsent).toEqual([]);
  });

  test("a store that still answers with what it held a minute ago: the watcher goes on from what it wrote itself, and says nothing twice", async () => {
    const t = await setUp();
    await t.run();
    const old = t.stored.get("state")!;
    t.out.program = programDataBytes(250n, VAULT);
    await t.run();
    expect(t.mails).toHaveLength(1);
    const written = t.stored.get("state")!;
    expect(JSON.parse(written).savedAt).toBe(T0 + 2 * MINUTE);
    // The store lags: it hands out the reading from before the change.
    t.stored.set("state", old);
    const writes = t.writes();
    await t.run();
    expect(t.mails).toHaveLength(1);
    // Nothing changed against what this instance wrote: nothing is written either.
    expect(t.writes()).toBe(writes);
    // Once the store has caught up, it is what the watcher reads again.
    t.stored.set("state", written);
    await t.run();
    expect(t.mails).toHaveLength(1);
    expect(t.writes()).toBe(writes);
    // Another instance of the watcher wrote later, having seen and said a
    // further deploy: this one goes on from that, and doesn't say it again.
    t.out.program = programDataBytes(300n, VAULT);
    const newer = JSON.parse(written);
    newer.watch.program.deploySlot = "300";
    newer.savedAt = t.state.time + MINUTE / 2;
    t.stored.set("state", JSON.stringify(newer));
    await t.run();
    expect(t.mails).toHaveLength(1);
    expect(t.writes()).toBe(writes);
  });

  test("without an address, a key or a sender nothing is mailed, and the findings wait", async () => {
    for (const missing of [
      "ALERT_EMAILS",
      "RESEND_API_KEY",
      "MAIL_FROM",
    ] as const) {
      const t = await setUp();
      await t.run();
      t.env[missing] = missing === "ALERT_EMAILS" ? " , " : "";
      t.out.program = programDataBytes(250n, VAULT);
      await t.run();
      expect([missing, t.mails]).toEqual([missing, []]);
      expect(JSON.parse(t.stored.get("state")!).unsent).toHaveLength(1);
    }
  });

  test("what is kept and can't be read is begun anew, as a first reading", async () => {
    const t = await setUp();
    t.stored.set("state", "{not json");
    await t.run();
    expect(t.mails).toEqual([]);
    expect(JSON.parse(t.stored.get("state")!).watch.program.deploySlot).toBe(
      "100"
    );
  });
});

describe("the weekly mail", () => {
  test("the Monday cron mails what the watcher sees and runs nothing; the week's certificates are counted anew once it went out", async () => {
    const t = await setUp();
    await t.run();
    t.out.issuances.push(issuance(11, ["pki.goog"], "Google Trust Services"));
    await t.run(29);
    expect(
      JSON.parse(t.stored.get("state")!).watch.certificates.expected
    ).toEqual(["Google Trust Services"]);
    t.out.asked.length = 0;
    await t.watcher.scheduled(
      { cron: WEEKLY_CRON, scheduledTime: t.state.time },
      t.env
    );
    expect(t.out.asked).toEqual([]);
    expect(t.mails).toHaveLength(1);
    expect(t.mails[0].subject).toBe(
      "Bench watcher (bench.example): still watching"
    );
    expect(t.mails[0].text).toContain(
      "Bench's watcher is running. What it sees now:"
    );
    expect(t.mails[0].text).toContain(
      "by authorities the CAA records name: Google Trust Services."
    );
    expect(
      JSON.parse(t.stored.get("state")!).watch.certificates.expected
    ).toEqual([]);
    // A weekly mail that wasn't taken leaves the count for the next one.
    t.out.issuances.push(issuance(12, ["letsencrypt.org"]));
    await t.run(30);
    t.state.mailDown = true;
    await t.watcher.scheduled(
      { cron: WEEKLY_CRON, scheduledTime: t.state.time },
      t.env
    );
    expect(
      JSON.parse(t.stored.get("state")!).watch.certificates.expected
    ).toEqual(["Let's Encrypt"]);
  });

  test("the two crons the Worker is set up with are the minute and that Monday", () => {
    const config = readFileSync(
      path.join(ROOT, "deploy/watcher/wrangler.jsonc"),
      "utf8"
    );
    expect(config).toContain(`"crons": ["* * * * *", "${WEEKLY_CRON}"]`);
    expect(config).toContain('"binding": "STATE"');
    expect(config).toContain(`"PROGRAM_ID": "${BENCH_PROGRAM_ADDRESS}"`);
    expect(config).toContain('"main": "./worker.ts"');
    // No secret is written into it: only their names, in comments.
    for (const secret of [
      "RPC_URL",
      "RESEND_API_KEY",
      "MAIL_FROM",
      "ALERT_EMAILS",
    ])
      expect(config).not.toMatch(new RegExp(`"${secret}"\\s*:`));
  });
});

describe("Turnkey's deliveries, the watcher's copy", () => {
  test("an export in a member's organization is mailed, named by the organization; Bench's own activities pass quietly", async () => {
    const t = await setUp();
    expect(
      await t.deliver(activity("ACTIVITY_TYPE_EXPORT_WALLET", "sub-org-1"))
    ).toBe(200);
    expect(t.mails).toHaveLength(1);
    expect(t.mails[0].subject).toBe(
      "Bench watcher (bench.example): Turnkey: an export: EXPORT_WALLET (done), in the sub-organization sub-org-1."
    );
    expect(t.mails[0].to).toEqual([
      "first@signers.example",
      "second@signers.example",
    ]);
    // In the parent organization, and a refused one.
    await t.deliver({
      activity: {
        id: "a",
        organizationId: PARENT,
        type: "ACTIVITY_TYPE_CREATE_API_KEYS_V2",
        status: "ACTIVITY_STATUS_FAILED",
      },
    });
    expect(t.mails[1].text).toContain(
      "Turnkey: parent organization: CREATE_API_KEYS (refused, an attempt), in Bench's parent organization."
    );
    // Quiet: a member's signature, a login under Bench's profile, the parent's own three.
    for (const quiet of [
      activity("ACTIVITY_TYPE_SIGN_TRANSACTION_V2", "sub-org-1"),
      activity("ACTIVITY_TYPE_OAUTH_LOGIN", "sub-org-1", {
        intent: { oauthLoginIntent: { sessionProfileId: PROFILE } },
      }),
      activity("ACTIVITY_TYPE_INIT_OAUTH2_AUTHENTICATE", PARENT),
      activity("ACTIVITY_TYPE_OAUTH2_AUTHENTICATE_V2", PARENT),
      activity("ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V7", PARENT),
    ])
      expect(await t.deliver(quiet)).toBe(200);
    expect(t.mails).toHaveLength(2);
    // A login under another profile isn't.
    await t.deliver(
      activity("ACTIVITY_TYPE_OAUTH_LOGIN", "sub-org-1", {
        intent: { oauthLoginIntent: { sessionProfileId: "another" } },
      })
    );
    expect(t.mails[2].subject).toContain("a login without Bench's profile");
    // Turnkey's keys were asked for once.
    expect(t.state.jwksAsked).toBe(1);
  });

  test("only a delivery whose signed body names Bench's parent organization is Bench's", async () => {
    const t = await setUp();
    const export_ = {
      id: "a",
      organizationId: "someone-elses-sub-org",
      type: "ACTIVITY_TYPE_EXPORT_WALLET",
      status: "ACTIVITY_STATUS_COMPLETED",
    };
    expect(
      await t.deliver({
        parentOrganizationId: "another-parent",
        activity: export_,
      })
    ).toBe(200);
    expect(await t.deliver({ activity: export_ })).toBe(200);
    expect(t.mails).toEqual([]);
  });

  test("what isn't a signed delivery to the watcher's path is refused before anything is read", async () => {
    const t = await setUp();
    const export_ = activity("ACTIVITY_TYPE_EXPORT_WALLET", "sub-org-1");
    expect(await t.deliver(export_, { signature: "00".repeat(64) })).toBe(401);
    expect(await t.deliver(export_, { path: "/" })).toBe(404);
    expect(
      await t.deliver(export_, { path: "/api/turnkey/activity/more" })
    ).toBe(404);
    expect(await t.deliver(export_, { method: "GET" })).toBe(404);
    expect(await t.deliver("x".repeat(DELIVERY_MAX_BYTES + 1))).toBe(413);
    // Signed, and no JSON, or no activity: taken and left.
    expect(await t.deliver("not json")).toBe(200);
    expect(
      await t.deliver({ parentOrganizationId: PARENT, something: "else" })
    ).toBe(200);
    expect(t.mails).toEqual([]);
    // A path that ends as the site's does is taken: Turnkey's address may carry a prefix.
    expect(
      await t.deliver(export_, { path: "/watch/api/turnkey/activity" })
    ).toBe(200);
    expect(t.mails).toHaveLength(1);
    // Without Bench's organization configured the copy isn't taken at all.
    delete t.env.TURNKEY_PARENT_ORGANIZATION_ID;
    expect(await t.deliver(export_)).toBe(404);
  });

  test("a delivery sent twice is mailed once, and a flood of alerts is held to twenty mails in ten minutes", async () => {
    const t = await setUp();
    const export_ = activity("ACTIVITY_TYPE_EXPORT_WALLET", "sub-org-1");
    await t.deliver(export_, { eventId: "same" });
    await t.deliver(export_, { eventId: "same" });
    expect(t.mails).toHaveLength(1);
    for (let i = 0; i < DELIVERY_MAILS_IN_TEN_MINUTES + 5; i++)
      await t.deliver(export_);
    expect(t.mails).toHaveLength(DELIVERY_MAILS_IN_TEN_MINUTES);
    expect(t.mails.at(-1)!.text).toContain(
      "This is the 20th mail about deliveries in ten minutes: further ones are held back until that many minutes have passed."
    );
    t.state.time += 10 * MINUTE;
    await t.deliver(export_);
    expect(t.mails).toHaveLength(DELIVERY_MAILS_IN_TEN_MINUTES + 1);
  });
});

describe("what the Worker is made of", () => {
  test("nothing it imports, however far down, is the server's: no server-only module, no Node built-in, nothing under app/lib/server", () => {
    const seen = new Set<string>();
    const outside = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const [, specifier] of source.matchAll(
        /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"|import\("([^"]+)"\)/g
      )) {
        if (!specifier) continue;
        if (!specifier.startsWith(".")) {
          outside.add(specifier);
          continue;
        }
        const base = path.resolve(path.dirname(file), specifier);
        const found = [`${base}.ts`, `${base}/index.ts`, base].find(
          (candidate) => existsSync(candidate) && !candidate.endsWith("/")
        );
        if (!found) throw new Error(`${specifier} from ${file} isn't a file`);
        walk(found);
      }
    };
    walk(path.join(ROOT, "deploy/watcher/worker.ts"));
    const files = [...seen].map((file) => path.relative(ROOT, file));
    // It is made of the watch's own modules and the generated client.
    expect(files).toContain("app/lib/watch/run.ts");
    expect(files).toContain("app/lib/watch/turnkey-activity.ts");
    expect(files).toContain("app/lib/watch/webhook-signature.ts");
    expect(files.filter((file) => file.startsWith("app/lib/server"))).toEqual(
      []
    );
    expect(files.filter((file) => file.includes("test"))).toEqual([]);
    expect(
      files.filter(
        (file) =>
          !file.startsWith("app/lib/watch/") &&
          !file.startsWith("app/generated/bench/") &&
          file !== "deploy/watcher/worker.ts"
      )
    ).toEqual([]);
    // And of one package, which has a build for Workers.
    expect([...outside].sort()).toEqual([
      "@solana/kit",
      "@solana/kit/program-client-core",
    ]);
    expect(MULTISIG).toBeString();
  });
});
