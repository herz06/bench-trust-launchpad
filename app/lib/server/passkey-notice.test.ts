/**
 * The mail that a replacement of a member's passkeys was started: over parts
 * a test steers, then this server's own wiring. Without a database, an id
 * that names no member, and this server's RPC behind a fake `fetch`. Against
 * a real Postgres, in its own database (bench_test_passkey_notice), created
 * and dropped here, the address it goes to. That part needs a superuser URL,
 * and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { SECRET_RPC_URL, TEST_APP_ORIGIN } from "./test-env";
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
import { users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { getBase58Decoder, type Blockhash, type Signature } from "@solana/kit";
import type { Database } from "./db";
import { devMailOutbox } from "./mail-outbox.dev";
import { passkeyReplacementMail, type Mail } from "./mailer";
import {
  createPasskeyReplacementNotice,
  passkeyReplacementNotice,
  replacementApprovalAddress,
  replacementNoticeAddress,
} from "./passkey-notice";
import { confirmedAddress } from "./proven-email";
import {
  FOLLOW_EXPIRY_GRACE_MS,
  followSentChange,
  type FollowOutcome,
  type RelayStatusRpc,
  type SentPullKeyChange,
} from "./pull-key-relay";

const MEMBER = "11111111-1111-4111-8111-111111111111";
const ADDRESS = "lena@member.example";
const mailFor = (to: string): Mail => ({
  to,
  subject: "A replacement of your passkeys was started",
  text: "text",
  html: "<p>html</p>",
});
const SIGNATURE = getBase58Decoder().decode(
  new Uint8Array(64).fill(7)
) as Signature;
const BLOCKHASH = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash;
const CHANGE: SentPullKeyChange = {
  action: "startPullKeyRecovery",
  signature: SIGNATURE,
  blockhash: BLOCKHASH,
};
/** Every line the notice may log: fixed words. */
const LINES =
  /^\[pull-keys\] (replacement notice: (no address|failed|not sent)|replacement watch: (failed on chain|expired|gave up))$/;

let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
  // Fixed lines only: never the member, the address or the RPC's URL.
  for (const line of errors) {
    expect(line).toMatch(LINES);
    for (const secret of [MEMBER, ADDRESS, SECRET_RPC_URL, "api-key"])
      expect(line).not.toContain(secret);
  }
});

/** The notice over parts a test steers: the tasks left for after the answer, the addresses asked for, the changes followed and the mails sent. */
function notice(
  overrides: Partial<Parameters<typeof createPasskeyReplacementNotice>[0]> = {}
) {
  const later: Array<() => Promise<void>> = [];
  const asked: string[] = [];
  /** The members whose proven address was asked for: an approval's mail goes there alone. */
  const askedProven: string[] = [];
  const followed: SentPullKeyChange[] = [];
  const mails: Mail[] = [];
  const tell = createPasskeyReplacementNotice({
    after: (task) => void later.push(task),
    emailOf: async (memberId) => {
      asked.push(memberId);
      return ADDRESS;
    },
    provenEmailOf: async (memberId) => {
      askedProven.push(memberId);
      return ADDRESS;
    },
    mailer: async () => ({
      send: async (mail) => {
        mails.push(mail);
        return true;
      },
    }),
    mail: mailFor,
    follow: async (change) => {
      followed.push(change);
      return "landed";
    },
    ...overrides,
  });
  const runLater = async () => {
    for (const task of later.splice(0)) await task();
  };
  return { tell, later, asked, askedProven, followed, mails, runLater };
}

describe("a replacement the relay saw land", () => {
  test("is mailed to the member's confirmed address, once the answer is out", async () => {
    const w = notice();
    w.tell.landed(MEMBER);
    // Nothing yet: it is left for after the answer.
    expect(w.later).toHaveLength(1);
    expect(w.asked).toEqual([]);
    expect(w.mails).toEqual([]);
    await w.runLater();
    expect(w.asked).toEqual([MEMBER]);
    expect(w.mails).toEqual([mailFor(ADDRESS)]);
    // It landed: nothing is followed.
    expect(w.followed).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a member without a confirmed address gets none, and the log says so without naming them", async () => {
    const w = notice({ emailOf: async () => null });
    w.tell.landed(MEMBER);
    await w.runLater();
    expect(w.mails).toEqual([]);
    expect(errors).toEqual(["[pull-keys] replacement notice: no address"]);
  });

  test("a mail that isn't taken is the mailer's to log: nothing more is said, and nothing throws", async () => {
    const w = notice({
      mailer: async () => ({ send: async () => false }),
    });
    w.tell.landed(MEMBER);
    await w.runLater();
    expect(errors).toEqual([]);
  });

  test("an address that can't be read, a mailer that can't be made or one that throws: one fixed line, and the task still ends", async () => {
    const failing = [
      notice({
        emailOf: async () => {
          throw new Error(`no database for ${MEMBER}`);
        },
      }),
      notice({
        mailer: async () => {
          throw new Error(`no mailer for ${ADDRESS}`);
        },
      }),
      notice({
        mailer: async () => ({
          send: async () => {
            throw new Error(`refused ${ADDRESS}`);
          },
        }),
      }),
    ];
    for (const w of failing) {
      errors.length = 0;
      w.tell.landed(MEMBER);
      await w.runLater();
      expect(w.mails).toEqual([]);
      expect(errors).toEqual(["[pull-keys] replacement notice: failed"]);
    }
  });

  test("each replacement is its own mail", async () => {
    const w = notice();
    w.tell.landed(MEMBER);
    w.tell.landed(MEMBER);
    await w.runLater();
    expect(w.mails).toHaveLength(2);
  });
});

describe("a replacement Bench is about to approve (H-06)", () => {
  test("is mailed at once, not after the answer, to the proven address, and the caller is told it went out", async () => {
    const w = notice();
    expect(await w.tell.approving(MEMBER)).toBe("sent");
    expect(w.later).toEqual([]);
    expect(w.askedProven).toEqual([MEMBER]);
    // Never the address on file: an approval's mail goes where Bench proved
    // it alone (N-22, kept by the re-check round's 01-5).
    expect(w.asked).toEqual([]);
    expect(w.mails).toEqual([mailFor(ADDRESS)]);
    expect(errors).toEqual([]);
  });

  test("a member without a proven address: none to send, and no mail, an address on file Bench hasn't proven included (01-5)", async () => {
    const w = notice({ provenEmailOf: async () => null });
    expect(await w.tell.approving(MEMBER)).toBe("no_address");
    expect(w.mails).toEqual([]);
    expect(w.asked).toEqual([]);
    // The notice once one has landed still goes to the address on file.
    w.tell.landed(MEMBER);
    await w.runLater();
    expect(w.mails).toEqual([mailFor(ADDRESS)]);
  });

  test("a mail that isn't taken, a mailer that throws or can't be made, or an address that can't be read: failed, with a fixed line", async () => {
    const refused = notice({
      mailer: async () => ({ send: async () => false }),
    });
    expect(await refused.tell.approving(MEMBER)).toBe("failed");
    const throwing = notice({
      mailer: async () => ({
        send: async () => {
          throw new Error(`can't reach ${ADDRESS}`);
        },
      }),
    });
    expect(await throwing.tell.approving(MEMBER)).toBe("failed");
    const unmade = notice({
      mailer: async () => {
        throw new Error("no mailer");
      },
    });
    expect(await unmade.tell.approving(MEMBER)).toBe("failed");
    const unread = notice({
      provenEmailOf: async () => {
        throw new Error(`the database's words about ${MEMBER}`);
      },
    });
    expect(await unread.tell.approving(MEMBER)).toBe("failed");
    expect(errors).toEqual([
      "[pull-keys] replacement notice: not sent",
      "[pull-keys] replacement notice: not sent",
      "[pull-keys] replacement notice: not sent",
      "[pull-keys] replacement notice: failed",
    ]);
  });
});

describe("a replacement the relay handed on without seeing it land", () => {
  test("is followed only once the answer is out, and mailed once it has landed: once", async () => {
    const w = notice();
    w.tell.unconfirmed(MEMBER, CHANGE);
    expect(w.later).toHaveLength(1);
    expect([w.followed, w.asked, w.mails]).toEqual([[], [], []]);
    await w.runLater();
    expect(w.followed).toEqual([CHANGE]);
    expect(w.asked).toEqual([MEMBER]);
    expect(w.mails).toEqual([mailFor(ADDRESS)]);
    expect(errors).toEqual([]);
  });

  test("one that didn't land, or of which nothing is known in time, is mailed to nobody: a fixed line says how the watch ended", async () => {
    const ends: Array<[FollowOutcome, string]> = [
      ["failed_on_chain", "[pull-keys] replacement watch: failed on chain"],
      ["expired", "[pull-keys] replacement watch: expired"],
      ["unknown", "[pull-keys] replacement watch: gave up"],
    ];
    for (const [outcome, line] of ends) {
      errors.length = 0;
      const w = notice({ follow: async () => outcome });
      w.tell.unconfirmed(MEMBER, CHANGE);
      await w.runLater();
      // Not even the address is read.
      expect([w.asked, w.mails]).toEqual([[], []]);
      expect(errors).toEqual([line]);
    }
  });

  test("a watch that throws anyway is one that gave up: nothing more", async () => {
    const w = notice({
      follow: async () => {
        throw new Error(`the RPC at ${SECRET_RPC_URL} is down`);
      },
    });
    w.tell.unconfirmed(MEMBER, CHANGE);
    await w.runLater();
    expect(w.mails).toEqual([]);
    expect(errors).toEqual(["[pull-keys] replacement watch: gave up"]);
  });

  test("one that landed for a member without an address: no address, as for any other", async () => {
    const w = notice({ emailOf: async () => null });
    w.tell.unconfirmed(MEMBER, CHANGE);
    await w.runLater();
    expect(w.mails).toEqual([]);
    expect(errors).toEqual(["[pull-keys] replacement notice: no address"]);
  });

  test("with the watch itself, on a chain that moves: one that lands after the answer is mailed, one whose blockhash runs out unseen isn't", async () => {
    /** A chain on which the change lands at `landsAt` milliseconds, and its blockhash runs out at 60 seconds. */
    const onChain = (landsAt: number | null) => {
      const clock = { time: 0 };
      const rpc: RelayStatusRpc = {
        signatureStatus: async () =>
          landsAt !== null && clock.time >= landsAt
            ? { confirmed: true, err: null }
            : null,
        blockhashValid: async () => clock.time < 60_000,
      };
      return (change: SentPullKeyChange) =>
        followSentChange(change, rpc, {
          now: () => clock.time,
          sleep: async (ms) => {
            clock.time += ms;
          },
        });
    };
    for (const [landsAt, mailed] of [
      [12_000, 1],
      // Taken by the very last block: only the last look sees it.
      [60_000 + FOLLOW_EXPIRY_GRACE_MS, 1],
      [null, 0],
    ] as const) {
      errors.length = 0;
      const w = notice({ follow: onChain(landsAt) });
      w.tell.unconfirmed(MEMBER, CHANGE);
      await w.runLater();
      expect({ landsAt, mailed: w.mails.length }).toEqual({ landsAt, mailed });
      expect(errors).toEqual(
        mailed ? [] : ["[pull-keys] replacement watch: expired"]
      );
    }
  });
});

/** A database that nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error(`the database was asked about ${MEMBER}`);
    },
  }
) as Database;

describe("this server's notice, without a database", () => {
  /** Next's `after`, as far as the notice uses it: the tasks, run when a test says. */
  function afterTheAnswer() {
    const later: Array<() => Promise<void>> = [];
    return {
      after: (task: () => Promise<void>) => void later.push(task),
      run: async () => {
        for (const task of later.splice(0)) await task();
      },
    };
  }

  test("an id that names no member has no address, and the database isn't asked", async () => {
    const a = afterTheAnswer();
    passkeyReplacementNotice(a.after, { database: untouchable }).landed(
      "not-a-member"
    );
    await a.run();
    expect(errors).toEqual(["[pull-keys] replacement notice: no address"]);
  });

  test("a database that can't be read: one fixed line, and the task still ends", async () => {
    const a = afterTheAnswer();
    passkeyReplacementNotice(a.after, { database: untouchable }).landed(MEMBER);
    await a.run();
    expect(errors).toEqual(["[pull-keys] replacement notice: failed"]);
  });

  describe("the watch, on this server's RPC", () => {
    let fetchSpy: ReturnType<typeof spyOn> | undefined;
    afterEach(() => fetchSpy?.mockRestore());

    /** This server's RPC, answering every look at the signature with `status`. */
    function rpcAnswering(
      status: { confirmationStatus: string; err: unknown } | null
    ) {
      const methods: Array<{ method: string; params: unknown }> = [];
      fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
        init?: RequestInit
      ) => {
        if (String(input) !== SECRET_RPC_URL)
          throw new Error("A request left for somewhere else");
        const body = JSON.parse(String(init?.body)) as {
          id: unknown;
          method: string;
          params: unknown;
        };
        methods.push({ method: body.method, params: body.params });
        const result =
          body.method === "getSignatureStatuses"
            ? {
                context: { slot: 100 },
                value: [status && { slot: 99, confirmations: null, ...status }],
              }
            : { context: { slot: 100 }, value: false };
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch);
      return methods;
    }

    test("a replacement that landed after the answer: seen there, and then its member's address is read", async () => {
      const methods = rpcAnswering({
        confirmationStatus: "confirmed",
        err: null,
      });
      const a = afterTheAnswer();
      passkeyReplacementNotice(a.after, { database: untouchable }).unconfirmed(
        "not-a-member",
        CHANGE
      );
      expect(methods).toEqual([]);
      await a.run();
      expect(methods).toEqual([
        {
          method: "getSignatureStatuses",
          params: [[SIGNATURE], { searchTransactionHistory: false }],
        },
      ]);
      // It landed, so the member's address was asked for: this one has none.
      expect(errors).toEqual(["[pull-keys] replacement notice: no address"]);
    });

    test("one that landed refused: the address isn't read, and the line says so", async () => {
      rpcAnswering({
        confirmationStatus: "finalized",
        err: { InstructionError: [1, { Custom: 6036 }] },
      });
      const a = afterTheAnswer();
      passkeyReplacementNotice(a.after, { database: untouchable }).unconfirmed(
        MEMBER,
        CHANGE
      );
      await a.run();
      expect(errors).toEqual([
        "[pull-keys] replacement watch: failed on chain",
      ]);
    });
  });
});

// ---------------------------------------------------------------- Postgres

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_passkey_notice";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("this server's notice, against Postgres", () => {
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let database: Database;
  /** The app's own role (bench_app): what the app reads with, and what a writer of the database has. */
  let appSql: postgres.Sql;
  let appDb: Database;
  const ids: Record<string, string> = {};
  const MINUTE = 60_000;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    database = drizzle(sql);
    await migrate(database, { migrationsFolder: MIGRATIONS });
    appSql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await appSql`set role bench_app`;
    appDb = drizzle(appSql);

    const now = Date.now();
    const rows: Record<string, Partial<typeof users.$inferInsert>> = {
      // Signed up, with a change of address waiting for its code.
      settled: {
        onboardedAt: new Date(now - 60 * MINUTE),
        benchHandle: "settled",
        name: "Settled",
        email: "settled@notice.example",
        emailVerifiedAt: new Date(now - 60 * MINUTE),
        pendingEmail: "pending@notice.example",
        emailCodeHash: "0".repeat(64),
        emailCodeExpiresAt: new Date(now + 5 * MINUTE),
        emailCodeSentAt: new Date(now - MINUTE),
      },
      // Still signing up: the address is the sign-up's, waiting for its code.
      newcomer: {
        benchHandle: "newcomer",
        pendingEmail: "newcomer@notice.example",
        emailCodeHash: "1".repeat(64),
        emailCodeExpiresAt: new Date(now + 5 * MINUTE),
        emailCodeSentAt: new Date(now - MINUTE),
      },
      // An address on a row that hasn't finished signing up.
      unfinished: { email: "unfinished@notice.example" },
      // Signed up without an address.
      silent: { onboardedAt: new Date(now - 60 * MINUTE) },
      // Signed up, with an address confirmed before addresses had a MAC (or
      // one a writer of the database put there): not proven.
      unproven: {
        onboardedAt: new Date(now - 60 * MINUTE),
        benchHandle: "unproven",
        email: "unproven@notice.example",
        emailVerifiedAt: new Date(now - 60 * MINUTE),
      },
    };
    for (const [handle, row] of Object.entries(rows)) {
      const [inserted] = await database
        .insert(users)
        .values({ xUserId: `x_${handle}`, xHandle: handle, ...row })
        .returning({ id: users.id });
      ids[handle] = inserted.id;
    }
    // The settled member's address, as Bench's own confirmation writes it,
    // from the epoch a new row holds (0).
    await database
      .update(users)
      .set(
        confirmedAddress(
          ids.settled,
          "settled@notice.example",
          new Date(now - 60 * MINUTE),
          0
        )
      )
      .where(eq(users.id, ids.settled));
  }, 60_000);

  afterAll(async () => {
    await appSql?.end();
    await sql?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  /** Next's `after`: the tasks, run when a test says. */
  function afterTheAnswer() {
    const later: Array<() => Promise<void>> = [];
    return {
      after: (task: () => Promise<void>) => void later.push(task),
      run: async () => {
        for (const task of later.splice(0)) await task();
      },
    };
  }
  const mailsTo = (address: string) =>
    devMailOutbox.newest().filter((mail) => mail.to === address);

  test("the address is the confirmed one, never one a change waits for; none for a member who hasn't finished signing up, has none or isn't there", async () => {
    expect(await replacementNoticeAddress(ids.settled, database)).toBe(
      "settled@notice.example"
    );
    expect(await replacementNoticeAddress(ids.newcomer, database)).toBeNull();
    expect(await replacementNoticeAddress(ids.unfinished, database)).toBeNull();
    expect(await replacementNoticeAddress(ids.silent, database)).toBeNull();
    expect(
      await replacementNoticeAddress(
        "00000000-0000-4000-8000-000000000009",
        database
      )
    ).toBeNull();
  });

  test("a notice carries no code: where Bench proved no address, it goes to the address on file, phase 1's or one a writer put in place of the proven one (F-H003-V1, 02-5)", async () => {
    expect(await replacementNoticeAddress(ids.unproven, database)).toBe(
      "unproven@notice.example"
    );
    const [row] = await database
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, ids.settled));
    try {
      await database
        .update(users)
        .set({ email: "writer@notice.example" })
        .where(eq(users.id, ids.settled));
      expect(await replacementNoticeAddress(ids.settled, database)).toBe(
        "writer@notice.example"
      );
    } finally {
      await database
        .update(users)
        .set({ email: row.email })
        .where(eq(users.id, ids.settled));
    }
    expect(await replacementNoticeAddress(ids.settled, database)).toBe(
      "settled@notice.example"
    );
  });

  // The re-check round's 01-5: the verification round's N-22 kept. Bench
  // approves a replacement only once it mailed the member where Bench proved
  // the address: never to an address on file it didn't, phase 1's or one a
  // writer of the database put there.
  test("an approval's mail goes to the proven address alone: none to the address on file Bench didn't prove, a writer's included, so nothing is approved (01-5, N-22)", async () => {
    expect(await replacementApprovalAddress(ids.settled, appDb)).toBe(
      "settled@notice.example"
    );
    for (const handle of ["unproven", "newcomer", "unfinished", "silent"])
      expect({
        handle,
        to: await replacementApprovalAddress(ids[handle], appDb),
      }).toEqual({ handle, to: null });
    expect(
      await replacementApprovalAddress(
        "00000000-0000-4000-8000-000000000009",
        appDb
      )
    ).toBeNull();
    const a = afterTheAnswer();
    const writer = "approval.writer@notice.example";
    try {
      // As the app's role, without the server's key.
      await appDb
        .update(users)
        .set({ email: writer })
        .where(eq(users.id, ids.settled));
      expect(await replacementApprovalAddress(ids.settled, appDb)).toBeNull();
      expect(
        await passkeyReplacementNotice(a.after, { database: appDb }).approving(
          ids.settled
        )
      ).toBe("no_address");
      expect(
        await passkeyReplacementNotice(a.after, { database: appDb }).approving(
          ids.unproven
        )
      ).toBe("no_address");
      await a.run();
      expect(mailsTo(writer)).toEqual([]);
      expect(mailsTo("unproven@notice.example")).toEqual([]);
      // A replacement that landed is still told there, as any notice is.
      passkeyReplacementNotice(a.after, { database: appDb }).landed(
        ids.unproven
      );
      await a.run();
      expect(mailsTo("unproven@notice.example")).toHaveLength(1);
    } finally {
      await database
        .update(users)
        .set({ email: "settled@notice.example" })
        .where(eq(users.id, ids.settled));
    }
    expect(await replacementApprovalAddress(ids.settled, appDb)).toBe(
      "settled@notice.example"
    );
    expect(errors).toEqual([]);
  });

  test("a replacement that landed: the replacement mail, to the confirmed address, with Bench's own Settings page", async () => {
    const a = afterTheAnswer();
    passkeyReplacementNotice(a.after, { database }).landed(ids.settled);
    expect(mailsTo("settled@notice.example")).toEqual([]);
    await a.run();
    expect(mailsTo("settled@notice.example")).toEqual([
      passkeyReplacementMail({
        to: "settled@notice.example",
        appUrl: TEST_APP_ORIGIN,
      }),
    ]);
    expect(mailsTo("settled@notice.example")[0].text).toContain(
      `${TEST_APP_ORIGIN}/settings`
    );
    expect(mailsTo("pending@notice.example")).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a replacement Bench is about to approve: the replacement mail, now, to the confirmed address; none for one who hasn't finished signing up", async () => {
    const a = afterTheAnswer();
    const before = mailsTo("settled@notice.example").length;
    expect(
      await passkeyReplacementNotice(a.after, { database }).approving(
        ids.settled
      )
    ).toBe("sent");
    const mails = mailsTo("settled@notice.example");
    expect(mails).toHaveLength(before + 1);
    expect(mails[0]).toEqual(
      passkeyReplacementMail({
        to: "settled@notice.example",
        appUrl: TEST_APP_ORIGIN,
      })
    );
    expect(mailsTo("pending@notice.example")).toEqual([]);
    expect(
      await passkeyReplacementNotice(a.after, { database }).approving(
        ids.newcomer
      )
    ).toBe("no_address");
    expect(mailsTo("newcomer@notice.example")).toEqual([]);
    await a.run();
    expect(mailsTo("settled@notice.example")).toHaveLength(before + 1);
    expect(errors).toEqual([]);
  });

  test("a member who hasn't finished signing up: no mail to the sign-up's address, and the line says no address", async () => {
    for (const handle of ["newcomer", "unfinished"]) {
      errors.length = 0;
      const a = afterTheAnswer();
      passkeyReplacementNotice(a.after, { database }).landed(ids[handle]);
      await a.run();
      expect(errors).toEqual(["[pull-keys] replacement notice: no address"]);
    }
    expect(mailsTo("newcomer@notice.example")).toEqual([]);
    expect(mailsTo("unfinished@notice.example")).toEqual([]);
  });

  test("a replacement that landed after the answer: followed on this server's RPC, then mailed to the confirmed address", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      if (String(input) !== SECRET_RPC_URL)
        throw new Error("A request left for somewhere else");
      const body = JSON.parse(String(init?.body)) as { id: unknown };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            context: { slot: 100 },
            value: [
              {
                slot: 99,
                confirmations: 3,
                err: null,
                confirmationStatus: "confirmed",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch);
    try {
      const before = mailsTo("settled@notice.example").length;
      const a = afterTheAnswer();
      passkeyReplacementNotice(a.after, { database }).unconfirmed(
        ids.settled,
        CHANGE
      );
      await a.run();
      expect(mailsTo("settled@notice.example")).toHaveLength(before + 1);
      expect(mailsTo("pending@notice.example")).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
