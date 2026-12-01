import "server-only";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  getBase58Decoder,
  type Address,
} from "@solana/kit";
import {
  ARWEAVE_GATEWAY,
  arweaveIdOf,
  arweaveUri,
  isArweaveId,
  isPermanentMetadataUri,
  type TokenImage,
  type TokenStorageKind,
} from "./token-metadata";

/**
 * Permanent storage for token metadata (docs/creator-withdrawal-model.md,
 * Token creation, rule 5): each token's JSON and the one shared image, on
 * Arweave through ArDrive's Turbo bundler, never on Bench's own server.
 *
 * - Uploads are signed with Bench's uploader key, one per environment and
 *   never `bench_payer`'s. Files under 105 KiB upload free, so the key needs
 *   no SOL; it has no power on-chain.
 * - The Turbo SDK runs only in a sandboxed worker process
 *   (turbo-upload-worker.mjs, `createTurboStorage`), never in Bench's own.
 * - Every upload is read back from the gateway and compared byte for byte
 *   before its URI is used (`createTurboStorage`'s upload, `uploadAndVerify`).
 * - Nothing here logs, and errors name no URI, id or file, so callers can
 *   report them next to a member id. (The worker silences the SDK's logger.)
 *
 * The fake for tests and local chains is permanent-storage-fake.dev.ts.
 */

export interface PermanentStorage {
  /** The real Arweave or the fake: decides which image URI tokens link (`requireTokenImage`). */
  readonly kind: TokenStorageKind;
  /** Stores `bytes` for good and returns their permanent URI. */
  upload(bytes: Uint8Array, contentType: string): Promise<{ uri: string }>;
  /** Reads a stored file back. Throws a retryable error while it isn't readable yet. */
  read(uri: string): Promise<Uint8Array>;
}

export type PermanentStorageErrorKind =
  /** The storage refused the upload, or answered something unusable. */
  | "upload-failed"
  /** The storage returned a URI that isn't a permanent Arweave URI. */
  | "bad-uri"
  /** The file isn't readable (yet): not found, or the gateway is down. */
  | "unavailable"
  /** The file is larger than any token file. */
  | "too-large"
  /** What the gateway serves isn't what was uploaded. */
  | "mismatch"
  /** The file didn't become readable in time. */
  | "timeout";

export class PermanentStorageError extends Error {
  readonly kind: PermanentStorageErrorKind;
  /** Whether the same read may succeed later. */
  readonly retryable: boolean;

  constructor(
    kind: PermanentStorageErrorKind,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause });
    this.name = "PermanentStorageError";
    this.kind = kind;
    this.retryable = options.retryable ?? false;
  }
}

/** Far more than any token file (a JSON is about 200 bytes, the image a few KB). */
export const MAX_READ_BYTES = 1024 * 1024;

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export type VerifyOptions = {
  /** How long the file may take to become readable (default 60 s). */
  timeoutMs?: number;
  /** Pause between reads (default 2 s). */
  intervalMs?: number;
  /** Tests inject a clock and a sleep. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * Reads `uri` until the storage serves it: retryable errors (not found yet,
 * gateway down) are retried every `intervalMs`, and after `timeoutMs` the
 * read fails as `timeout`. Any other error fails at once.
 */
export async function readWhenAvailable(
  storage: PermanentStorage,
  uri: string,
  options: VerifyOptions = {}
): Promise<Uint8Array> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      return await storage.read(uri);
    } catch (error) {
      if (!(error instanceof PermanentStorageError) || !error.retryable)
        throw error;
    }
    const left = deadline - now();
    if (left <= 0) {
      throw new PermanentStorageError(
        "timeout",
        `The file wasn't readable within ${timeoutMs} ms`
      );
    }
    await sleep(Math.min(intervalMs, left));
  }
}

/**
 * Uploads `bytes`, then reads them back from the returned URI until the
 * gateway serves them (`readWhenAvailable`), and returns the URI only if it
 * serves exactly these bytes. Arweave ids are bound to their content, so
 * different bytes mean the URI is wrong: that fails at once, as `mismatch`.
 */
export async function uploadAndVerify(
  storage: PermanentStorage,
  bytes: Uint8Array,
  contentType: string,
  options: VerifyOptions = {}
): Promise<{ uri: string }> {
  const { uri } = await storage.upload(bytes, contentType);
  if (!isPermanentMetadataUri(uri)) {
    throw new PermanentStorageError(
      "bad-uri",
      "The storage returned a URI that isn't a permanent Arweave URI"
    );
  }
  const stored = await readWhenAvailable(storage, uri, options);
  if (!bytesEqual(stored, bytes)) {
    throw new PermanentStorageError(
      "mismatch",
      "The stored file doesn't match what was uploaded"
    );
  }
  return { uri };
}

/**
 * Checks that `image.uri` serves exactly the image with `image.sha256`: the
 * job's preflight, before any token links it. Waits for the gateway like
 * `uploadAndVerify`.
 */
export async function verifyTokenImage(
  storage: PermanentStorage,
  image: TokenImage,
  options: VerifyOptions = {}
): Promise<void> {
  if (!isPermanentMetadataUri(image.uri)) {
    throw new PermanentStorageError(
      "bad-uri",
      "The token image's URI isn't a permanent Arweave URI"
    );
  }
  const bytes = await readWhenAvailable(storage, image.uri, options);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== image.sha256.toLowerCase()) {
    throw new PermanentStorageError(
      "mismatch",
      "The token image's bytes don't match its pinned SHA-256"
    );
  }
}

// ---------------------------------------------------------------- reading from a gateway

export type GatewayReaderOptions = {
  /** Where files are read back from (default https://arweave.net, the gateway the URIs name). */
  gatewayUrl?: string;
  fetch?: typeof fetch;
  /** Per request (default 10 s). */
  requestTimeoutMs?: number;
  maxBytes?: number;
};

async function readCapped(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new PermanentStorageError(
      "too-large",
      "The stored file is too large"
    );
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new PermanentStorageError(
        "too-large",
        "The stored file is too large"
      );
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Reads files by their Arweave URI from a gateway. Not found and gateway
 * errors are retryable: a fresh upload can take a moment to appear.
 */
export function gatewayReader(
  options: GatewayReaderOptions = {}
): (uri: string) => Promise<Uint8Array> {
  const base = (options.gatewayUrl ?? ARWEAVE_GATEWAY).replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? MAX_READ_BYTES;
  return async (uri) => {
    let id: string;
    try {
      id = arweaveIdOf(uri);
    } catch {
      throw new PermanentStorageError("bad-uri", "Not a permanent Arweave URI");
    }
    let response: Response;
    try {
      response = await fetchImpl(`${base}/${id}`, {
        signal: AbortSignal.timeout(requestTimeoutMs),
        redirect: "follow",
      });
    } catch (cause) {
      throw new PermanentStorageError(
        "unavailable",
        "The gateway didn't answer",
        { retryable: true, cause }
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new PermanentStorageError(
        "unavailable",
        `The gateway answered ${response.status}`,
        { retryable: true }
      );
    }
    return readCapped(response, maxBytes);
  };
}

// ---------------------------------------------------------------- Turbo, in its worker

/**
 * The upload worker, from the project root: `next start`, the scripts and the
 * tests all run there.
 */
export const UPLOAD_WORKER_PATH = "app/lib/server/turbo-upload-worker.mjs";

/** The first Node whose sandbox flag is `--permission` (22.13, and 23.5 on the 23 line). */
const MIN_NODE_VERSION: Record<number, number> = { 22: 13, 23: 5 };

/**
 * Node's flags for the worker: its permission sandbox, which reads only the
 * worker file and node_modules. Everything else stays off: fs writes, child
 * processes, worker threads, native addons, WASI and the inspector. From
 * Node 25 the sandbox also blocks the network, so it is opened for the
 * upload.
 */
export function uploadWorkerFlags(worker: {
  workerPath: string;
  nodeModulesDir: string;
  nodeVersion: string;
}): string[] {
  const [major, minor] = worker.nodeVersion
    .replace(/^v/, "")
    .split(".")
    .map(Number);
  if (!(major >= 22) || minor < (MIN_NODE_VERSION[major] ?? 0)) {
    throw new Error(
      "The upload worker needs Node 22.13 or later, for its --permission sandbox"
    );
  }
  return [
    "--permission",
    `--allow-fs-read=${worker.workerPath}`,
    `--allow-fs-read=${worker.nodeModulesDir}`,
    ...(major >= 25 ? ["--allow-net"] : []),
  ];
}

/**
 * The worker's environment: none of Bench's secrets (database URL, keys, RPC
 * URLs) reach the SDK. Only these pass:
 * - NODE_EXTRA_CA_CERTS, a public certificate's path, so the worker trusts the
 *   same roots as this process (a machine whose antivirus inspects TLS, say).
 * - TMPDIR, TEMP and TMP, set to the node_modules folder the sandbox already
 *   reads (and never writes). The SDK's `tmp` dependency resolves the temp
 *   folder when it loads (fs.realpathSync), and from Node 24.22 the sandbox
 *   checks that read: the system's temp folder would be refused. This grants
 *   nothing new; a temp file the SDK tried to write would still be refused.
 * Proxy variables don't pass.
 */
export function uploadWorkerEnv(
  parentEnv: Readonly<Record<string, string | undefined>>,
  nodeModulesDir?: string
): NodeJS.ProcessEnv {
  const extraCaCerts = parentEnv.NODE_EXTRA_CA_CERTS;
  // Cast: Next's types make NODE_ENV required in every ProcessEnv, and the
  // worker gets none.
  return {
    ...(extraCaCerts ? { NODE_EXTRA_CA_CERTS: extraCaCerts } : {}),
    ...(nodeModulesDir
      ? { TMPDIR: nodeModulesDir, TEMP: nodeModulesDir, TMP: nodeModulesDir }
      : {}),
  } as NodeJS.ProcessEnv;
}

/** The node_modules the worker loads the SDK from, as Node finds it: the nearest one up from the worker. */
function findNodeModules(workerPath: string): string {
  for (let dir = dirname(workerPath); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules");
    if (existsSync(join(candidate, "@ardrive", "turbo-sdk", "package.json")))
      return candidate;
    if (dirname(dir) === dir) {
      throw new Error(
        "The Turbo SDK isn't installed (node_modules/@ardrive/turbo-sdk)"
      );
    }
  }
}

function probeNodeVersion(nodePath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      nodePath,
      ["--version"],
      { env: uploadWorkerEnv({}), timeout: 10_000, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(
            new Error("The upload worker's node binary didn't run", {
              cause: error,
            })
          );
        } else {
          resolvePromise(String(stdout).trim());
        }
      }
    );
  });
}

export type UploadWorkerOptions = {
  /** The node binary (default: this process's when it is Node; under Bun one must be given). */
  nodePath?: string;
  /** Its version (default: this process's, or asked from `nodePath`). */
  nodeVersion?: string;
  /** The worker script (default `UPLOAD_WORKER_PATH` in the working directory). */
  workerPath?: string;
  /** How long one worker may take before it is stopped (default 60 s). */
  timeoutMs?: number;
  /** Tests only: a stand-in for Turbo's upload service on this machine (the worker accepts loopback HTTP only). */
  serviceUrl?: string;
  /** Tests stand in for child_process.spawn. */
  spawn?: typeof spawn;
};

type WorkerRequest =
  | {
      mode: "upload";
      secretKey: string;
      contentType: string;
      data: string;
      serviceUrl?: string;
    }
  | { mode: "address"; secretKey: string };

type WorkerAnswer = {
  id?: unknown;
  address?: unknown;
  error?: unknown;
  sandbox?: unknown;
};

/** More than any answer: one short JSON line. */
const MAX_ANSWER_LENGTH = 64 * 1024;

type UploadWorker = (request: WorkerRequest) => Promise<WorkerAnswer>;

async function uploadWorker(
  options: UploadWorkerOptions
): Promise<UploadWorker> {
  const underBun = Boolean(process.versions.bun);
  const nodePath =
    options.nodePath ?? (underBun ? undefined : process.execPath);
  if (!nodePath) {
    throw new Error(
      "Bun has no --permission sandbox: give the upload worker a node binary (worker.nodePath)"
    );
  }
  // Found when it runs, from the project root (UPLOAD_WORKER_PATH), and not
  // for the bundler to follow: a route reaches this since the Connections
  // page opens tokens after an accept, and a path the bundler can't pin
  // down would make it take the whole project into the server's files.
  const workerPath = resolve(
    /*turbopackIgnore: true*/ options.workerPath ?? UPLOAD_WORKER_PATH
  );
  if (!existsSync(/*turbopackIgnore: true*/ workerPath)) {
    throw new Error(
      "The upload worker script is missing (run from the project root)"
    );
  }
  const nodeVersion =
    options.nodeVersion ??
    (nodePath === process.execPath && !underBun
      ? process.versions.node
      : await probeNodeVersion(nodePath));
  const nodeModulesDir = findNodeModules(workerPath);
  const args = [
    ...uploadWorkerFlags({ workerPath, nodeModulesDir, nodeVersion }),
    workerPath,
  ];
  const timeoutMs = options.timeoutMs ?? 60_000;
  const spawnWorker = options.spawn ?? spawn;

  return (request) =>
    new Promise((resolvePromise, reject) => {
      const failed = (message: string, cause?: unknown) =>
        new PermanentStorageError("upload-failed", message, { cause });
      let settled = false;
      const settle = (result: WorkerAnswer | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result instanceof Error) reject(result);
        else resolvePromise(result);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawnWorker(nodePath, args, {
          env: uploadWorkerEnv(process.env, nodeModulesDir),
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
      } catch (cause) {
        reject(failed("The upload worker didn't start", cause));
        return;
      }
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        settle(
          failed(`The upload worker didn't answer within ${timeoutMs} ms`)
        );
      }, timeoutMs);
      let output = "";
      child.stdout!.setEncoding("utf8");
      child.stdout!.on("data", (chunk: string) => {
        if (output.length < MAX_ANSWER_LENGTH) output += chunk;
      });
      child.on("error", (cause) =>
        settle(failed("The upload worker didn't start", cause))
      );
      child.on("close", (code, signal) => {
        const line = output.trim().split("\n").pop() ?? "";
        let parsed: WorkerAnswer | undefined;
        try {
          const value: unknown = JSON.parse(line);
          if (value && typeof value === "object")
            parsed = value as WorkerAnswer;
        } catch {
          // No answer: below.
        }
        if (!parsed) {
          settle(
            failed(
              `The upload worker stopped without an answer (${signal ?? `exit code ${code}`})`
            )
          );
        } else if (parsed.sandbox === true) {
          // A configuration problem, not a failed upload.
          settle(
            new Error("The upload worker refused to run outside its sandbox", {
              cause: new Error(String(parsed.error)),
            })
          );
        } else if (parsed.error !== undefined) {
          settle(
            failed("Turbo refused the upload", new Error(String(parsed.error)))
          );
        } else {
          settle(parsed);
        }
      });
      // A worker that refuses to run exits before it reads: its answer says why.
      child.stdin!.on("error", () => {});
      child.stdin!.end(JSON.stringify(request));
    });
}

/**
 * Reads the uploader's key: a Solana CLI keypair file (a JSON array of 64
 * bytes) outside git. Checks that the two halves belong together.
 */
export async function loadUploaderSecretKey(
  path: string
): Promise<{ secretKey: Uint8Array; address: Address }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error("The uploader keypair file isn't readable JSON");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 64 ||
    !parsed.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  ) {
    throw new Error("A keypair file holds 64 bytes");
  }
  const secretKey = Uint8Array.from(parsed as number[]);
  try {
    // Fails unless the public half matches the private half.
    const keyPair = await createKeyPairFromBytes(secretKey);
    return {
      secretKey,
      address: await getAddressFromPublicKey(keyPair.publicKey),
    };
  } catch (error) {
    secretKey.fill(0);
    throw error;
  }
}

export type TurboStorageOptions = {
  /** The uploader's keypair file (METADATA_UPLOADER_KEYPAIR_PATH)… */
  uploaderKeypairPath?: string;
  /** …or its 64-byte secret key. */
  secretKey?: Uint8Array;
  /**
   * Addresses the uploader key must not be, such as `bench_payer`'s: the key
   * is handed to the Turbo SDK, so it must be a dedicated key with no other
   * power.
   */
  mustDifferFrom?: readonly Address[];
  /** Where uploads are read back from (default https://arweave.net). */
  gatewayUrl?: string;
  /** How long an upload may take to become readable, and the pause between reads (`readWhenAvailable`). */
  verify?: VerifyOptions;
  /**
   * Told an upload's URI the moment Turbo has taken the file, before the
   * read-back. From then on the file is stored for good, whether or not the
   * gateway serves it in time, and `upload` itself returns the URI only
   * after the read-back and fails without naming it. For a caller that must
   * not lose that address: the token image's upload
   * (scripts/upload-token-image.ts). What it is told isn't verified yet.
   */
  onUploaded?: (uri: string) => void;
  /** The upload worker's node binary, script and time limit; tests stand in for spawn. */
  worker?: UploadWorkerOptions;
  /** Tests stand in for the gateway. */
  fetch?: typeof fetch;
};

export type TurboStorage = PermanentStorage & {
  readonly kind: "arweave";
  /** The uploader key's address. Public: it signs every upload on Arweave. */
  readonly uploader: Address;
  /**
   * Starts a worker that only derives the signer's address from the key,
   * offline, and checks it is the uploader's: the sandbox, the SDK and the
   * key work, and nothing is uploaded.
   */
  selfCheck(): Promise<void>;
};

/** The uploader key, its address checked and not one that must not upload. */
async function uploaderKey(
  options: TurboStorageOptions
): Promise<{ secretKey: Uint8Array; address: Address }> {
  let secretKey: Uint8Array;
  let address: Address | undefined;
  if (options.uploaderKeypairPath) {
    ({ secretKey, address } = await loadUploaderSecretKey(
      options.uploaderKeypairPath
    ));
  } else if (options.secretKey) {
    secretKey = Uint8Array.from(options.secretKey);
  } else {
    throw new Error(
      "Turbo uploads need the uploader key (METADATA_UPLOADER_KEYPAIR_PATH)"
    );
  }
  try {
    if (!address) {
      if (secretKey.length !== 64)
        throw new Error("A Solana secret key holds 64 bytes");
      // Fails unless the public half matches the private half.
      const keyPair = await createKeyPairFromBytes(secretKey);
      address = await getAddressFromPublicKey(keyPair.publicKey);
    }
    if (options.mustDifferFrom?.includes(address)) {
      throw new Error(
        "The uploader key must be a dedicated key, not one with power on-chain"
      );
    }
    return { secretKey, address };
  } catch (error) {
    secretKey.fill(0);
    throw error;
  }
}

/**
 * Permanent storage on Arweave through Turbo, signed with the uploader key.
 * URIs are always `https://arweave.net/<id>`, the form the program accepts;
 * `gatewayUrl` only changes where uploads are read back from.
 *
 * The SDK never runs in this process. Each upload starts a fresh worker
 * (turbo-upload-worker.mjs) in Node's permission sandbox, with an empty
 * environment, and hands it the key and the file on stdin. Its answer isn't
 * trusted: `upload` reads the file back from the gateway itself and returns
 * the URI only if it serves exactly these bytes. (`uploadAndVerify` then
 * checks again, at once.)
 */
export async function createTurboStorage(
  options: TurboStorageOptions
): Promise<TurboStorage> {
  const { secretKey, address } = await uploaderKey(options);
  let runWorker: UploadWorker;
  try {
    runWorker = await uploadWorker(options.worker ?? {});
  } catch (error) {
    secretKey.fill(0);
    throw error;
  }
  // The SDK takes a Solana key as the base58 text of all 64 bytes.
  const keyText = () => getBase58Decoder().decode(secretKey);
  const read = gatewayReader({
    gatewayUrl: options.gatewayUrl,
    fetch: options.fetch,
  });
  const storage: TurboStorage = {
    kind: "arweave",
    uploader: address,
    async upload(bytes, contentType) {
      if (!/^[a-z]+\/[a-z0-9.+-]+$/i.test(contentType))
        throw new Error("Not a content type");
      // The read-back refuses anything larger, so it could never be verified.
      if (bytes.length > MAX_READ_BYTES) {
        throw new PermanentStorageError(
          "too-large",
          "The file is larger than any token file"
        );
      }
      const { id } = await runWorker({
        mode: "upload",
        secretKey: keyText(),
        contentType,
        data: Buffer.from(bytes).toString("base64"),
        ...(options.worker?.serviceUrl && {
          serviceUrl: options.worker.serviceUrl,
        }),
      });
      if (typeof id !== "string" || !isArweaveId(id)) {
        throw new PermanentStorageError(
          "upload-failed",
          "Turbo returned no valid Arweave id"
        );
      }
      const uri = arweaveUri(id);
      options.onUploaded?.(uri);
      const stored = await readWhenAvailable(storage, uri, options.verify);
      if (!bytesEqual(stored, bytes)) {
        throw new PermanentStorageError(
          "mismatch",
          "The stored file doesn't match what was uploaded"
        );
      }
      return { uri };
    },
    read,
    async selfCheck() {
      const answer = await runWorker({ mode: "address", secretKey: keyText() });
      if (answer.address !== address) {
        throw new Error(
          "The upload worker's signer isn't the uploader key's address"
        );
      }
    },
  };
  return storage;
}
