import "server-only";
import { payerDaySpend } from "@bench-network/db";
import { and, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import {
  SETTLE_JOB_KIND,
  type PayerAllowance,
  type PayerSpendKind,
} from "./payer-kinds";

/**
 * What Bench's payer may pay for members in a day, counted in Bench's
 * database for every server together (the verification round's N-07; the
 * kinds and allowances: payer-kinds.ts; the table: migration 0020,
 * `payer_day_spend`).
 *
 * - **Checked before the payer signs** (`reserve`): the day's total for
 *   the kind and the member's own amount must both leave room for what is
 *   about to be paid, and both are counted up at once, or neither is. What
 *   is counted stays counted, whether the transaction then lands or not:
 *   rent that comes back later (a ticket's, at its close) isn't credited.
 * - **Refused past either,** with a line: the day's total reached is an
 *   alert (`[payer-alert]`) for everyone's sake; a member's own amount used
 *   up is a plain line, without the member (their id is in the table, for
 *   a person who looks).
 * - **Never asked for what protects members' funds:** take-backs, closes,
 *   pulls and a replacement's cancel have no kind here.
 * - **A day is a UTC day by the database's clock.** Days older than a week
 *   are deleted, at most once a day per process.
 * - **The settle job's ceiling** (`createJobDayCeiling`): a run sets aside
 *   what it may spend before it sends anything, at most its --max-sol and
 *   at most what is left of the day's ceiling, and gives back what it didn't
 *   count when it ends. Two runs at once can't both have the same room; a
 *   run that dies keeps its room counted, so a day is never undercounted.
 */

/** What every line about the payer's day running out starts with: the monitoring's word. */
export const PAYER_ALERT_PREFIX = "[payer-alert]";

/** Today, UTC, by the database's clock: the same in every statement of one transaction. */
const TODAY = sql`(now() at time zone 'utc')::date`;

/** The row of everyone's total. */
const ALL = "all";
/** The settle job's row. */
const JOB = "job";

/**
 * What the budget said: `ok`, counted; `over_day`, the day's total for the
 * kind leaves no room; `over_member`, the member's own amount doesn't.
 */
export type PayerVerdict = "ok" | "over_day" | "over_member";

export type PayerBudget = {
  /**
   * Counts `lamports` of `kind` for `memberId` today, if the day's total
   * and the member's amount both leave room for them (`ok`); otherwise
   * counts nothing, and says which doesn't. Rejects where the counts can't
   * be read; the caller then pays nothing.
   */
  reserve(
    kind: PayerSpendKind,
    memberId: string,
    lamports: bigint
  ): Promise<PayerVerdict>;
};

/** Deletes the days older than a week, once a day at most; never throws. */
function pruner(database: Database) {
  let lastDay = "";
  return async () => {
    const day = new Date().toISOString().slice(0, 10);
    if (day === lastDay) return;
    lastDay = day;
    try {
      await database
        .delete(payerDaySpend)
        .where(lt(payerDaySpend.day, sql`${TODAY} - 7`));
    } catch {
      // Tried again tomorrow: old days only take room.
    }
  };
}

/** Counts against `budget`, in `database` (see above). */
export function createPayerBudget(
  budget: Readonly<Record<PayerSpendKind, PayerAllowance>>,
  database: Database = db,
  log: (line: string) => void = (line) => console.error(line)
): PayerBudget {
  const prune = pruner(database);
  return {
    async reserve(kind, memberId, lamports) {
      if (lamports < 0n) throw new RangeError("Not an amount to pay");
      const allowed = budget[kind];
      const verdict = await database.transaction(async (tx) => {
        const scopes = [ALL, memberId];
        await tx
          .insert(payerDaySpend)
          .values(
            scopes.map((scope) => ({ day: TODAY, kind, scope, lamports: 0n }))
          )
          .onConflictDoNothing();
        // Both rows locked, in one order, so two at once neither pass
        // together nor wait on each other.
        const rows = await tx
          .select({
            scope: payerDaySpend.scope,
            lamports: payerDaySpend.lamports,
          })
          .from(payerDaySpend)
          .where(
            and(
              eq(payerDaySpend.day, TODAY),
              eq(payerDaySpend.kind, kind),
              inArray(payerDaySpend.scope, scopes)
            )
          )
          .orderBy(payerDaySpend.scope)
          .for("update");
        const spent = (scope: string) =>
          rows.find((row) => row.scope === scope)?.lamports ?? 0n;
        if (spent(ALL) + lamports > allowed.day) return "over_day" as const;
        if (spent(memberId) + lamports > allowed.member)
          return "over_member" as const;
        await tx
          .update(payerDaySpend)
          .set({ lamports: sql`${payerDaySpend.lamports} + ${lamports}` })
          .where(
            and(
              eq(payerDaySpend.day, TODAY),
              eq(payerDaySpend.kind, kind),
              inArray(payerDaySpend.scope, scopes)
            )
          );
        return "ok" as const;
      });
      void prune();
      if (verdict === "over_day")
        log(
          `${PAYER_ALERT_PREFIX} the day's total is reached: ${kind}; nothing more of it is paid until the day is over (UTC)`
        );
      else if (verdict === "over_member")
        log(`[payer-budget] a member's day is used up: ${kind}`);
      return verdict;
    },
  };
}

/** The settle job's ceiling for a day (see above). */
export type JobDayCeiling = {
  /**
   * Sets aside up to `lamports` of what is left of today's ceiling for one
   * run: what it set aside (0 where the day is used up), the ceiling, and
   * the day (UTC, `YYYY-MM-DD`) it was set aside on. Rejects where the
   * day's count can't be read.
   */
  setAside(
    lamports: bigint
  ): Promise<{ granted: bigint; ceiling: bigint; day: string }>;
  /** Gives back `lamports` a run set aside on `day` and didn't count. */
  giveBack(day: string, lamports: bigint): Promise<void>;
};

/** The settle job's ceiling of `ceiling` lamports a day, in `database` (see above). */
export function createJobDayCeiling(
  ceiling: bigint,
  database: Database = db
): JobDayCeiling {
  const prune = pruner(database);
  const jobOn = (day: SQL | string) =>
    and(
      eq(payerDaySpend.day, day),
      eq(payerDaySpend.kind, SETTLE_JOB_KIND),
      eq(payerDaySpend.scope, JOB)
    );
  return {
    async setAside(lamports) {
      if (lamports < 0n) throw new RangeError("Not an amount to set aside");
      const set = await database.transaction(async (tx) => {
        await tx
          .insert(payerDaySpend)
          .values({
            day: TODAY,
            kind: SETTLE_JOB_KIND,
            scope: JOB,
            lamports: 0n,
          })
          .onConflictDoNothing();
        const [row] = await tx
          .select({ day: payerDaySpend.day, lamports: payerDaySpend.lamports })
          .from(payerDaySpend)
          .where(jobOn(TODAY))
          .for("update");
        if (!row) throw new Error("The day's count isn't there");
        const left = ceiling - row.lamports;
        const taken = left <= 0n ? 0n : left < lamports ? left : lamports;
        if (taken > 0n)
          await tx
            .update(payerDaySpend)
            .set({ lamports: sql`${payerDaySpend.lamports} + ${taken}` })
            .where(jobOn(TODAY));
        return { granted: taken, day: row.day };
      });
      void prune();
      return { ...set, ceiling };
    },
    async giveBack(day, lamports) {
      if (lamports <= 0n) return;
      await database
        .update(payerDaySpend)
        .set({
          lamports: sql`greatest(${payerDaySpend.lamports} - ${lamports}, 0)`,
        })
        .where(jobOn(day));
    },
  };
}

let serverBudget: PayerBudget | undefined;

/** This server's payer budget: the settings' allowances (PAYER_BUDGET_SOL), in Bench's database. Made on first use. */
export function serverPayerBudget(): PayerBudget {
  serverBudget ??= createPayerBudget(serverEnv.PAYER_BUDGET);
  return serverBudget;
}
