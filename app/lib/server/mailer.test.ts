import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { RECOVERY_DELAY } from "../pull-keys/encoding";
import {
  closingSoonMail,
  confirmationCodeMail,
  createMailer,
  emailChangedMail,
  invitationMail,
  mailTime,
  MAIL_BATCH_SIZE,
  MAIL_BATCH_TIMEOUT_MS,
  MAIL_RETRY_MAX_WAIT_MS,
  MAIL_RETRY_WAIT_MS,
  MAIL_TIMEOUT_MS,
  passkeyReplacementMail,
  RESEND_BATCH_URL,
  RESEND_EMAILS_URL,
  type Mail,
} from "./mailer";

/** Stands for Resend's API key: it must never show up anywhere but the request's header. */
const KEY = "re_secret-test-key";
const FROM = "Bench <hello@bench.example>";
/** A member's address and their code: neither may reach a log. */
const TO = "lena@member.example";
const CODE = "482913";
/** What Resend says about a mail it refuses: it may repeat all of it. */
const RESEND_SAYS = `resend-says: the key ${KEY} may not send to ${TO} (code ${CODE})`;

const mail = (): Mail => confirmationCodeMail({ to: TO, code: CODE });

type Call = { url: string; init: RequestInit };

/** Resend, as far as the mailer asks it: every call is noted and answered by `answer`. */
function resend(
  answer: (call: Call) => Response | Promise<Response> = () => taken()
) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Resend's answer for a mail it took. */
const taken = () => json({ id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });

/**
 * A Resend that never answers. The request ends when its own time limit
 * does, with the limit's error, as the real fetch's would; one without a
 * limit ends after a second, with another error.
 */
const silent = ((_url: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const unlimited = setTimeout(
      () => reject(new Error("The request had no time limit")),
      1_000
    );
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(unlimited);
      reject(init.signal!.reason);
    });
  })) as typeof fetch;

/**
 * An answer whose body is still on its way: `letGo` says whether it was
 * dropped unread, which frees its connection.
 */
function unread(status: number) {
  const state = { letGo: false };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"id":'));
    },
    cancel() {
      state.letGo = true;
    },
  });
  return { state, response: new Response(body, { status }) };
}

/** A dev outbox, as far as the mailer uses one. */
function outbox() {
  const mails: Mail[] = [];
  return { mails, add: (added: Mail) => void mails.push(added) };
}

/** What the mailer wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The mailer wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is fixed words and a status (and a
  // batch's size), and none carries the key, the address, the code or
  // anything Resend said.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[mail-alert\] (batch of [0-9]{1,3} )?not sent: (rejected [0-9]{1,3}|timeout|unreachable|not_configured)$/
    );
    for (const secret of [KEY, TO, CODE, "resend-says", "Bench"])
      expect(line).not.toContain(secret);
  }
});

describe("the request to Resend", () => {
  test("one POST with the key in its header, the mail as JSON, and five seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const r = resend();
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: r.impl,
      });
      const sent = mail();
      expect(await mailer.send(sent)).toBe(true);
      expect(r.calls).toHaveLength(1);
      const [{ url, init }] = r.calls;
      expect(url).toBe("https://api.resend.com/emails");
      expect(url).toBe(RESEND_EMAILS_URL);
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
      });
      expect(init.body).toBe(
        JSON.stringify({
          from: FROM,
          to: [TO],
          subject: sent.subject,
          text: sent.text,
          html: sent.html,
        })
      );
      // Never followed anywhere else with the mail and the key.
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(MAIL_TIMEOUT_MS).toBe(5_000);
      expect(timeout.mock.calls).toEqual([[5_000]]);
      // And nothing else goes with the request.
      expect(Object.keys(init).sort()).toEqual([
        "body",
        "headers",
        "method",
        "redirect",
        "signal",
      ]);
      // The key is in the header and nowhere in the address or the body.
      expect(url).not.toContain(KEY);
      expect(init.body).not.toContain(KEY);
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("only a mail's four fields are sent, whatever else the object holds", async () => {
    const r = resend();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    const more = { ...mail(), memberId: "a-member", wallet: "a-wallet" };
    expect(await mailer.send(more)).toBe(true);
    expect(
      Object.keys(JSON.parse(r.calls[0].init.body as string)).sort()
    ).toEqual(["from", "html", "subject", "text", "to"]);
  });

  test("every status of success counts as taken", async () => {
    for (const status of [200, 201, 202]) {
      const r = resend(() => json({ id: "an-id" }, status));
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: r.impl,
      });
      expect(await mailer.send(mail())).toBe(true);
    }
    expect(errors).toEqual([]);
  });

  test("Resend's answer is let go unread, whether it took the mail or not", async () => {
    for (const [status, taken] of [
      [200, true],
      [422, false],
      [500, false],
    ] as const) {
      const answer = unread(status);
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: resend(() => answer.response).impl,
      });
      expect(await mailer.send(mail())).toBe(taken);
      expect({ status, ...answer.state }).toEqual({ status, letGo: true });
    }
  });

  test("each mail is its own request", async () => {
    const r = resend();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    expect(await mailer.send(mail())).toBe(true);
    expect(
      await mailer.send(
        invitationMail({ to: TO, appUrl: "https://bench.example" })
      )
    ).toBe(true);
    expect(r.calls).toHaveLength(2);
    expect(JSON.parse(r.calls[1].init.body as string).subject).toBe(
      "You have a new invitation on Bench"
    );
  });
});

describe("a mail that isn't sent", () => {
  /** What a mailer with key and sender makes of one answer: false, and one line. */
  async function refused(
    answer: () => Response | Promise<Response>,
    timeoutMs?: number
  ) {
    errors.length = 0;
    const r = resend(answer);
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
      timeoutMs,
    });
    expect(await mailer.send(mail())).toBe(false);
    expect(r.calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    return errors[0];
  }

  test("a status that isn't a success: rejected, with the status and nothing Resend said", async () => {
    for (const status of [400, 401, 403, 422, 500, 503])
      expect(await refused(() => json({ message: RESEND_SAYS }, status))).toBe(
        `[mail-alert] not sent: rejected ${status}`
      );
    // Even an id in the body doesn't count then, and neither does a redirect.
    expect(await refused(() => json({ id: "an-id" }, 500))).toBe(
      "[mail-alert] not sent: rejected 500"
    );
    expect(
      await refused(
        () =>
          new Response(null, {
            status: 307,
            headers: { location: "https://elsewhere.example/emails" },
          })
      )
    ).toBe("[mail-alert] not sent: rejected 307");
  });

  test("the status is logged as a number, whatever claims to be one", async () => {
    expect(
      await refused(
        () => ({ ok: false, status: RESEND_SAYS }) as unknown as Response
      )
    ).toBe("[mail-alert] not sent: rejected 0");
  });

  test("no connection, or no answer that is one: unreachable", async () => {
    for (const failure of [
      new TypeError("fetch failed"),
      new Error(`connect ECONNREFUSED while sending to ${TO}`),
      // A redirect, which the request refuses to follow.
      new TypeError("redirect mode is set to error"),
      // Ended by something else than its time limit.
      new DOMException("The operation was aborted.", "AbortError"),
      "not even an error",
      null,
    ])
      expect(
        await refused(() => {
          throw failure;
        })
      ).toBe("[mail-alert] not sent: unreachable");
    expect(await refused(() => undefined as unknown as Response)).toBe(
      "[mail-alert] not sent: unreachable"
    );
  });

  test("no answer within the time limit: timeout", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      errors.length = 0;
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: silent,
        timeoutMs: 20,
      });
      const started = Date.now();
      expect(await mailer.send(mail())).toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
      expect(errors).toEqual(["[mail-alert] not sent: timeout"]);
      expect(timeout.mock.calls).toEqual([[20]]);
    } finally {
      timeout.mockRestore();
    }
    // However the limit's error arrives.
    expect(
      await refused(() => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      })
    ).toBe("[mail-alert] not sent: timeout");
  });

  test("no key or no sender, and no outbox: not_configured, and nobody is asked", async () => {
    for (const [apiKey, from] of [
      ["", FROM],
      [KEY, ""],
      ["", ""],
    ]) {
      errors.length = 0;
      const r = resend();
      const mailer = createMailer({
        apiKey,
        from,
        outbox: null,
        fetch: r.impl,
      });
      expect(await mailer.send(mail())).toBe(false);
      expect(await mailer.send(mail())).toBe(false);
      expect(r.calls).toHaveLength(0);
      // One line for each mail.
      expect(errors).toEqual([
        "[mail-alert] not sent: not_configured",
        "[mail-alert] not sent: not_configured",
      ]);
    }
  });
});

describe("after a 429", () => {
  /** Resend's answer when too many requests came in a second. */
  const tooMany = (retryAfter?: string) =>
    new Response(JSON.stringify({ message: RESEND_SAYS }), {
      status: 429,
      headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
    });
  /** A wait that takes no time, and notes how long it was asked to be. */
  function waiting() {
    const waits: number[] = [];
    return { waits, sleep: async (ms: number) => void waits.push(ms) };
  }
  /** One answer after the other; a request beyond them is one too many. */
  const inTurn = (...answers: Array<() => Response>) => {
    let index = 0;
    return () => {
      if (index >= answers.length) throw new Error("One request too many");
      return answers[index++]();
    };
  };

  test("the mail is sent once more, a second later, and counts as taken then", async () => {
    const r = resend(inTurn(() => tooMany(), taken));
    const w = waiting();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
      sleep: w.sleep,
    });
    expect(await mailer.send(mail())).toBe(true);
    expect(r.calls).toHaveLength(2);
    expect(w.waits).toEqual([MAIL_RETRY_WAIT_MS]);
    expect(MAIL_RETRY_WAIT_MS).toBe(1_000);
    // The same mail, with the key in its header, to Resend again.
    expect(r.calls[1].url).toBe(RESEND_EMAILS_URL);
    expect(r.calls[1].init.body).toBe(r.calls[0].init.body);
    expect(r.calls[1].init.headers).toEqual(r.calls[0].init.headers);
    expect(r.calls[1].init.redirect).toBe("error");
    // Nothing failed in the end: nothing is logged.
    expect(errors).toEqual([]);
  });

  test("the wait is the one the answer asks for, if it is a time, and two seconds at the most", async () => {
    expect(MAIL_RETRY_MAX_WAIT_MS).toBe(2_000);
    for (const [retryAfter, wait] of [
      ["1", 1_000],
      ["0.3", 300],
      ["0.0004", 1],
      ["2", 2_000],
      ["30", 2_000],
      ["0", 1_000],
      ["-4", 1_000],
      ["soon", 1_000],
      ["", 1_000],
      ["Infinity", 1_000],
    ] as const) {
      const w = waiting();
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: resend(inTurn(() => tooMany(retryAfter), taken)).impl,
        sleep: w.sleep,
      });
      expect(await mailer.send(mail())).toBe(true);
      expect({ retryAfter, waits: w.waits }).toEqual({
        retryAfter,
        waits: [wait],
      });
    }
  });

  test("nothing is sent again before the wait is over", async () => {
    const r = resend(inTurn(() => tooMany(), taken));
    let over = () => {};
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
      sleep: () => new Promise<void>((resolve) => (over = resolve)),
    });
    const sending = mailer.send(mail());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(r.calls).toHaveLength(1);
    over();
    expect(await sending).toBe(true);
    expect(r.calls).toHaveLength(2);
  });

  test("a second 429 is a mail that wasn't sent: two requests, one wait, and no third", async () => {
    const r = resend(
      inTurn(
        () => tooMany(),
        () => tooMany()
      )
    );
    const w = waiting();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
      sleep: w.sleep,
    });
    expect(await mailer.send(mail())).toBe(false);
    expect(r.calls).toHaveLength(2);
    expect(w.waits).toHaveLength(1);
    expect(errors).toEqual(["[mail-alert] not sent: rejected 429"]);
  });

  test("the second answer counts as any answer does", async () => {
    for (const [status, sent] of [
      [201, true],
      [422, false],
      [500, false],
    ] as const) {
      errors.length = 0;
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: resend(
          inTurn(
            () => tooMany(),
            () => json({ id: "an-id" }, status)
          )
        ).impl,
        sleep: waiting().sleep,
      });
      expect(await mailer.send(mail())).toBe(sent);
      expect(errors).toEqual(
        sent ? [] : [`[mail-alert] not sent: rejected ${status}`]
      );
    }
  });

  test("a second request that gets no answer is a mail that wasn't sent, and `send` doesn't throw", async () => {
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: resend(
        inTurn(
          () => tooMany(),
          () => {
            throw new TypeError(RESEND_SAYS);
          }
        )
      ).impl,
      sleep: waiting().sleep,
    });
    expect(await mailer.send(mail())).toBe(false);
    expect(errors).toEqual(["[mail-alert] not sent: unreachable"]);
  });

  test("both answers are let go unread", async () => {
    const first = unread(429);
    const second = unread(200);
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: resend(
        inTurn(
          () => first.response,
          () => second.response
        )
      ).impl,
      sleep: waiting().sleep,
    });
    expect(await mailer.send(mail())).toBe(true);
    expect([first.state.letGo, second.state.letGo]).toEqual([true, true]);
  });

  test("only a 429 is tried again", async () => {
    for (const status of [400, 422, 500, 503]) {
      const r = resend(() => json({ message: RESEND_SAYS }, status));
      const w = waiting();
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: r.impl,
        sleep: w.sleep,
      });
      expect(await mailer.send(mail())).toBe(false);
      expect(r.calls).toHaveLength(1);
      expect(w.waits).toEqual([]);
    }
  });
});

describe("the outbox", () => {
  test("without a key a mail goes into the outbox, as it is, and nowhere else", async () => {
    for (const from of ["", FROM]) {
      const r = resend();
      const box = outbox();
      const mailer = createMailer({
        apiKey: "",
        from,
        outbox: box,
        fetch: r.impl,
      });
      const first = mail();
      const second = invitationMail({
        to: TO,
        appUrl: "https://bench.example",
      });
      expect(await mailer.send(first)).toBe(true);
      expect(await mailer.send(second)).toBe(true);
      expect(box.mails).toEqual([first, second]);
      expect(r.calls).toHaveLength(0);
    }
    expect(errors).toEqual([]);
  });

  test("with a key and a sender a mail goes to Resend, and the outbox gets none", async () => {
    const r = resend();
    const box = outbox();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: box,
      fetch: r.impl,
    });
    expect(await mailer.send(mail())).toBe(true);
    expect(r.calls).toHaveLength(1);
    expect(box.mails).toEqual([]);
    // Nor when Resend refuses it: the outbox is not where a failed mail goes.
    const refusing = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: box,
      fetch: resend(() => json({}, 500)).impl,
    });
    expect(await refusing.send(mail())).toBe(false);
    expect(box.mails).toEqual([]);
    expect(errors).toEqual(["[mail-alert] not sent: rejected 500"]);
  });

  test("a key without a sender is a setting half made: nothing is sent or kept", async () => {
    const r = resend();
    const box = outbox();
    const mailer = createMailer({
      apiKey: KEY,
      from: "",
      outbox: box,
      fetch: r.impl,
    });
    expect(await mailer.send(mail())).toBe(false);
    expect(r.calls).toHaveLength(0);
    expect(box.mails).toEqual([]);
    expect(errors).toEqual(["[mail-alert] not sent: not_configured"]);
  });

  test("an outbox that fails doesn't make `send` throw", async () => {
    const r = resend();
    const mailer = createMailer({
      apiKey: "",
      from: "",
      outbox: {
        add(added) {
          throw new Error(`no room for the mail to ${added.to}`);
        },
      },
      fetch: r.impl,
    });
    expect(await mailer.send(mail())).toBe(false);
    expect(errors).toEqual(["[mail-alert] not sent: unreachable"]);
    // And the mail doesn't go to Resend instead.
    expect(r.calls).toHaveLength(0);
  });
});

describe("the key, the address and the code", () => {
  test("never appear in a log line, and `send` never throws", async () => {
    // Everything that could repeat them: what the network throws, and what
    // Resend answers.
    const leaks: Array<() => Response | Promise<Response>> = [
      () => {
        throw new TypeError(`fetch failed: Authorization: Bearer ${KEY}`);
      },
      () => Promise.reject(new Error(RESEND_SAYS)),
      () => {
        throw new DOMException(RESEND_SAYS, "TimeoutError");
      },
      () => {
        throw RESEND_SAYS;
      },
      () => json({ name: "validation_error", message: RESEND_SAYS }, 422),
      () => json({ message: RESEND_SAYS }, 401),
      () => new Response(`<html>${RESEND_SAYS}</html>`, { status: 502 }),
      () =>
        ({
          ok: false,
          status: RESEND_SAYS,
          statusText: RESEND_SAYS,
        }) as unknown as Response,
      // A success that repeats them: nothing of it is read.
      () => json({ id: "an-id", message: RESEND_SAYS }),
    ];
    const sent: boolean[] = [];
    for (const leak of leaks) {
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: resend(leak).impl,
      });
      sent.push(await mailer.send(mail()));
      sent.push(
        await mailer.send(
          invitationMail({ to: TO, appUrl: "https://bench.example" })
        )
      );
    }
    expect(sent).toEqual([
      ...Array(16).fill(false),
      // The last one answered with a success.
      true,
      true,
    ]);
    expect(errors).toHaveLength(16);
    const logged = errors.join("\n");
    for (const secret of [
      KEY,
      TO,
      CODE,
      "resend-says",
      mail().subject,
      "confirmation code",
      "invitation",
    ])
      expect(logged).not.toContain(secret);
  });

  test("a key that can't be a header value is not repeated either", async () => {
    // The real fetch refuses such a header and says why.
    const mailer = createMailer({
      apiKey: `${KEY}\nx-injected: 1`,
      from: FROM,
      outbox: null,
      fetch: (async (_url, init) => {
        new Headers(init?.headers);
        return taken();
      }) as typeof fetch,
    });
    expect(await mailer.send(mail())).toBe(false);
    expect(errors).toEqual(["[mail-alert] not sent: unreachable"]);
  });
});

describe("the mail with the code", () => {
  test("carries the six digits, and says they expire in 10 minutes", () => {
    const sent = confirmationCodeMail({ to: TO, code: CODE });
    expect(sent.to).toBe(TO);
    expect(sent.subject).toBe("Your Bench code: 482913");
    expect(sent.text).toBe(
      [
        "Your Bench confirmation code is 482913.",
        "",
        "Enter it on Bench to confirm your email address. It expires in 10 minutes.",
        "",
        "If you didn't ask for this code, you can ignore this email.",
      ].join("\n")
    );
    expect(sent.html).toStartWith("<!DOCTYPE html>\n<html>");
    expect(sent.html).toEndWith("</html>");
    // The code once, in its own line, and the same sentences as the text.
    expect(sent.html.split(CODE)).toHaveLength(2);
    expect(sent.html).toContain(">482913</p>");
    expect(sent.html).toContain(
      "Enter it on Bench to confirm your email address. It expires in 10 minutes."
    );
    expect(sent.html).toContain(
      "If you didn&#39;t ask for this code, you can ignore this email."
    );
    // It is addressed to nobody by name, and says nothing of the address.
    expect(sent.text).not.toContain(TO);
    expect(sent.html).not.toContain(TO);
  });

  test("another code, another mail", () => {
    const other = confirmationCodeMail({ to: TO, code: "007311" });
    expect(other.subject).toBe("Your Bench code: 007311");
    expect(other.text).toContain("code is 007311.");
    expect(other.html).toContain(">007311</p>");
    expect(other.html).not.toContain(CODE);
  });

  test("its HTML escapes the code, whatever it is", () => {
    const code = `<img src=x onerror="alert('1')">&amp;`;
    const sent = confirmationCodeMail({ to: TO, code });
    expect(sent.html).toContain(
      ">&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;amp;</p>"
    );
    expect(sent.html).not.toContain("<img");
    expect(sent.html).not.toContain('onerror="');
    // Plain text is plain text: nothing to escape there.
    expect(sent.text).toContain(`code is ${code}.`);
    expect(sent.subject).toBe(`Your Bench code: ${code}`);
  });
});

describe("the mail about an invitation", () => {
  const appUrl = "https://bench.example";

  test("says that someone is waiting, links to Bench and names nobody", () => {
    const sent = invitationMail({ to: TO, appUrl });
    expect(sent.to).toBe(TO);
    expect(sent.subject).toBe("You have a new invitation on Bench");
    expect(sent.text).toBe(
      [
        "Someone on Bench wants to connect with you.",
        "",
        "Sign in to see who it is and respond: https://bench.example",
      ].join("\n")
    );
    expect(sent.html).toStartWith("<!DOCTYPE html>\n<html>");
    expect(sent.html).toEndWith("</html>");
    expect(sent.html).toContain('<a href="https://bench.example" ');
    // One link, and no other address of any kind.
    expect(sent.html.split("href=")).toHaveLength(2);
    expect(sent.html.split("://")).toHaveLength(2);
    // Nobody is named: no handle, no token, and not the address itself.
    for (const part of [sent.subject, sent.text, sent.html]) {
      expect(part).not.toContain("@");
      expect(part).not.toMatch(/\bTT\b/);
    }
    // There is nothing to name anyone with: the same mail for everyone.
    const other = invitationMail({ to: "peter@member.example", appUrl });
    expect({ ...other, to: TO }).toEqual(sent);
  });

  test("links to whatever address it is given", () => {
    const sent = invitationMail({
      to: TO,
      appUrl: "http://localhost:3002/connections",
    });
    expect(sent.text).toEndWith("respond: http://localhost:3002/connections");
    expect(sent.html).toContain('<a href="http://localhost:3002/connections" ');
    expect(sent.html).not.toContain("bench.example");
  });

  test("its HTML escapes the address", () => {
    const hostile = `https://bench.example/?a=1&b=2"><script>alert('x')</script>`;
    const sent = invitationMail({ to: TO, appUrl: hostile });
    expect(sent.html).toContain(
      '<a href="https://bench.example/?a=1&amp;b=2&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;" '
    );
    expect(sent.html).not.toContain("<script>");
    expect(sent.html).not.toContain('2">');
    // The attribute is still the one link.
    expect(sent.html.split("href=")).toHaveLength(2);
    expect(sent.text).toEndWith(`respond: ${hostile}`);
  });
});

/** A text as the mails' HTML holds it: the one character their sentences have that HTML writes differently. */
const inHtml = (sentence: string) => sentence.replaceAll("'", "&#39;");
/** An address of Bench's that would break out of its attribute, and of the HTML, if it weren't escaped. */
const HOSTILE_URL = `https://bench.example/?a=1&b=2"><script>alert('x')</script>`;
const HOSTILE_URL_IN_HTML =
  "https://bench.example/?a=1&amp;b=2&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;";

describe("the mail that an account's email address was changed", () => {
  const appUrl = "https://bench.example";
  const CHANGED =
    "The email address of your Bench account was changed. This is the address it had before.";
  const NOT_YOU =
    "If that wasn't you, sign in to Bench and look at your settings";
  const WARNING =
    "Whoever changed it may also ask for a new passkey for your account. The new address gets no code for that for 7 days while you have your passkey, a new passkey works only 7 days after it was asked for, and your passkey stops it: on the Settings page, or on Bench's stop page when you are signed out.";
  const YOURSELF =
    "If you changed it yourself, there is nothing you need to do.";

  test("without an undo link: says that the address was changed, what to do if that wasn't its owner, warns about the passkey, and links to the Settings page", () => {
    const sent = emailChangedMail({ to: TO, appUrl, undo: null });
    expect(sent.to).toBe(TO);
    expect(sent.subject).toBe(
      "The email address of your Bench account was changed"
    );
    expect(sent.text).toBe(
      [
        CHANGED,
        "",
        `${NOT_YOU}: https://bench.example/settings`,
        "",
        WARNING,
        "",
        YOURSELF,
      ].join("\n")
    );
    expect(sent.html).toStartWith("<!DOCTYPE html>\n<html>");
    expect(sent.html).toEndWith("</html>");
    // The same sentences as the text, each once, and what to do a second
    // time, where an inbox shows it beside the subject.
    const times = (sentence: string) =>
      sent.html.split(inHtml(sentence)).length - 1;
    expect([
      times(CHANGED),
      times(`${NOT_YOU}.`),
      times(WARNING),
      times(YOURSELF),
    ]).toEqual([1, 2, 1, 1]);
    expect(sent.html).toContain(`opacity:0">${inHtml(NOT_YOU)}.</div>`);
    expect(sent.html).toContain(">Your email address was changed</h1>");
    // The link is a button, to the Settings page.
    expect(sent.html).toContain('<a href="https://bench.example/settings" ');
    expect(sent.html).toContain(">Open Settings</a>");
    // One link, and no other address of any kind.
    expect(sent.html.split("href=")).toHaveLength(2);
    expect(sent.html.split("://")).toHaveLength(2);
    expect(sent.text.split("://")).toHaveLength(2);
  });

  test("with an undo link (the verification round's R-H-08-V1): the button changes it back until its deadline, and says it signs every device out", () => {
    const until = new Date("2026-12-05T10:00:00Z");
    const url = "https://bench.example/email/undo#member.token";
    const sent = emailChangedMail({ to: TO, appUrl, undo: { url, until } });
    const back = `If that wasn't you, change it back until ${mailTime(until)}. That signs every device out of Bench`;
    expect(sent.text).toBe(
      [CHANGED, "", `${back}: ${url}`, "", WARNING, "", YOURSELF].join("\n")
    );
    expect(sent.html).toContain(`<a href="${url}" `);
    expect(sent.html).toContain(">Change it back</a>");
    expect(sent.html).toContain(`${inHtml(back)}.`);
    expect(sent.html).toContain(
      `opacity:0">${inHtml("If that wasn't you, change it back.")}</div>`
    );
    // One link: the undo's, never Settings' beside it.
    expect(sent.html.split("href=")).toHaveLength(2);
    expect(sent.text).not.toContain("/settings");
  });

  test("its warning: the new address gets no code for 7 days, a new passkey works only 7 days after it was asked for, and the passkey stops it, signed out too", () => {
    const sent = emailChangedMail({ to: TO, appUrl, undo: null });
    for (const part of [sent.text, sent.html]) {
      expect(part).toContain("may also ask for a new passkey");
      expect(part).toContain(
        "The new address gets no code for that for 7 days"
      );
      expect(part).toContain("7 days after it was asked for");
      // Never "in 7 days": a mail can arrive late.
      expect(part).not.toMatch(/\bin 7 days\b/);
      expect(part).toContain("your passkey stops it");
      expect(part).toContain("stop page when you are signed out");
    }
  });

  test("names neither the new address nor the member: it is the same mail for everyone", () => {
    const sent = emailChangedMail({ to: TO, appUrl, undo: null });
    // There is nothing to name anyone or any address with.
    expect(Object.keys(sent).sort()).toEqual(["html", "subject", "text", "to"]);
    const other = emailChangedMail({
      to: "peter@member.example",
      appUrl,
      undo: null,
    });
    expect({ ...other, to: TO }).toEqual(sent);
    // Whatever else an input holds stays out of the mail.
    const more = emailChangedMail({
      to: TO,
      appUrl,
      undo: null,
      newEmail: "lena@new.example",
      name: "Lena K.",
      benchHandle: "lena.k",
    } as { to: string; appUrl: string; undo: null });
    expect(more).toEqual(sent);
    // No address of anyone's, not even the one it goes to, and no token.
    for (const part of [sent.subject, sent.text, sent.html]) {
      expect(part).not.toContain("@");
      expect(part).not.toMatch(/\bTT\b/);
    }
  });

  test("links to the Settings page of whatever address it is given, with or without its last slash", () => {
    for (const given of ["http://localhost:3002", "http://localhost:3002/"]) {
      const sent = emailChangedMail({ to: TO, appUrl: given, undo: null });
      expect(sent.text).toContain(
        "look at your settings: http://localhost:3002/settings\n"
      );
      expect(sent.html).toContain('<a href="http://localhost:3002/settings" ');
      expect(sent.html).not.toContain("bench.example");
    }
  });

  test("its HTML escapes the address", () => {
    const sent = emailChangedMail({ to: TO, appUrl: HOSTILE_URL, undo: null });
    expect(sent.html).toContain(`<a href="${HOSTILE_URL_IN_HTML}/settings" `);
    expect(sent.html).not.toContain("<script>");
    expect(sent.html).not.toContain('2">');
    // The attribute is still the one link.
    expect(sent.html.split("href=")).toHaveLength(2);
    // Plain text is plain text: nothing to escape there.
    expect(sent.text).toContain(
      `look at your settings: ${HOSTILE_URL}/settings\n`
    );
  });
});

describe("the mail that a replacement of the passkey for pulls was started", () => {
  const appUrl = "https://bench.example";
  const STARTED =
    "A replacement of the passkey that approves your pulls was started on Bench. It takes effect 7 days after it was started. Until then, the passkey that approves your pulls now keeps working.";
  const STOP_IT =
    "If you didn't start it, sign in to Bench and stop it on the Settings page with that passkey";
  const YOURSELF =
    "If you started the replacement yourself, there is nothing you need to do.";

  test("says that it was started, when it takes effect, that every passkey still works until then, how to stop it, and that whoever started it has nothing to do", () => {
    const sent = passkeyReplacementMail({ to: TO, appUrl });
    expect(sent.to).toBe(TO);
    expect(sent.subject).toBe(
      "A replacement of your Bench passkey for pulls was started"
    );
    expect(sent.text).toBe(
      [
        STARTED,
        "",
        `${STOP_IT}: https://bench.example/settings`,
        "",
        YOURSELF,
      ].join("\n")
    );
    expect(sent.html).toStartWith("<!DOCTYPE html>\n<html>");
    expect(sent.html).toEndWith("</html>");
    // The same sentences as the text, each once.
    const times = (sentence: string) =>
      sent.html.split(inHtml(sentence)).length - 1;
    expect([times(STARTED), times(`${STOP_IT}.`), times(YOURSELF)]).toEqual([
      1, 1, 1,
    ]);
    // What an inbox shows beside the subject says the same, shorter.
    expect(sent.html).toContain(
      'opacity:0">It takes effect 7 days after it was started. If you didn&#39;t start it, sign in to Bench and stop it with the passkey that approves your pulls.</div>'
    );
    expect(sent.html).toContain(
      ">A replacement of your passkey for pulls was started</h1>"
    );
    // The link is a button, to the Settings page.
    expect(sent.html).toContain('<a href="https://bench.example/settings" ');
    expect(sent.html).toContain(">Open Settings</a>");
    // One link, and no other address of any kind.
    expect(sent.html.split("href=")).toHaveLength(2);
    expect(sent.html.split("://")).toHaveLength(2);
    expect(sent.text.split("://")).toHaveLength(2);
  });

  test("stopping it takes being signed in: the mail never says that a passkey can cancel it by itself", () => {
    const sent = passkeyReplacementMail({ to: TO, appUrl });
    for (const part of [sent.text, sent.html]) {
      expect(part).toContain("sign in to Bench and stop it");
      expect(part).not.toContain("can cancel");
    }
  });

  test("its 7 days are the program's, counted from the start and not from the mail", () => {
    expect(RECOVERY_DELAY).toBe(7 * 24 * 60 * 60);
    const sent = passkeyReplacementMail({ to: TO, appUrl });
    for (const part of [sent.text, sent.html]) {
      expect(part).toContain("7 days after it was started");
      // Never "in 7 days": a mail can arrive late.
      expect(part).not.toMatch(/\bin 7 days\b/);
    }
  });

  test("names nobody, and holds no key and no wallet: it is the same mail for everyone", () => {
    const sent = passkeyReplacementMail({ to: TO, appUrl });
    // Its kind is its own lane's and daily cap's (mail-kinds.ts; N-06).
    expect(Object.keys(sent).sort()).toEqual([
      "html",
      "kind",
      "subject",
      "text",
      "to",
    ]);
    expect(sent.kind).toBe("replacement");
    const other = passkeyReplacementMail({
      to: "peter@member.example",
      appUrl,
    });
    expect({ ...other, to: TO }).toEqual(sent);
    // Whatever else an input holds stays out of the mail.
    const more = passkeyReplacementMail({
      to: TO,
      appUrl,
      wallet: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      passkey:
        "03a34b99f22c790c4e36b2b3c2c35a36db06226e41c692fc82b8b56ac1c540c5bd",
      name: "Lena K.",
    } as { to: string; appUrl: string });
    expect(more).toEqual(sent);
    for (const part of [sent.subject, sent.text, sent.html]) {
      expect(part).not.toContain("@");
      expect(part).not.toMatch(/\bTT\b/);
      // Nothing that could be a wallet's address or a key: no long run of
      // base58 or hex.
      expect(part).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,}/);
      expect(part).not.toMatch(/[0-9a-fA-F]{32,}/);
    }
  });

  test("links to the Settings page of whatever address it is given, with or without its last slash", () => {
    for (const given of ["http://localhost:3002", "http://localhost:3002/"]) {
      const sent = passkeyReplacementMail({ to: TO, appUrl: given });
      expect(sent.text).toContain(
        "with that passkey: http://localhost:3002/settings\n"
      );
      expect(sent.html).toContain('<a href="http://localhost:3002/settings" ');
      expect(sent.html).not.toContain("bench.example");
    }
  });

  test("its HTML escapes the address", () => {
    const sent = passkeyReplacementMail({ to: TO, appUrl: HOSTILE_URL });
    expect(sent.html).toContain(`<a href="${HOSTILE_URL_IN_HTML}/settings" `);
    expect(sent.html).not.toContain("<script>");
    expect(sent.html).not.toContain('2">');
    // The attribute is still the one link.
    expect(sent.html.split("href=")).toHaveLength(2);
    // Plain text is plain text: nothing to escape there.
    expect(sent.text).toContain(`with that passkey: ${HOSTILE_URL}/settings\n`);
  });
});

describe("the two notices, sent", () => {
  test("go out like any other mail: their four fields, and a failure is logged without them", async () => {
    const notices = [
      emailChangedMail({ to: TO, appUrl: "https://bench.example", undo: null }),
      passkeyReplacementMail({ to: TO, appUrl: "https://bench.example" }),
    ];
    const r = resend();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    for (const notice of notices) expect(await mailer.send(notice)).toBe(true);
    expect(r.calls.map((call) => JSON.parse(String(call.init.body)))).toEqual(
      notices.map((notice) => ({
        from: FROM,
        to: [TO],
        subject: notice.subject,
        text: notice.text,
        html: notice.html,
      }))
    );
    expect(errors).toEqual([]);

    const refusing = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: resend(() => json({ message: RESEND_SAYS }, 422)).impl,
    });
    for (const notice of notices)
      expect(await refusing.send(notice)).toBe(false);
    expect(errors).toEqual([
      "[mail-alert] not sent: rejected 422",
      "[mail-alert] not sent: rejected 422",
    ]);
    for (const line of errors)
      for (const notice of notices) expect(line).not.toContain(notice.subject);
  });
});

// ---------------------------------------------------------------- many mails at once

describe("sending many at once, through Resend's batch endpoint", () => {
  /** `count` mails to addresses of their own: `m0@member.example`, … */
  const many = (count: number): Mail[] =>
    Array.from({ length: count }, (_, n) =>
      closingSoonMail({
        to: `m${n}@member.example`,
        appUrl: "https://bench.example",
      })
    );
  const bodyOf = (call: Call) =>
    JSON.parse(call.init.body as string) as Array<Record<string, unknown>>;
  /** A wait that takes no time. */
  const noWait = async () => {};

  test("one POST to the batch endpoint, each mail its own entry to its own address, the key in its header, ten seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const r = resend(() =>
        json({ data: [{ id: "a" }, { id: "b" }, { id: "c" }] })
      );
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: r.impl,
      });
      const mails = many(3);
      expect(await mailer.sendEach(mails)).toBe(3);
      expect(r.calls).toHaveLength(1);
      const [{ url, init }] = r.calls;
      expect(url).toBe("https://api.resend.com/emails/batch");
      expect(url).toBe(RESEND_BATCH_URL);
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({
        Authorization: `Bearer ${KEY}`,
        "Content-Type": "application/json",
      });
      expect(init.body).toBe(
        JSON.stringify(
          mails.map((sent) => ({
            from: FROM,
            to: [sent.to],
            subject: sent.subject,
            text: sent.text,
            html: sent.html,
          }))
        )
      );
      // One address to each entry: nobody sees who else got it.
      for (const entry of bodyOf(r.calls[0])) expect(entry.to).toHaveLength(1);
      expect(init.redirect).toBe("error");
      expect(MAIL_BATCH_TIMEOUT_MS).toBe(10_000);
      expect(timeout.mock.calls).toEqual([[10_000]]);
      expect(Object.keys(init).sort()).toEqual([
        "body",
        "headers",
        "method",
        "redirect",
        "signal",
      ]);
      expect(url).not.toContain(KEY);
      expect(init.body).not.toContain(KEY);
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("100 to a request at the most, one request after the other, in order", async () => {
    expect(MAIL_BATCH_SIZE).toBe(100);
    let inFlight = 0;
    let most = 0;
    const r = resend(async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return taken();
    });
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    const mails = many(250);
    expect(await mailer.sendEach(mails)).toBe(250);
    expect(r.calls.map((call) => bodyOf(call).length)).toEqual([100, 100, 50]);
    expect(most).toBe(1);
    const sentTo = r.calls.flatMap((call) =>
      bodyOf(call).map((entry) => (entry.to as string[])[0])
    );
    expect(sentTo).toEqual(mails.map((sent) => sent.to));
    expect(errors).toEqual([]);
  });

  test("only a mail's four fields go into its entry, whatever else the object holds", async () => {
    const r = resend();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    const more = { ...many(1)[0], memberId: "a-member", wallet: "a-wallet" };
    expect(await mailer.sendEach([more])).toBe(1);
    expect(Object.keys(bodyOf(r.calls[0])[0]).sort()).toEqual([
      "from",
      "html",
      "subject",
      "text",
      "to",
    ]);
  });

  test("a batch Resend refuses counts none of its mails, and the others still go: one fixed line with its size", async () => {
    let call = 0;
    const r = resend(() =>
      ++call === 2 ? json({ message: RESEND_SAYS }, 500) : taken()
    );
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    expect(await mailer.sendEach(many(250))).toBe(150);
    expect(r.calls).toHaveLength(3);
    expect(errors).toEqual([
      "[mail-alert] batch of 100 not sent: rejected 500",
    ]);
  });

  test("a batch refused as invalid goes one mail at a time: an address Resend won't take costs only its own mail", async () => {
    for (const status of [400, 422]) {
      errors = [];
      const r = resend((call) => {
        if (call.url === RESEND_BATCH_URL)
          return json({ message: RESEND_SAYS }, status);
        // One by one: the second address is the one Resend won't take.
        const to = (JSON.parse(call.init.body as string) as { to: string[] })
          .to[0];
        return to === "m1@member.example"
          ? json({ message: RESEND_SAYS }, 422)
          : taken();
      });
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: r.impl,
      });
      expect(await mailer.sendEach(many(3))).toBe(2);
      expect(r.calls.map((call) => call.url)).toEqual([
        RESEND_BATCH_URL,
        RESEND_EMAILS_URL,
        RESEND_EMAILS_URL,
        RESEND_EMAILS_URL,
      ]);
      // Each its own mail, in order, as the batch had them.
      expect(
        r.calls
          .slice(1)
          .map(
            (call) =>
              (JSON.parse(call.init.body as string) as { to: string[] }).to
          )
      ).toEqual([
        ["m0@member.example"],
        ["m1@member.example"],
        ["m2@member.example"],
      ]);
      expect(errors).toEqual([
        `[mail-alert] batch of 3 not sent: rejected ${status}`,
        "[mail-alert] not sent: rejected 422",
      ]);
    }
  });

  test("a batch refused for any other reason isn't sent one at a time: the key, the sender or Resend itself would refuse those too", async () => {
    for (const status of [401, 403, 500, 503]) {
      errors = [];
      const r = resend(() => json({ message: RESEND_SAYS }, status));
      const mailer = createMailer({
        apiKey: KEY,
        from: FROM,
        outbox: null,
        fetch: r.impl,
      });
      expect(await mailer.sendEach(many(3))).toBe(0);
      expect(r.calls).toHaveLength(1);
      expect(errors).toEqual([
        `[mail-alert] batch of 3 not sent: rejected ${status}`,
      ]);
    }
  });

  test("after a 429 a batch is sent once more, after the wait; a second 429 is a batch not sent", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const tooMany = () =>
      new Response("{}", { status: 429, headers: { "retry-after": "1" } });
    let answers = [tooMany, taken];
    let r = resend(() => answers.shift()!());
    let mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
      sleep,
    });
    expect(await mailer.sendEach(many(2))).toBe(2);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1].init.body).toBe(r.calls[0].init.body);
    expect(waits).toEqual([1_000]);
    expect(errors).toEqual([]);

    answers = [tooMany, tooMany];
    r = resend(() => answers.shift()!());
    mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
      sleep,
    });
    expect(await mailer.sendEach(many(2))).toBe(0);
    expect(r.calls).toHaveLength(2);
    expect(errors).toEqual(["[mail-alert] batch of 2 not sent: rejected 429"]);
  });

  test("no answer in time, or none at all: the batch isn't sent, the rest go on, and nothing throws", async () => {
    let call = 0;
    const impl = ((url: string | URL | Request, init?: RequestInit) => {
      call += 1;
      if (call === 1) return silent(url, init);
      if (call === 2)
        return Promise.reject(new TypeError(`fetch failed for ${TO}`));
      return Promise.resolve(taken());
    }) as typeof fetch;
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: impl,
      batchTimeoutMs: 20,
      sleep: noWait,
    });
    expect(await mailer.sendEach(many(201))).toBe(1);
    expect(errors).toEqual([
      "[mail-alert] batch of 100 not sent: timeout",
      "[mail-alert] batch of 100 not sent: unreachable",
    ]);
  });

  test("nothing to send: nobody is asked", async () => {
    const r = resend();
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    expect(await mailer.sendEach([])).toBe(0);
    expect(r.calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("without a key every mail goes into the outbox, as it is, and nowhere else", async () => {
    const r = resend();
    const kept = outbox();
    const mailer = createMailer({
      apiKey: "",
      from: FROM,
      outbox: kept,
      fetch: r.impl,
    });
    const mails = many(3);
    expect(await mailer.sendEach(mails)).toBe(3);
    expect(kept.mails).toEqual(mails);
    expect(r.calls).toEqual([]);
  });

  test("no key and no outbox, or a key without a sender: none sent, one line, nobody asked", async () => {
    for (const settings of [
      { apiKey: "", from: FROM },
      { apiKey: KEY, from: "" },
    ]) {
      errors = [];
      const r = resend();
      const mailer = createMailer({ ...settings, outbox: null, fetch: r.impl });
      expect(await mailer.sendEach(many(2))).toBe(0);
      expect(r.calls).toEqual([]);
      expect(errors).toEqual(["[mail-alert] not sent: not_configured"]);
    }
  });

  test("an outbox that fails: what it kept counts, one line, and nothing throws", async () => {
    const mails: Mail[] = [];
    const failing = {
      add(added: Mail) {
        if (mails.length === 2) throw new Error(`outbox full of ${TO}`);
        mails.push(added);
      },
    };
    const mailer = createMailer({ apiKey: "", from: FROM, outbox: failing });
    expect(await mailer.sendEach(many(5))).toBe(2);
    expect(errors).toEqual(["[mail-alert] not sent: unreachable"]);
  });

  test("the key and the addresses never appear in a log line", async () => {
    const r = resend(() =>
      json({ message: `${RESEND_SAYS} m0@member.example` }, 500)
    );
    const mailer = createMailer({
      apiKey: KEY,
      from: FROM,
      outbox: null,
      fetch: r.impl,
    });
    expect(await mailer.sendEach(many(2))).toBe(0);
    for (const line of errors) expect(line).not.toContain("member.example");
  });
});

// ---------------------------------------------------------------- the mail of "closing soon"

describe("the mail that a connection is closing their trusted sale soon", () => {
  const appUrl = "https://bench.example";

  test("says that a connection is closing soon, how to see who, links to Bench, and names nobody", () => {
    const sent = closingSoonMail({ to: TO, appUrl });
    expect(sent.to).toBe(TO);
    expect(sent.subject).toBe(
      "A connection is closing their Trusted Sale soon"
    );
    expect(sent.text).toBe(
      [
        "A connection of yours on Bench is closing their Trusted Sale soon.",
        "",
        "Sign in to see who: for the next 3 days, their picture has a green circle in your Connections.",
        "",
        "Open Connections: https://bench.example",
        "",
        "You get this email because you are connected with them on Bench.",
      ].join("\n")
    );
    expect(sent.html).toStartWith("<!DOCTYPE html>\n<html>");
    expect(sent.html).toEndWith("</html>");
    expect(sent.html).toContain("Sign in to Bench to see who.");
    expect(sent.html).toContain("A Trusted Sale is closing soon");
    expect(sent.html).toContain('<a href="https://bench.example" ');
    // One link, and no other address of any kind.
    expect(sent.html.split("href=")).toHaveLength(2);
    expect(sent.html.split("://")).toHaveLength(2);
    // Nobody is named: no handle, no token, and not the address itself.
    for (const part of [sent.subject, sent.text, sent.html]) {
      expect(part).not.toContain("@");
      expect(part).not.toMatch(/\bTT\b/);
    }
    // There is nothing to name anyone with: the same mail for everyone.
    const other = closingSoonMail({ to: "peter@member.example", appUrl });
    expect({ ...other, to: TO }).toEqual(sent);
  });

  test("links to whatever address it is given, and its HTML escapes it", () => {
    const local = closingSoonMail({ to: TO, appUrl: "http://localhost:3002" });
    expect(local.text).toContain("Open Connections: http://localhost:3002\n");
    expect(local.html).toContain('<a href="http://localhost:3002" ');
    expect(local.html).not.toContain("bench.example");

    const hostile = closingSoonMail({ to: TO, appUrl: HOSTILE_URL });
    expect(hostile.html).toContain(`<a href="${HOSTILE_URL_IN_HTML}" `);
    expect(hostile.html).not.toContain("<script>");
    expect(hostile.html.split("href=")).toHaveLength(2);
  });
});
