import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { generateP256KeyPair } from "@turnkey/crypto";
import "./test-env";
import {
  checkTurnkeyKeyAtStart,
  loadTurnkeyApiKey,
  TurnkeyKeyError,
  type TurnkeyKeySettings,
} from "./turnkey-api-key";

// Bench's Turnkey API keys (turnkey-api-key.ts; the verification round's
// R-H-07): the server's a file, the scripts' their own, each the pair named.
// Fake keys made here, never anyone's.

const server = generateP256KeyPair();
const script = generateP256KeyPair();

const settings = (
  overrides: Partial<TurnkeyKeySettings> = {}
): TurnkeyKeySettings => ({
  NODE_ENV: "production",
  PROCESS_KIND: "server",
  TURNKEY_API_PUBLIC_KEY: server.publicKey,
  TURNKEY_API_PRIVATE_KEY: "",
  TURNKEY_API_PRIVATE_KEY_PATH: "/run/secrets/turnkey-api.key",
  TURNKEY_SCRIPT_API_PUBLIC_KEY: "",
  TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "",
  ...overrides,
});

/** A disk of key files, as the start command writes them; a path it lacks is ENOENT. */
const disk =
  (files: Record<string, string>) =>
  async (path: string): Promise<string> => {
    if (path in files) return files[path];
    throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), {
      code: "ENOENT",
    });
  };

/** The refusal's words, or "" for none. */
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "";
  } catch (error) {
    expect(error).toBeInstanceOf(TurnkeyKeyError);
    return (error as Error).message;
  }
}

describe("the server's Turnkey key", () => {
  test("comes from its file, the pair named: hex, spaces and a line end around it dropped", async () => {
    const key = await loadTurnkeyApiKey(
      settings(),
      disk({ "/run/secrets/turnkey-api.key": `${server.privateKey}\n` })
    );
    expect(key).toEqual({
      role: "server",
      publicKey: server.publicKey,
      privateKey: server.privateKey,
    });
  });

  test("a file that is missing, isn't a key, or holds another pair's: refused, quoting nothing of it", async () => {
    const other = generateP256KeyPair();
    for (const [files, said] of [
      [
        {},
        "The file TURNKEY_API_PRIVATE_KEY_PATH names can't be read (ENOENT)",
      ],
      [
        { "/run/secrets/turnkey-api.key": "not a key at all" },
        "TURNKEY_API_PRIVATE_KEY_PATH doesn't hold a Turnkey API private key (64 hex digits)",
      ],
      [
        { "/run/secrets/turnkey-api.key": `${server.privateKey}00` },
        "TURNKEY_API_PRIVATE_KEY_PATH doesn't hold a Turnkey API private key (64 hex digits)",
      ],
      [
        { "/run/secrets/turnkey-api.key": other.privateKey },
        "TURNKEY_API_PRIVATE_KEY_PATH's key isn't the one TURNKEY_API_PUBLIC_KEY names",
      ],
    ] as const) {
      const message = await refusal(loadTurnkeyApiKey(settings(), disk(files)));
      expect(message).toBe(said);
      expect(message).not.toContain(other.privateKey.slice(0, 12));
      expect(message).not.toContain(server.privateKey.slice(0, 12));
    }
  });

  test("the key itself in the variable only on a dev machine; production wants the file", async () => {
    expect(
      await loadTurnkeyApiKey(
        settings({
          NODE_ENV: "development",
          TURNKEY_API_PRIVATE_KEY_PATH: "",
          TURNKEY_API_PRIVATE_KEY: server.privateKey,
        }),
        disk({})
      )
    ).toMatchObject({ role: "server", privateKey: server.privateKey });
    expect(
      await refusal(
        loadTurnkeyApiKey(
          settings({
            TURNKEY_API_PRIVATE_KEY_PATH: "",
            TURNKEY_API_PRIVATE_KEY: server.privateKey,
          }),
          disk({})
        )
      )
    ).toBe("TURNKEY_API_PRIVATE_KEY_PATH is not set");
  });
});

describe("the scripts' Turnkey key", () => {
  const scriptSettings = (overrides: Partial<TurnkeyKeySettings> = {}) =>
    settings({
      PROCESS_KIND: "script",
      TURNKEY_API_PRIVATE_KEY_PATH: "",
      TURNKEY_SCRIPT_API_PUBLIC_KEY: script.publicKey,
      TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "/run/secrets/turnkey-script.key",
      ...overrides,
    });

  test("a job or script asks Turnkey with its own key, never the server's", async () => {
    const files = {
      "/run/secrets/turnkey-script.key": script.privateKey,
      "/run/secrets/turnkey-api.key": server.privateKey,
    };
    expect(await loadTurnkeyApiKey(scriptSettings(), disk(files))).toEqual({
      role: "script",
      publicKey: script.publicKey,
      privateKey: script.privateKey,
    });
    // In production, without its own: nothing, even with the server's beside it.
    expect(
      await refusal(
        loadTurnkeyApiKey(
          scriptSettings({
            TURNKEY_SCRIPT_API_PUBLIC_KEY: "",
            TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "",
            TURNKEY_API_PRIVATE_KEY_PATH: "/run/secrets/turnkey-api.key",
          }),
          disk(files)
        )
      )
    ).toBe(
      "A job or script asks Turnkey with its own key: TURNKEY_SCRIPT_API_PUBLIC_KEY and TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH are not set"
    );
    // Its file must be its own pair.
    expect(
      await refusal(
        loadTurnkeyApiKey(
          scriptSettings(),
          disk({ "/run/secrets/turnkey-script.key": server.privateKey })
        )
      )
    ).toBe(
      "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH's key isn't the one TURNKEY_SCRIPT_API_PUBLIC_KEY names"
    );
  });

  test("on a dev machine without a key of its own, a script takes the one there is", async () => {
    expect(
      await loadTurnkeyApiKey(
        scriptSettings({
          NODE_ENV: "development",
          TURNKEY_SCRIPT_API_PUBLIC_KEY: "",
          TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "",
          TURNKEY_API_PRIVATE_KEY: server.privateKey,
        }),
        disk({})
      )
    ).toMatchObject({ role: "server", publicKey: server.publicKey });
  });
});

describe("the server's Turnkey key at start", () => {
  test("in production it must load; elsewhere it is checked where configured; the fake needs none", async () => {
    const good = disk({ "/run/secrets/turnkey-api.key": server.privateKey });
    expect(
      await checkTurnkeyKeyAtStart({ ...settings(), TURNKEY_FAKE: false }, good)
    ).toBe("loaded");
    expect(
      await refusal(
        checkTurnkeyKeyAtStart({ ...settings(), TURNKEY_FAKE: false }, disk({}))
      )
    ).toContain("can't be read");
    expect(
      await checkTurnkeyKeyAtStart(
        {
          ...settings({
            NODE_ENV: "development",
            TURNKEY_API_PRIVATE_KEY_PATH: "",
          }),
          TURNKEY_FAKE: false,
        },
        disk({})
      )
    ).toBe("none");
    expect(
      await checkTurnkeyKeyAtStart({ ...settings(), TURNKEY_FAKE: true })
    ).toBe("fake");
  });
});

describe("a Turnkey key file where Next serves files (the follow-up round's 04-3)", () => {
  // An app folder of its own: served folders, and one that isn't.
  const app = mkdtempSync(join(tmpdir(), "bench-turnkey-served-"));
  afterAll(() => rmSync(app, { recursive: true, force: true }));
  for (const folder of ["public", "static", ".next", "secrets"])
    mkdirSync(join(app, folder));
  /** A disk that fails any read: a refused path is never read. */
  const unread = async (path: string): Promise<string> => {
    throw new Error(`read ${path}`);
  };

  test("the server's key and the scripts' are refused under public/, a root static/ or .next/, before the file is read, naming the setting and the folder", async () => {
    for (const folder of ["public", "static", ".next"]) {
      const at = join(app, folder, "turnkey.hex");
      expect(
        await refusal(
          loadTurnkeyApiKey(
            settings({ TURNKEY_API_PRIVATE_KEY_PATH: at }),
            unread,
            app
          )
        )
      ).toBe(
        `Turnkey's key is refused: TURNKEY_API_PRIVATE_KEY_PATH is under ${folder}/, which Next serves`
      );
      expect(
        await refusal(
          loadTurnkeyApiKey(
            settings({
              PROCESS_KIND: "script",
              TURNKEY_API_PRIVATE_KEY_PATH: "",
              TURNKEY_SCRIPT_API_PUBLIC_KEY: script.publicKey,
              TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: at,
            }),
            unread,
            app
          )
        )
      ).toBe(
        `Turnkey's key is refused: TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH is under ${folder}/, which Next serves`
      );
    }
  });

  test("the start check refuses it too, so the server doesn't serve; a key file elsewhere in the app's folder loads", async () => {
    const served = join(app, "public", "turnkey.hex");
    expect(
      await refusal(
        checkTurnkeyKeyAtStart(
          {
            ...settings({ TURNKEY_API_PRIVATE_KEY_PATH: served }),
            TURNKEY_FAKE: false,
          },
          unread,
          app
        )
      )
    ).toBe(
      "Turnkey's key is refused: TURNKEY_API_PRIVATE_KEY_PATH is under public/, which Next serves"
    );
    const kept = join(app, "secrets", "turnkey.hex");
    expect(
      await checkTurnkeyKeyAtStart(
        {
          ...settings({ TURNKEY_API_PRIVATE_KEY_PATH: kept }),
          TURNKEY_FAKE: false,
        },
        disk({ [kept]: server.privateKey }),
        app
      )
    ).toBe("loaded");
  });
});
