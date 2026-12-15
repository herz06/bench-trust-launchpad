import { SECRET_RPC_URL } from "./test-env";
import { describe, expect, test } from "bun:test";
import { createCachedRead } from "./cached-read";

/**
 * A source that counts its reads, answers what a test tells it to, and a
 * clock that only moves when a test moves it.
 */
function source() {
  const state = {
    time: 0,
    reads: 0,
    /** What the next reads answer; an Error makes the read fail. */
    answer: "first" as string | Error,
  };
  return {
    state,
    now: () => state.time,
    read: async () => {
      state.reads += 1;
      if (state.answer instanceof Error) throw state.answer;
      return state.answer;
    },
  };
}

/** A read that a test finishes by hand. */
function held<T>() {
  let finish!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

describe("createCachedRead", () => {
  test("nothing is read until somebody asks; then the value is kept for refreshMs", async () => {
    const s = source();
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 5_000,
      staleMs: 60_000,
      now: s.now,
    });
    expect(s.state.reads).toBe(0);

    expect(await cache.get()).toEqual({ value: "first", stale: false });
    expect(s.state.reads).toBe(1);

    // However many ask in the meantime.
    s.state.answer = "second";
    s.state.time = 4_999;
    for (let i = 0; i < 50; i++)
      expect(await cache.get()).toEqual({ value: "first", stale: false });
    expect(s.state.reads).toBe(1);

    s.state.time = 5_000;
    expect(await cache.get()).toEqual({ value: "second", stale: false });
    expect(s.state.reads).toBe(2);
  });

  test("those who ask while a read is in flight wait for it and share it", async () => {
    const reads: ReturnType<typeof held<string>>[] = [];
    let time = 0;
    const cache = createCachedRead({
      read: () => {
        const read = held<string>();
        reads.push(read);
        return read.promise;
      },
      refreshMs: 5_000,
      staleMs: 60_000,
      now: () => time,
    });
    const first = [cache.get(), cache.get(), cache.get()];
    expect(reads).toHaveLength(1);
    reads[0].finish("one");
    expect(await Promise.all(first)).toEqual(
      Array(3).fill({ value: "one", stale: false })
    );

    // A slow read: still the only one, however long it takes.
    time = 5_000;
    const second = [cache.get(), cache.get()];
    time = 60_000;
    second.push(cache.get());
    expect(reads).toHaveLength(2);
    reads[1].finish("two");
    expect(await Promise.all(second)).toEqual(
      Array(3).fill({ value: "two", stale: false })
    );
    expect(reads).toHaveLength(2);
  });

  test("a value's age counts from when its read began", async () => {
    const read = held<string>();
    let time = 0;
    let reads = 0;
    const cache = createCachedRead({
      read: () => {
        reads += 1;
        return reads === 1 ? read.promise : Promise.resolve("later");
      },
      refreshMs: 5_000,
      staleMs: 60_000,
      now: () => time,
    });
    const asked = cache.get();
    // The read took three seconds.
    time = 3_000;
    read.finish("slow");
    expect(await asked).toEqual({ value: "slow", stale: false });
    time = 4_999;
    expect(await cache.get()).toEqual({ value: "slow", stale: false });
    expect(reads).toBe(1);
    time = 5_000;
    expect(await cache.get()).toEqual({ value: "later", stale: false });
    expect(reads).toBe(2);
  });

  test("if a read fails, the last value is served, marked stale, while it is younger than staleMs; after that there is none", async () => {
    const s = source();
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 5_000,
      staleMs: 60_000,
      now: s.now,
    });
    expect(await cache.get()).toEqual({ value: "first", stale: false });

    s.state.answer = new Error(`fetch failed: ${SECRET_RPC_URL}`);
    s.state.time = 5_000;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    expect(s.state.reads).toBe(2);
    // Until the next read is due, the answer stays the same and nothing is read.
    s.state.time = 9_999;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    expect(s.state.reads).toBe(2);

    // Each later read fails too.
    s.state.time = 59_999;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    expect(s.state.reads).toBe(3);
    s.state.time = 60_000;
    expect(await cache.get()).toBeNull();
    s.state.time = 600_000;
    expect(await cache.get()).toBeNull();

    // The source is back: its value, and no longer stale.
    s.state.answer = "back";
    s.state.time = 605_000;
    expect(await cache.get()).toEqual({ value: "back", stale: false });
  });

  test("a source that is down isn't asked more often than one that works", async () => {
    const s = source();
    s.state.answer = new Error("down");
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 5_000,
      staleMs: 60_000,
      now: s.now,
    });
    // Never a value: none to serve.
    for (let i = 0; i < 20; i++) expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(1);
    s.state.time = 4_999;
    expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(1);
    s.state.time = 5_000;
    expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(2);

    s.state.answer = "up";
    s.state.time = 9_999;
    expect(await cache.get()).toBeNull();
    s.state.time = 10_000;
    expect(await cache.get()).toEqual({ value: "up", stale: false });
    expect(s.state.reads).toBe(3);
  });

  test("get never rejects, whatever a read throws and however", async () => {
    let time = 0;
    const thrown: unknown[] = [
      new Error(`fetch failed: ${SECRET_RPC_URL}`),
      "a string",
      undefined,
      null,
    ];
    for (const error of thrown) {
      const rejecting = createCachedRead({
        read: () => Promise.reject(error),
        refreshMs: 5_000,
        staleMs: 60_000,
        now: () => time,
      });
      expect(await rejecting.get()).toBeNull();
      // Not even a promise: the read throws at once.
      const throwing = createCachedRead<string>({
        read: () => {
          throw error;
        },
        refreshMs: 5_000,
        staleMs: 60_000,
        now: () => time,
      });
      expect(await throwing.get()).toBeNull();
      time += 5_000;
      expect(await throwing.get()).toBeNull();
    }
  });

  test("with retryMs, a cache with nothing to serve tries again sooner; one with a value to stand in doesn't", async () => {
    const s = source();
    s.state.answer = new Error("down");
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 60_000,
      retryMs: 5_000,
      staleMs: 120_000,
      now: s.now,
    });
    // Nothing yet, and the first reads fail: every 5 seconds, not every 60.
    expect(await cache.get()).toBeNull();
    s.state.time = 4_999;
    expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(1);
    s.state.time = 5_000;
    expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(2);
    s.state.answer = "first";
    s.state.time = 10_000;
    expect(await cache.get()).toEqual({ value: "first", stale: false });
    expect(s.state.reads).toBe(3);

    // A value in hand: read again after 60 seconds, and after a failure
    // again 60 seconds later, while the value stands in.
    s.state.answer = new Error("down");
    s.state.time = 69_999;
    expect(await cache.get()).toEqual({ value: "first", stale: false });
    expect(s.state.reads).toBe(3);
    s.state.time = 70_000;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    expect(s.state.reads).toBe(4);
    s.state.time = 129_999;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    expect(s.state.reads).toBe(4);

    // Too old to stand in (120 seconds): nothing to serve, so sooner again.
    s.state.time = 130_000;
    expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(5);
    s.state.time = 134_999;
    expect(await cache.get()).toBeNull();
    expect(s.state.reads).toBe(5);
    s.state.answer = "second";
    s.state.time = 135_000;
    expect(await cache.get()).toEqual({ value: "second", stale: false });
    expect(s.state.reads).toBe(6);
  });

  test("with staleMs of Infinity the last value is served however old", async () => {
    const s = source();
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 60_000,
      staleMs: Infinity,
      now: s.now,
    });
    expect(await cache.get()).toEqual({ value: "first", stale: false });
    s.state.answer = new Error("down");
    s.state.time = 365 * 24 * 3_600_000;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
  });

  test("a clock that was set back doesn't keep an old value alive", async () => {
    const s = source();
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 5_000,
      staleMs: 60_000,
      now: s.now,
    });
    s.state.time = 1_000_000;
    expect(await cache.get()).toEqual({ value: "first", stale: false });
    // An hour back: the value is read again rather than kept for an hour.
    s.state.answer = "after";
    s.state.time = 1_000_000 - 3_600_000;
    expect(await cache.get()).toEqual({ value: "after", stale: false });
    expect(s.state.reads).toBe(2);

    // And a value from "later" than now isn't served as a stale one.
    s.state.answer = new Error("down");
    s.state.time -= 3_600_000;
    expect(await cache.get()).toBeNull();
  });

  test("a value said to be out of date is read again with the next get, however lately it was read, and kept as usual from then on", async () => {
    const s = source();
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 60_000,
      staleMs: 120_000,
      now: s.now,
    });
    await cache.get();
    s.state.answer = "second";
    s.state.time = 1_000;
    cache.expire();
    // Nothing is read by itself: the next one who asks sets it off.
    expect(s.state.reads).toBe(1);
    expect(await cache.get()).toEqual({ value: "second", stale: false });
    expect(s.state.reads).toBe(2);
    // Once: the next read is a minute after this one.
    s.state.time = 60_999;
    await cache.get();
    expect(s.state.reads).toBe(2);
    s.state.time = 61_000;
    await cache.get();
    expect(s.state.reads).toBe(3);
  });

  test("out of date while a read is in flight: that read began before, so the next get reads once more", async () => {
    const reads: ReturnType<typeof held<string>>[] = [];
    const cache = createCachedRead({
      read: () => {
        const read = held<string>();
        reads.push(read);
        return read.promise;
      },
      refreshMs: 60_000,
      staleMs: 120_000,
      now: () => 0,
    });
    const first = cache.get();
    cache.expire();
    // Whoever asks meanwhile still waits for the one read in flight.
    const meanwhile = cache.get();
    expect(reads).toHaveLength(1);
    reads[0].finish("old");
    expect((await first)?.value).toBe("old");
    expect((await meanwhile)?.value).toBe("old");
    const next = cache.get();
    expect(reads).toHaveLength(2);
    reads[1].finish("new");
    expect((await next)?.value).toBe("new");
    expect((await cache.get())?.value).toBe("new");
    expect(reads).toHaveLength(2);
  });

  test("out of date and then unreadable: the last value stands in, and the source isn't asked again before its time", async () => {
    const s = source();
    const cache = createCachedRead({
      read: s.read,
      refreshMs: 60_000,
      staleMs: 120_000,
      now: s.now,
    });
    await cache.get();
    cache.expire();
    s.state.answer = new Error("down");
    s.state.time = 1_000;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    s.state.time = 60_999;
    expect(await cache.get()).toEqual({ value: "first", stale: true });
    expect(s.state.reads).toBe(2);
  });

  test("the wall clock by default", async () => {
    let reads = 0;
    const cache = createCachedRead({
      read: async () => ++reads,
      refreshMs: 60_000,
      staleMs: 60_000,
    });
    expect(await cache.get()).toEqual({ value: 1, stale: false });
    expect(await cache.get()).toEqual({ value: 1, stale: false });
    expect(reads).toBe(1);
  });
});
