import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  bodyTooLarge,
  MAX_BODY_BYTES,
  MAX_PASSKEY_BODY_BYTES,
  readBodyText,
  readJsonBody,
} from "./read-body";

/**
 * Every route's body read with a cap (read-body.ts; the second review's
 * H-14): a declared length over it is refused before anything is read, and
 * a body that passes it as it arrives is refused there, whatever its header
 * said.
 */

const URL_ = "http://localhost:3002/api/pull/relay";

/** A body that arrives in `chunks`, counting how many of them were pulled. */
function streamed(chunks: Uint8Array[]) {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[pulled]);
        pulled += 1;
      },
    },
    // Nothing is pulled before someone reads.
    { highWaterMark: 0 }
  );
  return { stream, pulled: () => pulled };
}

const post = (body: BodyInit | null, headers: Record<string, string> = {}) =>
  new Request(URL_, {
    method: "POST",
    headers,
    body,
    duplex: "half",
  } as RequestInit);

describe("a body read with a cap", () => {
  test("is 16 KiB for most routes and 32 KiB for the passkey routes", () => {
    expect(MAX_BODY_BYTES).toBe(16_384);
    expect(MAX_PASSKEY_BODY_BYTES).toBe(32_768);
  });

  test("a body within it reads as JSON, as request.json() would", async () => {
    expect(await readJsonBody(post(JSON.stringify({ a: [1, "x"] })))).toEqual({
      tooLarge: false,
      value: { a: [1, "x"] },
    });
    // A byte-order mark, as request.json() takes it.
    expect(await readJsonBody(post('﻿{"b":2}'))).toEqual({
      tooLarge: false,
      value: { b: 2 },
    });
    // Up to the cap exactly.
    const atCap = `"${"x".repeat(MAX_BODY_BYTES - 2)}"`;
    expect((await readJsonBody(post(atCap))).tooLarge).toBe(false);
  });

  test("a body that isn't JSON, or none, has no value: every route's schema refuses it", async () => {
    for (const body of ["{", "not json", ""])
      expect(await readJsonBody(post(body))).toEqual({
        tooLarge: false,
        value: undefined,
      });
    expect(await readJsonBody(post(null))).toEqual({
      tooLarge: false,
      value: undefined,
    });
  });

  test("a declared length over the cap is refused before a byte is read", async () => {
    const { stream, pulled } = streamed([new Uint8Array(10)]);
    const answer = await readBodyText(
      post(stream, { "content-length": String(MAX_BODY_BYTES + 1) })
    );
    expect(answer).toEqual({ tooLarge: true });
    expect(pulled()).toBe(0);
    // The passkey routes' cap is their own.
    expect(
      (
        await readBodyText(
          post("x".repeat(MAX_BODY_BYTES + 1)),
          MAX_PASSKEY_BODY_BYTES
        )
      ).tooLarge
    ).toBe(false);
    expect(
      (
        await readBodyText(
          post("x".repeat(MAX_PASSKEY_BODY_BYTES + 1)),
          MAX_PASSKEY_BODY_BYTES
        )
      ).tooLarge
    ).toBe(true);
  });

  test("a body is counted as it arrives: past the cap it is refused, whatever the header said, and nothing more is read", async () => {
    const chunk = new Uint8Array(4096).fill(0x20);
    // Twenty chunks of 4 KiB, 80 KiB in all, with no length declared.
    const { stream, pulled } = streamed(
      Array.from({ length: 20 }, () => chunk)
    );
    expect(await readJsonBody(post(stream))).toEqual({ tooLarge: true });
    // Four chunks fill 16 KiB; the fifth passes it, and reading stops there.
    expect(pulled()).toBeLessThanOrEqual(6);
    // A length that understates the body changes nothing.
    const lying = streamed(Array.from({ length: 20 }, () => chunk));
    expect(
      await readJsonBody(post(lying.stream, { "content-length": "2" }))
    ).toEqual({ tooLarge: true });
  });

  test("a body that breaks off counts for nothing", async () => {
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode('{"a":1}'));
          return;
        }
        controller.error(new Error("connection reset"));
      },
    });
    expect(await readJsonBody(post(stream))).toEqual({
      tooLarge: false,
      value: undefined,
    });
  });

  test("refused is 413, too_large, kept by nobody", async () => {
    const response = bodyTooLarge();
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      error: {
        code: "too_large",
        message: "That request is too large for Bench to take",
      },
    });
  });
});
