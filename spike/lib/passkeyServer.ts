import fs from "fs";
import http from "http";
import path from "path";
import { exec } from "child_process";
import { KEYS_DIR, SPIKE_DIR } from "./env";
import { Assertion, compressSpki, derToLowS } from "./passkey";

export const PASSKEY_PORT = 8787;
export const PASSKEY_URL = `http://localhost:${PASSKEY_PORT}`;
/** The browser passkey's public data (credential id, compressed key). Gitignored with the other keys. */
const CREDENTIAL_FILE = path.join(KEYS_DIR, "passkey.json");
const PAGE_FILE = path.join(SPIKE_DIR, "passkey", "page.html");

export interface StoredCredential {
  credentialId: string;
  /** Compressed P-256 key, hex. */
  publicKey: string;
  createdAt: string;
}

type Pending =
  | { kind: "none" }
  | { kind: "done" }
  | { kind: "create" }
  | { kind: "approve"; label: string };

interface Waiter {
  request: Pending;
  /** For approvals: makes the challenge when the user clicks, so its expiry starts then. */
  begin?: () => Promise<Buffer>;
  challenge?: Buffer;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * A local page (http://localhost:8787, bound to 127.0.0.1) for the steps that
 * need a real passkey: creating it once, and approving a challenge. The script
 * awaits each step; the page shows what to do and posts the public result back.
 */
export class PasskeyBridge {
  private readonly server: http.Server;
  private waiter: Waiter | null = null;
  private finished = false;
  credential: StoredCredential | null = fs.existsSync(CREDENTIAL_FILE)
    ? (JSON.parse(fs.readFileSync(CREDENTIAL_FILE, "utf8")) as StoredCredential)
    : null;

  constructor() {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(e instanceof Error ? e.message : String(e));
      });
    });
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(PASSKEY_PORT, "127.0.0.1", () => resolve());
    });
  }

  /** Tries to open the page in the default browser (Windows); the URL is printed either way. */
  open(): void {
    console.log(
      `\n>>> Open ${PASSKEY_URL} in Chrome or Edge on this computer.\n`
    );
    if (process.platform === "win32") exec(`cmd /c start "" ${PASSKEY_URL}`);
  }

  stop(): void {
    this.finished = true;
    this.server.close();
  }

  /** Lets the user create the passkey (once); saves its public data. */
  async createCredential(timeoutMs = 10 * 60_000): Promise<StoredCredential> {
    const result = (await this.wait({ kind: "create" }, timeoutMs)) as {
      credentialId: string;
      publicKeySpki: string;
      algorithm: number;
    };
    if (result.algorithm !== -7)
      throw new Error(
        `the passkey uses algorithm ${result.algorithm}, not ES256 (-7)`
      );
    const credential: StoredCredential = {
      credentialId: result.credentialId,
      publicKey: compressSpki(
        Buffer.from(result.publicKeySpki, "base64url")
      ).toString("hex"),
      createdAt: new Date().toISOString(),
    };
    fs.mkdirSync(KEYS_DIR, { recursive: true });
    fs.writeFileSync(
      CREDENTIAL_FILE,
      JSON.stringify(credential, null, 2) + "\n"
    );
    this.credential = credential;
    return credential;
  }

  /**
   * Lets the user approve a challenge with the passkey. `makeChallenge` runs when
   * the user clicks, so a short expiry inside the challenge starts then.
   */
  async approve(
    label: string,
    makeChallenge: () => Promise<Buffer>,
    timeoutMs = 10 * 60_000
  ): Promise<Assertion> {
    if (!this.credential) throw new Error("no passkey yet: create it first");
    const result = (await this.wait(
      { kind: "approve", label },
      timeoutMs,
      makeChallenge
    )) as {
      authenticatorData: string;
      clientDataJSON: string;
      signature: string;
    };
    return {
      publicKey: Buffer.from(this.credential.publicKey, "hex"),
      authenticatorData: Buffer.from(result.authenticatorData, "base64url"),
      clientDataJSON: Buffer.from(result.clientDataJSON, "base64url"),
      signature: derToLowS(Buffer.from(result.signature, "base64url")),
    };
  }

  private wait(
    request: Pending,
    timeoutMs: number,
    begin?: () => Promise<Buffer>
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(
          new Error(
            `no ${request.kind} from the page within ${timeoutMs / 60_000} min`
          )
        );
      }, timeoutMs);
      this.waiter = {
        request,
        begin,
        resolve: (v) => {
          clearTimeout(timer);
          this.waiter = null;
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          this.waiter = null;
          reject(e);
        },
      };
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (
      req.method === "GET" &&
      (req.url === "/" || req.url === "/index.html")
    ) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(PAGE_FILE));
      return;
    }
    if (req.method === "GET" && req.url === "/pending") {
      const w = this.waiter;
      if (!w) return json(200, { kind: this.finished ? "done" : "none" });
      return json(200, {
        ...w.request,
        credentialId: this.credential?.credentialId,
      });
    }
    if (req.method !== "POST") return json(404, { error: "not found" });
    const body = await readJson(req);
    const w = this.waiter;
    if (!w) return json(409, { error: "nothing pending" });
    if (req.url === "/begin" && w.request.kind === "approve" && w.begin) {
      w.challenge = await w.begin();
      return json(200, { challenge: w.challenge.toString("base64url") });
    }
    if (req.url === "/created" && w.request.kind === "create") {
      w.resolve(body);
      return json(200, { ok: true });
    }
    if (
      req.url === "/assertion" &&
      w.request.kind === "approve" &&
      w.challenge
    ) {
      w.resolve(body);
      return json(200, { ok: true });
    }
    if (req.url === "/error") {
      w.reject(
        new Error(
          `the page reported: ${(body as { message?: string }).message}`
        )
      );
      return json(200, { ok: true });
    }
    return json(400, { error: `unexpected ${req.url} for ${w.request.kind}` });
  }
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 64_000) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}
