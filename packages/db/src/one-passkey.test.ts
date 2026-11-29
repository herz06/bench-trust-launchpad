/**
 * Migration 0019 against a real Postgres (one passkey per member, decided 2026-11-28, and the
 * verification round's N-02, N-04, N-19, N-24 and the Bench handles' rules): what the database now
 * holds for every role, and what it leaves to the app's keys.
 *
 * - the database: one active passkey per member (the extras of a member who had several end as
 *   removed, the oldest kept); a member's row keeps its id, token number and creation time, so no
 *   two rows' ids can be swapped, in either order the rows are changed; the session epoch only
 *   grows; the address's epoch only moves on, one at a time (the follow-up round's F-R-H-08-V2); a
 *   finished sign-up stays finished (the re-check round's T-02-1-V1); what a handle reads as is
 *   computed from it, and not unique.
 * - the app (app/lib/server): the MACs over a step's confirmation, over the confirmed address and
 *   over the address a code waits at, the keyed step id, and a member's code, which the database
 *   keeps and can't make.
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test creates
 * and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_one_passkey";
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const run = ADMIN_URL ? describe : describe.skip;

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

/** The SQLSTATE and message of a statement that must fail. */
async function failure(statement: () => Promise<unknown>) {
  try {
    await statement();
  } catch (error) {
    const e = error as { code?: string; message?: string; cause?: { code?: string; message?: string } };
    return { code: e.cause?.code ?? e.code, message: e.cause?.message ?? e.message ?? "" };
  }
  throw new Error("The statement was expected to fail");
}

const RESTRICT_VIOLATION = "23001"; // raised by the member trigger
const UNIQUE_VIOLATION = "23505";

const ROW_FOR_GOOD = "a member stays their row: id, token_number and created_at never change";
const EPOCH_GROWS = "a member's session epoch stays theirs and only grows";
const ADDRESS_EPOCH = "a member's address epoch only moves on: email_epoch grows by one at a time";
const SIGN_UP_FINISHED = "a member's sign-up stays finished: onboarded_at never changes once it is set";
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const KEY = `02${"ab".repeat(32)}`;
const DAY = 24 * 60 * 60 * 1000;

describe("migration 0019", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[19];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 19, tag: "0019_one_passkey" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 19)) expect(entry.when).toBeLessThan(own.when);
  });

  test("adds the code table, the columns, the two indexes and the member trigger's rules, ends the extra passkeys first, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0019_one_passkey.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements.map((statement) => statement.split("\n")[0].split(" AS $$")[0])).toEqual([
      'CREATE TABLE "recovery_codes" (',
      'CREATE TABLE "session_epochs" (',
      'ALTER TABLE "pending_sign_ins" ADD COLUMN "confirmation_mac" text;',
      'ALTER TABLE "users" ADD COLUMN "email_mac" text;',
      'ALTER TABLE "users" ADD COLUMN "email_epoch" integer DEFAULT 0 NOT NULL;',
      'ALTER TABLE "users" ADD COLUMN "email_undo_address" text;',
      'ALTER TABLE "users" ADD COLUMN "email_undo_hash" text;',
      'ALTER TABLE "users" ADD COLUMN "email_undo_until" timestamp with time zone;',
      'ALTER TABLE "users" ADD COLUMN "pending_email_mac" text;',
      'ALTER TABLE "users" ADD COLUMN "bench_handle_at" timestamp with time zone;',
      `ALTER TABLE "users" ADD COLUMN "bench_handle_reads_as" text GENERATED ALWAYS AS (translate(replace(regexp_replace(lower(bench_handle), '[._]', '', 'g'), 'rn', 'm'), '01i', 'oll')) STORED;`,
      'ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;',
      'ALTER TABLE "session_epochs" ADD CONSTRAINT "session_epochs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;',
      `UPDATE "passkeys" SET "state" = 'removed', "ended_at" = now()`,
      `CREATE UNIQUE INDEX "passkeys_one_active" ON "passkeys" USING btree ("user_id") WHERE "passkeys"."state" = 'active';`,
      'CREATE INDEX "users_bench_handle_reads_as_index" ON "users" USING btree ("bench_handle_reads_as");',
      'CREATE OR REPLACE FUNCTION "public"."check_member_identity_change"() RETURNS trigger LANGUAGE plpgsql',
      'CREATE FUNCTION "public"."check_session_epoch_change"() RETURNS trigger LANGUAGE plpgsql',
      'CREATE TRIGGER "session_epochs_change" BEFORE UPDATE ON "session_epochs" FOR EACH ROW EXECUTE FUNCTION "public"."check_session_epoch_change"();',
      'CREATE TRIGGER "session_epochs_no_delete" BEFORE DELETE ON "session_epochs" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();',
      'CREATE TRIGGER "session_epochs_no_truncate" BEFORE TRUNCATE ON "session_epochs" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();',
      'UPDATE "users" SET "bench_handle_at" = "updated_at" WHERE "bench_handle" IS NOT NULL AND "onboarded_at" IS NULL;',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "recovery_codes" TO "bench_app";',
      'GRANT SELECT, INSERT, UPDATE ON TABLE "session_epochs" TO "bench_app";',
    ]);
  });

  test("its snapshot is 0018's plus the two tables, the columns and the two indexes", () => {
    const before = snapshot("0018");
    const after = snapshot("0019");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    const users = after.tables["public.users"];
    expect(users.columns.email_mac).toEqual({ name: "email_mac", type: "text", primaryKey: false, notNull: false });
    expect(users.columns.email_epoch).toEqual({
      name: "email_epoch",
      type: "integer",
      primaryKey: false,
      notNull: true,
      default: 0,
    });
    // Next to the MAC that covers it, as schema.ts orders them.
    expect(Object.keys(users.columns).slice(7, 9)).toEqual(["email_mac", "email_epoch"]);
    // The waiting address's MAC, next to the address it covers (T-02-1-V1).
    expect(users.columns.pending_email_mac).toEqual({
      name: "pending_email_mac",
      type: "text",
      primaryKey: false,
      notNull: false,
    });
    const columns = Object.keys(users.columns);
    expect(columns[columns.indexOf("pending_email") + 1]).toBe("pending_email_mac");
    expect(Object.keys(after.tables["public.session_epochs"].columns)).toEqual(["user_id", "epoch"]);
    expect(after.tables["public.session_epochs"].foreignKeys.session_epochs_user_id_users_id_fk.onDelete).toBe("restrict");
    expect(users.columns.bench_handle_reads_as.generated).toEqual({
      as: "translate(replace(regexp_replace(lower(bench_handle), '[._]', '', 'g'), 'rn', 'm'), '01i', 'oll')",
      type: "stored",
    });
    expect(users.indexes.users_bench_handle_reads_as_index.isUnique).toBe(false);
    expect(after.tables["public.passkeys"].indexes.passkeys_one_active).toMatchObject({
      isUnique: true,
      where: `"passkeys"."state" = 'active'`,
    });
    expect(Object.keys(after.tables["public.recovery_codes"].columns)).toEqual([
      "user_id",
      "code_hash",
      "sent_at",
      "expires_at",
      "attempts",
    ]);
    expect(after.tables["public.pending_sign_ins"].columns.confirmation_mac).toEqual({
      name: "confirmation_mac",
      type: "text",
      primaryKey: false,
      notNull: false,
    });
    // Without what 0019 adds, nothing but the ids differs.
    for (const column of [
      "email_mac",
      "email_epoch",
      "email_undo_address",
      "email_undo_hash",
      "email_undo_until",
      "pending_email_mac",
      "bench_handle_at",
      "bench_handle_reads_as",
    ])
      delete users.columns[column];
    delete users.indexes.users_bench_handle_reads_as_index;
    delete after.tables["public.passkeys"].indexes.passkeys_one_active;
    delete after.tables["public.pending_sign_ins"].columns.confirmation_mac;
    delete after.tables["public.recovery_codes"];
    delete after.tables["public.session_epochs"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("one passkey per member, a member's row and the handles", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let before0019: string;
  /** Members as they stood when 0019 ran. */
  let several: string;
  let unfinished: string;
  let finished: string;
  /** The passkeys of `several`, oldest first, and their waiting replacement. */
  let severalKeys: string[];
  let severalPending: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // A database as it stood before 0019: every migration up to 0018, a member with three active
    // passkeys and a waiting replacement, and two members holding handles, one of them still
    // signing up.
    before0019 = mkdtempSync(join(tmpdir(), "bench-before-0019-"));
    cpSync(MIGRATIONS, before0019, { recursive: true });
    const journalPath = join(before0019, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.slice(0, 19);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    await migrate(drizzle(owner), { migrationsFolder: before0019 });

    [{ id: several }] = await owner`insert into users (x_user_id, x_handle) values ('x-several', 'several') returning id`;
    severalKeys = [];
    // Made in this order: the third first by its date, so the oldest is the one made first by date.
    for (const [credential, daysAgo] of [
      ["credential-b", 20],
      ["credential-a", 30],
      ["credential-c", 10],
    ] as const) {
      const [{ id }] = await owner`
        insert into passkeys (user_id, credential_id, key_ciphertext, state, created_at)
        values (${several}, ${credential}, 'sealed', 'active', ${new Date(Date.now() - daysAgo * DAY).toISOString()})
        returning id`;
      severalKeys.push(id);
    }
    [{ id: severalPending }] = await owner`
      insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at, announced_at)
      values (${several}, 'credential-new', 'sealed', 'pending', now() + interval '8 days', now())
      returning id`;
    [{ id: unfinished }] = await owner`
      insert into users (x_user_id, x_handle, bench_handle, updated_at)
      values ('x-unfinished', 'unfinished', 'lena_0', now() - interval '3 days') returning id`;
    [{ id: finished }] = await owner`
      insert into users (x_user_id, x_handle, bench_handle, onboarded_at, updated_at)
      values ('x-finished', 'finished', 'max.rn', now(), now() - interval '30 days') returning id`;

    // Then 0019, as a migrated database gets it.
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });

    // One connection, switched to the app's role for its whole life.
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin?.end();
    if (before0019) rmSync(before0019, { recursive: true, force: true });
  }, 60_000);

  // ---- what the migration did to the rows it found ----------------------------------------------

  test("a member with several active passkeys keeps the oldest; the others end as removed; the waiting replacement stays", async () => {
    const rows = await owner`
      select id, credential_id, state, ended_at is not null as ended from passkeys
      where user_id = ${several} order by credential_id`;
    expect(rows.map((row) => [row.credential_id, row.state, row.ended])).toEqual([
      ["credential-a", "active", false],
      ["credential-b", "removed", true],
      ["credential-c", "removed", true],
      ["credential-new", "pending", false],
    ]);
    expect(rows.find((row) => row.state === "pending")?.id).toBe(severalPending);
    expect(severalKeys).toHaveLength(3);
  });

  test("a handle saved by an unfinished sign-up dates from its row's last change; a finished member's has no date", async () => {
    const rows = await owner`
      select id, bench_handle_at, updated_at from users where id in (${unfinished}, ${finished})`;
    const of = (id: string) => rows.find((row) => row.id === id)!;
    expect(of(unfinished).bench_handle_at).not.toBeNull();
    expect(new Date(of(unfinished).bench_handle_at).getTime()).toBe(new Date(of(unfinished).updated_at).getTime());
    expect(of(finished).bench_handle_at).toBeNull();
  });

  // ---- what the database holds from now on ---------------------------------------------------------

  let member: string;
  let other: string;

  beforeEach(async () => {
    // The triggers refuse deleting a passkey or a member's row's identity, so tests clear rows as a
    // replica does (no trigger, no foreign key action fires there). Test resets only.
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from passkeys where user_id not in (${several})`;
      await tx`delete from sessions`;
      await tx`delete from recovery_codes`;
      await tx`delete from session_epochs`;
      await tx`delete from users where id not in (${several}, ${unfinished}, ${finished})`;
    });
    [{ id: member }] = await owner`
      insert into users (x_user_id, x_handle, wallet_ciphertext, wallet_lookup_hash)
      values ('x-member', 'member', 'v1.iv.tag.member', 'lookup-member') returning id`;
    [{ id: other }] = await owner`insert into users (x_user_id, x_handle) values ('x-other', 'other') returning id`;
  });

  describe("one active passkey per member", () => {
    for (const role of ["bench_app", "the owner"] as const) {
      test(`a second active passkey is refused, for ${role}`, async () => {
        const as = role === "bench_app" ? app : owner;
        await as`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'first', 'sealed', 'active')`;
        const refused = await failure(
          () => as`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'second', 'sealed', 'active')`,
        );
        expect(refused.code).toBe(UNIQUE_VIOLATION);
        // Another member's is theirs.
        await as`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${other}, 'others', 'sealed', 'active')`;
        const [{ active }] = await owner`select count(*)::int as active from passkeys where user_id = ${member} and state = 'active'`;
        expect(active).toBe(1);
      });
    }

    test("a replacement takes effect once the passkey before it is replaced, not before", async () => {
      const [{ id: current }] = await app`
        insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'current', 'sealed', 'active')
        returning id`;
      const [{ id: replacement }] = await app`
        insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at, created_at)
        values (${member}, 'replacement', 'sealed', 'pending', now() - interval '1 minute', now() - interval '7 days 1 minute')
        returning id`;
      await app`update passkeys set announced_at = now() where id = ${replacement}`;
      // Both active at once, for a moment: refused.
      expect((await failure(() => app`update passkeys set state = 'active' where id = ${replacement}`)).code).toBe(UNIQUE_VIOLATION);
      // The app's order (app/lib/server/passkey-store.ts: lockedPasskeys): the one before first.
      await app.begin(async (tx) => {
        await tx`update passkeys set state = 'replaced', ended_at = now() where id = ${current}`;
        await tx`update passkeys set state = 'active' where id = ${replacement}`;
      });
      const rows = await owner`select id, state from passkeys where user_id = ${member} order by state`;
      expect(rows.map((row) => [row.id, row.state])).toEqual([
        [replacement, "active"],
        [current, "replaced"],
      ]);
    });

    test("ended passkeys and a waiting replacement sit beside the active one", async () => {
      await app`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'kept', 'sealed', 'active')`;
      await app`
        insert into passkeys (user_id, credential_id, key_ciphertext, state, ended_at)
        values (${member}, 'gone-1', 'sealed', 'removed', now()), (${member}, 'gone-2', 'sealed', 'replaced', now())`;
      await app`
        insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at)
        values (${member}, 'waiting', 'sealed', 'pending', now() + interval '7 days')`;
      const [{ total }] = await owner`select count(*)::int as total from passkeys where user_id = ${member}`;
      expect(total).toBe(4);
    });
  });

  // ---- N-02: a member's row keeps its id, token number and creation time -------------------------

  for (const role of ["bench_app", "the owner"] as const) {
    describe(`a member's row, for ${role}`, () => {
      const as = () => (role === "bench_app" ? app : owner);

      /**
       * Two rows whose ids one statement swaps, the victim's row first in the table or second: with
       * index scans off, the statement changes them in the table's order (their ctid), so each order
       * is tried for certain.
       */
      async function swapRefused(victimFirst: boolean) {
        const victimX = `x-victim-${victimFirst}`;
        const dummyX = `x-dummy-${victimFirst}`;
        const insertVictim = () =>
          owner`insert into users (x_user_id, x_handle, wallet_ciphertext, wallet_lookup_hash, email)
                values (${victimX}, 'victim', 'v1.iv.tag.victim', ${`lookup-${victimX}`}, ${`${victimX}@example.com`}) returning id`;
        const insertDummy = () => owner`insert into users (x_user_id, x_handle) values (${dummyX}, 'dummy') returning id`;
        const [{ id: victim }] = victimFirst ? await insertVictim() : await insertDummy();
        const [{ id: dummy }] = victimFirst ? await insertDummy() : await insertVictim();
        const [v, d] = victimFirst ? [victim, dummy] : [dummy, victim];
        // What the swap would carry off: the victim's passkey and session.
        await owner`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${v}, ${`credential-${victimFirst}`}, 'sealed', 'active')`;
        await owner`insert into sessions (id, user_id, expires_at, mac) values (${`k1.session-${victimFirst}`}, ${v}, now() + interval '1 day', 'k1.mac')`;
        const order = await owner`select id from users where id in (${v}, ${d}) order by ctid`;
        expect(order.map((row) => row.id)).toEqual(victimFirst ? [v, d] : [d, v]);
        const fresh = randomUUID();
        const refused = await failure(() =>
          as().begin(async (tx) => {
            await tx`set local enable_indexscan = off`;
            await tx`set local enable_bitmapscan = off`;
            await tx`set local enable_indexonlyscan = off`;
            await tx`update users set id = case id when ${v}::uuid then ${fresh}::uuid else ${v}::uuid end where id in (${v}, ${d})`;
          }),
        );
        expect(refused).toEqual({ code: RESTRICT_VIOLATION, message: ROW_FOR_GOOD });
        // Nothing moved: the victim keeps their row, passkey and session.
        const [row] = await owner`select x_user_id from users where id = ${v}`;
        expect(row.x_user_id).toBe(victimX);
        const [{ passkeys }] = await owner`select count(*)::int as passkeys from passkeys where user_id = ${v}`;
        expect(passkeys).toBe(1);
        const [{ gone }] = await owner`select count(*)::int as gone from users where id = ${fresh}`;
        expect(gone).toBe(0);
      }

      test("two members' ids can't be swapped, the victim's row changed first", () => swapRefused(true));
      test("two members' ids can't be swapped, the other row changed first", () => swapRefused(false));

      test("an id, a token number and a creation time never change, alone either", async () => {
        for (const statement of [
          () => as()`update users set id = ${randomUUID()} where id = ${member}`,
          () => as()`update users set token_number = default where id = ${member}`,
          () => as()`update users set created_at = created_at - interval '1 year' where id = ${member}`,
        ]) {
          expect(await failure(statement)).toEqual({ code: RESTRICT_VIOLATION, message: ROW_FOR_GOOD });
        }
      });

      test("everything else of the row still changes, and a write of the same id and dates passes", async () => {
        await as()`
          update users set email = 'member@example.com', email_mac = 'k1.mac', bench_handle = 'member_b', x_handle = 'renamed',
            id = id, created_at = created_at
          where id = ${member}`;
        const [row] = await owner`select bench_handle, email_mac from users where id = ${member}`;
        expect({ ...row }).toEqual({ bench_handle: "member_b", email_mac: "k1.mac" });
      });

      test("a member's session epoch only grows and never goes", async () => {
        await as()`insert into session_epochs (user_id) values (${member})`;
        await as()`update session_epochs set epoch = epoch + 1 where user_id = ${member}`;
        await as()`update session_epochs set epoch = epoch where user_id = ${member}`;
        for (const statement of [
          () => as()`update session_epochs set epoch = epoch - 1 where user_id = ${member}`,
          () => as()`update session_epochs set epoch = 0 where user_id = ${member}`,
          () => as()`update session_epochs set user_id = ${other} where user_id = ${member}`,
        ]) {
          expect(await failure(statement)).toEqual({ code: RESTRICT_VIOLATION, message: EPOCH_GROWS });
        }
        // Gone, it would be 0 again: no role deletes it.
        const deleted = await failure(() => as()`delete from session_epochs where user_id = ${member}`);
        expect(deleted.code).toBe(role === "bench_app" ? NO_PRIVILEGE : RESTRICT_VIOLATION);
        const [{ epoch }] = await owner`select epoch from session_epochs where user_id = ${member}`;
        expect(epoch).toBe(1);
        expect((await failure(() => as()`insert into session_epochs (user_id, epoch) values (${other}, -1)`)).code).toBe("23514");
      });

      test("a member's address epoch only moves on, by one at a time: never back, never a jump (F-R-H-08-V2)", async () => {
        const epochOf = async () => (await owner`select email_epoch from users where id = ${member}`)[0].email_epoch;
        expect(await epochOf()).toBe(0);
        await as()`update users set email_epoch = email_epoch + 1 where id = ${member}`;
        await as()`update users set email_epoch = email_epoch + 1, email = 'member@example.com' where id = ${member}`;
        // A write that leaves it as it is passes, the same value written included.
        await as()`update users set email_epoch = 2, email_mac = 'k1.mac' where id = ${member}`;
        await as()`update users set x_handle = 'renamed' where id = ${member}`;
        for (const statement of [
          () => as()`update users set email_epoch = email_epoch - 1 where id = ${member}`,
          () => as()`update users set email_epoch = 0 where id = ${member}`,
          () => as()`update users set email_epoch = email_epoch + 2 where id = ${member}`,
          () => as()`update users set email_epoch = 2147483647 where id = ${member}`,
          () => as()`update users set email_epoch = -2147483648 where id = ${member}`,
        ]) {
          expect(await failure(statement)).toEqual({ code: RESTRICT_VIOLATION, message: ADDRESS_EPOCH });
        }
        expect(await epochOf()).toBe(2);
        // Down by one and up by one in one statement, on two rows: each row's own rule.
        await owner`update users set email_epoch = 1 where id = ${other} and email_epoch = 0`;
        expect(
          await failure(() => as()`update users set email_epoch = case id when ${member}::uuid then 1 else 2 end where id in (${member}, ${other})`),
        ).toEqual({ code: RESTRICT_VIOLATION, message: ADDRESS_EPOCH });
        expect(await epochOf()).toBe(2);
      });

      test("a finished sign-up stays finished: onboarded_at is set once, from empty, and never cleared or moved (T-02-1-V1)", async () => {
        const finishedAt = async () => (await owner`select onboarded_at from users where id = ${member}`)[0].onboarded_at;
        expect(await finishedAt()).toBeNull();
        // From empty to set: what the sign-up's confirmation writes.
        await as()`update users set onboarded_at = '2026-11-29T12:00:00Z' where id = ${member}`;
        // A write that leaves it as it is passes, the same value written included.
        await as()`update users set onboarded_at = '2026-11-29T12:00:00Z', x_handle = 'renamed' where id = ${member}`;
        await as()`update users set name = 'Renamed' where id = ${member}`;
        for (const statement of [
          () => as()`update users set onboarded_at = null where id = ${member}`,
          () => as()`update users set onboarded_at = null, pending_email = 'writer@evil.example' where id = ${member}`,
          () => as()`update users set onboarded_at = onboarded_at + interval '1 second' where id = ${member}`,
          () => as()`update users set onboarded_at = '2020-01-01T00:00:00Z' where id = ${member}`,
        ]) {
          expect(await failure(statement)).toEqual({ code: RESTRICT_VIOLATION, message: SIGN_UP_FINISHED });
        }
        expect(new Date(await finishedAt()).toISOString()).toBe("2026-11-29T12:00:00.000Z");
        // A member who hasn't finished may stay so, and finish later.
        await as()`update users set onboarded_at = null, name = 'Not yet' where id = ${other}`;
        await as()`update users set onboarded_at = now() where id = ${other}`;
        expect((await owner`select onboarded_at from users where id = ${other}`)[0].onboarded_at).not.toBeNull();
      });
    });
  }

  // ---- the handles ------------------------------------------------------------------------------

  test("what a handle reads as: dots and underscores dropped, rn as m, 0 as o, 1 and i as l", async () => {
    const cases: Array<[string, string]> = [
      ["lena", "lena"],
      ["l.e_n.a", "lena"],
      ["rnax", "max"],
      ["max", "max"],
      ["b0b", "bob"],
      ["1ily", "llly"],
      ["Lily", "llly"],
      ["i_ii", "lll"],
    ];
    for (const [handle, readsAs] of cases) {
      await owner`update users set bench_handle = ${handle} where id = ${member}`;
      const [row] = await owner`select bench_handle_reads_as from users where id = ${member}`;
      expect([handle, row.bench_handle_reads_as]).toEqual([handle, readsAs]);
    }
    await owner`update users set bench_handle = null where id = ${member}`;
    const [row] = await owner`select bench_handle_reads_as from users where id = ${member}`;
    expect(row.bench_handle_reads_as).toBeNull();
  });

  test("two handles that read alike may both stand (phase 1's may), and the app's role can't write what one reads as", async () => {
    await app`update users set bench_handle = 'lena0' where id = ${member}`;
    await app`update users set bench_handle = 'lenao' where id = ${other}`;
    const rows = await owner`select bench_handle_reads_as from users where id in (${member}, ${other})`;
    expect(rows.map((row) => row.bench_handle_reads_as)).toEqual(["lenao", "lenao"]);
    expect((await failure(() => app`update users set bench_handle_reads_as = 'x' where id = ${member}`)).code).toBe("428C9");
  });

  // ---- the new columns and the code table --------------------------------------------------------

  test("a step's confirmation MAC, a member's address MAC, epoch and undo, and a waiting address's MAC are what the app writes, empty (the epoch 0) until then", async () => {
    const columns = await owner`
      select table_name, column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and column_name in
        ('confirmation_mac', 'email_mac', 'email_epoch', 'email_undo_address', 'email_undo_hash', 'email_undo_until', 'pending_email_mac', 'bench_handle_at')
      order by table_name, column_name`;
    expect(columns.map((column) => [column.table_name, column.column_name, column.data_type, column.is_nullable])).toEqual([
      ["pending_sign_ins", "confirmation_mac", "text", "YES"],
      ["users", "bench_handle_at", "timestamp with time zone", "YES"],
      ["users", "email_epoch", "integer", "NO"],
      ["users", "email_mac", "text", "YES"],
      ["users", "email_undo_address", "text", "YES"],
      ["users", "email_undo_hash", "text", "YES"],
      ["users", "email_undo_until", "timestamp with time zone", "YES"],
      ["users", "pending_email_mac", "text", "YES"],
    ]);
    await app`
      insert into pending_sign_ins (id, user_id, session_public_key, step, challenge, code_confirmed_at, confirmation_mac, expires_at)
      values ('k1.step', ${member}, ${KEY}, 'recovery', ${"A".repeat(43)}, now(), 'k1.confirmed', now() + interval '10 minutes')`;
    const [step] = await owner`select confirmation_mac from pending_sign_ins where id = 'k1.step'`;
    expect(step.confirmation_mac).toBe("k1.confirmed");
    await owner`delete from pending_sign_ins`;
    // The app writes and clears a waiting address's MAC with its code.
    const [fresh] = await owner`select pending_email_mac from users where id = ${member}`;
    expect(fresh.pending_email_mac).toBeNull();
    await app`update users set pending_email = 'member@example.com', pending_email_mac = 'k1.waiting' where id = ${member}`;
    await app`update users set pending_email = null, pending_email_mac = null where id = ${member}`;
  });

  test("the app's role writes, reads, changes and deletes a member's code, one per member", async () => {
    await app`
      insert into recovery_codes (user_id, code_hash, sent_at, expires_at)
      values (${member}, 'k1.code', now(), now() + interval '10 minutes')`;
    expect((await failure(
      () => app`insert into recovery_codes (user_id, code_hash, sent_at, expires_at) values (${member}, 'k1.again', now(), now())`,
    )).code).toBe(UNIQUE_VIOLATION);
    await app`update recovery_codes set attempts = attempts + 1 where user_id = ${member}`;
    const [row] = await app`select code_hash, attempts from recovery_codes where user_id = ${member}`;
    expect({ ...row }).toEqual({ code_hash: "k1.code", attempts: 1 });
    await app`delete from recovery_codes where user_id = ${member}`;
    const grants = await owner`
      select string_agg(privilege_type, ', ' order by privilege_type) as rights
      from information_schema.role_table_grants
      where grantee = 'bench_app' and table_name = 'recovery_codes'`;
    expect(grants[0].rights).toBe("DELETE, INSERT, SELECT, UPDATE");
    const epochs = await owner`
      select string_agg(privilege_type, ', ' order by privilege_type) as rights
      from information_schema.role_table_grants
      where grantee = 'bench_app' and table_name = 'session_epochs'`;
    expect(epochs[0].rights).toBe("INSERT, SELECT, UPDATE");
  });

  test("the member trigger still fires on every update of a member's row", async () => {
    const triggers = await owner`
      select t.tgname as name, p.proname as calls
      from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and c.relname = 'users' order by t.tgname`;
    expect(triggers.map((trigger) => [trigger.name, trigger.calls])).toEqual([
      ["users_identity_permanent", "check_member_identity_change"],
      ["users_profile_published_permanent", "check_profile_published_change"],
    ]);
  });
});
