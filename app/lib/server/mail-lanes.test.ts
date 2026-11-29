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

/**
 * A counter with `room` left of each kind, and `share` for each address
 * of a security kind (none: no limit), noting what was asked: a count of
 * mails for a kind (`take`), or one mail to an address (`takeFor`).
 */
function counter(
  room: Partial<Record<MailKind, number>>,
  share: number = Number.POSITIVE_INFINITY
) {
  const asked: Array<[MailKind, number | string]> = [];
  const given = new Map<string, number>();
  const caps: MailCounter = {
    async take(kind, count) {
      asked.push([kind, count]);
      const left = room[kind] ?? Number.POSITIVE_INFINITY;
      const taken = Math.min(count, left);
      room[kind] = left - taken;
      return taken;
    },
    async takeFor(kind, to) {
      asked.push([kind, to]);
      const left = room[kind] ?? Number.POSITIVE_INFINITY;
      if (left < 1) return "cap";
      const own = `${kind} ${to.trim().toLowerCase()}`;
      if ((given.get(own) ?? 0) >= share) return "share";
      given.set(own, (given.get(own) ?? 0) + 1);
      room[kind] = left - 1;
      return "ok";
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
    // A security mail is counted with its address; any other by count.
    expect(asked).toEqual([
      ["code", "a@x.example"],
      ["code", "b@x.example"],
      ["invitation", 1],
      ["notice", "d@x.example"],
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
    const refused = async (): Promise<never> => {
      throw new Error("connect ECONNREFUSED postgres://secret@db");
    };
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: lane().mailer },
      caps: { take: refused, takeFor: refused },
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

describe("each address's share of a security kind's day (the follow-up round's 05-2)", () => {
  test("an address whose share is used up gets no more of that kind: said in one plain line naming neither it nor the mail; other addresses still get theirs", async () => {
    const security = lane();
    const { caps } = counter({}, 2);
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: lane().mailer },
      caps,
    });
    const to = (address: string) =>
      emailChangedMail({ to: address, appUrl: APP, undo: null });
    expect(await mailer.send(to("lena@x.example"))).toBe(true);
    expect(await mailer.send(to("lena@x.example"))).toBe(true);
    expect(await mailer.send(to("LENA@x.example"))).toBe(false);
    expect(await mailer.send(to("mia@x.example"))).toBe(true);
    expect(security.sent.map((mail) => mail.to)).toEqual([
      "lena@x.example",
      "lena@x.example",
      "mia@x.example",
    ]);
    // One address's day, not everyone's: no alert.
    expect(lines).toEqual([
      "[mail] not sent: an address's share of the day is used up (notice)",
    ]);
    for (const line of lines) expect(line).not.toContain("x.example");
  });

  test("the kind's cap still stops every address: said as an alert", async () => {
    const security = lane();
    const { caps } = counter({ recovery_code: 1 }, 3);
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: lane().mailer },
      caps,
    });
    expect(
      await mailer.send({
        to: "a@x.example",
        subject: "s",
        text: "t",
        html: "h",
        kind: "recovery_code",
      })
    ).toBe(true);
    expect(
      await mailer.send({
        to: "b@x.example",
        subject: "s",
        text: "t",
        html: "h",
        kind: "recovery_code",
      })
    ).toBe(false);
    expect(lines).toEqual([
      `${MAIL_ALERT_PREFIX} not sent: the day's cap is reached (recovery_code)`,
    ]);
  });

  test("many at once of a security kind: each counted with its address, in the order given; those held back said in one line per reason", async () => {
    const security = lane();
    const { caps, asked } = counter({ notice: 3 }, 1);
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: lane().mailer },
      caps,
    });
    const mails = ["a", "a", "b", "c", "d"].map((name) =>
      emailChangedMail({ to: `${name}@x.example`, appUrl: APP, undo: null })
    );
    expect(await mailer.sendEach(mails)).toBe(3);
    expect(security.sent.map((mail) => mail.to)).toEqual([
      "a@x.example",
      "b@x.example",
      "c@x.example",
    ]);
    expect(asked.map(([, to]) => to)).toEqual(mails.map((mail) => mail.to));
    expect(lines).toEqual([
      `${MAIL_ALERT_PREFIX} 1 of 5 not sent: the day's cap is reached (notice)`,
      "[mail] 1 of 5 not sent: an address's share of the day is used up (notice)",
    ]);
  });

  test("a count that can't be read holds back that mail and the rest of its kind: said as an alert", async () => {
    const security = lane();
    let asked = 0;
    const mailer = createLaneMailer({
      lanes: { security: security.mailer, notices: lane().mailer },
      caps: {
        take: async () => 0,
        takeFor: async () => {
          if (++asked > 1) throw new Error("connect ECONNREFUSED");
          return "ok";
        },
      },
    });
    const mails = ["a", "b", "c"].map((name) =>
      confirmationCodeMail({ to: `${name}@x.example`, code: "123456" })
    );
    expect(await mailer.sendEach(mails)).toBe(1);
    expect(asked).toBe(2);
    expect(lines).toEqual([
      `${MAIL_ALERT_PREFIX} 2 of 3 not sent: the day's count can't be read (code)`,
    ]);
  });
});
