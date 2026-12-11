import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import { CLOSING_SOON_SECONDS } from "../closing-soon/types";
import type { Press } from "./closing-soon";
import {
  handleAnnounceClosingSoon,
  handleClosingSoon,
  type ClosingSoonHandlerDependencies,
  type ClosingSoonMember,
  type OwnSaleState,
} from "./closing-soon-handlers";
import { TEST_APP_ORIGIN } from "./test-env";

/**
 * The two "closing soon" routes with dependencies of the test's own: who
 * may ask, in what order the checks run and what each refusal answers,
 * what a press needs of the chain, that the addresses are read before the
 * press and mailed only after one that started a signal, and that nothing
 * a failure says reaches a log or an answer. Against Postgres, through the
 * real dependencies: closing-soon.test.ts.
 */

const ME = "0b5e1c1e-0000-4000-8000-000000000001";
const WALLET = "C5xBzwzBf4borMcPaChggaLCQZSmh2zGTqL8h5nZHJom" as Address;
const NOW_MS = Date.UTC(2026, 10, 27, 10, 0, 0, 500);
const NOW_S = Math.floor(NOW_MS / 1000);
/** An end as the routes say it: Unix seconds, rounded up. */
const endS = (ms: number) => Math.ceil(ms / 1000);
const ADDRESSES = ["mira@member.example", "jonas@member.example"];

/** What each dependency was asked, in order. */
let asked: string[];
let mailed: (readonly string[])[];
/** The re-read each press handed over with its mails (N-27). */
let rereads: (() => Promise<boolean>)[];
let errors: string[];
let errorSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  asked = [];
  mailed = [];
  rereads = [];
  errors = [];
  errorSpy = spyOn(console, "error").mockImplementation(
    (...line: unknown[]) => {
      errors.push(line.join(" "));
    }
  );
});
afterEach(() => {
  errorSpy.mockRestore();
});

const MEMBER: ClosingSoonMember = { id: ME, xUserId: "1001", setUp: true };
const OPEN: OwnSaleState = { kind: "open", launchesOpen: true };

function deps(
  overrides: Partial<ClosingSoonHandlerDependencies> = {},
  state: { press?: Press; sale?: OwnSaleState } = {}
): ClosingSoonHandlerDependencies {
  return {
    sameOrigin: (request) => {
      asked.push("origin");
      return request.headers.get("origin") === TEST_APP_ORIGIN;
    },
    member: async () => {
      asked.push("member");
      return MEMBER;
    },
    isNetworkMember: async () => {
      asked.push("network");
      return true;
    },
    allow: (_id, what) => {
      asked.push(`allow:${what}`);
      return true;
    },
    memberWallet: async () => {
      asked.push("wallet");
      return WALLET;
    },
    saleOf: async (wallet) => {
      asked.push(`sale:${wallet === WALLET}`);
      return state.sale ?? OPEN;
    },
    press: async (memberId, at) => {
      asked.push(`press:${memberId === ME}:${at.getTime() === NOW_MS}`);
      return (
        state.press ?? {
          activated: true,
          until: new Date(NOW_MS + CLOSING_SOON_SECONDS * 1000),
        }
      );
    },
    until: async (memberId, at) => {
      asked.push(`until:${memberId === ME}:${at.getTime() === NOW_MS}`);
      return new Date(NOW_MS + 1000 * 3600);
    },
    recipients: async () => {
      asked.push("recipients");
      return ADDRESSES;
    },
    mail: (addresses, stillOpen) => {
      asked.push("mail");
      mailed.push(addresses);
      rereads.push(stillOpen);
    },
    now: () => NOW_MS,
    closesPaused: () => false,
    ...overrides,
  };
}

const press = (body: unknown = {}, origin: string | null = TEST_APP_ORIGIN) =>
  new Request(`${TEST_APP_ORIGIN}/api/my-token/closing-soon/announce`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin === null ? {} : { origin }),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function answer(response: Response) {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return { status: response.status, body: await response.json() };
}

describe("GET /api/my-token/closing-soon", () => {
  test("the owner's own signal: until when it shows, in Unix seconds", async () => {
    expect(await answer(await handleClosingSoon(deps()))).toEqual({
      status: 200,
      // Rounded up: the page counts it as over only once a press is taken again.
      body: { until: NOW_S + 3601, allClosesPaused: false },
    });
    // The limit before the network's database read (the second review's H-14).
    expect(asked).toEqual([
      "member",
      "allow:read",
      "network",
      "until:true:true",
    ]);
  });

  test("none active: null", async () => {
    const response = await handleClosingSoon(deps({ until: async () => null }));
    expect(await answer(response)).toEqual({
      status: 200,
      body: { until: null, allClosesPaused: false },
    });
  });

  test("while Bench has paused closing for everyone, the read says so, with the signal as it is", async () => {
    const paused = { closesPaused: () => true };
    expect(await answer(await handleClosingSoon(deps(paused)))).toEqual({
      status: 200,
      body: { until: NOW_S + 3601, allClosesPaused: true },
    });
    expect(
      await answer(
        await handleClosingSoon(deps({ ...paused, until: async () => null }))
      )
    ).toEqual({ status: 200, body: { until: null, allClosesPaused: true } });
  });

  test("nobody signed in, outside the network, past the limit: refused before the signal is read", async () => {
    const cases: [Partial<ClosingSoonHandlerDependencies>, number, string][] = [
      [{ member: async () => null }, 401, "signed_out"],
      [{ member: async () => ({ ...MEMBER, id: "" }) }, 401, "signed_out"],
      [{ isNetworkMember: async () => false }, 403, "not_in_network"],
      [{ allow: () => false }, 429, "rate_limited"],
    ];
    for (const [overrides, status, code] of cases) {
      asked = [];
      const { status: got, body } = await answer(
        await handleClosingSoon(deps(overrides))
      );
      expect({ got, code: body.error.code }).toEqual({ got: status, code });
      expect(asked.some((step) => step.startsWith("until"))).toBe(false);
    }
  });

  test("the signal can be read by a member who hasn't accepted the latest terms: it is theirs", async () => {
    const response = await handleClosingSoon(
      deps({ member: async () => ({ ...MEMBER, setUp: false }) })
    );
    expect(response.status).toBe(200);
  });

  test("a database that fails: 503, one fixed line", async () => {
    const response = await handleClosingSoon(
      deps({
        until: async () => {
          throw new Error(
            `member ${ME} could not be read at postgres://secret`
          );
        },
      })
    );
    const { status, body } = await answer(response);
    expect({ status, code: body.error.code }).toEqual({
      status: 503,
      code: "unavailable",
    });
    expect(errors).toEqual(["[closing-soon] read failed"]);
    expect(JSON.stringify(body)).not.toContain(ME);
  });
});

describe("POST /api/my-token/closing-soon/announce", () => {
  test("a press: the checks in order, the addresses, the press, then the mails; until when and how many", async () => {
    const { status, body } = await answer(
      await handleAnnounceClosingSoon(press(), deps())
    );
    expect(status).toBe(200);
    expect(body).toEqual({
      until: endS(NOW_MS + CLOSING_SOON_SECONDS * 1000),
      mailed: 2,
    });
    expect(asked).toEqual([
      "origin",
      "member",
      "allow:announce",
      "network",
      "wallet",
      "sale:true",
      "recipients",
      "press:true:true",
      "mail",
    ]);
    expect(mailed).toEqual([ADDRESSES]);
    expect(errors).toEqual([]);
  });

  test("the mails go with a second read of the sale, made when they are about to go: open still, or not (N-27)", async () => {
    let sale: OwnSaleState = OPEN;
    await handleAnnounceClosingSoon(
      press(),
      deps({
        saleOf: async (wallet) => {
          asked.push(`sale:${wallet === WALLET}`);
          return sale;
        },
      })
    );
    expect(rereads).toHaveLength(1);
    // Nothing was read again at the press itself.
    expect(asked.filter((one) => one.startsWith("sale"))).toEqual([
      "sale:true",
    ]);
    expect(await rereads[0]()).toBe(true);
    expect(asked.filter((one) => one.startsWith("sale"))).toEqual([
      "sale:true",
      "sale:true",
    ]);
    // Closed, or live, since: the mails see it.
    sale = { kind: "closed" };
    expect(await rereads[0]()).toBe(false);
    sale = { kind: "live" };
    expect(await rereads[0]()).toBe(false);
  });

  test("a press with nobody to mail starts the signal and mails nothing", async () => {
    const { status, body } = await answer(
      await handleAnnounceClosingSoon(
        press(),
        deps({ recipients: async () => [] })
      )
    );
    expect({ status, body }).toEqual({
      status: 200,
      body: { until: endS(NOW_MS + CLOSING_SOON_SECONDS * 1000), mailed: 0 },
    });
    expect(mailed).toEqual([]);
  });

  test("a signal that is active already: 409 with when it ends, and no mail", async () => {
    const until = new Date(NOW_MS + 3600_000);
    const { status, body } = await answer(
      await handleAnnounceClosingSoon(
        press(),
        deps({}, { press: { activated: false, until } })
      )
    );
    expect(status).toBe(409);
    expect(body.error.code).toBe("already_active");
    expect(body.error.until).toBe(Math.ceil(until.getTime() / 1000));
    // Never a moment that has passed while the press is refused.
    expect(body.error.until * 1000).toBeGreaterThan(NOW_MS);
    expect(mailed).toEqual([]);
    expect(asked).not.toContain("mail");
  });

  test("from anywhere but Bench's own page: 403, before the session is read", async () => {
    for (const origin of [
      null,
      "https://evil.example",
      `${TEST_APP_ORIGIN}.evil.example`,
    ]) {
      asked = [];
      const { status, body } = await answer(
        await handleAnnounceClosingSoon(press({}, origin), deps())
      );
      expect({ status, code: body.error.code }).toEqual({
        status: 403,
        code: "forbidden",
      });
      expect(asked).toEqual(["origin"]);
    }
  });

  test("who asks: each refusal before anything is read of the chain or pressed", async () => {
    const cases: [Partial<ClosingSoonHandlerDependencies>, number, string][] = [
      [{ member: async () => null }, 401, "signed_out"],
      [
        { member: async () => ({ ...MEMBER, setUp: false }) },
        403,
        "not_set_up",
      ],
      [{ isNetworkMember: async () => false }, 403, "not_in_network"],
      [{ allow: () => false }, 429, "rate_limited"],
    ];
    for (const [overrides, status, code] of cases) {
      asked = [];
      const { status: got, body } = await answer(
        await handleAnnounceClosingSoon(press(), deps(overrides))
      );
      expect({ got, code: body.error.code }).toEqual({ got: status, code });
      expect(asked).not.toContain("wallet");
      expect(asked.some((step) => step.startsWith("press"))).toBe(false);
      expect(mailed).toEqual([]);
    }
  });

  test("a press sends {} and nothing else: 400 for anything more, after the checks of who asks", async () => {
    for (const body of [
      "",
      "not json",
      "null",
      "[]",
      { wallet: WALLET },
      { until: 1 },
      { addresses: ADDRESSES },
    ]) {
      asked = [];
      const { status, body: refusal } = await answer(
        await handleAnnounceClosingSoon(press(body), deps())
      );
      expect({ status, code: refusal.error.code }).toEqual({
        status: 400,
        code: "bad_request",
      });
      expect(asked).not.toContain("wallet");
    }
  });

  test("a body over 16 KiB: 413, after the checks of who asks, and nothing pressed (the second review's H-14)", async () => {
    asked = [];
    const { status, body: refusal } = await answer(
      await handleAnnounceClosingSoon(
        press({ padding: "x".repeat(17_000) }),
        deps()
      )
    );
    expect({ status, code: refusal.error.code }).toEqual({
      status: 413,
      code: "too_large",
    });
    expect(asked).toEqual(["origin", "member", "allow:announce", "network"]);
  });

  test("past the limit, the network isn't asked", async () => {
    asked = [];
    const { status } = await answer(
      await handleAnnounceClosingSoon(press(), deps({ allow: () => false }))
    );
    expect(status).toBe(429);
    expect(asked).not.toContain("network");
  });

  test("the sale must be open, and launches too: no token, closed, live, launches closed", async () => {
    const cases: [
      Partial<ClosingSoonHandlerDependencies>,
      OwnSaleState,
      number,
      string,
    ][] = [
      [{ memberWallet: async () => null }, OPEN, 404, "no_token"],
      [{}, { kind: "none" }, 404, "no_token"],
      [{}, { kind: "closed" }, 409, "sale_not_open"],
      [{}, { kind: "live" }, 409, "sale_not_open"],
      [{}, { kind: "open", launchesOpen: false }, 409, "launches_not_open"],
    ];
    for (const [overrides, sale, status, code] of cases) {
      asked = [];
      const { status: got, body } = await answer(
        await handleAnnounceClosingSoon(press(), deps(overrides, { sale }))
      );
      expect({ got, code: body.error.code }).toEqual({ got: status, code });
      expect(asked).not.toContain("recipients");
      expect(asked.some((step) => step.startsWith("press"))).toBe(false);
      expect(mailed).toEqual([]);
    }
  });

  test("while Bench has paused closing for everyone, no press is taken: refused before the chain is read, nothing stored or mailed", async () => {
    const { status, body } = await answer(
      await handleAnnounceClosingSoon(
        press(),
        deps({ closesPaused: () => true })
      )
    );
    expect({ status, code: body.error.code }).toEqual({
      status: 409,
      code: "all_closes_paused",
    });
    expect(body.error.message).toBe(
      "Closing is paused right now, so a close can't be announced"
    );
    // After who asks and what they sent, before the wallet and the chain.
    expect(asked).toEqual(["origin", "member", "allow:announce", "network"]);
    expect(mailed).toEqual([]);
    expect(errors).toEqual([]);
    // Who asks is still checked first: a press from elsewhere learns nothing.
    asked = [];
    const elsewhere = await answer(
      await handleAnnounceClosingSoon(
        press({}, "https://elsewhere.example"),
        deps({ closesPaused: () => true })
      )
    );
    expect({
      status: elsewhere.status,
      code: elsewhere.body.error.code,
    }).toEqual({ status: 403, code: "forbidden" });
  });

  test("the chain or the database failing: 503, one fixed line, nothing pressed or mailed after it", async () => {
    const failing = () => {
      throw new Error(
        `RPC https://rpc.example/?api-key=secret failed for ${WALLET}`
      );
    };
    const cases: Partial<ClosingSoonHandlerDependencies>[] = [
      { memberWallet: async () => failing() },
      { saleOf: async () => failing() },
      { recipients: async () => failing() },
      { press: async () => failing() },
    ];
    for (const overrides of cases) {
      asked = [];
      errors = [];
      const response = await handleAnnounceClosingSoon(
        press(),
        deps(overrides)
      );
      const { status, body } = await answer(response);
      expect({ status, code: body.error.code }).toEqual({
        status: 503,
        code: "unavailable",
      });
      expect(errors).toEqual(["[closing-soon] announce failed"]);
      expect(JSON.stringify(body)).not.toContain("secret");
      expect(JSON.stringify(body)).not.toContain(WALLET);
      expect(mailed).toEqual([]);
    }
  });

  test("the addresses can't be read: nothing is pressed", async () => {
    await handleAnnounceClosingSoon(
      press(),
      deps({
        recipients: async () => {
          throw new Error("down");
        },
      })
    );
    expect(asked.some((step) => step.startsWith("press"))).toBe(false);
  });
});
