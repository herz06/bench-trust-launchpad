import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { handlePullRelay, type PullHandlerDependencies } from "./pull-handler";
import type { PullRelayDependencies } from "./pull-relay";
import { setupDlmm } from "./test-dlmm-pull";
import { MEMBER } from "./test-pull";

const ORIGIN = "http://localhost:3002";

type SessionUser = { id: string; xUserId: string };

/** The route's dependencies around the relay's for a member's DLMM Pro token (test-dlmm-pull.ts), each answer a test can change. */
async function route(options: { tip?: boolean } = {}) {
  const s = await setupDlmm(options);
  const web = {
    sameOrigin: true,
    member: { id: MEMBER, xUserId: "x_1" } as SessionUser | null,
    inNetwork: true,
    allowed: true,
    dependencies: (async () => s.deps) as () => Promise<PullRelayDependencies>,
    asked: [] as string[],
  };
  const deps: PullHandlerDependencies = {
    sameOrigin: () => web.sameOrigin,
    sessionUser: async () => {
      web.asked.push("session");
      return web.member;
    },
    isNetworkMember: async () => {
      web.asked.push("network");
      return web.inNetwork;
    },
    allow: (memberId) => {
      web.asked.push(`limit ${memberId}`);
      return web.allowed;
    },
    dependencies: () => {
      web.asked.push("dependencies");
      return web.dependencies();
    },
  };
  const post = (body: unknown) =>
    handlePullRelay(
      new Request(`${ORIGIN}/api/pull/relay`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      deps
    );
  /** A request whose body notes when it is first read. */
  const postWatched = (body: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    let sent = false;
    return handlePullRelay(
      new Request(`${ORIGIN}/api/pull/relay`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (!sent) web.asked.push("body");
              sent = true;
              controller.enqueue(bytes);
              controller.close();
            },
          },
          { highWaterMark: 0 }
        ),
        duplex: "half",
      } as RequestInit),
      deps
    );
  };
  return { ...s, web, post, postWatched };
}

// Nothing about a pull is logged, whatever becomes of it.
let logged: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {})
  );
});
afterEach(() => {
  for (const spy of logged) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

describe("POST /api/pull/relay", () => {
  test("the member's pull lands: 200 with its signature, never cached", async () => {
    const r = await route();
    const response = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      status: "landed",
      signature: r.submissions[0].signature,
    });
  });

  test("what became of a pull that didn't land is a 200 too", async () => {
    const r = await route();
    r.web.dependencies = async () => r.deps;
    r.deps.submitter = { submit: async () => ({ status: "expired" }) };
    const expired = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(expired.status).toBe(200);
    expect(await expired.json()).toEqual({ status: "expired" });

    r.deps.submitter = { submit: async () => ({ status: "unknown" }) };
    const unknown = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(unknown.status).toBe(200);
    expect((await unknown.json()).status).toBe("unknown");

    r.deps.submitter = {
      submit: async () => ({
        status: "landed-with-error",
        err: { InstructionError: [1, { Custom: 6000 }] },
      }),
    };
    const failed = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(failed.status).toBe(200);
    expect((await failed.json()).status).toBe("failed");
  });

  test("only from Bench's own pages, before anything else is looked at", async () => {
    const r = await route();
    r.web.sameOrigin = false;
    const response = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("forbidden");
    expect(r.web.asked).toEqual([]);
    expect(r.simulated).toHaveLength(0);
  });

  test("only for a signed-in network member", async () => {
    const r = await route();
    const transaction = await r.pull();
    r.web.member = null;
    const signedOut = await r.post({ transaction });
    expect(signedOut.status).toBe(401);
    expect((await signedOut.json()).error.code).toBe("signed_out");

    r.web.member = { id: MEMBER, xUserId: "x_1" };
    r.web.inNetwork = false;
    const outside = await r.post({ transaction });
    expect(outside.status).toBe(403);
    expect((await outside.json()).error.code).toBe("not_in_network");
    expect(r.web.asked).not.toContain("dependencies");
    expect(r.payer.signed).toHaveLength(0);
  });

  test("the member is the session's: a body can't name another", async () => {
    const r = await route();
    // Another member's session, sending the first member's signed pull.
    r.web.member = {
      id: "00000000-0000-4000-8000-000000000000",
      xUserId: "x_2",
    };
    const response = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
      memberId: MEMBER,
    });
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("no_wallet");
    expect(r.payer.signed).toHaveLength(0);
  });

  test("a body that isn't { transaction, lastValidBlockHeight }", async () => {
    const r = await route();
    const pull = await r.pull();
    for (const body of [
      {},
      { transaction: "" },
      { transaction: 7 },
      { transaction: "A".repeat(8193) },
      // The blockhash's last valid height, as the browser read it: required,
      // a whole number (the second review's H-17).
      { transaction: pull },
      { transaction: pull, lastValidBlockHeight: 1000 },
      { transaction: pull, lastValidBlockHeight: "-1" },
      "not json",
      null,
    ]) {
      const response = await r.post(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("bad_request");
    }
    expect(r.simulated).toHaveLength(0);
  });

  test("a server that isn't set up for pulls: 503, and nothing of the reason", async () => {
    const r = await route();
    r.web.dependencies = async () => {
      throw new Error(
        `BENCH_PAYER_KEYPAIR_PATH is not set (${SECRET_RPC_URL})`
      );
    };
    const response = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error.code).toBe("unavailable");
    expect(JSON.stringify(body)).not.toContain("KEYPAIR");
    expect(JSON.stringify(body)).not.toContain("secret-test-key");
  });

  test("the relay's refusals keep their code, status and logs", async () => {
    const r = await route();
    r.state.simulation = {
      err: { InstructionError: [1, { Custom: 6009 }] },
      logs: ["Program log: Error Code: WrongPasskeyChallenge."],
    };
    const failed = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(failed.status).toBe(422);
    expect(failed.headers.get("cache-control")).toBe("no-store");
    expect(await failed.json()).toEqual({
      error: {
        code: "simulation_failed",
        message: "The pull failed in simulation",
        logs: ["Program log: Error Code: WrongPasskeyChallenge."],
      },
    });

    r.web.allowed = false;
    const limited = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("rate_limited");

    r.web.allowed = true;
    const garbage = await r.post({
      transaction: "AAAA",
      lastValidBlockHeight: "1000",
    });
    expect(garbage.status).toBe(400);
    expect((await garbage.json()).error.code).toBe("bad_transaction");
  });

  test("the session, the member's limit and the network, in that order, before the body is read (the second review's H-14)", async () => {
    const r = await route();
    const body = { transaction: await r.pull(), lastValidBlockHeight: "1000" };
    const landed = await r.postWatched(body);
    expect(landed.status).toBe(200);
    expect(r.web.asked).toEqual([
      "session",
      `limit ${MEMBER}`,
      "network",
      "body",
      "dependencies",
    ]);
    // Counted once: the relay's own limit isn't asked again.
    r.state.allowed = false;
    r.web.asked.length = 0;
    expect((await r.postWatched(body)).status).toBe(200);

    // Signed out, over the limit or outside the network: the body is never read.
    for (const [change, status] of [
      [() => (r.web.member = null), 401],
      [() => (r.web.allowed = false), 429],
      [() => (r.web.inNetwork = false), 403],
    ] as const) {
      r.web.member = { id: MEMBER, xUserId: "x_1" };
      r.web.allowed = true;
      r.web.inNetwork = true;
      change();
      r.web.asked.length = 0;
      expect((await r.postWatched(body)).status).toBe(status);
      expect(r.web.asked).not.toContain("body");
      expect(r.web.asked).not.toContain("dependencies");
    }
    // Over the limit, the network isn't asked.
    r.web.member = { id: MEMBER, xUserId: "x_1" };
    r.web.inNetwork = true;
    r.web.allowed = false;
    r.web.asked.length = 0;
    await r.post(body);
    expect(r.web.asked).toEqual(["session", `limit ${MEMBER}`]);
  });

  test("a body over 16 KiB: 413, never cached, and nothing relayed", async () => {
    const r = await route();
    const response = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
      padding: "x".repeat(17_000),
    });
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json()).error.code).toBe("too_large");
    expect(r.simulated).toHaveLength(0);
    expect(r.web.asked).not.toContain("dependencies");
  });

  test("anything unexpected: 502, and nothing of the error", async () => {
    const r = await route();
    r.deps.submitter = {
      submit: async () => {
        throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
      },
    };
    const response = await r.post({
      transaction: await r.pull(),
      lastValidBlockHeight: "1000",
    });
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.error.code).toBe("send_failed");
    expect(JSON.stringify(body)).not.toContain("secret-test-key");
    expect(JSON.stringify(body)).not.toContain("rpc.example.com");
  });
});
