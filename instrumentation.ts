/**
 * What each server process does once, before it takes its first request
 * (Next's `register()`, node_modules/next/dist/docs/01-app/02-guides/
 * instrumentation.md). It checks where a browser's address comes from
 * (app/lib/server/client-address.ts; the passkey review's finding 3): in
 * production without CLIENT_ADDRESS_HEADER the process doesn't start. Then
 * it checks Bench's server keys (app/lib/server/server-keys.ts; the second
 * review's H-26). A process whose keys are refused doesn't start:
 * - in production, without both bench_payer and the approval key;
 * - anywhere, with one key in both roles, a key whose secret is public
 *   (the program's test vectors'), or a key file that doesn't load.
 * In development a key that isn't configured isn't an error.
 *
 * Neither key signs before the program's global settings on the chain name
 * it: that is checked before the first signature, not here, so a process
 * starts while the chain can't be read, and signs once it can.
 *
 * Node.js only: the edge runtime holds no key. `next build` doesn't call
 * this (Next skips it while it builds).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [
    { checkClientAddressAtStart },
    { serverEnv },
    { checkKeysAtServerStart },
  ] = await Promise.all([
    import("./app/lib/server/client-address"),
    import("./app/lib/server/env"),
    import("./app/lib/server/server-keys-start"),
  ]);
  checkClientAddressAtStart({
    NODE_ENV: serverEnv.NODE_ENV,
    CLIENT_ADDRESS: serverEnv.CLIENT_ADDRESS,
  });
  await checkKeysAtServerStart();
}
