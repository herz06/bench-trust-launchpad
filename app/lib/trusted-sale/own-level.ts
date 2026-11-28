/**
 * A member's own trust level in a token's trusted sale, as their own
 * browser reads it (step 15): only its seal is on the chain, in their
 * ticket (ticket.ts), and only Bench and the member can tell the level from
 * it. Bench answers it to the member alone, for the seal their browser
 * names, and only if the seal is the one of their own wallet
 * (`POST /api/me/trusted-sale/level` with `{ mint, seal }`: in the body,
 * never in a URL, which access logs keep; the second review's H-20). No one
 * else's level is ever shown, before the close or after it.
 *
 * - A ticket from before levels existed has an all-zero seal: its order has
 *   no limit, and nothing is asked.
 * - What was typed comes back as it was typed, so the member's own view
 *   shows it so; the level itself is lamports, fixed at the deposit. A
 *   typed text that isn't an amount, or typed in SOL and not the level, is
 *   left out: then the SOL alone is shown.
 *
 * Fetch is a parameter, so tests pass their own. No server-only code.
 */
import { typedLamports } from "../trade/amounts";
import {
  TYPED_LEVEL_MAX_LENGTH,
  type FetchLike,
  type TypedLevel,
} from "./client";
import { isSealableLevel, NO_LIMIT, toHex } from "./seal";
import { sealKind } from "./ticket";

/** A member's own level: lamports (`NO_LIMIT` for none), and what was typed for it, where something was. */
export type OwnLevel = { level: bigint; typed: TypedLevel | null };

/** How long Bench gets to answer, as the page's other reads. */
export const OWN_LEVEL_TIMEOUT_MS = 15_000;

/** Bench couldn't be asked, or answered something else than a level. */
export class OwnLevelError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`The trust level couldn't be read (${status} ${code})`);
    this.name = "OwnLevelError";
  }
}

/** What a typed amount may look like: digits, with at most one point (trade/amounts.ts). */
const TYPED = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

/** `typed` as Bench sent it back, where it is a level as typed and fits `level`; null otherwise. */
function typedOf(typed: unknown, level: bigint): TypedLevel | null {
  if (typeof typed !== "object" || typed === null) return null;
  const { text, unit } = typed as Record<string, unknown>;
  if (
    typeof text !== "string" ||
    text.length > TYPED_LEVEL_MAX_LENGTH ||
    !TYPED.test(text) ||
    (unit !== "usd" && unit !== "sol")
  )
    return null;
  // In SOL, the text is the level itself: one that isn't says nothing true.
  if (unit === "sol" && typedLamports(text, "sol", null) !== level) return null;
  // No limit is typed as nothing.
  if (level === NO_LIMIT) return null;
  return { text, unit };
}

/** Bench's answer as a level; throws for one that isn't. */
function levelOf(body: unknown): OwnLevel {
  const answer = (body ?? {}) as Record<string, unknown>;
  const raw = answer.level;
  let level: bigint;
  if (raw === "none") level = NO_LIMIT;
  else if (typeof raw === "string" && /^[0-9]{1,20}$/.test(raw))
    level = BigInt(raw);
  else throw new OwnLevelError(200, "bad_answer");
  if (!isSealableLevel(level)) throw new OwnLevelError(200, "bad_answer");
  return { level, typed: typedOf(answer.typed, level) };
}

/**
 * The member's own level in `mint`'s sale, for the seal their ticket holds;
 * null where Bench keeps none for it (`no_level`). Throws `OwnLevelError`
 * for any other answer.
 */
export async function fetchOwnLevel(
  mint: string,
  seal: Uint8Array,
  deps: { fetch?: FetchLike; timeoutMs?: number } = {}
): Promise<OwnLevel | null> {
  const response = await (deps.fetch ?? ((input, init) => fetch(input, init)))(
    "/api/me/trusted-sale/level",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mint, seal: toHex(seal) }),
      cache: "no-store",
      signal: AbortSignal.timeout(deps.timeoutMs ?? OWN_LEVEL_TIMEOUT_MS),
    }
  );
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string };
  } | null;
  if (response.ok) return levelOf(body);
  const code = body?.error?.code ?? "request_failed";
  if (response.status === 404 && code === "no_level") return null;
  throw new OwnLevelError(response.status, code);
}

/**
 * Where a member's own level stands on their page:
 * - `none`: they have no order in the sale;
 * - `known`: their level, and whether their ticket's seal is that level's
 *   (`sealed`; false for a ticket from before levels existed, whose order
 *   has no limit without a seal for it);
 * - `reading`: Bench is being asked;
 * - `failed`: Bench couldn't be asked, or its answer couldn't be read;
 * - `missing`: Bench keeps no level for the seal.
 */
export type OwnLevelState =
  | { kind: "none" }
  | { kind: "known"; level: OwnLevel; sealed: boolean }
  | { kind: "reading" }
  | { kind: "failed" }
  | { kind: "missing" };

/** Where the level of an order sealed with `seal` stands, from Bench's last answer for it. */
export function ownLevelState(
  seal: Uint8Array | null,
  read: { answer: OwnLevel | null | undefined; failed: boolean }
): OwnLevelState {
  const kind = sealKind(seal);
  if (kind === "none") return { kind: "none" };
  if (kind === "unsealed")
    return {
      kind: "known",
      level: { level: NO_LIMIT, typed: null },
      sealed: false,
    };
  if (read.answer === undefined)
    return read.failed ? { kind: "failed" } : { kind: "reading" };
  if (read.answer === null) return { kind: "missing" };
  return { kind: "known", level: read.answer, sealed: true };
}
