# Requirement: Our Token Is Always Token A

**Status:** DECIDED. Affects token creation, pool creation, position placement, the price drop after a pull, indexing and charts.

**Rule:** in every pool, our token is **token A** and wrapped SOL (WSOL, mint `So11111111111111111111111111111111111111112`) is **token B**. Implement both measures below; together they make the order correct whether or not the AMM sorts mints.

## What to implement

1. **Grind the mint address.** At token creation, generate mint keypairs until the mint's **raw 32 bytes** sort before WSOL's raw bytes. WSOL's bytes start with `0x06 0x9b`, so roughly 2–3% of random keys qualify: about 40 attempts on average. Compare raw bytes, **not** base58 strings; they sort differently. Tokens are created automatically at the owner's first connection (or in the go-live job), so the grinding happens then.
2. **The program rejects any other mint.** `create_token` MUST fail if the mint's bytes don't sort before WSOL.
3. **Pass roles explicitly** when creating the DAMM v2 pool: our mint as token A (base), WSOL as token B (quote). DAMM v2 derives the pool address from the sorted mints; with measure 1 the sorted order and the roles always agree. DAMM v2 keeps A and B as passed, without sorting, for customizable pools and for dynamic configs **[VERIFIED on devnet 2026-11-08: a mint that sorts after WSOL was accepted as token A in both (`spike/scripts/01-concentrated-pool.ts`, `spike/scripts/12-config-pool.ts`)]**.

With every token as token A, there is one code path for positions, the price drop, indexing and charts. Don't add branches for a token B case.

## Why it matters

A pool stores its price as "token B per 1 token A". If our token were token B, everything would flip:

| Our token is | Pool price means | Buying our token moves the pool price | Token-only position sits | Display price |
|---|---|---|---|---|
| **A** (required) | SOL per token | up | above the current price | `pool_price` |
| B (must never happen) | tokens per SOL | down | below the current price | `1 / pool_price` |

A wrong order would put positions on the wrong side, invert every price in the UI and the indexer, reverse the price drop after a pull, and break "same SOL → same price" across tokens.

## Acceptance criteria

- [x] Confirmed on devnet how DAMM v2 assigns A and B (sorted or as passed): as passed, for customizable pools and for dynamic configs (2026-11-08).
- [x] Mint grinding at token creation; the program rejects mints that don't sort before WSOL (built 2026-11-09: the backend's `grindMint` compares raw bytes; `create_token` refuses with `MintNotBeforeWsol`, covered by the LiteSVM tests, and the read-back checks the order again).
- [x] The launch position is token-only, above the current price (built 2026-11-10: `launch` creates the pool at the template's starting price with the whole supply as token A and no SOL, and passes the mint as token A and WSOL as token B; the LiteSVM tests and the read-back of three launches on devnet check both mints and the price).
- [ ] The price-drop swap after a pull moves the price down toward the start.
- [x] Bench's market routes report every price as SOL per token (built 2026-11-11, step 8: there is no indexer of swaps; the routes read the pool, `app/lib/market/numbers.ts`, and leave out a token whose pool doesn't have it as token A and WSOL as token B. On devnet the five live tokens' prices are the ones Meteora's SDK works out, to 15 decimal places).
- [ ] UI, chart and market cap show the normal price for every token (USD via a SOL/USD feed where shown). The routes give every figure in dollars and in SOL; the chart is Birdeye's embedded widget, first seen with Bench's own pools on mainnet (`docs-index.md`, step 8).
- [ ] Devnet test: no token ever ends up as token B.
