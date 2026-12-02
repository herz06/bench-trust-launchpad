/**
 * Settings for the server modules' tests. Every test file imports this first:
 * env.ts reads the environment once per process, so all files share one set.
 * Dev mocks on, a fixed test encryption key, a server RPC URL that stands for
 * a secret (it must never show up in a response), the fake Turnkey
 * organization in place of the real one, the fake permanent storage in
 * place of Arweave, and no Birdeye or CoinGecko key, so that no test asks
 * either.
 */
export const TEST_FOUNDER_X_USER_ID = "fake_founder";
/** Bench's own test accounts for the trial launch, in the tests' settings (TRIAL_X_USER_IDS). */
export const TEST_TRIAL_X_USER_IDS = ["fake_trial_one", "fake_trial_two"];
export const TEST_APP_ORIGIN = "http://localhost:3002";
export const TEST_WALLET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
  "base64"
);
export const SECRET_RPC_URL =
  "https://rpc.example.com/?api-key=secret-test-key";

Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://unused@localhost:5433/unused",
  BENCH_DEV_MOCKS: "1",
  WALLET_ENCRYPTION_KEY: TEST_WALLET_ENCRYPTION_KEY,
  SOLANA_CLUSTER: "localnet",
  SOLANA_RPC_URL: SECRET_RPC_URL,
  PUBLIC_SOLANA_RPC_URL: "",
  BENCH_PAYER_KEYPAIR_PATH: "",
  PASSKEY_RP_ID: "localhost",
  PASSKEY_ORIGIN: "http://localhost:3002",
  APP_URL: TEST_APP_ORIGIN,
  TURNKEY_FAKE: "1",
  PERMANENT_STORAGE_FAKE: "1",
  METADATA_UPLOADER_KEYPAIR_PATH: "",
  APPROVAL_SIGNER_KEYPAIR_PATH: "",
  BIRDEYE_API_KEY: "",
  COINGECKO_API_KEY: "",
  RESEND_API_KEY: "",
  MAIL_FROM: "",
  TWITTERAPI_IO_KEY: "",
  FOUNDER_X_USER_IDS: TEST_FOUNDER_X_USER_ID,
  TRIAL_X_USER_IDS: TEST_TRIAL_X_USER_IDS.join(","),
});
