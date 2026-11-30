/**
 * The hash of each public cluster's first block: what `getGenesisHash`
 * answers there and on no other chain. A chain on this machine has one of
 * its own, so only the public clusters are named. No server-only code: the
 * server's check at start (app/lib/server/server-keys-start.ts) and the
 * scripts share it.
 */
export const CLUSTER_GENESIS_HASHES = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  mainnet: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
} as const;
