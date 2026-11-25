# Test fixtures

## `mpl_token_metadata.so`

Metaplex Token Metadata (`metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s`), the program `create_token` calls to create each token's metadata. The LiteSVM tests (`create_token.rs`) load it.

- **Source:** mainnet, dumped 2026-11-09 at slot 467,331,126 with `solana program dump metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so -um`.
- **Version:** last deployed in slot 380,725,176. The program has no upgrade authority, so it can't change and this copy can't go stale.
- **Size:** 793,991 bytes, in a 794,036-byte program-data account.
- **SHA-256:** `31f0a627dba051a938de650464e55cc5397a4be0fd496929c1f9cf02fe5e9011`

To check it against mainnet, dump it again and compare the hash.

Devnet's copy is a different, upgradeable build (1,295,389-byte program data), so devnet results can differ slightly from these tests.

## Gone with DAMM v2

Release B took Meteora DAMM v2 out of the program, and four files went with it: `cp_amm.so` (DAMM v2's program), `damm_config_devnet.bin` (Bench's dedicated DAMM v2 config on devnet), and `quote.vectors.json` and `pull.vectors.json` (DAMM v2's recorded trades and pulls, last written and checked by `quote_vectors.rs` and `pull_vectors.rs`). Nothing read them any more. The last commit that has them is `05e3d96`: this file there says how the first three were taken and what they held, and `docs/docs-index.md` describes `pull.vectors.json` ("Real pulls, to the lamport").

## `dlmm_pro.so`

Meteora DLMM Pro (`dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n`), the program the `dlmm_` instructions call (`docs/dlmm-pro.md`). The LiteSVM tests (every `dlmm_*.rs` file and the `dlmm_` cases of `substitution.rs`) load it.

- **Source:** mainnet, 2026-11-20: read at slot 471,781,241 from the program-data account `2DWGYwAUkcKYKNiHcoH17ZA3VcYDrwUHd6LYeDXdTcNz` in slices over the public RPC, and dumped whole at slot 471,781,491 with `solana program dump dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n dlmm_pro.so` over a second RPC: the same bytes.
- **Version:** last deployed in slot 465,954,434. The program is upgradeable (authority `JADaUV8kvDpDbJr55wxXJHVaBS3VCj8thZZHjfeuCVLd`, the authority of DAMM v2 too), so this copy can go stale.
- **Size:** 1,552,520 bytes. The dump ends where the ELF ends (the section headers' end), so this file is the dump as it is.
- **SHA-256:** `b33b1439be71e57f069a04d19c5158b80875ffc21b314dd405ff85475615d823`

To check it against mainnet: `bun scripts/ci/live-programs.ts [rpc-url]` reads the program from a cluster and compares it with this file (it sends nothing; the weekly "Live mainnet programs" workflow runs the same). Or dump it again (`solana program dump dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n dlmm_pro.so -um`) and compare the hash.

Devnet runs another build (last deployed in slot 510,944,085; its ELF ends at 1,830,688 bytes, the last non-zero byte at 1,830,673; SHA-256 of the ELF `e9c36377e00eb2317df16c81180e7b922ae0c82bc76b8be5880934c0f98dd9d9`). The tests of 2026-11-19 and 20 (`spike/scripts/20-dlmm-pro-pull.ts`, `21-dlmm-pro-program.ts`) found the two behaving alike, and so did Bench's own tests on 2026-11-21: `DLMM_PRO_SO=<a dump cut at the ELF's end> cargo test -p bench` runs them against it (`docs/dlmm-pro.md`, section 2, item 6).

**No config is a fixture.** Bench's pools on DLMM Pro are launch pools, which need none: a test's pool is created by DLMM Pro itself, through Bench's program, from the two mints (`common/dlmm.rs`).

## `dlmm_math.vectors.json`

What Meteora's SDK (`@meteora-ag/dlmm-pro-sdk` 0.1.3, pinned in `spike/`) works out for the program's own port of DLMM Pro's price grid (`src/instructions/dlmm/math.rs`) and for the pool Bench creates: 661 tick prices, 669 tick array indexes, 25 templates (a starting market cap and a tick spacing each: the floor tick, its price, the top, the access rule's target, the fee step, the two tick arrays), the bytes and the 19 accounts of `initialize_launch_pool` for the two planned pools, four launch pool addresses, the fee bytes, what the pull's temporary order takes, the SOL a position holds at 544 prices and liquidities, and the liquidity that 34 token amounts make from the floor up. The file says for each value which of the SDK's functions gave it.

- **Written by** `spike/scripts/22-dlmm-vectors.ts`, together with the app's own vectors (`app/lib/dlmm/sdk-parity.vectors.json`); `--check` fails if either file isn't what it writes. It reaches no chain and reads no key.
- **Read by** the unit tests in `src/instructions/dlmm/math.rs` and `create_pool.rs`, which must reproduce every value and the pool's bytes, and by `dlmm_settings.rs` and `dlmm_launch.rs`, which hold the instructions against it, and by `dlmm_outsiders.rs`, whose stranger sends the planned pool's bytes.
- The file names the SDK's version and the hash of its interface file (`anchor/idls/dlmm_pro.json`): when the pin moves, regenerate.

## `dlmm.vectors.json`

What the real DLMM Pro did for pools Bench's program created, written down for everything that must agree with it: 9 launches, 29 trades (landed, with DLMM Pro's own swap event and its bytes, or refused, with DLMM Pro's error), 5 fee claims, 11 pulls, and every call Bench's instructions make into DLMM Pro for 8 instructions (accounts in order, data). Each with the pool, its two tick arrays and the program's position as they stood just before. The file's `about` field describes every part.

- **Written by** `dlmm_vectors.rs` from Bench's program and `dlmm_pro.so` in LiteSVM (`BENCH_WRITE_VECTORS=1 cargo test --test dlmm_vectors`). Nothing in it is worked out by the test: amounts are what token accounts gained or lost, the rest is the two programs' own events. Owners, mints, the recorded calls' fee payer and the operator behind Bench's config come from fixed seeds, so the file is the same on every run, and the test fails if the committed file isn't current.
- **Read by** `app/lib/dlmm`'s tests, which must get every number from the accounts alone, and by `spike/scripts/23-dlmm-recorded.ts`, which holds the accounts, the trades and the calls against Meteora's SDK.
- After a change to the program's DLMM Pro code or a new `dlmm_pro.so`, regenerate it and read the difference: it is what changed for a trader, an owner or a page.

## `vectors.json`

Golden vectors for the browser's passkey encoders, checked by `vectors.rs`.

## Devnet's accounts (`devnet_*.bin`)

Seven accounts of Bench's program on devnet (`5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t`, the tests' program ID), dumped whole on 2026-11-24 while devnet ran the build before release B. Release B upgrades that program in place, so these are the bytes it inherits. `devnet_accounts.rs` places each at its devnet address (every stored bump is the canonical one there) and holds that each reads with this build's types, field for field, and works as the dump has it.

| File                                    | Account                                                                                                              | Address                                        | Bytes | SHA-256                                                            |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----- | ------------------------------------------------------------------ |
| `devnet_global_old_switch_dlmm_pro.bin` | `Global`, after the previous build's switch moved new launches to DLMM Pro (byte 345 = 1)                            | `FZ3Vffa8Wo4JwkuXiU9YVifr7twirfJ9BoxCZ5GDzHWm` | 362   | `d47f776cd65e423ea1fdbe7632b4265634f3df4ad04e68f43f3aab05588c1bc5` |
| `devnet_global_old_switch_damm_v2.bin`  | `Global`, the same account before that (byte 345 = 0); the only byte that differs                                    | `FZ3Vffa8Wo4JwkuXiU9YVifr7twirfJ9BoxCZ5GDzHWm` | 362   | `6f7b845742c51a55dab2fda6a3c5d768a1ab80491b7395970f83ab126b29751b` |
| `devnet_dlmm_settings.bin`              | the template (`DlmmSettings`): 100 SOL at tick spacing 32, floor tick -53,472, order 0.001 SOL: the planned template | `GJPqL64Hs7k8o8yDKDkgpDUQbVfEQnkZ7tKLG3hSwGob` | 143   | `73c830851240d02a6e42e7752be77d55c050471351b3862f5a3b9f9a81f43b03` |
| `devnet_tt16_token_state.bin`           | TT 16's `TokenState` (live)                                                                                          | `EeqZTccokaD9gLeYLzDraoHvqctffL6f12uvRHMHJpMG` | 152   | `c6e67d50e347bdc257032e060b6e289adbfb578f0ade75b34285a5eff68da047` |
| `devnet_tt16_launch_record.bin`         | TT 16's `LaunchRecord`: launched on DAMM v2 (`amm` 0), pulled twice                                                  | `BiRLS9aHhNQodXGvzvcAdN84ar8dHMV8w9grKbovHueg` | 191   | `e5c2c50c6437468e028f46cfda4bbedb717a7e9467f520fea07a07ee75421d4b` |
| `devnet_tt35_dlmm_pool.bin`             | TT 35's `DlmmPool`: launched on DLMM Pro by the previous build                                                       | `BHvhtG3xMTFzpmjNfQAMjw7VkWqe6xwcM4NUeFxARikL` | 413   | `16407c58e51b224d68c8a6a05447dbb9f4267f66830181699fa5d9173f6bfc0c` |
| `devnet_tt35_launch_record.bin`         | TT 35's `LaunchRecord` (`amm` 1), pulled four times                                                                  | `2H2Rm4pawfeZEHkEGa9Lj819WXCwWzRfSjVvdhmmzKS9` | 191   | `25dd917b8ee4c9e43aa7ec880e34d72e1e623973a1587b8ccfe716b351bc1e66` |

- `Global`: launches open, the template not frozen; the 76 bytes that are `retired` now hold DAMM v2's config (`63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu`) and its template for 100 SOL (M0, the starting price, the launch liquidity, M0's own fee step 15,970), and byte 345 is `retired_switch`. The tests hold that no admin instruction changes them.
- TT 16 (mint `Q2NwkHV8ygL2WyPdSMFEQAEpsS9SWNW5LotbYhYE9Hb`) is one of devnet's retired tokens: it has no DLMM Pro record, and the pull, the claim and the collection refuse it.
- TT 35 (mint `14458VC4ipnNrgFLH2q96ezoggQX23pUUPgBuC7RXiHS`): its DLMM Pro record names the accounts this build derives for its mint.
- The test replaces devnet's admin in `Global` with its own key to send admin instructions, and gives TT 16's token state its own owner to sign the pull and the claim: it holds no key of devnet's. Every other byte is the dump's.
- To read them again: `solana account <address> -ud --output-file <file>` for each address above.
