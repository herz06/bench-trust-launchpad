import "server-only";
import { approvalSigner } from "./approval-signer";
import { benchPayer } from "./bench-payer";
import { serverEnv } from "./env";
import { checkServerKeysAtStart } from "./server-keys";

/**
 * The server's check of its keys at start (instrumentation.ts, Next's
 * `register()`, before the first request; server-keys.ts says why): the
 * keys it will sign with, loaded by their own loaders, so a key that
 * passes here is the one each route gets. Throws, which stops the server,
 * for what server-keys.ts refuses. One line in the log, which names roles,
 * never a key.
 */
export async function checkKeysAtServerStart(): Promise<void> {
  const keys = await checkServerKeysAtStart(
    {
      NODE_ENV: serverEnv.NODE_ENV,
      BENCH_PAYER_KEYPAIR_PATH: serverEnv.BENCH_PAYER_KEYPAIR_PATH,
      APPROVAL_SIGNER_KEYPAIR_PATH: serverEnv.APPROVAL_SIGNER_KEYPAIR_PATH,
    },
    { payer: benchPayer, approval: approvalSigner }
  );
  console.info(
    `[server-keys] ${keys.payer ? "bench_payer" : "no bench_payer"} and ${keys.approval ? "the approval key" : "no approval key"} loaded; neither signs before the program's settings on the chain name them`
  );
}
