import { beforeEach, describe, expect, test } from "bun:test";
import {
  createSoftwarePasskey,
  type SoftwarePasskey,
} from "../pull-keys/software-passkey.dev";
import type { FetchLike } from "../trusted-sale/client";
import type { PasskeyApproval } from "./browser";
import {
  approveEmailChange,
  browserPasskeyNote,
  fetchPasskeyList,
  PasskeySettingsError,
  stopOptionsAhead,
  stopWaitingReplacement,
  type PasskeyNote,
  type PasskeySettingsDeps,
  type PasskeySettingsDevice,
} from "./settings-client";
import {
  base64url,
  fromBase64url,
  toAssertionJSON,
  type ApprovalOptionsJSON,
  type AssertionOptionsJSON,
  type PasskeyList,
} from "./wire";

const ORIGIN = "http://localhost:3002";
const PASSKEY_ID = "7f1d2c3b-4a59-4687-9e0f-a1b2c3d4e5f6";
const challengeOf = (fill: number) => base64url(new Uint8Array(32).fill(fill));
const idOf = (fill: number) => base64url(new Uint8Array(16).fill(fill));

const LIST: PasskeyList = {
  passkeys: [
    {
      id: PASSKEY_ID,
      credentialId: idOf(1),
      publicKey: `02${"ab".repeat(32)}`,
      state: "active",
      createdAt: "2026-11-19T10:00:00.000Z",
      lastUsedAt: "2026-11-25T08:30:00.000Z",
      activatesAt: null,
    },
    {
      id: "5c2b9e0a-1d3f-4b6a-8c7e-9f0a1b2c3d4e",
      credentialId: idOf(2),
      publicKey: `03${"cd".repeat(32)}`,
      state: "pending",
      createdAt: "2026-11-24T12:00:00.000Z",
      lastUsedAt: null,
      activatesAt: "2026-12-01T12:00:00.000Z",
    },
  ],
  replacement: {
    requestedAt: "2026-11-24T12:00:00.000Z",
    activatesAt: "2026-12-01T12:00:00.000Z",
  },
};

const APPROVAL: ApprovalOptionsJSON = {
  rpId: "localhost",
  allowCredentials: [{ id: idOf(1), transports: ["internal", "hybrid"] }],
  timeoutMs: 120_000,
};
const ASSERTION: AssertionOptionsJSON = {
  ...APPROVAL,
  challenge: challengeOf(7),
};

type Call = { path: string; init: RequestInit; body: unknown };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * Bench's server, as far as Settings asks it: the options route answers by
 * purpose, every change answers the list. `answer` stands in for any route.
 */
function bench(answer: (call: Call) => Response | null = () => null) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const body =
      init.body === undefined ? undefined : JSON.parse(`${init.body}`);
    const call = { path, init, body };
    calls.push(call);
    const own = answer(call);
    if (own) return own;
    if (path === "/api/passkeys/options") {
      const purpose = (body as { purpose: string }).purpose;
      return json({ purpose, options: ASSERTION });
    }
    return json(LIST);
  };
  return { fetch, calls };
}

/** A passkey a device holds: its credential id, and the software key behind it. */
type Held = { credentialId: Uint8Array<ArrayBuffer>; passkey: SoftwarePasskey };
let nextCredential = 40;
async function hold(): Promise<Held> {
  return {
    credentialId: new Uint8Array(16).fill(nextCredential++),
    passkey: await createSoftwarePasskey(ORIGIN),
  };
}

/** A device with software passkeys: it signs with the first passkey the options allow, or `choice`. */
function device(held: Held[]) {
  const state = {
    held,
    approved: [] as Array<{
      options: ApprovalOptionsJSON;
      challenge: Uint8Array;
      by: Held;
    }>,
    choice: null as Held | null,
  };
  const impl: PasskeySettingsDevice = {
    async approve(options, challenge): Promise<PasskeyApproval> {
      const allowed = options.allowCredentials.map((entry) => entry.id);
      const by =
        state.choice ??
        state.held.find((entry) =>
          allowed.includes(base64url(entry.credentialId))
        );
      if (!by) throw new Error("The passkey prompt was cancelled or timed out");
      state.approved.push({ options, challenge, by });
      const parts = await by.passkey.assert(challenge);
      return {
        assertion: toAssertionJSON({
          credentialId: by.credentialId,
          ...parts,
        }),
        credentialId: by.credentialId,
      };
    },
  };
  return { impl, state };
}

/** This browser's note, in memory. */
function note(known: string[] = []) {
  const entries = [...known];
  const impl: PasskeyNote = {
    known: () => [...entries],
    remember: (id) =>
      void entries.push(typeof id === "string" ? id : base64url(id)),
  };
  return { impl, entries };
}

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as PasskeySettingsError
  );

let current: Held;
beforeEach(async () => {
  current = await hold();
  current.credentialId = fromBase64url(idOf(1));
});

function world(answer?: Parameters<typeof bench>[0]) {
  const server = bench(answer);
  const d = device([current]);
  const n = note();
  const deps: PasskeySettingsDeps = {
    fetch: server.fetch,
    device: d.impl,
    note: n.impl,
  };
  return { server, d, n, deps };
}

describe("the member's passkey", () => {
  test("one GET, never from a copy, and the answer's fields alone", async () => {
    const w = world(() =>
      json({
        ...LIST,
        wallet: "an-address",
        passkeys: LIST.passkeys.map((entry) => ({ ...entry, userId: "u-1" })),
      })
    );
    const list = await fetchPasskeyList(w.deps);
    expect(list).toEqual(LIST);
    expect(Object.keys(list)).toEqual(["passkeys", "replacement"]);
    expect(Object.keys(list.passkeys[0])).not.toContain("userId");
    expect(w.server.calls.map(({ path, init }) => [path, init])).toEqual([
      ["/api/passkeys", { method: "GET", cache: "no-store" }],
    ]);
  });

  test("an answer that isn't a member's passkeys can't be read", async () => {
    const [first] = LIST.passkeys;
    for (const body of [
      null,
      {},
      [LIST],
      { ...LIST, passkeys: "yes" },
      { ...LIST, replacement: { requestedAt: "soon" } },
      { ...LIST, passkeys: [{ ...first, state: "removed" }] },
      { ...LIST, passkeys: [{ ...first, publicKey: "04ab" }] },
      { ...LIST, passkeys: [{ ...first, credentialId: "not base64url!" }] },
      { ...LIST, passkeys: [{ ...first, createdAt: "the other day" }] },
      { ...LIST, passkeys: [{ ...first, lastUsedAt: undefined }] },
    ]) {
      const unreadable = await failure(
        fetchPasskeyList(world(() => json(body)).deps)
      );
      expect([unreadable.code, unreadable.stage, unreadable.message]).toEqual([
        "request_failed",
        "read",
        "Bench's answer can't be read",
      ]);
    }
  });

  test("a refusal comes with Bench's code, its sentence and its status; no answer is a failed request", async () => {
    const refused = await failure(
      fetchPasskeyList(
        world(() =>
          json({ error: { code: "signed_out", message: "Sign in first" } }, 401)
        ).deps
      )
    );
    expect(refused).toBeInstanceOf(PasskeySettingsError);
    expect([
      refused.code,
      refused.message,
      refused.status,
      refused.stage,
    ]).toEqual(["signed_out", "Sign in first", 401, "read"]);
    // A code Bench doesn't have, or an error page, is a failed request.
    const odd = await failure(
      fetchPasskeyList(
        world(() => json({ error: { code: "teapot" } }, 418)).deps
      )
    );
    expect([odd.code, odd.message, odd.status]).toEqual([
      "request_failed",
      "Bench answered 418",
      418,
    ]);
    const gone = await failure(
      fetchPasskeyList({
        fetch: async () => {
          throw new TypeError("Failed to fetch");
        },
      })
    );
    expect([gone.code, gone.status, gone.stage]).toEqual([
      "request_failed",
      0,
      "read",
    ]);
  });
});

describe("stopping, and approving an email change", () => {
  test("stopping a waiting replacement sends the approval alone", async () => {
    const w = world();
    await stopWaitingReplacement(w.deps);
    expect(w.server.calls.map((call) => [call.path, call.body])).toEqual([
      ["/api/passkeys/options", { purpose: "stop" }],
      [
        "/api/passkeys/stop",
        { approval: expect.objectContaining({ credentialId: idOf(1) }) },
      ],
    ]);
  });

  test("a stop's challenge asked for ahead: the press then asks Bench for nothing before the prompt", async () => {
    const w = world();
    const ahead = await stopOptionsAhead(w.deps);
    expect(ahead).toEqual(ASSERTION);
    await stopWaitingReplacement(w.deps, ahead);
    expect(w.server.calls.map((call) => call.path)).toEqual([
      "/api/passkeys/options",
      "/api/passkeys/stop",
    ]);
    const [approved] = w.d.state.approved;
    expect(approved.challenge).toEqual(fromBase64url(ASSERTION.challenge));
  });

  test("an email change's approval is asked for that address, and only the approval comes back", async () => {
    const w = world();
    const assertion = await approveEmailChange("lena@new.example", w.deps);
    expect(w.server.calls.map((call) => call.body)).toEqual([
      { purpose: "email", email: "lena@new.example" },
    ]);
    expect(assertion.credentialId).toBe(idOf(1));
    expect(Object.keys(assertion).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "credentialId",
      "signature",
    ]);
  });

  test("options for another change, or that can't be read, open no prompt", async () => {
    for (const answer of [
      { purpose: "email", options: ASSERTION },
      { purpose: "stop", options: { ...ASSERTION, challenge: "short" } },
      { purpose: "stop", options: { ...ASSERTION, allowCredentials: null } },
      { purpose: "stop" },
      // What an add's options were: none any more (one passkey per member).
      { purpose: "add", creation: {}, approval: APPROVAL },
      { purpose: "remove", options: ASSERTION },
    ]) {
      const w = world((call) =>
        call.path === "/api/passkeys/options" ? json(answer) : null
      );
      const refused = await failure(stopWaitingReplacement(w.deps));
      expect([refused.code, refused.stage]).toEqual([
        "request_failed",
        "options",
      ]);
      expect(w.d.state.approved).toEqual([]);
      expect(w.server.calls).toHaveLength(1);
    }
  });

  test("Bench's refusal of the options: nothing is prompted", async () => {
    const w = world(() =>
      json(
        { error: { code: "rate_limited", message: "Too many requests" } },
        429
      )
    );
    const refused = await failure(stopWaitingReplacement(w.deps));
    expect([refused.code, refused.stage, refused.message]).toEqual([
      "rate_limited",
      "options",
      "Too many requests",
    ]);
    expect(w.d.state.approved).toEqual([]);
  });
});

describe("this browser's note", () => {
  test("a browser without storage knows none, and nothing fails", () => {
    // No `window` here, as in a browser whose storage is blocked.
    expect(browserPasskeyNote.known()).toEqual([]);
    expect(() =>
      browserPasskeyNote.remember(new Uint8Array(16).fill(3))
    ).not.toThrow();
  });

  test("keeps each credential id once, the newest last, and at most 16", () => {
    const store = new Map<string, string>();
    const real = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    };
    try {
      for (let fill = 1; fill <= 20; fill += 1)
        browserPasskeyNote.remember(new Uint8Array(16).fill(fill));
      browserPasskeyNote.remember(idOf(10));
      // What isn't a credential id is never kept.
      browserPasskeyNote.remember("not base64url!");
      const known = browserPasskeyNote.known();
      expect(known).toHaveLength(16);
      expect(known.at(-1)).toBe(idOf(10));
      expect(known.filter((id) => id === idOf(10))).toHaveLength(1);
      expect(known).not.toContain(idOf(1));
      store.set("bench-sign-in-passkeys", '["ok", 7, "not base64url!"]');
      expect(browserPasskeyNote.known()).toEqual(["ok"]);
      store.set("bench-sign-in-passkeys", "{");
      expect(browserPasskeyNote.known()).toEqual([]);
    } finally {
      (globalThis as { window?: unknown }).window = real;
    }
  });
});
