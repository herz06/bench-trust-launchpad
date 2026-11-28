import { beforeEach, describe, expect, test } from "bun:test";
import {
  createSoftwarePasskey,
  type SoftwarePasskey,
} from "../pull-keys/software-passkey.dev";
import type { FetchLike } from "../trusted-sale/client";
import type { CreatedPasskey, PasskeyApproval } from "./browser";
import {
  addSignInPasskey,
  approveEmailChange,
  browserPasskeyNote,
  fetchPasskeyList,
  PasskeySettingsError,
  removeSignInPasskey,
  stopOptionsAhead,
  stopWaitingReplacement,
  type PasskeyNote,
  type PasskeySettingsDeps,
  type PasskeySettingsDevice,
} from "./settings-client";
import {
  addApprovalChallenge,
  base64url,
  fromBase64url,
  toAssertionJSON,
  type ApprovalOptionsJSON,
  type AssertionOptionsJSON,
  type CreationOptionsJSON,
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
      approvesFrom: null,
    },
    {
      id: "5c2b9e0a-1d3f-4b6a-8c7e-9f0a1b2c3d4e",
      credentialId: idOf(2),
      publicKey: `03${"cd".repeat(32)}`,
      state: "pending",
      createdAt: "2026-11-24T12:00:00.000Z",
      lastUsedAt: null,
      activatesAt: "2026-12-01T12:00:00.000Z",
      approvesFrom: null,
    },
  ],
  replacement: {
    requestedAt: "2026-11-24T12:00:00.000Z",
    activatesAt: "2026-12-01T12:00:00.000Z",
  },
  canAdd: true,
  canRemove: false,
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
const CREATION: CreationOptionsJSON = {
  challenge: challengeOf(9),
  rpId: "localhost",
  rpName: "Bench",
  user: { id: idOf(5), name: "lena (Bench)", displayName: "lena (Bench)" },
  excludeCredentials: [{ id: idOf(1) }],
  timeoutMs: 120_000,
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
function bench(
  answer: (call: Call) => Response | null = () => null,
  approval: ApprovalOptionsJSON | null = APPROVAL
) {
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
      return json(
        purpose === "add"
          ? { purpose, creation: CREATION, approval }
          : { purpose, options: ASSERTION }
      );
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
    created: [] as Array<{ options: CreationOptionsJSON; made: Held }>,
    approved: [] as Array<{
      options: ApprovalOptionsJSON;
      challenge: Uint8Array;
      by: Held;
    }>,
    choice: null as Held | null,
  };
  const impl: PasskeySettingsDevice = {
    async create(options): Promise<CreatedPasskey> {
      const made = await hold();
      state.held.push(made);
      state.created.push({ options, made });
      return {
        // Bench checks the attestation; the browser only carries it.
        attestation: {
          credentialId: base64url(made.credentialId),
          clientDataJSON: "e30",
          attestationObject: "o2NmbXRkbm9uZQ",
          transports: ["internal"],
        },
        credentialId: made.credentialId,
        publicKey: made.passkey.publicKey,
      };
    },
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

function world(
  answer?: Parameters<typeof bench>[0],
  approval?: ApprovalOptionsJSON | null
) {
  const server = bench(answer, approval);
  const d = device([current]);
  const n = note();
  const deps: PasskeySettingsDeps = {
    fetch: server.fetch,
    device: d.impl,
    note: n.impl,
  };
  return { server, d, n, deps };
}

describe("the member's passkeys", () => {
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
    expect(Object.keys(list)).toEqual([
      "passkeys",
      "replacement",
      "canAdd",
      "canRemove",
    ]);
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
      { ...LIST, canAdd: "yes" },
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

describe("adding a passkey", () => {
  test("the device makes it with Bench's options, a current passkey approves exactly that one, and both are sent", async () => {
    const w = world();
    expect(await addSignInPasskey(w.deps)).toEqual(LIST);
    const [made] = w.d.state.created;
    const [approved] = w.d.state.approved;
    expect(made.options).toEqual(CREATION);
    expect(approved.by).toBe(current);
    expect(approved.options).toEqual(APPROVAL);
    // The approval signs the add's own challenge with the new key and id.
    expect(approved.challenge).toEqual(
      addApprovalChallenge({
        creationChallenge: fromBase64url(CREATION.challenge),
        credentialId: made.made.credentialId,
        publicKey: made.made.passkey.publicKey,
      })
    );
    const [options, sent] = w.server.calls;
    expect(options.body).toEqual({ purpose: "add" });
    expect(sent.path).toBe("/api/passkeys/add");
    const body = sent.body as {
      attestation: { credentialId: string };
      approval: { credentialId: string; clientDataJSON: string };
    };
    expect(body.attestation.credentialId).toBe(
      base64url(made.made.credentialId)
    );
    expect(body.approval.credentialId).toBe(idOf(1));
    const clientData = JSON.parse(
      new TextDecoder().decode(fromBase64url(body.approval.clientDataJSON))
    );
    expect(clientData.challenge).toBe(base64url(approved.challenge));
    expect(w.server.calls).toHaveLength(2);
    // This browser now knows the new passkey and the one that approved.
    expect(w.n.entries).toEqual([base64url(made.made.credentialId), idOf(1)]);
  });

  test("a member without any passkey makes their first with one touch: nothing approves it", async () => {
    const w = world(undefined, null);
    await addSignInPasskey(w.deps);
    expect(w.d.state.created).toHaveLength(1);
    expect(w.d.state.approved).toEqual([]);
    expect((w.server.calls[1].body as { approval: unknown }).approval).toBe(
      null
    );
  });

  test("the new passkey can't approve itself: refused here, and nothing is sent", async () => {
    const w = world();
    const create = w.d.impl.create;
    w.d.impl.create = async (options) => {
      const made = await create(options);
      w.d.state.choice = w.d.state.created[0].made;
      return made;
    };
    const refused = await failure(addSignInPasskey(w.deps));
    expect([refused.code, refused.stage]).toEqual(["wrong_passkey", "approve"]);
    expect(w.server.calls.map((call) => call.path)).toEqual([
      "/api/passkeys/options",
    ]);
    expect(w.n.entries).toEqual([]);
  });

  test("a prompt that ends without a passkey says at which step, with what the device threw", async () => {
    const w = world();
    const closed = new Error("The passkey prompt was cancelled or timed out");
    w.d.impl.create = async () => {
      throw closed;
    };
    const atCreate = await failure(addSignInPasskey(w.deps));
    expect([atCreate.code, atCreate.stage, atCreate.cause]).toEqual([
      "device",
      "create",
      closed,
    ]);
    const v = world();
    v.d.state.held.length = 0;
    const atApproval = await failure(addSignInPasskey(v.deps));
    expect([atApproval.code, atApproval.stage]).toEqual(["device", "approve"]);
    for (const each of [w, v]) {
      expect(each.server.calls).toHaveLength(1);
      expect(each.n.entries).toEqual([]);
    }
  });

  test("Bench's refusal of the add: nothing is noted as this browser's", async () => {
    const w = world((call) =>
      call.path === "/api/passkeys/add"
        ? json(
            {
              error: {
                code: "limit_reached",
                message: "A member has at most 4 passkeys",
              },
            },
            409
          )
        : null
    );
    const refused = await failure(addSignInPasskey(w.deps));
    expect([refused.code, refused.stage, refused.status]).toEqual([
      "limit_reached",
      "send",
      409,
    ]);
    expect(w.n.entries).toEqual([]);
  });
});

describe("removing, stopping, and approving an email change", () => {
  test("a removal names the passkey; a current passkey signs Bench's challenge", async () => {
    const w = world();
    expect(await removeSignInPasskey(PASSKEY_ID, w.deps)).toEqual(LIST);
    const [options, sent] = w.server.calls;
    expect(options.body).toEqual({ purpose: "remove", passkeyId: PASSKEY_ID });
    const [approved] = w.d.state.approved;
    expect(approved.options).toEqual(ASSERTION);
    expect(approved.challenge).toEqual(fromBase64url(ASSERTION.challenge));
    expect(sent.path).toBe("/api/passkeys/remove");
    expect(Object.keys(sent.body as object)).toEqual(["passkeyId", "approval"]);
    expect((sent.body as { passkeyId: string }).passkeyId).toBe(PASSKEY_ID);
    expect(w.n.entries).toEqual([idOf(1)]);
  });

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
      { purpose: "stop", options: ASSERTION },
      { purpose: "remove", options: { ...ASSERTION, challenge: "short" } },
      { purpose: "remove", options: { ...ASSERTION, allowCredentials: null } },
      { purpose: "remove" },
      { purpose: "add", creation: CREATION, approval: APPROVAL },
    ]) {
      const w = world((call) =>
        call.path === "/api/passkeys/options" ? json(answer) : null
      );
      const refused = await failure(removeSignInPasskey(PASSKEY_ID, w.deps));
      expect([refused.code, refused.stage]).toEqual([
        "request_failed",
        "options",
      ]);
      expect(w.d.state.approved).toEqual([]);
      expect(w.server.calls).toHaveLength(1);
    }
    // An add's options without the creation's are none either.
    const w = world((call) =>
      call.path === "/api/passkeys/options"
        ? json({ purpose: "add", creation: { ...CREATION, user: null } })
        : null
    );
    await failure(addSignInPasskey(w.deps));
    expect(w.d.state.created).toEqual([]);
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
