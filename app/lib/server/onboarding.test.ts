/**
 * onboarding.ts against a real Postgres, in its own database
 * (bench_test_onboarding), created and dropped here. Everything the module
 * does runs as the app's own role (bench_app), which is granted what phase
 * 1's statements need and nothing more: what works here works in
 * production. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 *
 * The few things the module does without a database (a new code, its hash,
 * a refusal) are tested first, and run either way.
 */
import { createHash, createHmac, hkdfSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { termsAcceptances, users } from "@bench-network/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import { handleReadsAs } from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import type { OnboardingErrorCode } from "../onboarding/types";
import type { Database } from "./db";
import { devMailOutbox } from "./mail-outbox.dev";
import { confirmationCodeMail, type Mail } from "./mailer";
import {
  acceptTerms,
  confirmSignUp,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_TTL_MS,
  emailCodeHash,
  emailCodeMatches,
  hasAcceptedTerms,
  newEmailCode,
  OnboardingError,
  onboardingState,
  startSignUp,
} from "./onboarding";
import {
  handleAcceptTerms,
  handleConfirmEmail,
  handleOnboardingState,
  handleSignUpProfile,
} from "./onboarding-handlers";
import { onboardingDependencies } from "./onboarding-runtime";
import { findSessionUser, insertSession } from "./session";
import type { OnboardingHandlerDependencies } from "./onboarding-handlers";
import { serverEnv } from "./env";
import { checkEmailApproval, settingsOptions } from "./passkey-flows";
import { passkeyFlowDependencies } from "./passkey-runtime";
import { insertPasskey } from "./passkey-store";
import { emailMacOf, pendingEmailMacOf } from "./proven-email";
import { base64url, fromBase64url } from "../pull-keys/encoding";
import {
  createSoftwareCredential,
  type SoftwareCredential,
} from "../pull-keys/software-passkey.dev";
import { toAssertionJSON } from "../passkeys/wire";
import { TokenFilesNotConfiguredError } from "./token-opening-runtime";
import { TEST_APP_ORIGIN, TEST_WALLET_ENCRYPTION_KEY } from "./test-env";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_onboarding";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

/** When the tests' clock starts, and a time that many milliseconds later. */
const T0 = new Date("2026-11-11T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const SECOND = 1_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const unix = (date: Date) => date.getTime() / 1000;

/** An older version of the terms: accepting it says nothing about the current one. */
const OLD_TERMS = "draft-2026-01-01";
/** A member's id that no member has. */
const NOBODY = "00000000-0000-4000-8000-000000000000";

type Member = { id: string; handle: string };
type Statement = { query: string; params: unknown[] };

describe("a code, and a refusal, without a database", () => {
  test("a new code is six digits, leading zeros kept, and no two alike but by chance", () => {
    const codes = Array.from({ length: 2_000 }, () => newEmailCode());
    for (const code of codes) expect(code).toMatch(/^[0-9]{6}$/);
    // One in ten starts with a zero: among 2,000 there are some.
    expect(codes.some((code) => code.startsWith("0"))).toBe(true);
    // From the whole range, 000000 to 999999.
    const numbers = codes.map(Number);
    expect(Math.min(...numbers)).toBeLessThan(100_000);
    expect(Math.max(...numbers)).toBeGreaterThan(900_000);
    // 2,000 of a million: a handful may repeat, no more.
    expect(new Set(codes).size).toBeGreaterThan(1_950);
  });

  /** The module as it runs: without its comments, which could say anything. */
  const moduleCode = () =>
    readFileSync(
      fileURLToPath(new URL("./onboarding.ts", import.meta.url)),
      "utf8"
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  test("a code comes from the system's random numbers, not from Math.random", () => {
    const code = moduleCode();
    expect(code).toContain("randomInt(0, 1_000_000)");
    expect(code).not.toContain("Math.random");
  });

  test("a typed code is held against the stored hash in constant time", () => {
    // Not something a test can time: the comparison is node's own.
    expect(moduleCode()).toContain(
      "sameText(stored, emailCodeHash(memberId, address, code))"
    );
    // And never against a plain SHA-256 any more (02-1).
    expect(moduleCode()).not.toContain("timingSafeEqual");
    expect(moduleCode()).not.toContain("createHash");
  });

  /** Two members' ids: a code's hash is made for one of them. */
  const LENA = "6f1d2c3b-4a59-4e8f-9d7c-1b2a3c4d5e6f";
  const MIRA = "0e9d8c7b-6a59-4483-9271-605f4e3d2c1b";
  /** The address a code was mailed to. */
  const MAILED = "lena@example.com";

  test("what is stored of a code is its keyed hash: an HMAC under the codes' own subkey, of the member, the address and the code, never its SHA-256", () => {
    // Made here from the key as the server derives it (passkey-crypto.ts),
    // so a changed label or form shows: codes in flight would stop working.
    const keyed = (memberId: string, address: string, code: string) =>
      `k1.${createHmac(
        "sha256",
        Buffer.from(
          hkdfSync(
            "sha256",
            Buffer.from(TEST_WALLET_ENCRYPTION_KEY, "base64"),
            Buffer.alloc(0),
            "bench-code-hash-v1",
            32
          )
        )
      )
        .update(JSON.stringify(["email", memberId, address, code]))
        .digest("base64url")}`;
    for (const code of ["123456", "000000"]) {
      expect(emailCodeHash(LENA, MAILED, code)).toBe(keyed(LENA, MAILED, code));
      expect(emailCodeHash(LENA, MAILED, code)).not.toContain(
        createHash("sha256").update(code).digest("hex")
      );
    }
    expect(emailCodeHash(LENA, MAILED, "123456")).not.toBe(
      emailCodeHash(LENA, MAILED, "123457")
    );
    // A member's id in capitals is the same member.
    expect(emailCodeHash(LENA.toUpperCase(), MAILED, "123456")).toBe(
      emailCodeHash(LENA, MAILED, "123456")
    );
  });

  test("a code's hash is bound to the member it was mailed for: one code gives another hash on every member's row (the passkey review's finding 8)", () => {
    // Codes mailed to accounts of one's own tell nothing of anyone else's.
    expect(emailCodeHash(LENA, MAILED, "123456")).not.toBe(
      emailCodeHash(MIRA, MAILED, "123456")
    );
    expect(
      emailCodeMatches(
        emailCodeHash(LENA, MAILED, "123456"),
        LENA,
        MAILED,
        "123456"
      )
    ).toBe(true);
    // A hash made for another member is no code of this one's, even the same digits.
    expect(
      emailCodeMatches(
        emailCodeHash(MIRA, MAILED, "123456"),
        LENA,
        MAILED,
        "123456"
      )
    ).toBe(false);
  });

  test("a code's hash is bound to the address it was mailed to, exactly as written: another address, or the same written otherwise, takes no code (02-1)", () => {
    const stored = emailCodeHash(LENA, MAILED, "123456");
    expect(emailCodeMatches(stored, LENA, MAILED, "123456")).toBe(true);
    for (const address of [
      "writer@evil.example",
      "Lena@example.com",
      "lena@example.com ",
      "lena@example.co",
      "",
    ])
      expect(emailCodeMatches(stored, LENA, address, "123456")).toBe(false);
    // The parts can't be shifted from one into the next.
    expect(emailCodeHash(LENA, "a:1", "23456")).not.toBe(
      emailCodeHash(LENA, "a", "1:23456")
    );
  });

  test("a plain SHA-256 of a code is nobody's code any more, nor is any other stored text that isn't the keyed hash (02-1)", () => {
    const plain = (code: string) =>
      createHash("sha256").update(code).digest("hex");
    const keyed = emailCodeHash(LENA, MAILED, "123456");
    expect(emailCodeMatches(keyed, LENA, MAILED, "123456")).toBe(true);
    expect(emailCodeMatches(keyed, LENA, MAILED, "654321")).toBe(false);
    for (const stored of [
      plain("123456"),
      "",
      "123456",
      "k1.",
      keyed.slice(0, -1),
      `${keyed}A`,
      keyed.toUpperCase(),
      plain("123456").toUpperCase(),
      plain("123456").slice(0, 62),
      `${plain("123456")}00`,
    ])
      expect(emailCodeMatches(stored, LENA, MAILED, "123456")).toBe(false);
  });

  test("a code lasts as long as its mail says, one goes out a minute, and five wrong guesses end it", () => {
    expect(EMAIL_CODE_TTL_MS).toBe(10 * MINUTE);
    expect(
      confirmationCodeMail({ to: "lena@example.com", code: "123456" }).text
    ).toContain("It expires in 10 minutes.");
    expect(EMAIL_CODE_RESEND_MS).toBe(MINUTE);
    expect(EMAIL_CODE_MAX_ATTEMPTS).toBe(5);
  });

  test("a refusal is an error with a code for the page, a status and a sentence", () => {
    const refusal = new OnboardingError("code_just_sent", 429, "Wait.", 42);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.name).toBe("OnboardingError");
    expect([
      refusal.code,
      refusal.status,
      refusal.message,
      refusal.retryAfterSeconds,
    ]).toEqual(["code_just_sent", 429, "Wait.", 42]);
    expect(
      new OnboardingError("wrong_code", 400, "No.").retryAfterSeconds
    ).toBeUndefined();
  });
});

run("signing up: the terms, a handle and a confirmed email", () => {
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
  /** A member who accepted the current terms. */
  async function ready(
    handle: string,
    more: Partial<typeof users.$inferInsert> = {}
  ): Promise<Member> {
    const member = await addMember(handle, more);
    await acceptTerms(member.id, TERMS_VERSION, appDb);
    return member;
  }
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
  /**
   * What signing up needs from outside: a clock, the next code, and a
   * mailer. The passkey's approval of the address is the routes' (below,
   * and passkey-flows.test.ts): approved here.
   */
  const deps = (
    now: Date,
    code = "482913",
    send: (mail: Mail) => Promise<boolean> = async (mail) => {
      outbox.push(mail);
      return true;
    }
  ) => ({ now: () => now, newCode: () => code, send, approve: async () => {} });
  /** What a member types, in the form the rules keep it. */
  const typed = (handle: string, email = `${handle}@example.com`) => ({
    benchHandle: handle,
    name: `The ${handle}`,
    email,
  });
  /** A member who was mailed `code` at `now`, as `<handle>` with `<handle>@example.com`. */
  async function started(
    handle: string,
    now = T0,
    code = "482913",
    email = `${handle}@example.com`
  ): Promise<Member> {
    const member = await ready(handle);
    await startSignUp(member.id, typed(handle, email), deps(now, code), appDb);
    return member;
  }
  /** A member who finished signing up with `email`. */
  async function finished(handle: string, email: string): Promise<Member> {
    const member = await started(handle, T0, "482913", email);
    await confirmSignUp(member.id, "482913", { now: () => T0 }, appDb);
    return member;
  }

  /** A member's row, whole: what a step left of it. */
  async function rowOf(member: Member) {
    const [row] = await ownerDb
      .select()
      .from(users)
      .where(eq(users.id, member.id));
    return row;
  }
  const acceptancesOf = (member: { id: string }) =>
    ownerDb
      .select()
      .from(termsAcceptances)
      .where(eq(termsAcceptances.userId, member.id));

  /** Why a call was refused: the refusal's code and status, and the seconds to wait if it names them. */
  const refusal = async (call: Promise<unknown>) => {
    const error = await call.then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(OnboardingError);
    const { code, status, retryAfterSeconds } = error as OnboardingError;
    return retryAfterSeconds === undefined
      ? [code, status]
      : [code, status, retryAfterSeconds];
  };
  /** How each of several calls ended: "ok", or the refusal's code. */
  const outcomes = async (calls: Promise<unknown>[]) =>
    (await Promise.allSettled(calls)).map((result) =>
      result.status === "fulfilled"
        ? "ok"
        : result.reason instanceof OnboardingError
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
   * is still on its way. `release` lets it end as it is, `undo` takes back
   * what it did.
   */
  async function holding(
    statement: (tx: postgres.TransactionSql) => Promise<unknown>
  ) {
    const UNDONE = new Error("undone by the test");
    let letGo!: (undo: boolean) => void;
    const until = new Promise<boolean>((resolve) => (letGo = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const ended = holder
      .begin(async (tx) => {
        await statement(tx);
        held();
        if (await until) throw UNDONE;
      })
      .catch((error: unknown) => {
        if (error !== UNDONE) throw error;
      });
    await isHeld;
    return {
      release: async () => {
        letGo(false);
        await ended;
      },
      undo: async () => {
        letGo(true);
        await ended;
      },
    };
  }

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
  }, 60_000);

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

  describe("the terms", () => {
    test("an acceptance is one row for the member and the version", async () => {
      const member = await addMember("terms_one");
      expect(await hasAcceptedTerms(member.id, TERMS_VERSION, appDb)).toBe(
        false
      );
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      expect(await hasAcceptedTerms(member.id, TERMS_VERSION, appDb)).toBe(
        true
      );
      const rows = await acceptancesOf(member);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: member.id,
        version: TERMS_VERSION,
      });
      // The database's own clock says when.
      expect(Math.abs(rows[0].acceptedAt.getTime() - Date.now())).toBeLessThan(
        5 * MINUTE
      );
    });

    test("accepting twice is not an error and changes nothing: the first acceptance stays, with its time", async () => {
      const member = await addMember("terms_twice");
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      const [first] = await acceptancesOf(member);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      // And twice at the same moment, from two requests.
      await Promise.all([
        acceptTerms(member.id, TERMS_VERSION, appDb),
        acceptTerms(member.id, TERMS_VERSION, secondDb),
      ]);
      expect(await acceptancesOf(member)).toEqual([first]);
    });

    test("only the current version can be accepted: no row is written for a text that isn't the one shown", async () => {
      const member = await addMember("terms_old");
      for (const version of [OLD_TERMS, "", `${TERMS_VERSION} `])
        expect(await refusal(acceptTerms(member.id, version, appDb))).toEqual([
          "terms_changed",
          409,
        ]);
      expect(await acceptancesOf(member)).toEqual([]);
    });

    test("an acceptance counts for its member and its version, and for no other", async () => {
      const member = await addMember("terms_mine");
      const other = await addMember("terms_theirs");
      // As an earlier version of the app left it.
      await ownerDb
        .insert(termsAcceptances)
        .values({ userId: member.id, version: OLD_TERMS });
      expect(await hasAcceptedTerms(member.id, OLD_TERMS, appDb)).toBe(true);
      expect(await hasAcceptedTerms(member.id, TERMS_VERSION, appDb)).toBe(
        false
      );
      expect(await hasAcceptedTerms(other.id, OLD_TERMS, appDb)).toBe(false);
      await acceptTerms(other.id, TERMS_VERSION, appDb);
      expect(await hasAcceptedTerms(member.id, TERMS_VERSION, appDb)).toBe(
        false
      );
      // The old acceptance stays beside the new one.
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      expect(
        (await acceptancesOf(member)).map((row) => row.version).sort()
      ).toEqual([OLD_TERMS, TERMS_VERSION].sort());
    });

    test("a member the database doesn't have, or an id that is none, accepts nothing", async () => {
      for (const id of [NOBODY, "not-an-id", "'; drop table users; --", ""]) {
        expect(await hasAcceptedTerms(id, TERMS_VERSION, appDb)).toBe(false);
        expect(await refusal(acceptTerms(id, TERMS_VERSION, appDb))).toEqual([
          "signed_out",
          401,
        ]);
      }
      const rows = await ownerDb.select().from(termsAcceptances);
      expect(rows.some((row) => row.userId === NOBODY)).toBe(false);
    });
  });

  describe("asking for a code", () => {
    test("saves the handle and the name, stores the code's hash and mails the code", async () => {
      const member = await ready("lena");
      const before = await rowOf(member);
      outbox.length = 0;
      expect(
        await startSignUp(
          member.id,
          { benchHandle: "lena.k", name: "Lena K.", email: "Lena@Example.com" },
          deps(T0, "048291"),
          appDb
        )
      ).toBeUndefined();

      expect(await rowOf(member)).toEqual({
        ...before,
        benchHandle: "lena.k",
        // When it was saved, and what it reads as (migration 0019).
        benchHandleAt: T0,
        benchHandleReadsAs: "lenak",
        name: "Lena K.",
        pendingEmail: "Lena@Example.com",
        // Bench's own mark on the address it waits at (T-02-1-V1).
        pendingEmailMac: pendingEmailMacOf(member.id, "Lena@Example.com", T0),
        emailCodeHash: emailCodeHash(member.id, "Lena@Example.com", "048291"),
        emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
        emailCodeSentAt: T0,
        emailCodeAttempts: 0,
        updatedAt: T0,
      });
      // Not confirmed yet: no address of theirs, and not onboarded.
      expect(before.email).toBeNull();
      expect(before.onboardedAt).toBeNull();
      // The mail is Bench's code mail, to the address as typed, with the code.
      expect(outbox).toEqual([
        confirmationCodeMail({ to: "Lena@Example.com", code: "048291" }),
      ]);
      expect(outbox[0].text).toContain("048291");
      // The code itself is stored nowhere.
      expect(JSON.stringify(await rowOf(member))).not.toContain("048291");
    });

    test("what was typed is kept as the rules keep it, whatever form it arrives in", async () => {
      const member = await ready("mira");
      outbox.length = 0;
      await startSignUp(
        member.id,
        {
          benchHandle: "  @Mira_M ",
          name: "  Mira M  ",
          email: "  Mira@Example.com ",
        },
        deps(T0),
        appDb
      );
      expect(await rowOf(member)).toMatchObject({
        benchHandle: "mira_m",
        name: "Mira M",
        pendingEmail: "Mira@Example.com",
      });
      expect(outbox.map((mail) => mail.to)).toEqual(["Mira@Example.com"]);
    });

    test("a field that isn't one is refused by its own code, and nothing is written or mailed", async () => {
      const member = await ready("picky");
      const before = await rowOf(member);
      outbox.length = 0;
      statements.length = 0;
      const good = typed("picky");
      const cases: Array<[Partial<typeof good>, OnboardingErrorCode]> = [
        [{ benchHandle: "ab" }, "invalid_handle"],
        [{ benchHandle: "has space" }, "invalid_handle"],
        [{ benchHandle: "x".repeat(21) }, "invalid_handle"],
        [{ name: "L" }, "invalid_name"],
        [{ name: "Lena\nK" }, "invalid_name"],
        [{ name: "x".repeat(51) }, "invalid_name"],
        [{ email: "lena" }, "invalid_email"],
        [{ email: "lena@example" }, "invalid_email"],
        [{ email: `${"x".repeat(90)}@example.com` }, "invalid_email"],
        // The first that is wrong is the one named.
        [{ benchHandle: "", name: "", email: "" }, "invalid_handle"],
        [{ name: "", email: "" }, "invalid_name"],
      ];
      for (const [wrong, code] of cases)
        expect(
          await refusal(
            startSignUp(member.id, { ...good, ...wrong }, deps(T0), appDb)
          )
        ).toEqual([code, 400]);
      expect(await rowOf(member)).toEqual(before);
      expect(outbox).toEqual([]);
      // Refused before the database was asked anything.
      expect(statements).toEqual([]);
    });

    test("the current terms come first: without them nothing is saved and no mail goes out", async () => {
      const fresh = await addMember("no_terms");
      const old = await addMember("old_terms");
      await ownerDb
        .insert(termsAcceptances)
        .values({ userId: old.id, version: OLD_TERMS });
      outbox.length = 0;
      for (const member of [fresh, old]) {
        const before = await rowOf(member);
        statements.length = 0;
        expect(
          await refusal(
            startSignUp(member.id, typed(member.handle), deps(T0), appDb)
          )
        ).toEqual(["terms_not_accepted", 403]);
        expect(writes(statements)).toEqual([]);
        expect(await rowOf(member)).toEqual(before);
      }
      expect(outbox).toEqual([]);
    });

    test("a member who has finished signing up is not asked again, and keeps what they have", async () => {
      const member = await finished("done", "done@example.com");
      await started("done_taken");
      const before = await rowOf(member);
      outbox.length = 0;
      statements.length = 0;
      // Whatever they ask for: a handle that is someone else's says no more.
      for (const handle of ["done_again", "done_taken"])
        expect(
          await refusal(
            startSignUp(
              member.id,
              typed(handle, "other@example.com"),
              deps(at(5 * MINUTE)),
              appDb
            )
          )
        ).toEqual(["already_set_up", 409]);
      expect(writes(statements)).toEqual([]);
      expect(await rowOf(member)).toEqual(before);
      expect(outbox).toEqual([]);
    });

    test("a member of phase 1 who never accepted these terms is asked for them first", async () => {
      // Onboarded in phase 1, before there were terms to accept.
      const member = await addMember("phase_one", {
        benchHandle: "phase_one",
        name: "Phase One",
        email: "phase.one@example.com",
        emailVerifiedAt: T0,
        onboardedAt: T0,
      });
      expect(
        await refusal(
          startSignUp(member.id, typed("phase_one"), deps(T0), appDb)
        )
      ).toEqual(["terms_not_accepted", 403]);
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      expect(
        await refusal(
          startSignUp(member.id, typed("phase_one"), deps(T0), appDb)
        )
      ).toEqual(["already_set_up", 409]);
    });

    test("one of Bench's own words is nobody's: refused as taken, before the database is asked", async () => {
      const member = await ready("wordless");
      const before = await rowOf(member);
      outbox.length = 0;
      for (const handle of ["admin", "Support", " @BENCH ", "settings"]) {
        statements.length = 0;
        expect(
          await refusal(
            startSignUp(
              member.id,
              { ...typed("wordless"), benchHandle: handle },
              deps(T0),
              appDb
            )
          )
        ).toEqual(["handle_taken", 409]);
        expect(statements).toEqual([]);
      }
      expect(await rowOf(member)).toEqual(before);
      expect(outbox).toEqual([]);
    });

    test("a handle that is another member's is taken, however it is capitalized; nothing is saved", async () => {
      await finished("taken", "taken@example.com");
      // A row from before handles were lowercased, if there ever was one.
      await addMember("legacy", { benchHandle: "Legacy.Handle" });
      // And one that is only on its way: saved, its address not confirmed yet.
      await started("waiting");
      const member = await ready("late");
      const before = await rowOf(member);
      outbox.length = 0;
      for (const handle of ["taken", "TAKEN", "legacy.handle", "waiting"]) {
        statements.length = 0;
        expect(
          await refusal(
            startSignUp(
              member.id,
              { ...typed("late"), benchHandle: handle },
              deps(T0),
              appDb
            )
          )
        ).toEqual(["handle_taken", 409]);
        expect(writes(statements)).toEqual([]);
      }
      expect(await rowOf(member)).toEqual(before);
      expect(outbox).toEqual([]);
    });

    test("a handle that reads as a held one is refused, however its dots, underscores, 0, 1, i and rn are written (decided 2026-11-28)", async () => {
      await finished("lena_o", "lena.o@example.com");
      await finished("maxim", "maxim@example.com");
      // One only on its way, within its 7 days.
      await started("billy");
      const member = await ready("looker");
      const before = await rowOf(member);
      outbox.length = 0;
      for (const handle of [
        "lena0",
        "l.e.n.a.o",
        "LENA_0",
        "rnaxim",
        "max1m",
        "bi1ly",
        "bllly",
      ]) {
        statements.length = 0;
        const refused = await startSignUp(
          member.id,
          { ...typed("looker"), benchHandle: handle },
          deps(T0),
          appDb
        ).then(
          () => null,
          (error: unknown) => error as OnboardingError
        );
        expect([handle, refused?.code, refused?.status]).toEqual([
          handle,
          "handle_taken",
          409,
        ]);
        expect(refused?.message).toBe(
          "That handle reads like one that is taken. Choose another."
        );
        expect(writes(statements)).toEqual([]);
      }
      expect(await rowOf(member)).toEqual(before);
      expect(outbox).toEqual([]);
      // One that reads otherwise is free.
      await startSignUp(
        member.id,
        { ...typed("looker"), benchHandle: "lena_p" },
        deps(T0),
        appDb
      );
      expect((await rowOf(member)).benchHandle).toBe("lena_p");
    });

    test("what a handle reads as is the same here and in the database (migration 0019's generated column)", async () => {
      const member = await ready("reader");
      const letters = "abcilmnor01._";
      // Every handle the rule could meet in a short form, and some long ones.
      const handles = [
        "rnrn",
        "rrnn",
        "i1l",
        "o0o",
        "m.rn",
        "_.rn_",
        "lena",
        "admin",
        "supp0rt",
      ];
      for (let seed = 1; handles.length < 200; seed++) {
        let handle = "";
        for (
          let n = 0, x = seed;
          n < 3 + (seed % 15);
          n++, x = (x * 1103515245 + 12345) % 2 ** 31
        )
          handle += letters[x % letters.length];
        handles.push(handle);
      }
      for (const handle of handles) {
        await ownerDb
          .update(users)
          .set({ benchHandle: handle })
          .where(eq(users.id, member.id));
        const { benchHandleReadsAs } = await rowOf(member);
        expect([handle, benchHandleReadsAs]).toEqual([
          handle,
          handleReadsAs(handle),
        ]);
      }
    });

    test("one of Bench's own words is nobody's however it is written: refused before the database is asked", async () => {
      const member = await ready("wordsmith");
      for (const handle of [
        "adm1n",
        "supp0rt",
        "s.u.p.p.o.r.t",
        "be_nch",
        "rne",
      ]) {
        statements.length = 0;
        expect(
          await refusal(
            startSignUp(
              member.id,
              { ...typed("wordsmith"), benchHandle: handle },
              deps(T0),
              appDb
            )
          )
        ).toEqual(["handle_taken", 409]);
        expect(statements).toEqual([]);
      }
    });

    test("members who already hold look-alike handles keep them, and send their own again", async () => {
      // As phase 1 may have left them: two handles that read alike.
      const one = await ready("pair_one", { benchHandle: "kate_o" });
      const two = await ready("pair_two", { benchHandle: "kate0" });
      for (const member of [one, two]) {
        const own = (await rowOf(member)).benchHandle!;
        await startSignUp(
          member.id,
          { ...typed(member.handle), benchHandle: own },
          deps(T0),
          appDb
        );
        expect((await rowOf(member)).benchHandle).toBe(own);
      }
    });

    test("an unfinished sign-up holds its handle 7 days after it saved it; then the handle is free, and theirs goes", async () => {
      const holder = await started("dawdler", T0);
      const member = await ready("eager");
      // Within the 7 days: taken.
      expect(
        await refusal(
          startSignUp(
            member.id,
            { ...typed("eager"), benchHandle: "dawdler" },
            deps(at(7 * DAY - 1)),
            appDb
          )
        )
      ).toEqual(["handle_taken", 409]);
      expect((await rowOf(holder)).benchHandle).toBe("dawdler");
      // At the 7 days: freed, and the new member's.
      await startSignUp(
        member.id,
        { ...typed("eager"), benchHandle: "dawdler" },
        deps(at(7 * DAY)),
        appDb
      );
      expect((await rowOf(member)).benchHandle).toBe("dawdler");
      expect((await rowOf(member)).benchHandleAt).toEqual(at(7 * DAY));
      const freed = await rowOf(holder);
      expect([freed.benchHandle, freed.benchHandleAt]).toEqual([null, null]);
      // Its code stays: the member signing up picks another handle and goes on.
      expect(freed.pendingEmail).toBe("dawdler@example.com");
    });

    test("a finished member's handle is never freed, however long ago it was saved", async () => {
      const holder = await finished("settled_long", "settled.long@example.com");
      const member = await ready("late_comer");
      expect(
        await refusal(
          startSignUp(
            member.id,
            { ...typed("late_comer"), benchHandle: "settled_long" },
            deps(at(400 * DAY)),
            appDb
          )
        )
      ).toEqual(["handle_taken", 409]);
      expect((await rowOf(holder)).benchHandle).toBe("settled_long");
    });

    test("a handle saved before migration 0019 dates from its row's last change", async () => {
      // As an unfinished sign-up of phase 1 left it: no time of its own.
      const holder = await ready("old_dawdler", {
        benchHandle: "old_dawdler",
        updatedAt: at(-DAY),
      });
      expect((await rowOf(holder)).benchHandleAt).toBeNull();
      const member = await ready("old_eager");
      expect(
        await refusal(
          startSignUp(
            member.id,
            { ...typed("old_eager"), benchHandle: "old_dawdler" },
            deps(at(5 * DAY)),
            appDb
          )
        )
      ).toEqual(["handle_taken", 409]);
      await startSignUp(
        member.id,
        { ...typed("old_eager"), benchHandle: "old_dawdler" },
        deps(at(6 * DAY)),
        appDb
      );
      expect((await rowOf(member)).benchHandle).toBe("old_dawdler");
    });

    test("one's own saved handle, sent again, is fine: with another name and address once a minute has passed", async () => {
      const member = await started("again");
      outbox.length = 0;
      await startSignUp(
        member.id,
        {
          benchHandle: "again",
          name: "Another Name",
          email: "another@example.com",
        },
        deps(at(EMAIL_CODE_RESEND_MS), "111111"),
        appDb
      );
      expect(await rowOf(member)).toMatchObject({
        benchHandle: "again",
        name: "Another Name",
        pendingEmail: "another@example.com",
        emailCodeHash: emailCodeHash(
          member.id,
          "another@example.com",
          "111111"
        ),
      });
      expect(outbox.map((mail) => mail.to)).toEqual(["another@example.com"]);
      // And another handle in place of the saved one, which is then free again.
      await startSignUp(
        member.id,
        typed("again_renamed"),
        deps(at(2 * EMAIL_CODE_RESEND_MS), "222222"),
        appDb
      );
      expect((await rowOf(member)).benchHandle).toBe("again_renamed");
      const next = await ready("again_next");
      await startSignUp(next.id, typed("again"), deps(T0), appDb);
      expect((await rowOf(next)).benchHandle).toBe("again");
    });

    test("one code a minute: sooner is refused with the seconds left, and changes nothing", async () => {
      const member = await started("hasty", T0, "111111");
      const before = await rowOf(member);
      outbox.length = 0;
      const again = (ms: number) =>
        startSignUp(
          member.id,
          typed("hasty_other", "other@example.com"),
          deps(at(ms), "222222"),
          appDb
        );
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
      // A handle that is taken is said first: waiting wouldn't make it free.
      await started("hasty_taken");
      expect(
        await refusal(
          startSignUp(
            member.id,
            typed("hasty_taken", "other@example.com"),
            deps(at(20 * SECOND), "222222"),
            appDb
          )
        )
      ).toEqual(["handle_taken", 409]);
      // Not the handle, not the name, not the address, not the code.
      expect(await rowOf(member)).toEqual(before);
      expect(outbox.map((mail) => mail.to)).toEqual([
        "hasty_taken@example.com",
      ]);
      outbox.length = 0;

      // A minute after the first, to the millisecond: the next one goes out.
      await again(EMAIL_CODE_RESEND_MS);
      expect(await rowOf(member)).toMatchObject({
        benchHandle: "hasty_other",
        pendingEmail: "other@example.com",
        emailCodeHash: emailCodeHash(member.id, "other@example.com", "222222"),
        emailCodeSentAt: at(EMAIL_CODE_RESEND_MS),
        emailCodeExpiresAt: at(EMAIL_CODE_RESEND_MS + EMAIL_CODE_TTL_MS),
      });
      expect(outbox).toHaveLength(1);
      // And from that one the minute runs anew.
      expect(await refusal(again(EMAIL_CODE_RESEND_MS + 30 * SECOND))).toEqual([
        "code_just_sent",
        429,
        30,
      ]);
    });

    test("a new code starts with no wrong guesses against it", async () => {
      const member = await started("fresh_count", T0, "111111");
      for (let n = 0; n < 3; n++)
        await refusal(
          confirmSignUp(member.id, "999999", { now: () => T0 }, appDb)
        );
      expect((await rowOf(member)).emailCodeAttempts).toBe(3);
      await startSignUp(
        member.id,
        typed("fresh_count"),
        deps(at(EMAIL_CODE_RESEND_MS), "222222"),
        appDb
      );
      expect((await rowOf(member)).emailCodeAttempts).toBe(0);
    });

    test("only a code that can still be entered holds the next one up", async () => {
      // Rows as nothing here writes them: a code sent a moment ago that has
      // expired all the same, one without the time it was sent, and a time
      // without a code.
      const cases: Array<[string, Partial<typeof users.$inferInsert>]> = [
        [
          "held_expired",
          {
            pendingEmail: "held@example.com",
            emailCodeHash: someCodeHash("111111"),
            emailCodeExpiresAt: T0,
            emailCodeSentAt: T0,
          },
        ],
        [
          "held_unsent",
          {
            pendingEmail: "held@example.com",
            emailCodeHash: someCodeHash("111111"),
            emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
            emailCodeSentAt: null,
          },
        ],
        ["held_no_code", { emailCodeSentAt: T0 }],
        [
          "held_no_hash",
          {
            pendingEmail: "held@example.com",
            emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
            emailCodeSentAt: T0,
          },
        ],
      ];
      for (const [handle, columns] of cases) {
        const member = await ready(handle, columns);
        await startSignUp(member.id, typed(handle), deps(T0, "222222"), appDb);
        expect((await rowOf(member)).emailCodeHash).toBe(
          emailCodeHash(member.id, `${handle}@example.com`, "222222")
        );
      }
    });

    test("a mail that doesn't go out leaves no code behind: the handle stays, and another can be asked for at once", async () => {
      for (const [handle, send] of [
        ["unsent", async () => false],
        [
          "unsent_thrown",
          async () => {
            throw new Error(
              "smtp said: no such user unsent_thrown@example.com"
            );
          },
        ],
        // Whatever a mailer answers that isn't true was not sent.
        ["unsent_odd", async () => "yes" as unknown as boolean],
      ] as const) {
        const member = await ready(handle);
        const before = await rowOf(member);
        expect(
          await refusal(
            startSignUp(
              member.id,
              typed(handle),
              deps(T0, "111111", send),
              appDb
            )
          )
        ).toEqual(["mail_unavailable", 503]);
        expect(await rowOf(member)).toEqual({
          ...before,
          benchHandle: handle,
          benchHandleAt: T0,
          benchHandleReadsAs: handleReadsAs(handle),
          name: `The ${handle}`,
          // The five columns of a code, as they were before one was issued.
          pendingEmail: null,
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeSentAt: null,
          emailCodeAttempts: 0,
          updatedAt: T0,
        });
        // The same moment: nothing holds the next one up.
        outbox.length = 0;
        await startSignUp(member.id, typed(handle), deps(T0, "222222"), appDb);
        expect(outbox).toEqual([
          confirmationCodeMail({ to: `${handle}@example.com`, code: "222222" }),
        ]);
        expect((await rowOf(member)).emailCodeHash).toBe(
          emailCodeHash(member.id, `${handle}@example.com`, "222222")
        );
      }
    });

    test("a mail that doesn't go out takes back its own code and no newer one", async () => {
      const member = await ready("overtaken");
      // While the first mail is on its way and failing, a newer code is
      // stored (as a second request's would be, once a minute has passed).
      const newer = {
        pendingEmail: "newer@example.com",
        emailCodeHash: emailCodeHash(member.id, "newer@example.com", "777777"),
        emailCodeExpiresAt: at(2 * MINUTE + EMAIL_CODE_TTL_MS),
        emailCodeSentAt: at(2 * MINUTE),
        emailCodeAttempts: 2,
      };
      const slowAndFailing = async () => {
        await ownerDb.update(users).set(newer).where(eq(users.id, member.id));
        return false;
      };
      expect(
        await refusal(
          startSignUp(
            member.id,
            typed("overtaken"),
            deps(T0, "111111", slowAndFailing),
            appDb
          )
        )
      ).toEqual(["mail_unavailable", 503]);
      expect(await rowOf(member)).toMatchObject(newer);
    });

    test("a mail that failed after the member finished elsewhere undoes nothing", async () => {
      const member = await ready("finished_meanwhile");
      const finishing = async () => {
        await confirmSignUp(member.id, "111111", { now: () => T0 }, secondDb);
        return false;
      };
      expect(
        await refusal(
          startSignUp(
            member.id,
            typed("finished_meanwhile"),
            deps(T0, "111111", finishing),
            appDb
          )
        )
      ).toEqual(["mail_unavailable", 503]);
      expect(await rowOf(member)).toMatchObject({
        email: "finished_meanwhile@example.com",
        onboardedAt: T0,
        emailVerifiedAt: T0,
      });
    });

    test("whether the address is another member's is neither looked at nor said: the same answer, the same mail, the same statements", async () => {
      await finished("holder", "Occupied@Example.com");
      const free = await ready("asks_free");
      const taken = await ready("asks_taken");
      outbox.length = 0;

      statements.length = 0;
      const freeAnswer = await startSignUp(
        free.id,
        {
          benchHandle: "asks_free",
          name: "Same Name",
          email: "free@example.com",
        },
        deps(T0, "111111"),
        appDb
      );
      const forFree = statements.splice(0);
      // The very address, and one that differs only in its case.
      const takenAnswer = await startSignUp(
        taken.id,
        {
          benchHandle: "asks_taken",
          name: "Same Name",
          email: "occupied@example.com",
        },
        deps(T0, "111111"),
        appDb
      );
      const forTaken = statements.splice(0);

      expect(takenAnswer).toBe(freeAnswer);
      expect(forTaken.map(({ query }) => query)).toEqual(
        forFree.map(({ query }) => query)
      );
      expect(forTaken.length).toBeGreaterThan(0);
      // No statement names the column of confirmed addresses at all.
      for (const { query } of forTaken) expect(query).not.toContain('"email"');
      expect(outbox).toEqual([
        confirmationCodeMail({ to: "free@example.com", code: "111111" }),
        confirmationCodeMail({ to: "occupied@example.com", code: "111111" }),
      ]);
      // The same columns written, each with the member's own values: the
      // same code's hash among them, made for each member.
      const [freeRow, takenRow] = [await rowOf(free), await rowOf(taken)];
      expect(takenRow.emailCodeHash).toBe(
        emailCodeHash(taken.id, "occupied@example.com", "111111")
      );
      expect(takenRow.emailCodeHash).not.toBe(freeRow.emailCodeHash);
      const takenAsFree: typeof freeRow = {
        ...takenRow,
        id: freeRow.id,
        xUserId: freeRow.xUserId,
        xHandle: freeRow.xHandle,
        xName: freeRow.xName,
        tokenNumber: freeRow.tokenNumber,
        walletCiphertext: freeRow.walletCiphertext,
        walletLookupHash: freeRow.walletLookupHash,
        lastLoginAt: freeRow.lastLoginAt,
        createdAt: freeRow.createdAt,
        benchHandle: "asks_free",
        benchHandleReadsAs: "asksfree",
        pendingEmail: "free@example.com",
        pendingEmailMac: pendingEmailMacOf(free.id, "free@example.com", T0),
        emailCodeHash: emailCodeHash(free.id, "free@example.com", "111111"),
      };
      expect(takenAsFree).toEqual(freeRow);
    });

    test("two members who take one handle at once: one has it, the other is told it is taken", async () => {
      for (let round = 0; round < 5; round++) {
        const a = await ready(`race_a${round}`);
        const b = await ready(`race_b${round}`);
        const handle = `contested${round}`;
        outbox.length = 0;
        const ended = await outcomes([
          startSignUp(
            a.id,
            { ...typed(a.handle), benchHandle: handle },
            deps(T0),
            appDb
          ),
          startSignUp(
            b.id,
            { ...typed(b.handle), benchHandle: handle },
            deps(T0),
            secondDb
          ),
        ]);
        expect([...ended].sort()).toEqual(["handle_taken", "ok"]);
        const [winner, loser] = ended[0] === "ok" ? [a, b] : [b, a];
        expect(await rowOf(winner)).toMatchObject({
          benchHandle: handle,
          pendingEmail: `${winner.handle}@example.com`,
        });
        // Nothing of the other's request was kept, and only the winner was mailed.
        expect(await rowOf(loser)).toMatchObject({
          benchHandle: null,
          name: null,
          pendingEmail: null,
          emailCodeHash: null,
        });
        expect(outbox.map((mail) => mail.to)).toEqual([
          `${winner.handle}@example.com`,
        ]);
      }
    });

    test("a handle taken between the look and the write is refused by the database, and nothing is kept", async () => {
      const quick = await ready("quick");
      const slow = await ready("slow");
      const before = await rowOf(slow);
      outbox.length = 0;
      // Quick's request has written the handle and not ended yet: nobody
      // else can see it, and the unique index already holds it.
      const inFlight = await holding(
        (tx) =>
          tx`update users set bench_handle = 'in_between' where id = ${quick.id}`
      );
      const asking = refusal(
        startSignUp(
          slow.id,
          { ...typed("slow"), benchHandle: "in_between" },
          deps(T0),
          appDb
        )
      );
      // Slow's look found nobody; its write now waits for Quick's to end.
      await waiting(1);
      await inFlight.release();
      expect(await asking).toEqual(["handle_taken", 409]);
      expect(await rowOf(slow)).toEqual(before);
      expect(outbox).toEqual([]);

      // A request of Quick's that is taken back leaves the handle to Slow.
      const takenBack = await holding(
        (tx) =>
          tx`update users set bench_handle = 'given_up' where id = ${quick.id}`
      );
      const asked = startSignUp(
        slow.id,
        { ...typed("slow"), benchHandle: "given_up" },
        deps(T0),
        appDb
      );
      await waiting(1);
      await takenBack.undo();
      await asked;
      expect((await rowOf(slow)).benchHandle).toBe("given_up");
      expect((await rowOf(quick)).benchHandle).toBe("in_between");
      expect(outbox.map((mail) => mail.to)).toEqual(["slow@example.com"]);
    });

    test("one member's two requests at once: one code, one mail", async () => {
      for (let round = 0; round < 4; round++) {
        const member = await ready(`double${round}`);
        outbox.length = 0;
        // The first round holds both up behind a step that is on its way,
        // so both have arrived before either goes on; the others just race.
        const inFlight =
          round === 0
            ? await holding(
                (tx) =>
                  tx`select id from users where id = ${member.id} for update`
              )
            : null;
        const calls = [
          startSignUp(
            member.id,
            typed(member.handle),
            deps(T0, "111111"),
            appDb
          ),
          startSignUp(
            member.id,
            typed(member.handle),
            deps(T0, "222222"),
            secondDb
          ),
        ];
        if (inFlight) {
          await waiting(2);
          await inFlight.release();
        }
        const ended = await outcomes(calls);
        expect([...ended].sort()).toEqual(["code_just_sent", "ok"]);
        const code = ended[0] === "ok" ? "111111" : "222222";
        expect(outbox).toEqual([
          confirmationCodeMail({ to: `${member.handle}@example.com`, code }),
        ]);
        expect((await rowOf(member)).emailCodeHash).toBe(
          emailCodeHash(member.id, `${member.handle}@example.com`, code)
        );
      }
    });

    test("a code that couldn't be typed in is never stored or mailed", async () => {
      const member = await ready("bad_code");
      const before = await rowOf(member);
      outbox.length = 0;
      for (const code of ["12345", "1234567", "12345a", "123 456", ""]) {
        const error = await startSignUp(
          member.id,
          typed("bad_code"),
          deps(T0, code),
          appDb
        ).then(
          () => null,
          (thrown: unknown) => thrown
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(OnboardingError);
      }
      expect(await rowOf(member)).toEqual(before);
      expect(outbox).toEqual([]);
    });

    test("a member the database doesn't have is nobody: nothing is mailed", async () => {
      outbox.length = 0;
      for (const id of [NOBODY, "not-an-id", ""])
        expect(
          await refusal(startSignUp(id, typed("nobody"), deps(T0), appDb))
        ).toEqual(["signed_out", 401]);
      expect(outbox).toEqual([]);
    });
  });

  describe("confirming the address", () => {
    const confirm = (
      member: { id: string },
      code: string,
      now = T0,
      database = appDb
    ) => confirmSignUp(member.id, code, { now: () => now }, database);

    test("the right code finishes signing up: the address is the member's, and they are onboarded", async () => {
      const member = await started("ines", T0, "048291", "Ines@Example.com");
      const before = await rowOf(member);
      expect(await confirm(member, "048291", at(3 * MINUTE))).toBeUndefined();
      expect(await rowOf(member)).toEqual({
        ...before,
        email: "Ines@Example.com",
        emailVerifiedAt: at(3 * MINUTE),
        // Proven: Bench's own code confirmed it (proven-email.ts), at the
        // address's next epoch (F-R-H-08-V2).
        emailEpoch: 1,
        emailMac: emailMacOf(member.id, "Ines@Example.com", at(3 * MINUTE), 1),
        onboardedAt: at(3 * MINUTE),
        pendingEmail: null,
        pendingEmailMac: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
        emailCodeAttempts: 0,
        updatedAt: at(3 * MINUTE),
      });
      // What stayed: the handle and the name chosen with the code.
      expect(before).toMatchObject({ benchHandle: "ines", name: "The ines" });
    });

    test("the code is taken as it is typed: with the spaces of a pasted one", async () => {
      const member = await started("spaced", T0, "048291");
      await confirm(member, " 048 291\n");
      expect((await rowOf(member)).onboardedAt).toEqual(T0);
    });

    test("text that can't be a code is refused without the database, and isn't counted as a guess", async () => {
      const member = await started("garbled", T0, "111111");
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
      const fresh = await ready("codeless");
      expect(await refusal(confirm(fresh, "111111"))).toEqual(["no_code", 409]);
      // Rows as nothing here writes them: each lacks one part of a code.
      const whole = (member: Member) => ({
        pendingEmail: "partial@example.com",
        emailCodeHash: emailCodeHash(
          member.id,
          "partial@example.com",
          "111111"
        ),
        emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
        emailCodeSentAt: T0,
      });
      for (const [handle, missing] of [
        ["no_address", { pendingEmail: null }],
        ["no_hash", { emailCodeHash: null }],
        ["no_expiry", { emailCodeExpiresAt: null }],
      ] as const) {
        const member = await withCode(await ready(handle), (member) => ({
          ...whole(member),
          ...missing,
        }));
        const before = await rowOf(member);
        expect(await refusal(confirm(member, "111111"))).toEqual([
          "no_code",
          409,
        ]);
        expect(await rowOf(member)).toEqual(before);
      }
      // With all of them it is a code.
      const member = await withCode(await ready("all_parts"), whole);
      await confirm(member, "111111");
      expect((await rowOf(member)).email).toBe("partial@example.com");
    });

    test("a code lasts ten minutes: at the tenth it has expired, right or wrong, and nothing is counted", async () => {
      const member = await started("slowpoke", T0, "111111");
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
      expect((await rowOf(member)).onboardedAt).toEqual(
        at(EMAIL_CODE_TTL_MS - 1)
      );
    });

    test("a wrong code is counted, and changes nothing else", async () => {
      const member = await started("guesser", T0, "111111");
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
        onboardedAt: at(MINUTE),
        emailCodeAttempts: 0,
      });
    });

    test("five wrong guesses end a code: after them the right one no longer counts, until a new code is asked for", async () => {
      const member = await started("stubborn", T0, "111111");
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
      expect(exhausted.onboardedAt).toBeNull();
      // Once its ten minutes are over it has expired, like any other.
      expect(
        await refusal(confirm(member, "111111", at(EMAIL_CODE_TTL_MS)))
      ).toEqual(["code_expired", 410]);

      // The fourth wrong guess still left the right code its chance.
      const careful = await started("careful", T0, "111111");
      for (let wrong = 1; wrong < EMAIL_CODE_MAX_ATTEMPTS; wrong++)
        await refusal(confirm(careful, "999999"));
      await confirm(careful, "111111");
      expect((await rowOf(careful)).onboardedAt).toEqual(T0);

      // A new code, a minute later, is a new start.
      await startSignUp(
        member.id,
        typed("stubborn"),
        deps(at(EMAIL_CODE_RESEND_MS), "222222"),
        appDb
      );
      expect(
        await refusal(confirm(member, "111111", at(EMAIL_CODE_RESEND_MS)))
      ).toEqual(["wrong_code", 400]);
      await confirm(member, "222222", at(EMAIL_CODE_RESEND_MS));
      expect((await rowOf(member)).onboardedAt).toEqual(
        at(EMAIL_CODE_RESEND_MS)
      );
    });

    test("a stored text that is no hash of the code for this member and this address is nobody's code, a code phase 1 stored as its SHA-256 included (02-1)", async () => {
      // Rows as nothing here writes them.
      const stored = (emailCodeHash: string) => ({
        pendingEmail: "stored@example.com",
        emailCodeHash,
        emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
        emailCodeSentAt: T0,
      });
      const plain = createHash("sha256").update("111111").digest("hex");
      // Of the same code, for another member: the one whose row it was copied from.
      const elsewhere = await started("hash_elsewhere", T0, "111111");
      const STORED = "stored@example.com";
      const hashes: [string, (member: Member) => string][] = [
        ["hash_text", () => "not-a-hash"],
        ["hash_empty", () => ""],
        [
          "hash_short",
          (m) => emailCodeHash(m.id, STORED, "111111").slice(0, -2),
        ],
        ["hash_long", (m) => `${emailCodeHash(m.id, STORED, "111111")}00`],
        [
          "hash_capitals",
          (m) => emailCodeHash(m.id, STORED, "111111").toUpperCase(),
        ],
        // The code itself, as a writer that forgot to hash it would leave it.
        ["hash_plain", () => "111111"],
        // Another code's hash.
        ["hash_other", (m) => emailCodeHash(m.id, STORED, "222222")],
        // The code's hash made for another member (the passkey review's finding 8).
        [
          "hash_other_member",
          () => emailCodeHash(elsewhere.id, STORED, "111111"),
        ],
        // The code's hash made for another address (02-1).
        [
          "hash_other_address",
          (m) => emailCodeHash(m.id, "elsewhere@example.com", "111111"),
        ],
      ];
      expect((await rowOf(elsewhere)).emailCodeHash).toBe(
        emailCodeHash(elsewhere.id, "hash_elsewhere@example.com", "111111")
      );
      for (const [handle, text] of hashes) {
        const member = await withCode(await ready(handle), (member) =>
          stored(text(member))
        );
        expect(await refusal(confirm(member, "111111"))).toEqual([
          "wrong_code",
          400,
        ]);
        expect(await rowOf(member)).toMatchObject({
          emailCodeAttempts: 1,
          onboardedAt: null,
        });
      }
      // A code as phase 1 stored it, its plain SHA-256: nobody's code any more
      // (02-1). A writer with a copy of the sign-up's session would plant one
      // of a code of its own choosing.
      const phase1 = await ready("hash_phase1", stored(plain));
      expect(await refusal(confirm(phase1, "111111"))).toEqual([
        "wrong_code",
        400,
      ]);
      expect(await rowOf(phase1)).toMatchObject({
        email: null,
        emailMac: null,
        onboardedAt: null,
        emailCodeAttempts: 1,
      });
    });

    test("a writer who points the waiting address elsewhere after its code went out confirms nothing: the code is the address's (02-1, F-N-04-V1)", async () => {
      const member = await started(
        "sign_up_swapped",
        T0,
        "111111",
        "sign.up@mine.example"
      );
      const mailed = await rowOf(member);
      // As the app's role, without the server's key: the member types the
      // code mailed to the address their passkey approved, after a writer put
      // another address, or the same one written otherwise, in its place.
      for (const address of ["writer@evil.example", "Sign.Up@Mine.Example"]) {
        await appDb
          .update(users)
          .set({ pendingEmail: address })
          .where(eq(users.id, member.id));
        expect(await refusal(confirm(member, "111111", at(MINUTE)))).toEqual([
          "wrong_code",
          400,
        ]);
      }
      expect(await rowOf(member)).toMatchObject({
        email: null,
        emailMac: null,
        onboardedAt: null,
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
      expect((await rowOf(member)).onboardedAt).toBeNull();
      // Put back as it was mailed, the code confirms the address it went to.
      await appDb
        .update(users)
        .set({ pendingEmail: "sign.up@mine.example" })
        .where(eq(users.id, member.id));
      await confirm(member, "111111", at(DAY));
      expect(await rowOf(member)).toMatchObject({
        email: "sign.up@mine.example",
        onboardedAt: at(DAY),
      });
    });

    // The re-check round's T-02-1-V1: the dialog names the address a code
    // waits at, and sends it a new code. Only one Bench wrote there with its
    // code counts.
    test("a waiting address a writer plants without Bench's mark is none: the member's state names no address and no code, so the dialog has nothing to send a new code to (T-02-1-V1)", async () => {
      const member = await started(
        "sign_up_planted",
        T0,
        "111111",
        "planted.real@example.example"
      );
      const real = await rowOf(member);
      expect(real.pendingEmailMac).toBe(
        pendingEmailMacOf(member.id, "planted.real@example.example", T0)
      );
      expect(await onboardingState(member.id, at(MINUTE), appDb)).toMatchObject(
        { pendingEmail: "planted.real@example.example" }
      );
      const other = await ready("sign_up_planted_other");
      // As the app's role, without the server's key: a waiting address of
      // the writer's, with no mark, a made-up one, or the mark of another
      // member, of another address or of another send time.
      for (const pendingEmailMac of [
        null,
        "k1.made-up",
        pendingEmailMacOf(other.id, "writer@evil.example", T0),
        real.pendingEmailMac,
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
        const state = await onboardingState(member.id, at(MINUTE), appDb);
        expect(state).toMatchObject({
          onboarded: false,
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        });
        expect(JSON.stringify(state)).not.toContain("evil");
      }
      // Bench's own again: named.
      await appDb
        .update(users)
        .set({
          pendingEmail: real.pendingEmail,
          pendingEmailMac: real.pendingEmailMac,
        })
        .where(eq(users.id, member.id));
      expect(await onboardingState(member.id, at(MINUTE), appDb)).toMatchObject(
        { pendingEmail: "planted.real@example.example" }
      );
    });

    test("a finished sign-up can't be opened again: a writer can't clear onboarded_at, so the sign-up's dialog never comes back to offer an address (T-02-1-V1)", async () => {
      const member = await finished("sign_up_closed", "closed@example.com");
      const before = await rowOf(member);
      // As the app's role, without the server's key, with a waiting address
      // of the writer's beside it or not: the database refuses, for every
      // role (migration 0019's member trigger).
      for (const more of [{}, { pendingEmail: "writer@evil.example" }]) {
        const refused = await appDb
          .update(users)
          .set({ onboardedAt: null, ...more })
          .where(eq(users.id, member.id))
          .then(
            () => null,
            (error: { code?: string; cause?: { code?: string } }) =>
              error.cause?.code ?? error.code
          );
        expect(refused).toBe("23001");
      }
      expect(await rowOf(member)).toEqual(before);
      expect(await onboardingState(member.id, at(MINUTE), appDb)).toMatchObject(
        { onboarded: true, pendingEmail: null }
      );
    });

    test("a member who has finished can't confirm again, with any code", async () => {
      const member = await finished("settled", "settled@example.com");
      const before = await rowOf(member);
      for (const code of ["482913", "999999"])
        expect(await refusal(confirm(member, code, at(MINUTE)))).toEqual([
          "already_set_up",
          409,
        ]);
      expect(await rowOf(member)).toEqual(before);
      // Whatever a row of phase 1's still holds of a code.
      const old = await addMember("settled_phase_one", {
        onboardedAt: T0,
        email: "old@example.com",
        pendingEmail: "newer@example.com",
        emailCodeHash: createHash("sha256").update("111111").digest("hex"),
        emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
      });
      expect(await refusal(confirm(old, "111111"))).toEqual([
        "already_set_up",
        409,
      ]);
      expect((await rowOf(old)).email).toBe("old@example.com");
    });

    test("a member the database doesn't have confirms nothing", async () => {
      for (const id of [NOBODY, "not-an-id", ""])
        expect(await refusal(confirm({ id }, "111111"))).toEqual([
          "signed_out",
          401,
        ]);
    });

    test("an address that is another member's is said so only after the right code, and then the code is over", async () => {
      await finished("first", "Shared@Example.com");
      // The same address, written differently: one address all the same.
      const member = await started(
        "second",
        T0,
        "111111",
        "shared@EXAMPLE.com"
      );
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
        // The code is over: its five columns are as before one was issued.
        pendingEmail: null,
        pendingEmailMac: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
        emailCodeSentAt: null,
        emailCodeAttempts: 0,
        updatedAt: at(MINUTE),
      });
      // Not onboarded, no address; the handle and the name are kept.
      expect(before).toMatchObject({
        email: null,
        onboardedAt: null,
        benchHandle: "second",
        name: "The second",
      });
      // The same code again finds nothing to confirm.
      expect(await refusal(confirm(member, "111111", at(MINUTE)))).toEqual([
        "no_code",
        409,
      ]);

      // Another address can be entered at once, and confirmed.
      await startSignUp(
        member.id,
        typed("second", "second@example.com"),
        deps(at(MINUTE), "222222"),
        appDb
      );
      await confirm(member, "222222", at(MINUTE));
      expect(await rowOf(member)).toMatchObject({
        email: "second@example.com",
        onboardedAt: at(MINUTE),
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
      const member = await started(
        "prober",
        T0,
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

    test("two members who confirm one address at once: one has it", async () => {
      for (let round = 0; round < 5; round++) {
        const email = `both${round}@example.com`;
        const a = await started(`both_a${round}`, T0, "111111", email);
        const b = await started(
          `both_b${round}`,
          T0,
          "111111",
          email.toUpperCase()
        );
        const ended = await outcomes([
          confirm(a, "111111", T0, appDb),
          confirm(b, "111111", T0, secondDb),
        ]);
        expect([...ended].sort()).toEqual(["email_taken", "ok"]);
        const [winner, loser] = ended[0] === "ok" ? [a, b] : [b, a];
        expect((await rowOf(winner)).onboardedAt).toEqual(T0);
        expect(await rowOf(loser)).toMatchObject({
          email: null,
          onboardedAt: null,
          pendingEmail: null,
          emailCodeHash: null,
        });
      }
    });

    test("two confirmations of one member at once: signed up once, and the right code is never counted as a wrong one", async () => {
      for (let round = 0; round < 5; round++) {
        const member = await started(`twice${round}`, T0, "111111");
        const ended = await outcomes([
          confirm(member, "111111", T0, appDb),
          confirm(member, "111111", at(1), secondDb),
        ]);
        expect([...ended].sort()).toEqual(["already_set_up", "ok"]);
        const row = await rowOf(member);
        // Onboarded by the one that went through, and not again by the other.
        expect(row.onboardedAt).toEqual(ended[0] === "ok" ? T0 : at(1));
        expect(row.emailVerifiedAt).toEqual(row.onboardedAt);
        expect(row).toMatchObject({
          email: `${member.handle}@example.com`,
          emailCodeAttempts: 0,
          emailCodeHash: null,
        });
      }
    });

    test("the right code and a wrong one at once: the right one finishes, whichever arrives first", async () => {
      for (let round = 0; round < 6; round++) {
        const member = await started(`mixed${round}`, T0, "111111");
        const right = () => confirm(member, "111111", T0, appDb);
        const wrong = () => confirm(member, "999999", T0, secondDb);
        // Each sent first in turn.
        const [rightEnded, wrongEnded] =
          round % 2 === 0
            ? await outcomes([right(), wrong()])
            : (await outcomes([wrong(), right()])).reverse();
        expect(rightEnded).toBe("ok");
        expect(["wrong_code", "already_set_up"]).toContain(wrongEnded);
        expect(await rowOf(member)).toMatchObject({
          onboardedAt: T0,
          emailCodeAttempts: 0,
        });
      }
    });

    test("wrong guesses that arrive at once are counted one by one: five, and no sixth", async () => {
      const member = await started("flooded", T0, "111111");
      // Someone's step on this member is still on its way: everyone waits.
      const inFlight = await holding(
        (tx) => tx`select id from users where id = ${member.id} for update`
      );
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
      expect((await rowOf(member)).emailCodeAttempts).toBe(
        EMAIL_CODE_MAX_ATTEMPTS
      );
    });

    test("a confirmation waits for a request for a new code that is on its way, and is held against the new code", async () => {
      const member = await started("renewing", T0, "111111");
      const inFlight = await holding(
        (tx) => tx`select id from users where id = ${member.id} for update`
      );
      // A new code for another address, and the old code, at once.
      const asking = startSignUp(
        member.id,
        typed("renewing", "renewed@example.com"),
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
      if (ended[0] === "ok") {
        // The new code first: the old one is a wrong guess against it.
        expect(ended).toEqual(["ok", "wrong_code"]);
        expect(row).toMatchObject({
          email: null,
          onboardedAt: null,
          pendingEmail: "renewed@example.com",
          emailCodeHash: emailCodeHash(
            member.id,
            "renewed@example.com",
            "222222"
          ),
          emailCodeAttempts: 1,
        });
        expect(outbox.map((mail) => mail.to)).toEqual(["renewed@example.com"]);
      } else {
        // The confirmation first: signed up, and no new code is sent.
        expect(ended).toEqual(["already_set_up", "ok"]);
        expect(row).toMatchObject({
          email: "renewing@example.com",
          onboardedAt: at(EMAIL_CODE_RESEND_MS),
          emailCodeHash: null,
        });
        expect(outbox).toEqual([]);
      }
    });

    test("a confirmation that changed no row finished nothing", async () => {
      // What can't happen while each step locks the row: the row is no
      // longer to be confirmed when the confirmation is written. A trigger
      // of this test's stands in for it, and lets that one write pass by.
      const member = await started("vanishing", T0, "111111");
      await owner
        .unsafe(
          `
        create function skip_confirmation() returns trigger language plpgsql as $$
        begin return null; end $$;
        create trigger users_skip_confirmation before update on users for each row
          when (old.x_handle = 'vanishing' and new.onboarded_at is not null)
          execute function skip_confirmation();`
        )
        .simple();
      try {
        expect(await refusal(confirm(member, "111111"))).toEqual([
          "already_set_up",
          409,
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
      expect((await rowOf(member)).onboardedAt).toBeNull();
    });
  });

  describe("what the module sends to the database", () => {
    /** A member's id as a statement names it: any will do, the text is what counts. */
    const id = NOBODY;
    const whereNotOnboarded = and(eq(users.id, id), isNull(users.onboardedAt));
    /**
     * Phase 1's four statements, as packages/db/src/permanence.test.ts
     * records them in `onboard`: the code, the profile, a wrong guess, the
     * confirmation. Since migration 0019 the profile's also writes when the
     * handle was saved (it is freed 7 days later if the sign-up never
     * finishes), the code the waiting address's MAC (T-02-1-V1), and the
     * confirmation the address's MAC and epoch, clearing the waiting one's
     * (proven-email.ts): the same statements otherwise, and the same
     * `where`.
     */
    const phase1 = () => ({
      code: ownerDb
        .update(users)
        .set({
          pendingEmail: "member@example.com",
          pendingEmailMac: "waiting-mac",
          emailCodeHash: "code-hash",
          emailCodeExpiresAt: new Date(T0.getTime() + 600_000),
          emailCodeSentAt: T0,
          emailCodeAttempts: 0,
          updatedAt: T0,
        })
        .where(whereNotOnboarded)
        .toSQL().sql,
      profile: ownerDb
        .update(users)
        .set({
          benchHandle: "member_b",
          benchHandleAt: T0,
          name: "member",
          updatedAt: new Date(),
        })
        .where(whereNotOnboarded)
        .toSQL().sql,
      wrongGuess: ownerDb
        .update(users)
        .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
        .where(eq(users.id, id))
        .toSQL().sql,
      confirmation: ownerDb
        .update(users)
        .set({
          email: "member@example.com",
          emailVerifiedAt: T0,
          emailMac: "mac",
          emailEpoch: 1,
          onboardedAt: T0,
          pendingEmail: null,
          pendingEmailMac: null,
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeAttempts: 0,
          updatedAt: T0,
        })
        .where(whereNotOnboarded)
        .returning({ id: users.id })
        .toSQL().sql,
    });
    /** A row without a code: its five columns as before one was issued, and no waiting address's MAC. */
    const noCode = {
      pendingEmail: null,
      pendingEmailMac: null,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      emailCodeSentAt: null,
      emailCodeAttempts: 0,
      updatedAt: T0,
    };

    test("the handle, the code, a wrong guess and the confirmation are phase 1's statements, with the handle's time and the address's MAC and epoch", async () => {
      const member = await ready("by_the_book");
      statements.length = 0;
      await startSignUp(
        member.id,
        typed("by_the_book"),
        deps(T0, "111111"),
        appDb
      );
      await refusal(
        confirmSignUp(member.id, "999999", { now: () => T0 }, appDb)
      );
      await confirmSignUp(member.id, "111111", { now: () => T0 }, appDb);
      const expected = phase1();
      expect(writes(statements)).toEqual([
        expected.profile,
        expected.code,
        expected.wrongGuess,
        expected.confirmation,
      ]);
      // The same `where` in three of them, and the count by the id alone.
      expect(expected.code).toEndWith(
        'where ("users"."id" = $8 and "users"."onboarded_at" is null)'
      );
      expect(expected.wrongGuess).toBe(
        'update "users" set "email_code_attempts" = "users"."email_code_attempts" + 1 where "users"."id" = $1'
      );
    });

    test("a code is taken back with the same `where`: after a mail that didn't go out, only that mail's code", async () => {
      const member = await ready("taken_back");
      statements.length = 0;
      await refusal(
        startSignUp(
          member.id,
          typed("taken_back"),
          deps(T0, "111111", async () => false),
          appDb
        )
      );
      expect(writes(statements).at(-1)).toBe(
        ownerDb
          .update(users)
          .set(noCode)
          .where(
            and(
              eq(users.id, id),
              isNull(users.onboardedAt),
              eq(users.emailCodeHash, "the hash")
            )
          )
          .toSQL().sql
      );
      expect(statements.at(-1)?.params).toEqual([
        null,
        null,
        null,
        null,
        null,
        0,
        T0.toISOString(),
        member.id,
        emailCodeHash(member.id, "taken_back@example.com", "111111"),
      ]);

      await finished("taken_back_holder", "taken.back@example.com");
      await startSignUp(
        member.id,
        typed("taken_back", "taken.back@example.com"),
        deps(T0, "222222"),
        appDb
      );
      statements.length = 0;
      await refusal(
        confirmSignUp(member.id, "222222", { now: () => T0 }, appDb)
      );
      expect(writes(statements)).toEqual([
        phase1().confirmation,
        ownerDb.update(users).set(noCode).where(whereNotOnboarded).toSQL().sql,
      ]);
    });

    test("no statement reads or writes a wallet, and none takes a member's whole row", async () => {
      const member = await ready("walletless");
      statements.length = 0;
      await onboardingState(member.id, T0, appDb);
      await hasAcceptedTerms(member.id, TERMS_VERSION, appDb);
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      await startSignUp(
        member.id,
        typed("walletless"),
        deps(T0, "111111"),
        appDb
      );
      await refusal(
        confirmSignUp(member.id, "999999", { now: () => T0 }, appDb)
      );
      await confirmSignUp(member.id, "111111", { now: () => T0 }, appDb);
      await onboardingState(member.id, T0, appDb);
      expect(statements.length).toBeGreaterThan(8);
      for (const { query } of statements) {
        expect(query).not.toContain("wallet");
        expect(query).not.toContain("*");
        expect(query).not.toContain("x_user_id");
        expect(query).not.toContain("token_number");
      }
      // Only this member's row and their acceptances are ever named.
      for (const { query } of statements)
        expect(query).toMatch(/"users"|"terms_acceptances"/);
    });

    test("a write that fails for another reason is a failure, not a handle or an address that is taken", async () => {
      const member = await ready("misread");
      // Two triggers of this test's: one fails the statement that saves a
      // certain handle, one the statement that confirms this member.
      await owner
        .unsafe(
          `
        create function fail_misread() returns trigger language plpgsql as $$
        begin raise exception 'the test made this fail' using errcode = 'BT002'; end $$;
        create trigger users_fail_misread_handle before update on users for each row
          when (new.bench_handle = 'misread_fails')
          execute function fail_misread();
        create trigger users_fail_misread_confirm before update on users for each row
          when (old.x_handle = 'misread' and new.onboarded_at is not null)
          execute function fail_misread();`
        )
        .simple();
      const failure = async (call: Promise<unknown>) => {
        const error = await call.then(
          () => null,
          (thrown: unknown) => thrown
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(OnboardingError);
        return (error as Error).message;
      };
      try {
        const fresh = await rowOf(member);
        expect(
          await failure(
            startSignUp(member.id, typed("misread_fails"), deps(T0), appDb)
          )
        ).toBe("onboarding: the database failed (BT002)");
        expect(await rowOf(member)).toEqual(fresh);

        await startSignUp(
          member.id,
          typed("misread"),
          deps(T0, "111111"),
          appDb
        );
        const waitingRow = await rowOf(member);
        expect(
          await failure(
            confirmSignUp(member.id, "111111", { now: () => T0 }, appDb)
          )
        ).toBe("onboarding: the database failed (BT002)");
        // The code is still there: nothing was said about the address, and nothing ended.
        expect(await rowOf(member)).toEqual(waitingRow);
      } finally {
        await owner
          .unsafe(
            `
          drop trigger users_fail_misread_handle on users;
          drop trigger users_fail_misread_confirm on users;
          drop function fail_misread();`
          )
          .simple();
      }
      // Without the triggers the same code goes through.
      await confirmSignUp(member.id, "111111", { now: () => T0 }, appDb);
      expect((await rowOf(member)).onboardedAt).toEqual(T0);
    });

    test("what fails in the database is passed on without the database's words", async () => {
      const member = await ready("unlucky");
      const before = await rowOf(member);
      const other = await ready("unlucky_clear");
      // Two triggers of this test's. One fails the statement that stores a
      // code for a certain address: its parameters are the address and the
      // code's hash. One fails the statement that takes a certain member's
      // code back: its parameters are the member's id and the code's hash.
      await owner
        .unsafe(
          `
        create function fail_for_test() returns trigger language plpgsql as $$
        begin raise exception 'the test made this fail for % of %', new.pending_email, new.id
          using errcode = 'BT001'; end $$;
        create trigger users_fail_for_test before update on users for each row
          when (new.pending_email = 'unlucky@example.com')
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
        expect(error).not.toBeInstanceOf(OnboardingError);
        const failure = error as Error;
        expect(failure.message).toBe("onboarding: the database failed (BT001)");
        expect(failure.cause).toBeUndefined();
        return `${String(failure)} ${failure.stack} ${JSON.stringify(failure)} ${Object.keys(failure).join(" ")}`;
      };
      try {
        outbox.length = 0;
        const said = await failed(
          startSignUp(member.id, typed("unlucky"), deps(T0, "111111"), appDb)
        );
        for (const secret of [
          "unlucky@example.com",
          "The unlucky",
          emailCodeHash(member.id, "unlucky@example.com", "111111"),
          member.id,
          "pending_email",
        ])
          expect(said).not.toContain(secret);
        // The handle written before it in the same transaction went with it.
        expect(await rowOf(member)).toEqual(before);
        expect(outbox).toEqual([]);

        // The code that can't be taken back after its mail didn't go out.
        const saidOfClearing = await failed(
          startSignUp(
            other.id,
            typed("unlucky_clear"),
            deps(T0, "222222", async () => false),
            appDb
          )
        );
        for (const secret of [
          "unlucky_clear@example.com",
          emailCodeHash(other.id, "unlucky_clear@example.com", "222222"),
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
      const calls: Array<() => Promise<unknown>> = [
        () => hasAcceptedTerms(member.id, TERMS_VERSION, goneDb),
        () => acceptTerms(member.id, TERMS_VERSION, goneDb),
        () => onboardingState(member.id, T0, goneDb),
        () => startSignUp(member.id, typed("unlucky"), deps(T0), goneDb),
        () => confirmSignUp(member.id, "111111", { now: () => T0 }, goneDb),
      ];
      for (const call of calls) {
        const thrown = await call().then(
          () => null,
          (reason: unknown) => reason
        );
        expect(thrown).toBeInstanceOf(Error);
        expect(thrown).not.toBeInstanceOf(OnboardingError);
        expect((thrown as Error).message).toBe(
          "onboarding: the database failed (CONNECTION_ENDED)"
        );
        expect((thrown as Error).cause).toBeUndefined();
      }
    });
  });

  describe("where a member stands", () => {
    test("stage by stage, from the first sign-in to the confirmed address", async () => {
      const member = await addMember("stages", { xName: "Stages on X" });
      const profile = {
        benchHandle: null,
        name: null,
        xHandle: "stages",
        xName: "Stages on X",
      };
      const noCode = {
        pendingEmail: null,
        codeExpiresAt: null,
        resendAt: null,
      };

      // Signed in with X, nothing else yet.
      expect(await onboardingState(member.id, T0, appDb)).toEqual({
        terms: { version: TERMS_VERSION, accepted: false },
        onboarded: false,
        profile,
        ...noCode,
      });

      // The terms accepted.
      await acceptTerms(member.id, TERMS_VERSION, appDb);
      const accepted = { version: TERMS_VERSION, accepted: true };
      expect(await onboardingState(member.id, T0, appDb)).toEqual({
        terms: accepted,
        onboarded: false,
        profile,
        ...noCode,
      });

      // A handle and a name saved, and a code on its way.
      await startSignUp(
        member.id,
        {
          benchHandle: "stages.b",
          name: "Stages B",
          email: "Stages@Example.com",
        },
        deps(T0, "111111"),
        appDb
      );
      const saved = { ...profile, benchHandle: "stages.b", name: "Stages B" };
      const waitingFor = {
        terms: accepted,
        onboarded: false,
        profile: saved,
        pendingEmail: "Stages@Example.com",
        codeExpiresAt: unix(T0) + 600,
        resendAt: unix(T0) + 60,
      };
      expect(await onboardingState(member.id, T0, appDb)).toEqual(waitingFor);
      // The same until the code expires, also once another may be asked for.
      for (const ms of [
        30 * SECOND,
        EMAIL_CODE_RESEND_MS,
        EMAIL_CODE_TTL_MS - 1,
      ])
        expect(await onboardingState(member.id, at(ms), appDb)).toEqual(
          waitingFor
        );

      // An expired code is no code: the handle and the name stay.
      for (const ms of [EMAIL_CODE_TTL_MS, EMAIL_CODE_TTL_MS + MINUTE])
        expect(await onboardingState(member.id, at(ms), appDb)).toEqual({
          terms: accepted,
          onboarded: false,
          profile: saved,
          ...noCode,
        });

      // A new code, a wrong guess (which changes nothing here), then the right one.
      const later = at(20 * MINUTE);
      await startSignUp(
        member.id,
        {
          benchHandle: "stages.b",
          name: "Stages B",
          email: "stages@example.com",
        },
        deps(later, "222222"),
        appDb
      );
      await confirmSignUp(
        member.id,
        "999999",
        { now: () => later },
        appDb
      ).catch(() => {});
      expect(await onboardingState(member.id, later, appDb)).toEqual({
        ...waitingFor,
        pendingEmail: "stages@example.com",
        codeExpiresAt: unix(later) + 600,
        resendAt: unix(later) + 60,
      });
      await confirmSignUp(member.id, "222222", { now: () => later }, appDb);
      expect(await onboardingState(member.id, later, appDb)).toEqual({
        terms: accepted,
        onboarded: true,
        profile: saved,
        ...noCode,
      });
    });

    test("times are whole seconds, rounded to the safe side: the code's end down, the next code's start up", async () => {
      const member = await started("fractions", at(400), "111111");
      const state = await onboardingState(member.id, at(400), appDb);
      // Sent at 12:00:00.4: it expires at 12:10:00.4, and another may be
      // asked for at 12:01:00.4.
      expect(state?.codeExpiresAt).toBe(unix(T0) + 600);
      expect(state?.resendAt).toBe(unix(T0) + 61);
    });

    test("a member of phase 1: onboarded, and still to accept these terms", async () => {
      const member = await addMember("veteran", {
        xName: null,
        benchHandle: "veteran",
        name: "Veteran",
        email: "veteran@example.com",
        emailVerifiedAt: T0,
        onboardedAt: T0,
      });
      expect(await onboardingState(member.id, T0, appDb)).toEqual({
        terms: { version: TERMS_VERSION, accepted: false },
        onboarded: true,
        profile: {
          benchHandle: "veteran",
          name: "Veteran",
          xHandle: "veteran",
          xName: null,
        },
        pendingEmail: null,
        codeExpiresAt: null,
        resendAt: null,
      });
      // An older version's acceptance isn't this one's.
      await ownerDb
        .insert(termsAcceptances)
        .values({ userId: member.id, version: OLD_TERMS });
      expect(
        (await onboardingState(member.id, T0, appDb))?.terms.accepted
      ).toBe(false);
      // Nor is anybody else's.
      const other = await ready("veteran_friend");
      expect((await onboardingState(other.id, T0, appDb))?.terms.accepted).toBe(
        true
      );
      expect(
        (await onboardingState(member.id, T0, appDb))?.terms.accepted
      ).toBe(false);
    });

    test("a code is waiting only while every part of it is there, Bench's mark on its address included, and never for a member who has finished (T-02-1-V1)", async () => {
      const whole = {
        pendingEmail: "parts@example.com",
        emailCodeHash: someCodeHash("111111"),
        emailCodeExpiresAt: at(EMAIL_CODE_TTL_MS),
        emailCodeSentAt: T0,
      };
      /** The mark Bench writes with a code it mails to `parts@example.com` at T0. */
      const marked = async (member: { id: string }) =>
        ownerDb
          .update(users)
          .set({
            pendingEmailMac: pendingEmailMacOf(
              member.id,
              "parts@example.com",
              T0
            ),
          })
          .where(eq(users.id, member.id));
      const none = { pendingEmail: null, codeExpiresAt: null, resendAt: null };
      for (const [handle, columns] of [
        ["parts_no_address", { ...whole, pendingEmail: null }],
        ["parts_no_hash", { ...whole, emailCodeHash: null }],
        ["parts_no_expiry", { ...whole, emailCodeExpiresAt: null }],
        ["parts_finished", { ...whole, onboardedAt: T0 }],
        // A code without the time it was sent: Bench's mark covers that
        // time, and Bench writes it with every code.
        ["parts_unsent", { ...whole, emailCodeSentAt: null }],
      ] as const) {
        const member = await addMember(handle, columns);
        await marked(member);
        expect(await onboardingState(member.id, T0, appDb)).toMatchObject(none);
      }
      // Every part, but no mark of Bench's on the address: a writer's.
      const unmarked = await addMember("parts_unmarked", whole);
      expect(await onboardingState(unmarked.id, T0, appDb)).toMatchObject(none);
      const member = await addMember("parts_whole", whole);
      await marked(member);
      expect(await onboardingState(member.id, T0, appDb)).toMatchObject({
        pendingEmail: "parts@example.com",
        codeExpiresAt: unix(T0) + 600,
        resendAt: unix(T0) + 60,
      });
    });

    test("the answer holds these fields and nothing else of the member's row", async () => {
      const member = await started("private", T0, "111111");
      const state = await onboardingState(member.id, T0, appDb);
      expect(Object.keys(state!).sort()).toEqual([
        "codeExpiresAt",
        "onboarded",
        "pendingEmail",
        "profile",
        "resendAt",
        "terms",
      ]);
      expect(Object.keys(state!.profile).sort()).toEqual([
        "benchHandle",
        "name",
        "xHandle",
        "xName",
      ]);
      const sent = JSON.stringify(state);
      for (const secret of [
        member.id,
        emailCodeHash(member.id, "private@example.com", "111111"),
        "sealed-wallet",
        "lookup-hash",
        "x_private",
      ])
        expect(sent).not.toContain(secret);
    });

    test("nobody, for a member the database doesn't have or an id that is none", async () => {
      statements.length = 0;
      for (const id of ["not-an-id", "", "'; drop table users; --"])
        expect(await onboardingState(id, T0, appDb)).toBeNull();
      // Never asked of the database.
      expect(statements).toEqual([]);
      expect(await onboardingState(NOBODY, T0, appDb)).toBeNull();
    });
  });

  describe("through the routes, with this server's own dependencies", () => {
    /**
     * The dependencies the route files pass (onboarding-runtime.ts), on this
     * test's database: the server's clock, its codes, its mailer (a dev
     * build's outbox here) and its limits. The member is the one a session
     * in this database names; only the cookie that carries the session's
     * token is taken as read.
     */
    async function routesFor(member: Member, withPasskey = true) {
      const token = await insertSession(
        member.id,
        new Date(Date.now() + 60 * MINUTE),
        appDb
      );
      const routes = onboardingDependencies({
        database: appDb,
        sessionUser: () => findSessionUser(token, appDb),
      });
      // The member's passkey, as if made at sign-in: the sign-up's address asks for it.
      if (withPasskey) {
        const credential = await createSoftwareCredential(
          serverEnv.PASSKEY_ORIGIN
        );
        await appDb.transaction((tx) =>
          insertPasskey(tx, {
            userId: member.id,
            credentialId: base64url(credential.credentialId),
            publicKey: credential.publicKey,
            transports: ["internal"],
            activatesAt: null,
            createdAt: new Date(),
          })
        );
        passkeyOf.set(routes, { memberId: member.id, credential });
      }
      return routes;
    }
    /** Each member's passkey, by the routes made for them. */
    const passkeyOf = new Map<
      OnboardingHandlerDependencies,
      { memberId: string; credential: SoftwareCredential }
    >();
    /** A passkey's answer over the challenge Bench makes for `email`, for `memberId`. */
    async function approvalFor(
      memberId: string,
      credential: SoftwareCredential,
      email: string
    ) {
      const options = await settingsOptions(
        { ...(await passkeyFlowDependencies()), database: appDb },
        memberId,
        { purpose: "email", email }
      );
      if (options.purpose !== "email")
        throw new Error("email options expected");
      return {
        challenge: options.options.challenge,
        approval: toAssertionJSON({
          credentialId: credential.credentialId,
          ...(await credential.assert(
            fromBase64url(options.options.challenge)
          )),
        }),
      };
    }
    /** The sign-up's form, approved by the member's passkey for exactly its address. */
    async function profilePost(
      routes: OnboardingHandlerDependencies,
      body: { benchHandle: string; name: string; email: string }
    ) {
      const owner = passkeyOf.get(routes);
      if (!owner) throw new Error("these routes have no passkey");
      const { approval } = await approvalFor(
        owner.memberId,
        owner.credential,
        body.email
      );
      return post("profile", { ...body, approval });
    }
    const get = () => new Request(`${TEST_APP_ORIGIN}/api/onboarding`);
    const post = (path: string, body: unknown) =>
      new Request(`${TEST_APP_ORIGIN}/api/onboarding/${path}`, {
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
      expect(mail).toEqual(confirmationCodeMail({ to: address, code: code! }));
      return code!;
    };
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
    /** Every code the server made in these tests. */
    const codes: string[] = [];

    test("the terms, a handle and a mailed code, a wrong guess, then the right code", async () => {
      const member = await addMember("routed", { xName: "Routed on X" });
      const deps = await routesFor(member);
      const address = "Routed@Routes.Example";
      const typedProfile = {
        benchHandle: " @Routed.B ",
        name: "Routed B",
        email: address,
      };
      const lines = await logged(async () => {
        const fresh = {
          terms: { version: TERMS_VERSION, accepted: false },
          onboarded: false,
          profile: {
            benchHandle: null,
            name: null,
            xHandle: "routed",
            xName: "Routed on X",
          },
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        };
        expect(await answer(await handleOnboardingState(get(), deps))).toEqual([
          200,
          fresh,
        ]);

        // A handle before the terms: refused, and nothing is mailed.
        const early = await answer(
          await handleSignUpProfile(await profilePost(deps, typedProfile), deps)
        );
        expect([early[0], early[1].error.code]).toEqual([
          403,
          "terms_not_accepted",
        ]);
        expect(mailsTo(address)).toEqual([]);

        const accepted = {
          ...fresh,
          terms: { ...fresh.terms, accepted: true },
        };
        expect(
          await answer(
            await handleAcceptTerms(
              post("terms", { version: TERMS_VERSION }),
              deps
            )
          )
        ).toEqual([200, accepted]);

        const before = nowSeconds();
        const [status, waitingFor] = await answer(
          await handleSignUpProfile(await profilePost(deps, typedProfile), deps)
        );
        const after = nowSeconds();
        expect(status).toBe(200);
        expect(waitingFor).toEqual({
          ...accepted,
          profile: {
            ...fresh.profile,
            benchHandle: "routed.b",
            name: "Routed B",
          },
          pendingEmail: address,
          codeExpiresAt: expect.any(Number),
          resendAt: expect.any(Number),
        });
        // By the server's own clock: ten minutes, and one minute, from now.
        expect(waitingFor.codeExpiresAt).toBeGreaterThanOrEqual(before + 600);
        expect(waitingFor.codeExpiresAt).toBeLessThanOrEqual(after + 600);
        expect(waitingFor.resendAt).toBeGreaterThanOrEqual(before + 60);
        expect(waitingFor.resendAt).toBeLessThanOrEqual(after + 61);

        // The server's mailer got one mail, with a code of the server's own.
        expect(mailsTo(address)).toHaveLength(1);
        const code = codeMailedTo(address);
        codes.push(code);
        expect((await rowOf(member)).emailCodeHash).toBe(
          emailCodeHash(member.id, address, code)
        );

        // At once again: not yet, and no second mail.
        const [tooSoon, wait] = await answer(
          await handleSignUpProfile(await profilePost(deps, typedProfile), deps)
        );
        expect([tooSoon, wait.error.code]).toEqual([429, "code_just_sent"]);
        expect(wait.error.retryAfterSeconds).toBeGreaterThanOrEqual(45);
        expect(wait.error.retryAfterSeconds).toBeLessThanOrEqual(60);
        expect(mailsTo(address)).toHaveLength(1);

        const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
        const guessed = await answer(
          await handleConfirmEmail(post("confirm", { code: wrong }), deps)
        );
        expect([guessed[0], guessed[1].error.code]).toEqual([
          400,
          "wrong_code",
        ]);

        const finishedState = {
          ...accepted,
          onboarded: true,
          profile: waitingFor.profile,
        };
        expect(
          await answer(
            await handleConfirmEmail(
              post("confirm", { code: `${code.slice(0, 3)} ${code.slice(3)}` }),
              deps
            )
          )
        ).toEqual([200, finishedState]);
        expect(await answer(await handleOnboardingState(get(), deps))).toEqual([
          200,
          finishedState,
        ]);

        const row = await rowOf(member);
        expect(row).toMatchObject({
          benchHandle: "routed.b",
          name: "Routed B",
          email: address,
          pendingEmail: null,
          emailCodeHash: null,
          emailCodeAttempts: 0,
        });
        expect(row.onboardedAt).toEqual(row.emailVerifiedAt);
        expect(Math.abs(row.onboardedAt!.getTime() - Date.now())).toBeLessThan(
          MINUTE
        );
      });
      // One fixed line per refusal: a route's name and a code, nothing typed.
      expect(lines).toEqual([
        "[onboarding] profile refused: terms_not_accepted",
        "[onboarding] profile refused: code_just_sent",
        "[onboarding] confirm refused: wrong_code",
      ]);
    });

    test("the member is whoever the session names: without one, or with one that names nobody, the routes answer 401", async () => {
      const member = await ready("routed_session");
      const nobody = [
        onboardingDependencies({
          database: appDb,
          sessionUser: () => findSessionUser(undefined, appDb),
        }),
        onboardingDependencies({
          database: appDb,
          sessionUser: () => findSessionUser("no-such-token", appDb),
        }),
      ];
      const lines = await logged(async () => {
        for (const deps of nobody) {
          expect((await handleOnboardingState(get(), deps)).status).toBe(401);
          expect(
            (
              await handleAcceptTerms(
                post("terms", { version: TERMS_VERSION }),
                deps
              )
            ).status
          ).toBe(401);
        }
        // The session's member, and nobody else: another member's session
        // shows that member, whatever the two have in common.
        const other = await addMember("routed_session_other");
        const [, mine] = await answer(
          await handleOnboardingState(get(), await routesFor(member))
        );
        const [, theirs] = await answer(
          await handleOnboardingState(get(), await routesFor(other))
        );
        expect([mine.profile.xHandle, mine.terms.accepted]).toEqual([
          "routed_session",
          true,
        ]);
        expect([theirs.profile.xHandle, theirs.terms.accepted]).toEqual([
          "routed_session_other",
          false,
        ]);
      });
      expect(lines).toEqual([]);
    });

    test("the server's own clock decides when a code has run out", async () => {
      const member = await ready("routed_late");
      const deps = await routesFor(member);
      const address = "late@routes.example";
      const typedProfile = {
        benchHandle: "routed_late",
        name: "Routed Late",
        email: address,
      };
      const lines = await logged(async () => {
        await handleSignUpProfile(await profilePost(deps, typedProfile), deps);
        const first = codeMailedTo(address);
        codes.push(first);
        // As if it had been sent eleven minutes ago.
        await ownerDb
          .update(users)
          .set({
            emailCodeSentAt: new Date(Date.now() - 11 * MINUTE),
            emailCodeExpiresAt: new Date(Date.now() - MINUTE),
          })
          .where(eq(users.id, member.id));

        const [, state] = await answer(
          await handleOnboardingState(get(), deps)
        );
        expect(state).toMatchObject({
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        });
        const [status, body] = await answer(
          await handleConfirmEmail(post("confirm", { code: first }), deps)
        );
        expect([status, body.error.code]).toEqual([410, "code_expired"]);

        // A new one goes out at once, and is the one that counts.
        const [again, waitingFor] = await answer(
          await handleSignUpProfile(await profilePost(deps, typedProfile), deps)
        );
        expect([again, waitingFor.pendingEmail]).toEqual([200, address]);
        expect(mailsTo(address)).toHaveLength(2);
        const second = codeMailedTo(address);
        codes.push(second);
        const [done, finishedState] = await answer(
          await handleConfirmEmail(post("confirm", { code: second }), deps)
        );
        expect([done, finishedState.onboarded]).toEqual([200, true]);
      });
      expect(lines).toEqual(["[onboarding] confirm refused: code_expired"]);
    });

    test("an address that is another member's: mailed like any other, and said only to whoever enters its code", async () => {
      await finished("routed_holder", "held@routes.example");
      const member = await ready("routed_second");
      const deps = await routesFor(member);
      const lines = await logged(async () => {
        const [status, waitingFor] = await answer(
          await handleSignUpProfile(
            await profilePost(deps, {
              benchHandle: "routed_second",
              name: "Routed Second",
              email: "Held@Routes.Example",
            }),
            deps
          )
        );
        expect([status, waitingFor.pendingEmail]).toEqual([
          200,
          "Held@Routes.Example",
        ]);
        const code = codeMailedTo("Held@Routes.Example");
        codes.push(code);
        const [refused, body] = await answer(
          await handleConfirmEmail(post("confirm", { code }), deps)
        );
        expect([refused, body.error]).toEqual([
          409,
          {
            code: "email_taken",
            message:
              "That email address is already used on Bench. Use another one.",
          },
        ]);
        // The handle and the name are kept, and the address is asked for again.
        const [, state] = await answer(
          await handleOnboardingState(get(), deps)
        );
        expect(state).toMatchObject({
          onboarded: false,
          profile: { benchHandle: "routed_second", name: "Routed Second" },
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        });
      });
      expect(lines).toEqual(["[onboarding] confirm refused: email_taken"]);
    });

    test("the sixth mail to one address within the hour is held back, whoever asks: answered as a mail that couldn't be sent, and no code waits", async () => {
      const address = "Aimed.At@routes.example";
      const form = (asker: number, deps: OnboardingHandlerDependencies) =>
        profilePost(deps, {
          benchHandle: `aimer_${asker}`,
          name: "An Aimer",
          // The same mailbox, however it is capitalized.
          email: asker % 2 ? address.toUpperCase() : address,
        });
      const lines = await logged(async () => {
        // Five accounts, each with its own limits, aim at one mailbox.
        for (let asker = 0; asker < 5; asker++) {
          const deps = await routesFor(await ready(`aimer_${asker}`));
          const [status] = await answer(
            await handleSignUpProfile(await form(asker, deps), deps)
          );
          expect(status).toBe(200);
        }
        const deps = await routesFor(await ready("aimer_5"));
        const [status, body] = await answer(
          await handleSignUpProfile(await form(5, deps), deps)
        );
        expect([status, body.error.code]).toEqual([503, "mail_unavailable"]);
        // The handle and the name are kept; no code waits for an address.
        const [, state] = await answer(
          await handleOnboardingState(get(), deps)
        );
        expect(state).toMatchObject({
          onboarded: false,
          profile: { benchHandle: "aimer_5", name: "An Aimer" },
          pendingEmail: null,
          codeExpiresAt: null,
          resendAt: null,
        });
      });
      expect(
        devMailOutbox
          .newest()
          .filter((mail) => mail.to.toLowerCase() === address.toLowerCase())
      ).toHaveLength(5);
      // Fixed lines: the count that held it back, never the address.
      expect(lines).toEqual([
        "[onboarding] code mail held back: address_limit",
        "[onboarding] profile refused: mail_unavailable",
      ]);
    });

    test("a copy of the session alone can't set the address a lost passkey's code goes to: without the member's passkey nothing is written or mailed (T8)", async () => {
      const member = await ready("copied");
      const deps = await routesFor(member);
      const owner = passkeyOf.get(deps)!;
      const address = "taker@copied.example";
      const form = { benchHandle: "copied", name: "Copied", email: address };
      const refusedWith = async (body: unknown) => {
        const [status, refused] = await answer(
          await handleSignUpProfile(post("profile", body), deps)
        );
        return [status, refused.error.code];
      };
      const lines = await logged(async () => {
        // The copied cookie posts the form as it stands: no approval, or none.
        expect(await refusedWith(form)).toEqual([403, "passkey_needed"]);
        expect(await refusedWith({ ...form, approval: null })).toEqual([
          403,
          "passkey_needed",
        ]);
        // Another passkey's answer over the member's challenge for it.
        const takers = await createSoftwareCredential(serverEnv.PASSKEY_ORIGIN);
        const { approval: byTaker } = await approvalFor(
          member.id,
          takers,
          address
        );
        expect(await refusedWith({ ...form, approval: byTaker })).toEqual([
          401,
          "wrong_passkey",
        ]);
        // The member's own answer, but for another address.
        const { approval: forAnother } = await approvalFor(
          member.id,
          owner.credential,
          "copied@member.example"
        );
        expect(await refusedWith({ ...form, approval: forAnother })).toEqual([
          403,
          "passkey_needed",
        ]);
      });
      expect(mailsTo(address)).toEqual([]);
      const row = await rowOf(member);
      expect([row.email, row.pendingEmail, row.benchHandle]).toEqual([
        null,
        null,
        null,
      ]);
      expect(lines).toEqual([
        "[onboarding] profile refused: passkey_needed",
        "[onboarding] profile refused: passkey_needed",
        "[onboarding] profile refused: wrong_passkey",
        "[onboarding] profile refused: passkey_needed",
      ]);
    });

    test("a refused answer's challenge stays used: the same challenge can't be answered again (H-30)", async () => {
      const member = await ready("reused");
      const deps = await routesFor(member);
      const owner = passkeyOf.get(deps)!;
      const form = {
        benchHandle: "reused",
        name: "Reused",
        email: "reused@routes.example",
      };
      const { challenge, approval } = await approvalFor(
        member.id,
        owner.credential,
        form.email
      );
      const forger = await createSoftwareCredential(serverEnv.PASSKEY_ORIGIN);
      const forged = toAssertionJSON({
        credentialId: owner.credential.credentialId,
        ...(await forger.assert(fromBase64url(challenge))),
      });
      await logged(async () => {
        const [first, refused] = await answer(
          await handleSignUpProfile(
            post("profile", { ...form, approval: forged }),
            deps
          )
        );
        expect([first, refused.error.code]).toEqual([401, "wrong_passkey"]);
        // The member's own answer over that challenge: it was spent.
        const [second, again] = await answer(
          await handleSignUpProfile(
            post("profile", { ...form, approval }),
            deps
          )
        );
        expect([second, again.error.code]).toEqual([403, "passkey_needed"]);
      });
      expect(mailsTo(form.email)).toEqual([]);
      // A new challenge, answered by the member: the code goes out.
      const [status] = await answer(
        await handleSignUpProfile(await profilePost(deps, form), deps)
      );
      expect(status).toBe(200);
      expect(mailsTo(form.email)).toHaveLength(1);
    });

    test("a member carried over from phase 1 without a passkey makes one first: the address can't be approved until then", async () => {
      const member = await ready("carried_over");
      const deps = await routesFor(member, false);
      // No challenge for an approval: their passkey is made at sign-in, after X.
      let options: unknown;
      try {
        options = await settingsOptions(
          { ...(await passkeyFlowDependencies()), database: appDb },
          member.id,
          { purpose: "email", email: "carried.over@routes.example" }
        );
      } catch (error) {
        options = (error as { code?: string }).code;
      }
      expect(options).toBe("no_passkey");
      await logged(async () => {
        const [status, body] = await answer(
          await handleSignUpProfile(
            post("profile", {
              benchHandle: "carried_over",
              name: "Phase One",
              email: "carried.over@routes.example",
            }),
            deps
          )
        );
        expect([status, body.error.code]).toEqual([403, "passkey_needed"]);
        expect(body.error.message).toContain(
          "sign out and sign in with X again first"
        );
      });
      expect(mailsTo("carried.over@routes.example")).toEqual([]);
    });

    test("a Settings step that takes the member's passkeys lock while the sign-up's email step holds their row doesn't make the two wait on each other", async () => {
      // The sign-up locks the member's row, then takes their passkeys lock for the approval
      // (passkey-flows.ts: checkEmailApproval). A Settings step at that moment takes the passkeys
      // lock first, then writes a row that names the member, whose key check takes a share of the
      // member's row. With the row locked FOR UPDATE that share waits for the sign-up, which waits
      // for the passkeys lock: Postgres ends one of them (40P01). FOR NO KEY UPDATE lets it by.
      const member = await ready("both_at_once");
      const routes = await routesFor(member);
      const { credential } = passkeyOf.get(routes)!;
      const form = typed("both_at_once");
      const { approval } = await approvalFor(member.id, credential, form.email);
      const flows = await passkeyFlowDependencies();
      // The Settings step's own connection, to see whether it waits for a lock.
      const [{ pid }] = (await secondDb.execute(
        sql`select pg_backend_pid() as pid`
      )) as unknown as { pid: number }[];
      let settingsStep: Promise<unknown> = Promise.resolve();
      let settingsDone = false;
      const signUp = startSignUp(
        member.id,
        form,
        {
          ...deps(new Date()),
          approve: async (tx, address) => {
            // The row is locked now: the Settings step comes in...
            settingsStep = settingsOptions(
              { ...flows, database: secondDb },
              member.id,
              { purpose: "stop" }
            ).finally(() => {
              settingsDone = true;
            });
            // ...and gets its passkeys lock and its write in, or waits for a lock.
            for (let tries = 0; !settingsDone; tries++) {
              if (tries === 400)
                throw new Error("the Settings step neither ended nor waited");
              const [row] = await owner`
                select wait_event_type as waits from pg_stat_activity where pid = ${pid}`;
              if (row?.waits === "Lock") break;
              await new Promise((resolve) => setTimeout(resolve, 25));
            }
            await checkEmailApproval(
              { ...flows, database: appDb },
              tx,
              member.id,
              approval,
              address
            );
          },
        },
        appDb
      );
      const [signedUp] = await Promise.allSettled([signUp]);
      const [settings] = await Promise.allSettled([settingsStep]);
      expect([signedUp.status, settings.status]).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      const row = await rowOf(member);
      expect([row.benchHandle, row.pendingEmail]).toEqual([
        "both_at_once",
        form.email,
      ]);
    }, 30_000);

    test("the server's codes are not one and the same", () => {
      // Four codes of a million: all alike once in a million million million runs.
      expect(codes).toHaveLength(4);
      expect(new Set(codes).size).toBeGreaterThan(1);
    });
  });

  describe("finishing sign-up puts the member's token file up ahead", () => {
    /** The runtime's dependencies with a test's `after` and file upload, and what they were asked. */
    function routes(prepare: (memberId: string) => Promise<unknown>) {
      const tasks: Array<() => Promise<void>> = [];
      const deps = onboardingDependencies({
        database: appDb,
        after: (task) => tasks.push(task),
        prepareTokenFile: prepare,
      });
      return { deps, tasks };
    }

    test("after the answer, once: the file of the member who finished", async () => {
      const prepared: string[] = [];
      const { deps, tasks } = routes(async (id) => {
        prepared.push(id);
      });
      const member = await started("filer_1", new Date());
      await deps.confirmSignUp(member.id, "482913");
      // Nothing yet: it runs once the answer is out.
      expect(prepared).toEqual([]);
      expect(tasks).toHaveLength(1);
      await tasks[0]();
      expect(prepared).toEqual([member.id]);
    });

    test("a refused code finishes nothing, and puts nothing up", async () => {
      const { deps, tasks } = routes(async () => {
        throw new Error("never asked");
      });
      const member = await started("filer_2", new Date());
      const refused = await deps.confirmSignUp(member.id, "000000").then(
        () => null,
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(OnboardingError);
      expect(tasks).toEqual([]);
    });

    test("a file that can't go up never fails the sign-up, and its log line names only the kind", async () => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const member = await started("filer_3", new Date());
        const failing = routes(async () => {
          throw new TokenFilesNotConfiguredError();
        });
        await failing.deps.confirmSignUp(member.id, "482913");
        await failing.tasks[0]();
        const other = await started("filer_4", new Date());
        const broken = routes(async (id) => {
          throw new Error(`upload of ${id} failed at https://arweave.net/x`);
        });
        await broken.deps.confirmSignUp(other.id, "482913");
        await broken.tasks[0]();
        expect(logged.mock.calls).toEqual([
          ["[onboarding] token file not prepared: not_configured"],
          ["[onboarding] token file not prepared: error"],
        ]);
        // Both finished signing up all the same.
        for (const each of [member, other]) {
          const [row] = await ownerDb
            .select({ onboardedAt: users.onboardedAt })
            .from(users)
            .where(eq(users.id, each.id));
          expect(row.onboardedAt).not.toBeNull();
        }
      } finally {
        logged.mockRestore();
      }
    });
  });
});
