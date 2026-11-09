# Test fixtures

## `mpl_token_metadata.so`

Metaplex Token Metadata (`metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s`), the program `create_token` calls to create each token's metadata. The LiteSVM tests (`create_token.rs`) load it.

- **Source:** mainnet, dumped 2026-11-09 at slot 467,331,126 with `solana program dump metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so -um`.
- **Version:** last deployed in slot 380,725,176. The program has no upgrade authority, so it can't change and this copy can't go stale.
- **Size:** 793,991 bytes, in a 794,036-byte program-data account.
- **SHA-256:** `31f0a627dba051a938de650464e55cc5397a4be0fd496929c1f9cf02fe5e9011`

To check it against mainnet, dump it again and compare the hash.

Devnet's copy is a different, upgradeable build (1,295,389-byte program data), so devnet results can differ slightly from these tests.

## `vectors.json`

Golden vectors for the browser's passkey encoders, checked by `vectors.rs`.
