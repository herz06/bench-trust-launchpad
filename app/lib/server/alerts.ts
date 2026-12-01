import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Mail, Mailer } from "./mailer";

/**
 * Alerts by email (docs/docs-index.md, step 26; decided 2026-12-01: alerts
 * reach people by email only, sent by Bench itself).
 *
 * Bench's code says what a person has to see in a log line that carries one
 * of four markers (`ALERT_MARKERS`): the settle job's and the close's
 * `[alert]`, Turnkey's `[turnkey-alert]` (turnkey-alerts.ts), the payer's
 * day running out, `[payer-alert]` (payer-budget.ts), and a mail that
 * wasn't sent, `[mail-alert]` (mailer.ts). The marker is the contract: this
 * module mails every line that carries one, and nothing else.
 *
 * - **Where the lines come from.** In the web server a tap on `console`
 *   (`installConsoleAlerts`, from instrumentation.ts). In the jobs' process
 *   nothing is tapped: the runner reads each job's output and hands it over
 *   line by line (scripts/lib/job-runner.ts), with its own fixed sentence
 *   for a run that failed or hung.
 * - **Never mailed:** a line without a marker, since an error's text can
 *   quote data (a failed statement's parameters, a member's id). Of a line
 *   with one, only that string itself: nothing logged beside it.
 * - **Ids are shortened in the mail.** A member's id and a Turnkey
 *   sub-organization's id keep their first eight characters, enough to find
 *   the line in the log, which has them in full.
 * - **Bounded, per process:** the lines of ten seconds go out as one mail;
 *   the same line is mailed again after six hours at the earliest, with how
 *   often it came since; at most twelve mails an hour, the rest waiting for
 *   the next free one. A mail lists fifty lines at the most and says how
 *   many it left out.
 * - **Sent through the security mail's Resend key directly** (mailer.ts:
 *   createMailer), not through the lanes whose daily counts live in the
 *   database (outside-runtime.ts): an alert has to go out while the
 *   database is down.
 * - **The sender's own failure is never mailed.** A mail that wasn't sent
 *   is itself a `[mail-alert]` line; the sending runs in a scope the tap
 *   leaves alone. A mail nobody took is tried again a minute later, three
 *   times, and then dropped with one plain line: the log has the lines.
 * - **One mail that is no alert:** the jobs' weekly "still running"
 *   (`tell`), to the same addresses, outside these rules.
 *
 * Nothing here throws: an alert that can't be mailed must never be in the
 * way of the work that logged it.
 */

/** What marks a line a person has to see. Anywhere in the line: `[settle-sales] [alert] …`. */
export const ALERT_MARKERS = [
  "[alert]",
  "[turnkey-alert]",
  "[payer-alert]",
  "[mail-alert]",
] as const;

/** How long lines are gathered into one mail. */
export const ALERT_GATHER_MS = 10_000;
/** The same line is mailed again after this long at the earliest. */
export const ALERT_REPEAT_MS = 6 * 60 * 60_000;
/** Mails in any hour, at the most. */
export const ALERT_MAILS_PER_HOUR = 12;
/** Lines one mail lists, at the most. */
export const ALERT_LINES_PER_MAIL = 50;
/** A line's length in a mail, at the most. */
export const ALERT_LINE_LENGTH = 400;
/** Lines remembered for the repeat rule, and lines waiting for a mail, at the most. */
export const ALERT_LINES_KEPT = 500;
/** How long until a mail nobody took is tried again, and how often. */
export const ALERT_RETRY_MS = 60_000;
export const ALERT_RETRIES = 3;

const HOUR_MS = 60 * 60_000;

/** Whether `line` carries one of the markers. */
export function isAlertLine(line: string): boolean {
  return ALERT_MARKERS.some((marker) => line.includes(marker));
}

const UUID =
  /\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * A line as a mail carries it: ids shortened to their first eight
 * characters (members' and Turnkey sub-organizations' ids are uuids),
 * control characters out, and no longer than `ALERT_LINE_LENGTH`.
 */
export function mailedLine(line: string): string {
  const plain = line
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .replace(UUID, "$1…");
  return plain.length > ALERT_LINE_LENGTH
    ? `${plain.slice(0, ALERT_LINE_LENGTH - 1)}…`
    : plain;
}

export type AlertSender = {
  /** Takes one log line: mailed with the others of the next ten seconds if it is marked and due. Never throws. */
  note(line: string): void;
  /** Whether what runs now is this sender's own sending: its lines aren't alerts to mail. */
  sending(): boolean;
  /** Mails what is gathered now, whatever the hour's count says, and waits for it: before a process ends. Never throws. */
  flush(): Promise<void>;
  /**
   * A mail of the process's own to the same addresses, outside the alerts'
   * rules: the weekly "still running" (scripts/lib/job-runner.ts). Whether
   * anybody's was taken. Never throws.
   */
  tell(subject: string, lines: readonly string[]): Promise<boolean>;
};

/** A timer that can be taken back: `setTimeout`'s by default, never one that keeps the process alive. */
export type AlertTimer = (run: () => void, ms: number) => () => void;

const unrefTimer: AlertTimer = (run, ms) => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** "2026-12-01 08:15 UTC". */
const utc = (at: number) =>
  `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A line waiting for a mail: how often it came, and since when. */
type Waiting = { count: number; since: number };

export function createAlertSender(deps: {
  /** Sends one mail; never throws (mailer.ts). */
  mailer: Mailer;
  /** Who gets the alerts. */
  to: readonly string[];
  /** Which process and chain the lines are from, for the subject: "web, mainnet". */
  source: string;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: `setTimeout`, unref'd. */
  timer?: AlertTimer;
}): AlertSender {
  const { mailer, to, source } = deps;
  const now = deps.now ?? Date.now;
  const timer = deps.timer ?? unrefTimer;
  const scope = new AsyncLocalStorage<true>();

  /** By mailed line: when it was last mailed, and how often it came again since. */
  const mailed = new Map<string, { at: number; repeats: number }>();
  /** The lines the next mail carries, in the order they came. */
  const waiting = new Map<string, Waiting>();
  /** Lines that came while `waiting` was full. */
  let passedOver = 0;
  /** When each mail of the last hour went out. */
  let sentAt: number[] = [];
  let cancel: (() => void) | null = null;
  /** The sending under way, if any: one at a time. */
  let busy: Promise<void> | null = null;
  let failedTries = 0;

  function arm(ms: number) {
    if (cancel) return;
    cancel = timer(() => {
      cancel = null;
      void send(false);
    }, ms);
  }

  /** One mail to everyone: whether anybody's was taken. */
  async function deliver(lines: [string, Waiting][], left: number, at: number) {
    const first = lines[0][0];
    const more = lines.length - 1 + left;
    const subject = `Bench alert (${source}): ${first.slice(0, 90)}${
      more > 0 ? ` (+${more} more)` : ""
    }`;
    const body = lines.map(([line, { count, since }]) =>
      count > 1 ? `${line}  (${count} times since ${utc(since)})` : line
    );
    if (left > 0)
      body.push(
        `… and ${left} more ${left === 1 ? "line" : "lines"} that this mail leaves out.`
      );
    const foot =
      "Ids are shortened here: the log has them in full. The same line is mailed again after six hours at the earliest.";
    const head = `Bench alert from ${source}, ${utc(at)}.`;
    const text = `${head}\n\n${body.join("\n")}\n\n${foot}\n`;
    const html = `<p>${escapeHtml(head)}</p><pre style="white-space:pre-wrap">${escapeHtml(
      body.join("\n")
    )}</pre><p>${escapeHtml(foot)}</p>`;
    let taken = false;
    for (const address of to) {
      const mail: Mail = { to: address, subject, text, html };
      if (await mailer.send(mail)) taken = true;
    }
    return taken;
  }

  /** Sends what waits, if the hour leaves room (`whatever`: at a flush, always). One at a time. */
  function send(whatever: boolean): Promise<void> {
    const run = async () => {
      try {
        if (waiting.size === 0) return;
        const at = now();
        sentAt = sentAt.filter((sent) => at - sent < HOUR_MS);
        if (!whatever && sentAt.length >= ALERT_MAILS_PER_HOUR) {
          // The hour is full: again when its oldest mail leaves it.
          arm(Math.max(1_000, sentAt[0] + HOUR_MS - at));
          return;
        }
        const all = [...waiting];
        const lines = all.slice(0, ALERT_LINES_PER_MAIL);
        const left = all.length - lines.length + passedOver;
        waiting.clear();
        passedOver = 0;
        sentAt.push(at);
        const taken = await scope.run(true, () => deliver(lines, left, at));
        if (taken) {
          failedTries = 0;
          for (const [line] of all) {
            mailed.delete(line);
            mailed.set(line, { at, repeats: 0 });
          }
          while (mailed.size > ALERT_LINES_KEPT)
            mailed.delete(mailed.keys().next().value as string);
          return;
        }
        // Nobody took it: the lines wait again, a few times.
        failedTries += 1;
        if (failedTries > ALERT_RETRIES) {
          failedTries = 0;
          // Plain, without a marker: the log has the lines themselves.
          console.error(
            `[alerts] ${all.length} alert ${all.length === 1 ? "line" : "lines"} couldn't be mailed`
          );
          return;
        }
        for (const [line, was] of all) {
          const again = waiting.get(line);
          waiting.set(line, {
            count: was.count + (again?.count ?? 0),
            since: was.since,
          });
        }
        if (!whatever) arm(ALERT_RETRY_MS);
      } catch {
        // Never in the way of what logged the line.
      }
    };
    const next = (busy ?? Promise.resolve()).then(run);
    busy = next;
    void next.finally(() => {
      if (busy === next) busy = null;
    });
    return next;
  }

  return {
    note(line) {
      try {
        if (typeof line !== "string" || !isAlertLine(line)) return;
        if (to.length === 0) return;
        const key = mailedLine(line);
        const at = now();
        const queued = waiting.get(key);
        if (queued) {
          queued.count += 1;
          return;
        }
        const last = mailed.get(key);
        if (last && at - last.at < ALERT_REPEAT_MS) {
          // Counted, and said with the line when it is due again.
          last.repeats += 1;
          return;
        }
        if (waiting.size >= ALERT_LINES_KEPT) {
          passedOver += 1;
        } else {
          waiting.set(key, {
            count: 1 + (last?.repeats ?? 0),
            since: last?.at ?? at,
          });
        }
        arm(ALERT_GATHER_MS);
      } catch {
        // Never in the way of what logged the line.
      }
    },
    sending: () => scope.getStore() === true,
    async tell(subject, lines) {
      try {
        const text = `${lines.join("\n")}\n`;
        const html = `<pre style="white-space:pre-wrap">${escapeHtml(lines.join("\n"))}</pre>`;
        return await scope.run(true, async () => {
          let taken = false;
          for (const address of to)
            if (await mailer.send({ to: address, subject, text, html }))
              taken = true;
          return taken;
        });
      } catch {
        return false;
      }
    },
    async flush() {
      try {
        cancel?.();
        cancel = null;
        await send(true);
      } catch {
        // Never throws.
      }
    },
  };
}

type TappedConsole = Pick<Console, "log" | "info" | "warn" | "error">;
const TAPPED = Symbol.for("bench.consoleAlerts");

/**
 * Hands every marked line that this process logs to `sender`, and logs it
 * as before. Of a call only the strings that carry a marker themselves:
 * whatever else is logged beside them isn't looked at. Once per console,
 * however often it is asked for.
 */
export function installConsoleAlerts(
  sender: Pick<AlertSender, "note" | "sending">,
  target: TappedConsole = console
): void {
  const marked = target as TappedConsole & { [TAPPED]?: true };
  if (marked[TAPPED]) return;
  marked[TAPPED] = true;
  for (const method of ["log", "info", "warn", "error"] as const) {
    const original = target[method].bind(target);
    target[method] = (...parts: unknown[]) => {
      try {
        if (!sender.sending())
          for (const part of parts)
            if (typeof part === "string" && isAlertLine(part))
              for (const line of part.split("\n")) sender.note(line);
      } catch {
        // The line itself is logged whatever happens here.
      }
      original(...parts);
    };
  }
}
