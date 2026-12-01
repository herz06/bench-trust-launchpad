import "./test-env";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { getBase58Encoder, none, type Address } from "@solana/kit";
import {
  AccountState,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { SalePhase } from "../../generated/bench";
import { REQUEST_SPACING_MS } from "./chain-history";
import {
  createHoldersBook,
  createHoldersRpc,
  findOwnTokenAccounts,
} from "./holders-book";
import { indexHolders } from "./index-holders";
import { createIndexHoldersDependencies } from "./index-holders-runtime";
import { RECORDED_PULLS, writeDlmmLiveToken } from "./test-dlmm-market";
import { addressOf, writeTokenState } from "./test-market";
import { createFakeChain, rentFor, type FakeChain } from "./test-token-chain";
import { createMemoryTokenHoldersStore } from "./token-holders-store";

/**
 * index-holders-runtime.ts and scripts/index-holders.ts against an RPC node
 * of the test's own, on 127.0.0.1: the live tokens are listed, each token's
 * launch record and token accounts are read, as the job does it on devnet.
 * Nothing leaves the machine.
 */

const mint = (n: number) => addressOf(1, n);
const pool = (n: number) => addressOf(2, n);
const wallet = (n: number) => addressOf(6, n);

type NodeCall = {
  method: string;
  params: [unknown, Record<string, unknown>?];
  /** When it came in, in milliseconds. */
  at: number;
};
type NodeFilter =
  { dataSize: number } | { memcmp: { offset: number; bytes: string } };

/**
 * A node that answers from `chain`'s accounts: `getProgramAccounts` with its
 * filters and data slice, `getMultipleAccounts` and `getAccountInfo`. It can
 * be made to answer "too many requests" for some calls, or to refuse every
 * call with its own URL in its answer.
 */
async function fakeNode(chain: FakeChain) {
  const calls: NodeCall[] = [];
  const state: {
    /** Answer "too many requests" this often to calls that `tooManyFor` names. */
    tooMany: number;
    tooManyFor(call: NodeCall): boolean;
    /** Refuse every call, with an HTTP status whose text names the node's URL. */
    refuses: boolean;
  } = { tooMany: 0, tooManyFor: () => false, refuses: false };
  const matches = (filter: NodeFilter, data: Uint8Array) => {
    if ("dataSize" in filter) return data.length === filter.dataSize;
    const wanted = getBase58Encoder().encode(filter.memcmp.bytes);
    return wanted.every((byte, i) => data[filter.memcmp.offset + i] === byte);
  };
  const json = (address: Address, data?: Uint8Array) => {
    const account = chain.accounts.get(address)!;
    return {
      data: [Buffer.from(data ?? account.data).toString("base64"), "base64"],
      executable: account.executable,
      lamports: Number(account.lamports),
      owner: account.owner,
      rentEpoch: 0,
      space: account.data.length,
    };
  };
  const answer = ({ method, params }: NodeCall) => {
    if (method === "getProgramAccounts") {
      const [program, config = {}] = params;
      const slice = config.dataSlice as
        { offset: number; length: number } | undefined;
      const filters = (config.filters ?? []) as NodeFilter[];
      return [...chain.accounts.values()]
        .filter(
          (account) =>
            account.owner === program &&
            filters.every((filter) => matches(filter, account.data))
        )
        .map((account) => ({
          pubkey: account.address,
          account: json(
            account.address,
            slice &&
              account.data.subarray(slice.offset, slice.offset + slice.length)
          ),
        }));
    }
    if (method === "getMultipleAccounts")
      return {
        context: { slot: 1 },
        value: (params[0] as Address[]).map((address) =>
          chain.accounts.has(address) ? json(address) : null
        ),
      };
    if (method === "getAccountInfo") {
      const address = params[0] as Address;
      return {
        context: { slot: 1 },
        value: chain.accounts.has(address) ? json(address) : null,
      };
    }
    throw new Error(`The job asked the node for ${method}`);
  };
  let url = "";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      const { id, method, params } = JSON.parse(body);
      const call: NodeCall = { method, params, at: Date.now() };
      calls.push(call);
      if (state.refuses) {
        response.writeHead(500, `Refused at ${url}`);
        response.end();
        return;
      }
      if (state.tooMany > 0 && state.tooManyFor(call)) {
        state.tooMany -= 1;
        response.writeHead(429, "Too Many Requests");
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ jsonrpc: "2.0", id, result: answer(call) })
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  // The URL carries an API key, as the server's does.
  url = `http://127.0.0.1:${port}/?api-key=secret-node-key`;
  return {
    url,
    calls,
    state,
    /** The calls for every token account of a mint. */
    tokenAccountCalls: () =>
      calls.filter(
        (call) =>
          call.method === "getProgramAccounts" &&
          call.params[0] === TOKEN_PROGRAM_ADDRESS
      ),
    close: () => new Promise((done) => server.close(done)),
  };
}

/** A token account of `of` held by `owner`, at `address`. */
function writeTokenAccount(
  chain: FakeChain,
  address: Address,
  of: Address,
  owner: Address,
  amount: bigint
) {
  const data = Uint8Array.from(
    getTokenEncoder().encode({
      mint: of,
      owner,
      amount,
      delegate: none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: 0n,
      closeAuthority: none(),
    })
  );
  chain.set({
    address,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
}

/**
 * Two live tokens with their holders, the pool's and Bench's vaults among
 * their token accounts, and two tokens that aren't live: their holders are
 * no business of the job.
 */
async function chainWithTokens() {
  const chain = createFakeChain();
  for (const number of [1, 2]) {
    writeTokenState(chain, { number });
    // On DLMM Pro, under the mint and the pool test token `number` has.
    const token = await writeDlmmLiveToken(chain, {
      number,
      state: RECORDED_PULLS[5],
      as: { mint: mint(number), pool: pool(number) },
    });
    // What nobody has bought, in the pool's reserve of the token; what a
    // pull's sale didn't sell, in Bench's token vault.
    const own = await findOwnTokenAccounts({
      mint: mint(number),
      pool: pool(number),
    });
    expect(own).toContain(token.reserveX);
    expect(own).toContain(token.vault);
    writeTokenAccount(
      chain,
      token.reserveX,
      mint(number),
      addressOf(9, 1),
      20_000_000_000_000n
    );
    writeTokenAccount(chain, token.vault, mint(number), addressOf(9, 2), 7n);
  }
  writeTokenState(chain, { number: 3, phase: SalePhase.Closed });
  writeTokenState(chain, { number: 4, phase: SalePhase.Open });
  const account = (n: number) => addressOf(7, n);
  // TT 1: a wallet with two accounts, one that sold everything, and another.
  writeTokenAccount(chain, account(1), mint(1), wallet(1), 300n);
  writeTokenAccount(chain, account(2), mint(1), wallet(2), 600n);
  writeTokenAccount(chain, account(3), mint(1), wallet(1), 200n);
  writeTokenAccount(chain, account(4), mint(1), wallet(3), 0n);
  // TT 2: one holder, also a holder of TT 1.
  writeTokenAccount(
    chain,
    account(5),
    mint(2),
    wallet(2),
    9_007_199_254_740_993n
  );
  // A token that isn't live yet has an account somewhere: never asked for.
  writeTokenAccount(chain, account(6), mint(3), wallet(4), 50n);
  return chain;
}

describe("the job's dependencies, against a node", () => {
  test("list the live tokens, read each one's pool from its launch record and its holders as the holders book counts them, and store them", async () => {
    const node = await fakeNode(await chainWithTokens());
    try {
      const store = createMemoryTokenHoldersStore();
      const printed: string[] = [];
      const deps = createIndexHoldersDependencies({
        rpcUrl: node.url,
        store,
        print: (line) => printed.push(line),
      });
      const before = Date.now();
      expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: true });

      const stored = await store.read([mint(1), mint(2), mint(3), mint(4)]);
      expect([...stored.keys()]).toEqual([mint(1), mint(2)]);
      // The same as the book, on the same node.
      const book = createHoldersBook({ rpc: createHoldersRpc(node.url) });
      for (const n of [1, 2]) {
        const read = await book.holders({
          mint: mint(n),
          pool: pool(n),
          moved: 1n,
        });
        expect(stored.get(mint(n))!.holders).toEqual(read!.holders);
        expect(stored.get(mint(n))!.cut).toBe(read!.cut);
        expect(stored.get(mint(n))!.readAt.getTime()).toBeGreaterThanOrEqual(
          before
        );
      }
      expect(stored.get(mint(1))!.holders).toEqual([
        { wallet: wallet(2), amount: 600n },
        { wallet: wallet(1), amount: 500n },
      ]);
      expect(stored.get(mint(2))!.holders).toEqual([
        { wallet: wallet(2), amount: 9_007_199_254_740_993n },
      ]);
      // The book's own request, for the live tokens only: the job's two and
      // the book's two are alike, whichever token came first.
      const asked = node.tokenAccountCalls().map(({ params }) => params);
      expect(asked).toHaveLength(4);
      const byText = (all: unknown[]) =>
        all.map((p) => JSON.stringify(p)).sort();
      expect(byText(asked.slice(0, 2))).toEqual(byText(asked.slice(2)));
      expect(new Set(byText(asked)).size).toBe(2);
      expect(printed).toEqual([
        "[index-holders] run",
        "live tokens: 2, read and stored: 2",
        "holders stored: 3",
        "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are stored)",
        "tokens that couldn't be read: 0",
        "tokens whose holders couldn't be stored: 0",
      ]);
    } finally {
      await node.close();
    }
  });

  test("every request about a token goes out through the process's paced line: one after the other, spaced out", async () => {
    const node = await fakeNode(await chainWithTokens());
    try {
      const deps = createIndexHoldersDependencies({
        rpcUrl: node.url,
        store: createMemoryTokenHoldersStore(),
        print: () => {},
      });
      await indexHolders(deps, { mode: "dry-run" });
      // After the listing: each token's launch record, then its holders.
      const perToken = node.calls.filter(
        (call) =>
          call.method === "getAccountInfo" ||
          (call.method === "getProgramAccounts" &&
            call.params[0] === TOKEN_PROGRAM_ADDRESS)
      );
      expect(perToken.map((call) => call.method)).toEqual([
        "getAccountInfo",
        "getProgramAccounts",
        "getAccountInfo",
        "getProgramAccounts",
      ]);
      // At least half the line's spacing apart, whatever the timers and the
      // loopback add: sent at once, they come a millisecond or two apart.
      for (let at = 1; at < perToken.length; at++)
        expect(perToken[at].at - perToken[at - 1].at).toBeGreaterThanOrEqual(
          REQUEST_SPACING_MS / 2
        );
    } finally {
      await node.close();
    }
  });

  test("a node that answers too many requests is asked again after a pause, and the token is read all the same", async () => {
    const node = await fakeNode(await chainWithTokens());
    try {
      // The first launch record and the first holders asked for.
      node.state.tooMany = 2;
      let first = { record: true, holders: true };
      node.state.tooManyFor = (call) => {
        if (call.method === "getAccountInfo" && first.record) {
          first = { ...first, record: false };
          return true;
        }
        if (
          call.method === "getProgramAccounts" &&
          call.params[0] === TOKEN_PROGRAM_ADDRESS &&
          first.holders
        ) {
          first = { ...first, holders: false };
          return true;
        }
        return false;
      };
      const store = createMemoryTokenHoldersStore();
      const deps = createIndexHoldersDependencies({
        rpcUrl: node.url,
        store,
        print: () => {},
      });
      expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: true });
      expect(node.state.tooMany).toBe(0);
      expect([...(await store.read([mint(1), mint(2)])).keys()]).toEqual([
        mint(1),
        mint(2),
      ]);
      // Each of the two was asked for twice.
      expect(
        node.calls.filter((call) => call.method === "getAccountInfo")
      ).toHaveLength(3);
      expect(node.tokenAccountCalls()).toHaveLength(3);
    } finally {
      await node.close();
    }
  }, 30_000);
});

// ---------------------------------------------------------------- the script

/**
 * The job runs under node (npm run index-holders), not Bun: its whole import
 * graph must load there, with scripts/resolve-ts.mjs and
 * --experimental-transform-types (the generated client's folder imports and
 * enums). Skipped without node.
 */
const NODE = Bun.which("node");
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NODE_FLAGS = [
  "--conditions=react-server",
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
  "--import",
  "./scripts/resolve-ts.mjs",
];

/** Runs the script with this file's settings, and `env` on top. */
function runScript(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const child = spawn(
        NODE!,
        [...NODE_FLAGS, "scripts/index-holders.ts", ...args],
        { cwd: ROOT, env: { ...process.env, ...env } }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
      const timer = setTimeout(() => child.kill(), 60_000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    }
  );
}

describe("npm run index-holders", () => {
  test("runs the script the way the other jobs run: under node, with the server's settings", () => {
    const { scripts } = JSON.parse(
      readFileSync(new URL("../../../package.json", import.meta.url), "utf8")
    ) as { scripts: Record<string, string> };
    expect(scripts["index-holders"]).toBe(
      scripts["index-tokens"].replace(
        "scripts/index-tokens.ts",
        "scripts/index-holders.ts"
      )
    );
  });
});

const run = NODE ? describe : describe.skip;

run("index-holders under node", () => {
  test("--help loads the job's whole import graph and prints the usage", async () => {
    const { code, stdout, stderr } = await runScript(["--help"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("npm run index-holders -- --dry-run");
    expect(stdout).toContain("npm run index-holders -- --run");
  }, 60_000);

  test("a usage error is refused with the usage, exit code 2, before anything is read", async () => {
    for (const [args, message] of [
      [["--yes"], "Unknown argument: --yes"],
      [[], "Choose --dry-run or --run"],
      [["--run", "--dry-run"], "Choose one of --dry-run and --run"],
    ] as const) {
      const { code, stdout, stderr } = await runScript([...args], {
        // Anything read would fail: nothing listens there.
        SOLANA_RPC_URL: "http://127.0.0.1:9/?api-key=secret-node-key",
      });
      expect(code).toBe(2);
      expect(stderr).toContain(message);
      expect(stderr).toContain("npm run index-holders -- --dry-run");
      expect(stdout).toBe("");
    }
  }, 60_000);

  test("a dry run against the node prints its counts and nothing else, and needs no database", async () => {
    const node = await fakeNode(await chainWithTokens());
    try {
      const { code, stdout, stderr } = await runScript(["--dry-run"], {
        SOLANA_RPC_URL: node.url,
        // Nothing listens there: a dry run never connects.
        DATABASE_URL: "postgres://nobody@127.0.0.1:9/nothing",
      });
      expect(stderr).toBe("");
      expect(code).toBe(0);
      expect(stdout.trimEnd().split("\n")).toEqual([
        "[index-holders] dry run: nothing is stored",
        "live tokens: 2, read: 2",
        "holders a run would store: 3",
        "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are kept)",
        "tokens that couldn't be read: 0",
      ]);
      for (const address of [mint(1), mint(2), wallet(1), wallet(2)])
        expect(stdout).not.toContain(address);
    } finally {
      await node.close();
    }
  }, 60_000);

  test("a node that refuses the listing stops the job, exit code 1, with the error's text and without the RPC URL or its key", async () => {
    const node = await fakeNode(await chainWithTokens());
    node.state.refuses = true;
    try {
      // A dry run: it needs no database, and so takes no lock (job-lock.ts).
      const { code, stdout, stderr } = await runScript(["--dry-run"], {
        SOLANA_RPC_URL: node.url,
        DATABASE_URL: "postgres://nobody@127.0.0.1:9/nothing",
      });
      expect(code).toBe(1);
      expect(stdout.trimEnd()).toBe(
        "[index-holders] dry run: nothing is stored"
      );
      expect(stderr).toStartWith("[index-holders] stopped: ");
      // The node's answer named its URL: the job's output names it as a
      // placeholder.
      expect(stderr).toContain("[SOLANA_RPC_URL]");
      expect(stderr).not.toContain("secret-node-key");
      expect(stderr).not.toContain(new URL(node.url).host);
    } finally {
      await node.close();
    }
  }, 60_000);

  test("a run takes the job's lock before anything else: with a database that can't be reached it stops, exit code 1, and the node is never asked", async () => {
    const node = await fakeNode(await chainWithTokens());
    try {
      const { code, stdout, stderr } = await runScript(["--run"], {
        SOLANA_RPC_URL: node.url,
        // Nothing listens there: the lock can't be asked for.
        DATABASE_URL:
          "postgres://nobody:secret-db-password@127.0.0.1:9/nothing",
      });
      expect(code).toBe(1);
      // Not even the job's first line: nothing of a run began.
      expect(stdout).toBe("");
      expect(stderr).toStartWith("[index-holders] stopped: ");
      expect(stderr).not.toContain("secret-db-password");
      expect(stderr).not.toContain("secret-node-key");
      expect(node.calls).toEqual([]);
    } finally {
      await node.close();
    }
  }, 60_000);
});
