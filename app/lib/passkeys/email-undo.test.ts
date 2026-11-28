import { describe, expect, test } from "bun:test";
import { readUndoLink, sendUndo } from "./email-undo";

/** The undo link's page (email-undo.ts): what it reads from the fragment, and what it sends. */

const MEMBER = "6f9c2a1e-4b7d-4c3a-9e2f-0123456789ab";
const TOKEN = "A".repeat(42) + "_";

describe("the undo link's fragment", () => {
  test("is the member and the token, with or without its #", () => {
    for (const hash of [`#${MEMBER}.${TOKEN}`, `${MEMBER}.${TOKEN}`])
      expect(readUndoLink(hash)).toEqual({ member: MEMBER, token: TOKEN });
  });

  test("anything else is no link", () => {
    for (const hash of [
      "",
      "#",
      `#${MEMBER}`,
      `#${MEMBER}.`,
      `#${MEMBER}.${TOKEN}x`,
      `#${MEMBER}.${TOKEN.slice(1)}`,
      `#not-a-member.${TOKEN}`,
      `#${MEMBER}.${"A".repeat(42)}=`,
      `#${MEMBER}.${TOKEN}.${TOKEN}`,
    ])
      expect(readUndoLink(hash)).toBeNull();
  });
});

describe("the press", () => {
  const link = { member: MEMBER, token: TOKEN };

  test("sends the link once, as JSON, to Bench's route", async () => {
    const sent: { input: string; init?: RequestInit }[] = [];
    const outcome = await sendUndo(link, async (input, init) => {
      sent.push({ input, init });
      return Response.json({ undone: true });
    });
    expect(outcome).toEqual({ undone: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].input).toBe("/api/settings/email/undo");
    expect(sent[0].init?.method).toBe("POST");
    expect(JSON.parse(String(sent[0].init?.body))).toEqual(link);
  });

  test("a refusal says Bench's sentence; anything else, its own", async () => {
    const refused = Response.json(
      {
        error: {
          code: "undo_expired",
          message: "This link changes nothing any more.",
        },
      },
      { status: 410 }
    );
    expect(await sendUndo(link, async () => refused)).toEqual({
      undone: false,
      message: "This link changes nothing any more.",
    });
    const sorry = {
      undone: false,
      message:
        "Bench couldn't change your address back right now. Try again in a while.",
    };
    expect(
      await sendUndo(link, async () => new Response("no", { status: 502 }))
    ).toEqual(sorry);
    expect(
      await sendUndo(link, async () => {
        throw new Error("offline");
      })
    ).toEqual(sorry);
  });
});
