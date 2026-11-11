import { serverEnv } from "@/app/lib/server/env";
import { marketDependencies } from "@/app/lib/server/market-runtime";
import { pullVerdict } from "@/app/lib/server/pull-watch";
import { createTokenEventStore } from "@/app/lib/server/token-events-store";

export const dynamic = "force-dynamic";

/** Big integers as decimal strings: JSON has none. */
const plain = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_, inner) =>
      typeof inner === "bigint" ? inner.toString() : inner
    )
  );

/**
 * Dev builds only (`*.dev.ts`): everything Bench has stored of one live
 * token's own transactions, for the market dev page (`/dev/market`): its
 * pulls, finished restarts, fee claims and collections, and each pull's
 * check with the verdict worked out from it.
 *
 *   GET /api/dev/market?number=<n> → { events, checks }
 *
 * All of it is public chain data (signatures, amounts, validators'
 * identities): no wallet and no member. The real pages get a token's pulls
 * from `GET /api/market/tokens/<n>`; fees and checks are for Bench itself.
 * Production has no such route.
 */
export async function GET(request: Request) {
  if (!serverEnv.DEV_MOCKS) return new Response("Not found", { status: 404 });
  const number = new URL(request.url).searchParams.get("number") ?? "";
  const snapshot = await marketDependencies.snapshot();
  const token = snapshot?.tokens.find(
    (candidate) => candidate.number.toString() === number
  );
  if (!token)
    return Response.json(
      {
        error: { code: "not_found", message: "No live token has this number" },
      },
      { status: 404 }
    );
  try {
    const store = createTokenEventStore();
    const [events, checks] = await Promise.all([
      store.events(token.mint),
      store.checks(),
    ]);
    return Response.json(
      plain({
        events,
        checks: checks
          .filter(({ pull }) => pull.mint === token.mint)
          .map(({ pull, check }) => ({
            ...check,
            pullNumber: pull.pullNumber,
            verdict: pullVerdict(check, pull).verdict,
          })),
      })
    );
  } catch {
    // The tables of migration 0009 aren't there, most likely.
    console.error("[market] dev: the stored events can't be read");
    return Response.json(
      {
        error: {
          code: "unavailable",
          message:
            "The stored events can't be read. Is migration 0009 applied to this database?",
        },
      },
      { status: 503 }
    );
  }
}
