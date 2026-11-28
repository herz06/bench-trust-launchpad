import { TEST_WALLET_ENCRYPTION_KEY } from "./test-env";
import { describe, expect, test } from "bun:test";
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { NO_LIMIT } from "../trusted-sale/seal";
import { openPasskeyKey, sealPasskeyKey } from "./passkey-crypto";
import {
  openTrustLevel,
  PLAIN_LENGTH,
  sealTrustLevel,
  TYPED_TEXT_MAX,
  typedLevelOf,
  type SealedLevel,
} from "./trust-level-crypto";
import { openWallet, sealWallet } from "./wallet-crypto";

const MINT = "Lb52xcLWN8Aqjuu5MvaUh5n9D1m1KdDcFPbYSHxFCv6";
const OTHER_MINT = "9mweehCQWTWNwK11VKkk8zkp4V46rFw4ys1oNYCVP8Zw";
const SEAL = "1a38fe8cbe2febac3375eb1c0ed00eda0e2f795f3e0b005287f3eea301a9a177";
const OTHER_SEAL = `${SEAL.slice(0, 63)}6`;
const ORDER = { mint: MINT, seal: SEAL };
const SECRET = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);

const level = (overrides: Partial<SealedLevel> = {}): SealedLevel => ({
  level: 40_000_000_000n,
  secret: SECRET,
  typed: { text: "6000", unit: "usd" },
  ...overrides,
});

/** The subkey worked out here, independently of the module: HKDF-SHA256 of the test key, label bench-trust-level-v1. */
const SUBKEY = Buffer.from(
  hkdfSync(
    "sha256",
    Buffer.from(TEST_WALLET_ENCRYPTION_KEY, "base64"),
    Buffer.alloc(0),
    "bench-trust-level-v1",
    32
  )
);

/** Opens a sealed level with the subkey above, bound to `mint` and `seal` as the module binds it. */
function openHere(sealed: string, mint = MINT, seal = SEAL): Buffer {
  const [, iv, tag, body] = sealed.split(".");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    SUBKEY,
    Buffer.from(iv, "base64url")
  )
    .setAAD(Buffer.from(`trust-level:${mint}:${seal}`))
    .setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(body, "base64url")),
    decipher.final(),
  ]);
}

/** Seals any plain text as the module would, for what it must refuse to read back. */
function sealHere(plain: Buffer, mint = MINT, seal = SEAL): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", SUBKEY, iv).setAAD(
    Buffer.from(`trust-level:${mint}:${seal}`)
  );
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), body]
    .map((part) =>
      typeof part === "string" ? part : part.toString("base64url")
    )
    .join(".");
}

const padded = (json: string) =>
  Buffer.concat([
    Buffer.from(json),
    Buffer.alloc(Math.max(0, PLAIN_LENGTH - json.length), " "),
  ]);

describe("a sealed trust level", () => {
  test("opens again for its order: the level, the secret and what was typed", () => {
    for (const value of [
      level(),
      level({ level: NO_LIMIT, typed: null }),
      level({ level: 1_000_000n, typed: { text: "0.001", unit: "sol" } }),
      level({ level: 0n }),
    ])
      expect(openTrustLevel(ORDER, sealTrustLevel(ORDER, value))).toEqual(
        value
      );
  });

  test("is sealed fresh each time: the same level never reads the same", () => {
    expect(sealTrustLevel(ORDER, level())).not.toBe(
      sealTrustLevel(ORDER, level())
    );
  });

  test("is bound to its order: it doesn't open for another mint or another seal", () => {
    const sealed = sealTrustLevel(ORDER, level());
    expect(() =>
      openTrustLevel({ mint: OTHER_MINT, seal: SEAL }, sealed)
    ).toThrow();
    expect(() =>
      openTrustLevel({ mint: MINT, seal: OTHER_SEAL }, sealed)
    ).toThrow();
  });

  test("doesn't open once changed, anywhere", () => {
    const sealed = sealTrustLevel(ORDER, level());
    const parts = sealed.split(".");
    for (const at of [1, 2, 3]) {
      const bytes = Buffer.from(parts[at], "base64url");
      bytes[0] ^= 1;
      const changed = parts.map((part, i) =>
        i === at ? bytes.toString("base64url") : part
      );
      expect(() => openTrustLevel(ORDER, changed.join("."))).toThrow(
        "Invalid sealed trust level"
      );
    }
    expect(() => openTrustLevel(ORDER, `${sealed}.x`)).toThrow();
    expect(() => openTrustLevel(ORDER, `v2${sealed.slice(2)}`)).toThrow();
    expect(() => openTrustLevel(ORDER, "")).toThrow();
  });

  test("T16 (the second review's H-20): only the whole 16-byte tag opens it; a tag cut to its first bytes, or a nonce of another length, doesn't", () => {
    const sealed = sealTrustLevel(ORDER, level());
    const [version, iv, tag, body] = sealed.split(".");
    const tagBytes = Buffer.from(tag, "base64url");
    expect(tagBytes).toHaveLength(16);
    for (const cut of [4, 8, 12, 15])
      expect(() =>
        openTrustLevel(
          ORDER,
          [
            version,
            iv,
            tagBytes.subarray(0, cut).toString("base64url"),
            body,
          ].join(".")
        )
      ).toThrow("Invalid sealed trust level");
    const ivBytes = Buffer.from(iv, "base64url");
    expect(() =>
      openTrustLevel(
        ORDER,
        [version, ivBytes.subarray(0, 8).toString("base64url"), tag, body].join(
          "."
        )
      )
    ).toThrow("Invalid sealed trust level");
    expect(openTrustLevel(ORDER, sealed).level).toBe(40_000_000_000n);
  });

  // Node is what the server runs on (Node 24 in CI); the suite runs on Bun.
  const node = Bun.which("node");
  test.skipIf(!node)(
    "T16: why the length is pinned: Node opens a GCM value whose tag was cut to 4 bytes unless it is",
    () => {
      const run = Bun.spawnSync([
        node!,
        "--no-deprecation",
        "-e",
        `const c = require("node:crypto");
       const key = c.randomBytes(32), iv = c.randomBytes(12);
       const e = c.createCipheriv("aes-256-gcm", key, iv);
       const body = Buffer.concat([e.update("level"), e.final()]);
       const tag = e.getAuthTag().subarray(0, 4);
       const open = (options) => {
         try {
           const d = c.createDecipheriv("aes-256-gcm", key, iv, options);
           d.setAuthTag(tag);
           return Buffer.concat([d.update(body), d.final()]).toString();
         } catch { return "refused"; }
       };
       process.stdout.write(JSON.stringify([open(undefined), open({ authTagLength: 16 })]));`,
      ]);
      expect(JSON.parse(run.stdout.toString())).toEqual(["level", "refused"]);
    }
  );

  test("is always as long, whatever the level and whatever was typed", () => {
    const lengths = new Set(
      [
        level({ level: 1_000_000n, typed: null }),
        level({ level: NO_LIMIT, typed: null }),
        level({
          level: NO_LIMIT,
          typed: { text: "9".repeat(TYPED_TEXT_MAX), unit: "usd" },
        }),
        level({ typed: { text: "5", unit: "sol" } }),
      ].map((value) => sealTrustLevel(ORDER, value).length)
    );
    expect(lengths.size).toBe(1);
  });

  test("holds exactly its JSON padded to 256 bytes, under its own HKDF label, bound to the mint and the seal", () => {
    const plain = openHere(sealTrustLevel(ORDER, level()));
    expect(plain.length).toBe(PLAIN_LENGTH);
    expect(JSON.parse(plain.toString("utf8"))).toEqual({
      level: "40000000000",
      secret: Buffer.from(SECRET).toString("hex"),
      typed: { text: "6000", unit: "usd" },
    });
    expect(plain.toString("utf8").trimEnd()).toBe(
      JSON.stringify({
        level: "40000000000",
        secret: Buffer.from(SECRET).toString("hex"),
        typed: { text: "6000", unit: "usd" },
      })
    );
    // What the module seals, this test opens; what this test seals, the module opens.
    expect(
      openTrustLevel(
        ORDER,
        sealHere(
          padded(
            JSON.stringify({
              level: String(NO_LIMIT),
              secret: "ab".repeat(32),
              typed: null,
            })
          )
        )
      )
    ).toEqual({
      level: NO_LIMIT,
      secret: new Uint8Array(32).fill(0xab),
      typed: null,
    });
  });

  test("reads back nothing it wouldn't write", () => {
    const secret = "ab".repeat(32);
    const refused = [
      // Not padded to its length, or padded past it.
      Buffer.from(JSON.stringify({ level: "1", secret, typed: null })),
      Buffer.concat([
        padded(JSON.stringify({ level: "1", secret, typed: null })),
        Buffer.from(" "),
      ]),
      // Not JSON, or not an object.
      padded("not json"),
      padded("null"),
      padded("[]"),
      // A field missing, or one more.
      padded(JSON.stringify({ level: "1", secret })),
      padded(JSON.stringify({ level: "1", secret, typed: null, wallet: "x" })),
      // A level that isn't a u64 written plainly.
      padded(JSON.stringify({ level: 1, secret, typed: null })),
      padded(JSON.stringify({ level: "01", secret, typed: null })),
      padded(JSON.stringify({ level: "-1", secret, typed: null })),
      padded(
        JSON.stringify({ level: String(NO_LIMIT + 1n), secret, typed: null })
      ),
      // A secret that isn't 32 bytes of lower-case hex.
      padded(
        JSON.stringify({ level: "1", secret: "AB".repeat(32), typed: null })
      ),
      padded(
        JSON.stringify({ level: "1", secret: "ab".repeat(31), typed: null })
      ),
      // What was typed, not as the level field takes it.
      padded(
        JSON.stringify({
          level: "1",
          secret,
          typed: { text: " 5", unit: "usd" },
        })
      ),
      padded(
        JSON.stringify({
          level: "1",
          secret,
          typed: { text: "5", unit: "eur" },
        })
      ),
      padded(
        JSON.stringify({
          level: "1",
          secret,
          typed: { text: "5", unit: "usd", more: 1 },
        })
      ),
      padded(JSON.stringify({ level: "1", secret, typed: ["5", "usd"] })),
    ];
    for (const plain of refused)
      expect(() => openTrustLevel(ORDER, sealHere(plain))).toThrow(
        "Invalid sealed trust level"
      );
  });

  test("seals only a level as an order has one", () => {
    const refusals: Array<[Partial<SealedLevel>, RegExp]> = [
      [{ level: -1n }, /u64/],
      [{ level: NO_LIMIT + 1n }, /u64/],
      [{ level: 5 as unknown as bigint }, /u64/],
      [{ secret: new Uint8Array(31) }, /32 bytes/],
      [{ typed: { text: "1,500", unit: "usd" } }, /level field/],
      [{ typed: { text: " 5 ", unit: "usd" } }, /level field/],
      [{ typed: { text: "5", unit: "eur" as "usd" } }, /level field/],
    ];
    for (const [overrides, message] of refusals)
      expect(() => sealTrustLevel(ORDER, level(overrides))).toThrow(message);
    for (const seal of [SEAL.toUpperCase(), SEAL.slice(2), `${SEAL}00`, ""])
      expect(() => sealTrustLevel({ mint: MINT, seal }, level())).toThrow(
        /64 lower-case hex/
      );
  });

  test("its key is its own: a passkey's or a wallet's sealed value doesn't open as a level, nor a level as theirs", () => {
    const sealed = sealTrustLevel(ORDER, level());
    expect(() => openPasskeyKey(MINT, SEAL, sealed)).toThrow();
    expect(() => openWallet(SEAL, sealed)).toThrow();
    const key = sealPasskeyKey(
      MINT,
      SEAL,
      Uint8Array.from([0x02, ...new Uint8Array(32).fill(7)])
    );
    expect(() => openTrustLevel(ORDER, key)).toThrow();
    const wallet = sealWallet(SEAL, {
      turnkeySubOrganizationId: "sub",
      turnkeyWalletId: "wallet",
      walletAddress: "address",
    });
    expect(() => openTrustLevel(ORDER, wallet.walletCiphertext)).toThrow();
  });

  test("its errors name no level, secret, mint or seal", () => {
    const sealed = sealTrustLevel(ORDER, level());
    for (const attempt of [
      () => openTrustLevel({ mint: OTHER_MINT, seal: SEAL }, sealed),
      () => openTrustLevel(ORDER, sealHere(padded("{}"))),
    ]) {
      let message = "";
      try {
        attempt();
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain("Invalid sealed trust level");
      for (const secret of [MINT, OTHER_MINT, SEAL, "40000000000", "6000"])
        expect(message).not.toContain(secret);
    }
  });
});

describe("what a member typed in the level field", () => {
  test("an amount as the deposit box reads one, kept without the spaces around it", () => {
    for (const [text, kept] of [
      ["1500", "1500"],
      ["1500.50", "1500.50"],
      [".5", ".5"],
      ["5.", "5."],
      [" 12 ", "12"],
      ["0.001", "0.001"],
    ])
      expect(typedLevelOf({ text, unit: "usd" })).toEqual({
        text: kept,
        unit: "usd",
      });
    expect(typedLevelOf({ text: "2", unit: "sol" })).toEqual({
      text: "2",
      unit: "sol",
    });
  });

  test("nothing else: commas, signs, exponents, symbols, empty text, another unit, too long", () => {
    for (const text of [
      "1,500",
      "-5",
      "+5",
      "1e9",
      "$5",
      "5 USD",
      "",
      "   ",
      ".",
      "1.2.3",
      "9".repeat(TYPED_TEXT_MAX + 1),
    ])
      expect(typedLevelOf({ text, unit: "usd" })).toBeNull();
    expect(
      typedLevelOf({ text: "9".repeat(TYPED_TEXT_MAX), unit: "usd" })
    ).not.toBeNull();
    for (const unit of ["eur", "USD", "", null])
      expect(typedLevelOf({ text: "5", unit })).toBeNull();
    for (const text of [5, null, undefined, ["5"]])
      expect(typedLevelOf({ text, unit: "usd" })).toBeNull();
  });
});
