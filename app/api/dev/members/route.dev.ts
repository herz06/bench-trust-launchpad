import { users } from "@bench-network/db";
import { asc, like } from "drizzle-orm";
import { db } from "@/app/lib/server/db";
import { serverEnv } from "@/app/lib/server/env";
import { openWallet } from "@/app/lib/server/wallet-crypto";

export const dynamic = "force-dynamic";

/**
 * Dev builds only (`*.dev.ts`): the dev members (`dev_<handle>`, seeded by
 * scripts/dev-members.ts) with their wallets, for the pull-key dev page. Real
 * members never appear here, and production has no such route.
 */
export async function GET() {
  if (!serverEnv.DEV_MOCKS) return new Response("Not found", { status: 404 });
  const rows = await db
    .select({
      id: users.id,
      xUserId: users.xUserId,
      xHandle: users.xHandle,
      benchHandle: users.benchHandle,
      walletCiphertext: users.walletCiphertext,
    })
    .from(users)
    .where(like(users.xUserId, "dev\\_%"))
    .orderBy(asc(users.tokenNumber));
  const members = rows.flatMap((row) =>
    row.walletCiphertext
      ? [
          {
            id: row.id,
            handle: row.benchHandle ?? row.xHandle,
            wallet: openWallet(row.xUserId, row.walletCiphertext).walletAddress,
          },
        ]
      : []
  );
  return Response.json({ members });
}
