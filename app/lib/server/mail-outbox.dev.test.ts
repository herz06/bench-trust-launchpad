import "./test-env";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { GET } from "@/app/api/dev/mail/route.dev";
import {
  DEV_MAIL_OUTBOX_KEY,
  DEV_MAIL_OUTBOX_SIZE,
  devMailOutbox,
} from "./mail-outbox.dev";
import { confirmationCodeMail, createMailer, type Mail } from "./mailer";

/**
 * The outbox is one per process, and other test files put mails into it
 * too: every test here goes by its own mails, never by an empty outbox.
 */

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url)).toString();

let made = 0;
/** A mail no other test has made. */
const mail = (): Mail => {
  made += 1;
  return {
    to: `member-${made}@outbox.example`,
    subject: `Outbox test mail ${made}`,
    text: `The text of mail ${made}`,
    html: `<p>The text of mail ${made}</p>`,
  };
};

describe("the dev mail outbox", () => {
  test("the newest mail comes first", () => {
    const [first, second, third] = [mail(), mail(), mail()];
    devMailOutbox.add(first);
    devMailOutbox.add(second);
    devMailOutbox.add(third);
    expect(devMailOutbox.newest().slice(0, 3)).toEqual([third, second, first]);
  });

  test("it keeps the newest 50, and drops the oldest beyond them", () => {
    expect(DEV_MAIL_OUTBOX_SIZE).toBe(50);
    const mails = Array.from({ length: 55 }, mail);
    for (const added of mails) {
      devMailOutbox.add(added);
      // Never more than 50, at any time.
      expect(devMailOutbox.newest().length).toBeLessThanOrEqual(50);
      expect(devMailOutbox.newest()[0]).toEqual(added);
    }
    // The last 50 of the 55, the newest first; the first five are gone.
    expect(devMailOutbox.newest()).toEqual(mails.slice(5).reverse());
    // One more, and the oldest of those goes.
    const one = mail();
    devMailOutbox.add(one);
    expect(devMailOutbox.newest()).toEqual([one, ...mails.slice(6).reverse()]);
  });

  test("a mail is kept as it was when it came, with a mail's four fields and no more", () => {
    const sent = { ...mail(), memberId: "a-member" };
    const asSent = { ...sent };
    devMailOutbox.add(sent);
    sent.to = "someone-else@outbox.example";
    sent.text = "changed afterwards";
    const [kept] = devMailOutbox.newest();
    expect(kept).toEqual({
      to: asSent.to,
      subject: asSent.subject,
      text: asSent.text,
      html: asSent.html,
    });
    expect(Object.keys(kept).sort()).toEqual(["html", "subject", "text", "to"]);
  });

  test("what is read is a copy: changing it changes nothing that is kept", () => {
    const sent = mail();
    devMailOutbox.add(sent);
    const read = devMailOutbox.newest();
    read[0].to = "someone-else@outbox.example";
    read.length = 0;
    expect(devMailOutbox.newest()[0]).toEqual(sent);
    expect(devMailOutbox.newest()).not.toBe(devMailOutbox.newest());
  });

  test("there is one outbox, however often the module is loaded", async () => {
    // As after a hot reload, or for a route the dev server builds apart.
    const again = (await import(
      `./mail-outbox.dev?${"loaded-again"}`
    )) as typeof import("./mail-outbox.dev");
    expect(again.devMailOutbox).not.toBe(devMailOutbox);
    const here = mail();
    devMailOutbox.add(here);
    expect(again.devMailOutbox.newest()[0]).toEqual(here);
    const there = mail();
    again.devMailOutbox.add(there);
    expect(devMailOutbox.newest().slice(0, 2)).toEqual([there, here]);
  });

  test("a mailer without a key keeps its mails here", async () => {
    const mailer = createMailer({
      apiKey: "",
      from: "",
      outbox: devMailOutbox,
      fetch: (async () => {
        throw new Error("The mailer asked Resend");
      }) as unknown as typeof fetch,
    });
    const sent = confirmationCodeMail({
      to: "lena@outbox.example",
      code: "482913",
    });
    expect(await mailer.send(sent)).toBe(true);
    expect(devMailOutbox.newest()[0]).toEqual(sent);
  });

  test("is refused in production", () => {
    const before = process.env.NODE_ENV;
    const kept = devMailOutbox.newest();
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      expect(() => devMailOutbox.add(mail())).toThrow(
        `The dev mail outbox (${DEV_MAIL_OUTBOX_KEY}) needs BENCH_DEV_MOCKS=1 outside production`
      );
      expect(() => devMailOutbox.newest()).toThrow(DEV_MAIL_OUTBOX_KEY);
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
    // And nothing was kept meanwhile.
    expect(devMailOutbox.newest()).toEqual(kept);
  });

  test("its marker is what the production-build check looks for, and only the outbox contains it", () => {
    expect(DEV_MAIL_OUTBOX_KEY).toBe("bench-dev-mail-outbox-v1");
    expect(read("scripts/check-production-build.mjs")).toContain(
      `"${DEV_MAIL_OUTBOX_KEY}"`
    );
    for (const file of [
      "app/lib/server/mailer.ts",
      "app/lib/server/outside-runtime.ts",
      "app/api/dev/mail/route.dev.ts",
    ])
      expect(read(file)).not.toContain(DEV_MAIL_OUTBOX_KEY);
    // The mails are kept under it: no build can hold the outbox without it.
    expect(
      (globalThis as Record<string, unknown>)[DEV_MAIL_OUTBOX_KEY]
    ).toBeInstanceOf(Array);
  });
});

describe("GET /api/dev/mail", () => {
  test("the outbox's mails, newest first, kept by nobody", async () => {
    const [first, second] = [mail(), mail()];
    devMailOutbox.add(first);
    devMailOutbox.add(second);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { mails: Mail[] };
    expect(Object.keys(body)).toEqual(["mails"]);
    expect(body.mails).toEqual(devMailOutbox.newest());
    expect(body.mails.slice(0, 2)).toEqual([second, first]);
    expect(body.mails.length).toBeLessThanOrEqual(50);
  });

  test("the route is a dev build's alone, and answers only with dev mocks", () => {
    const source = read("app/api/dev/mail/route.dev.ts");
    // `*.dev.ts`: only `next dev` reads it as a route (next.config.ts).
    expect(source).toContain('export const dynamic = "force-dynamic";');
    // Its first statement turns away a server without dev mocks.
    expect(source.replace(/\s+/g, " ")).toContain(
      'export async function GET() { if (!serverEnv.DEV_MOCKS) return new Response("Not found", { status: 404 });'
    );
  });
});
