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

To check it against mainnet: `bun scripts/ci/live-programs.ts [rpc-url]` (the weekly "Live mainnet programs" workflow runs it), or dump it again and compare the dump's hash.

Devnet runs a different build (last deployed in slot 503,166,267; dump 1,559,448 bytes, ELF 1,430,800 bytes). The launch tests passed against it too on 2026-11-09, with 4–8k more compute units.

## `damm_config_devnet.bin`

Bench's dedicated DAMM v2 config on devnet (`63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu`): the account's 328 bytes. Its pool creator authority (bytes 40–72) is the PDA `["damm_pool_creator"]` of Bench's program ID, `5NAH9zuXNgyTFxGutqkHb9JmAhPpKsu5RVAcaAk8ejWR`. The launch tests place it at its devnet address, owned by DAMM v2.

- **Source:** devnet, dumped 2026-11-09 at slot 520,510,429 with `solana account 63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu -ud --output-file damm_config_devnet.bin`.
- **SHA-256:** `30951d0a1b414aa3824529f7cf662c5eb15fd9076d757569372e7ba95a814347`

## `dlmm_pro.so`

Meteora DLMM Pro (`dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`), the program the `dlmm_` instructions call (`docs/dlmm-pro.md`). The LiteSVM tests (every `dlmm_*.rs` file and the `dlmm_` cases of `substitution.rs`) load it.

- **Source:** mainnet, 2026-11-20: read at slot 471,781,241 from the program-data account `2DWGYwAUkcKYKNiHcoH17ZA3VcYDrwUHd6LYeDXdTcNz` in slices over the public RPC, and dumped whole at slot 471,781,491 with `solana program dump dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n dlmm_pro.so` over a second RPC: the same bytes.
- **Version:** last deployed in slot 465,954,434. The program is upgradeable (authority `JADaUV8kvDpDbJr55wxXJHVaBS3VCj8thZZHjfeuCVLd`, the authority of DAMM v2 too), so this copy can go stale.
- **Size:** 1,552,520 bytes. The dump ends where the ELF ends (the section headers' end), so this file is the dump as it is.
- **SHA-256:** `b33b1439be71e57f069a04d19c5158b80875ffc21b314dd405ff85475615d823`

To check it against mainnet: `bun scripts/ci/live-programs.ts [rpc-url]` reads the program from a cluster and compares it with this file (it sends nothing; the weekly "Live mainnet programs" workflow runs the same). Or dump it again (`solana program dump dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n dlmm_pro.so -um`) and compare the hash.

Devnet runs another build (last deployed in slot 510,944,085; its ELF ends at 1,830,688 bytes, the last non-zero byte at 1,830,673; SHA-256 of the ELF `e9c36377e00eb2317df16c81180e7b922ae0c82bc76b8be5880934c0f98dd9d9`). The tests of 2026-11-19 and 20 (`spike/scripts/20-dlmm-pro-pull.ts`, `21-dlmm-pro-program.ts`) found the two behaving alike, and so did Bench's own tests on 2026-11-21: `DLMM_PRO_SO=<a dump cut at the ELF's end> cargo test -p bench` runs them against it (`docs/dlmm-pro.md`, section 2, item 6).

**Bench's config isn't a fixture.** Only Meteora can create a config. The tests write the one account that takes, an operator's (`["operator", key]`: the key, then the permission bits, here bit 0, "create configs"), and then call DLMM Pro's own `create_dynamic_config` for the PDA `["dlmm_pool_creator"]` of Bench's program ID, with no permission bits and no partner share (`common/dlmm.rs`). Meteora's devnet config joins as a fixture once it exists.

## `dlmm_math.vectors.json`

What Meteora's SDK (`@meteora-ag/dlmm-pro-sdk` 0.1.3, pinned in `spike/`) works out for the program's own port of DLMM Pro's price grid (`src/instructions/dlmm/math.rs`) and for the pool Bench creates: 661 tick prices, 669 tick array indexes, 25 templates (a starting market cap and a tick spacing each: the floor tick, its price, the top, the access rule's target, the fee step, the two tick arrays), the bytes of `initialize_pool_with_dynamic_config` for the two planned pools, the fee bytes, what the pull's temporary order takes, the SOL a position holds at 544 prices and liquidities, and the liquidity that 34 token amounts make from the floor up. The file says for each value which of the SDK's functions gave it.

- **Written by** `spike/scripts/22-dlmm-vectors.ts`, together with the app's own vectors (`app/lib/dlmm/sdk-parity.vectors.json`); `--check` fails if either file isn't what it writes. It reaches no chain and reads no key.
- **Read by** the unit tests in `src/instructions/dlmm/math.rs` and `create_pool.rs`, which must reproduce every value and the pool's bytes, and by `dlmm_settings.rs` and `dlmm_launch.rs`, which hold the instructions against it.
- The file names the SDK's version and the hash of its interface file (`anchor/idls/dlmm_pro.json`): when the pin moves, regenerate.

## `dlmm.vectors.json`

What the real DLMM Pro did for pools Bench's program created, written down for everything that must agree with it: 9 launches, 29 trades (landed, with DLMM Pro's own swap event and its bytes, or refused, with DLMM Pro's error), 5 fee claims, 11 pulls, and every call Bench's instructions make into DLMM Pro for 8 instructions (accounts in order, data). Each with the pool, its two tick arrays and the program's position as they stood just before. The file's `about` field describes every part.

- **Written by** `dlmm_vectors.rs` from Bench's program and `dlmm_pro.so` in LiteSVM (`BENCH_WRITE_VECTORS=1 cargo test --test dlmm_vectors`). Nothing in it is worked out by the test: amounts are what token accounts gained or lost, the rest is the two programs' own events. Owners, mints, the recorded calls' fee payer and the operator behind Bench's config come from fixed seeds, so the file is the same on every run, and the test fails if the committed file isn't current.
- **Read by** `app/lib/dlmm`'s tests, which must get every number from the accounts alone, and by `spike/scripts/23-dlmm-recorded.ts`, which holds the accounts, the trades and the calls against Meteora's SDK.
- After a change to the program's DLMM Pro code or a new `dlmm_pro.so`, regenerate it and read the difference: it is what changed for a trader, an owner or a page.

## `vectors.json`

Golden vectors for the browser's passkey encoders, checked by `vectors.rs`.

## `quote.vectors.json`

Golden vectors for the browser's trade quote (`app/lib/trade/quote.ts`): 523 trades on Bench tokens' pools, made in LiteSVM against `cp_amm.so` above with `swap2` in its exact-in mode. Each holds the pool account as it stood just before the trade and what the program then did: what the trader received, the fee and the price afterwards, or the error it refused with.

- **Written and checked by** `quote_vectors.rs`, which fails if the committed file isn't what it would write. Regenerate with `BENCH_WRITE_VECTORS=1 cargo test --test quote_vectors`.
- **Read by** `app/lib/trade/quote.test.ts`, which must reproduce every fill and every refusal, and `app/lib/market/numbers.test.ts`, which takes a few pool accounts at the bottom of a range from it.
- The file names the hash of the `cp_amm.so` it was made against: when that fixture is replaced, regenerate.
