import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Mail } from "./mailer";
import { createPasskeyReplacementNotice } from "./passkey-notice";

const MEMBER = "11111111-1111-4111-8111-111111111111";
const ADDRESS = "lena@member.example";
const mailFor = (to: string): Mail => ({
  to,
  subject: "A replacement of your passkeys was started",
  text: "text",
  html: "<p>html</p>",
});

let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
  // Fixed lines only: never the member or the address.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[pull-keys\] replacement notice: (no address|failed)$/
    );
    expect(line).not.toContain(MEMBER);
    expect(line).not.toContain(ADDRESS);
  }
});

/** The notice over parts a test steers: the tasks left for after the answer, and the mails sent. */
function notice(
  overrides: Partial<Parameters<typeof createPasskeyReplacementNotice>[0]> = {}
) {
  const later: Array<() => Promise<void>> = [];
  const asked: string[] = [];
  const mails: Mail[] = [];
  const tell = createPasskeyReplacementNotice({
    after: (task) => void later.push(task),
    emailOf: async (memberId) => {
      asked.push(memberId);
      return ADDRESS;
    },
    mailer: async () => ({
      send: async (mail) => {
        mails.push(mail);
        return true;
      },
    }),
    mail: mailFor,
    ...overrides,
  });
  const runLater = async () => {
    for (const task of later.splice(0)) await task();
  };
  return { tell, later, asked, mails, runLater };
}

describe("the mail that a replacement of the passkeys was started", () => {
  test("goes to the member's confirmed address, once the answer is out", async () => {
    const w = notice();
    w.tell(MEMBER);
    // Nothing yet: it is left for after the answer.
    expect(w.later).toHaveLength(1);
    expect(w.asked).toEqual([]);
    expect(w.mails).toEqual([]);
    await w.runLater();
    expect(w.asked).toEqual([MEMBER]);
    expect(w.mails).toEqual([mailFor(ADDRESS)]);
    expect(errors).toEqual([]);
  });

  test("a member without a confirmed address gets none, and the log says so without naming them", async () => {
    const w = notice({ emailOf: async () => null });
    w.tell(MEMBER);
    await w.runLater();
    expect(w.mails).toEqual([]);
    expect(errors).toEqual(["[pull-keys] replacement notice: no address"]);
  });

  test("a mail that isn't taken is the mailer's to log: nothing more is said, and nothing throws", async () => {
    const w = notice({
      mailer: async () => ({ send: async () => false }),
    });
    w.tell(MEMBER);
    await w.runLater();
    expect(errors).toEqual([]);
  });

  test("an address that can't be read, a mailer that can't be made or one that throws: one fixed line, and the task still ends", async () => {
    const failing = [
      notice({
        emailOf: async () => {
          throw new Error(`no database for ${MEMBER}`);
        },
      }),
      notice({
        mailer: async () => {
          throw new Error(`no mailer for ${ADDRESS}`);
        },
      }),
      notice({
        mailer: async () => ({
          send: async () => {
            throw new Error(`refused ${ADDRESS}`);
          },
        }),
      }),
    ];
    for (const w of failing) {
      errors.length = 0;
      w.tell(MEMBER);
      await w.runLater();
      expect(w.mails).toEqual([]);
      expect(errors).toEqual(["[pull-keys] replacement notice: failed"]);
    }
  });

  test("each replacement is its own mail", async () => {
    const w = notice();
    w.tell(MEMBER);
    w.tell(MEMBER);
    await w.runLater();
    expect(w.mails).toHaveLength(2);
  });
});
