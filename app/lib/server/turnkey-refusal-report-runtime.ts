import "server-only";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { getSessionUser } from "./session";
import {
  lineBudget,
  type RefusalReportDependencies,
} from "./turnkey-refusal-report";
import { memberWalletDetails } from "./wallets";

/**
 * POST /api/turnkey/refused's dependencies for this server: the member from
 * their session, their sub-organization from their wallet row (decrypted in
 * memory, only its id kept), and the alert into the server's log.
 */

/**
 * A member's reports: 10 in 10 minutes. A page reports each kind and call
 * at most once a minute (../turnkey/refusal-report.ts), so this holds a
 * member's few pages, and stops a script.
 */
export const allowRefusalReport = createRateLimiter(10, 10 * 60_000);

/** All members' reports together: at most 120 lines a minute in this process's log. */
const alertLine = lineBudget((line) => console.error(line), 120);

export const refusalReportDependencies: RefusalReportDependencies = {
  sameOrigin: isSameOrigin,
  sessionUser: getSessionUser,
  allow: allowRefusalReport,
  subOrganizationOf: async (memberId) =>
    (await memberWalletDetails(memberId))?.turnkeySubOrganizationId ?? null,
  alert: alertLine,
};
