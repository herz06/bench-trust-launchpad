/**
 * The clip of the public Docs page (bench.markets/docs), sent in parts.
 *
 * Cloudflare's file serving answers a request for part of a file with the
 * whole file, and Safari plays a video only from a server that sends the
 * part it asked for. So requests under /docs/media/ run this code
 * (wrangler.jsonc, `run_worker_first`): it reads the file from the same
 * files and cuts the part out. Every other request is answered by the files
 * directly and never gets here.
 */

/** The headers every answer of the page carries (the page's own are in _headers, which code's answers don't get). */
const PAGE_HEADERS = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  // The app's https-only rule (next.config.ts): a year, subdomains too, not preloaded.
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

/** What a file that exists also says: a browser may keep it for a day, and may ask for parts. */
const FILE_HEADERS = {
  "Cache-Control": "public, max-age=86400",
  "Accept-Ranges": "bytes",
};

/**
 * The part of a file of `size` bytes a `Range` header asks for: its first
 * and last byte. `null` for a header this code doesn't read (several parts,
 * another unit): the whole file is the answer then, as the rules allow.
 * `"none"` for a part that lies outside the file.
 */
export function partOf(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    // "-N": the last N bytes.
    const count = Number(match[2]);
    if (count === 0 || size === 0) return "none";
    return { first: Math.max(size - count, 0), last: size - 1 };
  }
  const first = Number(match[1]);
  const last =
    match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (first >= size || first > last) return "none";
  return { first, last };
}

function withPageHeaders(response, extra = {}) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries({ ...PAGE_HEADERS, ...extra })) {
    headers.set(name, value);
  }
  return headers;
}

const worker = {
  async fetch(request, env) {
    const file = await env.ASSETS.fetch(request);
    const range = request.headers.get("Range");
    if (file.status !== 200) {
      // No such file: the files' own answer, never kept as a file's would be.
      return new Response(file.body, {
        status: file.status,
        headers: withPageHeaders(file),
      });
    }
    if (!range || request.method !== "GET") {
      return new Response(file.body, {
        status: 200,
        headers: withPageHeaders(file, FILE_HEADERS),
      });
    }
    const bytes = await file.arrayBuffer();
    const part = partOf(range, bytes.byteLength);
    if (part === null) {
      return new Response(bytes, {
        status: 200,
        headers: withPageHeaders(file, FILE_HEADERS),
      });
    }
    if (part === "none") {
      const headers = withPageHeaders(file, {
        ...FILE_HEADERS,
        "Content-Range": `bytes */${bytes.byteLength}`,
      });
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }
    const body = bytes.slice(part.first, part.last + 1);
    return new Response(body, {
      status: 206,
      headers: withPageHeaders(file, {
        ...FILE_HEADERS,
        "Content-Range": `bytes ${part.first}-${part.last}/${bytes.byteLength}`,
        "Content-Length": String(body.byteLength),
      }),
    });
  },
};

export default worker;
