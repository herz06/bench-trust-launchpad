/**
 * account-settings.ts against a real Postgres, in its own database
 * (bench_test_account_settings), created and dropped here. Everything the
 * module does runs as the app's own role (bench_app), which is granted what
 * phase 1's statements need and nothing more: what works here works in
 * production. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 *
 * The few things the module does without a database (a refusal, and what
 * it refuses before it asks the database anything) are tested first, and
 * run either way.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { passkeys, sessions, users } from "@bench-network/db";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import { DISPLAY_NAME_RULE, EMAIL_RULE } from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import type { SettingsErrorCode } from "../settings/types";
import {
  accountSettings,
  cancelEmailChange,
  emailToConfirm,
  startConfirmOnFile,
  changeDisplayName,
  confirmEmailChange as confirmChange,
  type EmailUndo,
  SettingsError,
  startEmailChange,
  undoEmailChange,
} from "./account-settings";
import {
  handleAccountSettings,
  handleCancelEmailChange,
  handleChangeDisplayName,
  handleConfirmEmailChange,
  handleStartEmailChange,
} from "./account-settings-handlers";
import { accountSettingsDependencies } from "./account-settings-runtime";
import type { Database } from "./db";
import { devMailOutbox } from "./mail-outbox.dev";
import { confirmationCodeMail, emailChangedMail, type Mail } from "./mailer";
import {
  acceptTerms,
  confirmSignUp,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_TTL_MS,
  emailCodeHash,
  OnboardingError,
  onboardingState,
  startSignUp,
} from "./onboarding";
import { handleSignUpProfile } from "./onboarding-handlers";
import { onboardingDependencies } from "./onboarding-runtime";
import { findSessionUser, insertSession, sessionIdOf } from "./session";
import {
  createSoftwareCredential,
  type SoftwareCredential,
} from "../pull-keys/software-passkey.dev";
import { base64url, fromBase64url } from "../pull-keys/encoding";
import { toAssertionJSON } from "../passkeys/wire";
import type { SettingsHandlerDependencies } from "./account-settings-handlers";
import { serverEnv } from "./env";
import { settingsOptions } from "./passkey-flows";
import { passkeyFlowDependencies } from "./passkey-runtime";
import { announcePasskey, insertPasskey } from "./passkey-store";
import { emailMacOf, pendingEmailMacOf } from "./proven-email";
import { allowCodeMail } from "./code-mail-limit";
import { TEST_APP_ORIGIN } from "./test-env";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_account_settings";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

/** When the tests' clock starts, and a time that many milliseconds later. */
const T0 = new Date("2026-11-12T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const SECOND = 1_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const unix = (date: Date) => date.getTime() / 1000;

/** The notices the confirmations here asked for, each to the address its change replaced: each counts as sent. */
const toldReplaced: Array<{ to: string; undo: EmailUndo | null }> = [];
/** account-settings.ts's confirmation, with a mailer that always sends, where a test gives none of its own. */
const confirmEmailChange = (
  memberId: string,
  code: string,
  deps: Omit<Parameters<typeof confirmChange>[2], "tellReplaced"> &
    Partial<Pick<Parameters<typeof confirmChange>[2], "tellReplaced">>,
  database?: Database
) =>
  confirmChange(
    memberId,
    code,
    {
      tellReplaced: async (to, undo) => {
        toldReplaced.push({ to, undo });
        return true;
      },
      ...deps,
    },
    database
  );

/** A member's id that no member has. */
const NOBODY = "00000000-0000-4000-8000-000000000000";

type Member = { id: string; handle: string };
type Row = typeof users.$inferSelect;
type Statement = { query: string; params: unknown[] };

/** Why a call was refused: the refusal's code and status, and the seconds to wait if it names them. */
const refusal = async (call: Promise<unknown>) => {
  const error = await call.then(
    () => null,
    (thrown: unknown) => thrown
  );
  expect(error).toBeInstanceOf(SettingsError);
  const { code, status, retryAfterSeconds } = error as SettingsError;
  return retryAfterSeconds === undefined
    ? [code, status]
    : [code, status, retryAfterSeconds];
};

/** The sentence a call was refused with. */
const sentence = async (call: Promise<unknown>) => {
  const error = await call.then(
    () => null,
    (thrown: unknown) => thrown
  );
  expect(error).toBeInstanceOf(SettingsError);
  return (error as SettingsError).message;
};

describe("a refusal, and what is refused without a database", () => {
  const clock = { now: () => T0 };
  /** What asking for a code needs from outside; none of it is reached here. */
  const unreached = {
    ...clock,
    newCode: () => "482913",
    send: async () => {
      throw new Error("a mail was sent");
    },
    // The passkey's approval of an address is tested in passkey-flows.test.ts.
    approve: async () => {},
  };

  test("a refusal is an error with a code for the page, a status and a sentence", () => {
    const refused = new SettingsError("code_just_sent", 429, "Wait.", 42);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.name).toBe("SettingsError");
    expect([
      refused.code,
      refused.status,
      refused.message,
      refused.retryAfterSeconds,
    ]).toEqual(["code_just_sent", 429, "Wait.", 42]);
    expect(
      new SettingsError("wrong_code", 400, "No.").retryAfterSeconds
    ).toBeUndefined();
  });

  test("a name, an address and a code that are none are refused by the sign-up's own rules, with their sentences", async () => {
    // Without a database: the default one is never reached.
    for (const name of ["", "L", "Lena\nK", "x".repeat(51)]) {
      const error = await changeDisplayName(NOBODY, name, clock).then(
        () => null,
        (thrown: unknown) => thrown as SettingsError
      );
      expect([error?.code, error?.status, error?.message]).toEqual([
        "invalid_name",
        400,
        DISPLAY_NAME_RULE,
      ]);
    }
    for (const email of ["", "lena", "lena@example", "Lena <l@example.com>"]) {
      const error = await startEmailChange(NOBODY, email, unreached).then(
        () => null,
        (thrown: unknown) => thrown as SettingsError
      );
      expect([error?.code, error?.status, error?.message]).toEqual([
        "invalid_email",
        400,
        EMAIL_RULE,
      ]);
    }
    for (const code of ["", "12345", "1234567", "12345a", "１２３４５６"])
      expect(await refusal(confirmEmailChange(NOBODY, code, clock))).toEqual([
        "bad_request",
        400,
      ]);
  });

  test("an id that is none names nobody, and never reaches the database", async () => {
    for (const id of ["not-an-id", "", "'; drop table users; --"]) {
      expect(await accountSettings(id, T0)).toBeNull();
      for (const call of [
        changeDisplayName(id, "Lena K.", clock),
        startEmailChange(id, "lena@example.com", unreached),
        confirmEmailChange(id, "482913", clock),
        cancelEmailChange(id, clock),
      ])
        expect(await refusal(call)).toEqual(["signed_out", 401]);
    }
  });

  test("whatever fails in the database is passed on as a short error: its code if it is one, and nothing the failure said", async () => {
    /** Stands for what a failed statement's message holds. */
    const SECRET = "lena@example.com Lena K. 8d969eef6ecad3c2";
    /** A database whose every statement fails with `error`. */
    const failing = (error: unknown) => {
      const fail = () => {
        throw error;
      };
      return { select: fail, update: fail, transaction: fail } as never;
    };
    const failure = (more: Record<string, unknown>) =>
      Object.assign(new Error(`update "users" failed: ${SECRET}`), more);
    const plain = "account settings: the database failed";
    const cases: Array<[unknown, string]> = [
      // Postgres' code, behind drizzle's own error; the driver's, on the
      // error itself. The one behind counts first.
      [failure({ cause: { code: "40001" } }), `${plain} (40001)`],
      [failure({ code: "CONNECTION_CLOSED" }), `${plain} (CONNECTION_CLOSED)`],
      [
        failure({ code: "OUTER", cause: { code: "23505" } }),
        `${plain} (23505)`,
      ],
      // What isn't a code is dropped: it could say anything.
      [failure({ code: SECRET }), plain],
      [failure({ cause: { code: "lena@example.com" } }), plain],
      [failure({ code: "X".repeat(41) }), plain],
      [failure({ code: "" }), plain],
      [failure({ code: 23505 }), plain],
      [failure({}), plain],
      [SECRET, plain],
      [null, plain],
      [undefined, plain],
    ];
    for (const [error, message] of cases) {
      const database = failing(error);
      const calls: Array<() => Promise<unknown>> = [
        () => accountSettings(NOBODY, T0, database),
        () => changeDisplayName(NOBODY, "Lena K.", clock, database),
        () => startEmailChange(NOBODY, "lena@example.com", unreached, database),
        () => confirmEmailChange(NOBODY, "482913", clock, database),
        () => cancelEmailChange(NOBODY, clock, database),
      ];
      for (const call of calls) {
        const thrown = await call().then(
          () => null,
          (reason: unknown) => reason
        );
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(SettingsError);
        const passedOn = thrown as Error;
        expect(passedOn.message).toBe(message);
        expect(passedOn.cause).toBeUndefined();
        expect(
          `${String(passedOn)} ${passedOn.stack} ${JSON.stringify(passedOn)} ${Object.keys(passedOn).join(" ")}`
        ).not.toContain("lena@example.com");
      }
    }
  });

  test("what the sign-up refuses too is refused in the sign-up's own words", async () => {
    const said = async (call: Promise<unknown>) => {
      const error = (await call.then(
        () => null,
        (thrown: unknown) => thrown
      )) as SettingsError | OnboardingError;
      return [error.code, error.status, error.message];
    };
    const signUp = (input: { name: string; email: string }) =>
      startSignUp(NOBODY, { benchHandle: "lena.k", ...input }, unreached);
    expect(await said(changeDisplayName(NOBODY, "?", clock))).toEqual(
      await said(signUp({ name: "?", email: "lena@example.com" }))
    );
    expect(await said(startEmailChange(NOBODY, "nowhere", unreached))).toEqual(
      await said(signUp({ name: "Lena K.", email: "nowhere" }))
    );
    expect(await said(confirmEmailChange(NOBODY, "48291", clock))).toEqual(
      await said(confirmSignUp(NOBODY, "48291", clock))
    );
    expect(await said(cancelEmailChange("nobody", clock))).toEqual(
      await said(acceptTerms("nobody", TERMS_VERSION))
    );
  });
});

run(
  "a member's settings: a display name, and a new email address confirmed with a code",
  () => {
    /** This test's own database, by its URL. */
    let databaseUrl: string;
    let admin: postgres.Sql;
    let owner: postgres.Sql;
    let ownerDb: Database;
    /** A connection that holds a lock while a test looks at who waits for it. */
    let holder: postgres.Sql;
    /** Connections of the app's role: members, and one member's requests, at once. */
    let appDb: Database;
    let secondDb: Database;
    let crowd: Database[];
    const clients: postgres.Sql[] = [];
    /** Every statement the module sent through a connection of the app's role. */
    const statements: Statement[] = [];
    /** The mails the module handed to its mailer. */
    const outbox: Mail[] = [];
    /** Members no test touches: whatever the others do, their rows stay as they are. */
    let bystanders: Array<{ member: Member; row: Row }>;

    /** A connection of the app's role (bench_app) that notes its statements. */
    async function appDatabase(): Promise<Database> {
      const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      await client`set role bench_app`;
      clients.push(client);
      return drizzle(client, {
        logger: {
          logQuery: (query, params) => statements.push({ query, params }),
        },
      });
    }

    /** A member as the first X sign-in leaves them, with a wallet that nothing here may read. */
    async function addMember(
      handle: string,
      more: Partial<typeof users.$inferInsert> = {}
    ): Promise<Member> {
      const [row] = await ownerDb
        .insert(users)
        .values({
          xHandle: handle,
          xName: `${handle} on X`,
          walletCiphertext: `v1.sealed-wallet-of-${handle}`,
          walletLookupHash: `lookup-hash-of-${handle}`,
          ...more,
          xUserId: `x_${handle}`,
        })
        .returning({ id: users.id });
      return { id: row.id, handle };
    }
    /** What signing up, and asking for a code here, need from outside: a clock, the next code, and a mailer. */
    const deps = (
      now: Date,
      code = "482913",
      send: (mail: Mail) => Promise<boolean> = async (mail) => {
        outbox.push(mail);
        return true;
      }
    ) => ({
      now: () => now,
      newCode: () => code,
      send,
      approve: async () => {},
    });
    /** A member who is signing up: the terms accepted, a handle and a name saved, and the sign-up's code `code` mailed at `now`. */
    async function signingUp(
      handle: string,
      code = "482913",
      email = `${handle}@example.com`,
      now = T0
    ): Promise<Member> {
      const member = await addMember(handle);
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      await startSignUp(
        member.id,
        { benchHandle: handle, name: `The ${handle}`, email },
        deps(now, code),
        appDb
      );
      return member;
    }
    /** A member who has finished signing up, through the sign-up itself, with `email` confirmed at `now`. */
    async function finished(
      handle: string,
      email = `${handle}@example.com`,
      now = T0
    ): Promise<Member> {
      const member = await signingUp(handle, "482913", email, now);
      await confirmSignUp(member.id, "482913", { now: () => now }, appDb);
      return member;
    }
    /**
     * A member who has finished signing up and asked for `email` as their
     * new address: the code `code` was mailed at `now`. Their address was
     * proven at `provenAt`: a change confirmed less than 7 days after it
     * mails the address no undo link (T-F-R-H-08-V1).
     */
    async function changing(
      handle: string,
      code = "482913",
      email = `new.${handle}@example.com`,
      now = T0,
      provenAt = T0
    ): Promise<Member> {
      const member = await finished(handle, undefined, provenAt);
      await startEmailChange(member.id, email, deps(now, code), appDb);
      return member;
    }
    /** Long enough before T0 that the address a change replaces is no new one (7 days: proven-email.ts). */
    const LONG_AGO = at(-30 * DAY);

    /** A code's hash on a row as nothing here writes it, made for no member in particular. */
    const someCodeHash = (code: string) =>
      emailCodeHash(NOBODY, "nobody@example.com", code);
    /** A member's row given a code's columns as nothing here writes them, its hash made for this member. */
    async function withCode(
      member: Member,
      columns: (member: Member) => Partial<typeof users.$inferInsert>
    ): Promise<Member> {
      await ownerDb
        .update(users)
        .set(columns(member))
        .where(eq(users.id, member.id));
      return member;
    }

    /** A member's row, whole: what a step left of it. */
    async function rowOf(member: { id: string }): Promise<Row> {
      const [row] = await ownerDb
        .select()
        .from(users)
        .where(eq(users.id, member.id));
      return row;
    }

    /** How each of several calls ended: "ok", or the refusal's code. */
    const outcomes = async (calls: Promise<unknown>[]) =>
      (await Promise.allSettled(calls)).map((result) =>
        result.status === "fulfilled"
          ? "ok"
          : result.reason instanceof SettingsError ||
              result.reason instanceof OnboardingError
            ? result.reason.code
            : `failed: ${String(result.reason)}`
      );
    /** The statements a call sent that write, in order. */
    const writes = (sent: Statement[]) =>
      sent
        .map(({ query }) => query)
        .filter((query) => /^(update|insert|delete)\b/.test(query));

    /** Resolves once `count` connections of this database wait for a lock. */
    async function waiting(count: number) {
      for (let tries = 0; tries < 400; tries++) {
        const [row] = await owner`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
        if (row.waiting >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Fewer than ${count} connections waited for a lock`);
    }
    /**
     * Runs `statement` in a transaction of its own and keeps that open, with
     * whatever it locked, until it is let go: a step of someone else's that
     * is still on its way.
     */
    async function holding(
      statement: (tx: postgres.TransactionSql) => Promise<unknown>
    ) {
      let letGo!: () => void;
      const until = new Promise<void>((resolve) => (letGo = resolve));
      let held!: () => void;
      const isHeld = new Promise<void>((resolve) => (held = resolve));
      const ended = holder.begin(async (tx) => {
        await statement(tx);
        held();
        await until;
      });
      await isHeld;
      return {
        release: async () => {
          letGo();
          await ended;
        },
      };
    }
    /** A step on `member` that is still on its way: everything else of theirs waits behind it. */
    const stepInFlight = (member: Member) =>
      holding(
        (tx) => tx`select id from users where id = ${member.id} for update`
      );

    beforeAll(async () => {
      admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
      await admin
        .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
        .simple();
      await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
      const url = new URL(ADMIN_URL!);
      url.pathname = `/${DATABASE_NAME}`;
      databaseUrl = url.toString();
      owner = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      ownerDb = drizzle(owner);
      await migrate(ownerDb, { migrationsFolder: MIGRATIONS });
      holder = postgres(databaseUrl, { max: 1, onnotice: () => {} });
      appDb = await appDatabase();
      secondDb = await appDatabase();
      crowd = [];
      for (let n = 0; n < 7; n++) crowd.push(await appDatabase());

      // One of each kind: signed in and no more, signing up with a code on its
      // way, finished, and finished with a change of address on its way.
      const others = [
        await addMember("bystander_new"),
        await signingUp("bystander_signing_up", "135790"),
        await finished("bystander_finished"),
        await changing("bystander_changing", "135790"),
      ];
      bystanders = [];
      for (const member of others)
        bystanders.push({ member, row: await rowOf(member) });
    }, 60_000);

    afterEach(async () => {
      // Nothing of another member's row changes, whatever a test did.
      for (const { member, row } of bystanders)
        expect(await rowOf(member)).toEqual(row);
    });

    afterAll(async () => {
      // With a time limit: a test that failed may have left someone waiting.
      for (const client of clients) await client.end({ timeout: 5 });
      await holder?.end({ timeout: 5 });
      await owner?.end({ timeout: 5 });
      await admin
        ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
        .simple();
      await admin?.end();
    }, 60_000);

    test("the module runs as the app's role, which is no superuser", async () => {
      for (const client of clients) {
        const [role] = await client`
        select current_user as name,
          (select rolsuper from pg_roles where rolname = current_user) as superuser`;
        expect(role).toEqual({ name: "bench_app", superuser: false });
      }
      expect(clients).toHaveLength(9);
    });

    describe("a new display name", () => {
      const rename = (member: { id: string }, name: string, now = T0) =>
        changeDisplayName(member.id, name, { now: () => now }, appDb);

      test("is saved at once, as the rule keeps it, and nothing else of the row changes", async () => {
        const member = await finished("namer");
        const before = await rowOf(member);
        statements.length = 0;
        expect(
          await rename(member, "  Lena K.\n", at(5 * MINUTE))
        ).toBeUndefined();
        expect(await rowOf(member)).toEqual({
          ...before,
          name: "Lena K.",
          updatedAt: at(5 * MINUTE),
        });
        // What stayed: the Bench handle, chosen at sign-up, and the address.
        expect(before).toMatchObject({
          benchHandle: "namer",
          name: "The namer",
          email: "namer@example.com",
        });
        // One write: the name and the time, of a member who has finished.
        expect(writes(statements)).toEqual([
          ownerDb
            .update(users)
            .set({ name: "Lena K.", updatedAt: T0 })
            .where(and(eq(users.id, NOBODY), isNotNull(users.onboardedAt)))
            .toSQL().sql,
        ]);
        expect(statements.at(-1)?.params).toEqual([
          "Lena K.",
          at(5 * MINUTE).toISOString(),
          member.id,
        ]);
      });

      test("whatever the rule keeps is a name: other scripts, an emoji, the same name again", async () => {
        const member = await finished("namer_wide");
        for (const name of [
          "李 雷",
          "Zoë 🚀",
          "Ab",
          "x".repeat(50),
          "Zoë 🚀",
        ]) {
          await rename(member, name);
          expect((await rowOf(member)).name).toBe(name);
        }
      });

      test("a name that isn't one is refused, and the database isn't asked", async () => {
        const member = await finished("namer_picky");
        const before = await rowOf(member);
        statements.length = 0;
        for (const name of [
          "",
          " ",
          "L",
          "Lena\tK",
          "Lena\nK",
          "x".repeat(51),
          // Turns its line around.
          "Lena‮K",
          // Shows as nothing.
          "​​​",
        ])
          expect(await refusal(rename(member, name))).toEqual([
            "invalid_name",
            400,
          ]);
        expect(statements).toEqual([]);
        expect(await rowOf(member)).toEqual(before);
      });

      test("leaves a change of address that is on its way as it is", async () => {
        const member = await changing("namer_changing", "111111");
        const before = await rowOf(member);
        await rename(member, "Renamed Meanwhile", at(MINUTE));
        expect(await rowOf(member)).toEqual({
          ...before,
          name: "Renamed Meanwhile",
          updatedAt: at(MINUTE),
        });
        // The code still confirms the new address.
        await confirmEmailChange(
          member.id,
          "111111",
          { now: () => at(MINUTE) },
          appDb
        );
        expect((await rowOf(member)).email).toBe(
          "new.namer_changing@example.com"
        );
      });

      test("a member who hasn't finished signing up is refused, and keeps the name the sign-up saved", async () => {
        const fresh = await addMember("namer_fresh");
        const midway = await signingUp("namer_midway");
        for (const member of [fresh, midway]) {
          const before = await rowOf(member);
          statements.length = 0;
          expect(await refusal(rename(member, "Too Early"))).toEqual([
            "not_set_up",
            403,
          ]);
          expect(writes(statements)).toEqual([]);
          expect(await rowOf(member)).toEqual(before);
        }
        expect((await rowOf(midway)).name).toBe("The namer_midway");
      });

      test("a member the database doesn't have is nobody", async () => {
        for (const id of [NOBODY, "not-an-id", ""])
          expect(await refusal(rename({ id }, "Nobody Here"))).toEqual([
            "signed_out",
            401,
          ]);
      });

      test("waits for a step of the same member that is on its way", async () => {
        const member = await finished("namer_waiting");
        const inFlight = await stepInFlight(member);
        const renaming = rename(member, "After The Step");
        await waiting(1);
        expect((await rowOf(member)).name).toBe("The namer_waiting");
        await inFlight.release();
        await renaming;
        expect((await rowOf(member)).name).toBe("After The Step");
      });
    });

    describe("asking for a new address", () => {
      const ask = (
        member: { id: string },
        email: string,
        now = T0,
        code = "482913",
        database = appDb
      ) => startEmailChange(member.id, email, deps(now, code), database);

      test("stores the address as waited for, with the code's hash, and mails the code to the new address", async () => {
        const member = await finished("lena", "Lena@Old.Example");
        const before = await rowOf(member);
        outbox.length = 0;
        expect(
          await ask(member, "Lena@New.Example", at(5 * MINUTE), "048291")
        ).toBeUndefined();

        expect(await rowOf(member)).toEqual({
          ...before,
          pendingEmail: "Lena@New.Example",
          // Bench's own mark on the address it waits at (T-02-1-V1).
          pendingEmailMac: pendingEmailMacOf(
            member.id,
            "Lena@New.Example",
            at(5 * MINUTE)
          ),
          emailCodeHash: emailCodeHash(member.id, "Lena@New.Example", "048291"),
          emailCodeExpiresAt: at(5 * MINUTE + EMAIL_CODE_TTL_MS),
          emailCodeSentAt: at(5 * MINUTE),
          emailCodeAttempts: 0,
          updatedAt: at(5 * MINUTE),
        });
        // The confirmed address stays theirs, confirmed when it was.
        expect(before).toMatchObject({
          email: "Lena@Old.Example",
          emailVerifiedAt: T0,
          onboardedAt: T0,
        });
        // The mail is Bench's code mail, to the new address as typed, and to
        // nobody else: the old address hears nothing yet.
        expect(outbox).toEqual([
          confirmationCodeMail({ to: "Lena@New.Example", code: "048291" }),
        ]);
        // The code itself is stored nowhere.
        expect(JSON.stringify(await rowOf(member))).not.toContain("048291");
      });

      test("the address is kept as the rule keeps it", async () => {
        const member = await finished("mira");
        outbox.length = 0;
        await ask(member, "  Mira@New.Example \n");
        expect((await rowOf(member)).pendingEmail).toBe("Mira@New.Example");
        expect(outbox.map((mail) => mail.to)).toEqual(["Mira@New.Example"]);
      });

      test("an address that isn't one is refused, and nothing is asked of the database or mailed", async () => {
        const member = await finished("picky");
        const before = await rowOf(member);
        outbox.length = 0;
        statements.length = 0;
        for (const email of [
          "",
          "lena",
          "lena@example",
          "lena @example.com",
          "Lena <lena@example.com>",
          "lena@example..com",
          `${"x".repeat(90)}@example.com`,
        ])
          expect(await refusal(ask(member, email))).toEqual([
            "invalid_email",
            400,
          ]);
        expect(statements).toEqual([]);
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);
      });

      test("the address the member has already confirmed, however it is capitalized, is said at once: nothing is written or mailed", async () => {
        const member = await finished("same", "Same.Address@Example.com");
        const before = await rowOf(member);
        outbox.length = 0;
        for (const email of [
          "Same.Address@Example.com",
          "same.address@example.com",
          "SAME.ADDRESS@EXAMPLE.COM",
          "  same.Address@example.COM ",
        ]) {
          statements.length = 0;
          expect(await refusal(ask(member, email))).toEqual([
            "same_email",
            400,
          ]);
          expect(writes(statements)).toEqual([]);
        }
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);

        // An address that only resembles it is another address.
        for (const [email, minutes] of [
          ["same.address+bench@example.com", 0],
          ["same.address@example.co", 1],
          ["same_address@example.com", 2],
        ] as const)
          await ask(member, email, at(minutes * MINUTE));
        expect(outbox).toHaveLength(3);

        // Said before the wait for the next code: waiting wouldn't make it
        // another address.
        expect(
          await refusal(ask(member, "same.address@example.com", at(2 * MINUTE)))
        ).toEqual(["same_email", 400]);
        expect(
          await sentence(
            ask(member, "same.address@example.com", at(2 * MINUTE))
          )
        ).toBe("That is already your email address");
        expect(
          await refusal(ask(member, "other@example.com", at(2 * MINUTE)))
        ).toEqual(["code_just_sent", 429, 60]);
      });

      test("a member without a confirmed address can ask for one", async () => {
        // As phase 1 might have left a row: finished, and no address.
        const member = await addMember("addressless", {
          benchHandle: "addressless",
          name: "Addressless",
          onboardedAt: T0,
        });
        await ask(member, "first@example.com");
        expect(await rowOf(member)).toMatchObject({
          email: null,
          pendingEmail: "first@example.com",
        });
      });

      test("a member who hasn't finished signing up is refused: the sign-up's code stays the sign-up's", async () => {
        const fresh = await addMember("early_fresh");
        const midway = await signingUp("early_midway", "111111");
        outbox.length = 0;
        for (const member of [fresh, midway]) {
          const before = await rowOf(member);
          statements.length = 0;
          expect(
            await refusal(ask(member, "elsewhere@example.com", at(5 * MINUTE)))
          ).toEqual(["not_set_up", 403]);
          expect(writes(statements)).toEqual([]);
          expect(await rowOf(member)).toEqual(before);
        }
        expect(outbox).toEqual([]);
        // The sign-up goes on with its own code and its own address.
        await confirmSignUp(midway.id, "111111", { now: () => T0 }, appDb);
        expect((await rowOf(midway)).email).toBe("early_midway@example.com");
      });

      test("one code a minute: sooner is refused with the seconds left, and changes nothing", async () => {
        const member = await changing("hasty", "111111");
        const before = await rowOf(member);
        outbox.length = 0;
        const again = (ms: number) =>
          ask(member, "other.hasty@example.com", at(ms), "222222");
        for (const [ms, seconds] of [
          [0, 60],
          [1, 60],
          [20 * SECOND, 40],
          [59 * SECOND, 1],
          [EMAIL_CODE_RESEND_MS - 1, 1],
        ]) {
          statements.length = 0;
          expect(await refusal(again(ms))).toEqual([
            "code_just_sent",
            429,
            seconds,
          ]);
          expect(writes(statements)).toEqual([]);
        }
        // Said in words too, and one second as one.
        expect(await sentence(again(20 * SECOND))).toBe(
          "A code was just sent. You can ask for another in 40 seconds."
        );
        expect(await sentence(again(59 * SECOND))).toBe(
          "A code was just sent. You can ask for another in 1 second."
        );
        // Not the address, not the code.
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);

        // A minute after the first, to the millisecond: the next one goes
        // out, to the other address, and the first code is no code any more.
        await again(EMAIL_CODE_RESEND_MS);
        expect(await rowOf(member)).toEqual({
          ...before,
          pendingEmail: "other.hasty@example.com",
          pendingEmailMac: pendingEmailMacOf(
            member.id,
            "other.hasty@example.com",
            at(EMAIL_CODE_RESEND_MS)
          ),
          emailCodeHash: emailCodeHash(
            member.id,
            "other.hasty@example.com",
            "222222"
          ),
          emailCodeSentAt: at(EMAIL_CODE_RESEND_MS),
          emailCodeExpiresAt: at(EMAIL_CODE_RESEND_MS + EMAIL_CODE_TTL_MS),
          updatedAt: at(EMAIL_CODE_RESEND_MS),
        });
        expect(outbox).toEqual([
          confirmationCodeMail({
            to: "other.hasty@example.com",
            code: "222222",
          }),
        ]);
        // And from that one the minute runs anew.
        expect(
          await refusal(again(EMAIL_CODE_RESEND_MS + 30 * SECOND))
        ).toEqual(["code_just_sent", 429, 30]);
      });

      test("a new code starts with no wrong guesses against it", async () => {
        const member = await changing("fresh_count", "111111");
        for (let n = 0; n < 3; n++)
          await refusal(
            confirmEmailChange(member.id, "999999", { now: () => T0 }, appDb)
          );
        expect((await rowOf(member)).emailCodeAttempts).toBe(3);
        await ask(
          member,
          "new.fresh_count@example.com",
          at(EMAIL_CODE_RESEND_MS),
          "222222"
        );
        expect((await rowOf(member)).emailCodeAttempts).toBe(0);
      });

      test("only a code that could still be entered holds the next one up", async () => {
        // Straight after the sign-up, whose confirmation leaves the time its
        // own code was sent: that code was entered, and holds nobody up.
        const justSignedUp = await finished("held_signed_up");
        expect(await rowOf(justSignedUp)).toMatchObject({
          emailCodeSentAt: T0,
          emailCodeExpiresAt: null,
        });
        await ask(justSignedUp, "new.held@example.com", T0, "222222");
        expect((await rowOf(justSignedUp)).emailCodeHash).toBe(
          emailCodeHash(justSignedUp.id, "new.held@example.com", "222222")
        );

        // Rows as nothing here writes them: a code sent a moment ago that has
        // run out all the same, and one without the time it was sent.
        const set = { name: "Held", onboardedAt: T0 };
        const cases: Array<[string, Partial<typeof users.$inferInsert>]> = [
          [
            "held_expired",
            {
              pendingEmail: "next@example.com",
              emailCodeHash: someCodeHash("111111"),
              emailCodeExpiresAt: T0,
              emailCodeSentAt: T0,
            },
          ],
          [
            "held_unsent",
            {
              pendingEmail: "next@example.com",
              emailCodeHash: someCodeHash("111111"),
              emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
              emailCodeSentAt: null,
            },
          ],
        ];
        for (const [handle, columns] of cases) {
          const member = await addMember(handle, {
            ...set,
            ...columns,
            email: `${handle}@example.com`,
          });
          await ask(member, "newest@example.com", T0, "222222");
          expect((await rowOf(member)).emailCodeHash).toBe(
            emailCodeHash(member.id, "newest@example.com", "222222")
          );
        }
      });

      test("a mail that doesn't go out leaves no code behind: the address stays the old one, and another can be asked for at once", async () => {
        for (const [handle, send] of [
          ["unsent", async () => false],
          [
            "unsent_thrown",
            async () => {
              throw new Error("smtp said: no such user new.unsent@example.com");
            },
          ],
          // Whatever a mailer answers that isn't true was not sent.
          ["unsent_odd", async () => "yes" as unknown as boolean],
        ] as const) {
          const member = await finished(handle);
          const before = await rowOf(member);
          expect(
            await refusal(
              startEmailChange(
                member.id,
                `new.${handle}@example.com`,
                deps(at(MINUTE), "111111", send),
                appDb
              )
            )
          ).toEqual(["mail_unavailable", 503]);
          expect(await rowOf(member)).toEqual({
            ...before,
            // The five columns of a code, as they are before one is issued.
            pendingEmail: null,
            emailCodeHash: null,
            emailCodeExpiresAt: null,
            emailCodeSentAt: null,
            emailCodeAttempts: 0,
            updatedAt: at(MINUTE),
          });
          expect(before.email).toBe(`${handle}@example.com`);
          // The same moment: nothing holds the next one up.
          outbox.length = 0;
          await ask(member, `new.${handle}@example.com`, at(MINUTE), "222222");
          expect(outbox).toEqual([
            confirmationCodeMail({
              to: `new.${handle}@example.com`,
              code: "222222",
            }),
          ]);
          expect((await rowOf(member)).emailCodeHash).toBe(
            emailCodeHash(member.id, `new.${handle}@example.com`, "222222")
          );
        }
      });

      test("a mail that doesn't go out takes back its own code and no newer one", async () => {
        // While the first mail is on its way and failing, something newer is
        // stored, whose own mail went out: a code (as a second request's
        // would be, once a minute has passed); a code of the very same
        // moment; and the times a newer code left when its change was
        // cancelled.
        const later = {
          emailCodeExpiresAt: at(2 * MINUTE + EMAIL_CODE_TTL_MS),
          emailCodeSentAt: at(2 * MINUTE),
        };
        const code = {
          pendingEmail: "newer@example.com",
          emailCodeHash: someCodeHash("777777"),
          emailCodeAttempts: 2,
        };
        const newer: Array<[string, Partial<Row>]> = [
          ["overtaken", { ...later, ...code }],
          [
            "overtaken_at_once",
            {
              ...code,
              emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
              emailCodeSentAt: T0,
            },
          ],
          [
            "overtaken_cancelled",
            {
              ...later,
              pendingEmail: null,
              emailCodeHash: null,
              emailCodeAttempts: 0,
            },
          ],
        ];
        for (const [handle, columns] of newer) {
          const member = await finished(handle);
          const slowAndFailing = async () => {
            await ownerDb
              .update(users)
              .set(columns)
              .where(eq(users.id, member.id));
            return false;
          };
          expect(
            await refusal(
              startEmailChange(
                member.id,
                "first@example.com",
                deps(T0, "111111", slowAndFailing),
                appDb
              )
            )
          ).toEqual(["mail_unavailable", 503]);
          expect(await rowOf(member)).toMatchObject(columns);
        }
      });

      test("a change cancelled while its mail was failing leaves nothing to wait for either", async () => {
        const member = await finished("cancelled_meanwhile");
        const before = await rowOf(member);
        const cancelledAndFailing = async () => {
          await cancelEmailChange(member.id, { now: () => at(1) }, secondDb);
          return false;
        };
        expect(
          await refusal(
            startEmailChange(
              member.id,
              "new.cancelled_meanwhile@example.com",
              deps(T0, "111111", cancelledAndFailing),
              appDb
            )
          )
        ).toEqual(["mail_unavailable", 503]);
        // No mail went out: not even the code's times are left.
        expect(await rowOf(member)).toEqual({
          ...before,
          pendingEmail: null,
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeSentAt: null,
          emailCodeAttempts: 0,
          updatedAt: T0,
        });
        await ask(member, "new.cancelled_meanwhile@example.com", T0, "222222");
        expect((await rowOf(member)).emailCodeHash).toBe(
          emailCodeHash(
            member.id,
            "new.cancelled_meanwhile@example.com",
            "222222"
          )
        );
      });

      test("whether the address is another member's is neither looked at nor said: the same answer, the same mail, the same statements", async () => {
        await finished("holder", "Occupied@Example.com");
        const free = await finished("asks_free");
        const taken = await finished("asks_taken");
        outbox.length = 0;

        statements.length = 0;
        const freeAnswer = await ask(free, "free@example.com", T0, "111111");
        const forFree = statements.splice(0);
        // The very address of another member, and one that differs only in
        // its case.
        const takenAnswer = await ask(
          taken,
          "occupied@example.com",
          T0,
          "111111"
        );
        const forTaken = statements.splice(0);

        expect(takenAnswer).toBe(freeAnswer);
        expect(forTaken.map(({ query }) => query)).toEqual(
          forFree.map(({ query }) => query)
        );
        expect(forTaken).toHaveLength(2);
        for (const { query } of forTaken) {
          // Each names one member's row by its id, and no address is looked
          // for among the confirmed ones.
          expect(query).toMatch(/where \(?"users"\."id" = \$[0-9]+/);
          expect(query).not.toContain("lower(");
          expect(query).not.toMatch(/"email" (=|in|like|ilike)/);
        }
        // The typed address goes into one statement: the one that stores it.
        expect(
          forTaken
            .filter(({ params }) => params.includes("occupied@example.com"))
            .map(({ query }) => query)
        ).toEqual(writes(forTaken));
        expect(outbox).toEqual([
          confirmationCodeMail({ to: "free@example.com", code: "111111" }),
          confirmationCodeMail({ to: "occupied@example.com", code: "111111" }),
        ]);
        expect(await rowOf(taken)).toMatchObject({
          email: "asks_taken@example.com",
          pendingEmail: "occupied@example.com",
          emailCodeHash: emailCodeHash(
            taken.id,
            "occupied@example.com",
            "111111"
          ),
        });
      });

      test("one member's two requests at once: one code, one mail", async () => {
        for (let round = 0; round < 4; round++) {
          const member = await finished(`double${round}`);
          outbox.length = 0;
          // The first round holds both up behind a step that is on its way,
          // so both have arrived before either goes on; the others just race.
          const inFlight = round === 0 ? await stepInFlight(member) : null;
          const calls = [
            ask(member, "one.double@example.com", T0, "111111", appDb),
            ask(member, "two.double@example.com", T0, "222222", secondDb),
          ];
          if (inFlight) {
            await waiting(2);
            await inFlight.release();
          }
          const ended = await outcomes(calls);
          expect([...ended].sort()).toEqual(["code_just_sent", "ok"]);
          const [email, code] =
            ended[0] === "ok"
              ? ["one.double@example.com", "111111"]
              : ["two.double@example.com", "222222"];
          expect(outbox).toEqual([confirmationCodeMail({ to: email, code })]);
          expect(await rowOf(member)).toMatchObject({
            pendingEmail: email,
            emailCodeHash: emailCodeHash(member.id, email, code),
          });
        }
      });

      test("a code that couldn't be typed in is never stored or mailed", async () => {
        const member = await finished("bad_code");
        const before = await rowOf(member);
        outbox.length = 0;
        for (const code of ["12345", "1234567", "12345a", "123 456", ""]) {
          const error = await ask(
            member,
            "new.bad_code@example.com",
            T0,
            code
          ).then(
            () => null,
            (thrown: unknown) => thrown
          );
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(SettingsError);
        }
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);
      });

      test("a member the database doesn't have is nobody: nothing is mailed", async () => {
        outbox.length = 0;
        for (const id of [NOBODY, "not-an-id", ""])
          expect(await refusal(ask({ id }, "nobody@example.com"))).toEqual([
            "signed_out",
            401,
          ]);
        expect(outbox).toEqual([]);
      });
    });

    describe("confirming the new address", () => {
      const confirm = (
        member: { id: string },
        code: string,
        now = T0,
        database = appDb
      ) => confirmEmailChange(member.id, code, { now: () => now }, database);

      test("the right code makes the new address the member's, confirmed at that moment, and hands back the one it replaced", async () => {
        const member = await finished("ines", "Ines@Old.Example", LONG_AGO);
        await startEmailChange(
          member.id,
          "Ines@New.Example",
          deps(at(MINUTE), "048291"),
          appDb
        );
        const before = await rowOf(member);
        expect(await confirm(member, "048291", at(3 * MINUTE))).toMatchObject({
          previousEmail: "Ines@Old.Example",
        });
        const after = await rowOf(member);
        expect(after).toEqual({
          ...before,
          email: "Ines@New.Example",
          emailVerifiedAt: at(3 * MINUTE),
          // Proven (proven-email.ts), at the address's next epoch (the
          // sign-up's confirmation moved it to 1: F-R-H-08-V2), and the old
          // one can change it back for 7 days with the link mailed to it
          // (R-H-08-V1).
          emailEpoch: 2,
          emailMac: emailMacOf(
            member.id,
            "Ines@New.Example",
            at(3 * MINUTE),
            2
          ),
          emailUndoAddress: "Ines@Old.Example",
          emailUndoHash: after.emailUndoHash,
          emailUndoUntil: at(3 * MINUTE + 7 * DAY),
          // No code is left: its five columns are as before one was issued,
          // and the waiting address's MAC is gone with it.
          pendingEmail: null,
          pendingEmailMac: null,
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeSentAt: null,
          emailCodeAttempts: 0,
          updatedAt: at(3 * MINUTE),
        });
        // What stayed: when they finished signing up, the handle and the name.
        expect(before).toMatchObject({
          onboardedAt: LONG_AGO,
          benchHandle: "ines",
          name: "The ines",
          email: "Ines@Old.Example",
          emailVerifiedAt: LONG_AGO,
        });
      });

      test("a confirmed change ends the member's other sessions and keeps the one it came with; a wrong code ends none (decided 2026-11-25)", async () => {
        const member = await changing("leaving", "048291");
        const other = await finished("staying");
        const later = new Date(T0.getTime() + 30 * 24 * 60 * MINUTE);
        await ownerDb.insert(sessions).values([
          { id: "this-one", userId: member.id, expiresAt: later },
          { id: "copied-one", userId: member.id, expiresAt: later },
          { id: "someone-else", userId: other.id, expiresAt: later },
        ]);
        const left = async () =>
          (await ownerDb.select({ id: sessions.id }).from(sessions))
            .map(({ id }) => id)
            .filter((id) =>
              ["this-one", "copied-one", "someone-else"].includes(id)
            )
            .sort();
        const keeping = {
          now: () => at(MINUTE),
          keepSessionId: async () => "this-one",
        };
        await expect(
          confirmEmailChange(member.id, "999999", keeping, appDb)
        ).rejects.toThrow();
        expect(await left()).toEqual([
          "copied-one",
          "someone-else",
          "this-one",
        ]);
        await confirmEmailChange(member.id, "048291", keeping, appDb);
        expect(await left()).toEqual(["someone-else", "this-one"]);
      });

      test("the address it replaces is told before the change is made: a notice that doesn't go out changes nothing and counts nothing, and the code still works (the follow-up round's 05-2)", async () => {
        const member = await changing(
          "notice_unsent",
          "048291",
          undefined,
          T0,
          LONG_AGO
        );
        const before = await rowOf(member);
        const asked: string[] = [];
        const unsent: Array<
          (to: string, undo: EmailUndo | null) => Promise<boolean>
        > = [
          async (to) => {
            asked.push(to);
            return false;
          },
          async () => {
            throw new Error("resend said no");
          },
          // Whatever a mailer answers that isn't true was not sent.
          async () => "yes" as unknown as boolean,
        ];
        for (const tellReplaced of unsent) {
          expect(
            await refusal(
              confirmChange(
                member.id,
                "048291",
                { now: () => at(MINUTE), tellReplaced },
                appDb
              )
            )
          ).toEqual(["notice_unavailable", 503]);
          expect(await rowOf(member)).toEqual(before);
        }
        expect(asked).toEqual(["notice_unsent@example.com"]);
        // Once the mail goes out, the same code makes the change, with the
        // link that mail carried.
        const told: Array<{ to: string; undo: EmailUndo | null }> = [];
        const done = await confirmChange(
          member.id,
          "048291",
          {
            now: () => at(MINUTE),
            tellReplaced: async (to, undo) => {
              told.push({ to, undo });
              return true;
            },
          },
          appDb
        );
        expect(done.undo).not.toBeNull();
        expect(told).toEqual([
          { to: "notice_unsent@example.com", undo: done.undo },
        ]);
        const after = await rowOf(member);
        expect(after.email).toBe("new.notice_unsent@example.com");
        expect(after.emailUndoHash).not.toBeNull();
      });

      test("a wrong code tells nobody; a new address another member has ends the change after its notice, whose link then changes nothing", async () => {
        const member = await changing("quiet", "048291");
        const told: Array<{ to: string; undo: EmailUndo | null }> = [];
        const tellReplaced = async (to: string, undo: EmailUndo | null) => {
          told.push({ to, undo });
          return true;
        };
        expect(
          await refusal(
            confirmChange(
              member.id,
              "999999",
              { now: () => at(MINUTE), tellReplaced },
              appDb
            )
          )
        ).toEqual(["wrong_code", 400]);
        expect(told).toEqual([]);
        expect((await rowOf(member)).emailCodeAttempts).toBe(1);
        // The new address becomes another member's meanwhile. This module
        // never reads another member's row: the unique index ends the change.
        await finished("quiet_other", "New.Quiet@example.com");
        expect(
          await refusal(
            confirmChange(
              member.id,
              "048291",
              { now: () => at(MINUTE), tellReplaced },
              appDb
            )
          )
        ).toEqual(["email_taken", 409]);
        expect(told.map(({ to }) => to)).toEqual(["quiet@example.com"]);
        const after = await rowOf(member);
        expect(after.email).toBe("quiet@example.com");
        expect(after.emailUndoHash).toBeNull();
        expect(
          await refusal(
            undoEmailChange(
              member.id,
              told[0].undo?.token ?? "",
              { now: () => at(2 * MINUTE) },
              appDb
            )
          )
        ).toEqual(["undo_expired", 410]);
      });

      test("a change that isn't the one its notice told is taken back: nothing is changed or counted (changed_meanwhile)", async () => {
        const member = await changing("moved", "048291");
        const before = await rowOf(member);
        const told: string[] = [];
        expect(
          await refusal(
            confirmChange(
              member.id,
              "048291",
              {
                now: () => at(MINUTE),
                tellReplaced: async (to) => {
                  told.push(to);
                  // While the notice goes out, the address on file changes
                  // (as a writer of the database would change it).
                  await ownerDb
                    .update(users)
                    .set({ email: "elsewhere@example.com" })
                    .where(eq(users.id, member.id));
                  return true;
                },
              },
              appDb
            )
          )
        ).toEqual(["changed_meanwhile", 409]);
        expect(told).toEqual(["moved@example.com"]);
        expect(await rowOf(member)).toMatchObject({
          email: "elsewhere@example.com",
          emailMac: before.emailMac,
          emailEpoch: before.emailEpoch,
          emailUndoHash: null,
          pendingEmail: before.pendingEmail,
          emailCodeHash: before.emailCodeHash,
          emailCodeAttempts: 0,
        });
      });

      test("the code is taken as it is typed: with the spaces of a pasted one", async () => {
        const member = await changing("spaced", "048291");
        await confirm(member, " 048 291\n");
        expect((await rowOf(member)).email).toBe("new.spaced@example.com");
      });

      test("a member who had no address gets one, and nothing is handed back", async () => {
        const member = await addMember("first_address", {
          benchHandle: "first_address",
          name: "First Address",
          onboardedAt: T0,
        });
        await startEmailChange(
          member.id,
          "first@address.example",
          deps(T0, "111111"),
          appDb
        );
        expect(await confirm(member, "111111")).toMatchObject({
          previousEmail: null,
        });
        expect(await rowOf(member)).toMatchObject({
          email: "first@address.example",
          emailVerifiedAt: T0,
        });
      });

      test("text that can't be a code is refused without the database, and isn't counted as a guess", async () => {
        const member = await changing("garbled", "111111");
        const before = await rowOf(member);
        statements.length = 0;
        for (const code of [
          "",
          "12345",
          "1234567",
          "12345a",
          "one two",
          "１２３４５６",
        ])
          expect(await refusal(confirm(member, code))).toEqual([
            "bad_request",
            400,
          ]);
        expect(statements).toEqual([]);
        expect(await rowOf(member)).toEqual(before);
      });

      test("without a code there is nothing to confirm", async () => {
        const fresh = await finished("codeless");
        expect(await refusal(confirm(fresh, "482913"))).toEqual([
          "no_code",
          409,
        ]);
        // Rows as nothing here writes them: each lacks one part of a code.
        const whole = {
          benchHandle: null,
          email: "whole@example.com",
          onboardedAt: T0,
          pendingEmail: "partial@example.com",
          emailCodeHash: someCodeHash("111111"),
          emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
          emailCodeSentAt: T0,
        };
        for (const [handle, missing] of [
          ["no_address", { pendingEmail: null }],
          ["no_hash", { emailCodeHash: null }],
          ["no_expiry", { emailCodeExpiresAt: null }],
        ] as const) {
          const member = await addMember(handle, {
            ...whole,
            ...missing,
            email: `${handle}@example.com`,
          });
          const before = await rowOf(member);
          expect(await refusal(confirm(member, "111111"))).toEqual([
            "no_code",
            409,
          ]);
          expect(await rowOf(member)).toEqual(before);
        }
        // With all of them it is a code: its hash made for this member and
        // this address.
        const member = await withCode(
          await addMember("all_parts", whole),
          (member) => ({
            emailCodeHash: emailCodeHash(
              member.id,
              "partial@example.com",
              "111111"
            ),
          })
        );
        // An address written without Bench's code (no MAC: proven-email.ts)
        // is no proven one: it is handed back to be told all the same, but
        // with no link that would change it back (F-R-H-08-V1).
        expect(await confirm(member, "111111")).toEqual({
          previousEmail: "whole@example.com",
          undo: null,
        });
        expect((await rowOf(member)).email).toBe("partial@example.com");
      });

      test("a code lasts ten minutes: at the tenth it has expired, right or wrong, and nothing is counted", async () => {
        const member = await changing("slowpoke", "111111");
        const before = await rowOf(member);
        for (const [code, ms] of [
          ["111111", EMAIL_CODE_TTL_MS],
          ["999999", EMAIL_CODE_TTL_MS],
          ["111111", EMAIL_CODE_TTL_MS + 1],
          ["111111", 24 * 60 * MINUTE],
        ] as const)
          expect(await refusal(confirm(member, code, at(ms)))).toEqual([
            "code_expired",
            410,
          ]);
        expect(await rowOf(member)).toEqual(before);
        // A millisecond before, it still counts.
        await confirm(member, "111111", at(EMAIL_CODE_TTL_MS - 1));
        expect(await rowOf(member)).toMatchObject({
          email: "new.slowpoke@example.com",
          emailVerifiedAt: at(EMAIL_CODE_TTL_MS - 1),
        });
      });

      test("a wrong code is counted, and changes nothing else", async () => {
        const member = await changing("guesser", "111111");
        const before = await rowOf(member);
        for (let wrong = 1; wrong <= 3; wrong++) {
          expect(await refusal(confirm(member, "111112", at(MINUTE)))).toEqual([
            "wrong_code",
            400,
          ]);
          expect(await rowOf(member)).toEqual({
            ...before,
            emailCodeAttempts: wrong,
          });
        }
        // The right one still goes through, and the count is gone with the code.
        await confirm(member, "111111", at(MINUTE));
        expect(await rowOf(member)).toMatchObject({
          email: "new.guesser@example.com",
          emailCodeAttempts: 0,
        });
      });

      test("five wrong guesses end a code: after them the right one no longer counts, until a new code is asked for", async () => {
        const member = await changing("stubborn", "111111");
        for (let wrong = 1; wrong <= EMAIL_CODE_MAX_ATTEMPTS; wrong++)
          expect(await refusal(confirm(member, "999999"))).toEqual([
            "wrong_code",
            400,
          ]);
        const exhausted = await rowOf(member);
        expect(exhausted.emailCodeAttempts).toBe(5);
        for (const code of ["111111", "999999"])
          expect(await refusal(confirm(member, code))).toEqual([
            "too_many_attempts",
            429,
          ]);
        // Not counted any further, and nothing else moved.
        expect(await rowOf(member)).toEqual(exhausted);
        expect(exhausted.email).toBe("stubborn@example.com");
        // Once its ten minutes are over it has expired, like any other.
        expect(
          await refusal(confirm(member, "111111", at(EMAIL_CODE_TTL_MS)))
        ).toEqual(["code_expired", 410]);

        // The fourth wrong guess still left the right code its chance.
        const careful = await changing("careful", "111111");
        for (let wrong = 1; wrong < EMAIL_CODE_MAX_ATTEMPTS; wrong++)
          await refusal(confirm(careful, "999999"));
        await confirm(careful, "111111");
        expect((await rowOf(careful)).email).toBe("new.careful@example.com");

        // A new code, a minute later, is a new start.
        await startEmailChange(
          member.id,
          "new.stubborn@example.com",
          deps(at(EMAIL_CODE_RESEND_MS), "222222"),
          appDb
        );
        expect(
          await refusal(confirm(member, "111111", at(EMAIL_CODE_RESEND_MS)))
        ).toEqual(["wrong_code", 400]);
        await confirm(member, "222222", at(EMAIL_CODE_RESEND_MS));
        expect((await rowOf(member)).email).toBe("new.stubborn@example.com");
      });

      test("a stored text that is no hash of the code for this member and this address is nobody's code, a plain SHA-256 of it included (02-1)", async () => {
        // Rows as nothing here writes them.
        const stored = (handle: string, hash: string) => ({
          benchHandle: null,
          email: `${handle}@example.com`,
          onboardedAt: T0,
          pendingEmail: `new.${handle}@example.com`,
          emailCodeHash: hash,
          emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
          emailCodeSentAt: T0,
        });
        // Of the same code, for another member: the one whose row it was copied from.
        const elsewhere = await changing("hash_elsewhere", "111111");
        expect((await rowOf(elsewhere)).emailCodeHash).toBe(
          emailCodeHash(
            elsewhere.id,
            "new.hash_elsewhere@example.com",
            "111111"
          )
        );
        /** The address each row waits for (`stored`). */
        const addressOf = (m: Member) => `new.${m.handle}@example.com`;
        const hashes: [string, (member: Member) => string][] = [
          ["hash_text", () => "not-a-hash"],
          [
            "hash_short",
            (m) => emailCodeHash(m.id, addressOf(m), "111111").slice(0, -2),
          ],
          [
            "hash_capitals",
            (m) => emailCodeHash(m.id, addressOf(m), "111111").toUpperCase(),
          ],
          // The code itself, as a writer that forgot to hash it would leave it.
          ["hash_plain", () => "111111"],
          // The code's hash made for another member (the passkey review's finding 8).
          [
            "hash_other_member",
            (m) => emailCodeHash(elsewhere.id, addressOf(m), "111111"),
          ],
          // The code's hash made for another address (02-1).
          [
            "hash_other_address",
            (m) => emailCodeHash(m.id, "elsewhere@example.com", "111111"),
          ],
        ];
        for (const [handle, text] of hashes) {
          const member = await withCode(
            await addMember(handle, stored(handle, "")),
            (member) => ({ emailCodeHash: text(member) })
          );
          expect(await refusal(confirm(member, "111111"))).toEqual([
            "wrong_code",
            400,
          ]);
          expect(await rowOf(member)).toMatchObject({
            emailCodeAttempts: 1,
            email: `${handle}@example.com`,
          });
        }
        // A plain SHA-256 of the code, as codes were stored before keyed
        // hashes: nobody's code any more (02-1). A writer with a copy of the
        // member's session would plant one of a code of its own choosing.
        const before = await addMember(
          "hash_before",
          stored(
            "hash_before",
            createHash("sha256").update("111111").digest("hex")
          )
        );
        expect(await refusal(confirm(before, "111111"))).toEqual([
          "wrong_code",
          400,
        ]);
        expect(await rowOf(before)).toMatchObject({
          email: "hash_before@example.com",
          emailMac: null,
          emailCodeAttempts: 1,
        });
      });

      test("a member the database doesn't have confirms nothing", async () => {
        for (const id of [NOBODY, "not-an-id", ""])
          expect(await refusal(confirm({ id }, "111111"))).toEqual([
            "signed_out",
            401,
          ]);
      });

      test("an address that is another member's is said so only after the right code, and then the change is over", async () => {
        await finished("first", "Shared@Example.com");
        // The same address, written differently: one address all the same.
        const member = await changing("second", "111111", "shared@EXAMPLE.com");
        // A wrong code says nothing about the address.
        expect(await refusal(confirm(member, "999999"))).toEqual([
          "wrong_code",
          400,
        ]);
        const before = await rowOf(member);
        expect(before.emailCodeAttempts).toBe(1);

        expect(await refusal(confirm(member, "111111", at(MINUTE)))).toEqual([
          "email_taken",
          409,
        ]);
        expect(await rowOf(member)).toEqual({
          ...before,
          // The change is over: the five columns are as before a code was issued.
          pendingEmail: null,
          pendingEmailMac: null,
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeSentAt: null,
          emailCodeAttempts: 0,
          updatedAt: at(MINUTE),
        });
        // The member keeps the address they had, confirmed when it was.
        expect(before).toMatchObject({
          email: "second@example.com",
          emailVerifiedAt: T0,
        });
        // The same code again finds nothing to confirm.
        expect(await refusal(confirm(member, "111111", at(MINUTE)))).toEqual([
          "no_code",
          409,
        ]);

        // Another address can be entered at once, and confirmed.
        await startEmailChange(
          member.id,
          "second.new@example.com",
          deps(at(MINUTE), "222222"),
          appDb
        );
        expect(await confirm(member, "222222", at(MINUTE))).toMatchObject({
          previousEmail: "second@example.com",
        });
        // The first member's address is still theirs alone.
        const holders = await ownerDb
          .select({ id: users.id })
          .from(users)
          .where(sql`lower(${users.email}) = 'shared@example.com'`);
        expect(holders).toHaveLength(1);
      });

      test("an address that is taken isn't said to someone whose code has run out or expired", async () => {
        await finished("owner_of_it", "guarded@example.com");
        const member = await changing(
          "prober",
          "111111",
          "guarded@example.com"
        );
        expect(
          await refusal(confirm(member, "111111", at(EMAIL_CODE_TTL_MS)))
        ).toEqual(["code_expired", 410]);
        for (let wrong = 0; wrong < EMAIL_CODE_MAX_ATTEMPTS; wrong++)
          await refusal(confirm(member, "999999"));
        expect(await refusal(confirm(member, "111111"))).toEqual([
          "too_many_attempts",
          429,
        ]);
      });

      test("an address a member gave up is free for another, and for themselves again", async () => {
        const mover = await changing("mover", "111111", "moved@example.com");
        await confirm(mover, "111111");
        // The address the mover left: another member takes it.
        const taker = await changing("taker", "222222", "MOVER@example.com");
        expect(await confirm(taker, "222222")).toMatchObject({
          previousEmail: "taker@example.com",
        });
        // And the mover can't have it back while it is the taker's.
        await startEmailChange(
          mover.id,
          "mover@example.com",
          deps(at(MINUTE), "333333"),
          appDb
        );
        expect(await refusal(confirm(mover, "333333", at(MINUTE)))).toEqual([
          "email_taken",
          409,
        ]);
        expect((await rowOf(mover)).email).toBe("moved@example.com");
      });

      test("two members who confirm one address at once: one has it, the other keeps their own", async () => {
        for (let round = 0; round < 5; round++) {
          const email = `both${round}@example.com`;
          const a = await changing(`both_a${round}`, "111111", email);
          const b = await changing(
            `both_b${round}`,
            "111111",
            email.toUpperCase()
          );
          const ended = await outcomes([
            confirm(a, "111111", T0, appDb),
            confirm(b, "111111", T0, secondDb),
          ]);
          expect([...ended].sort()).toEqual(["email_taken", "ok"]);
          const [winner, loser] = ended[0] === "ok" ? [a, b] : [b, a];
          expect((await rowOf(winner)).email?.toLowerCase()).toBe(email);
          expect(await rowOf(loser)).toMatchObject({
            email: `${loser.handle}@example.com`,
            pendingEmail: null,
            emailCodeHash: null,
          });
        }
      });

      test("a member who changes to an address and one who signs up with it, at once: one has it", async () => {
        for (let round = 0; round < 6; round++) {
          const email = `crossed${round}@example.com`;
          const changer = await changing(`crossed_a${round}`, "111111", email);
          const newcomer = await signingUp(
            `crossed_b${round}`,
            "111111",
            email
          );
          const change = () => confirm(changer, "111111", T0, appDb);
          const signUp = () =>
            confirmSignUp(newcomer.id, "111111", { now: () => T0 }, secondDb);
          // Each sent first in turn.
          const [changed, signedUp] =
            round % 2 === 0
              ? await outcomes([change(), signUp()])
              : (await outcomes([signUp(), change()])).reverse();
          expect([changed, signedUp].sort()).toEqual(["email_taken", "ok"]);
          const [changerRow, newcomerRow] = [
            await rowOf(changer),
            await rowOf(newcomer),
          ];
          if (changed === "ok") {
            expect(changerRow.email).toBe(email);
            expect(newcomerRow).toMatchObject({
              email: null,
              onboardedAt: null,
            });
          } else {
            expect(changerRow.email).toBe(`${changer.handle}@example.com`);
            expect(newcomerRow).toMatchObject({ email, onboardedAt: T0 });
          }
          // Whoever lost has no code left.
          for (const row of [changerRow, newcomerRow])
            expect(row).toMatchObject({
              pendingEmail: null,
              emailCodeHash: null,
            });
        }
      });

      test("two confirmations of one member at once: the address changes once, the replaced one is handed back once, and the right code is never counted as a wrong one", async () => {
        for (let round = 0; round < 5; round++) {
          const member = await changing(`twice${round}`, "111111");
          const results = await Promise.allSettled([
            confirm(member, "111111", T0, appDb),
            confirm(member, "111111", at(1), secondDb),
          ]);
          const handedBack = results.flatMap((result) =>
            result.status === "fulfilled" ? [result.value] : []
          );
          expect(handedBack).toMatchObject([
            { previousEmail: `${member.handle}@example.com` },
          ]);
          const refused = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : []
          );
          expect(refused).toHaveLength(1);
          expect(refused[0]).toBeInstanceOf(SettingsError);
          expect((refused[0] as SettingsError).code).toBe("no_code");

          const row = await rowOf(member);
          // Confirmed by the one that went through, and not again by the other.
          expect(row.emailVerifiedAt).toEqual(
            results[0].status === "fulfilled" ? T0 : at(1)
          );
          expect(row).toMatchObject({
            email: `new.${member.handle}@example.com`,
            emailCodeAttempts: 0,
            emailCodeHash: null,
          });
        }
      });

      test("the right code and a wrong one at once: the right one confirms, whichever arrives first", async () => {
        for (let round = 0; round < 6; round++) {
          const member = await changing(`mixed${round}`, "111111");
          const right = () => confirm(member, "111111", T0, appDb);
          const wrong = () => confirm(member, "999999", T0, secondDb);
          // Each sent first in turn.
          const [rightEnded, wrongEnded] =
            round % 2 === 0
              ? await outcomes([right(), wrong()])
              : (await outcomes([wrong(), right()])).reverse();
          expect(rightEnded).toBe("ok");
          expect(["wrong_code", "no_code"]).toContain(wrongEnded);
          expect(await rowOf(member)).toMatchObject({
            email: `new.${member.handle}@example.com`,
            emailCodeAttempts: 0,
          });
        }
      });

      test("wrong guesses that arrive at once are counted one by one: five, and no sixth", async () => {
        const member = await changing("flooded", "111111");
        // Someone's step on this member is still on its way: everyone waits.
        const inFlight = await stepInFlight(member);
        const guesses = crowd.map((database, n) =>
          confirm(member, `99999${n}`, T0, database)
        );
        await waiting(crowd.length);
        await inFlight.release();
        const ended = await outcomes(guesses);
        expect([...ended].sort()).toEqual([
          "too_many_attempts",
          "too_many_attempts",
          "wrong_code",
          "wrong_code",
          "wrong_code",
          "wrong_code",
          "wrong_code",
        ]);
        expect(await rowOf(member)).toMatchObject({
          emailCodeAttempts: EMAIL_CODE_MAX_ATTEMPTS,
          email: "flooded@example.com",
        });
      });

      test("a confirmation waits for a request for a new code that is on its way, and is held against the new code", async () => {
        const member = await changing("renewing", "111111");
        const inFlight = await stepInFlight(member);
        // A new code for another address, and the old code, at once.
        const asking = startEmailChange(
          member.id,
          "renewed@example.com",
          deps(at(EMAIL_CODE_RESEND_MS), "222222"),
          appDb
        );
        await waiting(1);
        const confirming = confirm(
          member,
          "111111",
          at(EMAIL_CODE_RESEND_MS),
          secondDb
        );
        await waiting(2);
        outbox.length = 0;
        await inFlight.release();
        const ended = await outcomes([asking, confirming]);
        const row = await rowOf(member);
        // One after the other, whichever went first.
        if (ended[1] === "wrong_code") {
          // The new code first: the old one is a wrong guess against it.
          expect(ended).toEqual(["ok", "wrong_code"]);
          expect(row).toMatchObject({
            email: "renewing@example.com",
            pendingEmail: "renewed@example.com",
            emailCodeHash: emailCodeHash(
              member.id,
              "renewed@example.com",
              "222222"
            ),
            emailCodeAttempts: 1,
          });
          expect(outbox.map((mail) => mail.to)).toEqual([
            "renewed@example.com",
          ]);
        } else {
          // The confirmation first: the first address is theirs, and the
          // second is asked for afterwards, like any new one.
          expect(ended).toEqual(["ok", "ok"]);
          expect(row).toMatchObject({
            email: "new.renewing@example.com",
            pendingEmail: "renewed@example.com",
            emailCodeHash: emailCodeHash(
              member.id,
              "renewed@example.com",
              "222222"
            ),
            emailCodeAttempts: 0,
          });
        }
      });

      test("a confirmation that changed no row confirmed nothing, and hands nothing back", async () => {
        // What can't happen while each step locks the row: the row is no
        // longer a member's who has finished when the confirmation is
        // written. A trigger of this test's stands in for it, and lets that
        // one write pass by.
        const member = await changing("vanishing", "111111");
        const before = await rowOf(member);
        await owner
          .unsafe(
            `
        create function skip_confirmation() returns trigger language plpgsql as $$
        begin return null; end $$;
        create trigger users_skip_confirmation before update on users for each row
          when (old.x_handle = 'vanishing' and new.email is distinct from old.email)
          execute function skip_confirmation();`
          )
          .simple();
        try {
          expect(await refusal(confirm(member, "111111"))).toEqual([
            "not_set_up",
            403,
          ]);
        } finally {
          await owner
            .unsafe(
              `
          drop trigger users_skip_confirmation on users;
          drop function skip_confirmation();`
            )
            .simple();
        }
        expect(await rowOf(member)).toEqual(before);
      });
    });

    describe("a proven address, and the way back to the one a change replaced (the verification round's N-04, R-H-08, R-H-08-V1)", () => {
      const confirm = (member: { id: string }, code: string, now = T0) =>
        confirmEmailChange(member.id, code, { now: () => now }, appDb);
      const undo = (member: { id: string }, token: string, now = T0) =>
        undoEmailChange(member.id, token, { now: () => now }, appDb);

      test("an address phase 1 left, with no MAC, can be confirmed again, the same one: then it is proven, and nobody else is told", async () => {
        const veteran = await addMember("reconfirmer", {
          email: "veteran@example.com",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "reconfirmer",
          name: "Re Confirmer",
        });
        await startEmailChange(
          veteran.id,
          "Veteran@Example.com",
          deps(T0, "111111"),
          appDb
        );
        expect(await confirm(veteran, "111111")).toEqual({
          previousEmail: null,
          undo: null,
        });
        const row = await rowOf(veteran);
        expect(row.email).toBe("Veteran@Example.com");
        expect(row.emailEpoch).toBe(1);
        expect(row.emailMac).toBe(
          emailMacOf(veteran.id, "Veteran@Example.com", T0, 1)
        );
        expect(row.emailUndoAddress).toBeNull();
        // Proven, it is no new one to send again.
        expect(
          await refusal(
            startEmailChange(
              veteran.id,
              "veteran@example.com",
              deps(at(MINUTE), "222222"),
              appDb
            )
          )
        ).toEqual(["same_email", 400]);
      });

      test("an address phase 1 left gets a code without being typed (since 2026-11-30): the code proves it as it is, and nobody else is told", async () => {
        const veteran = await addMember("onfile", {
          email: "Veteran.OnFile@Example.com",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "onfile",
          name: "On File",
        });
        expect(await emailToConfirm(veteran.id, appDb)).toBe(true);
        const sentBefore = outbox.length;
        await startConfirmOnFile(veteran.id, deps(T0, "333333"), appDb);
        // The code went to the address on file, and nowhere else.
        expect(outbox.slice(sentBefore).map((mail) => mail.to)).toEqual([
          "Veteran.OnFile@Example.com",
        ]);
        expect(outbox.at(-1)?.text).toContain("333333");
        expect(await accountSettings(veteran.id, T0, appDb)).toMatchObject({
          email: null,
          emailOnFile: true,
          emailOnFileMasked: "V•••@E•••.com",
          pendingEmail: "Veteran.OnFile@Example.com",
        });
        // Asked again within the minute: refused, nothing more mailed.
        expect(
          await refusal(
            startConfirmOnFile(
              veteran.id,
              deps(at(30 * SECOND), "444444"),
              appDb
            )
          )
        ).toEqual(["code_just_sent", 429, 30]);
        expect(outbox.length).toBe(sentBefore + 1);
        // The code confirms it as it is: no address replaced, no link.
        expect(await confirm(veteran, "333333")).toEqual({
          previousEmail: null,
          undo: null,
        });
        const row = await rowOf(veteran);
        expect(row.email).toBe("Veteran.OnFile@Example.com");
        expect(row.emailMac).toBe(
          emailMacOf(veteran.id, "Veteran.OnFile@Example.com", T0, 1)
        );
        expect(await emailToConfirm(veteran.id, appDb)).toBe(false);
        // Proven now: nothing more to confirm this way.
        expect(
          await refusal(
            startConfirmOnFile(
              veteran.id,
              deps(at(2 * MINUTE), "555555"),
              appDb
            )
          )
        ).toEqual(["same_email", 400]);
      });

      test("a code for the address on file: none without an address, nor for one that isn't one, nor while signing up; a mail that doesn't go out takes the code back", async () => {
        const bare = await addMember("bare_onfile", {
          onboardedAt: at(-DAY),
          benchHandle: "bare_onfile",
        });
        // No address: one has to be entered (and approved), not confirmed as is.
        expect(await emailToConfirm(bare.id, appDb)).toBe(true);
        expect(
          await refusal(startConfirmOnFile(bare.id, deps(T0), appDb))
        ).toEqual(["invalid_email", 400]);
        const junk = await addMember("junk_onfile", {
          onboardedAt: at(-DAY),
          benchHandle: "junk_onfile",
          email: "nobody-at-nowhere",
        });
        expect(
          await refusal(startConfirmOnFile(junk.id, deps(T0), appDb))
        ).toEqual(["invalid_email", 400]);
        const signing = await signingUp("signing_onfile");
        expect(await emailToConfirm(signing.id, appDb)).toBe(false);
        expect(
          await refusal(startConfirmOnFile(signing.id, deps(at(DAY)), appDb))
        ).toEqual(["not_set_up", 403]);
        // The mail doesn't go out: no code waits, and another can be asked at once.
        const veteran = await addMember("mailless_onfile", {
          email: "mailless@example.com",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "mailless_onfile",
        });
        expect(
          await refusal(
            startConfirmOnFile(
              veteran.id,
              deps(T0, "666666", async () => false),
              appDb
            )
          )
        ).toEqual(["mail_unavailable", 503]);
        const row = await rowOf(veteran);
        expect(row.pendingEmail).toBeNull();
        expect(row.emailCodeHash).toBeNull();
        await startConfirmOnFile(veteran.id, deps(T0, "777777"), appDb);
        expect((await rowOf(veteran)).pendingEmail).toBe(
          "mailless@example.com"
        );
      });

      test("the replaced address's link changes it back once, proves it anew, ends every session for good, and drops a change waiting", async () => {
        const member = await finished("undoer", "undoer@old.example", LONG_AGO);
        await startEmailChange(
          member.id,
          "undoer@new.example",
          deps(at(MINUTE), "111111"),
          appDb
        );
        const { previousEmail, undo: link } = await confirm(
          member,
          "111111",
          at(2 * MINUTE)
        );
        expect(previousEmail).toBe("undoer@old.example");
        expect(link).toEqual({
          member: member.id,
          token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
          until: at(2 * MINUTE + 7 * DAY),
        });
        // A session of the member's, and a change waiting for its code.
        const token = await insertSession(member.id, at(30 * DAY), appDb);
        const [before] = await ownerDb
          .select()
          .from(sessions)
          .where(eq(sessions.userId, member.id));
        await startEmailChange(
          member.id,
          "undoer@third.example",
          deps(at(5 * MINUTE), "222222"),
          appDb
        );
        // A wrong token, or the member another's: nothing.
        expect(await refusal(undo(member, "W".repeat(43), at(DAY)))).toEqual([
          "undo_expired",
          410,
        ]);
        expect(await sentence(undo(member, "W".repeat(43), at(DAY)))).toBe(
          "This link doesn't change anything any more: it ran out, was used, or a later change replaced it. Sign in to Bench and look at your settings."
        );
        expect(
          await refusal(undo({ id: NOBODY }, link!.token, at(DAY)))
        ).toEqual(["undo_expired", 410]);
        expect((await rowOf(member)).email).toBe("undoer@new.example");
        expect(await undo(member, link!.token, at(DAY))).toEqual({
          replaced: "undoer@new.example",
        });
        const row = await rowOf(member);
        expect(row).toMatchObject({
          email: "undoer@old.example",
          emailVerifiedAt: at(DAY),
          // The sign-up, the change and the undo: three moves of its epoch.
          emailEpoch: 3,
          emailMac: emailMacOf(member.id, "undoer@old.example", at(DAY), 3),
          emailUndoAddress: null,
          emailUndoHash: null,
          emailUndoUntil: null,
          pendingEmail: null,
          emailCodeHash: null,
        });
        // Every session ended, for good: one put back as it was opens nothing.
        expect(await findSessionUser(token, appDb)).toBeNull();
        await ownerDb.insert(sessions).values(before);
        expect(await findSessionUser(token, appDb)).toBeNull();
        // Used once.
        expect(await refusal(undo(member, link!.token, at(DAY)))).toEqual([
          "undo_expired",
          410,
        ]);
      });

      test("after its 7 days the link changes nothing", async () => {
        const member = await finished(
          "late_undoer",
          "late.undoer@old.example",
          LONG_AGO
        );
        await startEmailChange(
          member.id,
          "late.undoer@new.example",
          deps(T0, "111111"),
          appDb
        );
        const { undo: link } = await confirm(member, "111111");
        expect(await refusal(undo(member, link!.token, at(7 * DAY)))).toEqual([
          "undo_expired",
          410,
        ]);
        expect((await rowOf(member)).email).toBe("late.undoer@new.example");
      });

      test("a second change within the 7 days keeps the first link, which still leads back to the first address", async () => {
        const member = await finished(
          "twice_moved",
          "twice@first.example",
          LONG_AGO
        );
        await startEmailChange(
          member.id,
          "twice@second.example",
          deps(T0, "111111"),
          appDb
        );
        const first = await confirm(member, "111111");
        await startEmailChange(
          member.id,
          "twice@third.example",
          deps(at(MINUTE), "222222"),
          appDb
        );
        const second = await confirm(member, "222222", at(MINUTE));
        // The second address is told, without a link of its own.
        expect(second).toEqual({
          previousEmail: "twice@second.example",
          undo: null,
        });
        expect(await undo(member, first.undo!.token, at(DAY))).toEqual({
          replaced: "twice@third.example",
        });
        expect((await rowOf(member)).email).toBe("twice@first.example");
      });

      test("a writer who points the stored way back elsewhere makes the link worthless (N-04)", async () => {
        const member = await finished(
          "rerouted",
          "rerouted@old.example",
          LONG_AGO
        );
        await startEmailChange(
          member.id,
          "rerouted@new.example",
          deps(T0, "111111"),
          appDb
        );
        const { undo: link } = await confirm(member, "111111");
        // As the app's role, without the server's key.
        await appDb
          .update(users)
          .set({ emailUndoAddress: "writer@evil.example" })
          .where(eq(users.id, member.id));
        expect(await refusal(undo(member, link!.token, at(DAY)))).toEqual([
          "undo_expired",
          410,
        ]);
        expect((await rowOf(member)).email).toBe("rerouted@new.example");
      });

      test("a writer who changes the address loses its proof: no MAC holds for it (N-04)", async () => {
        const member = await finished("redirected", "redirected@example.com");
        await appDb
          .update(users)
          .set({ email: "writer@evil.example" })
          .where(eq(users.id, member.id));
        const settings = await accountSettings(member.id, at(30 * DAY), appDb);
        expect(settings).toMatchObject({
          email: null,
          emailProven: false,
          emailOnFile: true,
        });
        // Nor does one dated back to look old (R-H-08-V1).
        await appDb
          .update(users)
          .set({
            email: "redirected@example.com",
            emailVerifiedAt: at(-30 * DAY),
          })
          .where(eq(users.id, member.id));
        expect(
          (await accountSettings(member.id, at(DAY), appDb))?.emailProven
        ).toBe(false);
      });

      // The re-check round's T-02-1-V1: a writer who puts a look-alike of the
      // member's address on file mustn't have Bench offer it to the member to
      // confirm. The page is never sent an address Bench didn't prove.
      test("a look-alike a writer puts on file is never sent to the page, and so offered nowhere: only that an unproven address is there (T-02-1-V1)", async () => {
        const member = await finished("lookalike", "jane@company.example");
        expect(await accountSettings(member.id, at(DAY), appDb)).toMatchObject({
          email: "jane@company.example",
          emailProven: true,
          emailOnFile: false,
          emailOnFileMasked: null,
        });
        // As the app's role, without the server's key: a look-alike, and one
        // letter for letter the same on screen (a Cyrillic o).
        for (const lookalike of [
          "jane@cornpany.example",
          "jane@c\u043empany.example",
        ]) {
          await appDb
            .update(users)
            .set({ email: lookalike })
            .where(eq(users.id, member.id));
          const settings = await accountSettings(member.id, at(DAY), appDb);
          expect(settings).toEqual({
            benchHandle: "lookalike",
            name: "The lookalike",
            email: null,
            emailProven: false,
            emailOnFile: true,
            // Since 2026-11-30 (the user's decision: the member confirms the
            // address on file with a code sent to it) it is sent partly
            // hidden, never whole.
            emailOnFileMasked: "j•••@c•••.example",
            emailNewUntil: null,
            pendingEmail: null,
            codeExpiresAt: null,
            resendAt: null,
          });
          expect(JSON.stringify(settings)).not.toContain("jane");
        }
        // A phase-1 address, never proven: the same, nothing of it sent.
        const veteran = await addMember("lookalike_veteran", {
          email: "veteran.lookalike@example.com",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "lookalike_veteran",
        });
        const old = await accountSettings(veteran.id, at(DAY), appDb);
        expect(old).toMatchObject({
          email: null,
          emailProven: false,
          emailOnFile: true,
          emailOnFileMasked: "v•••@e•••.com",
        });
        expect(JSON.stringify(old)).not.toContain("veteran.lookalike");
        // Without any address on file, there is none to confirm either.
        await appDb
          .update(users)
          .set({ email: null })
          .where(eq(users.id, member.id));
        expect(await accountSettings(member.id, at(DAY), appDb)).toMatchObject({
          email: null,
          emailProven: false,
          emailOnFile: false,
          emailOnFileMasked: null,
        });
      });

      test("a waiting address a writer plants without Bench's MAC is no waiting address: not shown, its code times not either, and nothing to send a new code to (T-02-1-V1)", async () => {
        const member = await finished("planted", "planted@example.com");
        const settled = await accountSettings(member.id, at(MINUTE), appDb);
        // As the app's role: a waiting address, a code's hash and times of
        // the writer's choosing, with no MAC, a made-up one, or the MAC of
        // another member, another address or another send time.
        await startEmailChange(
          member.id,
          "planted.real@example.com",
          deps(T0, "111111"),
          appDb
        );
        const real = await rowOf(member);
        expect(real.pendingEmailMac).toBe(
          pendingEmailMacOf(member.id, "planted.real@example.com", T0)
        );
        const other = await finished("planted_other");
        for (const pendingEmailMac of [
          null,
          "k1.made-up",
          pendingEmailMacOf(other.id, "writer@evil.example", T0),
          pendingEmailMacOf(member.id, "planted.real@example.com", T0),
          pendingEmailMacOf(member.id, "writer@evil.example", at(SECOND)),
        ]) {
          await appDb
            .update(users)
            .set({
              pendingEmail: "writer@evil.example",
              pendingEmailMac,
              emailCodeHash: someCodeHash("123456"),
              emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
              emailCodeSentAt: T0,
            })
            .where(eq(users.id, member.id));
          const settings = await accountSettings(member.id, at(MINUTE), appDb);
          expect(settings).toEqual(settled);
          expect(JSON.stringify(settings)).not.toContain("evil");
        }
        // Bench's own, as it wrote it: shown, with its times.
        await appDb
          .update(users)
          .set({
            pendingEmail: real.pendingEmail,
            pendingEmailMac: real.pendingEmailMac,
            emailCodeHash: real.emailCodeHash,
          })
          .where(eq(users.id, member.id));
        expect(
          await accountSettings(member.id, at(MINUTE), appDb)
        ).toMatchObject({
          pendingEmail: "planted.real@example.com",
          codeExpiresAt: unix(at(EMAIL_CODE_TTL_MS)),
          resendAt: unix(at(MINUTE)),
        });
        // Its send time moved, by a writer, makes it none again.
        await appDb
          .update(users)
          .set({ emailCodeSentAt: at(SECOND) })
          .where(eq(users.id, member.id));
        expect(
          (await accountSettings(member.id, at(MINUTE), appDb))?.pendingEmail
        ).toBeNull();
      });

      test("a writer who points the waiting address elsewhere after its code went out gets nothing proven: the code is the address's (02-1, F-N-04-V1)", async () => {
        const member = await finished("swapped", "swapped@old.example");
        await startEmailChange(
          member.id,
          "swapped@new.example",
          deps(at(MINUTE), "111111"),
          appDb
        );
        const mailed = await rowOf(member);
        // As the app's role, without the server's key: the member types the
        // code mailed to the address their passkey approved, after a writer
        // put another address, or the same one written otherwise, in its place.
        for (const address of ["writer@evil.example", "Swapped@New.Example"]) {
          await appDb
            .update(users)
            .set({ pendingEmail: address })
            .where(eq(users.id, member.id));
          expect(
            await refusal(confirm(member, "111111", at(2 * MINUTE)))
          ).toEqual(["wrong_code", 400]);
        }
        expect(await rowOf(member)).toMatchObject({
          email: "swapped@old.example",
          emailMac: mailed.emailMac,
          emailUndoAddress: null,
        });
        // An earlier code's hash of the member's, written back with another
        // address, a new expiry and no wrong tries: nothing either.
        await appDb
          .update(users)
          .set({
            pendingEmail: "writer@evil.example",
            emailCodeHash: mailed.emailCodeHash,
            emailCodeExpiresAt: at(DAY + EMAIL_CODE_TTL_MS),
            emailCodeSentAt: at(DAY),
            emailCodeAttempts: 0,
          })
          .where(eq(users.id, member.id));
        expect(await refusal(confirm(member, "111111", at(DAY)))).toEqual([
          "wrong_code",
          400,
        ]);
        expect((await rowOf(member)).email).toBe("swapped@old.example");
        // Put back as it was mailed, the code confirms the address it went to.
        await appDb
          .update(users)
          .set({ pendingEmail: "swapped@new.example" })
          .where(eq(users.id, member.id));
        await confirm(member, "111111", at(DAY));
        expect(await accountSettings(member.id, at(DAY), appDb)).toMatchObject({
          email: "swapped@new.example",
          emailProven: true,
        });
      });

      test("an earlier proof written back proves nothing: each confirmation moves the address's epoch on, and the MAC covers it (F-R-H-08-V2)", async () => {
        const member = await finished("replayed", "replayed@old.example");
        const earlier = await rowOf(member);
        await startEmailChange(
          member.id,
          "replayed@new.example",
          deps(at(MINUTE), "111111"),
          appDb
        );
        await confirm(member, "111111", at(2 * MINUTE));
        // As the app's role: the earlier address, its time and its MAC.
        await appDb
          .update(users)
          .set({
            email: earlier.email,
            emailVerifiedAt: earlier.emailVerifiedAt,
            emailMac: earlier.emailMac,
          })
          .where(eq(users.id, member.id));
        expect(
          await accountSettings(member.id, at(30 * DAY), appDb)
        ).toMatchObject({ email: null, emailProven: false, emailOnFile: true });
        // Nor with the epoch it had then: the database moves it only on, one
        // at a time, for the app's role too (migration 0019).
        expect(earlier.emailEpoch).toBe(1);
        expect((await rowOf(member)).emailEpoch).toBe(2);
        const putBack = await appDb
          .update(users)
          .set({ emailEpoch: earlier.emailEpoch })
          .where(eq(users.id, member.id))
          .then(
            () => null,
            (error: { code?: string; cause?: { code?: string } }) =>
              error.cause?.code ?? error.code
          );
        expect(putBack).toBe("23001");
        expect((await rowOf(member)).emailEpoch).toBe(2);
        expect(
          (await accountSettings(member.id, at(30 * DAY), appDb))?.emailProven
        ).toBe(false);
      });

      test("an address Bench never proved is told of a change all the same, without a link: the undo would make it proven (F-R-H-08-V1, 02-5)", async () => {
        const veteran = await addMember("unproven_mover", {
          email: "unproven.mover@old.example",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "unproven_mover",
          name: "Unproven Mover",
        });
        await startEmailChange(
          veteran.id,
          "unproven.mover@new.example",
          deps(T0, "111111"),
          appDb
        );
        expect(await confirm(veteran, "111111")).toEqual({
          previousEmail: "unproven.mover@old.example",
          undo: null,
        });
        expect(await rowOf(veteran)).toMatchObject({
          email: "unproven.mover@new.example",
          emailUndoAddress: null,
          emailUndoHash: null,
          emailUndoUntil: null,
        });
      });

      // The re-check round's T-F-R-H-08-V1: whoever redirected the address
      // holds the mailbox the member's correction replaces. An address
      // proven less than 7 days ago gets the notice without a link, so the
      // correction stands.
      test("a member's correction of a redirect, away from an address proven minutes ago, mails that address no link: the correction stands (T-F-R-H-08-V1)", async () => {
        // A member of phase 1: their address on file was never proven.
        const veteran = await addMember("redirect_victim", {
          email: "victim@home.example",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "redirect_victim",
          name: "Redirect Victim",
        });
        // The redirect: one tap of the member's passkey for an address of
        // someone else's (malware in the page), proven at T0. The address
        // on file is told, without a link: Bench never proved it.
        await startEmailChange(
          veteran.id,
          "taker@evil.example",
          deps(T0, "111111"),
          appDb
        );
        expect(await confirm(veteran, "111111", T0)).toEqual({
          previousEmail: "victim@home.example",
          undo: null,
        });
        // The member, told, changes it back minutes later.
        const told: Array<{ to: string; undo: EmailUndo | null }> = [];
        await startEmailChange(
          veteran.id,
          "victim@home.example",
          deps(at(5 * MINUTE), "222222"),
          appDb
        );
        expect(
          await confirmChange(
            veteran.id,
            "222222",
            {
              now: () => at(6 * MINUTE),
              tellReplaced: async (to, undo) => {
                told.push({ to, undo });
                return true;
              },
            },
            appDb
          )
        ).toEqual({ previousEmail: "taker@evil.example", undo: null });
        // The taker's mailbox is told, with no link, and none is stored.
        expect(told).toEqual([{ to: "taker@evil.example", undo: null }]);
        expect(await rowOf(veteran)).toMatchObject({
          email: "victim@home.example",
          emailVerifiedAt: at(6 * MINUTE),
          emailUndoAddress: null,
          emailUndoHash: null,
          emailUndoUntil: null,
        });
        // So no link undoes the correction.
        expect(
          await refusal(undo(veteran, "A".repeat(43), at(7 * MINUTE)))
        ).toEqual(["undo_expired", 410]);
        expect((await rowOf(veteran)).email).toBe("victim@home.example");
      });

      test("an address proven less than 7 days ago gets no link, one proven 7 days ago or more does; an undo proves its address anew, so the next change gets none (T-F-R-H-08-V1)", async () => {
        const member = await finished("fresh_link", "fresh@old.example", T0);
        // Six days and a bit after it was proven: still new, so no link.
        const sixDays = at(6 * DAY);
        await startEmailChange(
          member.id,
          "fresh@new.example",
          deps(sixDays, "111111"),
          appDb
        );
        expect(await confirm(member, "111111", sixDays)).toEqual({
          previousEmail: "fresh@old.example",
          undo: null,
        });
        // Seven days after its own proof, fresh@new.example is established:
        // the change away from it carries the link.
        const sevenDays = at(13 * DAY);
        await startEmailChange(
          member.id,
          "fresh@third.example",
          deps(sevenDays, "222222"),
          appDb
        );
        const { undo: link } = await confirm(member, "222222", sevenDays);
        expect(link).toEqual({
          member: member.id,
          token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
          until: at(20 * DAY),
        });
        // Whoever holds that mailbox undoes: the address is proven anew, now.
        const undoneAt = at(14 * DAY);
        await undo(member, link!.token, undoneAt);
        expect(await rowOf(member)).toMatchObject({
          email: "fresh@new.example",
          emailVerifiedAt: undoneAt,
        });
        // The member's next change, within 7 days of that, gives the mailbox
        // that undid it no second link.
        await startEmailChange(
          member.id,
          "fresh@fourth.example",
          deps(at(14 * DAY + MINUTE), "333333"),
          appDb
        );
        expect(await confirm(member, "333333", at(14 * DAY + MINUTE))).toEqual({
          previousEmail: "fresh@new.example",
          undo: null,
        });
        expect((await rowOf(member)).emailUndoHash).toBeNull();
      });

      test("an undo tells the address it replaced, proven or not: one whose proof a writer broke too (02-5)", async () => {
        const member = await finished(
          "unproof",
          "unproof@old.example",
          LONG_AGO
        );
        await startEmailChange(
          member.id,
          "unproof@new.example",
          deps(T0, "111111"),
          appDb
        );
        const { undo: link } = await confirm(member, "111111");
        // As the app's role: the new address's proof gone.
        await appDb
          .update(users)
          .set({ emailMac: null })
          .where(eq(users.id, member.id));
        expect(await undo(member, link!.token, at(DAY))).toEqual({
          replaced: "unproof@new.example",
        });
        expect((await rowOf(member)).email).toBe("unproof@old.example");
      });

      test("an address that is another member's by now isn't given back", async () => {
        const member = await finished("loser", "lost@example.com", LONG_AGO);
        await startEmailChange(
          member.id,
          "loser@new.example",
          deps(T0, "111111"),
          appDb
        );
        const { undo: link } = await confirm(member, "111111");
        const taker = await finished("finder", "finder@example.com");
        await startEmailChange(
          taker.id,
          "LOST@example.com",
          deps(T0, "222222"),
          appDb
        );
        await confirm(taker, "222222");
        expect(await refusal(undo(member, link!.token, at(DAY)))).toEqual([
          "email_taken",
          409,
        ]);
        expect((await rowOf(member)).email).toBe("loser@new.example");
      });

      test("an address confirmed less than 7 days ago says until when it is new", async () => {
        const member = await finished("newcomer", "newcomer@example.com");
        expect(
          (await accountSettings(member.id, at(DAY), appDb))?.emailNewUntil
        ).toBe(unix(at(7 * DAY)));
        expect(
          (await accountSettings(member.id, at(7 * DAY), appDb))?.emailNewUntil
        ).toBeNull();
      });
    });

    describe("cancelling a change", () => {
      const cancel = (member: { id: string }, now = T0, database = appDb) =>
        cancelEmailChange(member.id, { now: () => now }, database);

      test("drops the address and the code: nothing can be confirmed any more, and the member's address is theirs as before", async () => {
        const member = await changing("regretful", "111111");
        await refusal(
          confirmEmailChange(member.id, "999999", { now: () => T0 }, appDb)
        );
        const before = await rowOf(member);
        expect(before.emailCodeAttempts).toBe(1);
        expect(await cancel(member, at(20 * SECOND))).toBeUndefined();
        expect(await rowOf(member)).toEqual({
          ...before,
          pendingEmail: null,
          pendingEmailMac: null,
          emailCodeHash: null,
          emailCodeAttempts: 0,
          updatedAt: at(20 * SECOND),
        });
        // The two times of the dropped code stay: its minute goes on.
        expect(before).toMatchObject({
          emailCodeSentAt: T0,
          emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
          email: "regretful@example.com",
        });
        // The code that was mailed confirms nothing now.
        expect(
          await refusal(
            confirmEmailChange(
              member.id,
              "111111",
              { now: () => at(30 * SECOND) },
              appDb
            )
          )
        ).toEqual(["no_code", 409]);
        expect(
          await accountSettings(member.id, at(30 * SECOND), appDb)
        ).toEqual({
          benchHandle: "regretful",
          name: "The regretful",
          email: "regretful@example.com",
          // Proven by the sign-up's code at T0: new for 7 days (R-H-08-V1).
          emailProven: true,
          emailOnFile: false,
          emailOnFileMasked: null,
          emailNewUntil: unix(at(7 * DAY)),
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        });
      });

      test("with no change waiting, nothing is written at all", async () => {
        const settled = await finished("nothing_to_cancel");
        const cancelled = await changing("cancelled_twice");
        await cancel(cancelled);
        for (const member of [settled, cancelled]) {
          const before = await rowOf(member);
          statements.length = 0;
          expect(await cancel(member, at(MINUTE))).toBeUndefined();
          expect(writes(statements)).toEqual([]);
          expect(await rowOf(member)).toEqual(before);
        }
      });

      test("is no way around the minute: another code goes out a minute after the last one, as if nothing had been cancelled", async () => {
        const member = await changing("impatient", "111111");
        await cancel(member, at(10 * SECOND));
        const before = await rowOf(member);
        outbox.length = 0;
        const again = (ms: number) =>
          startEmailChange(
            member.id,
            "other.impatient@example.com",
            deps(at(ms), "222222"),
            appDb
          );
        for (const [ms, seconds] of [
          [10 * SECOND, 50],
          [59 * SECOND, 1],
          [EMAIL_CODE_RESEND_MS - 1, 1],
        ]) {
          statements.length = 0;
          expect(await refusal(again(ms))).toEqual([
            "code_just_sent",
            429,
            seconds,
          ]);
          expect(writes(statements)).toEqual([]);
        }
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);
        // Cancelling again changes nothing of that.
        await cancel(member, at(30 * SECOND));
        expect(await refusal(again(30 * SECOND))).toEqual([
          "code_just_sent",
          429,
          30,
        ]);

        await again(EMAIL_CODE_RESEND_MS);
        expect(outbox.map((mail) => mail.to)).toEqual([
          "other.impatient@example.com",
        ]);
        expect(await rowOf(member)).toMatchObject({
          pendingEmail: "other.impatient@example.com",
          emailCodeHash: emailCodeHash(
            member.id,
            "other.impatient@example.com",
            "222222"
          ),
          emailCodeSentAt: at(EMAIL_CODE_RESEND_MS),
        });
      });

      test("what a cancelled change left holds nobody up once its code would have run out", async () => {
        // A row as nothing here writes it: what a cancelled change left of a
        // code that was sent this moment and runs out in half a minute.
        const member = await addMember("long_cancelled", {
          benchHandle: "long_cancelled",
          name: "Long Cancelled",
          email: "long_cancelled@example.com",
          onboardedAt: T0,
          emailCodeExpiresAt: at(30 * SECOND),
          emailCodeSentAt: T0,
        });
        expect(
          await refusal(
            startEmailChange(
              member.id,
              "new.long_cancelled@example.com",
              deps(at(30 * SECOND - 1), "222222"),
              appDb
            )
          )
        ).toEqual(["code_just_sent", 429, 31]);
        await startEmailChange(
          member.id,
          "new.long_cancelled@example.com",
          deps(at(30 * SECOND), "222222"),
          appDb
        );
        expect((await rowOf(member)).emailCodeHash).toBe(
          emailCodeHash(member.id, "new.long_cancelled@example.com", "222222")
        );
      });

      test("a change whose code has expired is dropped too", async () => {
        const member = await changing("stale", "111111");
        const before = await rowOf(member);
        await cancel(member, at(EMAIL_CODE_TTL_MS + MINUTE));
        expect(await rowOf(member)).toEqual({
          ...before,
          pendingEmail: null,
          pendingEmailMac: null,
          emailCodeHash: null,
          updatedAt: at(EMAIL_CODE_TTL_MS + MINUTE),
        });
        // And half a code, as nothing here writes it: an address without a
        // hash, and a hash without an address.
        for (const [handle, half] of [
          ["half_address", { pendingEmail: "half@example.com" }],
          ["half_hash", { emailCodeHash: someCodeHash("111111") }],
        ] as const) {
          const halved = await addMember(handle, {
            name: "Half",
            onboardedAt: T0,
            emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
            emailCodeSentAt: T0,
            emailCodeAttempts: 3,
            ...half,
          });
          await cancel(halved, at(MINUTE));
          expect(await rowOf(halved)).toMatchObject({
            pendingEmail: null,
            emailCodeHash: null,
            emailCodeAttempts: 0,
            updatedAt: at(MINUTE),
          });
        }
      });

      test("a member who hasn't finished signing up is refused: the sign-up's code is not dropped here", async () => {
        const fresh = await addMember("cancel_fresh");
        const midway = await signingUp("cancel_midway", "111111");
        for (const member of [fresh, midway]) {
          const before = await rowOf(member);
          statements.length = 0;
          expect(await refusal(cancel(member))).toEqual(["not_set_up", 403]);
          expect(writes(statements)).toEqual([]);
          expect(await rowOf(member)).toEqual(before);
        }
        await confirmSignUp(midway.id, "111111", { now: () => T0 }, appDb);
        expect((await rowOf(midway)).onboardedAt).toEqual(T0);
      });

      test("a member the database doesn't have is nobody", async () => {
        for (const id of [NOBODY, "not-an-id", ""])
          expect(await refusal(cancel({ id }))).toEqual(["signed_out", 401]);
      });

      test("a cancel and the right code at once: one after the other, whichever goes first", async () => {
        for (let round = 0; round < 6; round++) {
          const member = await changing(`torn${round}`, "111111");
          const inFlight = await stepInFlight(member);
          const confirming = () =>
            confirmEmailChange(member.id, "111111", { now: () => T0 }, appDb);
          const cancelling = () => cancel(member, T0, secondDb);
          // Each sent first in turn, and both held up until both have arrived.
          const confirmFirst = round % 2 === 0;
          const first = confirmFirst ? confirming() : cancelling();
          await waiting(1);
          const second = confirmFirst ? cancelling() : confirming();
          await waiting(2);
          await inFlight.release();
          const [confirmed, cancelled] = await outcomes(
            confirmFirst ? [first, second] : [second, first]
          );
          expect(cancelled).toBe("ok");
          const row = await rowOf(member);
          if (confirmed === "ok") {
            // Confirmed first: the cancel found nothing left to drop.
            expect(row).toMatchObject({
              email: `new.${member.handle}@example.com`,
              emailCodeSentAt: null,
            });
          } else {
            // Cancelled first: the code confirms nothing.
            expect(confirmed).toBe("no_code");
            expect(row).toMatchObject({
              email: `${member.handle}@example.com`,
              emailCodeSentAt: T0,
            });
          }
          expect(row).toMatchObject({
            pendingEmail: null,
            emailCodeHash: null,
          });
        }
      });
    });

    describe("the sign-up and a change of address keep out of each other's way", () => {
      test("a sign-up's code can't be confirmed, replaced, dropped or seen through the settings", async () => {
        const member = await signingUp("apart_signing_up", "111111");
        const before = await rowOf(member);
        expect(before).toMatchObject({
          onboardedAt: null,
          pendingEmail: "apart_signing_up@example.com",
          emailCodeHash: emailCodeHash(
            member.id,
            "apart_signing_up@example.com",
            "111111"
          ),
        });
        outbox.length = 0;
        statements.length = 0;
        const clock = { now: () => at(MINUTE) };
        for (const call of [
          // The sign-up's own right code, and a wrong one.
          () => confirmEmailChange(member.id, "111111", clock, appDb),
          () => confirmEmailChange(member.id, "999999", clock, appDb),
          () =>
            startEmailChange(
              member.id,
              "elsewhere@example.com",
              deps(at(5 * MINUTE), "222222"),
              appDb
            ),
          () => cancelEmailChange(member.id, clock, appDb),
          () => changeDisplayName(member.id, "Through The Back", clock, appDb),
          () => accountSettings(member.id, at(MINUTE), appDb),
        ])
          expect(await refusal(call())).toEqual(["not_set_up", 403]);
        // Not counted as a guess, not replaced, not dropped, nothing mailed.
        expect(writes(statements)).toEqual([]);
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);
        // And the sign-up finishes with its code, as if nothing had been tried.
        await confirmSignUp(member.id, "111111", clock, appDb);
        expect(await rowOf(member)).toMatchObject({
          email: "apart_signing_up@example.com",
          onboardedAt: at(MINUTE),
        });
      });

      test("a change's code can't be confirmed or replaced through the sign-up, and the sign-up's pages see none", async () => {
        const member = await changing("apart_changing", "111111");
        const before = await rowOf(member);
        outbox.length = 0;
        statements.length = 0;
        const signUpRefusal = async (call: Promise<unknown>) => {
          const error = await call.then(
            () => null,
            (thrown: unknown) => thrown
          );
          expect(error).toBeInstanceOf(OnboardingError);
          return (error as OnboardingError).code;
        };
        // The change's own right code, and a wrong one.
        for (const code of ["111111", "999999"])
          expect(
            await signUpRefusal(
              confirmSignUp(member.id, code, { now: () => at(MINUTE) }, appDb)
            )
          ).toBe("already_set_up");
        expect(
          await signUpRefusal(
            startSignUp(
              member.id,
              {
                benchHandle: "apart_changing",
                name: "Through The Front",
                email: "elsewhere@example.com",
              },
              deps(at(5 * MINUTE), "222222"),
              appDb
            )
          )
        ).toBe("already_set_up");
        expect(writes(statements)).toEqual([]);
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);
        // The sign-up's pages are told of no code: the member has finished.
        expect(await onboardingState(member.id, T0, appDb)).toMatchObject({
          onboarded: true,
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        });
        // And the change goes on with its code.
        expect(
          await confirmEmailChange(
            member.id,
            "111111",
            { now: () => T0 },
            appDb
          )
        ).toMatchObject({ previousEmail: "apart_changing@example.com" });
      });

      test("a sign-up's mail that fails after the member finished and asked for a new address takes nothing of the change back", async () => {
        const member = await addMember("apart_overlapping");
        await acceptTerms(member.id, TERMS_VERSION, appDb);
        // While the sign-up's mail is on its way and failing, the member
        // finishes elsewhere and asks for a new address, whose code happens
        // to be the same six digits.
        const meanwhile = async () => {
          await confirmSignUp(member.id, "111111", { now: () => T0 }, secondDb);
          await startEmailChange(
            member.id,
            "new.apart_overlapping@example.com",
            deps(T0, "111111"),
            secondDb
          );
          return false;
        };
        const error = await startSignUp(
          member.id,
          {
            benchHandle: "apart_overlapping",
            name: "Apart Overlapping",
            email: "apart_overlapping@example.com",
          },
          deps(T0, "111111", meanwhile),
          appDb
        ).then(
          () => null,
          (thrown: unknown) => thrown
        );
        expect(error).toBeInstanceOf(OnboardingError);
        expect((error as OnboardingError).code).toBe("mail_unavailable");
        expect(await rowOf(member)).toMatchObject({
          email: "apart_overlapping@example.com",
          onboardedAt: T0,
          pendingEmail: "new.apart_overlapping@example.com",
          emailCodeHash: emailCodeHash(
            member.id,
            "new.apart_overlapping@example.com",
            "111111"
          ),
          emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
        });
      });

      test("a change that is asked for while the sign-up's last step is on its way waits for it, and then goes through", async () => {
        const member = await signingUp("apart_waiting", "111111");
        const inFlight = await stepInFlight(member);
        const finishing = confirmSignUp(
          member.id,
          "111111",
          { now: () => T0 },
          appDb
        );
        await waiting(1);
        const asking = startEmailChange(
          member.id,
          "new.apart_waiting@example.com",
          deps(T0, "222222"),
          secondDb
        );
        await waiting(2);
        await inFlight.release();
        const ended = await outcomes([finishing, asking]);
        // In the order they arrived, or the other way round: never mixed.
        const row = await rowOf(member);
        expect(row).toMatchObject({
          email: "apart_waiting@example.com",
          onboardedAt: T0,
        });
        if (ended[1] === "ok") {
          expect(ended).toEqual(["ok", "ok"]);
          expect(row).toMatchObject({
            pendingEmail: "new.apart_waiting@example.com",
            emailCodeHash: emailCodeHash(
              member.id,
              "new.apart_waiting@example.com",
              "222222"
            ),
          });
        } else {
          expect(ended).toEqual(["ok", "not_set_up"]);
          expect(row).toMatchObject({
            pendingEmail: null,
            emailCodeHash: null,
          });
        }
      });
    });

    describe("what the module sends to the database", () => {
      /** A member's id as a statement names it: any will do, the text is what counts. */
      const id = NOBODY;
      const whereSetUp = and(eq(users.id, id), isNotNull(users.onboardedAt));
      /** The module's statements that write, each built here as it should read. */
      const expected = () => ({
        name: ownerDb
          .update(users)
          .set({ name: "A Name", updatedAt: T0 })
          .where(whereSetUp)
          .toSQL().sql,
        code: ownerDb
          .update(users)
          .set({
            pendingEmail: "member@example.com",
            pendingEmailMac: "waiting-mac",
            emailCodeHash: "code-hash",
            emailCodeExpiresAt: T0,
            emailCodeSentAt: T0,
            emailCodeAttempts: 0,
            updatedAt: T0,
          })
          .where(whereSetUp)
          .toSQL().sql,
        wrongGuess: ownerDb
          .update(users)
          .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
          .where(whereSetUp)
          .toSQL().sql,
        // With the address's MAC and epoch, and, where it replaces a proven
        // one, the undo link's address, hash and deadline (R-H-08-V1).
        confirmation: ownerDb
          .update(users)
          .set({
            email: "member@example.com",
            emailVerifiedAt: T0,
            emailMac: "mac",
            emailEpoch: 1,
            emailUndoAddress: "old@example.com",
            emailUndoHash: "hash",
            emailUndoUntil: T0,
            pendingEmail: null,
            pendingEmailMac: null,
            emailCodeHash: null,
            emailCodeExpiresAt: null,
            emailCodeSentAt: null,
            emailCodeAttempts: 0,
            updatedAt: T0,
          })
          .where(whereSetUp)
          .returning({ id: users.id })
          .toSQL().sql,
        noCode: ownerDb
          .update(users)
          .set({
            pendingEmail: null,
            pendingEmailMac: null,
            emailCodeHash: null,
            emailCodeExpiresAt: null,
            emailCodeSentAt: null,
            emailCodeAttempts: 0,
            updatedAt: T0,
          })
          .where(whereSetUp)
          .toSQL().sql,
        cancel: ownerDb
          .update(users)
          .set({
            pendingEmail: null,
            pendingEmailMac: null,
            emailCodeHash: null,
            emailCodeAttempts: 0,
            updatedAt: T0,
          })
          .where(whereSetUp)
          .toSQL().sql,
        takenBack: ownerDb
          .update(users)
          .set({
            pendingEmail: null,
            pendingEmailMac: null,
            emailCodeHash: null,
            emailCodeExpiresAt: null,
            emailCodeSentAt: null,
            emailCodeAttempts: 0,
            updatedAt: T0,
          })
          .where(
            and(
              whereSetUp,
              or(
                eq(users.emailCodeHash, "the hash"),
                and(isNull(users.emailCodeHash), eq(users.emailCodeSentAt, T0))
              )
            )
          )
          .toSQL().sql,
      });

      test("every statement that writes names a member who has finished signing up, and writes the columns of its step alone", async () => {
        // Proven long ago: its change carries the undo link (T-F-R-H-08-V1).
        const member = await finished("by_the_book", undefined, LONG_AGO);
        const clock = { now: () => T0 };
        statements.length = 0;
        await changeDisplayName(member.id, "By The Book", clock, appDb);
        await startEmailChange(
          member.id,
          "new.by_the_book@example.com",
          deps(T0, "111111"),
          appDb
        );
        await refusal(confirmEmailChange(member.id, "999999", clock, appDb));
        await cancelEmailChange(member.id, clock, appDb);
        await refusal(
          startEmailChange(
            member.id,
            "new.by_the_book@example.com",
            deps(at(MINUTE), "222222", async () => false),
            appDb
          )
        );
        await startEmailChange(
          member.id,
          "new.by_the_book@example.com",
          deps(at(MINUTE), "333333"),
          appDb
        );
        await confirmEmailChange(member.id, "333333", clock, appDb);
        const sent = expected();
        expect(writes(statements)).toEqual([
          sent.name,
          sent.code,
          sent.wrongGuess,
          sent.cancel,
          sent.code,
          sent.takenBack,
          sent.code,
          sent.confirmation,
        ]);
        for (const query of writes(statements)) {
          expect(query).toStartWith('update "users" set ');
          expect(query).toContain('"users"."onboarded_at" is not null');
          // Never the Bench handle, and never when the member signed up.
          expect(query).not.toContain("bench_handle");
          expect(query).not.toContain('"onboarded_at" =');
        }
        // The confirmation is the sign-up's, without the sign-up's own step:
        // the address, when it was confirmed, its MAC and epoch, the undo
        // link of the address it replaced, and no code.
        expect(sent.confirmation).toBe(
          'update "users" set "email" = $1, "email_verified_at" = $2, "email_mac" = $3, "email_epoch" = $4, "email_undo_address" = $5, "email_undo_hash" = $6, "email_undo_until" = $7, "pending_email" = $8, "pending_email_mac" = $9, "email_code_hash" = $10, "email_code_expires_at" = $11, "email_code_sent_at" = $12, "email_code_attempts" = $13, "updated_at" = $14 where ("users"."id" = $15 and "users"."onboarded_at" is not null) returning "id"'
        );
        expect(sent.wrongGuess).toBe(
          'update "users" set "email_code_attempts" = "users"."email_code_attempts" + 1 where ("users"."id" = $1 and "users"."onboarded_at" is not null)'
        );
      });

      test("an address that is taken ends the change with the same `where`", async () => {
        await finished("ended_holder", "held.ended@example.com");
        const member = await changing(
          "ended",
          "222222",
          "held.ended@example.com",
          T0,
          LONG_AGO
        );
        statements.length = 0;
        await refusal(
          confirmEmailChange(member.id, "222222", { now: () => T0 }, appDb)
        );
        const sent = expected();
        expect(writes(statements)).toEqual([sent.confirmation, sent.noCode]);
      });

      test("no statement reads or writes a wallet, none takes a member's whole row, and each names its one member by their id", async () => {
        const member = await finished("walletless");
        const clock = { now: () => T0 };
        statements.length = 0;
        await accountSettings(member.id, T0, appDb);
        await changeDisplayName(member.id, "Walletless", clock, appDb);
        await startEmailChange(
          member.id,
          "new.walletless@example.com",
          deps(T0, "111111"),
          appDb
        );
        await refusal(confirmEmailChange(member.id, "999999", clock, appDb));
        await cancelEmailChange(member.id, clock, appDb);
        await startEmailChange(
          member.id,
          "new.walletless@example.com",
          deps(at(MINUTE), "222222"),
          appDb
        );
        await confirmEmailChange(member.id, "222222", clock, appDb);
        await accountSettings(member.id, T0, appDb);
        expect(statements.length).toBeGreaterThan(12);
        for (const { query, params } of statements) {
          expect(query).not.toContain("wallet");
          expect(query).not.toContain("*");
          expect(query).not.toContain("x_user_id");
          expect(query).not.toContain("x_handle");
          expect(query).not.toContain("token_number");
          // Only the members' table, and of it one row: this member's.
          expect(query).toContain('"users"');
          expect(query).not.toContain("terms_acceptances");
          expect(query).toMatch(/where \(*"users"\."id" = \$[0-9]+/);
          expect(params).toContain(member.id);
        }
      });

      test("a write that fails for another reason is a failure, not an address that is taken", async () => {
        const member = await changing("misread", "111111");
        const before = await rowOf(member);
        // A trigger of this test's fails the statement that confirms this
        // member's new address.
        await owner
          .unsafe(
            `
        create function fail_misread() returns trigger language plpgsql as $$
        begin raise exception 'the test made this fail' using errcode = 'BT002'; end $$;
        create trigger users_fail_misread_confirm before update on users for each row
          when (old.x_handle = 'misread' and new.email is distinct from old.email)
          execute function fail_misread();`
          )
          .simple();
        try {
          const error = await confirmEmailChange(
            member.id,
            "111111",
            { now: () => T0 },
            appDb
          ).then(
            () => null,
            (thrown: unknown) => thrown
          );
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(SettingsError);
          expect((error as Error).message).toBe(
            "account settings: the database failed (BT002)"
          );
          // The code is still there: nothing was said about the address, and
          // nothing ended.
          expect(await rowOf(member)).toEqual(before);
        } finally {
          await owner
            .unsafe(
              `
          drop trigger users_fail_misread_confirm on users;
          drop function fail_misread();`
            )
            .simple();
        }
        // Without the trigger the same code goes through.
        await confirmEmailChange(member.id, "111111", { now: () => T0 }, appDb);
        expect((await rowOf(member)).email).toBe("new.misread@example.com");
      });

      test("what fails in the database is passed on without the database's words", async () => {
        const member = await finished("unlucky");
        const before = await rowOf(member);
        const other = await finished("unlucky_clear");
        // Two triggers of this test's. One fails the statement that stores a
        // code for a certain address, and the one that saves a certain name:
        // their parameters are the address, the code's hash and the name.
        // One fails the statement that takes a certain member's code back:
        // its parameters are the member's id and the code's hash.
        await owner
          .unsafe(
            `
        create function fail_for_test() returns trigger language plpgsql as $$
        begin raise exception 'the test made this fail for % of % called %', new.pending_email, new.id, new.name
          using errcode = 'BT001'; end $$;
        create trigger users_fail_for_test before update on users for each row
          when (new.pending_email = 'new.unlucky@example.com' or new.name = 'The Unlucky One')
          execute function fail_for_test();
        create trigger users_fail_for_test_clear before update on users for each row
          when (old.x_handle = 'unlucky_clear' and old.pending_email is not null and new.pending_email is null)
          execute function fail_for_test();`
          )
          .simple();
        const failed = async (call: Promise<unknown>) => {
          const error = await call.then(
            () => null,
            (thrown: unknown) => thrown
          );
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(SettingsError);
          const failure = error as Error;
          expect(failure.message).toBe(
            "account settings: the database failed (BT001)"
          );
          expect(failure.cause).toBeUndefined();
          return `${String(failure)} ${failure.stack} ${JSON.stringify(failure)} ${Object.keys(failure).join(" ")}`;
        };
        try {
          outbox.length = 0;
          const said = await failed(
            startEmailChange(
              member.id,
              "new.unlucky@example.com",
              deps(T0, "111111"),
              appDb
            )
          );
          const saidOfName = await failed(
            changeDisplayName(
              member.id,
              "The Unlucky One",
              { now: () => T0 },
              appDb
            )
          );
          for (const secret of [
            "new.unlucky@example.com",
            "unlucky@example.com",
            "The Unlucky One",
            emailCodeHash(member.id, "new.unlucky@example.com", "111111"),
            member.id,
            "pending_email",
          ]) {
            expect(said).not.toContain(secret);
            expect(saidOfName).not.toContain(secret);
          }
          expect(await rowOf(member)).toEqual(before);
          expect(outbox).toEqual([]);

          // The code that can't be taken back after its mail didn't go out.
          const saidOfClearing = await failed(
            startEmailChange(
              other.id,
              "new.unlucky_clear@example.com",
              deps(T0, "222222", async () => false),
              appDb
            )
          );
          for (const secret of [
            "unlucky_clear@example.com",
            emailCodeHash(other.id, "new.unlucky_clear@example.com", "222222"),
            other.id,
            "pending_email",
          ])
            expect(saidOfClearing).not.toContain(secret);
        } finally {
          await owner
            .unsafe(
              `
          drop trigger users_fail_for_test on users;
          drop trigger users_fail_for_test_clear on users;
          drop function fail_for_test();`
            )
            .simple();
        }

        // A database that can't be reached at all: the same, for every function.
        const gone = postgres(databaseUrl, { max: 1, onnotice: () => {} });
        const goneDb = drizzle(gone);
        await gone`select 1`;
        await gone.end();
        const clock = { now: () => T0 };
        const calls: Array<() => Promise<unknown>> = [
          () => accountSettings(member.id, T0, goneDb),
          () => changeDisplayName(member.id, "Unlucky", clock, goneDb),
          () =>
            startEmailChange(member.id, "gone@example.com", deps(T0), goneDb),
          () => confirmEmailChange(member.id, "111111", clock, goneDb),
          () => cancelEmailChange(member.id, clock, goneDb),
        ];
        for (const call of calls) {
          const thrown = await call().then(
            () => null,
            (reason: unknown) => reason
          );
          expect(thrown).toBeInstanceOf(Error);
          expect(thrown).not.toBeInstanceOf(SettingsError);
          expect((thrown as Error).message).toBe(
            "account settings: the database failed (CONNECTION_ENDED)"
          );
          expect((thrown as Error).cause).toBeUndefined();
        }
      });
    });

    describe("a member's settings, as their page reads them", () => {
      test("stage by stage, from the sign-up to a new confirmed address", async () => {
        const member = await finished("stages", "Stages@Old.Example");
        const settled = {
          benchHandle: "stages",
          name: "The stages",
          email: "Stages@Old.Example",
          emailProven: true,
          emailOnFile: false,
          emailOnFileMasked: null,
          emailNewUntil: unix(at(7 * DAY)) as number | null,
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        };
        // Straight after the sign-up: nothing waits.
        expect(await accountSettings(member.id, T0, appDb)).toEqual(settled);

        // A new name.
        await changeDisplayName(
          member.id,
          "Stages B",
          { now: () => T0 },
          appDb
        );
        const renamed = { ...settled, name: "Stages B" };
        expect(await accountSettings(member.id, T0, appDb)).toEqual(renamed);

        // A new address asked for, and its code on its way.
        const asked = at(5 * MINUTE);
        await startEmailChange(
          member.id,
          "Stages@New.Example",
          deps(asked, "111111"),
          appDb
        );
        const waitingFor = {
          ...renamed,
          pendingEmail: "Stages@New.Example",
          codeExpiresAt: unix(asked) + 600,
          resendAt: unix(asked) + 60,
        };
        // The same until the code expires, also once another may be asked
        // for, and whatever is guessed meanwhile.
        await refusal(
          confirmEmailChange(member.id, "999999", { now: () => asked }, appDb)
        );
        for (const ms of [
          0,
          30 * SECOND,
          EMAIL_CODE_RESEND_MS,
          EMAIL_CODE_TTL_MS - 1,
        ])
          expect(
            await accountSettings(member.id, at(5 * MINUTE + ms), appDb)
          ).toEqual(waitingFor);

        // An expired code is no code: the confirmed address is all there is.
        for (const ms of [EMAIL_CODE_TTL_MS, EMAIL_CODE_TTL_MS + MINUTE])
          expect(
            await accountSettings(member.id, at(5 * MINUTE + ms), appDb)
          ).toEqual(renamed);

        // A new code for another address, cancelled: nothing waits.
        const later = at(30 * MINUTE);
        await startEmailChange(
          member.id,
          "stages@other.example",
          deps(later, "222222"),
          appDb
        );
        expect(await accountSettings(member.id, later, appDb)).toEqual({
          ...renamed,
          pendingEmail: "stages@other.example",
          codeExpiresAt: unix(later) + 600,
          resendAt: unix(later) + 60,
        });
        await cancelEmailChange(member.id, { now: () => later }, appDb);
        expect(await accountSettings(member.id, later, appDb)).toEqual(renamed);

        // And one that is confirmed: the new address is the member's.
        const last = at(45 * MINUTE);
        await startEmailChange(
          member.id,
          "Stages@New.Example",
          deps(last, "333333"),
          appDb
        );
        await confirmEmailChange(
          member.id,
          "333333",
          { now: () => last },
          appDb
        );
        expect(await accountSettings(member.id, last, appDb)).toEqual({
          ...renamed,
          email: "Stages@New.Example",
          // Proven now, and new for its 7 days.
          emailNewUntil: unix(last) + 7 * 24 * 60 * 60,
        });
      });

      test("times are whole seconds, rounded to the safe side: the code's end down, the next code's start up", async () => {
        const member = await finished("fractions");
        await startEmailChange(
          member.id,
          "new.fractions@example.com",
          deps(at(400), "111111"),
          appDb
        );
        const settings = await accountSettings(member.id, at(400), appDb);
        // Sent at 12:00:00.4: it expires at 12:10:00.4, and another may be
        // asked for at 12:01:00.4.
        expect(settings?.codeExpiresAt).toBe(unix(T0) + 600);
        expect(settings?.resendAt).toBe(unix(T0) + 61);
      });

      test("a code is waiting only while every part of it is there, Bench's mark on its address included (T-02-1-V1)", async () => {
        const whole = {
          benchHandle: null,
          name: "Parts",
          onboardedAt: T0,
          pendingEmail: "parts@example.com",
          emailCodeHash: someCodeHash("111111"),
          emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
          emailCodeSentAt: T0,
        };
        const none = {
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        };
        for (const [handle, columns] of [
          ["parts_no_address", { ...whole, pendingEmail: null }],
          ["parts_no_hash", { ...whole, emailCodeHash: null }],
          ["parts_no_expiry", { ...whole, emailCodeExpiresAt: null }],
          // What a cancelled change leaves: the two times.
          [
            "parts_cancelled",
            { ...whole, pendingEmail: null, emailCodeHash: null },
          ],
          // Every part but Bench's mark on the address: a writer's.
          ["parts_no_mark", whole],
          // A code without the time it was sent: Bench's mark covers that
          // time, and Bench writes it with every code.
          ["parts_unsent", { ...whole, emailCodeSentAt: null }],
        ] as const) {
          const member = await addMember(handle, columns);
          if (handle === "parts_unsent")
            await ownerDb
              .update(users)
              .set({
                pendingEmailMac: pendingEmailMacOf(
                  member.id,
                  "parts@example.com",
                  T0
                ),
              })
              .where(eq(users.id, member.id));
          expect(await accountSettings(member.id, T0, appDb)).toMatchObject(
            none
          );
        }
        // Whole, with the mark Bench writes with its code.
        const member = await addMember("parts_whole", whole);
        await ownerDb
          .update(users)
          .set({
            pendingEmailMac: pendingEmailMacOf(
              member.id,
              "parts@example.com",
              T0
            ),
          })
          .where(eq(users.id, member.id));
        expect(await accountSettings(member.id, T0, appDb)).toMatchObject({
          pendingEmail: "parts@example.com",
          codeExpiresAt: unix(T0) + 600,
          resendAt: unix(T0) + 60,
        });
      });

      test("the answer holds these fields and nothing else of the member's row", async () => {
        const member = await changing("private", "111111");
        const settings = await accountSettings(member.id, T0, appDb);
        expect(Object.keys(settings!).sort()).toEqual([
          "benchHandle",
          "codeExpiresAt",
          "email",
          "emailNewUntil",
          "emailOnFile",
          "emailOnFileMasked",
          "emailProven",
          "name",
          "pendingEmail",
          "resendAt",
        ]);
        const sent = JSON.stringify(settings);
        const [row] = await ownerDb
          .select({ mac: users.emailMac, waiting: users.pendingEmailMac })
          .from(users)
          .where(eq(users.id, member.id));
        for (const secret of [
          member.id,
          emailCodeHash(member.id, "new.private@example.com", "111111"),
          // Whether the address is proven, never its MAC; nor the waiting
          // address's.
          row.mac!,
          row.waiting!,
          "sealed-wallet",
          "lookup-hash",
          "x_private",
          "on X",
        ])
          expect(sent).not.toContain(secret);
      });

      test("a member who hasn't finished signing up has no settings yet: neither their saved name nor the sign-up's code is shown", async () => {
        const fresh = await addMember("unset_fresh");
        const midway = await signingUp("unset_midway");
        for (const member of [fresh, midway]) {
          expect(await refusal(accountSettings(member.id, T0, appDb))).toEqual([
            "not_set_up",
            403,
          ]);
          // The sentence the routes say it with (account-settings-handlers.ts).
          expect(await sentence(accountSettings(member.id, T0, appDb))).toBe(
            "Finish signing up first"
          );
        }
      });

      test("nobody, for a member the database doesn't have or an id that is none", async () => {
        statements.length = 0;
        for (const id of ["not-an-id", "", "'; drop table users; --"])
          expect(await accountSettings(id, T0, appDb)).toBeNull();
        // Never asked of the database.
        expect(statements).toEqual([]);
        expect(await accountSettings(NOBODY, T0, appDb)).toBeNull();
      });
    });

    describe("the same refusal reads the same in the sign-up and in the settings", () => {
      test("a code just sent, a mail that didn't go out, no code, an expired one, too many tries, a wrong code, an address that is taken", async () => {
        await finished("worded_holder", "worded@example.com");
        const changer = await finished("worded_changer");
        const newcomer = await addMember("worded_newcomer");
        await acceptTerms(newcomer.id, TERMS_VERSION, appDb);
        const form = (email: string) => ({
          benchHandle: "worded_newcomer",
          name: "Worded Newcomer",
          email,
        });
        const said = async (call: Promise<unknown>) => {
          const error = (await call.then(
            () => null,
            (thrown: unknown) => thrown
          )) as SettingsError | OnboardingError;
          return [
            error.code,
            error.status,
            error.message,
            error.retryAfterSeconds,
          ];
        };
        /** One step of each, and what each was refused with. */
        const both = async (
          change: () => Promise<unknown>,
          signUp: () => Promise<unknown>,
          code: SettingsErrorCode
        ) => {
          const [here, there] = [await said(change()), await said(signUp())];
          expect(here).toEqual(there);
          expect(here[0]).toBe(code);
        };
        const now = (ms: number) => ({ now: () => at(ms) });
        const ask = (ms: number, code: string, send?: () => Promise<boolean>) =>
          startEmailChange(
            changer.id,
            "worded@example.com",
            deps(at(ms), code, send),
            appDb
          );
        const signUp = (
          ms: number,
          code: string,
          send?: () => Promise<boolean>
        ) =>
          startSignUp(
            newcomer.id,
            form("worded@example.com"),
            deps(at(ms), code, send),
            appDb
          );
        const confirmChange = (code: string, ms: number) =>
          confirmEmailChange(changer.id, code, now(ms), appDb);
        const confirmNew = (code: string, ms: number) =>
          confirmSignUp(newcomer.id, code, now(ms), appDb);

        await both(
          () => confirmChange("111111", 0),
          () => confirmNew("111111", 0),
          "no_code"
        );
        await both(
          () => ask(0, "111111", async () => false),
          () => signUp(0, "111111", async () => false),
          "mail_unavailable"
        );
        await ask(0, "111111");
        await signUp(0, "111111");
        await both(
          () => ask(18 * SECOND, "222222"),
          () => signUp(18 * SECOND, "222222"),
          "code_just_sent"
        );
        await both(
          () => confirmChange("111111", EMAIL_CODE_TTL_MS),
          () => confirmNew("111111", EMAIL_CODE_TTL_MS),
          "code_expired"
        );
        for (let wrong = 0; wrong < EMAIL_CODE_MAX_ATTEMPTS; wrong++)
          await both(
            () => confirmChange("999999", 0),
            () => confirmNew("999999", 0),
            "wrong_code"
          );
        await both(
          () => confirmChange("111111", 0),
          () => confirmNew("111111", 0),
          "too_many_attempts"
        );
        await ask(EMAIL_CODE_RESEND_MS, "333333");
        await signUp(EMAIL_CODE_RESEND_MS, "333333");
        await both(
          () => confirmChange("333333", EMAIL_CODE_RESEND_MS),
          () => confirmNew("333333", EMAIL_CODE_RESEND_MS),
          "email_taken"
        );
      });
    });

    describe("through the routes, with this server's own dependencies", () => {
      /**
       * The dependencies the route files pass (account-settings-runtime.ts),
       * on this test's database: the server's clock, its codes, its mailer (a
       * dev build's outbox here) and its limits. The member is the one a
       * session in this database names; only the cookie that carries the
       * session's token is taken as read.
       */
      async function routesFor(
        member: Member,
        after?: (task: () => Promise<unknown>) => void
      ) {
        const token = await insertSession(
          member.id,
          new Date(Date.now() + 60 * MINUTE),
          appDb
        );
        const routes = accountSettingsDependencies({
          database: appDb,
          sessionUser: () => findSessionUser(token, appDb),
          sessionId: async () => sessionIdOf(token),
          after,
        });
        // The member's passkey, as if made at sign-in: an email change asks
        // for it. One per member: made once, whatever routes are made after.
        let credential = credentialOf.get(member.id);
        if (!credential) {
          credential = await createSoftwareCredential(serverEnv.PASSKEY_ORIGIN);
          const made = credential;
          await appDb.transaction((tx) =>
            insertPasskey(tx, {
              userId: member.id,
              credentialId: base64url(made.credentialId),
              publicKey: made.publicKey,
              transports: ["internal"],
              activatesAt: null,
              createdAt: new Date(),
            })
          );
          credentialOf.set(member.id, made);
        }
        passkeyOf.set(routes, { memberId: member.id, credential });
        return routes;
      }
      /** Each member's one passkey, by their id. */
      const credentialOf = new Map<string, SoftwareCredential>();
      /** Each member's passkey, by the routes made for them. */
      const passkeyOf = new Map<
        SettingsHandlerDependencies,
        { memberId: string; credential: SoftwareCredential }
      >();
      /** An email change's request, approved by the member's passkey for exactly that address. */
      async function emailPost(
        routes: SettingsHandlerDependencies,
        body: { email: string }
      ) {
        const owner = passkeyOf.get(routes);
        if (!owner) throw new Error("these routes have no passkey");
        const options = await settingsOptions(
          { ...(await passkeyFlowDependencies()), database: appDb },
          owner.memberId,
          { purpose: "email", email: body.email }
        );
        if (options.purpose !== "email")
          throw new Error("email options expected");
        const approval = toAssertionJSON({
          credentialId: owner.credential.credentialId,
          ...(await owner.credential.assert(
            fromBase64url(options.options.challenge)
          )),
        });
        return post("email", { ...body, approval });
      }
      const get = () => new Request(`${TEST_APP_ORIGIN}/api/settings`);
      const post = (path: string, body: unknown) =>
        new Request(`${TEST_APP_ORIGIN}/api/settings/${path}`, {
          method: "POST",
          headers: {
            origin: TEST_APP_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
      /** An answer's status and body. */
      const answer = async (response: Response) => {
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return [response.status, await response.json()];
      };
      /** The mails this server kept for `address`, newest first. */
      const mailsTo = (address: string) =>
        devMailOutbox.newest().filter((mail) => mail.to === address);
      /** The code in the newest mail this server kept for `address`. */
      const codeMailedTo = (address: string) => {
        const [mail] = mailsTo(address);
        const code = /^Your Bench code: ([0-9]{6})$/.exec(mail.subject)?.[1];
        expect(code).toBeDefined();
        // Bench's code mail, whole.
        expect(mail).toEqual(
          confirmationCodeMail({ to: address, code: code! })
        );
        codes.push(code!);
        return code!;
      };
      /** Every code the server made in these tests. */
      const codes: string[] = [];
      const nowSeconds = () => Math.floor(Date.now() / 1000);
      /** What the routes log while `run` runs, in place of the console. */
      async function logged(run: () => Promise<void>): Promise<string[]> {
        const lines: string[] = [];
        const spy = spyOn(console, "error").mockImplementation(
          (...line: unknown[]) => {
            lines.push(line.join(" "));
          }
        );
        try {
          await run();
        } finally {
          spy.mockRestore();
        }
        return lines;
      }
      /** A wrong code for a mail's right one. */
      const wrongFor = (code: string) =>
        String((Number(code) + 1) % 1_000_000).padStart(6, "0");

      test("a new name, then a new address: a mailed code, too soon again, a wrong guess, the right code, and the old address is told", async () => {
        const oldAddress = "Routed@Old.Settings.Example";
        const newAddress = "Routed@New.Settings.Example";
        const member = await finished("routed", oldAddress);
        const routes = await routesFor(member);
        const lines = await logged(async () => {
          const settled = {
            benchHandle: "routed",
            name: "The routed",
            email: oldAddress,
            // Proven at the sign-up (T0), more than 7 days before today.
            emailProven: true,
            emailOnFile: false,
            emailOnFileMasked: null,
            emailNewUntil: null as number | null,
            pendingEmail: null,
            codeExpiresAt: null,
            resendAt: null,
          };
          expect(
            await answer(await handleAccountSettings(get(), routes))
          ).toEqual([200, settled]);

          const renamed = { ...settled, name: "Routed B" };
          expect(
            await answer(
              await handleChangeDisplayName(
                post("name", { name: "  Routed B " }),
                routes
              )
            )
          ).toEqual([200, renamed]);

          // Their own address is no new one.
          const same = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: oldAddress.toLowerCase() }),
              routes
            )
          );
          expect([same[0], same[1].error.code]).toEqual([400, "same_email"]);

          const before = nowSeconds();
          const [status, waitingFor] = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: ` ${newAddress} ` }),
              routes
            )
          );
          const after = nowSeconds();
          expect(status).toBe(200);
          expect(waitingFor).toEqual({
            ...renamed,
            pendingEmail: newAddress,
            codeExpiresAt: expect.any(Number),
            resendAt: expect.any(Number),
          });
          // By the server's own clock: ten minutes, and one minute, from now.
          expect(waitingFor.codeExpiresAt).toBeGreaterThanOrEqual(before + 600);
          expect(waitingFor.codeExpiresAt).toBeLessThanOrEqual(after + 600);
          expect(waitingFor.resendAt).toBeGreaterThanOrEqual(before + 60);
          expect(waitingFor.resendAt).toBeLessThanOrEqual(after + 61);

          // The server's mailer got one mail, to the new address, with a code
          // of the server's own. The old address has heard nothing.
          expect(mailsTo(newAddress)).toHaveLength(1);
          const code = codeMailedTo(newAddress);
          expect((await rowOf(member)).emailCodeHash).toBe(
            emailCodeHash(member.id, newAddress, code)
          );
          expect(mailsTo(oldAddress)).toEqual([]);

          // At once again: not yet, and no second mail.
          const [tooSoon, wait] = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: "elsewhere@settings.example" }),
              routes
            )
          );
          expect([tooSoon, wait.error.code]).toEqual([429, "code_just_sent"]);
          expect(wait.error.retryAfterSeconds).toBeGreaterThanOrEqual(45);
          expect(wait.error.retryAfterSeconds).toBeLessThanOrEqual(60);
          expect(mailsTo("elsewhere@settings.example")).toEqual([]);

          const guessed = await answer(
            await handleConfirmEmailChange(
              post("email/confirm", { code: wrongFor(code) }),
              routes
            )
          );
          expect([guessed[0], guessed[1].error.code]).toEqual([
            400,
            "wrong_code",
          ]);
          // Still the old address, and nobody has been told of a change.
          expect((await rowOf(member)).email).toBe(oldAddress);
          expect(mailsTo(oldAddress)).toEqual([]);

          // Proven now: new for its 7 days, by the database's clock.
          const changed = {
            ...renamed,
            email: newAddress,
            emailNewUntil: expect.any(Number),
          };
          expect(
            await answer(
              await handleConfirmEmailChange(
                post("email/confirm", {
                  code: `${code.slice(0, 3)} ${code.slice(3)}`,
                }),
                routes
              )
            )
          ).toEqual([200, changed]);
          const [, read] = await answer(
            await handleAccountSettings(get(), routes)
          );
          expect(read).toEqual(changed);
          expect(read.emailNewUntil).toBeGreaterThanOrEqual(
            after + 7 * 86_400 - 2
          );

          // The address that was replaced is told, once, with Bench's own
          // link to change it back (R-H-08-V1). The new address gets no
          // second mail.
          const told = mailsTo(oldAddress);
          expect(told).toHaveLength(1);
          expect(told[0].subject).toBe(
            emailChangedMail({
              to: oldAddress,
              appUrl: TEST_APP_ORIGIN,
              undo: null,
            }).subject
          );
          expect(told[0].text).toContain(
            `${TEST_APP_ORIGIN}/email/undo#${member.id}.`
          );
          expect(told[0].html).toContain(">Change it back</a>");
          expect(mailsTo(newAddress)).toHaveLength(1);

          const row = await rowOf(member);
          expect(row).toMatchObject({
            benchHandle: "routed",
            name: "Routed B",
            email: newAddress,
            pendingEmail: null,
            emailCodeHash: null,
            emailCodeAttempts: 0,
            onboardedAt: T0,
          });
          expect(
            Math.abs(row.emailVerifiedAt!.getTime() - Date.now())
          ).toBeLessThan(MINUTE);
        });
        // One fixed line per refusal: a route's name and a code, nothing typed.
        expect(lines).toEqual([
          "[settings] email refused: same_email",
          "[settings] email refused: code_just_sent",
          "[settings] confirm refused: wrong_code",
        ]);
      });

      test("a change that is cancelled: the code confirms nothing, and nobody is told of a change", async () => {
        const member = await finished(
          "routed_cancel",
          "cancel@old.settings.example"
        );
        const routes = await routesFor(member);
        const lines = await logged(async () => {
          await handleStartEmailChange(
            await emailPost(routes, { email: "cancel@new.settings.example" }),
            routes
          );
          const code = codeMailedTo("cancel@new.settings.example");
          const [status, settings] = await answer(
            await handleCancelEmailChange(post("email/cancel", {}), routes)
          );
          expect([status, settings]).toEqual([
            200,
            {
              benchHandle: "routed_cancel",
              name: "The routed_cancel",
              email: "cancel@old.settings.example",
              emailProven: true,
              emailOnFile: false,
              emailOnFileMasked: null,
              emailNewUntil: null,
              pendingEmail: null,
              codeExpiresAt: null,
              resendAt: null,
            },
          ]);
          const [refused, body] = await answer(
            await handleConfirmEmailChange(
              post("email/confirm", { code }),
              routes
            )
          );
          expect([refused, body.error.code]).toEqual([409, "no_code"]);
          // Again, with nothing left to cancel: the same answer.
          expect(
            await answer(
              await handleCancelEmailChange(post("email/cancel", {}), routes)
            )
          ).toEqual([status, settings]);
        });
        expect(lines).toEqual(["[settings] confirm refused: no_code"]);
        expect(mailsTo("cancel@old.settings.example")).toEqual([]);
      });

      test("an address Bench never proved is told of its change too, without a link: the mail leads to Settings (F-R-H-08-V1)", async () => {
        // Phase 1's: confirmed back then, with no MAC.
        const member = await addMember("routed_unproven", {
          email: "unproven@old.settings.example",
          emailVerifiedAt: at(-30 * DAY),
          onboardedAt: at(-30 * DAY),
          benchHandle: "routed_unproven",
          name: "Routed Unproven",
        });
        await acceptTerms(member.id, TERMS_VERSION, appDb);
        const routes = await routesFor(member);
        await handleStartEmailChange(
          await emailPost(routes, { email: "unproven@new.settings.example" }),
          routes
        );
        const code = codeMailedTo("unproven@new.settings.example");
        const [status, settings] = await answer(
          await handleConfirmEmailChange(
            post("email/confirm", { code }),
            routes
          )
        );
        expect([status, settings.email, settings.emailProven]).toEqual([
          200,
          "unproven@new.settings.example",
          true,
        ]);
        expect(mailsTo("unproven@old.settings.example")).toEqual([
          emailChangedMail({
            to: "unproven@old.settings.example",
            appUrl: serverEnv.APP_ORIGIN,
            undo: null,
          }),
        ]);
        expect((await rowOf(member)).emailUndoAddress).toBeNull();
      });

      test("only for a member who is set up: who has finished signing up, and accepted the terms as they stand", async () => {
        // Signing up, with the sign-up's code on its way.
        const midway = await signingUp("routed_midway", "111111");
        // Of phase 1: finished, and still to accept these terms.
        const veteran = await addMember("routed_veteran", {
          benchHandle: "routed_veteran",
          name: "Routed Veteran",
          email: "veteran@settings.example",
          emailVerifiedAt: T0,
          onboardedAt: T0,
        });
        const lines = await logged(async () => {
          for (const member of [midway, veteran]) {
            const before = await rowOf(member);
            const routes = await routesFor(member);
            const all = [
              await handleAccountSettings(get(), routes),
              await handleChangeDisplayName(
                post("name", { name: "N N" }),
                routes
              ),
              await handleStartEmailChange(
                await emailPost(routes, { email: "unset@settings.example" }),
                routes
              ),
              await handleConfirmEmailChange(
                post("email/confirm", { code: "111111" }),
                routes
              ),
              await handleCancelEmailChange(post("email/cancel", {}), routes),
            ];
            for (const response of all)
              expect(await answer(response)).toEqual([
                403,
                {
                  error: {
                    code: "not_set_up",
                    message: "Finish signing up first",
                  },
                },
              ]);
            expect(await rowOf(member)).toEqual(before);
          }
          expect(mailsTo("unset@settings.example")).toEqual([]);

          // Once the terms are accepted the veteran's settings are theirs.
          await acceptTerms(veteran.id, TERMS_VERSION, appDb);
          expect(
            await answer(
              await handleAccountSettings(get(), await routesFor(veteran))
            )
          ).toEqual([
            200,
            {
              benchHandle: "routed_veteran",
              name: "Routed Veteran",
              // Phase 1's address: no code of Bench's proved it (R-H-08), so
              // the page isn't sent it, only that there is one, partly hidden:
              // since 2026-11-30 Bench mails a code to it for the member to
              // confirm it as it is.
              email: null,
              emailProven: false,
              emailOnFile: true,
              emailOnFileMasked: "v•••@s•••.example",
              emailNewUntil: null,
              pendingEmail: null,
              codeExpiresAt: null,
              resendAt: null,
            },
          ]);
        });
        expect(lines).toEqual([]);
      });

      test("the member is whoever the session names: without one, or with one that names nobody, the routes answer 401", async () => {
        const member = await finished(
          "routed_session",
          "mine@settings.example"
        );
        const other = await finished("routed_other", "theirs@settings.example");
        const nobody = [
          accountSettingsDependencies({
            database: appDb,
            sessionUser: () => findSessionUser(undefined, appDb),
          }),
          accountSettingsDependencies({
            database: appDb,
            sessionUser: () => findSessionUser("no-such-token", appDb),
          }),
        ];
        const lines = await logged(async () => {
          for (const routes of nobody) {
            expect((await handleAccountSettings(get(), routes)).status).toBe(
              401
            );
            expect(
              (
                await handleChangeDisplayName(
                  post("name", { name: "No Body" }),
                  routes
                )
              ).status
            ).toBe(401);
          }
          // The session's member, and nobody else: a name saved through one
          // member's session is that member's, whatever the body says.
          const theirBefore = await rowOf(other);
          const [, mine] = await answer(
            await handleChangeDisplayName(
              post("name", { name: "Mine Alone" }),
              await routesFor(member)
            )
          );
          expect([mine.name, mine.email]).toEqual([
            "Mine Alone",
            "mine@settings.example",
          ]);
          const [, theirs] = await answer(
            await handleAccountSettings(get(), await routesFor(other))
          );
          expect([theirs.name, theirs.email]).toEqual([
            "The routed_other",
            "theirs@settings.example",
          ]);
          expect(await rowOf(other)).toEqual(theirBefore);
        });
        expect(lines).toEqual([]);
      });

      test("the server's own clock decides when a code has run out", async () => {
        const member = await finished(
          "routed_late",
          "late@old.settings.example"
        );
        const routes = await routesFor(member);
        const address = "late@new.settings.example";
        const lines = await logged(async () => {
          await handleStartEmailChange(
            await emailPost(routes, { email: address }),
            routes
          );
          const first = codeMailedTo(address);
          // As if it had been sent eleven minutes ago.
          await ownerDb
            .update(users)
            .set({
              emailCodeSentAt: new Date(Date.now() - 11 * MINUTE),
              emailCodeExpiresAt: new Date(Date.now() - MINUTE),
            })
            .where(eq(users.id, member.id));

          const [, settings] = await answer(
            await handleAccountSettings(get(), routes)
          );
          expect(settings).toMatchObject({
            email: "late@old.settings.example",
            pendingEmail: null,
            codeExpiresAt: null,
            resendAt: null,
          });
          const [status, body] = await answer(
            await handleConfirmEmailChange(
              post("email/confirm", { code: first }),
              routes
            )
          );
          expect([status, body.error.code]).toEqual([410, "code_expired"]);

          // A new one goes out at once, and is the one that counts.
          const [again, waitingFor] = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: address }),
              routes
            )
          );
          expect([again, waitingFor.pendingEmail]).toEqual([200, address]);
          expect(mailsTo(address)).toHaveLength(2);
          const second = codeMailedTo(address);
          const [done, changed] = await answer(
            await handleConfirmEmailChange(
              post("email/confirm", { code: second }),
              routes
            )
          );
          expect([done, changed.email]).toEqual([200, address]);
        });
        expect(lines).toEqual(["[settings] confirm refused: code_expired"]);
      });

      test("an address that is another member's: mailed like any other, and said only to whoever enters its code; the member's own address was told first, and that mail's link changes nothing", async () => {
        await finished("routed_holder", "held@settings.example");
        const member = await finished(
          "routed_second",
          "second@settings.example"
        );
        const routes = await routesFor(member);
        const lines = await logged(async () => {
          const [status, waitingFor] = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: "Held@Settings.Example" }),
              routes
            )
          );
          expect([status, waitingFor.pendingEmail]).toEqual([
            200,
            "Held@Settings.Example",
          ]);
          const code = codeMailedTo("Held@Settings.Example");
          const [refused, body] = await answer(
            await handleConfirmEmailChange(
              post("email/confirm", { code }),
              routes
            )
          );
          expect([refused, body.error]).toEqual([
            409,
            {
              code: "email_taken",
              message:
                "That email address is already used on Bench. Use another one.",
            },
          ]);
          // The member keeps their address, and no change is waiting.
          const [, settings] = await answer(
            await handleAccountSettings(get(), routes)
          );
          expect(settings).toMatchObject({
            email: "second@settings.example",
            pendingEmail: null,
            codeExpiresAt: null,
            resendAt: null,
          });
        });
        expect(lines).toEqual(["[settings] confirm refused: email_taken"]);
        // The member's own address is told before the change is made (the
        // follow-up round's 05-2), and this module never reads another
        // member's row: the unique index ends the change after that mail,
        // whose link then changes nothing. The other member's address got
        // only the code's mail.
        const told = mailsTo("second@settings.example");
        expect(told.map((mail) => mail.subject)).toEqual([
          "The email address of your Bench account was changed",
        ]);
        const link = /#([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})/.exec(told[0].text);
        expect(link).not.toBeNull();
        expect(
          await refusal(
            undoEmailChange(
              link?.[1] ?? "",
              link?.[2] ?? "",
              { now: () => new Date() },
              appDb
            )
          )
        ).toEqual(["undo_expired", 410]);
        expect(
          devMailOutbox
            .newest()
            .filter((mail) => mail.to.toLowerCase() === "held@settings.example")
            .map((mail) => mail.subject.replace(/[0-9]{6}$/, "<code>"))
        ).toEqual(["Your Bench code: <code>"]);
      });

      test("the sixth mail to one address within the hour is held back, whoever asks and for whatever: answered as a mail that couldn't be sent, and no code waits", async () => {
        const address = "Aimed.At@settings.example";
        const lines = await logged(async () => {
          // Four accounts, each with its own limits, aim a change of address
          // at one mailbox, and a fifth signs up with it: the sign-up's mails
          // and the settings' are counted together.
          for (let asker = 0; asker < 4; asker++) {
            const routes = await routesFor(await finished(`aimer_${asker}`));
            const [status] = await answer(
              await handleStartEmailChange(
                // The same mailbox, however it is capitalized.
                await emailPost(routes, {
                  email: asker % 2 ? address.toUpperCase() : address,
                }),
                routes
              )
            );
            expect(status).toBe(200);
          }
          const newcomer = await addMember("aimer_new");
          await acceptTerms(newcomer.id, TERMS_VERSION, appDb);
          const token = await insertSession(
            newcomer.id,
            new Date(Date.now() + 60 * MINUTE),
            appDb
          );
          // The newcomer's passkey, made at sign-in, approves the sign-up's address.
          const credential = await createSoftwareCredential(
            serverEnv.PASSKEY_ORIGIN
          );
          await appDb.transaction((tx) =>
            insertPasskey(tx, {
              userId: newcomer.id,
              credentialId: base64url(credential.credentialId),
              publicKey: credential.publicKey,
              transports: ["internal"],
              activatesAt: null,
              createdAt: new Date(),
            })
          );
          const options = await settingsOptions(
            { ...(await passkeyFlowDependencies()), database: appDb },
            newcomer.id,
            { purpose: "email", email: address }
          );
          if (options.purpose !== "email")
            throw new Error("email options expected");
          const signedUp = await handleSignUpProfile(
            new Request(`${TEST_APP_ORIGIN}/api/onboarding/profile`, {
              method: "POST",
              headers: {
                origin: TEST_APP_ORIGIN,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                benchHandle: "aimer_new",
                name: "An Aimer",
                email: address,
                approval: toAssertionJSON({
                  credentialId: credential.credentialId,
                  ...(await credential.assert(
                    fromBase64url(options.options.challenge)
                  )),
                }),
              }),
            }),
            onboardingDependencies({
              database: appDb,
              sessionUser: () => findSessionUser(token, appDb),
            })
          );
          expect(signedUp.status).toBe(200);

          const member = await finished("aimer_5");
          const routes = await routesFor(member);
          const [status, body] = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: address }),
              routes
            )
          );
          expect([status, body.error.code]).toEqual([503, "mail_unavailable"]);
          // No code waits for an address, and their own stays theirs.
          const [, settings] = await answer(
            await handleAccountSettings(get(), routes)
          );
          expect(settings).toMatchObject({
            email: "aimer_5@example.com",
            pendingEmail: null,
            codeExpiresAt: null,
            resendAt: null,
          });
          expect((await rowOf(member)).emailCodeSentAt).toBeNull();
        });
        expect(
          devMailOutbox
            .newest()
            .filter((mail) => mail.to.toLowerCase() === address.toLowerCase())
        ).toHaveLength(5);
        // Fixed lines, the settings' own: the count that held it back, never
        // the address.
        expect(lines).toEqual([
          "[settings] code mail held back: address_limit",
          "[settings] email refused: mail_unavailable",
        ]);
      });

      test("a change approved while a new passkey waits stops it, and the stop is mailed even when the code's mail doesn't go out (H-30)", async () => {
        const member = await finished("stopper");
        // The notices this server leaves for after the answer, run when the test says.
        const later: Array<() => Promise<unknown>> = [];
        const routes = await routesFor(member, (task) => void later.push(task));
        // A replacement of the member's passkeys waits, its mail gone out.
        await appDb.transaction(async (tx) => {
          const waiting = await insertPasskey(tx, {
            userId: member.id,
            credentialId: "waiting-replacement",
            publicKey: (
              await createSoftwareCredential(serverEnv.PASSKEY_ORIGIN)
            ).publicKey,
            transports: ["internal"],
            activatesAt: new Date(Date.now() + 8 * DAY),
            createdAt: new Date(),
          });
          await announcePasskey(tx, waiting.id, new Date());
        });
        // Whoever does this on purpose first uses up the new address's hour.
        const address = "Full.Hour@settings.example";
        await logged(async () => {
          for (let n = 0; n < 5; n++) allowCodeMail(address, "settings");
          const [status, body] = await answer(
            await handleStartEmailChange(
              await emailPost(routes, { email: address }),
              routes
            )
          );
          expect([status, body.error.code]).toEqual([503, "mail_unavailable"]);
        });
        // The waiting passkey is stopped all the same...
        expect(
          (
            await appDb
              .select({ state: passkeys.state })
              .from(passkeys)
              .where(eq(passkeys.userId, member.id))
          )
            .map((row) => row.state)
            .sort()
        ).toEqual(["active", "cancelled"]);
        // ...and the member is told, at the address they have.
        for (const task of later.splice(0)) await task();
        const told = devMailOutbox
          .newest()
          .filter((mail) => mail.to === "stopper@example.com");
        expect(told.map((mail) => mail.subject)).toContain(
          "The new passkey for your Bench account was stopped"
        );
      });

      test("an approval that is refused spends its challenge: the member's own answer over it is refused too (H-30)", async () => {
        const member = await finished("respender");
        const routes = await routesFor(member);
        const owner = passkeyOf.get(routes)!;
        const address = "respender.new@settings.example";
        const options = await settingsOptions(
          { ...(await passkeyFlowDependencies()), database: appDb },
          member.id,
          { purpose: "email", email: address }
        );
        if (options.purpose !== "email")
          throw new Error("email options expected");
        const challenge = fromBase64url(options.options.challenge);
        const forger = await createSoftwareCredential(serverEnv.PASSKEY_ORIGIN);
        const answerWith = async (credential: SoftwareCredential) =>
          answer(
            await handleStartEmailChange(
              post("email", {
                email: address,
                approval: toAssertionJSON({
                  credentialId: owner.credential.credentialId,
                  ...(await credential.assert(challenge)),
                }),
              }),
              routes
            )
          );
        await logged(async () => {
          const [first, refused] = await answerWith(forger);
          expect([first, refused.error.code]).toEqual([401, "wrong_passkey"]);
          const [second, again] = await answerWith(owner.credential);
          expect([second, again.error.code]).toEqual([403, "passkey_needed"]);
        });
        expect((await rowOf(member)).pendingEmail).toBeNull();
        expect(
          devMailOutbox.newest().filter((mail) => mail.to === address)
        ).toEqual([]);
      });

      test("the server's codes are not one and the same", () => {
        // Six codes of a million: all alike once in a million to the fifth
        // runs.
        expect(codes).toHaveLength(6);
        expect(new Set(codes).size).toBeGreaterThan(1);
      });
    });
  }
);
