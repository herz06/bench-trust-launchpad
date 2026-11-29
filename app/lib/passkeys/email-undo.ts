/**
 * The page that changes a member's address back (EMAIL_UNDO_PAGE), with the
 * link mailed to the address a change replaced (the verification round's
 * R-H-08-V1; app/lib/server/account-settings.ts: undoEmailChange). The link
 * carries the member and a token in its fragment (`#<member>.<token>`),
 * which no server's log sees, and the page sends them only on a press, so a
 * mail scanner that opens the link changes nothing. No DOM, no server-only
 * code.
 */

const MEMBER =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The link's member and token from the page's fragment; null for anything else. */
export function readUndoLink(
  hash: string
): { member: string; token: string } | null {
  const text = hash.startsWith("#") ? hash.slice(1) : hash;
  const dot = text.indexOf(".");
  if (dot < 0) return null;
  const member = text.slice(0, dot);
  const token = text.slice(dot + 1);
  return MEMBER.test(member) && TOKEN.test(token) ? { member, token } : null;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** What the press came to: undone, or Bench's sentence for why not. */
export type UndoOutcome = { undone: true } | { undone: false; message: string };

const SORRY =
  "Bench couldn't change your address back right now. Try again in a while.";

/** Sends the undo (POST /api/settings/email/undo). Never throws. */
export async function sendUndo(
  link: { member: string; token: string },
  fetcher: FetchLike = (input, init) => fetch(input, init)
): Promise<UndoOutcome> {
  let response: Response;
  try {
    response = await fetcher("/api/settings/email/undo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(link),
      cache: "no-store",
    });
  } catch {
    return { undone: false, message: SORRY };
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) return { undone: true };
  const message = (json as { error?: { message?: unknown } } | null)?.error
    ?.message;
  return {
    undone: false,
    message:
      typeof message === "string" && message !== "" && message.length <= 400
        ? message
        : SORRY,
  };
}
