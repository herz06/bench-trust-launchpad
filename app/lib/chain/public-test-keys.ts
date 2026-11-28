/**
 * Keys whose secrets are public: they may never be Bench's payer or its
 * approval key, on any cluster (the second review's H-26). The server
 * refuses to load one (app/lib/server/server-keys.ts), and the admin
 * scripts refuse to name one on the chain (scripts/set-approval-signer.ts,
 * scripts/set-bench-payer.ts). No server-only code: the scripts run
 * without the react-server condition.
 */
export const PUBLIC_TEST_KEYS: ReadonlyMap<string, string> = new Map([
  [
    // The program's golden test vectors sign their approvals with it. Its
    // secret is SHA-256 of the seed "bench-golden-vector-approval-key",
    // written out in anchor/programs/bench/tests/fixtures/vectors.json.
    "4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2",
    "the program's golden test vectors' approval key",
  ],
]);
