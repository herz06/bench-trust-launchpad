import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  ALERT_GATHER_MS,
  ALERT_LINE_LENGTH,
  ALERT_LINES_KEPT,
  ALERT_LINES_PER_MAIL,
  ALERT_MAILS_PER_HOUR,
  ALERT_MARKERS,
  ALERT_REPEAT_MS,
  ALERT_RETRIES,
  ALERT_RETRY_MS,
  createAlertSender,
  installConsoleAlerts,
  isAlertLine,
  mailedLine,
  type AlertSender,
} from "./alerts";
import type { Mail } from "./mailer";

const MEMBER = "1a2b3c4d-1111-4222-8333-444455556666";
const SUB_ORGANIZATION = "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff";
const TO = ["first@example.com", "second@example.com"];
/** 2026-12-01 08:00:00 UTC. */
const START = Date.UTC(2026, 11, 1, 8, 0, 0);
const HOUR = 60 * 60_000;

/** A sender on a clock and timers the test moves, and a mailbox it reads. */
function setUp(options: { to?: string[]; taken?: () => boolean } = {}) {
  const state = { time: START };
  const mails: Mail[] = [];
  const timers: { at: number; run: () => void; gone: boolean }[] = [];
  const whileSending: boolean[] = [];
  const sender: AlertSender = createAlertSender({
    mailer: {
      async send(mail) {
        whileSending.push(sender.sending());
        const taken = options.taken?.() ?? true;
        if (taken) mails.push(mail);
        return taken;
      },
    },
    to: options.to ?? TO,
    source: "web, mainnet",
    now: () => state.time,
    timer(run, ms) {
      const timer = { at: state.time + ms, run, gone: false };
      timers.push(timer);
      return () => {
        timer.gone = true;
      };
    },
  });
  /** Moves the clock on by `ms`, running the timers that come due, in order, and waiting for what they start. */
  async function pass(ms: number) {
    const until = state.time + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.gone && timer.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.gone = true;
      state.time = Math.max(state.time, due.at);
      due.run();
      // What the timer started is under way: let it finish.
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    }
    state.time = until;
  }
  const armed = () => timers.filter((timer) => !timer.gone).length;
  return { state, mails, sender, pass, armed, whileSending };
}

describe("which lines are alerts", () => {
  test("a line with one of the four markers, anywhere in it; nothing else", () => {
    expect([...ALERT_MARKERS]).toEqual([
      "[alert]",
      "[turnkey-alert]",
      "[payer-alert]",
      "[mail-alert]",
    ]);
    for (const line of [
      "[alert] the day's spending can't be read: nothing is sent",
      "[settle-sales] [alert] reveals that didn't land hold the fill of 2 sales",
      "[turnkey-alert] rate limited: getUsers (server, sign-in)",
      "[payer-alert] the day's total is reached: deposit",
      "[mail-alert] not sent: rejected 422",
      "[mail-alert] [closing-soon] 3 of 40 mails not sent",
    ])
      expect([line, isAlertLine(line)]).toEqual([line, true]);
    for (const line of [
      "",
      "[settle-sales] stopped: Error: duplicate key value (member@example.com)",
      "[alerts] 2 alert lines couldn't be mailed",
      "[open-tokens] check failed: member 1a2b: turnkey-mismatch",
      "alert: something",
      "[ALERT] shouted",
      "[alert",
      "[ alert ]",
    ])
      expect([line, isAlertLine(line)]).toEqual([line, false]);
  });

  test("in a mail a line's ids keep their first eight characters, it is one line, and it has an end", () => {
    expect(
      mailedLine(
        `  [turnkey-alert] over the signing quota: signTransaction (browser); member ${MEMBER}, sub-organization ${SUB_ORGANIZATION}\n`
      )
    ).toBe(
      "[turnkey-alert] over the signing quota: signTransaction (browser); member 1a2b3c4d…, sub-organization 9f8e7d6c…"
    );
    expect(mailedLine("[alert] one\r\n\ttwo\u0000three")).toBe(
      "[alert] one two three"
    );
    const long = mailedLine(`[alert] ${"x".repeat(2_000)}`);
    expect(long).toHaveLength(ALERT_LINE_LENGTH);
    expect(long.endsWith("…")).toBe(true);
    // An id in capitals is an id too; something shorter isn't touched.
    expect(mailedLine(`[alert] ${MEMBER.toUpperCase()} 1a2b3c4d-1111`)).toBe(
      "[alert] 1A2B3C4D… 1a2b3c4d-1111"
    );
  });
});

describe("the alerts' numbers, as the docs say them", () => {
  test("ten seconds a mail, six hours a repeat, twelve mails an hour, fifty lines a mail, three tries a minute apart", () => {
    expect([
      ALERT_GATHER_MS,
      ALERT_REPEAT_MS,
      ALERT_MAILS_PER_HOUR,
      ALERT_LINES_PER_MAIL,
      ALERT_LINE_LENGTH,
      ALERT_LINES_KEPT,
      ALERT_RETRY_MS,
      ALERT_RETRIES,
    ]).toEqual([10_000, 6 * HOUR, 12, 50, 400, 500, 60_000, 3]);
  });
});

describe("the alert sender", () => {
  test("the marked lines of ten seconds go out as one mail to every address, in their order; unmarked lines never", async () => {
    const { sender, mails, pass, armed } = setUp();
    sender.note("[settle-sales] stopped: Error: secret text");
    expect(armed()).toBe(0);
    sender.note("[alert] the first");
    sender.note("plain line");
    await pass(ALERT_GATHER_MS - 1);
    expect(mails).toEqual([]);
    sender.note(`[turnkey-alert] the second; member ${MEMBER}`);
    await pass(1);
    expect(mails.map((mail) => mail.to)).toEqual(TO);
    const [mail] = mails;
    expect(mail.subject).toBe(
      "Bench alert (web, mainnet): [alert] the first (+1 more)"
    );
    expect(mail.text).toBe(
      [
        "Bench alert from web, mainnet, 2026-12-01 08:00 UTC.",
        "",
        "[alert] the first",
        "[turnkey-alert] the second; member 1a2b3c4d…",
        "",
        "Ids are shortened here: the log has them in full. The same line is mailed again after six hours at the earliest.",
        "",
      ].join("\n")
    );
    // Nothing of an unmarked line, and no id in full, in any part of it.
    for (const part of [mail.subject, mail.text, mail.html]) {
      expect(part).not.toContain("secret text");
      expect(part).not.toContain("plain line");
      expect(part).not.toContain(MEMBER);
    }
    expect(mails[1]).toEqual({ ...mail, to: TO[1] });
    expect(armed()).toBe(0);
  });

  test("a line that comes again while it waits is listed once, with how often it came", async () => {
    const { sender, mails, pass } = setUp({ to: ["one@example.com"] });
    for (let i = 0; i < 3; i++)
      sender.note("[payer-alert] the day's total is reached: deposit");
    sender.note("[alert] another");
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(
      "[payer-alert] the day's total is reached: deposit  (3 times since 2026-12-01 08:00 UTC)\n[alert] another\n"
    );
    expect(mails[0].subject).toBe(
      "Bench alert (web, mainnet): [payer-alert] the day's total is reached: deposit (+1 more)"
    );
  });

  test("the same line is mailed again after six hours at the earliest, with how often it came since; a line that differs goes out at once", async () => {
    const { sender, mails, pass, armed } = setUp({ to: ["one@example.com"] });
    const line = "[alert] 1 closed sale needs more than bench_payer holds";
    sender.note(line);
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(1);
    // Every minute for the rest of the six hours: nothing, and nothing armed.
    for (let minute = 1; minute < 360; minute++) {
      await pass(60_000);
      sender.note(line);
      expect(armed()).toBe(0);
    }
    expect(mails).toHaveLength(1);
    // A line that says something else, if only another count, isn't the same line.
    sender.note("[alert] 2 closed sales need more than bench_payer holds");
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(2);
    expect(mails[1].text).toContain("[alert] 2 closed sales need more");
    expect(mails[1].text).not.toContain("1 closed sale");
    // Six hours after its mail the first line is due again.
    await pass(60_000);
    sender.note(line);
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(3);
    expect(mails[2].text).toContain(
      `${line}  (360 times since 2026-12-01 08:00 UTC)`
    );
    expect(ALERT_REPEAT_MS).toBe(6 * HOUR);
  });

  test("six hours to the millisecond: a millisecond before, the line is still held back; at six hours it is due", async () => {
    const { sender, mails, pass, armed, state } = setUp({
      to: ["one@example.com"],
    });
    sender.note("[alert] on the hour");
    await pass(ALERT_GATHER_MS);
    const mailedAt = state.time;
    expect(mails).toHaveLength(1);
    await pass(ALERT_REPEAT_MS - 1);
    expect(state.time).toBe(mailedAt + ALERT_REPEAT_MS - 1);
    sender.note("[alert] on the hour");
    expect(armed()).toBe(0);
    await pass(1);
    sender.note("[alert] on the hour");
    expect(armed()).toBe(1);
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(2);
    expect(mails[1].text).toContain(
      "[alert] on the hour  (2 times since 2026-12-01 08:00 UTC)"
    );
  });

  test("twelve mails an hour at the most: what comes then waits for the hour's oldest mail to leave it, and goes out as one", async () => {
    const { sender, mails, pass, state } = setUp({ to: ["one@example.com"] });
    for (let i = 0; i < ALERT_MAILS_PER_HOUR; i++) {
      sender.note(`[alert] line ${i}`);
      await pass(ALERT_GATHER_MS);
      await pass(60_000);
    }
    expect(mails).toHaveLength(12);
    const firstAt = START + ALERT_GATHER_MS;
    sender.note("[alert] the thirteenth");
    await pass(ALERT_GATHER_MS);
    sender.note("[alert] the fourteenth");
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(12);
    // Until the first mail is an hour old, to the millisecond.
    await pass(firstAt + HOUR - state.time - 1);
    expect(mails).toHaveLength(12);
    await pass(1);
    expect(mails).toHaveLength(13);
    expect(mails[12].text).toContain(
      "[alert] the thirteenth\n[alert] the fourteenth\n"
    );
  });

  test("a mail lists fifty lines and says how many it leaves out; every one of them counts as mailed", async () => {
    const { sender, mails, pass } = setUp({ to: ["one@example.com"] });
    for (let i = 0; i < ALERT_LINES_PER_MAIL + 10; i++)
      sender.note(`[turnkey-alert] rate limited; member number ${i}`);
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(1);
    const listed = mails[0].text
      .split("\n")
      .filter((line) => line.startsWith("[turnkey-alert]"));
    expect(listed).toHaveLength(50);
    expect(mails[0].text).toContain(
      "… and 10 more lines that this mail leaves out."
    );
    expect(mails[0].subject.endsWith("(+59 more)")).toBe(true);
    // One that was left out comes again: not mailed anew within the six hours.
    sender.note("[turnkey-alert] rate limited; member number 55");
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(1);
  });

  test("more distinct lines than are kept: the rest is counted, not held", async () => {
    const { sender, mails, pass } = setUp({ to: ["one@example.com"] });
    for (let i = 0; i < ALERT_LINES_KEPT + 7; i++)
      sender.note(`[alert] flood ${i}`);
    await pass(ALERT_GATHER_MS);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(
      `… and ${ALERT_LINES_KEPT - ALERT_LINES_PER_MAIL + 7} more lines that this mail leaves out.`
    );
  });

  test("a mail nobody took: the lines wait and are tried again a minute later, three times, and then dropped with one plain line", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      let taken = false;
      const { sender, mails, pass, armed } = setUp({ taken: () => taken });
      sender.note("[alert] held");
      await pass(ALERT_GATHER_MS);
      expect(mails).toEqual([]);
      // Meanwhile it comes again, and another line with it.
      sender.note("[alert] held");
      sender.note("[alert] a second");
      for (let attempt = 1; attempt <= ALERT_RETRIES; attempt++) {
        expect(armed()).toBe(1);
        await pass(ALERT_RETRY_MS);
        expect(mails).toEqual([]);
      }
      expect(armed()).toBe(0);
      expect(errors.mock.calls).toEqual([
        ["[alerts] 2 alert lines couldn't be mailed"],
      ]);
      // That line carries no marker: it can't come round again as an alert.
      expect(isAlertLine(String(errors.mock.calls[0][0]))).toBe(false);
      // Dropped means not mailed: the line goes out the next time it comes.
      taken = true;
      sender.note("[alert] held");
      await pass(ALERT_GATHER_MS);
      expect(mails.map((mail) => mail.to)).toEqual(TO);
      expect(mails[0].text).toContain("[alert] held\n");
    } finally {
      errors.mockRestore();
    }
  });

  test("a mail one address took is sent: nothing is tried again", async () => {
    let calls = 0;
    const { sender, mails, pass, armed } = setUp({
      taken: () => calls++ % 2 === 1,
    });
    sender.note("[alert] half");
    await pass(ALERT_GATHER_MS);
    expect(mails.map((mail) => mail.to)).toEqual([TO[1]]);
    expect(armed()).toBe(0);
    await pass(ALERT_RETRY_MS * 5);
    expect(mails).toHaveLength(1);
  });

  test("a mail that failed and then goes out on a later try carries everything that came meanwhile", async () => {
    let taken = false;
    const { sender, mails, pass } = setUp({
      to: ["one@example.com"],
      taken: () => taken,
    });
    sender.note("[alert] held");
    await pass(ALERT_GATHER_MS);
    sender.note("[alert] held");
    taken = true;
    await pass(ALERT_RETRY_MS);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(
      "[alert] held  (2 times since 2026-12-01 08:00 UTC)"
    );
  });

  test("flush mails what waits at once, whatever the hour's count says, and waits for it", async () => {
    const { sender, mails, pass, armed } = setUp({ to: ["one@example.com"] });
    for (let i = 0; i < ALERT_MAILS_PER_HOUR; i++) {
      sender.note(`[alert] line ${i}`);
      await pass(ALERT_GATHER_MS);
    }
    sender.note("[alert] the last before the process ends");
    await sender.flush();
    expect(mails).toHaveLength(13);
    expect(armed()).toBe(0);
    // Nothing waiting: nothing sent.
    await sender.flush();
    expect(mails).toHaveLength(13);
  });

  test("tell: a mail of the process's own to every address, at once and outside the alerts' rules", async () => {
    const { sender, mails, armed, whileSending } = setUp();
    // The hour's alerts are used up: a told mail goes out all the same.
    for (let i = 0; i < ALERT_MAILS_PER_HOUR; i++) {
      sender.note(`[alert] line ${i}`);
      await sender.flush();
    }
    mails.length = 0;
    expect(
      await sender.tell("Bench jobs (jobs, mainnet): still running", [
        "first line",
        "second <line>",
      ])
    ).toBe(true);
    expect(mails).toEqual([
      {
        to: TO[0],
        subject: "Bench jobs (jobs, mainnet): still running",
        text: "first line\nsecond <line>\n",
        html: '<pre style="white-space:pre-wrap">first line\nsecond &lt;line&gt;</pre>',
      },
      {
        to: TO[1],
        subject: "Bench jobs (jobs, mainnet): still running",
        text: "first line\nsecond <line>\n",
        html: '<pre style="white-space:pre-wrap">first line\nsecond &lt;line&gt;</pre>',
      },
    ]);
    expect(armed()).toBe(0);
    // Sent in the sender's own scope, like an alert: its failure isn't mailed.
    expect(whileSending.every(Boolean)).toBe(true);
    const nobody = setUp({ taken: () => false });
    expect(await nobody.sender.tell("subject", ["line"])).toBe(false);
  });

  test("without an address nothing is gathered", async () => {
    const { sender, mails, pass, armed } = setUp({ to: [] });
    sender.note("[alert] to nobody");
    expect(armed()).toBe(0);
    await pass(ALERT_GATHER_MS);
    await sender.flush();
    expect(mails).toEqual([]);
  });

  test("nothing it is handed makes it throw, and a mailer that throws doesn't either", async () => {
    const state = { time: START };
    const sender = createAlertSender({
      mailer: {
        send: () => Promise.reject(new Error("the mailer threw")),
      },
      to: TO,
      source: "jobs, devnet",
      now: () => state.time,
      timer: () => () => {},
    });
    for (const line of [undefined, null, 7, {}, ["[alert]"]])
      expect(() => sender.note(line as unknown as string)).not.toThrow();
    sender.note("[alert] real");
    await expect(sender.flush()).resolves.toBeUndefined();
    expect(sender.sending()).toBe(false);
  });
});

describe("the tap on the console", () => {
  /** A console that keeps what it was asked to log. */
  function fakeConsole() {
    const logged: [string, unknown[]][] = [];
    const keep =
      (method: string) =>
      (...parts: unknown[]) => {
        logged.push([method, parts]);
      };
    return {
      logged,
      target: {
        log: keep("log"),
        info: keep("info"),
        warn: keep("warn"),
        error: keep("error"),
      },
    };
  }
  let real: typeof console.error;
  beforeEach(() => {
    real = console.error;
  });
  afterEach(() => {
    console.error = real;
  });

  test("every marked line a process logs is handed over, by whichever method, and logged as before", () => {
    const noted: string[] = [];
    const { target, logged } = fakeConsole();
    installConsoleAlerts(
      { note: (line) => noted.push(line), sending: () => false },
      target
    );
    target.log("[settle-sales] [alert] by log");
    target.info("[turnkey-alert] by info");
    target.warn("[payer-alert] by warn");
    target.error("[mail-alert] by error");
    target.log("[market] live-tokens: unreadable");
    expect(noted).toEqual([
      "[settle-sales] [alert] by log",
      "[turnkey-alert] by info",
      "[payer-alert] by warn",
      "[mail-alert] by error",
    ]);
    expect(logged).toEqual([
      ["log", ["[settle-sales] [alert] by log"]],
      ["info", ["[turnkey-alert] by info"]],
      ["warn", ["[payer-alert] by warn"]],
      ["error", ["[mail-alert] by error"]],
      ["log", ["[market] live-tokens: unreadable"]],
    ]);
  });

  test("of a call only the strings that carry a marker: an error logged beside one isn't looked at, and a text of several lines is taken line by line", () => {
    const noted: string[] = [];
    const { target, logged } = fakeConsole();
    installConsoleAlerts(
      { note: (line) => noted.push(line), sending: () => false },
      target
    );
    const error = new Error("[alert] inside an error: member@example.com");
    target.error("[alert] a launch waits", error, { secret: "[alert] hidden" });
    target.error("first line\n[alert] second line\nthird line");
    target.error(error);
    // The sender takes the marked lines of what it is handed (alerts.ts: note).
    expect(noted).toEqual([
      "[alert] a launch waits",
      "first line",
      "[alert] second line",
      "third line",
    ]);
    expect(logged[0]).toEqual([
      "error",
      ["[alert] a launch waits", error, { secret: "[alert] hidden" }],
    ]);
    expect(logged).toHaveLength(3);
  });

  test("what the sender logs while it sends isn't handed back to it", async () => {
    const { target } = fakeConsole();
    const mails: Mail[] = [];
    let timers: (() => void)[] = [];
    const sender: AlertSender = createAlertSender({
      mailer: {
        async send(mail) {
          // As mailer.ts says a mail that wasn't sent.
          target.error("[mail-alert] not sent: rejected 422");
          mails.push(mail);
          return true;
        },
      },
      to: ["one@example.com"],
      source: "web, devnet",
      timer(run) {
        timers.push(run);
        return () => {
          timers = timers.filter((timer) => timer !== run);
        };
      },
    });
    installConsoleAlerts(sender, target);
    target.error("[alert] the one line");
    expect(timers).toHaveLength(1);
    await sender.flush();
    expect(mails).toHaveLength(1);
    expect(mails[0].text).not.toContain("not sent");
    // Nothing was armed by the mailer's own line, and nothing waits.
    expect(timers).toHaveLength(0);
    await sender.flush();
    expect(mails).toHaveLength(1);
    // Outside the sending, the same line is an alert like any other.
    target.error("[mail-alert] not sent: rejected 422");
    expect(timers).toHaveLength(1);
  });

  test("installed twice, a console is tapped once; a sender that throws doesn't keep a line from the log", () => {
    const noted: string[] = [];
    const { target, logged } = fakeConsole();
    const sender = {
      note: (line: string) => noted.push(line),
      sending: () => false,
    };
    installConsoleAlerts(sender, target);
    installConsoleAlerts(sender, target);
    target.warn("[alert] once");
    expect(noted).toEqual(["[alert] once"]);
    expect(logged).toHaveLength(1);

    const other = fakeConsole();
    installConsoleAlerts(
      {
        note: () => {
          throw new Error("the sender threw");
        },
        sending: () => {
          throw new Error("so did this");
        },
      },
      other.target
    );
    expect(() => other.target.error("[alert] still logged")).not.toThrow();
    expect(other.logged).toEqual([["error", ["[alert] still logged"]]]);
  });
});
