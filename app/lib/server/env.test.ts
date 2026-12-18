import { describe, expect, test } from "bun:test";
import { SECRET_RPC_URL } from "./test-env";
import {
  CLUSTERS,
  MARKET_DATA_SOURCES,
  parseServerEnv,
  PUBLIC_RPC_URLS,
} from "./env";

const base = {
  NODE_ENV: "development",
  DATABASE_URL: "postgres://unused@localhost:5433/unused",
  BENCH_DEV_MOCKS: "1",
};
const production = {
  NODE_ENV: "production",
  // Production names its chain (since 2026-11-30); Bench's is mainnet.
  SOLANA_CLUSTER: "mainnet",
  DATABASE_URL: "postgres://unused@localhost:5433/unused",
  WALLET_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  SOLANA_RPC_URL: SECRET_RPC_URL,
  PASSKEY_RP_ID: "bench.markets",
  PASSKEY_ORIGIN: "https://bench.markets",
  APP_URL: "https://bench.markets",
  TURNKEY_ORGANIZATION_ID: "org-id",
  TURNKEY_API_PUBLIC_KEY: "public-key",
  TURNKEY_API_PRIVATE_KEY_PATH: "/run/secrets/turnkey-api.key",
  // Next's server: Next sets this for the processes it runs.
  NEXT_RUNTIME: "nodejs",
  TURNKEY_X_OAUTH2_CREDENTIAL_ID: "credential-id",
  TURNKEY_X_CLIENT_ID: "client-id",
  TURNKEY_SESSION_PROFILE_ID: "profile-id",
  BIRDEYE_API_KEY: "birdeye-secret-key",
  COINGECKO_API_KEY: "coingecko-secret-key",
  RESEND_API_KEY: "resend-secret-key",
  RESEND_SECURITY_API_KEY: "resend-security-secret-key",
  MAIL_FROM: "Bench <hello@bench.markets>",
  ALERT_EMAILS: "first@example.com,second@example.com",
  TWITTERAPI_IO_KEY: "twitterapi-secret-key",
  PUBLIC_SOLANA_RPC_URL: "https://browser-rpc.example.org",
};

describe("which environment this is (the second review's H-34)", () => {
  test("is said, never assumed: without NODE_ENV, or with another word, nothing starts", () => {
    const unsaid: Record<string, string> = { ...base };
    delete unsaid.NODE_ENV;
    for (const source of [
      unsaid,
      { ...base, NODE_ENV: "" },
      { ...base, NODE_ENV: "staging" },
    ]) {
      let message = "";
      try {
        parseServerEnv(source);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(
        "NODE_ENV: must be production on a production host or development on a dev machine (in .env.local): nothing assumes one"
      );
      // Not the value, whatever it was.
      expect(message).not.toContain("staging");
    }
  });

  test("a job told it runs in production takes no dev mocks and no fake Turnkey", () => {
    for (const fake of [
      "BENCH_DEV_MOCKS",
      "TURNKEY_FAKE",
      "PERMANENT_STORAGE_FAKE",
    ])
      expect(() => parseServerEnv({ ...production, [fake]: "1" })).toThrow(
        new RegExp(fake)
      );
    // A dev machine says so, and gets them.
    expect(parseServerEnv({ ...base, TURNKEY_FAKE: "1" }).TURNKEY_FAKE).toBe(
      true
    );
  });
});

describe("a production build (the verification round's N-25)", () => {
  test("runs as production only: told development or test, it doesn't start; told production, it does", () => {
    for (const NODE_ENV of ["development", "test"]) {
      let message = "";
      try {
        parseServerEnv({ ...base, NODE_ENV }, { built: "production" });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain(
        "NODE_ENV: must be production: this is a production build, which never runs with dev rules"
      );
    }
    expect(parseServerEnv(production, { built: "production" }).NODE_ENV).toBe(
      "production"
    );
    // Outside a build (node, bun), the process's word is the build's.
    expect(parseServerEnv(base, { built: "development" }).DEV_MOCKS).toBe(true);
  });

  test("takes no dev mocks, whatever else it is told", () => {
    expect(() =>
      parseServerEnv(
        { ...production, BENCH_DEV_MOCKS: "1" },
        { built: "production" }
      )
    ).toThrow(/BENCH_DEV_MOCKS/);
    expect(parseServerEnv(production, { built: "production" }).DEV_MOCKS).toBe(
      false
    );
  });
});

describe("Turnkey's API keys (the verification round's R-H-07)", () => {
  const job: Record<string, string> = { ...production };
  delete job.NEXT_RUNTIME;
  delete job.TURNKEY_API_PRIVATE_KEY_PATH;
  const SCRIPT_KEY = {
    TURNKEY_SCRIPT_API_PUBLIC_KEY: "script-public-key",
    TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "/run/secrets/turnkey-script.key",
  };
  const problem = (source: Record<string, string>) => {
    try {
      parseServerEnv(source);
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };

  test("the server's private key is a file in production: the key itself in a variable is refused, without its value", () => {
    const message = problem({
      ...production,
      TURNKEY_API_PRIVATE_KEY: "a-secret-private-key",
    });
    expect(message).toContain(
      "TURNKEY_API_PRIVATE_KEY: must not be set in production: the key is a file, named by TURNKEY_API_PRIVATE_KEY_PATH"
    );
    expect(message).not.toContain("a-secret-private-key");
    expect(parseServerEnv(production).TURNKEY_API_PRIVATE_KEY_PATH).toBe(
      "/run/secrets/turnkey-api.key"
    );
    // A dev machine may name the key itself, but not both.
    expect(
      parseServerEnv({ ...base, TURNKEY_API_PRIVATE_KEY: "dev-key" })
        .TURNKEY_API_PRIVATE_KEY
    ).toBe("dev-key");
    expect(
      problem({
        ...base,
        TURNKEY_API_PRIVATE_KEY: "dev-key",
        TURNKEY_API_PRIVATE_KEY_PATH: "/dev/key",
      })
    ).toContain(
      "TURNKEY_API_PRIVATE_KEY: and TURNKEY_API_PRIVATE_KEY_PATH are both set"
    );
  });

  test("Next's server takes the server's key and refuses the scripts'; a job takes the scripts' and refuses the server's", () => {
    expect(parseServerEnv(production).PROCESS_KIND).toBe("server");
    expect(problem({ ...production, ...SCRIPT_KEY })).toContain(
      "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: must not be set for the server"
    );
    const jobEnv = parseServerEnv({ ...job, ...SCRIPT_KEY });
    expect(jobEnv.PROCESS_KIND).toBe("script");
    expect(jobEnv.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH).toBe(
      "/run/secrets/turnkey-script.key"
    );
    // A job that doesn't call Turnkey needs neither key.
    expect(parseServerEnv(job).PROCESS_KIND).toBe("script");
    expect(
      problem({
        ...job,
        TURNKEY_API_PRIVATE_KEY_PATH: "/run/secrets/turnkey-api.key",
      })
    ).toContain(
      "TURNKEY_API_PRIVATE_KEY_PATH: must not be set for a job or script"
    );
    // On a dev machine a script may use the one key there is.
    expect(
      parseServerEnv({ ...base, TURNKEY_API_PRIVATE_KEY_PATH: "/dev/key" })
        .PROCESS_KIND
    ).toBe("script");
  });

  test("the scripts' key is never the server's, and its two halves go together", () => {
    expect(
      problem({
        ...job,
        TURNKEY_SCRIPT_API_PUBLIC_KEY: "PUBLIC-KEY",
        TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "/k",
      })
    ).toContain(
      "TURNKEY_SCRIPT_API_PUBLIC_KEY: must be another key than the server's TURNKEY_API_PUBLIC_KEY"
    );
    const halves: Record<string, string>[] = [
      { TURNKEY_SCRIPT_API_PUBLIC_KEY: "script-public-key" },
      { TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "/k" },
    ];
    for (const half of halves)
      expect(problem({ ...job, ...half })).toContain(
        "and TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH go together"
      );
  });

  test("Turnkey is reached over https; http only on this machine, outside production (N-18)", () => {
    expect(
      problem({ ...production, TURNKEY_API_URL: "http://api.turnkey.com" })
    ).toContain("TURNKEY_API_URL: must be https");
    expect(
      problem({ ...production, TURNKEY_API_URL: "http://localhost:8080" })
    ).toContain("TURNKEY_API_URL: must be https");
    expect(
      problem({ ...base, TURNKEY_API_URL: "http://turnkey.example" })
    ).toContain("TURNKEY_API_URL: must be https");
    expect(
      parseServerEnv({ ...base, TURNKEY_API_URL: "http://localhost:8080/" })
        .TURNKEY_API_URL
    ).toBe("http://localhost:8080");
    expect(parseServerEnv(production).TURNKEY_API_URL).toBe(
      "https://api.turnkey.com"
    );
  });
});

describe("server settings", () => {
  test("a passkey's origin is Bench's own, and its RP ID is the app's host or a domain it ends in", () => {
    expect(() =>
      parseServerEnv({ ...production, PASSKEY_ORIGIN: "https://evil.example" })
    ).toThrow(/PASSKEY_ORIGIN/);
    expect(() =>
      parseServerEnv({ ...production, PASSKEY_RP_ID: "example.com" })
    ).toThrow(/PASSKEY_RP_ID/);
    expect(() =>
      parseServerEnv({ ...production, PASSKEY_RP_ID: "markets" })
    ).not.toThrow();
    expect(() =>
      parseServerEnv({
        ...production,
        APP_URL: "https://app.bench.markets",
        PASSKEY_ORIGIN: "https://app.bench.markets",
      })
    ).not.toThrow();
    expect(() =>
      parseServerEnv({ ...base, PASSKEY_ORIGIN: "http://localhost:3003" })
    ).toThrow(/PASSKEY_ORIGIN/);
  });

  test("the server's RPC is https, or http on this machine only (the second review's H-13); the reason names no URL", () => {
    for (const rpc of [
      "http://rpc.example.com/?api-key=secret-key",
      "http://203.0.113.7:8899",
      "ws://rpc.example.com",
      "ftp://rpc.example.com",
    ]) {
      let message = "";
      try {
        parseServerEnv({ ...production, SOLANA_RPC_URL: rpc });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("SOLANA_RPC_URL: must be https");
      expect(message).not.toContain("rpc.example.com");
      expect(message).not.toContain("secret-key");
      expect(message).not.toContain("203.0.113.7");
      // In development too.
      expect(() => parseServerEnv({ ...base, SOLANA_RPC_URL: rpc })).toThrow(
        /SOLANA_RPC_URL/
      );
    }
    for (const rpc of [
      "https://mainnet.helius-rpc.com/?api-key=secret-key",
      "http://localhost:8899",
      "http://127.0.0.1:8997",
      "http://[::1]:8899",
    ])
      expect(
        parseServerEnv({ ...base, SOLANA_RPC_URL: rpc }).SOLANA_RPC_URL
      ).toBe(rpc);
    // Unset, localnet's own default is on this machine.
    expect(parseServerEnv(base).SOLANA_RPC_URL).toBe("http://localhost:8899");
  });

  test("dev mocks are refused in production", () => {
    expect(() =>
      parseServerEnv({ ...production, BENCH_DEV_MOCKS: "1" })
    ).toThrow(/BENCH_DEV_MOCKS/);
    expect(parseServerEnv(production).DEV_MOCKS).toBe(false);
  });

  test("production names its RPC, passkey, app, Turnkey, CoinGecko, mail and X lookup settings, and needs the encryption key", () => {
    for (const key of [
      "SOLANA_RPC_URL",
      "PASSKEY_RP_ID",
      "PASSKEY_ORIGIN",
      "WALLET_ENCRYPTION_KEY",
      "APP_URL",
      "TURNKEY_ORGANIZATION_ID",
      "TURNKEY_API_PUBLIC_KEY",
      "TURNKEY_API_PRIVATE_KEY_PATH",
      "TURNKEY_X_OAUTH2_CREDENTIAL_ID",
      "TURNKEY_X_CLIENT_ID",
      "TURNKEY_SESSION_PROFILE_ID",
      "COINGECKO_API_KEY",
      "RESEND_API_KEY",
      "RESEND_SECURITY_API_KEY",
      "MAIL_FROM",
      "ALERT_EMAILS",
      "TWITTERAPI_IO_KEY",
      "PUBLIC_SOLANA_RPC_URL",
    ] as const) {
      expect(() => parseServerEnv({ ...production, [key]: "" })).toThrow(
        new RegExp(key)
      );
    }
  });

  test("the chain is said in production, never assumed: without SOLANA_CLUSTER nothing starts; a dev machine's default is a local chain", () => {
    const unsaid: Record<string, string> = { ...production };
    delete unsaid.SOLANA_CLUSTER;
    for (const source of [unsaid, { ...production, SOLANA_CLUSTER: "" }])
      expect(() => parseServerEnv(source)).toThrow(/SOLANA_CLUSTER/);
    expect(() => parseServerEnv(unsaid)).toThrow(/SOLANA_CLUSTER: is required/);
    // A word that names no cluster is refused everywhere.
    expect(() =>
      parseServerEnv({ ...base, SOLANA_CLUSTER: "testnet" })
    ).toThrow(/SOLANA_CLUSTER/);
    expect(parseServerEnv(base).SOLANA_CLUSTER).toBe("localnet");
    for (const cluster of CLUSTERS)
      expect(
        parseServerEnv({ ...production, SOLANA_CLUSTER: cluster })
          .SOLANA_CLUSTER
      ).toBe(cluster);
  });

  test("mainnet runs with production's rules alone: no dev machine, and so no dev mocks, fake Turnkey or fake storage, names it", () => {
    for (const source of [
      { ...base, SOLANA_CLUSTER: "mainnet" },
      { ...base, SOLANA_CLUSTER: "mainnet", BENCH_DEV_MOCKS: "" },
      { ...base, SOLANA_CLUSTER: "mainnet", TURNKEY_FAKE: "1" },
      { ...base, SOLANA_CLUSTER: "mainnet", PERMANENT_STORAGE_FAKE: "1" },
      // Every production setting, on a dev machine.
      { ...production, NODE_ENV: "development" },
    ])
      expect(() => parseServerEnv(source)).toThrow(
        /SOLANA_CLUSTER: mainnet runs with NODE_ENV=production only/
      );
    // In production each stand-in is refused by its own rule, on mainnet too.
    for (const fake of [
      "BENCH_DEV_MOCKS",
      "TURNKEY_FAKE",
      "PERMANENT_STORAGE_FAKE",
    ])
      expect(() => parseServerEnv({ ...production, [fake]: "1" })).toThrow(
        new RegExp(fake)
      );
    const env = parseServerEnv(production);
    expect(env.SOLANA_CLUSTER).toBe("mainnet");
    expect(env.DEV_MOCKS).toBe(false);
    expect(env.TURNKEY_FAKE).toBe(false);
    expect(env.PERMANENT_STORAGE_FAKE).toBe(false);
    // Devnet and a local chain run on a dev machine as before.
    expect(
      parseServerEnv({ ...base, SOLANA_CLUSTER: "devnet" }).DEV_MOCKS
    ).toBe(true);
  });

  test("every cluster has a public RPC of its own, none of which carries a key", () => {
    expect(Object.keys(PUBLIC_RPC_URLS).sort()).toEqual([...CLUSTERS].sort());
    expect(PUBLIC_RPC_URLS.mainnet).toBe("https://api.mainnet-beta.solana.com");
    for (const url of Object.values(PUBLIC_RPC_URLS)) {
      expect(new URL(url).search).toBe("");
      expect(new URL(url).username).toBe("");
    }
  });

  test("the browser's RPC is the public one, never the server's", () => {
    const env = parseServerEnv({ ...base, SOLANA_RPC_URL: SECRET_RPC_URL });
    expect(env.SOLANA_RPC_URL).toBe(SECRET_RPC_URL);
    expect(env.PUBLIC_SOLANA_RPC_URL).toBe("http://localhost:8899");
    expect(
      parseServerEnv({ ...base, SOLANA_CLUSTER: "devnet" })
        .PUBLIC_SOLANA_RPC_URL
    ).toBe("https://api.devnet.solana.com");
    expect(
      parseServerEnv({
        ...base,
        PUBLIC_SOLANA_RPC_URL: "https://public.example.com",
      }).PUBLIC_SOLANA_RPC_URL
    ).toBe("https://public.example.com");
  });

  test("the browser's RPC is refused where it could carry a key: a query string, a user name or password, or the server's RPC; the error names the variable and neither value", () => {
    // Made-up values, each carrying a made-up key.
    const serverRpc = "https://made-up-rpc.example.net/v2/made-up-path-key";
    const failure = (source: Record<string, string>) => {
      try {
        parseServerEnv({ ...base, ...source });
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a failure");
    };
    for (const [publicRpc, reason] of [
      ["https://public.example.org/?api-key=made-up-query-key", "query string"],
      ["https://public.example.org/rpc?made-up-query-key", "query string"],
      [
        "https://made-up-user:made-up-password@public.example.org",
        "user name or password",
      ],
      ["https://made-up-user@public.example.org/", "user name or password"],
      // The server's RPC as it is, or written another way.
      [serverRpc, "SOLANA_RPC_URL"],
      [`${serverRpc}/`, "SOLANA_RPC_URL"],
      [
        serverRpc.replace(
          "made-up-rpc.example.net",
          "MADE-UP-RPC.example.NET:443"
        ),
        "SOLANA_RPC_URL",
      ],
    ] as const) {
      const message = failure({
        SOLANA_RPC_URL: serverRpc,
        PUBLIC_SOLANA_RPC_URL: publicRpc,
      });
      expect(message).toContain(`PUBLIC_SOLANA_RPC_URL: must not`);
      expect(message).toContain(reason);
      for (const secret of [
        "made-up-query-key",
        "made-up-user",
        "made-up-password",
        "made-up-path-key",
        "example",
      ])
        expect(message).not.toContain(secret);
    }
    // In production too, with the server's real-looking RPC.
    expect(() =>
      parseServerEnv({
        ...production,
        PUBLIC_SOLANA_RPC_URL: production.SOLANA_RPC_URL,
      })
    ).toThrow(/PUBLIC_SOLANA_RPC_URL/);
  });

  test("the browser's RPC is taken where it carries no key: another RPC, a cluster's public endpoint, or one on this machine, as a local rehearsal sets both to", () => {
    for (const [serverRpc, publicRpc] of [
      [SECRET_RPC_URL, "https://public.example.org"],
      [SECRET_RPC_URL, "https://public.example.org/rpc/"],
      [
        "https://made-up-rpc.example.net/v2/made-up-path-key",
        "https://made-up-rpc.example.net",
      ],
      ["https://api.devnet.solana.com", "https://api.devnet.solana.com"],
      ["http://localhost:8899", "http://localhost:8899"],
      ["http://127.0.0.1:8999", "http://127.0.0.1:8999/"],
      ["http://[::1]:8899", "http://[::1]:8899"],
    ] as const)
      expect(
        parseServerEnv({
          ...base,
          SOLANA_RPC_URL: serverRpc,
          PUBLIC_SOLANA_RPC_URL: publicRpc,
        }).PUBLIC_SOLANA_RPC_URL
      ).toBe(publicRpc);
  });

  test("local defaults: the dev server's passkey origin, the cluster's public RPC", () => {
    const env = parseServerEnv(base);
    expect(env.PASSKEY_RP_ID).toBe("localhost");
    expect(env.PASSKEY_ORIGIN).toBe("http://localhost:3002");
    expect(env.SOLANA_RPC_URL).toBe("http://localhost:8899");
  });

  test("the encryption key must be 32 bytes, and errors never show values", () => {
    const failure = (source: Record<string, string>) => {
      try {
        parseServerEnv(source);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a failure");
    };
    const shortKey = failure({ ...base, WALLET_ENCRYPTION_KEY: "c2hvcnQ=" });
    expect(shortKey).toContain(
      "WALLET_ENCRYPTION_KEY: must be base64 of 32 bytes"
    );
    expect(shortKey).not.toContain("c2hvcnQ=");
    const badUrl = failure({
      ...base,
      SOLANA_RPC_URL: "not-a-url-with-secret-key",
    });
    expect(badUrl).toContain("SOLANA_RPC_URL");
    expect(badUrl).not.toContain("secret-key");
  });

  test("sign-in: X callback on the app URL; configured only with every Turnkey setting", () => {
    const env = parseServerEnv({ ...base, APP_URL: "http://localhost:3002/" });
    expect(env.X_REDIRECT_URI).toBe(
      "http://localhost:3002/auth/turnkey/callback"
    );
    expect(env.APP_ORIGIN).toBe("http://localhost:3002");
    expect(env.SIGN_IN_CONFIGURED).toBe(false);
    expect(env.TURNKEY_API_URL).toBe("https://api.turnkey.com");
    const settings: Record<string, string> = { ...production };
    delete settings.NODE_ENV;
    // A dev machine with every Turnkey setting: not mainnet, which runs in
    // production alone.
    delete settings.SOLANA_CLUSTER;
    expect(parseServerEnv({ ...base, ...settings }).SIGN_IN_CONFIGURED).toBe(
      true
    );
  });

  test("the fake Turnkey organization: dev mocks only, never in production, on this app's own routes", () => {
    expect(() => parseServerEnv({ ...production, TURNKEY_FAKE: "1" })).toThrow(
      /TURNKEY_FAKE/
    );
    expect(() =>
      parseServerEnv({
        NODE_ENV: "development",
        DATABASE_URL: base.DATABASE_URL,
        WALLET_ENCRYPTION_KEY: production.WALLET_ENCRYPTION_KEY,
        TURNKEY_FAKE: "1",
      })
    ).toThrow(/TURNKEY_FAKE/);
    const fake = parseServerEnv({ ...base, TURNKEY_FAKE: "1" });
    expect(fake.TURNKEY_FAKE).toBe(true);
    expect(fake.SIGN_IN_CONFIGURED).toBe(true);
    expect(fake.TURNKEY_API_URL).toBe("http://localhost:3002/api/dev/turnkey");
    expect(fake.X_AUTHORIZE_URL).toBe("http://localhost:3002/dev/fake-x");
    expect(fake.TURNKEY_API_PRIVATE_KEY).toBe("");
  });

  test("the fake permanent storage: dev mocks only, never in production", () => {
    expect(() =>
      parseServerEnv({ ...production, PERMANENT_STORAGE_FAKE: "1" })
    ).toThrow(/PERMANENT_STORAGE_FAKE/);
    expect(() =>
      parseServerEnv({
        NODE_ENV: "development",
        DATABASE_URL: base.DATABASE_URL,
        WALLET_ENCRYPTION_KEY: production.WALLET_ENCRYPTION_KEY,
        PERMANENT_STORAGE_FAKE: "1",
      })
    ).toThrow(/PERMANENT_STORAGE_FAKE/);
    expect(
      parseServerEnv({ ...base, PERMANENT_STORAGE_FAKE: "1" })
        .PERMANENT_STORAGE_FAKE
    ).toBe(true);
    expect(parseServerEnv(base).PERMANENT_STORAGE_FAKE).toBe(false);
    expect(parseServerEnv(production).PERMANENT_STORAGE_FAKE).toBe(false);
  });

  test("the leaderboard's live tokens: 50 by default, a whole number from 0, refused otherwise without its value", () => {
    expect(parseServerEnv(base).LEADERBOARD_LIVE_TOKENS).toBe(50);
    expect(
      parseServerEnv({ ...base, LEADERBOARD_LIVE_TOKENS: "" })
        .LEADERBOARD_LIVE_TOKENS
    ).toBe(50);
    expect(
      parseServerEnv({ ...base, LEADERBOARD_LIVE_TOKENS: " 0 " })
        .LEADERBOARD_LIVE_TOKENS
    ).toBe(0);
    expect(
      parseServerEnv({ ...production, LEADERBOARD_LIVE_TOKENS: "200" })
        .LEADERBOARD_LIVE_TOKENS
    ).toBe(200);
    for (const value of ["-1", "2.5", "many"])
      expect(() =>
        parseServerEnv({ ...base, LEADERBOARD_LIVE_TOKENS: value })
      ).toThrow(/LEADERBOARD_LIVE_TOKENS/);
  });

  test("the uploader key: a file path, optional (token creation refuses without it)", () => {
    expect(parseServerEnv(base).METADATA_UPLOADER_KEYPAIR_PATH).toBe("");
    expect(
      parseServerEnv({
        ...production,
        METADATA_UPLOADER_KEYPAIR_PATH: " /keys/uploader-keypair.json ",
      }).METADATA_UPLOADER_KEYPAIR_PATH
    ).toBe("/keys/uploader-keypair.json");
  });

  test("the approval key: a file in every environment, production too (the second review's H-26: the host holds it as a secret file; the start-up check needs it there)", () => {
    expect(parseServerEnv(base).APPROVAL_SIGNER_KEYPAIR_PATH).toBe("");
    expect(
      parseServerEnv({
        ...base,
        APPROVAL_SIGNER_KEYPAIR_PATH: " /keys/approval-keypair.json ",
      }).APPROVAL_SIGNER_KEYPAIR_PATH
    ).toBe("/keys/approval-keypair.json");
    expect(
      parseServerEnv({
        ...production,
        APPROVAL_SIGNER_KEYPAIR_PATH: "/run/secrets/approval-keypair.json",
      }).APPROVAL_SIGNER_KEYPAIR_PATH
    ).toBe("/run/secrets/approval-keypair.json");
    // Unset here; in production the start-up check refuses to run without
    // it (server-keys.ts: checkServerKeysAtStart).
    expect(parseServerEnv(production).APPROVAL_SIGNER_KEYPAIR_PATH).toBe("");
  });

  test("the bot check's two keys, read no more since its removal (2026-12-03): production starts without them, and with them left on the host", () => {
    // The production settings above have neither.
    expect(() => parseServerEnv(production)).not.toThrow();
    const left = parseServerEnv({
      ...production,
      TURNSTILE_SITE_KEY: "turnstile-site-key",
      TURNSTILE_SECRET_KEY: "turnstile-secret-key",
    });
    expect(Object.keys(left)).not.toContain("TURNSTILE_SITE_KEY");
    expect(Object.keys(left)).not.toContain("TURNSTILE_SECRET_KEY");
    expect(Object.values(left)).not.toContain("turnstile-secret-key");
  });

  test("the Birdeye key: required in production where the site runs with MARKET_DATA_SOURCE=birdeye, and nowhere else; never in an error", () => {
    expect(parseServerEnv(base).BIRDEYE_API_KEY).toBe("");
    expect(
      parseServerEnv({ ...base, BIRDEYE_API_KEY: "  " }).BIRDEYE_API_KEY
    ).toBe("");
    expect(
      parseServerEnv({ ...base, BIRDEYE_API_KEY: " birdeye-secret-key " })
        .BIRDEYE_API_KEY
    ).toBe("birdeye-secret-key");
    expect(parseServerEnv(production).BIRDEYE_API_KEY).toBe(
      "birdeye-secret-key"
    );

    // SOL's hours are CoinGecko's without the setting: production starts
    // without Birdeye's key.
    const settings: Record<string, string> = { ...production };
    delete settings.BIRDEYE_API_KEY;
    expect(parseServerEnv(settings).BIRDEYE_API_KEY).toBe("");
    const asked = { ...settings, MARKET_DATA_SOURCE: "birdeye" };
    expect(() => parseServerEnv(asked)).toThrow(/BIRDEYE_API_KEY: is required/);
    expect(
      parseServerEnv({ ...asked, BIRDEYE_API_KEY: "birdeye-secret-key" })
        .MARKET_DATA_SOURCE
    ).toBe("birdeye");
    // A job asks neither, whatever the setting: it starts without the key.
    const job: Record<string, string> = { ...asked };
    delete job.NEXT_RUNTIME;
    delete job.TURNKEY_API_PRIVATE_KEY_PATH;
    expect(parseServerEnv(job).PROCESS_KIND).toBe("script");
    // Another setting's problem doesn't show the key either.
    let message = "";
    try {
      parseServerEnv({ ...production, APP_URL: "not-a-url" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("APP_URL");
    expect(message).not.toContain("birdeye-secret-key");
  });

  test("the CoinGecko key: optional locally (no rate and no hours, so no dollars), required where the site runs in production, not in a job, never in an error", () => {
    expect(parseServerEnv(base).COINGECKO_API_KEY).toBe("");
    expect(
      parseServerEnv({ ...base, COINGECKO_API_KEY: "  " }).COINGECKO_API_KEY
    ).toBe("");
    expect(
      parseServerEnv({ ...base, COINGECKO_API_KEY: " coingecko-secret-key " })
        .COINGECKO_API_KEY
    ).toBe("coingecko-secret-key");
    expect(parseServerEnv(production).COINGECKO_API_KEY).toBe(
      "coingecko-secret-key"
    );
    // The site's own process (Next's) asks CoinGecko for the SOL/USD rate:
    // without the key it doesn't start.
    const site: Record<string, string> = { ...production };
    delete site.COINGECKO_API_KEY;
    expect(() => parseServerEnv(site)).toThrow(
      /COINGECKO_API_KEY: is required/
    );
    // A job never asks CoinGecko, and starts without it (Railway's `jobs`
    // has none).
    const job: Record<string, string> = { ...site };
    delete job.NEXT_RUNTIME;
    delete job.TURNKEY_API_PRIVATE_KEY_PATH;
    expect(parseServerEnv(job).COINGECKO_API_KEY).toBe("");
    // Another setting's problem doesn't show the key.
    let message = "";
    try {
      parseServerEnv({ ...production, APP_URL: "not-a-url" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("APP_URL");
    expect(message).not.toContain("coingecko-secret-key");
  });

  test("the mail and X lookup keys: optional locally, required in production, never in an error", () => {
    const local = parseServerEnv(base);
    expect([
      local.RESEND_API_KEY,
      local.MAIL_FROM,
      local.TWITTERAPI_IO_KEY,
    ]).toEqual(["", "", ""]);
    const set = parseServerEnv({
      ...base,
      RESEND_API_KEY: " resend-secret-key ",
      MAIL_FROM: " Bench <hello@bench.markets> ",
      TWITTERAPI_IO_KEY: " twitterapi-secret-key ",
    });
    expect([set.RESEND_API_KEY, set.MAIL_FROM, set.TWITTERAPI_IO_KEY]).toEqual([
      "resend-secret-key",
      "Bench <hello@bench.markets>",
      "twitterapi-secret-key",
    ]);
    for (const key of ["RESEND_API_KEY", "MAIL_FROM", "TWITTERAPI_IO_KEY"]) {
      const settings: Record<string, string> = { ...production };
      delete settings[key];
      expect(() => parseServerEnv(settings)).toThrow(
        new RegExp(`${key}: is required`)
      );
    }
    // Another setting's problem shows neither key.
    let message = "";
    try {
      parseServerEnv({ ...production, APP_URL: "not-a-url" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("APP_URL");
    expect(message).not.toContain("resend-secret-key");
    expect(message).not.toContain("twitterapi-secret-key");
  });

  test("founders by X account id", () => {
    expect(
      parseServerEnv({ ...base, FOUNDER_X_USER_IDS: " 123, 456 ,," })
        .FOUNDER_X_USER_IDS
    ).toEqual(["123", "456"]);
    expect(parseServerEnv(base).FOUNDER_X_USER_IDS).toEqual([]);
  });
});

describe("the browser's RPC, Bench's provider (the verification round's N-05)", () => {
  const problem = (source: Record<string, string>) => {
    try {
      parseServerEnv(source);
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };

  test("production names it, over https", () => {
    expect(parseServerEnv(production).PUBLIC_SOLANA_RPC_URL).toBe(
      "https://browser-rpc.example.org"
    );
    expect(problem({ ...production, PUBLIC_SOLANA_RPC_URL: "" })).toContain(
      "PUBLIC_SOLANA_RPC_URL: is required"
    );
    for (const rpc of [
      "http://browser-rpc.example.org",
      "http://localhost:8899",
      "http://127.0.0.1:8899",
    ])
      expect(problem({ ...production, PUBLIC_SOLANA_RPC_URL: rpc })).toContain(
        "PUBLIC_SOLANA_RPC_URL: must be https in production"
      );
  });

  test("outside production: https, or http on this machine", () => {
    for (const rpc of [
      "https://browser-rpc.example.org",
      "http://localhost:8899",
      "http://[::1]:8899",
    ])
      expect(
        parseServerEnv({ ...base, PUBLIC_SOLANA_RPC_URL: rpc })
          .PUBLIC_SOLANA_RPC_URL
      ).toBe(rpc);
    expect(
      problem({ ...base, PUBLIC_SOLANA_RPC_URL: "http://rpc.example.org" })
    ).toContain(
      "PUBLIC_SOLANA_RPC_URL: must be https (http only for an RPC on this machine)"
    );
    // Without one, the cluster's public endpoint, as before.
    expect(parseServerEnv(base).PUBLIC_SOLANA_RPC_URL).toBe(
      "http://localhost:8899"
    );
  });
});

describe("Bench's two mail keys and their daily caps (the verification round's N-06)", () => {
  const problem = (source: Record<string, string>) => {
    try {
      parseServerEnv(source);
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };

  test("security mail has a key of its own, never the other key, and its sender is MAIL_FROM unless named", () => {
    const env = parseServerEnv(production);
    expect(env.RESEND_SECURITY_API_KEY).toBe("resend-security-secret-key");
    expect(env.SECURITY_MAIL_FROM).toBe("Bench <hello@bench.markets>");
    expect(
      parseServerEnv({
        ...production,
        SECURITY_MAIL_FROM: "Bench <security@mail.bench.markets>",
      }).SECURITY_MAIL_FROM
    ).toBe("Bench <security@mail.bench.markets>");
    const same = problem({
      ...production,
      RESEND_SECURITY_API_KEY: production.RESEND_API_KEY,
    });
    expect(same).toContain(
      "RESEND_SECURITY_API_KEY: must be another key than RESEND_API_KEY"
    );
    expect(same).not.toContain("resend-secret-key");
    expect(
      problem({
        ...base,
        RESEND_API_KEY: "re_dev",
        RESEND_SECURITY_API_KEY: "re_dev",
      })
    ).toContain("RESEND_SECURITY_API_KEY: must be another key");
    // A dev machine with one key: security mail then takes it (outside-runtime.ts).
    expect(
      parseServerEnv({ ...base, RESEND_API_KEY: "re_dev" })
        .RESEND_SECURITY_API_KEY
    ).toBe("");
  });

  test("the daily caps: the defaults, any of them named in their place, and a list that isn't one refused", () => {
    expect(parseServerEnv(base).MAIL_DAILY_CAPS).toEqual({
      code: 2_000,
      recovery_code: 200,
      replacement: 200,
      notice: 2_000,
      invitation: 5_000,
      closing_soon: 10_000,
      level_public: 5_000,
    });
    expect(
      parseServerEnv({ ...base, MAIL_DAILY_CAPS: "code=500, closing_soon=0" })
        .MAIL_DAILY_CAPS
    ).toMatchObject({ code: 500, closing_soon: 0, notice: 2_000 });
    for (const bad of [
      "code",
      "code=many",
      "code=-1",
      "code=1.5",
      "code=2000000",
      "codes=5",
      "code=5,code=6",
      "code=5;notice=6",
    ])
      expect(problem({ ...base, MAIL_DAILY_CAPS: bad })).toContain(
        "MAIL_DAILY_CAPS: kind=count pairs"
      );
  });
});

describe("what Bench's payer may pay in a day (the verification round's N-07)", () => {
  const problem = (source: Record<string, string>) => {
    try {
      parseServerEnv(source);
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };
  const SOL = 1_000_000_000n;

  test("the defaults, and any kind named in their place, the day's total and a member's amount in SOL", () => {
    const { PAYER_BUDGET, SETTLE_SALES_DAILY_MAX_LAMPORTS } =
      parseServerEnv(base);
    expect(PAYER_BUDGET.deposit).toEqual({ day: 50n * SOL, member: SOL / 20n });
    expect(PAYER_BUDGET.token_opening).toEqual({
      day: 20n * SOL,
      member: SOL / 25n,
    });
    // The settle job's ceiling: 40 SOL a day in production; none outside
    // production unless it is set.
    expect(SETTLE_SALES_DAILY_MAX_LAMPORTS).toBeNull();
    expect(parseServerEnv(production).SETTLE_SALES_DAILY_MAX_LAMPORTS).toBe(
      40n * SOL
    );
    const named = parseServerEnv({
      ...base,
      PAYER_BUDGET_SOL: "deposit=50/0.1,fee_claim=0.5/0.001",
      SETTLE_SALES_DAILY_MAX_SOL: "7.5",
    });
    expect(named.PAYER_BUDGET.deposit).toEqual({
      day: 50n * SOL,
      member: SOL / 10n,
    });
    expect(named.PAYER_BUDGET.fee_claim).toEqual({
      day: SOL / 2n,
      member: SOL / 1_000n,
    });
    expect(named.PAYER_BUDGET.first_pull_key.day).toBe(4n * SOL);
    expect(named.SETTLE_SALES_DAILY_MAX_LAMPORTS).toBe(7_500_000_000n);
  });

  test("a list that isn't one is refused, and so is a member's amount above the day's, and a ceiling of nothing", () => {
    for (const bad of [
      "deposit=50",
      "deposit=50/0.1/1",
      "deposit=0.1/50",
      "withdraw=1/1",
      "close=1/1",
      "deposit=-1/0",
      "deposit=1/0.0000000001",
    ])
      expect(problem({ ...base, PAYER_BUDGET_SOL: bad })).toContain(
        "PAYER_BUDGET_SOL: kind=day/member pairs"
      );
    for (const bad of ["0", "-1", "lots", "1.0000000001"])
      expect(problem({ ...base, SETTLE_SALES_DAILY_MAX_SOL: bad })).toContain(
        "SETTLE_SALES_DAILY_MAX_SOL: an amount of SOL above 0"
      );
  });
});

describe("the trial's two settings (docs/docs-index.md, steps 19 and 26)", () => {
  test("TRIAL_X_USER_IDS is a list of X account ids, as FOUNDER_X_USER_IDS is: empty without it", () => {
    expect(parseServerEnv(base).TRIAL_X_USER_IDS).toEqual([]);
    expect(
      parseServerEnv({ ...base, TRIAL_X_USER_IDS: " 111 ,222,, 333 ," })
        .TRIAL_X_USER_IDS
    ).toEqual(["111", "222", "333"]);
    // The two lists are told apart.
    const both = parseServerEnv({
      ...base,
      FOUNDER_X_USER_IDS: "1",
      TRIAL_X_USER_IDS: "2",
    });
    expect([both.FOUNDER_X_USER_IDS, both.TRIAL_X_USER_IDS]).toEqual([
      ["1"],
      ["2"],
    ]);
  });

  test("TRIAL_TOKENS_SHOWN shows the trial tokens with `1` alone: hidden without it, in production too", () => {
    expect(parseServerEnv(base).TRIAL_TOKENS_SHOWN).toBe(false);
    expect(parseServerEnv(production).TRIAL_TOKENS_SHOWN).toBe(false);
    for (const other of ["", "0", "true", "yes", "on", "11"])
      expect([
        other,
        parseServerEnv({ ...base, TRIAL_TOKENS_SHOWN: other })
          .TRIAL_TOKENS_SHOWN,
      ]).toEqual([other, false]);
    expect(
      parseServerEnv({ ...production, TRIAL_TOKENS_SHOWN: "1" })
        .TRIAL_TOKENS_SHOWN
    ).toBe(true);
  });

  test("CLOSES_PAUSED pauses closing with `1` alone: nothing is paused without it, in production too", () => {
    expect(parseServerEnv(base).CLOSES_PAUSED).toBe(false);
    expect(parseServerEnv(production).CLOSES_PAUSED).toBe(false);
    for (const other of ["", "0", "true", "yes", "on", "11"])
      expect([
        other,
        parseServerEnv({ ...base, CLOSES_PAUSED: other }).CLOSES_PAUSED,
      ]).toEqual([other, false]);
    expect(
      parseServerEnv({ ...production, CLOSES_PAUSED: "1" }).CLOSES_PAUSED
    ).toBe(true);
  });

  test("MARKET_DATA_SOURCE: GeckoTerminal where it isn't said, Birdeye where it is, and no other word", () => {
    expect(MARKET_DATA_SOURCES).toEqual(["geckoterminal", "birdeye"]);
    for (const settings of [base, production]) {
      for (const unset of [undefined, "", "  "])
        expect(
          parseServerEnv({ ...settings, MARKET_DATA_SOURCE: unset })
            .MARKET_DATA_SOURCE
        ).toBe("geckoterminal");
      for (const source of MARKET_DATA_SOURCES)
        expect(
          parseServerEnv({ ...settings, MARKET_DATA_SOURCE: ` ${source} ` })
            .MARKET_DATA_SOURCE
        ).toBe(source);
      // A word that names neither stops the server: charts from the wrong
      // place would look like nobody's mistake.
      for (const other of ["Birdeye", "coingecko", "none", "1"])
        expect(() =>
          parseServerEnv({ ...settings, MARKET_DATA_SOURCE: other })
        ).toThrow(
          /MARKET_DATA_SOURCE: must be geckoterminal or birdeye, or left out for geckoterminal/
        );
    }
  });
});

describe("who gets the alerts (ALERT_EMAILS; docs/docs-index.md, step 26)", () => {
  test("a list of addresses, each once; none without the setting, outside production", () => {
    expect(parseServerEnv(base).ALERT_EMAILS).toEqual([]);
    expect(parseServerEnv({ ...base, ALERT_EMAILS: "" }).ALERT_EMAILS).toEqual(
      []
    );
    expect(parseServerEnv(production).ALERT_EMAILS).toEqual([
      "first@example.com",
      "second@example.com",
    ]);
    expect(
      parseServerEnv({
        ...base,
        ALERT_EMAILS: " a@example.com , b@example.org,,a@example.com ,",
      }).ALERT_EMAILS
    ).toEqual(["a@example.com", "b@example.org"]);
  });

  test("production doesn't start without one: an alert reaches nobody any other way", () => {
    const unsaid: Record<string, string> = { ...production };
    delete unsaid.ALERT_EMAILS;
    for (const source of [
      unsaid,
      { ...production, ALERT_EMAILS: "" },
      { ...production, ALERT_EMAILS: " , " },
    ])
      expect(() => parseServerEnv(source)).toThrow(/ALERT_EMAILS/);
  });

  test("anything that isn't a list of addresses is refused, and the refusal quotes none of it", () => {
    const eleven = Array.from(
      { length: 11 },
      (_, index) => `n${index}@example.org`
    ).join(",");
    for (const value of [
      "not-an-address",
      "a@example.org b@example.org",
      "a@example.org;b@example.org",
      "Someone <a@example.org>",
      "a@localhost",
      "a@@example.org",
      "@example.org",
      "a@example.org.",
      `${"x".repeat(250)}@example.org`,
      eleven,
    ]) {
      let message = "";
      try {
        parseServerEnv({ ...base, ALERT_EMAILS: value });
      } catch (error) {
        message = (error as Error).message;
      }
      expect([
        value,
        message.includes("ALERT_EMAILS: email addresses"),
      ]).toEqual([value, true]);
      // The rule's own example is all it names.
      expect(message).not.toContain(value);
    }
    // Ten are taken.
    expect(
      parseServerEnv({
        ...base,
        ALERT_EMAILS: eleven.split(",").slice(0, 10).join(","),
      }).ALERT_EMAILS
    ).toHaveLength(10);
  });
});
