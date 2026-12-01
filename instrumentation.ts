/**
 * What each server process does once, before it takes its first request
 * (Next's `register()`, node_modules/next/dist/docs/01-app/02-guides/
 * instrumentation.md). It reads the settings, which a production build
 * started with another NODE_ENV refuses (app/lib/server/env.ts; the
 * verification round's N-25). It checks where a browser's address comes
 * from (app/lib/server/client-address.ts; the passkey review's finding 3):
 * in production without CLIENT_ADDRESS_HEADER the process doesn't start.
 * Then it checks Bench's server keys (app/lib/server/server-keys.ts; the
 * second review's H-26). A process whose keys are refused doesn't start:
 * - in production, without both bench_payer and the approval key;
 * - anywhere, with one key in two roles (the uploader's included), a key
 *   whose secret is public (the program's test vectors'), a key file that
 *   doesn't load, or one where Next serves files.
 * In development a key that isn't configured isn't an error. Then Turnkey's
 * API key (app/lib/server/turnkey-api-key.ts; R-H-07): in production its
 * file must load, lie where Next serves no file (the follow-up round's
 * 04-3) and be the pair named. Last, in production, the database role it
 * connects as: never a superuser or the tables' owner, always a member of
 * bench_app (server-keys-start.ts; N-25). A database that doesn't answer
 * in three tries stops the process too, rather than let it serve unchecked
 * (the follow-up round's 04-14); the host starts it again. And which chain
 * its RPC is (server-keys-start.ts: checkClusterAtStart; since 2026-11-30):
 * the RPC's genesis hash must be the cluster's that SOLANA_CLUSTER names,
 * the browser's RPC's too, because that name decides whether pulls and
 * large trades leave privately. Another chain stops the process; so does,
 * on mainnet and in production, an RPC that doesn't answer in three tries.
 *
 * Last, once every check has passed, the alerts (app/lib/server/alerts.ts;
 * docs/docs-index.md, step 26): from then on every line this process logs
 * with an alert's marker is mailed to ALERT_EMAILS, which production must
 * name (env.ts). Without the setting nothing is tapped.
 *
 * Neither server key signs before the program's global settings on the
 * chain name it: that is checked before each role's signature, not here.
 * Until 2026-11-30 a process therefore started while the chain couldn't be
 * read at all; since the check of the chain above, a production process
 * waits for its RPC, as it waits for its database.
 *
 * Node.js only: the edge runtime holds no key. `next build` doesn't call
 * this (Next skips it while it builds).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [
    { installServerAlerts },
    { checkClientAddressAtStart },
    { serverEnv },
    { checkClusterAtStart, checkDatabaseRoleAtStart, checkKeysAtServerStart },
    { checkTurnkeyKeyAtStart },
  ] = await Promise.all([
    import("./app/lib/server/alerts-runtime"),
    import("./app/lib/server/client-address"),
    import("./app/lib/server/env"),
    import("./app/lib/server/server-keys-start"),
    import("./app/lib/server/turnkey-api-key"),
  ]);
  checkClientAddressAtStart({
    NODE_ENV: serverEnv.NODE_ENV,
    CLIENT_ADDRESS: serverEnv.CLIENT_ADDRESS,
  });
  await checkKeysAtServerStart();
  if ((await checkTurnkeyKeyAtStart()) === "loaded")
    console.info("[turnkey] the server's API key loaded");
  await checkDatabaseRoleAtStart();
  // The browser's RPC too: members' own trades go through it.
  await checkClusterAtStart({ browser: true });
  // From here on, what this server logs as an alert is mailed.
  await installServerAlerts(serverEnv);
}
