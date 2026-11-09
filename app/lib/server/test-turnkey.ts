/**
 * Test helpers for the fake Turnkey organization: a browser-like session key
 * that stamps requests as @turnkey/core's IndexedDB stamper does (P-256,
 * DER signature over the body, `X-Stamp` header), and PKCE pairs.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";

export type TestSessionKey = {
  /** Compressed P-256 public key, lowercase hex, as createApiKeyPair returns it. */
  publicKey: string;
  /** The `X-Stamp` header value for a request body. */
  stamp(body: string): string;
};

export function testSessionKey(): TestSessionKey {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const jwk = publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  const compressed = Buffer.concat([
    Buffer.from([y[y.length - 1] & 1 ? 0x03 : 0x02]),
    x,
  ]).toString("hex");
  return {
    publicKey: compressed,
    stamp(body: string) {
      const signature = sign("sha256", Buffer.from(body), privateKey).toString(
        "hex"
      );
      return Buffer.from(
        JSON.stringify({
          publicKey: compressed,
          scheme: "SIGNATURE_SCHEME_TK_API_P256",
          signature,
        })
      ).toString("base64url");
    },
  };
}

/** A PKCE verifier and its S256 challenge. */
export function pkcePair() {
  const verifier = createHash("sha256")
    .update(String(Math.random()))
    .digest("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
