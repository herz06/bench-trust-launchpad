# Test fixtures

## `mpl_token_metadata.so`

Metaplex Token Metadata (`metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s`), the program `create_token` calls to create each token's metadata. The LiteSVM tests (`create_token.rs`) load it.

- **Source:** mainnet, dumped 2026-11-09 at slot 467,331,126 with `solana program dump metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so -um`.
- **Version:** last deployed in slot 380,725,176. The program has no upgrade authority, so it can't change and this copy can't go stale.
- **Size:** 793,991 bytes, in a 794,036-byte program-data account.
- **SHA-256:** `31f0a627dba051a938de650464e55cc5397a4be0fd496929c1f9cf02fe5e9011`

To check it against mainnet, dump it again and compare the hash.

Devnet's copy is a different, upgradeable build (1,295,389-byte program data), so devnet results can differ slightly from these tests.

## `cp_amm.so`

Meteora DAMM v2 (`cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`), the program `launch` calls to create each token's pool, lock the anchor and buy with the presale. The LiteSVM tests (`launch.rs`) load it.

- **Source:** mainnet, dumped 2026-11-09 at slot 467,460,745 with `solana program dump cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG cp_amm.so -um`.
- **Version:** last deployed in slot 457,080,014. The program is upgradeable (authority `JADaUV8kvDpDbJr55wxXJHVaBS3VCj8thZZHjfeuCVLd`), so this copy can go stale.
- **Size:** the dump is 2,174,352 bytes, the program-data account's whole capacity. This file is the dump cut at the end of the ELF (the section headers' end): 1,430,792 bytes. The 743,560 bytes after it are zero padding.
- **SHA-256:** `ca7a32627e284798de74eab2c8c3fe5c904c02b282f93a3314d5ad5bc92e5a67` (this file); `967ff9fb161eec2e62f66d2c899100739fb747c445f697b8625c86b31b9a2022` (the dump).

To check it against mainnet, dump it again and compare the dump's hash.

Devnet runs a different build (last deployed in slot 503,166,267; dump 1,559,448 bytes, ELF 1,430,800 bytes). The launch tests passed against it too on 2026-11-09, with 4–8k more compute units.

## `damm_config_devnet.bin`

Bench's dedicated DAMM v2 config on devnet (`63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu`): the account's 328 bytes. Its pool creator authority (bytes 40–72) is the PDA `["damm_pool_creator"]` of Bench's program ID, `5NAH9zuXNgyTFxGutqkHb9JmAhPpKsu5RVAcaAk8ejWR`. The launch tests place it at its devnet address, owned by DAMM v2.

- **Source:** devnet, dumped 2026-11-09 at slot 520,510,429 with `solana account 63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu -ud --output-file damm_config_devnet.bin`.
- **SHA-256:** `30951d0a1b414aa3824529f7cf662c5eb15fd9076d757569372e7ba95a814347`

## `vectors.json`

Golden vectors for the browser's passkey encoders, checked by `vectors.rs`.

## `quote.vectors.json`

Golden vectors for the browser's trade quote (`app/lib/trade/quote.ts`): 523 trades on Bench tokens' pools, made in LiteSVM against `cp_amm.so` above with `swap2` in its exact-in mode. Each holds the pool account as it stood just before the trade and what the program then did: what the trader received, the fee and the price afterwards, or the error it refused with.

- **Written and checked by** `quote_vectors.rs`, which fails if the committed file isn't what it would write. Regenerate with `BENCH_WRITE_VECTORS=1 cargo test --test quote_vectors`.
- **Read by** `app/lib/trade/quote.test.ts`, which must reproduce every fill and every refusal, and `app/lib/market/numbers.test.ts`, which takes a few pool accounts at the bottom of a range from it.
- The file names the hash of the `cp_amm.so` it was made against: when that fixture is replaced, regenerate.
