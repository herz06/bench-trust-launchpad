import { chmodSync, existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";

// Railway's start command (scripts/start-with-key-files.sh): it writes each
// key variable into a file only its user can read and starts the command with
// the paths alone (docs/connections-and-approvals.md, section 5, Server
// secrets). The command here is a small script that reports what it was
// given: its variables, the files and their modes, its own process
// environment, and its parent.

const SCRIPT = join(import.meta.dir, "..", "start-with-key-files.sh");
const KEYPAIR_NAMES = [
  "BENCH_PAYER_KEYPAIR",
  "APPROVAL_SIGNER_KEYPAIR",
  "METADATA_UPLOADER_KEYPAIR",
] as const;
// Turnkey's API keys, the server's and the jobs' (the verification round's
// R-H-07): 64 hex digits each, not a keypair file's array.
const HEX_NAMES = [
  "TURNKEY_API_PRIVATE_KEY",
  "TURNKEY_SCRIPT_API_PRIVATE_KEY",
] as const;
const NAMES = [...KEYPAIR_NAMES, ...HEX_NAMES] as const;
const HAS_SHM = existsSync("/dev/shm");
const HAS_PROC = existsSync("/proc/self/environ");

const REPORT = `
const fs = require("node:fs");
const path = require("node:path");
const names = ${JSON.stringify(NAMES)};
const report = { ppid: process.ppid, umask: process.umask(), variables: {}, paths: {}, texts: {}, fileModes: {}, folderModes: {}, environ: "" };
for (const name of names) {
  report.variables[name] = process.env[name] ?? null;
  const file = process.env[name + "_PATH"] ?? null;
  report.paths[name] = file;
  if (!file) continue;
  try {
    report.texts[name] = fs.readFileSync(file, "utf8");
    report.fileModes[name] = (fs.statSync(file).mode & 0o777).toString(8);
    report.folderModes[name] = (fs.statSync(path.dirname(file)).mode & 0o777).toString(8);
  } catch {}
}
try { report.environ = fs.readFileSync("/proc/self/environ", "utf8"); } catch {}
process.stdout.write(JSON.stringify(report));
`;

type Report = {
  ppid: number;
  umask: number;
  variables: Record<string, string | null>;
  paths: Record<string, string | null>;
  texts: Record<string, string>;
  fileModes: Record<string, string>;
  folderModes: Record<string, string>;
  environ: string;
};

// Every folder a run made is removed at the end, also when a check failed
// before the run's report was read: those under /dev/shm by comparing with
// what was there before this file ran.
const madeFolders = new Set<string>();
const shmBefore = new Set(keyFolders());
afterAll(() => {
  for (const name of keyFolders())
    if (!shmBefore.has(name)) madeFolders.add(join("/dev/shm", name));
  for (const folder of madeFolders) {
    try {
      chmodSync(folder, 0o700);
    } catch {}
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A keypair file's text that is no one's key: 64 numbers, another run per seed. */
function fakeKeyText(seed: number): string {
  return JSON.stringify(
    Array.from({ length: 64 }, (_, i) => (i * 37 + seed * 11 + 5) % 256)
  );
}

/** A Turnkey API private key's text that is no one's key: 64 hex digits, another per seed. */
function fakeHexKey(seed: number): string {
  return Array.from({ length: 32 }, (_, i) =>
    ((i * 53 + seed * 29 + 7) % 256).toString(16).padStart(2, "0")
  ).join("");
}

function start(
  env: Record<string, string>,
  command: string[] = [process.execPath, "-e", REPORT],
  umask?: string
) {
  // With a umask, a shell sets it first and then becomes the script.
  const argv = umask
    ? ["/bin/sh", "-c", `umask ${umask} && exec /bin/sh "$0" "$@"`, SCRIPT]
    : ["/bin/sh", SCRIPT];
  const run = Bun.spawnSync([...argv, ...command], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: run.exitCode,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString(),
  };
}

function reportOf(env: Record<string, string>, umask?: string): Report {
  const run = start(env, undefined, umask);
  expect(run.stderr).toBe("");
  expect(run.code).toBe(0);
  const report = JSON.parse(run.stdout) as Report;
  for (const file of Object.values(report.paths))
    if (file?.includes("/bench-keys.")) madeFolders.add(dirname(file));
  return report;
}

function keyFolders(): string[] {
  return HAS_SHM
    ? readdirSync("/dev/shm")
        .filter((name) => name.startsWith("bench-keys."))
        .sort()
    : [];
}

describe("Railway's start command (scripts/start-with-key-files.sh)", () => {
  test("each key variable becomes a file only its user can read, and the command gets the paths alone", () => {
    const texts = {
      BENCH_PAYER_KEYPAIR: fakeKeyText(1),
      APPROVAL_SIGNER_KEYPAIR: fakeKeyText(2),
      METADATA_UPLOADER_KEYPAIR: fakeKeyText(3),
      TURNKEY_API_PRIVATE_KEY: fakeHexKey(1),
      TURNKEY_SCRIPT_API_PRIVATE_KEY: fakeHexKey(2).toUpperCase(),
    };
    const report = reportOf(texts);
    for (const name of NAMES) {
      expect(report.variables[name]).toBeNull();
      expect(report.texts[name]).toBe(texts[name]);
      expect(report.fileModes[name]).toBe("400");
      expect(report.folderModes[name]).toBe("700");
      if (HAS_PROC) {
        expect(report.environ).not.toContain(`${name}=`);
        expect(report.environ).not.toContain(texts[name].slice(1, 20));
        expect(report.environ).toContain(`${name}_PATH=${report.paths[name]}`);
      }
    }
    const folders = new Set(NAMES.map((name) => dirname(report.paths[name]!)));
    expect(folders.size).toBe(1);
    if (HAS_SHM)
      expect(report.paths.BENCH_PAYER_KEYPAIR!).toStartWith(
        "/dev/shm/bench-keys."
      );
    // Each by its own form's name.
    expect(report.paths.TURNKEY_API_PRIVATE_KEY!).toEndWith(
      "/TURNKEY_API_PRIVATE_KEY.hex"
    );
    expect(report.paths.BENCH_PAYER_KEYPAIR!).toEndWith(
      "/BENCH_PAYER_KEYPAIR.json"
    );
    // exec: the command took the script's place, so its parent is this test,
    // and it runs with the umask it was started with.
    expect(report.ppid).toBe(process.pid);
    expect(report.umask).toBe(process.umask());
  });

  test("spaces and line ends around a pasted value are dropped", () => {
    const text = fakeKeyText(4);
    const report = reportOf({ BENCH_PAYER_KEYPAIR: `  ${text}\r\n` });
    expect(report.texts.BENCH_PAYER_KEYPAIR).toBe(text);
  });

  test("a variable that isn't set gets no file, and a path set on its own is left as it is", () => {
    const report = reportOf({
      BENCH_PAYER_KEYPAIR: fakeKeyText(5),
      APPROVAL_SIGNER_KEYPAIR_PATH: "/elsewhere/approval.json",
    });
    expect(report.paths.METADATA_UPLOADER_KEYPAIR).toBeNull();
    expect(report.paths.APPROVAL_SIGNER_KEYPAIR).toBe(
      "/elsewhere/approval.json"
    );
    expect(report.fileModes.BENCH_PAYER_KEYPAIR).toBe("400");
  });

  test("each refusal exits 1, names the variable, quotes none of it, writes no file and starts nothing", () => {
    const key = fakeKeyText(6);
    const cases: [Record<string, string>, string[] | null, string][] = [
      [{ BENCH_PAYER_KEYPAIR: "" }, null, "BENCH_PAYER_KEYPAIR is empty"],
      [{ BENCH_PAYER_KEYPAIR: " \n " }, null, "BENCH_PAYER_KEYPAIR is empty"],
      [
        { APPROVAL_SIGNER_KEYPAIR: "NotAKeyButSomeBase58LikeText111111111111" },
        null,
        "APPROVAL_SIGNER_KEYPAIR doesn't hold a keypair file's text",
      ],
      [
        { BENCH_PAYER_KEYPAIR: key, BENCH_PAYER_KEYPAIR_PATH: "/x.json" },
        null,
        "BENCH_PAYER_KEYPAIR and BENCH_PAYER_KEYPAIR_PATH are both set",
      ],
      // A good key first and a cut one last: the first gets no file either.
      [
        {
          BENCH_PAYER_KEYPAIR: key,
          METADATA_UPLOADER_KEYPAIR: key.slice(0, 40),
        },
        null,
        "METADATA_UPLOADER_KEYPAIR doesn't hold a keypair file's text",
      ],
      [{ BENCH_PAYER_KEYPAIR: key }, [], "no command to start"],
      // Turnkey's keys: 64 hex digits, nothing else.
      [
        { TURNKEY_API_PRIVATE_KEY: fakeHexKey(3).slice(1) },
        null,
        "TURNKEY_API_PRIVATE_KEY doesn't hold a Turnkey API private key (64 hex digits)",
      ],
      [
        { TURNKEY_API_PRIVATE_KEY: `${fakeHexKey(3)}0` },
        null,
        "TURNKEY_API_PRIVATE_KEY doesn't hold a Turnkey API private key (64 hex digits)",
      ],
      [
        { TURNKEY_SCRIPT_API_PRIVATE_KEY: `${fakeHexKey(4).slice(2)}zz` },
        null,
        "TURNKEY_SCRIPT_API_PRIVATE_KEY doesn't hold a Turnkey API private key (64 hex digits)",
      ],
      // Each variable's own form: a keypair's array isn't Turnkey's key, nor the other way.
      [
        { TURNKEY_API_PRIVATE_KEY: key },
        null,
        "TURNKEY_API_PRIVATE_KEY doesn't hold a Turnkey API private key (64 hex digits)",
      ],
      [
        { APPROVAL_SIGNER_KEYPAIR: fakeHexKey(5) },
        null,
        "APPROVAL_SIGNER_KEYPAIR doesn't hold a keypair file's text",
      ],
      [
        {
          TURNKEY_API_PRIVATE_KEY: fakeHexKey(6),
          TURNKEY_API_PRIVATE_KEY_PATH: "/x.hex",
        },
        null,
        "TURNKEY_API_PRIVATE_KEY and TURNKEY_API_PRIVATE_KEY_PATH are both set",
      ],
      // A good Turnkey key first and a cut keypair last: no file for either.
      [
        { TURNKEY_API_PRIVATE_KEY: fakeHexKey(7), BENCH_PAYER_KEYPAIR: "[1,2" },
        null,
        "BENCH_PAYER_KEYPAIR doesn't hold a keypair file's text",
      ],
    ];
    for (const [env, command, said] of cases) {
      const before = keyFolders();
      const run = start(
        env,
        command ?? [process.execPath, "-e", 'process.stdout.write("started")']
      );
      const made = keyFolders().filter((name) => !before.includes(name));
      for (const name of made)
        rmSync(join("/dev/shm", name), { recursive: true, force: true });
      expect(made).toEqual([]);
      expect(run.code).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(said);
      for (const value of Object.values(env)) {
        const text = value.trim();
        if (text.length > 4 && !text.startsWith("/"))
          expect(run.stderr).not.toContain(text.slice(1, 12));
      }
    }
  });

  test("a strict umask doesn't stop it, and the command gets that umask back", () => {
    const text = fakeKeyText(7);
    const report = reportOf({ BENCH_PAYER_KEYPAIR: text }, "277");
    expect(report.texts.BENCH_PAYER_KEYPAIR).toBe(text);
    expect(report.folderModes.BENCH_PAYER_KEYPAIR).toBe("700");
    expect(report.fileModes.BENCH_PAYER_KEYPAIR).toBe("400");
    expect(report.umask).toBe(0o277);
  });

  test("the command's own exit code comes back, and without key variables it starts as it is", () => {
    const run = start({}, [process.execPath, "-e", "process.exit(7)"]);
    expect(run.code).toBe(7);
    expect(run.stderr).toBe("");
  });
});
