/**
 * closing-soon.ts against a real Postgres, in its own database
 * (bench_test_closing_soon_app), created and dropped here, as the app's own
 * role (bench_app), which may read, add and move a signal but never remove
 * one: a press, the signal's 3 days, two presses at once, and who is mailed.
 * Then the two routes through their real dependencies
 * (closing-soon-runtime.ts) on that database, with the chain and Resend
 * stood in for. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres \
 *     bun test --conditions=react-server ./app/lib/server/closing-soon.test.ts
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 *
 * What the module refuses before it asks the database anything is tested
 * first, and runs either way.
 */
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  closingSoon,
  connectionRequests,
  connections,
  users,
} from "@bench-network/db";
import type { Address } from "@solana/kit";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import { CLOSING_SOON_SECONDS } from "../closing-soon/types";
import { TERMS_VERSION } from "../onboarding/terms";
import {
  closingSoonRecipients,
  closingSoonUntil,
  pressClosingSoon,
} from "./closing-soon";
import {
  handleAnnounceClosingSoon,
  handleClosingSoon,
  type OwnSaleState,
} from "./closing-soon-handlers";
import { closingSoonDependencies } from "./closing-soon-runtime";
import type { Database } from "./db";
import type { BulkMailer, Mail } from "./mailer";
import { acceptTerms } from "./onboarding";
import { TEST_APP_ORIGIN } from "./test-env";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_closing_soon_app";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

const WINDOW_MS = CLOSING_SOON_SECONDS * 1000;
const T0 = new Date("2026-11-27T10:00:00.250Z");
const after = (ms: number) => new Date(T0.getTime() + ms);
/** An end as the routes say it: Unix seconds, rounded up. */
const seconds = (date: Date) => Math.ceil(date.getTime() / 1000);

/** A database that nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  }
) as Database;

describe("what is refused without a database", () => {
  const NOT_IDS = [
    "",
    "lena",
    "0b5e1c1e-0000-4000-8000-00000000000",
    "0b5e1c1e-0000-4000-8000-000000000001' or true --",
    undefined as unknown as string,
  ];

  test("an id that can't be a member's has no signal, no recipients, and can't press", async () => {
    for (const id of NOT_IDS) {
      expect(await closingSoonUntil(id, T0, untouchable)).toBeNull();
      expect(await closingSoonRecipients(id, untouchable)).toEqual([]);
      await expect(pressClosingSoon(id, T0, untouchable)).rejects.toThrow(
        "closing-soon: not a member"
      );
    }
  });
});

run("closing soon, against Postgres", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let ownerDb: Database;
  /** Two connections of the app's role: two presses at once. */
  let appDb: Database;
  let secondDb: Database;
  const clients: postgres.Sql[] = [];
  let bystander: string;
  let errors: string[];
  let spy: ReturnType<typeof spyOn>;

  async function appDatabase(url: string): Promise<Database> {
    const client = postgres(url, { max: 1, onnotice: () => {} });
    await client`set role bench_app`;
    clients.push(client);
    return drizzle(client);
  }

  /** A member as signing up leaves them; `more` changes what they have. */
  async function addMember(
    handle: string,
    more: Partial<typeof users.$inferInsert> = {}
  ): Promise<{ id: string; xUserId: string; tokenNumber: number }> {
    const xUserId = more.xUserId ?? `x_${handle}`;
    const [row] = await ownerDb
      .insert(users)
      .values({
        xHandle: handle,
        xName: `${handle} on X`,
        benchHandle: handle,
        name: `${handle} K.`,
        email: `${handle}@member.example`,
        emailVerifiedAt: new Date("2026-11-01T00:00:00Z"),
        onboardedAt: new Date("2026-11-01T00:00:00Z"),
        ...more,
        xUserId,
      })
      .returning({ id: users.id, tokenNumber: users.tokenNumber });
    return { id: row.id, xUserId, tokenNumber: row.tokenNumber };
  }

  /** `from` invites `to`, and the invite is accepted unless `accepted` is false. */
  async function connect(
    from: { id: string },
    to: { id: string; xUserId: string },
    accepted = true
  ) {
    const [request] = await ownerDb
      .insert(connectionRequests)
      .values({
        fromUserId: from.id,
        toXUserId: to.xUserId,
        toXHandle: `h${to.xUserId}`,
        status: accepted ? "accepted" : "pending",
      })
      .returning({ id: connectionRequests.id });
    if (!accepted) return;
    const [userAId, userBId] =
      from.id < to.id ? [from.id, to.id] : [to.id, from.id];
    await ownerDb
      .insert(connections)
      .values({ userAId, userBId, requestId: request.id });
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    ownerDb = drizzle(owner);
    await migrate(ownerDb, { migrationsFolder: MIGRATIONS });
    appDb = await appDatabase(url.toString());
    secondDb = await appDatabase(url.toString());
    bystander = (await addMember("bystander")).id;
  }, 60_000);

  afterAll(async () => {
    for (const client of clients) await client.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(() => {
    errors = [];
    spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.join(" "));
    });
  });
  afterEach(() => {
    spy.mockRestore();
  });

  /** When a member's signal was activated, in Unix milliseconds; null without one. */
  async function activatedMs(memberId: string): Promise<number | null> {
    const [row] = await owner`
      select floor(extract(epoch from activated_at) * 1000)::bigint as ms
      from closing_soon where user_id = ${memberId}`;
    return row ? Number(row.ms) : null;
  }

  test("the module runs as the app's role, which is no superuser", async () => {
    const [role] = await clients[0]`select current_user as name`;
    expect(role.name).toBe("bench_app");
  });

  describe("a press", () => {
    test("starts a signal that shows for 72 hours from the press", async () => {
      const { id } = await addMember("first");
      expect(await pressClosingSoon(id, T0, appDb)).toEqual({
        activated: true,
        until: after(WINDOW_MS),
      });
      expect(await activatedMs(id)).toBe(T0.getTime());
    });

    test("can't be given again while it shows, up to its last millisecond, and changes nothing", async () => {
      const { id } = await addMember("again");
      await pressClosingSoon(id, T0, appDb);
      for (const at of [after(1), after(3_600_000), after(WINDOW_MS - 1)])
        expect(await pressClosingSoon(id, at, appDb)).toEqual({
          activated: false,
          until: after(WINDOW_MS),
        });
      expect(await activatedMs(id)).toBe(T0.getTime());
    });

    test("can be given again once its 72 hours are over, and shows 72 hours from then", async () => {
      const { id } = await addMember("later");
      await pressClosingSoon(id, T0, appDb);
      expect(await pressClosingSoon(id, after(WINDOW_MS), appDb)).toEqual({
        activated: true,
        until: after(2 * WINDOW_MS),
      });
      expect(await activatedMs(id)).toBe(after(WINDOW_MS).getTime());
      // Long after, the same.
      const much = after(30 * WINDOW_MS);
      expect(await pressClosingSoon(id, much, appDb)).toEqual({
        activated: true,
        until: new Date(much.getTime() + WINDOW_MS),
      });
    });

    test("a press with a clock behind the signal's changes nothing", async () => {
      const { id } = await addMember("skewed");
      await pressClosingSoon(id, T0, appDb);
      expect(await pressClosingSoon(id, after(-60_000), appDb)).toEqual({
        activated: false,
        until: after(WINDOW_MS),
      });
    });

    test("two presses at once, on two connections, start one signal", async () => {
      for (let round = 0; round < 15; round++) {
        const { id } = await addMember(`both${round}`);
        const presses = await Promise.all([
          pressClosingSoon(id, after(round), appDb),
          pressClosingSoon(id, after(round + 5), secondDb),
        ]);
        expect(presses.filter((press) => press.activated)).toHaveLength(1);
        // Both say when the one signal ends.
        expect(
          new Set(presses.map((press) => press.until.getTime())).size
        ).toBe(1);
      }
    });

    test("one member's press is theirs alone", async () => {
      const a = await addMember("own_a");
      const b = await addMember("own_b");
      await pressClosingSoon(a.id, T0, appDb);
      expect(await closingSoonUntil(b.id, after(1), appDb)).toBeNull();
      expect((await pressClosingSoon(b.id, after(1), appDb)).activated).toBe(
        true
      );
    });

    test("for an id that names nobody: refused, and the error doesn't carry the id", async () => {
      const nobody = "00000000-0000-4000-8000-000000000000";
      const error = await pressClosingSoon(nobody, T0, appDb).then(
        () => null,
        (thrown: unknown) => thrown as Error
      );
      expect(error?.message).toBe(
        "closing-soon: the database could not be read (23503)"
      );
      expect(String(error)).not.toContain(nobody);
    });
  });

  describe("the signal", () => {
    test("shows until its 72 hours are over, and not from then on", async () => {
      const { id } = await addMember("shows");
      expect(await closingSoonUntil(id, T0, appDb)).toBeNull();
      await pressClosingSoon(id, T0, appDb);
      expect(await closingSoonUntil(id, T0, appDb)).toEqual(after(WINDOW_MS));
      expect(await closingSoonUntil(id, after(WINDOW_MS - 1), appDb)).toEqual(
        after(WINDOW_MS)
      );
      expect(await closingSoonUntil(id, after(WINDOW_MS), appDb)).toBeNull();
    });
  });

  describe("who is mailed", () => {
    test("each connection with a confirmed address, whoever invited whom; nobody else", async () => {
      const lena = await addMember("lena");
      const invitedByLena = await addMember("mira");
      const invitedLena = await addMember("jonas");
      const unconfirmed = await addMember("kiko", { emailVerifiedAt: null });
      const noAddress = await addMember("otto", {
        email: null,
        emailVerifiedAt: null,
        pendingEmail: "otto@pending.example",
      });
      const onlyInvited = await addMember("pending");
      const stranger = await addMember("stranger");
      await connect(lena, invitedByLena);
      await connect(invitedLena, lena);
      await connect(lena, unconfirmed);
      await connect(noAddress, lena);
      await connect(lena, onlyInvited, false);
      await connect(stranger, invitedByLena);

      expect((await closingSoonRecipients(lena.id, appDb)).sort()).toEqual([
        "jonas@member.example",
        "mira@member.example",
      ]);
      // Never the owner's own, an unconfirmed or a waiting address, or someone not connected.
      const all = (await closingSoonRecipients(lena.id, appDb)).join(" ");
      for (const absent of ["lena@", "kiko@", "otto@", "pending@", "stranger@"])
        expect(all).not.toContain(absent);
      expect(await closingSoonRecipients(stranger.id, appDb)).toEqual([
        "mira@member.example",
      ]);
      expect(await closingSoonRecipients(bystander, appDb)).toEqual([]);
    });
  });

  describe("the routes, through their real dependencies", () => {
    const WALLET = "C5xBzwzBf4borMcPaChggaLCQZSmh2zGTqL8h5nZHJom" as Address;
    let clock: number;
    let sale: OwnSaleState;
    /** Whether Bench has paused closing for everyone (CLOSES_PAUSED). */
    let paused: boolean;
    let tasks: (() => Promise<void>)[];
    let sent: (readonly Mail[])[];

    beforeEach(() => {
      clock = T0.getTime();
      sale = { kind: "open", launchesOpen: true };
      paused = false;
      tasks = [];
      sent = [];
    });

    const mailer: BulkMailer = {
      send: async () => {
        throw new Error("one mail at a time was asked for");
      },
      sendEach: async (mails) => {
        sent.push(mails);
        return mails.length;
      },
    };

    /** A member who may press: signed up, the terms accepted as they stand, and invited by someone. */
    async function ownerWhoMayPress(handle: string) {
      const member = await addMember(handle, {
        walletCiphertext: `v1.sealed-wallet-of-${handle}`,
      });
      await acceptTerms(member.id, TERMS_VERSION, ownerDb);
      await ownerDb.insert(connectionRequests).values({
        fromUserId: bystander,
        toXUserId: member.xUserId,
        toXHandle: handle,
      });
      return member;
    }

    function routeDeps(member: { id: string; xUserId: string } | null) {
      const deps = closingSoonDependencies((task) => tasks.push(task), {
        database: appDb,
        sessionUser: async () =>
          member && {
            id: member.id,
            xUserId: member.xUserId,
            onboardedAt: new Date("2026-11-01T00:00:00Z"),
          },
        saleOf: async (wallet) => {
          expect(wallet).toBe(WALLET);
          return sale;
        },
        mailer: async () => mailer,
        now: () => clock,
        closesPaused: () => paused,
      });
      // The wallet's decryption is wallets.ts's own, tested there.
      return { ...deps, memberWallet: async () => WALLET };
    }

    const press = () =>
      new Request(`${TEST_APP_ORIGIN}/api/my-token/closing-soon/announce`, {
        method: "POST",
        headers: {
          origin: TEST_APP_ORIGIN,
          "content-type": "application/json",
        },
        body: "{}",
      });

    test("a press: answered, stored, then one mail to each connection, naming nobody", async () => {
      const lena = await ownerWhoMayPress("lena_route");
      const mira = await addMember("mira_route");
      const jonas = await addMember("jonas_route");
      await connect(lena, mira);
      await connect(jonas, lena);

      const response = await handleAnnounceClosingSoon(
        press(),
        routeDeps(lena)
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        until: seconds(after(WINDOW_MS)),
        mailed: 2,
      });
      expect(await activatedMs(lena.id)).toBe(T0.getTime());
      // Nothing is mailed before the answer is out.
      expect(sent).toEqual([]);
      expect(tasks).toHaveLength(1);
      await tasks[0]();
      expect(sent).toHaveLength(1);
      expect(sent[0].map((mail) => mail.to).sort()).toEqual([
        "jonas_route@member.example",
        "mira_route@member.example",
      ]);
      for (const mail of sent[0]) {
        const whole = `${mail.subject}\n${mail.text}\n${mail.html}`;
        for (const named of [
          "lena_route",
          "lena_route K.",
          `TT ${lena.tokenNumber}`,
          lena.id,
          WALLET,
        ])
          expect(whole).not.toContain(named);
        expect(mail.subject).toBe(
          "A connection is closing their Trusted Sale soon"
        );
      }
      // The same mail for both, but for whom it goes to.
      const [first, second] = sent[0];
      expect({ ...first, to: "" }).toEqual({ ...second, to: "" });
      expect(errors).toEqual([]);
    });

    test("a second press within the 3 days: 409 with when it ends, nothing stored or mailed", async () => {
      const lena = await ownerWhoMayPress("lena_twice");
      await connect(lena, await addMember("mira_twice"));
      await handleAnnounceClosingSoon(press(), routeDeps(lena));
      tasks = [];
      clock = after(3_600_000).getTime();
      const response = await handleAnnounceClosingSoon(
        press(),
        routeDeps(lena)
      );
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatchObject({
        code: "already_active",
        until: seconds(after(WINDOW_MS)),
      });
      expect(tasks).toEqual([]);
      expect(await activatedMs(lena.id)).toBe(T0.getTime());
    });

    test("the owner's GET: until when it shows, then null once the 3 days are over", async () => {
      const lena = await ownerWhoMayPress("lena_get");
      const read = async () => {
        const response = await handleClosingSoon(routeDeps(lena));
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return response.json();
      };
      expect(await read()).toEqual({ until: null, allClosesPaused: false });
      await handleAnnounceClosingSoon(press(), routeDeps(lena));
      const until = seconds(after(WINDOW_MS));
      expect(await read()).toEqual({ until, allClosesPaused: false });
      // A pause is said with it, and takes back no signal that shows.
      paused = true;
      expect(await read()).toEqual({ until, allClosesPaused: true });
      paused = false;
      clock = after(WINDOW_MS).getTime();
      expect(await read()).toEqual({ until: null, allClosesPaused: false });
    });

    test("while Bench has paused closing for everyone: a press is refused, nothing stored or mailed", async () => {
      const lena = await ownerWhoMayPress("lena_paused");
      await connect(lena, await addMember("mira_paused"));
      paused = true;
      const response = await handleAnnounceClosingSoon(
        press(),
        routeDeps(lena)
      );
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("all_closes_paused");
      expect(tasks).toEqual([]);
      expect(await activatedMs(lena.id)).toBeNull();
    });

    test("a sale that isn't open, or launches that aren't: refused, nothing stored or mailed", async () => {
      const lena = await ownerWhoMayPress("lena_closed");
      await connect(lena, await addMember("mira_closed"));
      for (const [state, code] of [
        [{ kind: "closed" }, "sale_not_open"],
        [{ kind: "live" }, "sale_not_open"],
        [{ kind: "none" }, "no_token"],
        [{ kind: "open", launchesOpen: false }, "launches_not_open"],
      ] as [OwnSaleState, string][]) {
        sale = state;
        const response = await handleAnnounceClosingSoon(
          press(),
          routeDeps(lena)
        );
        expect((await response.json()).error.code).toBe(code);
      }
      expect(tasks).toEqual([]);
      expect(await activatedMs(lena.id)).toBeNull();
    });

    test("a member who hasn't accepted the terms as they stand, or isn't in the network: refused, nothing stored", async () => {
      const noTerms = await addMember("no_terms");
      await ownerDb.insert(connectionRequests).values({
        fromUserId: bystander,
        toXUserId: noTerms.xUserId,
        toXHandle: "no_terms",
      });
      const outside = await addMember("outside");
      await acceptTerms(outside.id, TERMS_VERSION, ownerDb);
      const cases: [{ id: string; xUserId: string }, string][] = [
        [noTerms, "not_set_up"],
        [outside, "not_in_network"],
      ];
      for (const [member, code] of cases) {
        const response = await handleAnnounceClosingSoon(
          press(),
          routeDeps(member)
        );
        expect((await response.json()).error.code).toBe(code);
        expect(await activatedMs(member.id)).toBeNull();
      }
      const signedOut = await handleAnnounceClosingSoon(
        press(),
        routeDeps(null)
      );
      expect(signedOut.status).toBe(401);
      expect(tasks).toEqual([]);
    });

    test("the app's role can't take a signal back: a signal stays as it is", async () => {
      const lena = await ownerWhoMayPress("lena_back");
      await handleAnnounceClosingSoon(press(), routeDeps(lena));
      const error = await appDb
        .delete(closingSoon)
        .where(eq(closingSoon.userId, lena.id))
        .then(
          () => null,
          (thrown: unknown) =>
            thrown as { code?: string; cause?: { code?: string } }
        );
      expect(error?.cause?.code ?? error?.code).toBe("42501");
      expect(await activatedMs(lena.id)).toBe(T0.getTime());
    });
  });
});
