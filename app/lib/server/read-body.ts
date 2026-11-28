import "server-only";

/**
 * Every route's body, read with a cap (the second review's H-14): nothing
 * reads a request's body whole and unbounded. Generalised from the gateway
 * reader's `readCapped` (permanent-storage.ts).
 *
 * - **A declared length over the cap** is refused before a byte is read.
 * - **The stream is counted as it arrives,** and refused once it passes the
 *   cap, whatever the header said (a chunked body declares none).
 * - **Refused is 413,** `{ error: { code: "too_large", message } }`
 *   (`bodyTooLarge`), never kept. The rest of such a body is left unread,
 *   not cancelled: cancelling a request's stream destroys its connection,
 *   and the answer with it. The server lets the rest go after the answer.
 *
 * The caps hold every body Bench's own pages send, with room: a relayed
 * transaction is at most 8,192 characters, the largest passkey body (a new
 * passkey's attestation with the approving passkey's answer) about 22,000.
 * Where a route needs a session, it reads it, and the member's limit, before
 * the body, so a body is read only for a member it counts against. The
 * edge's own cap on bodies is a go-live item.
 */

/** Most routes' bodies: 16 KiB. */
export const MAX_BODY_BYTES = 16 * 1024;

/** The passkey routes' bodies (attestations, answers): 32 KiB. */
export const MAX_PASSKEY_BODY_BYTES = 32 * 1024;

/** What a body came to: its text, or refused for its size. */
export type BodyText = { tooLarge: false; text: string } | { tooLarge: true };

/** What a JSON body came to: its value (undefined for a body that isn't JSON), or refused for its size. */
export type JsonBody = { tooLarge: false; value: unknown } | { tooLarge: true };

/**
 * The body's bytes as text (UTF-8, as `request.text()` reads them), at most
 * `maxBytes`. A body that breaks off reads as empty, which no route's
 * schema takes (`request.json()` refuses one too).
 */
export async function readBodyText(
  request: Request,
  maxBytes: number = MAX_BODY_BYTES
): Promise<BodyText> {
  // Nothing read: the answer goes out, and the server lets the rest go.
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes)
    return { tooLarge: true };
  if (!request.body) return { tooLarge: false, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      // Past the cap: nothing more is read or kept.
      if (total > maxBytes) return { tooLarge: true };
      chunks.push(value);
    }
  } catch {
    // The client broke off: no part of what arrived counts.
    return { tooLarge: false, text: "" };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, text: new TextDecoder().decode(bytes) };
}

/**
 * The body as JSON, as `request.json()` reads it, at most `maxBytes`:
 * `value` is undefined for a body that isn't JSON, which every route's
 * schema refuses.
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number = MAX_BODY_BYTES
): Promise<JsonBody> {
  const body = await readBodyText(request, maxBytes);
  if (body.tooLarge) return body;
  try {
    return { tooLarge: false, value: JSON.parse(body.text) as unknown };
  } catch {
    return { tooLarge: false, value: undefined };
  }
}

/** A body over its route's cap: 413, kept by nobody. */
export function bodyTooLarge(): Response {
  return Response.json(
    {
      error: {
        code: "too_large",
        message: "That request is too large for Bench to take",
      },
    },
    { status: 413, headers: { "cache-control": "private, no-store" } }
  );
}
