import { describe, expect, spyOn, test } from "bun:test";
import type { Base64EncodedWireTransaction } from "@solana/kit";
import {
  BLOCK_ENGINE_TIMEOUT_MS,
  createBlockEngineClient,
  JITO_MAINNET_ENDPOINTS,
} from "./block-engine";

const WIRE = "AQID" as Base64EncodedWireTransaction;
const OTHER_WIRE = "BAUG" as Base64EncodedWireTransaction;
const GLOBAL = "https://mainnet.block-engine.jito.wtf";

type Call = { url: string; init: RequestInit };

/** A fetch that records what it was asked and answers with `answer`. */
function fetcher(answer: (init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer(init ?? {});
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Jito's answer to an offer it took. */
const taken = () =>
  json({
    jsonrpc: "2.0",
    id: 1,
    result: "2id3YC2jK9G5Wo2phDx4gJVAew8DcY5NAojnVuao8rkx",
  });

/** A request that only its own time limit ends. */
const neverAnswered = (init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });

describe("Jito's block engine, from a page or the server", () => {
  test("sendTransaction: one signed transaction, base64, as a bundle of one", async () => {
    const f = fetcher(taken);
    const client = createBlockEngineClient({ fetch: f.impl });
    expect(await client.sendTransaction(GLOBAL, WIRE)).toBe("accepted");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(
      "https://mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true"
    );
    expect(f.calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [WIRE, { encoding: "base64" }],
    });
  });

  test("sendBundle: the transactions in their order, base64, to the bundles endpoint", async () => {
    const f = fetcher(() =>
      json({ jsonrpc: "2.0", id: 1, result: "d4ec691f98f18c37" })
    );
    const client = createBlockEngineClient({ fetch: f.impl });
    expect(await client.sendBundle(GLOBAL, [WIRE, OTHER_WIRE])).toBe(
      "accepted"
    );
    expect(f.calls[0].url).toBe(
      "https://mainnet.block-engine.jito.wtf/api/v1/bundles"
    );
    expect(f.calls[0].init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "sendBundle",
      params: [[WIRE, OTHER_WIRE], { encoding: "base64" }],
    });
  });

  test("nothing but the header that says it is JSON: no key, nothing of the sender, nothing cached", async () => {
    const f = fetcher(taken);
    const client = createBlockEngineClient({ fetch: f.impl });
    await client.sendTransaction(GLOBAL, WIRE);
    await client.sendBundle(GLOBAL, [WIRE]);
    for (const { init } of f.calls) {
      expect(init.headers).toEqual({ "content-type": "application/json" });
      expect(init.cache).toBe("no-store");
      expect(init.credentials).toBeUndefined();
      // Every request carries its time limit.
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });

  test("the endpoint asked is the one named, without the slashes it may end with", async () => {
    const f = fetcher(taken);
    const client = createBlockEngineClient({ fetch: f.impl });
    await client.sendTransaction(
      "https://ny.mainnet.block-engine.jito.wtf/",
      WIRE
    );
    await client.sendBundle("https://frankfurt.example//", [WIRE]);
    expect(f.calls.map(({ url }) => url)).toEqual([
      "https://ny.mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true",
      "https://frankfurt.example/api/v1/bundles",
    ]);
  });

  test("its endpoints: Jito's global one and its regions, unless it is given others", () => {
    expect(createBlockEngineClient().endpoints).toEqual(JITO_MAINNET_ENDPOINTS);
    expect(JITO_MAINNET_ENDPOINTS[0]).toBe(GLOBAL);
    expect(JITO_MAINNET_ENDPOINTS).toHaveLength(9);
    for (const endpoint of JITO_MAINNET_ENDPOINTS)
      expect(endpoint).toMatch(
        /^https:\/\/([a-z]+\.)?mainnet\.block-engine\.jito\.wtf$/
      );
    const mine = ["https://a.example", "https://b.example"];
    expect(createBlockEngineClient({ endpoints: mine }).endpoints).toEqual(
      mine
    );
  });

  test("the rate limit, a server error, no connection: busy", async () => {
    for (const status of [429, 500, 502, 503]) {
      const f = fetcher(() =>
        json(
          {
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32097, message: "globally rate limited" },
          },
          status
        )
      );
      const client = createBlockEngineClient({ fetch: f.impl });
      expect(await client.sendTransaction(GLOBAL, WIRE)).toBe("busy");
      expect(await client.sendBundle(GLOBAL, [WIRE])).toBe("busy");
    }
    const down = fetcher(() => {
      throw new TypeError("Failed to fetch");
    });
    const client = createBlockEngineClient({ fetch: down.impl });
    expect(await client.sendTransaction(GLOBAL, WIRE)).toBe("busy");
    expect(await client.sendBundle(GLOBAL, [WIRE])).toBe("busy");
  });

  test("an error answer, an answer without a result, or one that isn't JSON: refused", async () => {
    const answers = [
      () =>
        json(
          {
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32602, message: "invalid" },
          },
          400
        ),
      () => json({ jsonrpc: "2.0", id: 1, error: { message: "no" } }),
      () => json({ jsonrpc: "2.0", id: 1, result: 7 }),
      () => json({ jsonrpc: "2.0", id: 1, result: null }),
      () => json(null),
      () => json("2id3YC2jK9G5Wo2phDx4gJVAew8DcY5NAojnVuao8rkx"),
      // A result, but not with a successful status.
      () => json({ jsonrpc: "2.0", id: 1, result: "id" }, 404),
      () => new Response("<html>", { status: 200 }),
    ];
    for (const answer of answers) {
      const client = createBlockEngineClient({ fetch: fetcher(answer).impl });
      expect(await client.sendTransaction(GLOBAL, WIRE)).toBe("refused");
      expect(await client.sendBundle(GLOBAL, [WIRE])).toBe("refused");
    }
  });

  test("an endpoint that doesn't answer within the time limit is busy, and given up on then", async () => {
    const f = fetcher(neverAnswered);
    const client = createBlockEngineClient({ fetch: f.impl, timeoutMs: 20 });
    const started = Date.now();
    expect(await client.sendTransaction(GLOBAL, WIRE)).toBe("busy");
    expect(await client.sendBundle(GLOBAL, [WIRE])).toBe("busy");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(f.calls).toHaveLength(2);
    // And one whose answer stops coming halfway: the limit covers reading it.
    const halfway = fetcher(
      (init) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
              init.signal?.addEventListener("abort", () =>
                controller.error(init.signal?.reason)
              );
            },
          }),
          { status: 200 }
        )
    );
    const slow = createBlockEngineClient({
      fetch: halfway.impl,
      timeoutMs: 20,
    });
    expect(await slow.sendTransaction(GLOBAL, WIRE)).toBe("busy");
    // What an endpoint gets by default.
    expect(BLOCK_ENGINE_TIMEOUT_MS).toBe(10_000);
  });

  test("it never throws and never passes on what an endpoint wrote", async () => {
    const secret = "secret-endpoint-text";
    const answers = [
      () => {
        throw new Error(secret);
      },
      () => json({ error: { message: secret } }, 400),
      () => json({ error: { message: secret } }, 429),
      () => new Response(secret, { status: 500 }),
      () => new Response(secret, { status: 200 }),
    ];
    for (const answer of answers) {
      const client = createBlockEngineClient({ fetch: fetcher(answer).impl });
      const kinds = [
        await client.sendTransaction(GLOBAL, WIRE),
        await client.sendBundle(GLOBAL, [WIRE]),
      ];
      for (const kind of kinds) expect(["busy", "refused"]).toContain(kind);
    }
  });

  test("without a fetch of its own, the page's, as it is when the request goes out", async () => {
    const urls: string[] = [];
    const client = createBlockEngineClient();
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      url: string | URL | Request
    ) => {
      urls.push(String(url));
      return taken();
    }) as unknown as typeof fetch);
    try {
      expect(await client.sendTransaction(GLOBAL, WIRE)).toBe("accepted");
      expect(urls).toEqual([
        "https://mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
