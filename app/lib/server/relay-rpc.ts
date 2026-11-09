import "server-only";
import { createSolanaRpc, type Signature } from "@solana/kit";
import type { RelayRpc } from "./pull-key-relay";

/**
 * The relay's RPC calls against the server's RPC (SOLANA_RPC_URL, which may
 * carry an API key: callers never log its errors, which could name it).
 */
export function createRelayRpc(
  rpcUrl: string,
  options: { confirmTimeoutMs?: number; pollIntervalMs?: number } = {}
): RelayRpc {
  const rpc = createSolanaRpc(rpcUrl);
  const confirmTimeoutMs = options.confirmTimeoutMs ?? 45_000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  return {
    async simulate(transaction) {
      const { value } = await rpc
        .simulateTransaction(transaction, {
          encoding: "base64",
          sigVerify: true,
          commitment: "confirmed",
        })
        .send();
      return { err: value.err, logs: value.logs };
    },
    async send(transaction) {
      await rpc
        .sendTransaction(transaction, {
          encoding: "base64",
          // Simulated just before, with signature checks.
          skipPreflight: true,
          maxRetries: 5n,
        })
        .send();
    },
    async confirm(signature: Signature) {
      const deadline = Date.now() + confirmTimeoutMs;
      while (Date.now() < deadline) {
        const {
          value: [status],
        } = await rpc.getSignatureStatuses([signature]).send();
        if (
          status?.confirmationStatus === "confirmed" ||
          status?.confirmationStatus === "finalized"
        ) {
          return { err: status.err };
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      throw new Error("The transaction wasn't confirmed in time");
    },
  };
}
