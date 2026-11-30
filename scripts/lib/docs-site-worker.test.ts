import { describe, expect, test } from "bun:test";
// The clip's code of the public Docs page, as Cloudflare runs it.
import worker, { partOf } from "../../deploy/docs-site/worker.js";

const FILE = new Uint8Array(1000).map((_, index) => index % 251);

/** Cloudflare's file serving, as far as the code uses it: the whole file, whatever part was asked for. */
function files(found: boolean) {
  return {
    ASSETS: {
      fetch: async () =>
        found
          ? new Response(FILE, {
              status: 200,
              headers: {
                "Content-Type": "video/mp4",
                "Content-Length": String(FILE.length),
                "Cache-Control": "public, max-age=0, must-revalidate",
              },
            })
          : new Response("not found", { status: 404 }),
    },
  };
}

function ask(range?: string, method = "GET") {
  return new Request("https://bench.markets/docs/media/ansem-clip.mp4", {
    method,
    headers: range ? { Range: range } : {},
  });
}

describe("the part a Range header asks for", () => {
  test("a first and a last byte", () => {
    expect(partOf("bytes=0-1", 1000)).toEqual({ first: 0, last: 1 });
    expect(partOf("bytes=10-19", 1000)).toEqual({ first: 10, last: 19 });
    expect(partOf(" bytes=999-999 ", 1000)).toEqual({ first: 999, last: 999 });
  });
  test("from a byte to the end, and an end past the file's", () => {
    expect(partOf("bytes=990-", 1000)).toEqual({ first: 990, last: 999 });
    expect(partOf("bytes=990-5000", 1000)).toEqual({ first: 990, last: 999 });
  });
  test("the last bytes", () => {
    expect(partOf("bytes=-10", 1000)).toEqual({ first: 990, last: 999 });
    expect(partOf("bytes=-5000", 1000)).toEqual({ first: 0, last: 999 });
  });
  test("a part outside the file", () => {
    expect(partOf("bytes=1000-", 1000)).toBe("none");
    expect(partOf("bytes=20-10", 1000)).toBe("none");
    expect(partOf("bytes=-0", 1000)).toBe("none");
    expect(partOf("bytes=0-", 0)).toBe("none");
  });
  test("a header this code doesn't read", () => {
    expect(partOf("bytes=0-1,5-6", 1000)).toBeNull();
    expect(partOf("items=0-1", 1000)).toBeNull();
    expect(partOf("bytes=-", 1000)).toBeNull();
    expect(partOf("bytes=a-b", 1000)).toBeNull();
  });
});

describe("the clip's answers", () => {
  test("a part: 206 with exactly those bytes", async () => {
    const answer = await worker.fetch(ask("bytes=10-19"), files(true));
    expect(answer.status).toBe(206);
    expect(answer.headers.get("Content-Range")).toBe("bytes 10-19/1000");
    expect(answer.headers.get("Content-Length")).toBe("10");
    expect(answer.headers.get("Content-Type")).toBe("video/mp4");
    expect(answer.headers.get("Accept-Ranges")).toBe("bytes");
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(
      FILE.slice(10, 20)
    );
  });
  test("no part asked for: the whole file, and a browser may ask for parts", async () => {
    const answer = await worker.fetch(ask(), files(true));
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Accept-Ranges")).toBe("bytes");
    expect(answer.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(FILE);
  });
  test("a part outside the file: 416 with the file's size", async () => {
    const answer = await worker.fetch(ask("bytes=5000-"), files(true));
    expect(answer.status).toBe(416);
    expect(answer.headers.get("Content-Range")).toBe("bytes */1000");
  });
  test("several parts at once: the whole file", async () => {
    const answer = await worker.fetch(ask("bytes=0-1,5-6"), files(true));
    expect(answer.status).toBe(200);
    expect((await answer.arrayBuffer()).byteLength).toBe(1000);
  });
  test("no such file: the 404 passes through and isn't kept like a file", async () => {
    const answer = await worker.fetch(ask("bytes=0-1"), files(false));
    expect(answer.status).toBe(404);
    expect(answer.headers.get("Cache-Control")).toBeNull();
    expect(answer.headers.get("Accept-Ranges")).toBeNull();
  });
  test("every answer refuses to be shown in a frame", async () => {
    for (const answer of [
      await worker.fetch(ask(), files(true)),
      await worker.fetch(ask("bytes=0-1"), files(true)),
      await worker.fetch(ask("bytes=5000-"), files(true)),
      await worker.fetch(ask(), files(false)),
    ]) {
      expect(answer.headers.get("X-Frame-Options")).toBe("DENY");
      expect(answer.headers.get("Content-Security-Policy")).toBe(
        "frame-ancestors 'none'"
      );
    }
  });
  test("every answer carries the app's https-only rule: a year, subdomains too, not preloaded", async () => {
    for (const answer of [
      await worker.fetch(ask(), files(true)),
      await worker.fetch(ask("bytes=0-1"), files(true)),
      await worker.fetch(ask("bytes=5000-"), files(true)),
      await worker.fetch(ask(), files(false)),
    ])
      expect(answer.headers.get("Strict-Transport-Security")).toBe(
        "max-age=31536000; includeSubDomains"
      );
  });
});
