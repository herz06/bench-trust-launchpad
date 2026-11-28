import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import "./test-env";
import { laneOf, MAIL_KINDS, type MailKind } from "./mail-kinds";
import {
  closingSoonMail,
  confirmationCodeMail,
  createLaneMailer,
  emailChangedMail,
  invitationMail,
  MAIL_ALERT_PREFIX,
  type BulkMailer,
  type Mail,
  type MailCounter,
} from "./mailer";
import { levelPublicMail } from "./level-public-notice";

/**
 * Bench's two lanes of mail (the verification round's N-06): each mail
 * through the key of its kind's lane, within its kind's daily cap, and a
 * line with the alert prefix for each one that doesn't go.
 */

const APP = "https://bench.example";

/** A lane that takes every mail and notes it. */
function lane() {
  const sent: Mail[] = [];
  const mailer: BulkMailer = {
    async send(mail) {
      sent.push(mail);
      return true;
    },
    async sendEach(mails) {
      sent.push(...mails);
      return mails.length;
    },
  };
  return { sent, mailer };
}

/** A counter with `room` left of each kind, noting what was asked. */
function counter(room: Partial<Record<MailKind, number>>) {
  const asked: Array<[MailKind, number]> = [];
  const caps: MailCounter = {
    async take(kind, count) {
      asked.push([kind, count]);
      const left = room[kind] ?? Number.POSITIVE_INFINITY;
      const taken = Math.min(count, left);
      room[kind] = left - taken;
      return taken;
    },
  };
  return { caps, asked };
}

let lines: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  lines = [];
  spy = spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
});
afterEach(() => spy.mockRestore());

describe("which key a mail goes through", () => {
  test("the kinds: codes and security notices through the security key, the rest through the other", () => {
    expect(MAIL_KINDS.map((kind) => [kind, laneOf(kind)])).toEqual([
      ["code", "security"],
      ["recovery_code", "security"],
      ["replacement", "security"],
      ["notice", "security"],
      ["invitation", "notices"],
      ["closing_soon", "notices"],
      ["level_public", "notices"],
    ]);
  });

  test("the templates say their kinds; one that says none is a security notice", async () => {
    const to = "lena@mail.example";
    expect(confirmationCodeMail({ to, code: "123456" }).kind).toBe("code");
    expect(invitationMail({ to, appUrl: APP }).kind).toBe("invitation");
    expect(closingSoonMail({ to, appUrl: APP }).kind).toBe("closing_soon");
    expect(levelPublicMail({ to, appUrl: APP }).kind).toBe("level_public");
    const security = lane();
    const notices = lane();
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: notices.mailer },
      caps: null,
    });
    const code = confirmationCodeMail({ to, code: "123456" });
    const changed = emailChangedMail({ to, appUrl: APP, undo: null });
    const invitation = invitationMail({ to, appUrl: APP });
    expect(await mailer.send(code)).toBe(true);
    expect(await mailer.send(changed)).toBe(true);
    expect(await mailer.send(invitation)).toBe(true);
    expect(security.sent).toEqual([code, changed]);
    expect(notices.sent).toEqual([invitation]);
    expect(lines).toEqual([]);
  });

  test("many at once: each kind through its own lane, in the order given", async () => {
    const security = lane();
    const notices = lane();
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: notices.mailer },
      caps: null,
    });
    const soon = ["a@x.example", "b@x.example"].map((to) =>
      closingSoonMail({ to, appUrl: APP })
    );
    const code = confirmationCodeMail({ to: "c@x.example", code: "654321" });
    expect(await mailer.sendEach([soon[0], code, soon[1]])).toBe(3);
    expect(notices.sent).toEqual(soon);
    expect(security.sent).toEqual([code]);
  });
});

describe("each kind's daily cap", () => {
  test("a mail goes only while its kind has room: then it is held back, said in one line with its kind and nothing of the mail", async () => {
    const security = lane();
    const notices = lane();
    const { caps, asked } = counter({ code: 1, invitation: 0 });
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: notices.mailer },
      caps,
    });
    const first = confirmationCodeMail({ to: "a@x.example", code: "111111" });
    const second = confirmationCodeMail({ to: "b@x.example", code: "222222" });
    expect(await mailer.send(first)).toBe(true);
    expect(await mailer.send(second)).toBe(false);
    expect(
      await mailer.send(invitationMail({ to: "c@x.example", appUrl: APP }))
    ).toBe(false);
    // Another kind has room of its own.
    const changed = emailChangedMail({
      to: "d@x.example",
      appUrl: APP,
      undo: null,
    });
    expect(await mailer.send(changed)).toBe(true);
    expect(security.sent).toEqual([first, changed]);
    expect(notices.sent).toEqual([]);
    expect(asked).toEqual([
      ["code", 1],
      ["code", 1],
      ["invitation", 1],
      ["notice", 1],
    ]);
    expect(lines).toEqual([
      `${MAIL_ALERT_PREFIX} not sent: the day's cap is reached (code)`,
      `${MAIL_ALERT_PREFIX} not sent: the day's cap is reached (invitation)`,
    ]);
    for (const line of lines)
      for (const secret of ["x.example", "222222", "Bench"])
        expect(line).not.toContain(secret);
  });

  test("many at once: as many go as the cap has room for, the rest are said in one line", async () => {
    const notices = lane();
    const { caps } = counter({ closing_soon: 2 });
    const mailer = createLaneMailer({
      lanes: { security: lane().mailer, notices: notices.mailer },
      caps,
    });
    const mails = ["a", "b", "c", "d", "e"].map((name) =>
      closingSoonMail({ to: `${name}@x.example`, appUrl: APP })
    );
    expect(await mailer.sendEach(mails)).toBe(2);
    expect(notices.sent).toEqual(mails.slice(0, 2));
    expect(lines).toEqual([
      `${MAIL_ALERT_PREFIX} 3 of 5 not sent: the day's cap is reached (closing_soon)`,
    ]);
  });

  test("a count that can't be read sends nothing: said in one line", async () => {
    const security = lane();
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: lane().mailer },
      caps: {
        take: async () => {
          throw new Error("connect ECONNREFUSED postgres://secret@db");
        },
      },
    });
    expect(
      await mailer.send(confirmationCodeMail({ to: "a@x.example", code: "1" }))
    ).toBe(false);
    expect(
      await mailer.sendEach([
        closingSoonMail({ to: "b@x.example", appUrl: APP }),
        closingSoonMail({ to: "c@x.example", appUrl: APP }),
      ])
    ).toBe(0);
    expect(security.sent).toEqual([]);
    expect(lines).toEqual([
      `${MAIL_ALERT_PREFIX} not sent: the day's count can't be read (code)`,
      `${MAIL_ALERT_PREFIX} 2 not sent: the day's count can't be read (closing_soon)`,
    ]);
  });
});
