/**
 * visibility.ts against a real Postgres, as the app's role, in its own
 * database (bench_test_visibility), created and dropped here. Needs a
 * superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 *
 * The rule under test (the module's own comment has it in full): a viewer
 * sees who is behind a member's token only as the member themselves, as
 * their connection, as someone the member invited, or when the member's
 * profile is public because they published it or pulled. Everyone else is
 * invisible, down to whether they exist.
 */
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectionRequests, connections, users } from "@bench-network/db";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { KnownPerson, Relation } from "../identity/types";
import type { Database } from "./db";
import {
  identityCards,
  knownPeople,
  PEOPLE_LIMIT,
  publicPeople,
  visibleMembers,
  type Pulled,
  type Viewer,
} from "./visibility";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_visibility";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

type Seed = {
  handle: string;
  /** The first byte of the member's id: Postgres orders uuids by their bytes. */
  at: number;
  published?: true;
  /** Where these aren't given, the member has one of each, named after the handle. */
  xHandle?: string;
  benchHandle?: string | null;
  name?: string | null;
  xName?: string | null;
  avatar?: string | null;
};

/**
 * The members, in sign-up order: token numbers rise down this list, in no
 * order of their ids. Vera is the member who looks. Her id lies between
 * conn_low's and conn_high's, so in her connection with the one she is
 * `user_b`, and with the other `user_a`.
 */
const SEEDS: Seed[] = [
  { handle: "stranger", at: 0x30 },
  { handle: "conn_high", at: 0xf0, benchHandle: null, avatar: null },
  { handle: "inv_pending", at: 0x91 },
  { handle: "vera", at: 0x80 },
  { handle: "got_pending", at: 0x12 },
  { handle: "conn_low", at: 0x10, name: null },
  { handle: "inv_ignored", at: 0x22 },
  { handle: "inv_accepted", at: 0xa3 },
  { handle: "inv_withdrawn", at: 0x34 },
  { handle: "got_ignored", at: 0xb5 },
  { handle: "got_accepted", at: 0x46 },
  { handle: "got_withdrawn", at: 0xc7 },
  { handle: "published", at: 0x58, published: true, name: "" },
  { handle: "pulled", at: 0xd9 },
  { handle: "conn_published", at: 0x6a, published: true },
  { handle: "inv_pulled", at: 0xeb },
  { handle: "pub_pulled", at: 0x7c, published: true },
  { handle: "conn_inv", at: 0x8d },
  { handle: "conn_pulled", at: 0x1e, name: null, xName: null },
  { handle: "inv_published", at: 0x9f, published: true },
  { handle: "withdrawn_published", at: 0x2a, published: true },
  { handle: "withdrawn_pulled", at: 0xab },
  { handle: "withdrawn_then_pending", at: 0x3c },
  { handle: "everything", at: 0xbd, published: true },
  { handle: "sela", at: 0x4e, published: true },
  { handle: "third", at: 0xcf },
  { handle: "third_conn", at: 0x5a },
  { handle: "third_inv", at: 0xdb },
  // Another X account that carries vera's handle (a handle can change owners).
  { handle: "vera_before", at: 0x6c, xHandle: "vera" },
  { handle: "handle_twin", at: 0xed },
  { handle: "inv_new_state", at: 0x7e },
];
const HANDLES = SEEDS.map((seed) => seed.handle);

/**
 * What vera sees of each member, and what a signed-out visitor sees, when
 * the pulled set below is passed. Null: invisible.
 *
 *   conn_*       connected to vera (the invite behind it went out from vera,
 *                except conn_inv's and everything's, which came from them)
 *   inv_*        sent vera an invite, in that state, with no connection row:
 *                which shows her nothing (decided 2026-11-27)
 *   got_*        was sent an invite by vera, in that state, with no connection row
 *   withdrawn_*  sent vera an invite that was withdrawn
 *   third_*      connected to `third`, or sent `third` an invite: not vera's
 *   handle_twin  sent an invite to vera_before's X account, under the handle "vera"
 *   inv_new_state  sent vera an invite that is in a state invites don't have today
 *   everything   connected to vera, invited her, published and pulled
 *   sela         published and pulled, and nothing to vera
 */
const EXPECTED: Record<string, [vera: Relation | null, out: Relation | null]> =
  {
    stranger: [null, null],
    conn_high: ["connection", null],
    inv_pending: [null, null],
    vera: ["self", null],
    got_pending: [null, null],
    conn_low: ["connection", null],
    inv_ignored: [null, null],
    inv_accepted: [null, null],
    inv_withdrawn: [null, null],
    got_ignored: [null, null],
    got_accepted: [null, null],
    got_withdrawn: [null, null],
    published: ["published", "published"],
    pulled: ["pulled", "pulled"],
    conn_published: ["connection", "published"],
    inv_pulled: ["pulled", "pulled"],
    pub_pulled: ["published", "published"],
    conn_inv: ["connection", null],
    conn_pulled: ["connection", "pulled"],
    inv_published: ["published", "published"],
    withdrawn_published: ["published", "published"],
    withdrawn_pulled: ["pulled", "pulled"],
    withdrawn_then_pending: [null, null],
    everything: ["connection", "published"],
    sela: ["published", "published"],
    third: [null, null],
    third_conn: [null, null],
    third_inv: [null, null],
    vera_before: [null, null],
    handle_twin: [null, null],
    inv_new_state: [null, null],
  };

/** The same when no pulled set is passed: whoever was visible only for having pulled is gone. */
const EXPECTED_WITHOUT_PULLS: typeof EXPECTED = {
  ...EXPECTED,
  pulled: [null, null],
  inv_pulled: [null, null],
  conn_pulled: ["connection", null],
  withdrawn_pulled: [null, null],
};

/** The members whose token has been pulled, as the chain would say. */
const PULLED_HANDLES = [
  "pulled",
  "inv_pulled",
  "pub_pulled",
  "conn_pulled",
  "withdrawn_pulled",
  "everything",
  "sela",
];

/** The name a card must carry where it isn't the member's own Bench name. */
const SHOWN_NAME: Record<string, string | null> = {
  // No Bench name: the name on X.
  conn_low: "X name of conn_low",
  // Neither.
  conn_pulled: null,
  // An empty Bench name is none.
  published: "X name of published",
};

const NOBODY = "00000000-0000-4000-8000-000000000000";
const NO_PULLS: Pulled = new Set();
const OWN: Relation[] = ["self", "connection"];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const idAt = (at: number) =>
  `${at.toString(16).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
const xUserIdOf = (handle: string) => `xid-${handle}-777`;

/** What the database holds of a member that must never come back. */
const secretsOf = (handle: string) => ({
  xUserId: xUserIdOf(handle),
  email: `${handle}@mail.example`,
  pendingEmail: `pending-${handle}@mail.example`,
  emailCodeHash: `code-hash-${handle}`,
  walletCiphertext: `v1.cipher.${handle}`,
  walletLookupHash: `lookup-hash-${handle}`,
});

describe("visibility, where there is nobody to ask about (every OS, no database)", () => {
  /** A database that fails whatever is asked of it. */
  const unasked = new Proxy(
    {},
    {
      get() {
        throw new Error(`asked, with ${xUserIdOf("vera")} and ${idAt(0x80)}`);
      },
    }
  ) as Database;
  const vera = { id: idAt(0x80), xUserId: xUserIdOf("vera") };

  test("no candidate that can name a member: nobody is seen, and the database isn't asked", async () => {
    const none = [
      [],
      ["", "not-a-uuid", idAt(0x10).slice(1), `${idAt(0x10)}0`],
      [null, 42, {}] as unknown as string[],
    ];
    for (const candidates of none) {
      for (const viewer of [vera, null]) {
        const pulled = new Set([idAt(0x10), "not-a-uuid"]);
        expect(
          (await visibleMembers(viewer, candidates, pulled, unasked)).size
        ).toBe(0);
        expect(
          (await identityCards(viewer, candidates, pulled, unasked)).size
        ).toBe(0);
      }
    }
  });

  test("a viewer that can't name a member knows nobody, and the database isn't asked", async () => {
    const nobodies = [
      { id: "not-a-member", xUserId: vera.xUserId },
      { id: "", xUserId: vera.xUserId },
      { id: vera.id, xUserId: "" },
      { id: vera.id },
      null,
    ] as unknown as NonNullable<Viewer>[];
    for (const nobody of nobodies)
      expect(await knownPeople(nobody, NO_PULLS, unasked)).toEqual([]);
  });

  test("whatever goes wrong when the database is asked, the error says only that it couldn't be read", async () => {
    const attempts = [
      () => visibleMembers(vera, [idAt(0x10)], NO_PULLS, unasked),
      () => visibleMembers(null, [idAt(0x10)], NO_PULLS, unasked),
      () => identityCards(vera, [idAt(0x10)], NO_PULLS, unasked),
      () => knownPeople(vera, NO_PULLS, unasked),
      () => publicPeople(NO_PULLS, unasked),
    ];
    for (const attempt of attempts) {
      const error = await attempt().then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(Error);
      const failure = error as Error;
      expect(failure.message).toBe(
        "visibility: the database could not be read"
      );
      expect(failure.cause).toBeUndefined();
      const everything = `${failure.stack}\n${inspect(failure, { depth: 8, showHidden: true })}`;
      expect(everything).not.toContain(vera.xUserId);
      expect(everything).not.toContain(vera.id);
      expect(everything).not.toContain("asked, with");
    }
  });
});

run("visibility: who may see whose token", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let narrow: postgres.Sql;
  let broken: postgres.Sql;
  let ownerDb: Database;
  /** The module's database: the app's role, with every statement it sends written down. */
  let database: Database;
  /** Tables cut down to the columns a decision may rest on. */
  let narrowDb: Database;
  /** No tables at all. */
  let brokenDb: Database;

  const sent: Array<{ query: string; parameters: unknown[] }> = [];
  /** The statements sent since `sent` was emptied, without the driver's own. */
  const statements = () =>
    sent
      .filter(({ query }) => !query.includes("pg_catalog.pg_type"))
      .map(({ query, parameters }) => ({
        text: query.replace(/\s+/g, " ").trim(),
        parameters: JSON.stringify(parameters),
      }));

  const ids: Record<string, string> = {};
  const numbers: Record<string, number> = {};
  const handleOf = (id: string) =>
    HANDLES.find((handle) => ids[handle] === id) ?? `no member: ${id}`;
  const idsOf = (handles: readonly string[]) => handles.map((h) => ids[h]);
  const viewerOf = (handle: string): NonNullable<Viewer> => ({
    id: ids[handle],
    xUserId: xUserIdOf(handle),
  });
  let PULLED: Pulled;

  async function addMember(seed: Seed) {
    const { handle } = seed;
    const [row] = await ownerDb
      .insert(users)
      .values({
        id: idAt(seed.at),
        xHandle: seed.xHandle ?? handle,
        benchHandle:
          seed.benchHandle === undefined ? `${handle}_bench` : seed.benchHandle,
        name: seed.name === undefined ? `Name of ${handle}` : seed.name,
        xName: seed.xName === undefined ? `X name of ${handle}` : seed.xName,
        xAvatarUrl:
          seed.avatar === undefined
            ? `https://img.example/${handle}.png`
            : seed.avatar,
        profilePublishedAt: seed.published ? new Date() : null,
        ...secretsOf(handle),
      })
      .returning({ id: users.id, tokenNumber: users.tokenNumber });
    ids[handle] = row.id;
    numbers[handle] = row.tokenNumber;
  }

  /** An invite from a member to an X account, in the given state. */
  async function invite(
    from: string,
    to: string,
    status: "pending" | "ignored" | "accepted" | "withdrawn",
    toXHandle = to
  ) {
    const [row] = await ownerDb
      .insert(connectionRequests)
      .values({
        fromUserId: ids[from],
        toXUserId: xUserIdOf(to),
        toXHandle,
        status,
        respondedAt: status === "pending" ? null : new Date(),
      })
      .returning({ id: connectionRequests.id });
    return row.id;
  }

  /** A connection, made by an accepted invite from `from` to `to`. */
  async function connect(from: string, to: string) {
    const requestId = await invite(from, to, "accepted");
    const [userAId, userBId] =
      ids[from] < ids[to] ? [ids[from], ids[to]] : [ids[to], ids[from]];
    await ownerDb.insert(connections).values({ userAId, userBId, requestId });
  }

  /** Empties the members' tables. Triggers don't fire in replica mode: test resets only. */
  async function reset() {
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`truncate table connections, connection_requests, sessions, users restart identity cascade`;
    });
    for (const handle of HANDLES) {
      delete ids[handle];
      delete numbers[handle];
    }
  }

  /** Who of `handles` the viewer sees, by handle. */
  async function seen(
    viewer: Viewer,
    handles: readonly string[],
    pulled: Pulled,
    on: Database = database
  ) {
    const visible = await visibleMembers(viewer, idsOf(handles), pulled, on);
    return Object.fromEntries(
      [...visible].map(([id, relation]) => [handleOf(id), relation])
    );
  }

  /** The visible members of a table above, by handle: column 0 for vera, 1 for a signed-out visitor. */
  function expected(
    table: typeof EXPECTED,
    column: 0 | 1,
    handles: readonly string[] = HANDLES
  ) {
    const visible: Record<string, Relation> = {};
    for (const handle of handles) {
      const relation = table[handle][column];
      if (relation !== null) visible[handle] = relation;
    }
    return visible;
  }

  /** The card a member must come back as. */
  function cardOf(handle: string, relation: Relation): KnownPerson {
    const seed = SEEDS.find((each) => each.handle === handle)!;
    return {
      tokenNumber: numbers[handle],
      xHandle: seed.xHandle ?? handle,
      benchHandle:
        seed.benchHandle === undefined ? `${handle}_bench` : seed.benchHandle,
      name: handle in SHOWN_NAME ? SHOWN_NAME[handle] : `Name of ${handle}`,
      avatarUrl:
        seed.avatar === undefined
          ? `https://img.example/${handle}.png`
          : seed.avatar,
      relation,
    };
  }

  /** Fails if anything that must stay in the database is in what was handed out. */
  function expectNothingSecret(handedOut: unknown) {
    const text = JSON.stringify(handedOut);
    for (const handle of HANDLES) {
      expect(text).not.toContain(ids[handle]);
      for (const secret of Object.values(secretsOf(handle)))
        expect(text).not.toContain(secret);
    }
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

    // Several connections, each of them the app's role from its first
    // statement on: the module must work with exactly bench_app's rights.
    app = postgres(url.toString(), {
      max: 4,
      onnotice: () => {},
      connection: { role: "bench_app" },
      debug: (_connection, query, parameters) =>
        sent.push({ query, parameters }),
    });
    database = drizzle(app);

    // The same rows through views that carry only what a decision may rest
    // on: ids, the X account id, whether a profile is published, the pair of
    // a connection, and an invite's sender, addressee and state. The token
    // number is there for the lists' order. Nothing says who a member is.
    await owner.unsafe(`
      create schema decision_only;
      create view decision_only.users as
        select id, x_user_id, profile_published_at, token_number from public.users;
      create view decision_only.connections as
        select user_a_id, user_b_id from public.connections;
      create view decision_only.connection_requests as
        select from_user_id, to_x_user_id, status from public.connection_requests;
    `);
    narrow = postgres(url.toString(), {
      max: 1,
      onnotice: () => {},
      connection: { search_path: "decision_only" },
    });
    narrowDb = drizzle(narrow);
    broken = postgres(url.toString(), {
      max: 1,
      onnotice: () => {},
      connection: { search_path: "pg_catalog" },
    });
    brokenDb = drizzle(broken);
  }, 60_000);

  afterAll(async () => {
    await broken?.end();
    await narrow?.end();
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  describe("with members in every relation to the viewer", () => {
    beforeAll(async () => {
      await reset();
      for (const seed of SEEDS) await addMember(seed);

      // Vera's connections. The invite behind each went out from vera, so for
      // vera only the connection row shows them.
      for (const other of [
        "conn_low",
        "conn_high",
        "conn_published",
        "conn_pulled",
      ])
        await connect("vera", other);
      // These two invited vera, and she accepted.
      await connect("conn_inv", "vera");
      await connect("everything", "vera");

      // Invites sent to vera, with no connection row: only the invite shows
      // its sender. (An accepted invite without one doesn't happen in the
      // app; here it keeps the invite rule apart from the connection rule.)
      await invite("inv_pending", "vera", "pending");
      await invite("inv_ignored", "vera", "ignored");
      await invite("inv_accepted", "vera", "accepted");
      await invite("inv_withdrawn", "vera", "withdrawn");
      await invite("inv_pulled", "vera", "pending");
      await invite("inv_published", "vera", "pending");
      await invite("withdrawn_published", "vera", "withdrawn");
      await invite("withdrawn_pulled", "vera", "withdrawn");
      await invite("withdrawn_then_pending", "vera", "withdrawn");
      await invite("withdrawn_then_pending", "vera", "pending");

      // Invites vera sent, in every state.
      await invite("vera", "got_pending", "pending");
      await invite("vera", "got_ignored", "ignored");
      await invite("vera", "got_accepted", "accepted");
      await invite("vera", "got_withdrawn", "withdrawn");

      // Other people's: a connection and an invite of `third`.
      await connect("third_conn", "third");
      await invite("third_inv", "third", "pending");
      // An invite to another X account, under the handle vera has now.
      await invite("handle_twin", "vera_before", "pending", "vera");
      // An invite to vera in a state that is added to the database here and
      // that the module has never heard of: it must show nothing.
      await owner.unsafe(
        `alter type connection_request_status add value if not exists 'blocked'`
      );
      await owner`
        insert into connection_requests (from_user_id, to_x_user_id, to_x_handle, status, responded_at)
        values (${ids.inv_new_state}, ${xUserIdOf("vera")}, 'vera', 'blocked', now())`;

      PULLED = new Set([
        ...idsOf(PULLED_HANDLES),
        // The chain may name a wallet whose member is gone, or the caller may err.
        NOBODY,
        "not-a-member",
      ]);
    }, 60_000);

    test("the members are as the tests take them to be", async () => {
      expect(Object.keys(EXPECTED).sort()).toEqual([...HANDLES].sort());
      // Token numbers rise in sign-up order, which is not the order of the ids.
      expect(HANDLES.map((h) => numbers[h])).toEqual(
        HANDLES.map((_, index) => index + 1)
      );
      expect(
        [...HANDLES].sort((a, b) => (ids[a] < ids[b] ? -1 : 1))
      ).not.toEqual(HANDLES);
      // Vera is `user_b` with conn_low and `user_a` with conn_high.
      const pairs = await owner`
        select user_a_id, user_b_id from connections
        where user_a_id = ${ids.vera} or user_b_id = ${ids.vera}
        order by user_a_id, user_b_id`;
      const sides = pairs.map((pair) =>
        pair.user_a_id === ids.vera
          ? `vera, ${handleOf(pair.user_b_id)}`
          : `${handleOf(pair.user_a_id)}, vera`
      );
      expect(sides).toContain("conn_low, vera");
      expect(sides).toContain("vera, conn_high");
      expect(sides).toHaveLength(6);
      // Two X accounts carry the handle "vera".
      const twins =
        await owner`select x_user_id from users where x_handle = 'vera' order by x_user_id`;
      expect(twins.map((twin) => twin.x_user_id)).toEqual([
        xUserIdOf("vera"),
        xUserIdOf("vera_before"),
      ]);
      // The module's connections run as bench_app, without superuser rights.
      const [role] =
        await app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`;
      expect({ ...role }).toEqual({ name: "bench_app", superuser: false });
    });

    // ---- the decision ------------------------------------------------------

    describe("a member who looks", () => {
      test("sees herself, her connections, those who invited her, and the public profiles: each asked for alone", async () => {
        for (const handle of HANDLES) {
          expect(await seen(viewerOf("vera"), [handle], PULLED)).toEqual(
            expected(EXPECTED, 0, [handle])
          );
        }
      });

      test("sees the same when all are asked for at once, in the order asked", async () => {
        const visible = await visibleMembers(
          viewerOf("vera"),
          idsOf(HANDLES),
          PULLED,
          database
        );
        expect(Object.fromEntries(visible)).toEqual(
          Object.fromEntries(
            Object.entries(expected(EXPECTED, 0)).map(([handle, relation]) => [
              ids[handle],
              relation,
            ])
          )
        );
        expect([...visible.keys()].map(handleOf)).toEqual(
          HANDLES.filter((handle) => EXPECTED[handle][0] !== null)
        );
        const backwards = [...HANDLES].reverse();
        expect(
          Object.keys(await seen(viewerOf("vera"), backwards, PULLED))
        ).toEqual(backwards.filter((handle) => EXPECTED[handle][0] !== null));
      });

      test("is connected whichever side of the pair she is, and the other sees her too", async () => {
        const vera = viewerOf("vera");
        expect(await seen(vera, ["conn_low", "conn_high"], NO_PULLS)).toEqual({
          conn_low: "connection",
          conn_high: "connection",
        });
        for (const other of ["conn_low", "conn_high", "conn_inv"])
          expect(await seen(viewerOf(other), ["vera"], NO_PULLS)).toEqual({
            vera: "connection",
          });
      });

      test("sees nothing of who invited her, in any state of the invite: an invite shows nothing of its sender's token (decided 2026-11-27)", async () => {
        expect(
          await seen(
            viewerOf("vera"),
            [
              "inv_pending",
              "inv_ignored",
              "inv_accepted",
              "inv_withdrawn",
              "withdrawn_then_pending",
            ],
            NO_PULLS
          )
        ).toEqual({});
      });

      test("an invite in a state invites don't have today shows nothing either", async () => {
        const [row] = await owner`
          select status::text as status from connection_requests
          where from_user_id = ${ids.inv_new_state}`;
        expect(row.status).toBe("blocked");
        expect(await seen(viewerOf("vera"), ["inv_new_state"], PULLED)).toEqual(
          {}
        );
        expect(
          (await knownPeople(viewerOf("vera"), PULLED, database)).map(
            (person) => person.xHandle
          )
        ).not.toContain("inv_new_state");
      });

      test("an invite shows nothing either way: not the invited to the sender, nor the sender to the invited", async () => {
        const got = [
          "got_pending",
          "got_ignored",
          "got_accepted",
          "got_withdrawn",
        ];
        expect(await seen(viewerOf("vera"), got, PULLED)).toEqual({});
        // The other way round, none of them sees vera, who invited them.
        for (const handle of got)
          expect(await seen(viewerOf(handle), ["vera"], PULLED)).toEqual({});
        // And those who invited vera see nothing of her.
        for (const handle of [
          "inv_pending",
          "inv_ignored",
          "inv_accepted",
          "inv_withdrawn",
        ])
          expect(await seen(viewerOf(handle), ["vera"], PULLED)).toEqual({});
      });

      test("sees nothing through other people's connections and invites", async () => {
        const others = ["third", "third_conn", "third_inv"];
        expect(await seen(viewerOf("vera"), others, PULLED)).toEqual({});
        // They are `third`'s, who sees them, and nothing of vera's.
        expect(await seen(viewerOf("third"), HANDLES, NO_PULLS)).toEqual({
          third: "self",
          third_conn: "connection",
          ...expected(EXPECTED_WITHOUT_PULLS, 1),
        });
      });

      test("an invite shows nothing, whichever X account or handle it names", async () => {
        // handle_twin invited another X account, under the handle "vera".
        expect(await seen(viewerOf("vera"), ["handle_twin"], PULLED)).toEqual(
          {}
        );
        // That account's member sees nothing of handle_twin either.
        expect(await seen(viewerOf("vera_before"), HANDLES, NO_PULLS)).toEqual({
          vera_before: "self",
          ...expected(EXPECTED_WITHOUT_PULLS, 1),
        });
      });

      test("the strongest reason is the one reported", async () => {
        const vera = viewerOf("vera");
        const both = [
          "conn_published",
          "conn_pulled",
          "conn_inv",
          "inv_pulled",
          "inv_published",
          "pub_pulled",
          "everything",
        ];
        expect(await seen(vera, both, PULLED)).toEqual({
          // Connected and published, connected and pulled, connected and invited.
          conn_published: "connection",
          conn_pulled: "connection",
          conn_inv: "connection",
          // Invited and pulled, invited and published: the invite counts for
          // nothing, the public profile does.
          inv_pulled: "pulled",
          inv_published: "published",
          // Published and pulled.
          pub_pulled: "published",
          // All four at once.
          everything: "connection",
        });
        // Herself before everything: sela is published and pulled.
        expect(await seen(viewerOf("sela"), ["sela"], PULLED)).toEqual({
          sela: "self",
        });
        expect(await seen(vera, ["sela"], PULLED)).toEqual({
          sela: "published",
        });
      });

      test("is asked about with a statement that names no invite: an invite counts for nothing (decided 2026-11-27)", async () => {
        sent.length = 0;
        await visibleMembers(
          viewerOf("vera"),
          idsOf(HANDLES),
          PULLED,
          database
        );
        const [decision, ...more] = statements();
        expect(more).toEqual([]);
        expect(decision.text).not.toContain("connection_requests");
        expect(decision.text).not.toContain("invited_you");
        expect(decision.text).toContain("connections");
      });
    });

    describe("a signed-out visitor", () => {
      test("sees only published and pulled profiles: each asked for alone, and all at once", async () => {
        for (const handle of HANDLES) {
          expect(await seen(null, [handle], PULLED)).toEqual(
            expected(EXPECTED, 1, [handle])
          );
        }
        expect(await seen(null, HANDLES, PULLED)).toEqual(
          expected(EXPECTED, 1)
        );
        expect(Object.values(await seen(null, HANDLES, PULLED)).sort()).toEqual(
          [
            "published",
            "published",
            "published",
            "published",
            "published",
            "published",
            "published",
            "pulled",
            "pulled",
            "pulled",
            "pulled",
          ]
        );
      });

      test("is asked about with a statement that names no connection and no invite", async () => {
        sent.length = 0;
        await visibleMembers(null, idsOf(HANDLES), PULLED, database);
        const [decision, ...more] = statements();
        expect(more).toEqual([]);
        for (const word of [
          "connections",
          "connection_requests",
          "viewer",
          "x_user_id",
          "self",
          "invited_you",
        ])
          expect(decision.text).not.toContain(word);
        expect(decision.text).toContain("profile_published_at is not null");
      });
    });

    describe("a pull", () => {
      test("counts only through the set that is passed", async () => {
        const vera = viewerOf("vera");
        expect(await seen(vera, HANDLES, NO_PULLS)).toEqual(
          expected(EXPECTED_WITHOUT_PULLS, 0)
        );
        expect(await seen(null, HANDLES, NO_PULLS)).toEqual(
          expected(EXPECTED_WITHOUT_PULLS, 1)
        );
        // A set that names one member shows that member, and nobody else.
        const one = new Set([ids.withdrawn_pulled]);
        expect(await seen(vera, HANDLES, one)).toEqual({
          ...expected(EXPECTED_WITHOUT_PULLS, 0),
          withdrawn_pulled: "pulled",
        });
        expect(await seen(null, HANDLES, one)).toEqual({
          ...expected(EXPECTED_WITHOUT_PULLS, 1),
          withdrawn_pulled: "pulled",
        });
      });

      test("shows nobody who isn't asked for, and nobody the database doesn't hold", async () => {
        // The set names seven members; only the candidates among them count.
        expect(await seen(null, ["stranger", "pulled"], PULLED)).toEqual({
          pulled: "pulled",
        });
        const visible = await visibleMembers(
          viewerOf("vera"),
          [NOBODY, "not-a-member", ids.stranger],
          PULLED,
          database
        );
        expect(visible.size).toBe(0);
      });

      test("of the pulled set, the statement is given only the candidates in it", async () => {
        sent.length = 0;
        await visibleMembers(
          viewerOf("vera"),
          [ids.stranger, ids.pulled],
          PULLED,
          database
        );
        const [decision] = statements();
        const given = new Set(decision.parameters.match(UUID));
        expect(given).toEqual(new Set([ids.vera, ids.stranger, ids.pulled]));
      });

      test("ids in upper case in the set name the same members", async () => {
        const shouted = new Set([ids.pulled.toUpperCase()]);
        expect(await seen(null, ["pulled", "stranger"], shouted)).toEqual({
          pulled: "pulled",
        });
      });
    });

    describe("the candidates", () => {
      test("anything that is no member's id is ignored, without an error", async () => {
        const vera = viewerOf("vera");
        const odd = [
          "",
          " ",
          "not-a-uuid",
          "'; drop table users; --",
          `${ids.conn_low}x`,
          ` ${ids.conn_low}`,
          ids.conn_low.replace(/-/g, ""),
          `{${ids.conn_low}}`,
          xUserIdOf("conn_low"),
          "conn_low",
          null,
          undefined,
          42,
          {},
          [ids.conn_low],
        ] as unknown as string[];
        expect((await visibleMembers(vera, odd, PULLED, database)).size).toBe(
          0
        );
        expect(
          Object.fromEntries(
            await visibleMembers(
              vera,
              [...odd, ids.conn_low, ...odd],
              PULLED,
              database
            )
          )
        ).toEqual({ [ids.conn_low]: "connection" });
        expect((await identityCards(vera, odd, PULLED, database)).size).toBe(0);
        // In the pulled set too.
        const oddPulls = new Set([...odd, ids.pulled]);
        expect(await seen(null, ["pulled", "stranger"], oddPulls)).toEqual({
          pulled: "pulled",
        });
        const [{ total }] =
          await owner`select count(*)::int as total from users`;
        expect(total).toBe(HANDLES.length);
      });

      test("an id that names no member comes out like a member who can't be seen: absent", async () => {
        const vera = viewerOf("vera");
        const asked = [NOBODY, ids.stranger, ids.inv_withdrawn];
        expect((await visibleMembers(vera, asked, PULLED, database)).size).toBe(
          0
        );
        expect((await identityCards(vera, asked, PULLED, database)).size).toBe(
          0
        );
        expect((await visibleMembers(null, asked, PULLED, database)).size).toBe(
          0
        );
      });

      test("ids in upper case and ids given twice name one member each, keyed as the database spells them", async () => {
        const visible = await visibleMembers(
          viewerOf("vera"),
          [
            ids.conn_high.toUpperCase(),
            ids.conn_high,
            ids.vera,
            ids.vera.toUpperCase(),
            ids.conn_high,
          ],
          NO_PULLS,
          database
        );
        expect([...visible]).toEqual([
          [ids.conn_high, "connection"],
          [ids.vera, "self"],
        ]);
        // Given in upper case alone, too: for the decision and for the cards.
        const shouted = [ids.conn_low.toUpperCase()];
        expect([
          ...(await visibleMembers(
            viewerOf("vera"),
            shouted,
            NO_PULLS,
            database
          )),
        ]).toEqual([[ids.conn_low, "connection"]]);
        expect([
          ...(await identityCards(
            viewerOf("vera"),
            shouted,
            NO_PULLS,
            database
          )),
        ]).toEqual([[ids.conn_low, cardOf("conn_low", "connection")]]);
        // The viewer's own id in upper case is still theirs.
        const shouting = { ...viewerOf("vera"), id: ids.vera.toUpperCase() };
        expect(await seen(shouting, HANDLES, PULLED)).toEqual(
          expected(EXPECTED, 0)
        );
      });

      test("no candidate, no statement", async () => {
        sent.length = 0;
        const vera = viewerOf("vera");
        for (const none of [[], ["not-a-uuid", ""]]) {
          expect(
            (await visibleMembers(vera, none, PULLED, database)).size
          ).toBe(0);
          expect(
            (await visibleMembers(null, none, PULLED, database)).size
          ).toBe(0);
          expect((await identityCards(vera, none, PULLED, database)).size).toBe(
            0
          );
        }
        expect(statements()).toEqual([]);
      });

      test("more candidates than a statement has parameters are still one statement", async () => {
        const crowd = Array.from({ length: 70_000 }, () => crypto.randomUUID());
        crowd.splice(35_000, 0, ids.conn_low);
        crowd.push(ids.published, ids.stranger);
        sent.length = 0;
        const visible = await visibleMembers(
          viewerOf("vera"),
          crowd,
          new Set(crowd),
          database
        );
        // Everyone in the crowd counts as pulled here, and only the stranger,
        // of those who exist, had no other reason.
        expect([...visible]).toEqual([
          [ids.conn_low, "connection"],
          [ids.published, "published"],
          [ids.stranger, "pulled"],
        ]);
        expect(statements()).toHaveLength(1);
      }, 60_000);
    });

    describe("a viewer who is no member", () => {
      test("an id and an X account id that don't belong to one member see what a signed-out visitor sees", async () => {
        const nobodies: Viewer[] = [
          // A member's id with another member's X account, both ways round.
          { id: ids.vera, xUserId: xUserIdOf("stranger") },
          { id: ids.stranger, xUserId: xUserIdOf("vera") },
          // A member's id with an X account nobody has, or with none.
          { id: ids.vera, xUserId: "xid-nobody-777" },
          { id: ids.vera, xUserId: "" },
          // X account ids are compared as they are.
          { id: ids.vera, xUserId: xUserIdOf("vera").toUpperCase() },
          { id: ids.vera, xUserId: ` ${xUserIdOf("vera")}` },
          // An id that names nobody, or is no id, with a member's X account.
          { id: NOBODY, xUserId: xUserIdOf("vera") },
          { id: "not-a-member", xUserId: xUserIdOf("vera") },
          { id: "", xUserId: xUserIdOf("vera") },
          { id: null, xUserId: xUserIdOf("vera") } as unknown as Viewer,
          { id: ids.vera, xUserId: null } as unknown as Viewer,
          { id: ids.vera } as unknown as Viewer,
        ];
        for (const nobody of nobodies) {
          expect(await seen(nobody, HANDLES, PULLED)).toEqual(
            expected(EXPECTED, 1)
          );
          expect(await seen(nobody, HANDLES, NO_PULLS)).toEqual(
            expected(EXPECTED_WITHOUT_PULLS, 1)
          );
          // Nobody is theirs: not even the member whose id it is.
          expect(
            await knownPeople(nobody as NonNullable<Viewer>, PULLED, database)
          ).toEqual([]);
          const cards = await identityCards(
            nobody,
            idsOf(HANDLES),
            PULLED,
            database
          );
          expect([...cards.keys()].map(handleOf)).toEqual(
            HANDLES.filter((handle) => EXPECTED[handle][1] !== null)
          );
        }
      });
    });

    describe("the decision", () => {
      test("is one statement that returns ids and reasons, and names no column that says who a member is", async () => {
        sent.length = 0;
        await visibleMembers(
          viewerOf("vera"),
          idsOf(HANDLES),
          PULLED,
          database
        );
        const [decision, ...more] = statements();
        expect(more).toEqual([]);
        expect(decision.text).toStartWith(
          "select decided.id, decided.relation from ("
        );
        // A candidate without a reason doesn't leave the database, not even
        // as an id: the answer can't say that such a member exists.
        expect(decision.text).toEndWith(
          ") decided where decided.relation is not null"
        );
        for (const column of [
          "token_number",
          "x_handle",
          "x_name",
          "x_avatar_url",
          "bench_handle",
          "name",
          "email",
          "wallet",
          "to_x_handle",
          "to_x_name",
        ])
          expect(decision.text).not.toContain(column);
      });

      test("the lists gather ids alone before it: three statements each, and only the last reads who the members are", async () => {
        const identity = [
          "x_handle",
          "x_name",
          "x_avatar_url",
          "bench_handle",
          "name",
          "email",
          "wallet",
        ];
        sent.length = 0;
        await knownPeople(viewerOf("vera"), PULLED, database);
        const known = statements();
        sent.length = 0;
        await publicPeople(PULLED, database);
        const everyone = statements();
        for (const [gathering, decision, reading, ...more] of [
          known,
          everyone,
        ]) {
          expect(more).toEqual([]);
          expect(gathering.text).toStartWith(
            'select member.id from "users" member where '
          );
          expect(gathering.text).toMatch(/ limit \$\d+$/);
          for (const column of identity)
            expect(gathering.text).not.toContain(column);
          expect(decision.text).toStartWith(
            "select decided.id, decided.relation from ("
          );
          expect(reading.text).toStartWith('select "id", "token_number", ');
          // The reading asks for exactly the ids the gathering found and the
          // decision passed.
          expect(new Set(reading.parameters.match(UUID))).toEqual(
            new Set(
              gathering === known[0]
                ? idsOf(HANDLES.filter((h) => OWN.includes(EXPECTED[h][0]!)))
                : idsOf(HANDLES.filter((h) => EXPECTED[h][1] !== null))
            )
          );
        }
        // The public list's statements name no viewer, no connection and no invite.
        for (const statement of everyone)
          for (const word of ["viewer", "connections", "connection_requests"])
            expect(statement.text).not.toContain(word);
      });

      test("rests on nothing but ids, the X account id, the published flag, pairs and invites: it runs on tables that hold nothing else", async () => {
        const vera = viewerOf("vera");
        expect(await seen(vera, HANDLES, PULLED, narrowDb)).toEqual(
          expected(EXPECTED, 0)
        );
        expect(await seen(vera, HANDLES, NO_PULLS, narrowDb)).toEqual(
          expected(EXPECTED_WITHOUT_PULLS, 0)
        );
        expect(await seen(null, HANDLES, PULLED, narrowDb)).toEqual(
          expected(EXPECTED, 1)
        );
        expect(
          await seen(viewerOf("third"), HANDLES, NO_PULLS, narrowDb)
        ).toEqual({
          third: "self",
          third_conn: "connection",
          ...expected(EXPECTED_WITHOUT_PULLS, 1),
        });
        // Who a member is can't be read there: the cards fail, and say nothing.
        await expect(
          identityCards(vera, idsOf(HANDLES), PULLED, narrowDb)
        ).rejects.toThrow("visibility: the database could not be read (42703)");
        // When nobody passes, nothing more is read, so nothing fails.
        expect(
          (await identityCards(vera, [ids.stranger], PULLED, narrowDb)).size
        ).toBe(0);
        // The same for a list's gathering: it runs there, and a viewer for
        // whom nobody passes gets an empty list, not an error. (The stranger
        // has no connection, and no invite went to that X account.)
        expect(
          await knownPeople(
            { id: ids.stranger, xUserId: "xid-nobody-777" },
            PULLED,
            narrowDb
          )
        ).toEqual([]);
      });
    });

    // ---- the cards ---------------------------------------------------------

    describe("identity cards", () => {
      const lookers = (): Viewer[] => [
        viewerOf("vera"),
        null,
        viewerOf("third"),
        viewerOf("got_pending"),
        viewerOf("conn_low"),
        viewerOf("sela"),
        viewerOf("stranger"),
        viewerOf("vera_before"),
        { id: ids.vera, xUserId: xUserIdOf("stranger") },
      ];

      test("are handed out for exactly the members the decision passed, with its reasons", async () => {
        for (const viewer of lookers()) {
          for (const pulled of [PULLED, NO_PULLS]) {
            const visible = await visibleMembers(
              viewer,
              idsOf(HANDLES),
              pulled,
              database
            );
            const cards = await identityCards(
              viewer,
              idsOf(HANDLES),
              pulled,
              database
            );
            expect([...cards.keys()]).toEqual([...visible.keys()]);
            for (const [id, card] of cards)
              expect(card.relation).toBe(visible.get(id)!);
            // Each candidate alone, too.
            for (const handle of HANDLES) {
              const alone = await identityCards(
                viewer,
                [ids[handle]],
                pulled,
                database
              );
              expect([...alone.keys()]).toEqual(
                visible.has(ids[handle]) ? [ids[handle]] : []
              );
            }
          }
        }
      }, 60_000);

      test("carry the member's token number, handles, name and picture, and the reason", async () => {
        const cards = await identityCards(
          viewerOf("vera"),
          idsOf(HANDLES),
          PULLED,
          database
        );
        expect(Object.fromEntries(cards)).toEqual(
          Object.fromEntries(
            HANDLES.filter((handle) => EXPECTED[handle][0] !== null).map(
              (handle) => [ids[handle], cardOf(handle, EXPECTED[handle][0]!)]
            )
          )
        );
        // Spelled out for some: the Bench name, the name on X where there is
        // no Bench name, neither, no Bench handle and no picture.
        expect(cards.get(ids.vera)).toEqual({
          tokenNumber: 4,
          xHandle: "vera",
          benchHandle: "vera_bench",
          name: "Name of vera",
          avatarUrl: "https://img.example/vera.png",
          relation: "self",
        });
        expect(cards.get(ids.conn_low)?.name).toBe("X name of conn_low");
        expect(cards.get(ids.conn_pulled)?.name).toBeNull();
        expect(cards.get(ids.published)?.name).toBe("X name of published");
        expect(cards.get(ids.conn_high)).toEqual({
          tokenNumber: 2,
          xHandle: "conn_high",
          benchHandle: null,
          name: "Name of conn_high",
          avatarUrl: null,
          relation: "connection",
        });
        // A signed-out visitor's cards are the same people's, as public profiles.
        const publicCards = await identityCards(
          null,
          idsOf(HANDLES),
          PULLED,
          database
        );
        expect(Object.fromEntries(publicCards)).toEqual(
          Object.fromEntries(
            HANDLES.filter((handle) => EXPECTED[handle][1] !== null).map(
              (handle) => [ids[handle], cardOf(handle, EXPECTED[handle][1]!)]
            )
          )
        );
      });

      test("have exactly the fields of a known person: nothing else rides along", async () => {
        const fields = [
          "avatarUrl",
          "benchHandle",
          "name",
          "relation",
          "tokenNumber",
          "xHandle",
        ];
        for (const viewer of lookers()) {
          const cards = await identityCards(
            viewer,
            idsOf(HANDLES),
            PULLED,
            database
          );
          for (const card of cards.values()) {
            expect(Object.keys(card).sort()).toEqual(fields);
            expect(Reflect.ownKeys(card)).toHaveLength(fields.length);
            expect(Object.getPrototypeOf(card)).toBe(Object.prototype);
          }
          // No internal id, X account id, email, code hash or wallet in them.
          expectNothingSecret([...cards.values()]);
        }
      });

      test("who a member is gets read only for the ids that passed", async () => {
        sent.length = 0;
        const asked = ["stranger", "conn_low", "got_pending", "inv_withdrawn"];
        const cards = await identityCards(
          viewerOf("vera"),
          idsOf(asked),
          PULLED,
          database
        );
        expect([...cards.keys()]).toEqual([ids.conn_low]);
        const [decision, reading, ...more] = statements();
        expect(more).toEqual([]);
        expect(decision.text).toStartWith(
          "select decided.id, decided.relation"
        );
        // The reading: these columns of the members' table and no others,
        // for the one id that passed.
        const columns =
          /^select (.+) from "users" where "users"."id" = any\(\$1::uuid\[\]\)$/.exec(
            reading.text
          );
        expect(columns?.[1].split(", ")).toEqual([
          '"id"',
          '"token_number"',
          '"x_handle"',
          '"bench_handle"',
          '"name"',
          '"x_name"',
          '"x_avatar_url"',
        ]);
        expect(reading.parameters.match(UUID)).toEqual([ids.conn_low]);
      });

      test("when nobody passes, nothing is read", async () => {
        sent.length = 0;
        const cards = await identityCards(
          viewerOf("vera"),
          idsOf(["stranger", "got_pending", "inv_withdrawn", "third_conn"]),
          PULLED,
          database
        );
        expect(cards.size).toBe(0);
        expect(statements()).toHaveLength(1);
      });
    });

    // ---- the lists ---------------------------------------------------------

    describe("known people", () => {
      test("are the viewer and their connections, by token number: nobody who only invited them", async () => {
        const known = await knownPeople(viewerOf("vera"), PULLED, database);
        expect(known).toEqual(
          HANDLES.filter((handle) =>
            OWN.includes(EXPECTED[handle][0] as Relation)
          ).map((handle) => cardOf(handle, EXPECTED[handle][0]!))
        );
        expect(known.map((person) => person.xHandle)).toEqual([
          "conn_high",
          "vera",
          "conn_low",
          "conn_published",
          "conn_inv",
          "conn_pulled",
          "everything",
        ]);
        const order = known.map((person) => person.tokenNumber);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expectNothingSecret(known);
        // The pulled set changes nothing about them.
        expect(await knownPeople(viewerOf("vera"), NO_PULLS, database)).toEqual(
          known
        );
      });

      test("hold no public profile the viewer has no tie to, and nobody whose invite was withdrawn", async () => {
        const known = await knownPeople(viewerOf("vera"), PULLED, database);
        const handles = known.map((person) => person.xHandle);
        for (const absent of [
          "published",
          "pulled",
          "pub_pulled",
          "sela",
          "withdrawn_published",
          "withdrawn_pulled",
          "inv_withdrawn",
          "got_pending",
          "got_accepted",
          "stranger",
          "handle_twin",
        ])
          expect(handles).not.toContain(absent);
        expect(new Set(known.map((person) => person.relation))).toEqual(
          new Set(OWN)
        );
      });

      test("for a member with no tie to anyone are just themselves", async () => {
        expect(
          await knownPeople(viewerOf("stranger"), PULLED, database)
        ).toEqual([cardOf("stranger", "self")]);
        // Published and pulled, and still only herself: her own list isn't the public one.
        expect(await knownPeople(viewerOf("sela"), PULLED, database)).toEqual([
          cardOf("sela", "self"),
        ]);
      });

      test("for others are theirs: an invite counts for neither side", async () => {
        expect(
          await knownPeople(viewerOf("got_pending"), PULLED, database)
        ).toEqual([cardOf("got_pending", "self")]);
        expect(
          await knownPeople(viewerOf("inv_pending"), PULLED, database)
        ).toEqual([cardOf("inv_pending", "self")]);
        expect(await knownPeople(viewerOf("third"), PULLED, database)).toEqual([
          cardOf("third", "self"),
          cardOf("third_conn", "connection"),
        ]);
        expect(
          await knownPeople(viewerOf("vera_before"), PULLED, database)
        ).toEqual([cardOf("vera_before", "self")]);
      });

      test("a viewer that can't name a member knows nobody, and nothing is asked", async () => {
        sent.length = 0;
        for (const nobody of [
          { id: "not-a-member", xUserId: xUserIdOf("vera") },
          { id: ids.vera, xUserId: "" },
          null,
        ])
          expect(
            await knownPeople(nobody as NonNullable<Viewer>, PULLED, database)
          ).toEqual([]);
        expect(statements()).toEqual([]);
      });
    });

    describe("public people", () => {
      test("are the members who published or pulled, by token number, with which of the two", async () => {
        const everyone = await publicPeople(PULLED, database);
        expect(everyone).toEqual(
          HANDLES.filter((handle) => EXPECTED[handle][1] !== null).map(
            (handle) => cardOf(handle, EXPECTED[handle][1]!)
          )
        );
        expect(
          everyone.map((person) => [person.xHandle, person.relation])
        ).toEqual([
          ["published", "published"],
          ["pulled", "pulled"],
          ["conn_published", "published"],
          ["inv_pulled", "pulled"],
          ["pub_pulled", "published"],
          ["conn_pulled", "pulled"],
          ["inv_published", "published"],
          ["withdrawn_published", "published"],
          ["withdrawn_pulled", "pulled"],
          ["everything", "published"],
          ["sela", "published"],
        ]);
        const order = everyone.map((person) => person.tokenNumber);
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expectNothingSecret(everyone);
      });

      test("without pulls are the published alone; a pull adds exactly its member", async () => {
        const published = await publicPeople(NO_PULLS, database);
        expect(published.map((person) => person.xHandle)).toEqual([
          "published",
          "conn_published",
          "pub_pulled",
          "inv_published",
          "withdrawn_published",
          "everything",
          "sela",
        ]);
        expect(new Set(published.map((person) => person.relation))).toEqual(
          new Set(["published"])
        );
        const withOne = await publicPeople(
          new Set([ids.stranger, NOBODY, "not-a-member"]),
          database
        );
        expect(withOne).toEqual(
          [...published, cardOf("stranger", "pulled")].sort(
            (a, b) => a.tokenNumber - b.tokenNumber
          )
        );
      });

      test("are what a signed-out visitor is shown of everyone, and each member sees them too", async () => {
        const everyone = await publicPeople(PULLED, database);
        const cards = await identityCards(
          null,
          idsOf(HANDLES),
          PULLED,
          database
        );
        expect(everyone).toEqual([...cards.values()]);
        // Nobody on the public list is hidden from a member who looks.
        const vera = await identityCards(
          viewerOf("vera"),
          idsOf(HANDLES),
          PULLED,
          database
        );
        const shownToVera = [...vera.values()].map((person) => person.xHandle);
        for (const person of everyone)
          expect(shownToVera).toContain(person.xHandle);
      });
    });

    // ---- what a failure says -------------------------------------------------

    describe("when the database fails", () => {
      test("the error names no member, no X account and no statement", async () => {
        const vera = viewerOf("vera");
        const attempts: Array<[string, () => Promise<unknown>]> = [
          [
            "visibleMembers",
            () => visibleMembers(vera, idsOf(HANDLES), PULLED, brokenDb),
          ],
          [
            "identityCards",
            () => identityCards(vera, idsOf(HANDLES), PULLED, brokenDb),
          ],
          ["knownPeople", () => knownPeople(vera, PULLED, brokenDb)],
          ["publicPeople", () => publicPeople(PULLED, brokenDb)],
          // The reading of who the members are, after a decision that worked.
          [
            "identityCards, reading",
            () => identityCards(vera, idsOf(HANDLES), PULLED, narrowDb),
          ],
          ["knownPeople, reading", () => knownPeople(vera, PULLED, narrowDb)],
          ["publicPeople, reading", () => publicPeople(PULLED, narrowDb)],
        ];
        for (const [name, attempt] of attempts) {
          const error = await attempt().then(
            () => null,
            (thrown: unknown) => thrown
          );
          expect([name, error instanceof Error]).toEqual([name, true]);
          const failure = error as Error;
          expect(failure.message).toMatch(
            /^visibility: the database could not be read \((42P01|42703)\)$/
          );
          expect(failure.cause).toBeUndefined();
          const everything = [
            String(failure),
            failure.stack,
            inspect(failure, { depth: 8, showHidden: true }),
            JSON.stringify(failure, Object.getOwnPropertyNames(failure)),
          ].join("\n");
          for (const handle of HANDLES) {
            expect(everything).not.toContain(ids[handle]);
            expect(everything).not.toContain(xUserIdOf(handle));
          }
          for (const word of ["select ", "params", "Failed query", "uuid"])
            expect(everything).not.toContain(word);
        }
      });
    });
  });

  // ---- bounds ----------------------------------------------------------------

  describe("with nobody, and then with more people than a list holds", () => {
    beforeAll(async () => {
      await reset();
    }, 60_000);

    test("an empty database has no public people, whatever the chain says, and nobody to see", async () => {
      expect(await publicPeople(NO_PULLS, database)).toEqual([]);
      expect(await publicPeople(new Set([NOBODY]), database)).toEqual([]);
      expect(
        (await visibleMembers(null, [NOBODY], new Set([NOBODY]), database)).size
      ).toBe(0);
      expect(
        await knownPeople(
          { id: NOBODY, xUserId: "xid-nobody-777" },
          NO_PULLS,
          database
        )
      ).toEqual([]);
    });

    describe("more people than a list holds", () => {
      /** Members with the lowest token numbers: private, and nothing to vera. */
      const EARLY = 10;
      /** Published members each connected with vera: three more than a list holds. */
      const CROWD = PEOPLE_LIMIT + 3;
      /** Vera signed up last. */
      const VERA_NUMBER = EARLY + CROWD + 1;
      let vera: NonNullable<Viewer>;
      let earliest: string;

      beforeAll(async () => {
        // Token numbers are given here, so that the rows don't lie in their
        // order: the crowd is written highest number first, the early
        // members after it. A list that is cut without being ordered, or
        // gathered from everyone, comes out different.
        await owner`
          insert into users (x_user_id, x_handle, profile_published_at, token_number)
          overriding system value
          select 'xid-crowd-' || n, 'crowd' || n, now(), ${EARLY} + n
          from generate_series(${CROWD}, 1, -1) n`;
        await owner`
          insert into users (x_user_id, x_handle, token_number)
          overriding system value
          select 'xid-early-' || n, 'early' || n, n
          from generate_series(1, ${EARLY}) n`;
        const [row] = await owner`
          insert into users (x_user_id, x_handle, token_number)
          overriding system value
          values (${xUserIdOf("vera")}, 'vera', ${VERA_NUMBER})
          returning id`;
        vera = { id: row.id, xUserId: xUserIdOf("vera") };
        await owner`
          insert into connection_requests (from_user_id, to_x_user_id, to_x_handle, status)
          select id, ${vera.xUserId}, 'vera', 'accepted' from users where x_handle like 'crowd%'`;
        await owner`
          insert into connections (user_a_id, user_b_id, request_id)
          select least(request.from_user_id, ${vera.id}::uuid),
                 greatest(request.from_user_id, ${vera.id}::uuid),
                 request.id
          from connection_requests request
          where request.to_x_user_id = ${vera.xUserId}`;
        const [first] =
          await owner`select id from users where token_number = 1`;
        earliest = first.id;
      }, 120_000);

      const numbersFrom = (first: number, count: number) =>
        Array.from({ length: count }, (_, index) => first + index);

      test("the public list stops at the limit, lowest token numbers first", async () => {
        const everyone = await publicPeople(NO_PULLS, database);
        expect(everyone).toHaveLength(PEOPLE_LIMIT);
        // The early members aren't public; the crowd's first is number 11.
        expect(everyone.map((person) => person.tokenNumber)).toEqual(
          numbersFrom(EARLY + 1, PEOPLE_LIMIT)
        );
        expect(new Set(everyone.map((person) => person.relation))).toEqual(
          new Set(["published"])
        );
      }, 120_000);

      test("a pull puts its member on the public list, in their place by token number", async () => {
        const everyone = await publicPeople(new Set([earliest]), database);
        expect(everyone).toHaveLength(PEOPLE_LIMIT);
        expect(everyone.map((person) => person.tokenNumber)).toEqual([
          1,
          ...numbersFrom(EARLY + 1, PEOPLE_LIMIT - 1),
        ]);
        expect(everyone[0]).toEqual({
          tokenNumber: 1,
          xHandle: "early1",
          benchHandle: null,
          name: null,
          avatarUrl: null,
          relation: "pulled",
        });
      }, 120_000);

      test("a member's own list stops at the limit too, and always holds the member", async () => {
        const known = await knownPeople(vera, NO_PULLS, database);
        expect(known).toHaveLength(PEOPLE_LIMIT);
        // Vera has the highest token number of all, and is still there, last.
        // The early members, with lower numbers than anyone, aren't hers.
        expect(known.map((person) => person.tokenNumber)).toEqual([
          ...numbersFrom(EARLY + 1, PEOPLE_LIMIT - 1),
          VERA_NUMBER,
        ]);
        expect(known.at(-1)).toEqual({
          tokenNumber: VERA_NUMBER,
          xHandle: "vera",
          benchHandle: null,
          name: null,
          avatarUrl: null,
          relation: "self",
        });
        expect(
          new Set(known.slice(0, -1).map((person) => person.relation))
        ).toEqual(new Set(["connection"]));
      }, 120_000);

      test("candidates that are asked for by id aren't cut", async () => {
        const everyId = (await owner`select id from users`).map(
          (member) => member.id as string
        );
        expect(everyId).toHaveLength(EARLY + CROWD + 1);
        const visible = await visibleMembers(vera, everyId, NO_PULLS, database);
        expect(visible.size).toBe(CROWD + 1);
        const cards = await identityCards(null, everyId, NO_PULLS, database);
        expect(cards.size).toBe(CROWD);
      }, 120_000);
    });
  });
});
