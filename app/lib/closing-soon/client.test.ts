import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../trusted-sale/client";
import {
  announceClosingSoon,
  ClosingSoonRequestError,
  fetchClosingSoon,
} from "./client";

type Call = { path: string; init: RequestInit };

/** Bench's server, as far as the helpers ask it: every call is noted and answered by `answer`. */
function bench(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const call = { path, init: init ?? {} };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as ClosingSoonRequestError
  );

const UNTIL = 1_795_036_800;

describe("the owner's signal", () => {
  test("one GET, never from a copy: until when it shows, or null", async () => {
    const server = bench(() => json({ until: UNTIL, allClosesPaused: false }));
    expect(await fetchClosingSoon({ fetch: server.fetch })).toEqual({
      until: UNTIL,
      allClosesPaused: false,
    });
    expect(server.calls).toEqual([
      {
        path: "/api/my-token/closing-soon",
        init: { method: "GET", cache: "no-store" },
      },
    ]);
    const none = bench(() => json({ until: null, allClosesPaused: false }));
    expect(await fetchClosingSoon({ fetch: none.fetch })).toEqual({
      until: null,
      allClosesPaused: false,
    });
  });

  test("closing paused for everyone: only where Bench says so in as many words", async () => {
    for (const until of [UNTIL, null]) {
      const paused = bench(() => json({ until, allClosesPaused: true }));
      expect(await fetchClosingSoon({ fetch: paused.fetch })).toEqual({
        until,
        allClosesPaused: true,
      });
    }
    // An answer without it, or with anything but `true`, pauses nothing:
    // Bench's routes refuse a paused close whatever the page shows.
    for (const said of [undefined, false, null, 1, "true", "1", {}]) {
      const server = bench(() =>
        json(
          said === undefined
            ? { until: null }
            : { until: null, allClosesPaused: said }
        )
      );
      expect(await fetchClosingSoon({ fetch: server.fetch })).toEqual({
        until: null,
        allClosesPaused: false,
      });
    }
  });

  test("an answer that isn't one: request_failed", async () => {
    for (const body of [
      {},
      { until: "1795036800" },
      { until: 1.5 },
      { until: -1 },
      [],
      null,
    ]) {
      const error = await failure(
        fetchClosingSoon({ fetch: bench(() => json(body)).fetch })
      );
      expect(error).toBeInstanceOf(ClosingSoonRequestError);
      expect(error.code).toBe("request_failed");
    }
  });

  test("a refusal keeps the server's code and sentence", async () => {
    const error = await failure(
      fetchClosingSoon({
        fetch: bench(() =>
          json({ error: { code: "signed_out", message: "Sign in first" } }, 401)
        ).fetch,
      })
    );
    expect({
      code: error.code,
      message: error.message,
      status: error.status,
    }).toEqual({ code: "signed_out", message: "Sign in first", status: 401 });
  });

  test("no answer at all: request_failed, status 0", async () => {
    const error = await failure(
      fetchClosingSoon({
        fetch: async () => {
          throw new TypeError("Failed to fetch");
        },
      })
    );
    expect({ code: error.code, status: error.status }).toEqual({
      code: "request_failed",
      status: 0,
    });
  });
});

describe("the press", () => {
  test("one POST of {} and nothing else: until when it shows, and how many mails go out", async () => {
    const server = bench(() => json({ until: UNTIL, mailed: 14 }));
    expect(await announceClosingSoon({ fetch: server.fetch })).toEqual({
      until: UNTIL,
      mailed: 14,
    });
    expect(server.calls).toEqual([
      {
        path: "/api/my-token/closing-soon/announce",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          cache: "no-store",
        },
      },
    ]);
  });

  test("a signal that shows already: already_active, with when it ends", async () => {
    const error = await failure(
      announceClosingSoon({
        fetch: bench(() =>
          json(
            {
              error: {
                code: "already_active",
                message: "Your connections were told less than 3 days ago",
                until: UNTIL,
              },
            },
            409
          )
        ).fetch,
      })
    );
    expect({
      code: error.code,
      until: error.until,
      status: error.status,
    }).toEqual({
      code: "already_active",
      until: UNTIL,
      status: 409,
    });
  });

  test("a refusal without a moment, or with one that isn't one, carries none", async () => {
    for (const until of [undefined, "soon", 0, 1.5]) {
      const error = await failure(
        announceClosingSoon({
          fetch: bench(() =>
            json(
              { error: { code: "sale_not_open", message: "Closed", until } },
              409
            )
          ).fetch,
        })
      );
      expect({ code: error.code, until: error.until }).toEqual({
        code: "sale_not_open",
        until: null,
      });
    }
  });

  test("an answer that isn't one: request_failed", async () => {
    for (const body of [
      { until: UNTIL },
      { mailed: 2 },
      { until: UNTIL, mailed: -1 },
      { until: UNTIL, mailed: "2" },
      { until: "x", mailed: 2 },
    ]) {
      const error = await failure(
        announceClosingSoon({ fetch: bench(() => json(body)).fetch })
      );
      expect(error.code).toBe("request_failed");
    }
  });
});
