/**
 * token-holders-store.ts: the same rules in memory (every OS) and against a
 * real Postgres as the app's role, in its own database
 * (bench_test_token_holders_app), created and dropped here. The database
 * part needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Address } from "@solana/kit";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import {
  holdersOf,
  type Holder,
  type TokenAccountOfMint,
} from "./holders-book";
import { addressOf } from "./test-market";
import {
  createMemoryTokenHoldersStore,
  createTokenHoldersStore,
  MAX_STORED_AMOUNT,
  MINTS_PER_READ,
  ROWS_PER_INSERT,
  type StoredHolders,
  type TokenHoldersStore,
} from "./token-holders-store";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_token_holders_app";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);

const mint = (n: number) => addressOf(1, n);
const MINT_A = mint(1);
const MINT_B = mint(2);
const MINT_C = mint(3);
/** The nth wallet. */
const wallet = (n: number) => addressOf(6, n);
const holder = (n: number, amount: bigint): Holder => ({
  wallet: wallet(n),
  amount,
});
/**
 * Wallets whose addresses, as text, come in one order by their characters'
 * codes (digits, then capitals, then small letters) and in another by a
 * language's rules ("a" before "B").
 */
const LETTERS = ["1", "B", "Z", "a", "b"].map(
  (first) => first.repeat(44) as Address
);

const READ_AT = new Date("2026-11-12T21:40:30.123Z");
const LATER = new Date("2026-11-12T21:45:31.456Z");

/** `count` holders, of the wallets from `first` on, each holding less than the one before. */
const many = (count: number, first = 1): Holder[] =>
  Array.from({ length: count }, (_, at) =>
    holder(first + at, BigInt(count - at) * 1_000n)
  );

const only = (read: StoredHolders, at: Address = MINT_A) =>
  new Map([[at, read]]);

/** The tables' rules, whichever store keeps them. */
function rules(store: () => TokenHoldersStore) {
  test("a token never stored is absent; asking for none finds none", async () => {
    expect(await store().read([MINT_A])).toEqual(new Map());
    expect(await store().read([])).toEqual(new Map());
  });

  test("a token's read comes back as it was stored: its time to the millisecond, every amount to the base unit, and whether some holders were left out", async () => {
    const big: StoredHolders = {
      readAt: READ_AT,
      holders: [
        holder(1, MAX_STORED_AMOUNT),
        holder(2, 2n ** 53n + 1n),
        holder(3, 2n ** 53n),
        holder(4, 1n),
      ],
      cut: true,
    };
    const small: StoredHolders = {
      readAt: LATER,
      holders: [holder(5, 7n)],
      cut: false,
    };
    await store().replace(MINT_A, big);
    await store().replace(MINT_B, small);
    const found = await store().read([MINT_A, MINT_B]);
    expect(found).toEqual(
      new Map([
        [MINT_A, big],
        [MINT_B, small],
      ])
    );
    const a = found.get(MINT_A)!;
    expect(a.readAt.getTime()).toBe(READ_AT.getTime());
    // Beyond what a double tells apart, they stay apart.
    expect(a.holders[1].amount - a.holders[2].amount).toBe(1n);
    expect(typeof a.holders[0].amount).toBe("bigint");
    expect(found.get(MINT_B)!.cut).toBe(false);
  });

  test("several tokens at once: each with its own, in the order asked for, a token asked for twice once", async () => {
    await store().replace(MINT_A, {
      readAt: READ_AT,
      holders: [holder(1, 10n)],
      cut: false,
    });
    await store().replace(MINT_B, {
      readAt: LATER,
      holders: [holder(1, 20n), holder(2, 5n)],
      cut: false,
    });
    await store().replace(MINT_C, { readAt: READ_AT, holders: [], cut: false });
    const found = await store().read([MINT_C, mint(9), MINT_A, MINT_C]);
    expect([...found.keys()]).toEqual([MINT_C, MINT_A]);
    expect(found.get(MINT_A)).toEqual({
      readAt: READ_AT,
      holders: [holder(1, 10n)],
      cut: false,
    });
    // A token whose read found nobody is stored as read, with nobody.
    expect(found.get(MINT_C)).toEqual({
      readAt: READ_AT,
      holders: [],
      cut: false,
    });
    // One wallet holds each token for itself.
    expect((await store().read([MINT_B])).get(MINT_B)!.holders).toEqual([
      holder(1, 20n),
      holder(2, 5n),
    ]);
  });

  test("a later read replaces the earlier one whole: none of its holders stays, and other tokens keep theirs", async () => {
    await store().replace(MINT_A, {
      readAt: READ_AT,
      holders: [holder(1, 30n), holder(2, 20n), holder(3, 10n)],
      cut: true,
    });
    await store().replace(MINT_B, {
      readAt: READ_AT,
      holders: [holder(1, 5n)],
      cut: false,
    });
    const second: StoredHolders = {
      readAt: LATER,
      holders: [holder(4, 40n), holder(3, 15n)],
      cut: false,
    };
    await store().replace(MINT_A, second);
    expect(await store().read([MINT_A])).toEqual(only(second));
    expect(await store().read([MINT_B])).toEqual(
      only({ readAt: READ_AT, holders: [holder(1, 5n)], cut: false }, MINT_B)
    );
    // A read that finds nobody leaves nobody.
    const empty: StoredHolders = { readAt: LATER, holders: [], cut: false };
    await store().replace(MINT_A, empty);
    expect(await store().read([MINT_A])).toEqual(only(empty));
  });

  test("the largest first, and equal amounts in the order of their wallets' addresses as text: the order holdersOf gives", async () => {
    const [digit, capitalB, capitalZ, smallA, smallB] = LETTERS;
    const equal = [smallA, capitalZ, digit, smallB, capitalB].map(
      (address) => ({ wallet: address, amount: 50n })
    );
    await store().replace(MINT_A, {
      readAt: READ_AT,
      holders: [holder(9, 7n), ...equal, holder(8, 900n)],
      cut: false,
    });
    expect(
      (await store().read([MINT_A])).get(MINT_A)!.holders.map((h) => h.wallet)
    ).toEqual([
      wallet(8),
      digit,
      capitalB,
      capitalZ,
      smallA,
      smallB,
      wallet(9),
    ]);
    // What holdersOf gives comes back as it is.
    const accounts: TokenAccountOfMint[] = [
      ...LETTERS.map((owner, n) => ({
        address: addressOf(7, n + 1),
        owner,
        amount: 50n,
      })),
      { address: addressOf(7, 9), owner: wallet(1), amount: 3n },
      { address: addressOf(7, 10), owner: wallet(1), amount: 60n },
    ];
    const { holders } = holdersOf(accounts, new Set());
    await store().replace(MINT_B, { readAt: READ_AT, holders, cut: false });
    expect((await store().read([MINT_B])).get(MINT_B)!.holders).toEqual(
      holders
    );
  });

  test("more holders than one statement carries, and more tokens than one read asks for", async () => {
    const holders = many(2 * ROWS_PER_INSERT + 500);
    await store().replace(MINT_A, { readAt: READ_AT, holders, cut: true });
    expect(await store().read([MINT_A])).toEqual(
      only({ readAt: READ_AT, holders, cut: true })
    );
    const tokens = Array.from({ length: MINTS_PER_READ + 2 }, (_, at) =>
      mint(100 + at)
    );
    for (const [at, token] of tokens.entries())
      await store().replace(token, {
        readAt: READ_AT,
        holders: [holder(at + 1, BigInt(at + 1))],
        cut: false,
      });
    const found = await store().read([...tokens].reverse());
    expect([...found.keys()]).toEqual([...tokens].reverse());
    for (const [at, token] of tokens.entries())
      expect(found.get(token)!.holders).toEqual([
        holder(at + 1, BigInt(at + 1)),
      ]);
  }, 20_000); // Thousands of rows: past the default 5 seconds when the whole suite shares the database.

  test("what the tables can't hold is refused, and what was stored stays as it was", async () => {
    const stored: StoredHolders = {
      readAt: READ_AT,
      holders: [holder(1, 30n), holder(2, 20n)],
      cut: false,
    };
    await store().replace(MINT_A, stored);
    const first = many(ROWS_PER_INSERT + 200, 10);
    const refused: StoredHolders[] = [
      // A wallet twice, after a whole statement's worth of holders: the
      // refusal comes once the earlier rows are in, and takes them back.
      {
        readAt: LATER,
        holders: [...first, { ...first[ROWS_PER_INSERT + 100], amount: 1n }],
        cut: false,
      },
      // A wallet that holds nothing, or less, is no holder.
      { readAt: LATER, holders: [holder(3, 5n), holder(4, 0n)], cut: false },
      { readAt: LATER, holders: [holder(3, 5n), holder(4, -1n)], cut: false },
      // More than the column holds.
      {
        readAt: LATER,
        holders: [holder(3, MAX_STORED_AMOUNT + 1n)],
        cut: false,
      },
      // A time that is no time.
      { readAt: new Date(Number.NaN), holders: [holder(3, 5n)], cut: false },
    ];
    for (const read of refused) {
      await expect(store().replace(MINT_A, read)).rejects.toThrow();
      expect(await store().read([MINT_A])).toEqual(only(stored));
    }
    // A token never stored is still absent after a refusal.
    for (const read of refused) {
      await expect(store().replace(MINT_B, read)).rejects.toThrow();
      expect(await store().read([MINT_B])).toEqual(new Map());
    }
  });
}

describe("token holders, in memory", () => {
  let store: TokenHoldersStore;
  beforeEach(() => {
    store = createMemoryTokenHoldersStore();
  });
  rules(() => store);

  test("what it was given and what it hands out are copies: changing them changes nothing stored", async () => {
    const holders = [holder(1, 30n)];
    const read = { readAt: new Date(READ_AT), holders, cut: false };
    await store.replace(MINT_A, read);
    holders[0].amount = 1n;
    holders.push(holder(2, 1n));
    read.readAt.setTime(0);
    const found = (await store.read([MINT_A])).get(MINT_A)!;
    (found.holders as Holder[]).length = 0;
    found.readAt.setTime(0);
    expect(await store.read([MINT_A])).toEqual(
      only({ readAt: READ_AT, holders: [holder(1, 30n)], cut: false })
    );
  });
});

const run = ADMIN_URL ? describe : describe.skip;

run("token holders, in the database, as the app's role", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let store: TokenHoldersStore;
  const url = () => {
    const at = new URL(ADMIN_URL!);
    at.pathname = `/${DATABASE_NAME}`;
    return at.toString();
  };

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    owner = postgres(url(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });

    // Several connections, each of them the app's role from its first
    // statement on: the store must work with exactly bench_app's rights.
    app = postgres(url(), {
      max: 4,
      onnotice: () => {},
      connection: { role: "bench_app" },
    });
    const database: Database = drizzle(app);
    store = createTokenHoldersStore(database);
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`truncate table token_holders, token_holder_reads`;
  });

  test("the store's connections run as bench_app, without superuser rights", async () => {
    const roles = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`
      )
    );
    for (const [role] of roles)
      expect({ ...role }).toEqual({ name: "bench_app", superuser: false });
  });

  rules(() => store);

  test("the rows are the tables': what the store records is what the database holds", async () => {
    await store.replace(MINT_A, {
      readAt: READ_AT,
      holders: [holder(1, MAX_STORED_AMOUNT), holder(2, 5n)],
      cut: true,
    });
    const reads = await owner`
      select mint, (extract(epoch from read_at) * 1000)::bigint::text as read_at_ms, holders, cut
      from token_holder_reads`;
    // The read says how many holders it kept: the token's rows.
    expect(reads.map((row) => ({ ...row }))).toEqual([
      {
        mint: MINT_A,
        read_at_ms: String(READ_AT.getTime()),
        holders: 2,
        cut: true,
      },
    ]);
    const rows = await owner`
      select mint, wallet, amount::text as amount from token_holders order by amount desc`;
    expect(rows.map((row) => ({ ...row }))).toEqual([
      { mint: MINT_A, wallet: wallet(1), amount: "9223372036854775807" },
      { mint: MINT_A, wallet: wallet(2), amount: "5" },
    ]);
    // A later read with fewer holders says so.
    await store.replace(MINT_A, {
      readAt: LATER,
      holders: [holder(3, 9n)],
      cut: false,
    });
    const [again] = await owner`
      select holders, cut, (select count(*)::int from token_holders) as rows from token_holder_reads`;
    expect({ ...again }).toEqual({ holders: 1, cut: false, rows: 1 });
    // And the other way round: rows the owner puts in are the store's too.
    await owner`insert into token_holder_reads (mint, read_at, holders, cut)
                values (${MINT_B}, to_timestamp(1762810000), 1, false)`;
    await owner`insert into token_holders (mint, wallet, amount)
                values (${MINT_B}, ${wallet(3)}, 12345678901234567)`;
    expect(await store.read([MINT_B])).toEqual(
      only(
        {
          readAt: new Date(1_762_810_000_000),
          holders: [holder(3, 12_345_678_901_234_567n)],
          cut: false,
        },
        MINT_B
      )
    );
  });

  test("replaces of one token at once: the token ends with one of them whole, never a mix", async () => {
    for (let round = 0; round < 10; round++) {
      // A token of its own each round, never read before.
      const token = mint(2_000 + round);
      const reads: StoredHolders[] = Array.from({ length: 4 }, (_, n) => ({
        readAt: new Date(READ_AT.getTime() + n),
        holders: many(300 + 100 * n, 1 + 1_000 * n),
        cut: n % 2 === 0,
      }));
      await Promise.all(reads.map((read) => store.replace(token, read)));
      const found = (await store.read([token])).get(token)!;
      expect(reads).toContainEqual(found);
      const [{ rows, holders }] = await owner`
        select (select count(*)::int from token_holders where mint = ${token}) as rows,
               (select holders from token_holder_reads where mint = ${token}) as holders`;
      expect(rows).toBe(found.holders.length);
      expect(holders).toBe(found.holders.length);
    }
  }, 60_000);

  test("equal amounts come in the order of their wallets' characters' codes, also where the column is collated by a language's rules", async () => {
    // This database may sort text by the characters' codes already, as
    // holdersOf does. A wallet column collated by a language's rules ("a"
    // before "B") shows that the store asks for that order itself: ICU's
    // root locale (Postgres built with ICU, as the official images are), or
    // an English one of the system's.
    const candidates = ["und-x-icu", "en-US-x-icu", "en_US.utf8", "en_US"];
    const [language] = await owner`
      select collname from pg_collation where collname = any(${candidates})
      order by array_position(${candidates}::text[], collname::text) limit 1`;
    expect(language).toBeDefined();
    const collation = owner(String(language.collname));
    const [{ ordered }] = await owner`
      select array_agg(w order by w collate ${collation}) as ordered
      from unnest(${LETTERS}::text[]) as w`;
    expect(ordered).not.toEqual(LETTERS);
    await owner`alter table token_holders alter column wallet type text collate ${collation}`;
    try {
      const equal = [...LETTERS]
        .reverse()
        .map((address) => ({ wallet: address, amount: 50n }));
      await store.replace(MINT_A, {
        readAt: READ_AT,
        holders: equal,
        cut: false,
      });
      expect(
        (await store.read([MINT_A])).get(MINT_A)!.holders.map((h) => h.wallet)
      ).toEqual(LETTERS);
    } finally {
      await owner`truncate table token_holders, token_holder_reads`;
      await owner`alter table token_holders alter column wallet type text collate "default"`;
    }
  });

  /** Resolves once this many statements in this file's database wait for another's lock. */
  async function untilStatementsWait(count: number) {
    for (let tries = 0; tries < 1_000; tries++) {
      const [{ waiting }] = await admin`
        select count(*)::int as waiting from pg_stat_activity
        where datname = ${DATABASE_NAME} and wait_event_type = 'Lock'`;
      if (waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(
      `${count} statements never came to wait for another's lock`
    );
  }

  test("a replace under way is seen by nobody: a read meanwhile gets what was stored before, whole", async () => {
    const before: StoredHolders = {
      readAt: READ_AT,
      holders: [holder(1, 30n), holder(2, 20n)],
      cut: false,
    };
    await store.replace(MINT_A, before);
    const after: StoredHolders = {
      readAt: LATER,
      holders: [holder(3, 50n), holder(1, 10n)],
      cut: true,
    };
    // A connection of the test's own puts in a row of the new read's first
    // holder and holds on to it: the replace removes the old rows and then
    // waits there, half done, until that row is let go.
    const third = postgres(url(), { max: 1, onnotice: () => {} });
    try {
      await third`begin`;
      await third`insert into token_holders (mint, wallet, amount)
                  values (${MINT_A}, ${wallet(3)}, 1)`;
      const replacing = store.replace(MINT_A, after);
      await untilStatementsWait(1);
      expect(await store.read([MINT_A])).toEqual(only(before));
      await third`rollback`;
      await replacing;
      expect(await store.read([MINT_A])).toEqual(only(after));
    } finally {
      await third.end({ timeout: 1 });
    }
  }, 30_000);
});
