import {
  execFile,
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, test } from "bun:test";
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Encoder,
} from "@solana/kit";
import { SECRET_RPC_URL } from "./test-env";
import {
  createTurboStorage,
  gatewayReader,
  loadUploaderSecretKey,
  MAX_READ_BYTES,
  PermanentStorageError,
  readWhenAvailable,
  UPLOAD_WORKER_PATH,
  uploadAndVerify,
  uploadWorkerEnv,
  uploadWorkerFlags,
  verifyTokenImage,
  type PermanentStorage,
  type PermanentStorageErrorKind,
  type TurboStorageOptions,
} from "./permanent-storage";
import {
  createFakePermanentStorage,
  fakeStorageId,
} from "./permanent-storage-fake.dev";
import {
  arweaveUri,
  buildTokenMetadataJson,
  FAKE_STORAGE_IMAGE,
  JSON_CONTENT_TYPE,
} from "./token-metadata";

const ID = "B".repeat(43);
const URI = arweaveUri(ID);
const JSON_31 = buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri);

/** A clock that only moves when the code sleeps. */
function fakeClock() {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
  };
}

/** Rejects with a PermanentStorageError of `kind` whose message names no id or URI. */
async function expectStorageError(
  promise: Promise<unknown>,
  kind: PermanentStorageErrorKind
): Promise<PermanentStorageError> {
  const error = await promise.then(
    () => {
      throw new Error(`expected a ${kind} error`);
    },
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(PermanentStorageError);
  const storageError = error as PermanentStorageError;
  expect(storageError.kind).toBe(kind);
  expect(storageError.message).not.toContain(ID);
  expect(storageError.message).not.toContain("arweave.net/");
  return storageError;
}

/** A storage whose upload and read the test decides. */
function stubStorage(
  read: (uri: string) => Promise<Uint8Array>,
  uri = URI
): PermanentStorage & { reads: number } {
  const storage = {
    kind: "fake" as const,
    reads: 0,
    upload: async () => ({ uri }),
    read: async (at: string) => {
      storage.reads++;
      return read(at);
    },
  };
  return storage;
}

/** A 64-byte Solana secret key (seed, then public key) and its address. */
async function testKey(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const keyPair = await createKeyPairFromPrivateKeyBytes(seed);
  const publicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", keyPair.publicKey)
  );
  const secretKey = new Uint8Array(64);
  secretKey.set(seed);
  secretKey.set(publicKey, 32);
  return {
    secretKey,
    address: await getAddressFromPublicKey(keyPair.publicKey),
  };
}

const tempDir = mkdtempSync(join(tmpdir(), "bench-storage-test-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));
function tempFile(name: string, contents: string) {
  const path = join(tempDir, name);
  writeFileSync(path, contents);
  return path;
}

describe("uploadAndVerify", () => {
  test("returns the URI once the storage serves exactly the uploaded bytes", async () => {
    const storage = createFakePermanentStorage();
    const clock = fakeClock();
    const { uri } = await uploadAndVerify(
      storage,
      JSON_31,
      JSON_CONTENT_TYPE,
      clock
    );
    expect(uri).toBe(arweaveUri(fakeStorageId(JSON_31)));
    expect(storage.uploads.map((u) => u.contentType)).toEqual([
      JSON_CONTENT_TYPE,
    ]);
    expect(clock.sleeps).toEqual([]);
  });

  test("retries every 2 s while the file isn't readable yet", async () => {
    const storage = createFakePermanentStorage({ pendingReads: 3 });
    const clock = fakeClock();
    const { uri } = await uploadAndVerify(
      storage,
      JSON_31,
      JSON_CONTENT_TYPE,
      clock
    );
    expect(uri).toBe(arweaveUri(fakeStorageId(JSON_31)));
    expect(clock.sleeps).toEqual([2_000, 2_000, 2_000]);
  });

  test("fails as timeout when the file isn't readable within 60 s", async () => {
    const storage = createFakePermanentStorage({ unreadable: true });
    const clock = fakeClock();
    const error = await expectStorageError(
      uploadAndVerify(storage, JSON_31, JSON_CONTENT_TYPE, clock),
      "timeout"
    );
    expect(error.retryable).toBe(false);
    expect(clock.sleeps).toHaveLength(30);
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(60_000);
  });

  test("fails at once as mismatch when the storage serves other bytes", async () => {
    const storage = createFakePermanentStorage({ serveWrongBytes: true });
    const clock = fakeClock();
    await expectStorageError(
      uploadAndVerify(storage, JSON_31, JSON_CONTENT_TYPE, clock),
      "mismatch"
    );
    expect(clock.sleeps).toEqual([]);
  });

  test("a stored file one byte longer or shorter is a mismatch too", async () => {
    for (const stored of [
      Uint8Array.from([...JSON_31, 0x20]),
      JSON_31.subarray(0, JSON_31.length - 1),
    ]) {
      const storage = stubStorage(async () => stored);
      await expectStorageError(
        uploadAndVerify(storage, JSON_31, JSON_CONTENT_TYPE, fakeClock()),
        "mismatch"
      );
    }
  });

  test("passes an upload failure on, and reads nothing", async () => {
    const storage = createFakePermanentStorage({ failUploads: true });
    const read = storage.read;
    let reads = 0;
    storage.read = (uri) => {
      reads++;
      return read(uri);
    };
    await expectStorageError(
      uploadAndVerify(storage, JSON_31, JSON_CONTENT_TYPE, fakeClock()),
      "upload-failed"
    );
    expect(reads).toBe(0);
  });

  test("refuses a URI that isn't a permanent Arweave URI, before reading", async () => {
    const storage = stubStorage(
      async () => JSON_31,
      "https://bench.markets/metadata/31.json"
    );
    await expectStorageError(
      uploadAndVerify(storage, JSON_31, JSON_CONTENT_TYPE, fakeClock()),
      "bad-uri"
    );
    expect(storage.reads).toBe(0);
  });

  test("passes a read error that won't go away on at once", async () => {
    const clock = fakeClock();
    const tooLarge = stubStorage(async () => {
      throw new PermanentStorageError(
        "too-large",
        "The stored file is too large"
      );
    });
    await expectStorageError(
      uploadAndVerify(tooLarge, JSON_31, JSON_CONTENT_TYPE, clock),
      "too-large"
    );
    const broken = stubStorage(async () => {
      throw new TypeError("a bug");
    });
    await expect(
      uploadAndVerify(broken, JSON_31, JSON_CONTENT_TYPE, clock)
    ).rejects.toThrow("a bug");
    expect([tooLarge.reads, broken.reads]).toEqual([1, 1]);
    expect(clock.sleeps).toEqual([]);
  });
});

describe("readWhenAvailable", () => {
  test("keeps to the timeout and interval it is given", async () => {
    const storage = createFakePermanentStorage({ unreadable: true });
    const clock = fakeClock();
    await expectStorageError(
      readWhenAvailable(storage, FAKE_STORAGE_IMAGE.uri, {
        ...clock,
        timeoutMs: 5_000,
        intervalMs: 2_000,
      }),
      "timeout"
    );
    expect(clock.sleeps).toEqual([2_000, 2_000, 1_000]);
  });
});

describe("verifyTokenImage", () => {
  test("accepts the image whose bytes have the pinned SHA-256", async () => {
    await verifyTokenImage(createFakePermanentStorage(), FAKE_STORAGE_IMAGE);
  });

  test("refuses other bytes, a wrong hash and a URI that isn't permanent", async () => {
    await expectStorageError(
      verifyTokenImage(
        createFakePermanentStorage({ serveWrongBytes: true }),
        FAKE_STORAGE_IMAGE
      ),
      "mismatch"
    );
    await expectStorageError(
      verifyTokenImage(createFakePermanentStorage(), {
        ...FAKE_STORAGE_IMAGE,
        sha256: "00".repeat(32),
      }),
      "mismatch"
    );
    await expectStorageError(
      verifyTokenImage(createFakePermanentStorage(), {
        ...FAKE_STORAGE_IMAGE,
        uri: "https://bench.markets/token.png",
      }),
      "bad-uri"
    );
  });

  test("waits for the gateway, then fails as timeout", async () => {
    const clock = fakeClock();
    await expectStorageError(
      verifyTokenImage(
        createFakePermanentStorage({ unreadable: true }),
        FAKE_STORAGE_IMAGE,
        clock
      ),
      "timeout"
    );
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(60_000);
  });
});

describe("gatewayReader", () => {
  const respond =
    (response: () => Response, urls: string[] = []) =>
    async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return response();
    };

  test("reads https://arweave.net/<id>, or the gateway it is given", async () => {
    const urls: string[] = [];
    const read = gatewayReader({
      fetch: respond(() => new Response(JSON_31.slice()), urls) as typeof fetch,
    });
    expect(await read(URI)).toEqual(JSON_31);
    const other = gatewayReader({
      gatewayUrl: "https://gateway.example/",
      fetch: respond(() => new Response(JSON_31.slice()), urls) as typeof fetch,
    });
    expect(await other(URI)).toEqual(JSON_31);
    expect(urls).toEqual([URI, `https://gateway.example/${ID}`]);
  });

  test("not found, a gateway error and no answer are retryable", async () => {
    for (const status of [404, 500, 502]) {
      const read = gatewayReader({
        fetch: respond(() => new Response("no", { status })) as typeof fetch,
      });
      const error = await expectStorageError(read(URI), "unavailable");
      expect(error.retryable).toBe(true);
    }
    const down = gatewayReader({
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const error = await expectStorageError(down(URI), "unavailable");
    expect(error.retryable).toBe(true);
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  test("refuses a file over the cap, by its length or while streaming", async () => {
    const declared = gatewayReader({
      fetch: respond(
        () =>
          new Response("x", {
            headers: { "content-length": String(MAX_READ_BYTES + 1) },
          })
      ) as typeof fetch,
    });
    const error = await expectStorageError(declared(URI), "too-large");
    expect(error.retryable).toBe(false);

    const chunk = new Uint8Array(400 * 1024);
    const streamed = gatewayReader({
      fetch: respond(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (let i = 0; i < 3; i++) controller.enqueue(chunk);
                controller.close();
              },
            })
          )
      ) as typeof fetch,
    });
    await expectStorageError(streamed(URI), "too-large");
  });

  test("refuses a URI that isn't permanent, without fetching", async () => {
    const urls: string[] = [];
    const read = gatewayReader({
      fetch: respond(() => new Response(JSON_31.slice()), urls) as typeof fetch,
    });
    await expectStorageError(
      read("https://bench.markets/metadata/31.json"),
      "bad-uri"
    );
    expect(urls).toEqual([]);
  });
});

describe("Turbo storage", () => {
  /** What one stand-in worker does once it has read its request. */
  type Behavior =
    | { answer: Record<string, unknown> }
    | { stdout: string; code: number }
    | { spawnError: Error }
    | "hang";
  type Run = {
    command: string;
    args: readonly string[];
    options: SpawnOptions;
    request?: Record<string, unknown>;
    killedWith?: NodeJS.Signals | number;
  };

  /** Stands in for child_process.spawn: each worker reads all of stdin, then behaves as `behave` says. */
  function fakeWorkers(
    behave: (request: Record<string, unknown>) => Behavior = () => ({
      answer: { id: ID },
    })
  ) {
    const runs: Run[] = [];
    const spawnWorker = (
      command: string,
      args: readonly string[],
      options: SpawnOptions
    ) => {
      const run: Run = { command, args, options };
      runs.push(run);
      const child = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      Object.assign(child, {
        stdin,
        stdout,
        kill(signal: NodeJS.Signals | number) {
          run.killedWith = signal;
          setImmediate(() => child.emit("close", null, signal));
          return true;
        },
      });
      const chunks: Buffer[] = [];
      stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
      stdin.on("end", () => {
        run.request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const behavior = behave(run.request!);
        if (behavior === "hang") return;
        if ("spawnError" in behavior) {
          setImmediate(() => child.emit("error", behavior.spawnError));
          return;
        }
        stdout.end(
          "answer" in behavior
            ? `${JSON.stringify(behavior.answer)}\n`
            : behavior.stdout
        );
        const code = "answer" in behavior ? 0 : behavior.code;
        setImmediate(() => child.emit("close", code, null));
      });
      return child as ChildProcess;
    };
    return { spawn: spawnWorker as unknown as typeof spawn, runs };
  }

  const FAKE_NODE = "/opt/node-for-tests/bin/node";
  const WORKER = resolve(UPLOAD_WORKER_PATH);

  /** A gateway that serves `files` (id → bytes) and records what was asked. */
  function gateway(files: Record<string, Uint8Array>) {
    const urls: string[] = [];
    const fetchFake = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      const bytes = files[url.slice(url.lastIndexOf("/") + 1)];
      return bytes
        ? new Response(bytes.slice())
        : new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { fetch: fetchFake, urls };
  }

  async function turboStorage(
    workers: ReturnType<typeof fakeWorkers>,
    files: Record<string, Uint8Array> = { [ID]: JSON_31 },
    extra: Partial<TurboStorageOptions> = {}
  ) {
    const key = await testKey(20);
    const storage = await createTurboStorage({
      secretKey: key.secretKey,
      worker: {
        spawn: workers.spawn,
        nodePath: FAKE_NODE,
        nodeVersion: "v24.19.0",
      },
      fetch: gateway(files).fetch,
      verify: fakeClock(),
      ...extra,
    });
    return { storage, key };
  }

  test("each upload starts node in its sandbox: reads only the worker and node_modules, nothing else allowed, an empty environment", async () => {
    const workers = fakeWorkers();
    const { storage } = await turboStorage(workers);
    expect(storage.kind).toBe("arweave");
    expect(await storage.upload(JSON_31, JSON_CONTENT_TYPE)).toEqual({
      uri: URI,
    });
    expect(workers.runs).toHaveLength(1);
    const [run] = workers.runs;
    expect(run.command).toBe(FAKE_NODE);
    const [permission, readWorker, readModules, script, ...rest] = run.args;
    expect(permission).toBe("--permission");
    expect(readWorker).toBe(`--allow-fs-read=${WORKER}`);
    const nodeModules = readModules.slice("--allow-fs-read=".length);
    expect(readModules.startsWith("--allow-fs-read=")).toBe(true);
    expect(basename(nodeModules)).toBe("node_modules");
    expect(
      existsSync(join(nodeModules, "@ardrive", "turbo-sdk", "package.json"))
    ).toBe(true);
    expect(script).toBe(WORKER);
    expect(rest).toEqual([]);
    // Nothing but fs reads is allowed.
    expect(run.args.filter((arg) => arg.startsWith("--allow-"))).toEqual([
      readWorker,
      readModules,
    ]);
    // None of Bench's environment, secrets included (test-env.ts sets some):
    // only the temp folder, pointed at the node_modules it may already read.
    expect(run.options.env).toEqual(uploadWorkerEnv(process.env, nodeModules));
    expect(
      Object.keys(run.options.env!).filter((k) => k !== "NODE_EXTRA_CA_CERTS")
    ).toEqual(["TMPDIR", "TEMP", "TMP"]);
    for (const name of ["TMPDIR", "TEMP", "TMP"])
      expect(run.options.env![name]).toBe(nodeModules);
    expect(run.options.stdio).toEqual(["pipe", "pipe", "ignore"]);
    expect(run.options.shell).toBeUndefined();
  });

  test("the worker gets the key and the file on stdin, and one worker runs per upload", async () => {
    const workers = fakeWorkers();
    const { storage, key } = await turboStorage(workers);
    await storage.upload(JSON_31, JSON_CONTENT_TYPE);
    await storage.upload(JSON_31, JSON_CONTENT_TYPE);
    expect(workers.runs).toHaveLength(2);
    for (const { request } of workers.runs) {
      expect(Object.keys(request!).sort()).toEqual([
        "contentType",
        "data",
        "mode",
        "secretKey",
      ]);
      expect(request!.mode).toBe("upload");
      expect(request!.contentType).toBe(JSON_CONTENT_TYPE);
      expect(Buffer.from(String(request!.data), "base64").equals(JSON_31)).toBe(
        true
      );
      // The SDK takes a Solana key as the base58 text of all 64 bytes.
      expect(getBase58Encoder().encode(String(request!.secretKey))).toEqual(
        key.secretKey
      );
    }
    // The key goes only to stdin, never to the command line.
    const keyText = String(workers.runs[0].request!.secretKey);
    expect(workers.runs[0].args.join(" ")).not.toContain(keyText);
  });

  test("reads the upload back from the gateway itself, and waits until it serves it", async () => {
    const workers = fakeWorkers();
    const clock = fakeClock();
    const key = await testKey(21);
    let misses = 2;
    const urls: string[] = [];
    const storage = await createTurboStorage({
      secretKey: key.secretKey,
      worker: {
        spawn: workers.spawn,
        nodePath: FAKE_NODE,
        nodeVersion: "24.19.0",
      },
      fetch: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return misses-- > 0
          ? new Response("not found", { status: 404 })
          : new Response(JSON_31.slice());
      }) as typeof fetch,
      verify: clock,
    });
    expect(
      await uploadAndVerify(storage, JSON_31, JSON_CONTENT_TYPE, clock)
    ).toEqual({ uri: URI });
    expect(clock.sleeps).toEqual([2_000, 2_000]);
    // Three reads inside upload (two misses), then uploadAndVerify's own.
    expect(urls).toEqual([URI, URI, URI, URI]);
  });

  test("doesn't trust the worker: other bytes at the URI fail the upload as mismatch, and nothing at all as timeout", async () => {
    const other = Uint8Array.from(JSON_31);
    other[0] ^= 0xff;
    const { storage } = await turboStorage(fakeWorkers(), { [ID]: other });
    await expectStorageError(
      storage.upload(JSON_31, JSON_CONTENT_TYPE),
      "mismatch"
    );
    const { storage: nothing } = await turboStorage(fakeWorkers(), {});
    await expectStorageError(
      nothing.upload(JSON_31, JSON_CONTENT_TYPE),
      "timeout"
    );
  });

  test("tells a caller that asks the URI the moment Turbo has taken the file: before the read-back, and when the gateway never serves it", async () => {
    const events: string[] = [];
    const key = await testKey(30);
    const storage = await createTurboStorage({
      secretKey: key.secretKey,
      worker: {
        spawn: fakeWorkers().spawn,
        nodePath: FAKE_NODE,
        nodeVersion: "24.19.0",
      },
      fetch: (async (input: RequestInfo | URL) => {
        events.push(`read ${String(input)}`);
        return new Response(JSON_31.slice());
      }) as typeof fetch,
      verify: fakeClock(),
      onUploaded: (uri) => events.push(`told ${uri}`),
    });
    expect(await storage.upload(JSON_31, JSON_CONTENT_TYPE)).toEqual({
      uri: URI,
    });
    expect(events).toEqual([`told ${URI}`, `read ${URI}`]);

    // A gateway that never serves it: the upload fails without naming the
    // URI (expectStorageError), and the caller was told it all the same.
    const told: string[] = [];
    const { storage: unserved } = await turboStorage(
      fakeWorkers(),
      {},
      { onUploaded: (uri) => told.push(uri) }
    );
    await expectStorageError(
      unserved.upload(JSON_31, JSON_CONTENT_TYPE),
      "timeout"
    );
    expect(told).toEqual([URI]);

    // Other bytes at the URI: told too, since the file is stored whatever the gateway serves.
    const other = Uint8Array.from(JSON_31);
    other[0] ^= 0xff;
    const toldOther: string[] = [];
    const { storage: wrong } = await turboStorage(
      fakeWorkers(),
      { [ID]: other },
      { onUploaded: (uri) => toldOther.push(uri) }
    );
    await expectStorageError(
      wrong.upload(JSON_31, JSON_CONTENT_TYPE),
      "mismatch"
    );
    expect(toldOther).toEqual([URI]);

    // Turbo refused, or answered no valid id: nothing is stored, and nothing is told.
    for (const behavior of [
      { answer: { error: "Error: 402 Payment Required" } },
      { answer: { id: "not-an-id" } },
    ]) {
      const none: string[] = [];
      const { storage: refused } = await turboStorage(
        fakeWorkers(() => behavior),
        undefined,
        { onUploaded: (uri) => none.push(uri) }
      );
      await expectStorageError(
        refused.upload(JSON_31, JSON_CONTENT_TYPE),
        "upload-failed"
      );
      expect(none).toEqual([]);
    }
  });

  test("a refusal, a crash, no answer or an answer without a valid id fails as upload-failed", async () => {
    const behaviors: Behavior[] = [
      { answer: { error: "Error: 402 Payment Required" } },
      { stdout: "", code: 1 },
      { stdout: "not json\n", code: 0 },
      { answer: { id: "short" } },
      { answer: { id: `${ID}/` } },
      { answer: { id: 7 } },
      { answer: {} },
      {
        spawnError: Object.assign(new Error("spawn ENOENT"), {
          code: "ENOENT",
        }),
      },
    ];
    for (const behavior of behaviors) {
      const { storage } = await turboStorage(fakeWorkers(() => behavior));
      await expectStorageError(
        storage.upload(JSON_31, JSON_CONTENT_TYPE),
        "upload-failed"
      );
    }
    const { storage } = await turboStorage(
      fakeWorkers(() => ({ answer: { error: "Error: 402 Payment Required" } }))
    );
    const error = await expectStorageError(
      storage.upload(JSON_31, JSON_CONTENT_TYPE),
      "upload-failed"
    );
    expect(error.message).toBe("Turbo refused the upload");
    expect((error.cause as Error).message).toBe("Error: 402 Payment Required");
  });

  test("takes the worker's last line as its answer", async () => {
    const { storage } = await turboStorage(
      fakeWorkers(() => ({
        stdout: `stray output\n${JSON.stringify({ id: ID })}\n`,
        code: 0,
      }))
    );
    expect(await storage.upload(JSON_31, JSON_CONTENT_TYPE)).toEqual({
      uri: URI,
    });
  });

  test("stops a worker that doesn't answer in time", async () => {
    const workers = fakeWorkers(() => "hang");
    const { storage } = await turboStorage(workers, undefined, {
      worker: {
        spawn: workers.spawn,
        nodePath: FAKE_NODE,
        nodeVersion: "24.19.0",
        timeoutMs: 20,
      },
    });
    const error = await expectStorageError(
      storage.upload(JSON_31, JSON_CONTENT_TYPE),
      "upload-failed"
    );
    expect(error.message).toBe("The upload worker didn't answer within 20 ms");
    expect(workers.runs[0].killedWith).toBe("SIGKILL");
  });

  test("a worker that refuses to run outside its sandbox is a configuration error, not a failed upload", async () => {
    const { storage } = await turboStorage(
      fakeWorkers(() => ({
        answer: { error: "Refused: fs.write is allowed", sandbox: true },
      }))
    );
    const error = await storage.upload(JSON_31, JSON_CONTENT_TYPE).then(
      () => undefined,
      (e: unknown) => e as Error
    );
    expect(error).not.toBeInstanceOf(PermanentStorageError);
    expect(error?.message).toBe(
      "The upload worker refused to run outside its sandbox"
    );
    expect((error?.cause as Error).message).toBe(
      "Refused: fs.write is allowed"
    );
  });

  test("refuses a bad content type and a file over the cap, without starting a worker", async () => {
    const workers = fakeWorkers();
    const { storage } = await turboStorage(workers);
    await expect(storage.upload(JSON_31, "json")).rejects.toThrow(
      "Not a content type"
    );
    await expect(
      storage.upload(JSON_31, "application/json\r\nX: y")
    ).rejects.toThrow("Not a content type");
    await expectStorageError(
      storage.upload(new Uint8Array(MAX_READ_BYTES + 1), "image/png"),
      "too-large"
    );
    expect(workers.runs).toEqual([]);
  });

  test("selfCheck asks a worker for the signer's address, offline, and compares it with the uploader's", async () => {
    const key = await testKey(22);
    const other = await testKey(23);
    for (const [address, ok] of [
      [key.address, true],
      [other.address, false],
    ] as const) {
      const workers = fakeWorkers(() => ({ answer: { address } }));
      const storage = await createTurboStorage({
        secretKey: key.secretKey,
        worker: {
          spawn: workers.spawn,
          nodePath: FAKE_NODE,
          nodeVersion: "24.19.0",
        },
      });
      const check = storage.selfCheck();
      if (ok) await check;
      else
        await expect(check).rejects.toThrow(
          "The upload worker's signer isn't the uploader key's address"
        );
      expect(workers.runs[0].request!.mode).toBe("address");
      expect(Object.keys(workers.runs[0].request!).sort()).toEqual([
        "mode",
        "secretKey",
      ]);
    }
  });

  test("loads the uploader key from a keypair file", async () => {
    const key = await testKey(10);
    const path = tempFile("uploader.json", JSON.stringify([...key.secretKey]));
    const workers = fakeWorkers();
    const storage = await createTurboStorage({
      uploaderKeypairPath: path,
      worker: {
        spawn: workers.spawn,
        nodePath: FAKE_NODE,
        nodeVersion: "24.19.0",
      },
    });
    expect(storage.uploader).toBe(key.address);
  });

  test("refuses a key that must not upload, such as bench_payer's, before any worker sees it", async () => {
    const key = await testKey(11);
    const other = await testKey(12);
    const workers = fakeWorkers();
    const worker = {
      spawn: workers.spawn,
      nodePath: FAKE_NODE,
      nodeVersion: "24.19.0",
    };
    await expect(
      createTurboStorage({
        secretKey: key.secretKey,
        worker,
        mustDifferFrom: [other.address, key.address],
      })
    ).rejects.toThrow("The uploader key must be a dedicated key");
    const storage = await createTurboStorage({
      secretKey: key.secretKey,
      worker,
      mustDifferFrom: [other.address],
    });
    expect(storage.uploader).toBe(key.address);
    expect(workers.runs).toEqual([]);
  });

  test("refuses a missing key, a key of the wrong length and halves that don't belong together", async () => {
    const worker = {
      spawn: fakeWorkers().spawn,
      nodePath: FAKE_NODE,
      nodeVersion: "24.19.0",
    };
    await expect(createTurboStorage({ worker })).rejects.toThrow(
      "Turbo uploads need the uploader key"
    );
    await expect(
      createTurboStorage({ secretKey: new Uint8Array(32), worker })
    ).rejects.toThrow("A Solana secret key holds 64 bytes");
    const a = await testKey(13);
    const b = await testKey(14);
    const mixed = new Uint8Array(64);
    mixed.set(a.secretKey.subarray(0, 32));
    mixed.set(b.secretKey.subarray(32), 32);
    await expect(
      createTurboStorage({ secretKey: mixed, worker })
    ).rejects.toThrow();
  });

  test("leaves the caller's copy of the key alone", async () => {
    const key = await testKey(24);
    const secretKey = Uint8Array.from(key.secretKey);
    await createTurboStorage({
      secretKey,
      worker: {
        spawn: fakeWorkers().spawn,
        nodePath: FAKE_NODE,
        nodeVersion: "24.19.0",
      },
    });
    expect(secretKey).toEqual(key.secretKey);
  });

  test("Bun has no sandbox: the worker needs a node binary there", async () => {
    const key = await testKey(25);
    await expect(
      createTurboStorage({ secretKey: key.secretKey })
    ).rejects.toThrow("Bun has no --permission sandbox");
  });

  test("a missing worker script fails before any upload", async () => {
    const key = await testKey(26);
    await expect(
      createTurboStorage({
        secretKey: key.secretKey,
        worker: {
          nodePath: FAKE_NODE,
          nodeVersion: "24.19.0",
          workerPath: join(tempDir, "no-worker.mjs"),
        },
      })
    ).rejects.toThrow("The upload worker script is missing");
  });
});

describe("uploadWorkerFlags and uploadWorkerEnv", () => {
  const worker = {
    workerPath: "/app/w.mjs",
    nodeModulesDir: "/app/node_modules",
  };

  test("the sandbox reads only the worker and node_modules; Node 25 also needs the network opened", () => {
    const sandbox = [
      "--permission",
      "--allow-fs-read=/app/w.mjs",
      "--allow-fs-read=/app/node_modules",
    ];
    for (const nodeVersion of ["v22.13.0", "22.20.1", "23.5.0", "v24.19.0"]) {
      expect(uploadWorkerFlags({ ...worker, nodeVersion })).toEqual(sandbox);
    }
    for (const nodeVersion of ["v25.0.0", "26.1.0"]) {
      expect(uploadWorkerFlags({ ...worker, nodeVersion })).toEqual([
        ...sandbox,
        "--allow-net",
      ]);
    }
  });

  test("refuses a Node without --permission", () => {
    for (const nodeVersion of [
      "v20.18.0",
      "v21.7.3",
      "v22.12.0",
      "v23.4.0",
      "junk",
    ]) {
      expect(() => uploadWorkerFlags({ ...worker, nodeVersion })).toThrow(
        "The upload worker needs Node 22.13 or later"
      );
    }
  });

  test("the environment: only NODE_EXTRA_CA_CERTS, and the temp folder pointed at node_modules", () => {
    const parent = {
      DATABASE_URL: "postgres://secret",
      SOLANA_RPC_URL: SECRET_RPC_URL,
      HTTPS_PROXY: "http://proxy.example",
      PATH: "/usr/bin",
      TMPDIR: "/tmp",
      NODE_EXTRA_CA_CERTS: "/etc/extra-ca.pem",
    };
    expect(Object.entries(uploadWorkerEnv({}))).toEqual([]);
    expect(Object.entries(uploadWorkerEnv(parent))).toEqual([
      ["NODE_EXTRA_CA_CERTS", "/etc/extra-ca.pem"],
    ]);
    // The parent's own temp folder never passes: the worker's is node_modules.
    expect(
      Object.entries(uploadWorkerEnv(parent, "/app/node_modules"))
    ).toEqual([
      ["NODE_EXTRA_CA_CERTS", "/etc/extra-ca.pem"],
      ["TMPDIR", "/app/node_modules"],
      ["TEMP", "/app/node_modules"],
      ["TMP", "/app/node_modules"],
    ]);
  });
});

describe("Turbo SDK imports", () => {
  test("only the upload worker imports the Turbo SDK", () => {
    const root = resolve(".");
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!["node_modules", "generated", ".next"].includes(entry.name))
            walk(path);
        } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) {
          if (
            /(["'`])@ardrive\/turbo-sdk(\/[^"'`]*)?\1/.test(
              readFileSync(path, "utf8")
            )
          )
            importers.push(relative(root, path).split(sep).join("/"));
        }
      }
    };
    for (const dir of ["app", "scripts", "tests"]) walk(join(root, dir));
    expect(importers).toEqual([UPLOAD_WORKER_PATH]);
  });
});

/** Node for the tests that run the real worker: on PATH locally, always in CI. */
const NODE = Bun.which("node");
if (!NODE && process.env.CI)
  throw new Error("CI runs the real upload worker: node must be on PATH");

describe.skipIf(!NODE)("the real upload worker (node)", () => {
  const WORKER = resolve(UPLOAD_WORKER_PATH);

  /** Starts the real worker with `args`, never closing its stdin, and returns its answer and exit code. */
  function startWorker(
    args: readonly string[],
    env: NodeJS.ProcessEnv
  ): Promise<{ answer: Record<string, unknown>; code: number | null }> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(NODE!, [...args, WORKER], {
        env,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("The worker didn't answer"));
      }, 20_000);
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => (output += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        try {
          resolvePromise({ answer: JSON.parse(output.trim()), code });
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async function sandboxFlags() {
    const nodeVersion = (
      await new Promise<string>((done, fail) =>
        execFile(NODE!, ["--version"], (error, stdout) =>
          error ? fail(error) : done(String(stdout))
        )
      )
    ).trim();
    // Where Node finds the SDK from the worker: the nearest node_modules up.
    let dir = dirname(WORKER);
    while (!existsSync(join(dir, "node_modules", "@ardrive", "turbo-sdk")))
      dir = dirname(dir);
    const nodeModulesDir = join(dir, "node_modules");
    return {
      nodeVersion,
      nodeModulesDir,
      flags: uploadWorkerFlags({
        workerPath: WORKER,
        nodeModulesDir,
        nodeVersion,
      }),
    };
  }

  test("selfCheck: the SDK loads in the sandbox, with an empty environment, and signs as the uploader key on stdin", async () => {
    const key = await testKey(27);
    const storage = await createTurboStorage({
      secretKey: key.secretKey,
      worker: { nodePath: NODE! },
    });
    await storage.selfCheck();
  }, 60_000);

  test("uploads through the real SDK in the sandbox: a data item signed by the uploader key, to a stand-in for Turbo on this machine", async () => {
    const key = await testKey(28);
    const posts: Array<{ request: string; body: Buffer }> = [];
    const turbo = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        posts.push({
          request: `${req.method} ${req.url}`,
          body: Buffer.concat(chunks),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: ID,
            owner: key.address,
            dataCaches: ["arweave.net"],
            fastFinalityIndexes: ["arweave.net"],
            winc: "0",
          })
        );
      });
    });
    await new Promise<void>((done) => turbo.listen(0, "127.0.0.1", done));
    const reads: string[] = [];
    try {
      const { port } = turbo.address() as AddressInfo;
      const storage = await createTurboStorage({
        secretKey: key.secretKey,
        worker: { nodePath: NODE!, serviceUrl: `http://127.0.0.1:${port}` },
        fetch: (async (input: RequestInfo | URL) => {
          reads.push(String(input));
          return new Response(JSON_31.slice());
        }) as typeof fetch,
        verify: fakeClock(),
      });
      expect(await storage.upload(JSON_31, JSON_CONTENT_TYPE)).toEqual({
        uri: URI,
      });
    } finally {
      turbo.close();
    }
    expect(posts.map((post) => post.request)).toEqual(["POST /v1/tx/solana"]);
    // This process read the file back from the gateway, not the worker.
    expect(reads).toEqual([URI]);
    // ANS-104: signature type 4 (Solana, ed25519), a 64-byte signature, then
    // the owner, the uploader's public key; the file's bytes come last.
    const item = posts[0].body;
    expect(item.readUInt16LE(0)).toBe(4);
    expect(item.subarray(66, 98).equals(key.secretKey.subarray(32))).toBe(true);
    expect(item.subarray(item.length - JSON_31.length).equals(JSON_31)).toBe(
      true
    );
    expect(item.includes("Content-Type")).toBe(true);
    expect(item.includes(JSON_CONTENT_TYPE)).toBe(true);
  }, 60_000);

  test("the worker takes no stand-in for Turbo but one on this machine", async () => {
    const key = await testKey(29);
    const storage = await createTurboStorage({
      secretKey: key.secretKey,
      worker: { nodePath: NODE!, serviceUrl: "https://turbo.example" },
    });
    const error = await expectStorageError(
      storage.upload(JSON_31, JSON_CONTENT_TYPE),
      "upload-failed"
    );
    expect((error.cause as Error).message).toBe(
      "Error: Not a local stand-in for Turbo"
    );
  }, 30_000);

  test("the sandbox its flags make: reads only the worker and node_modules; no writes, processes or threads; none of Bench's environment", async () => {
    const { flags, nodeModulesDir } = await sandboxFlags();
    const secretFile = tempFile("uploader-like.json", "[1,2,3]");
    const probe = `
      const fs = require("node:fs");
      const os = require("node:os");
      const childProcess = require("node:child_process");
      const { Worker } = require("node:worker_threads");
      const attempt = (f) => { try { f(); return "allowed"; } catch (e) { return e.code || e.message; } };
      process.stdout.write(JSON.stringify({
        readWorker: attempt(() => fs.readFileSync(${JSON.stringify(WORKER)})),
        readSdk: attempt(() => fs.readFileSync(${JSON.stringify(join(nodeModulesDir, "@ardrive", "turbo-sdk", "package.json"))})),
        readProject: attempt(() => fs.readFileSync(${JSON.stringify(resolve("package.json"))})),
        readSecretFile: attempt(() => fs.readFileSync(${JSON.stringify(secretFile)})),
        tmpdir: os.tmpdir(),
        resolveTmpdir: attempt(() => fs.realpathSync(os.tmpdir())),
        readSystemTemp: attempt(() => fs.readdirSync(${JSON.stringify(tmpdir())})),
        write: attempt(() => fs.writeFileSync(${JSON.stringify(join(tempDir, "written.txt"))}, "x")),
        writeTemp: attempt(() => fs.writeFileSync(require("node:path").join(os.tmpdir(), "written.txt"), "x")),
        spawn: attempt(() => childProcess.spawnSync(process.execPath, ["--version"])),
        thread: attempt(() => new Worker("0", { eval: true })),
        env: Object.keys(process.env),
      }));`;
    const result = await new Promise<Record<string, unknown>>((done, fail) =>
      execFile(
        NODE!,
        [...flags, "-e", probe],
        {
          env: uploadWorkerEnv(process.env, nodeModulesDir),
          windowsHide: true,
        },
        (error, stdout) => (error ? fail(error) : done(JSON.parse(stdout)))
      )
    );
    expect(result).toMatchObject({
      readWorker: "allowed",
      readSdk: "allowed",
      readProject: "ERR_ACCESS_DENIED",
      readSecretFile: "ERR_ACCESS_DENIED",
      // The SDK's tmp library resolves the temp folder as it loads (checked
      // from Node 24.22): it's node_modules, which grants nothing new.
      tmpdir: nodeModulesDir,
      resolveTmpdir: "allowed",
      readSystemTemp: "ERR_ACCESS_DENIED",
      write: "ERR_ACCESS_DENIED",
      writeTemp: "ERR_ACCESS_DENIED",
      spawn: "ERR_ACCESS_DENIED",
      thread: "ERR_ACCESS_DENIED",
    });
    expect(existsSync(join(tempDir, "written.txt"))).toBe(false);
    expect(existsSync(join(nodeModulesDir, "written.txt"))).toBe(false);
    // Windows children always get a few system variables from libuv; no
    // other variable reaches the worker, test-env.ts's secrets included.
    const windowsOnly = new Set([
      "HOMEDRIVE",
      "HOMEPATH",
      "LOGONSERVER",
      "PATH",
      "SYSTEMDRIVE",
      "SYSTEMROOT",
      "TEMP",
      "USERDOMAIN",
      "USERNAME",
      "USERPROFILE",
      "WINDIR",
    ]);
    const tempNames = new Set(["TMPDIR", "TEMP", "TMP"]);
    const env = (result.env as string[]).filter(
      (name) =>
        name !== "NODE_EXTRA_CA_CERTS" &&
        !tempNames.has(name.toUpperCase()) &&
        !(process.platform === "win32" && windowsOnly.has(name.toUpperCase()))
    );
    expect(env).toEqual([]);
  }, 30_000);

  test("refuses to run outside its sandbox, before it reads the key", async () => {
    const { flags, nodeModulesDir } = await sandboxFlags();
    const env = uploadWorkerEnv(process.env, nodeModulesDir);
    for (const [args, workerEnv, reason] of [
      [[], env, "it wasn't started with --permission"],
      [[...flags, "--allow-fs-write=*"], env, "fs.write is allowed"],
      [[...flags, "--allow-child-process"], env, "child is allowed"],
      [[...flags, "--allow-worker"], env, "worker is allowed"],
      [["--permission", "--allow-fs-read=*"], env, "every file is readable"],
      [
        [...flags, `--allow-fs-read=${resolve(".")}`],
        env,
        "more than this file and node_modules is readable",
      ],
      [
        flags,
        { ...env, DATABASE_URL: "postgres://secret" },
        "its environment isn't empty",
      ],
    ] as const) {
      // stdin stays open: an answer means it didn't wait for the request.
      const { answer, code } = await startWorker(args, workerEnv);
      expect(answer).toEqual({ error: `Refused: ${reason}`, sandbox: true });
      expect(code).toBe(2);
    }
  }, 60_000);
});

describe("loadUploaderSecretKey", () => {
  test("reads a Solana CLI keypair file", async () => {
    const key = await testKey(16);
    const path = tempFile("ok.json", JSON.stringify([...key.secretKey]));
    const loaded = await loadUploaderSecretKey(path);
    expect(loaded.address).toBe(key.address);
    expect(loaded.secretKey).toEqual(key.secretKey);
  });

  test("refuses other files without echoing their contents", async () => {
    const secretish = "not-json-but-a-secret-looking-string";
    for (const [name, contents, message] of [
      ["text.json", secretish, "The uploader keypair file isn't readable JSON"],
      [
        "short.json",
        JSON.stringify(new Array(63).fill(1)),
        "A keypair file holds 64 bytes",
      ],
      [
        "range.json",
        JSON.stringify(new Array(64).fill(256)),
        "A keypair file holds 64 bytes",
      ],
      [
        "object.json",
        JSON.stringify({ key: [1, 2] }),
        "A keypair file holds 64 bytes",
      ],
    ] as const) {
      const error = await loadUploaderSecretKey(tempFile(name, contents)).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(error?.message).toBe(message);
      expect(error?.message).not.toContain(secretish);
    }
    await expect(
      loadUploaderSecretKey(join(tempDir, "missing.json"))
    ).rejects.toThrow("The uploader keypair file isn't readable JSON");
  });

  test("refuses halves that don't belong together", async () => {
    const a = await testKey(17);
    const b = await testKey(18);
    const mixed = [...a.secretKey.subarray(0, 32), ...b.secretKey.subarray(32)];
    await expect(
      loadUploaderSecretKey(tempFile("mixed.json", JSON.stringify(mixed)))
    ).rejects.toThrow();
  });
});
