import "server-only";
import { readFile } from "node:fs/promises";
import { getPublicKey } from "@turnkey/crypto";
import { fileErrorCode } from "../chain/keypair-bytes";
import { serverEnv, type ServerEnv } from "./env";
import { servedPathProblem } from "./server-keys";

/**
 * Bench's API keys in its parent Turnkey organization (the verification
 * round's R-H-07, N01-X1). Whoever holds the server's key and a member's X
 * login can reach that member's wallet without Bench, past the passkey:
 * the key is the wallets' custody, and is kept as Bench's other server keys
 * are.
 *
 * - **The server's key** (Next's server alone): TURNKEY_API_PUBLIC_KEY, and
 *   its private half in a file only the server's user can read,
 *   TURNKEY_API_PRIVATE_KEY_PATH, which the host provides as a secret (on
 *   Railway the start command writes it from the sealed variable
 *   TURNKEY_API_PRIVATE_KEY: scripts/start-with-key-files.sh). Never the
 *   key itself in a variable in production (env.ts).
 * - **The scripts' key**: every job and script that asks Turnkey (the
 *   go-live drift sweep, the token opener's run, the bar, the session
 *   profile's check) runs with a key of its own, another Turnkey API user's:
 *   TURNKEY_SCRIPT_API_PUBLIC_KEY, TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH. So
 *   the server's key never leaves the server's host, and either can be
 *   revoked alone. In production a job without it asks Turnkey nothing; on a
 *   dev machine, without it, a script takes the one key there is.
 *
 * Which process is which is Next's word: the server is the process Next
 * runs (NEXT_RUNTIME, env.ts: PROCESS_KIND). A key is checked as it loads:
 * the file may not lie where Next serves files (`public/`, a root
 * `static/`, `.next/`; server-keys.ts: servedPathProblem, as for Bench's
 * other keys: the follow-up round's 04-3), it must hold a P-256 private key
 * (64 hex digits, Turnkey's form), and its public half must be the one
 * named beside it, or nothing is asked. No message quotes a key or a
 * file's text.
 */

/** A Turnkey API key pair, loaded: its private half never leaves this process's memory. */
export type TurnkeyApiKey = {
  /** Whose key it is: the server's, or the scripts'. */
  role: "server" | "script";
  /** Compressed P-256, hex: as Turnkey lists it. */
  publicKey: string;
  /** The private half, hex: only for the stamper. */
  privateKey: string;
};

/** A Turnkey API key that can't be used: missing, unreadable, or not the pair named. */
export class TurnkeyKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnkeyKeyError";
  }
}

export type TurnkeyKeySettings = Pick<
  ServerEnv,
  | "NODE_ENV"
  | "PROCESS_KIND"
  | "TURNKEY_API_PUBLIC_KEY"
  | "TURNKEY_API_PRIVATE_KEY"
  | "TURNKEY_API_PRIVATE_KEY_PATH"
  | "TURNKEY_SCRIPT_API_PUBLIC_KEY"
  | "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH"
>;

const PRIVATE_KEY_HEX = /^[0-9a-f]{64}$/;

/** The private key in a key file's text, checked against its public half. */
function checkedPair(
  text: string,
  publicKey: string,
  names: { file: string; publicKey: string }
): string {
  const privateKey = text.trim().toLowerCase();
  if (!PRIVATE_KEY_HEX.test(privateKey))
    throw new TurnkeyKeyError(
      `${names.file} doesn't hold a Turnkey API private key (64 hex digits)`
    );
  let derived: string;
  try {
    derived = Buffer.from(
      getPublicKey(Uint8Array.from(Buffer.from(privateKey, "hex")), true)
    ).toString("hex");
  } catch {
    throw new TurnkeyKeyError(
      `${names.file} doesn't hold a Turnkey API private key (64 hex digits)`
    );
  }
  if (derived !== publicKey.trim().toLowerCase())
    throw new TurnkeyKeyError(
      `${names.file}'s key isn't the one ${names.publicKey} names`
    );
  return privateKey;
}

/**
 * Reads a key file, quoting nothing of it. One where Next serves files
 * (`appRoot` the app's folder) is refused before it is read: Next would
 * hand it to anyone who asks for it.
 */
async function keyFileText(
  path: string,
  name: string,
  read: (path: string) => Promise<string>,
  appRoot: string
): Promise<string> {
  const served = servedPathProblem(path, appRoot);
  if (served)
    throw new TurnkeyKeyError(`Turnkey's key is refused: ${name} ${served}`);
  try {
    return await read(path);
  } catch (error) {
    throw new TurnkeyKeyError(
      `The file ${name} names can't be read${fileErrorCode(error)}`
    );
  }
}

/** Loads this process's Turnkey API key (see the top of this file). `appRoot`: the app's folder, the process's by default. */
export async function loadTurnkeyApiKey(
  settings: TurnkeyKeySettings = serverEnv,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
  appRoot: string = process.cwd()
): Promise<TurnkeyApiKey> {
  const production = settings.NODE_ENV === "production";
  if (
    settings.PROCESS_KIND === "script" &&
    (settings.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH || production)
  ) {
    if (
      !settings.TURNKEY_SCRIPT_API_PUBLIC_KEY ||
      !settings.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH
    )
      throw new TurnkeyKeyError(
        "A job or script asks Turnkey with its own key: TURNKEY_SCRIPT_API_PUBLIC_KEY and TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH are not set"
      );
    return {
      role: "script",
      publicKey: settings.TURNKEY_SCRIPT_API_PUBLIC_KEY.trim().toLowerCase(),
      privateKey: checkedPair(
        await keyFileText(
          settings.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH,
          "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH",
          read,
          appRoot
        ),
        settings.TURNKEY_SCRIPT_API_PUBLIC_KEY,
        {
          file: "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH",
          publicKey: "TURNKEY_SCRIPT_API_PUBLIC_KEY",
        }
      ),
    };
  }
  if (!settings.TURNKEY_API_PUBLIC_KEY)
    throw new TurnkeyKeyError("TURNKEY_API_PUBLIC_KEY is not set");
  const names = {
    file: "TURNKEY_API_PRIVATE_KEY_PATH",
    publicKey: "TURNKEY_API_PUBLIC_KEY",
  };
  let text: string;
  if (settings.TURNKEY_API_PRIVATE_KEY_PATH)
    text = await keyFileText(
      settings.TURNKEY_API_PRIVATE_KEY_PATH,
      "TURNKEY_API_PRIVATE_KEY_PATH",
      read,
      appRoot
    );
  else if (settings.TURNKEY_API_PRIVATE_KEY && !production) {
    text = settings.TURNKEY_API_PRIVATE_KEY;
    names.file = "TURNKEY_API_PRIVATE_KEY";
  } else
    throw new TurnkeyKeyError(
      production
        ? "TURNKEY_API_PRIVATE_KEY_PATH is not set"
        : "Neither TURNKEY_API_PRIVATE_KEY_PATH nor TURNKEY_API_PRIVATE_KEY is set"
    );
  return {
    role: "server",
    publicKey: settings.TURNKEY_API_PUBLIC_KEY.trim().toLowerCase(),
    privateKey: checkedPair(text, settings.TURNKEY_API_PUBLIC_KEY, names),
  };
}

/**
 * The server's check of its Turnkey key at start (instrumentation.ts), as
 * for its other keys: in production the key file must load, lie where Next
 * serves no file, and be the pair named, or the server serves nothing;
 * elsewhere it is checked where one is configured. The fake organization
 * needs none. Says what it did, naming no key.
 */
export async function checkTurnkeyKeyAtStart(
  settings: TurnkeyKeySettings & Pick<ServerEnv, "TURNKEY_FAKE"> = serverEnv,
  read?: (path: string) => Promise<string>,
  appRoot?: string
): Promise<"loaded" | "none" | "fake"> {
  if (settings.TURNKEY_FAKE) return "fake";
  const configured =
    settings.NODE_ENV === "production" ||
    (settings.PROCESS_KIND === "server"
      ? Boolean(
          settings.TURNKEY_API_PUBLIC_KEY &&
          (settings.TURNKEY_API_PRIVATE_KEY_PATH ||
            settings.TURNKEY_API_PRIVATE_KEY)
        )
      : Boolean(settings.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH));
  if (!configured) return "none";
  await loadTurnkeyApiKey(settings, read, appRoot);
  return "loaded";
}
