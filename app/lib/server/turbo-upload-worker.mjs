// The Turbo upload worker: the only code that runs the Turbo SDK
// (@ardrive/turbo-sdk), which brings dozens of dependencies with open
// advisories (scripts/reviewed-advisories.json). permanent-storage.ts starts
// one per upload, as its own `node` process in Node's permission sandbox:
//
//   node --permission --allow-fs-read=<this file> --allow-fs-read=<node_modules> turbo-upload-worker.mjs
//
// - It can read only this file and node_modules. It can't write files, start
//   processes or worker threads, load native addons, or use WASI or the
//   inspector. Its environment is empty, apart from NODE_EXTRA_CA_CERTS when
//   Bench's own process has one, so it trusts the same certificates, and
//   TMPDIR/TEMP/TMP pointing at node_modules: the SDK's `tmp` dependency
//   resolves the temp folder as it loads, and from Node 24.22 the sandbox
//   checks that read (it grants nothing new: writes are still refused).
// - The request, with the uploader key, arrives on stdin as one JSON object.
//   The answer leaves on stdout as one JSON line, and nothing else is written
//   there.
// - It checks the sandbox before it reads the request, and refuses to run
//   outside it.
// - Its answer isn't trusted: permanent-storage.ts reads the file back from
//   arweave.net itself and compares the bytes.
//
// Requests: {"mode":"upload","secretKey":<base58, 64 bytes>,"contentType":…,"data":<base64>}
// answers {"id":<Arweave id>}; {"mode":"address","secretKey":…} answers
// {"address":…}, the signer's address (offline, for the self-check). A
// failure answers {"error":…}, with "sandbox":true when it refused to run.
// Tests add "serviceUrl", a stand-in for Turbo on this machine (loopback
// HTTP only).

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Far more than any request: a token file is at most 1 MiB, 1.4 MiB as base64. */
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ERROR_LENGTH = 500;
/**
 * libuv copies these from the parent into every Windows child, even with an
 * empty environment. None is a secret.
 */
const WINDOWS_REQUIRED_ENV = [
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
];

// Only the answer goes to stdout: the SDK's logger and its dependencies write
// with console.*, which ends up here. (stderr goes nowhere: the parent ignores it.)
const writeStdout = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;

function answer(message, exitCode) {
  writeStdout(`${JSON.stringify(message)}\n`, () => process.exit(exitCode));
}

/** Why this process isn't in the sandbox, or undefined when it is. */
function sandboxProblem() {
  const permission = process.permission;
  if (!permission) return "it wasn't started with --permission";
  for (const scope of [
    "fs.write",
    "child",
    "worker",
    "addon",
    "wasi",
    "inspector",
  ]) {
    if (permission.has(scope)) return `${scope} is allowed`;
  }
  if (permission.has("fs.read")) return "every file is readable";
  const here = dirname(fileURLToPath(import.meta.url));
  if (
    permission.has("fs.read", here) ||
    permission.has("fs.read", process.cwd())
  )
    return "more than this file and node_modules is readable";
  const allowed = new Set([
    "NODE_EXTRA_CA_CERTS",
    // The temp folder, pointed at node_modules (see the top of this file).
    "TMPDIR",
    "TEMP",
    "TMP",
    ...(process.platform === "win32" ? WINDOWS_REQUIRED_ENV : []),
  ]);
  if (Object.keys(process.env).some((name) => !allowed.has(name.toUpperCase())))
    return "its environment isn't empty";
  return undefined;
}

async function readRequest() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_REQUEST_BYTES) throw new Error("The request is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function parseRequest(request) {
  const secretKey = request?.secretKey;
  if (
    typeof secretKey !== "string" ||
    !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(secretKey)
  )
    throw new Error("The request has no uploader key");
  if (request.mode === "address") return { mode: "address", secretKey };
  if (request.mode !== "upload") throw new Error("Unknown request");
  const { contentType, data, serviceUrl } = request;
  // Tests stand in for Turbo on this machine; nothing else replaces it.
  if (
    serviceUrl !== undefined &&
    !/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(serviceUrl)
  )
    throw new Error("Not a local stand-in for Turbo");
  if (
    typeof contentType !== "string" ||
    !/^[a-z]+\/[a-z0-9.+-]+$/i.test(contentType)
  )
    throw new Error("Not a content type");
  if (typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    throw new Error("The file isn't base64");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_FILE_BYTES) throw new Error("The file is too large");
  return { mode: "upload", secretKey, contentType, bytes, serviceUrl };
}

const problem = sandboxProblem();
if (problem) {
  answer({ error: `Refused: ${problem}`, sandbox: true }, 2);
} else {
  let secretKey;
  try {
    const request = parseRequest(await readRequest());
    secretKey = request.secretKey;
    const { TurboFactory } = await import("@ardrive/turbo-sdk");
    TurboFactory.setLogLevel("none");
    const turbo = TurboFactory.authenticated({
      privateKey: request.secretKey,
      token: "solana",
      ...(request.serviceUrl && {
        uploadServiceConfig: { url: request.serviceUrl },
        paymentServiceConfig: { url: request.serviceUrl },
      }),
    });
    if (request.mode === "address") {
      answer({ address: await turbo.signer.getNativeAddress() }, 0);
    } else {
      // The default funding, the existing balance: an upload never pays.
      const { id } = await turbo.upload({
        data: request.bytes,
        dataItemOpts: {
          tags: [{ name: "Content-Type", value: request.contentType }],
        },
      });
      answer({ id }, 0);
    }
  } catch (error) {
    let message =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
    if (secretKey) message = message.split(secretKey).join("[key]");
    answer({ error: message.slice(0, MAX_ERROR_LENGTH) }, 1);
  }
}
