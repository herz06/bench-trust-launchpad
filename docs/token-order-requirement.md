# Requirement: Our Token Is Always Token X

**Status:** DECIDED. Affects token creation, pool creation, position placement, the price drop after a pull, indexing and charts.

**Rule:** in every pool, our token is **token X** and wrapped SOL (WSOL, mint `So11111111111111111111111111111111111111112`) is **token Y**. Implement both measures below; together they make the order correct whether or not the AMM sorts mints.

## What to implement

1. **Grind the mint address.** At token creation, generate mint keypairs until the mint's **raw 32 bytes** sort before WSOL's raw bytes. WSOL's bytes start with `0x06 0x9b`, so roughly 2–3% of random keys qualify: about 40 attempts on average. Compare raw bytes, **not** base58 strings; they sort differently. Tokens are created automatically at the owner's first connection (or in the go-live job), so the grinding happens then.
2. **The program rejects any other mint.** `create_token` MUST fail if the mint's bytes don't sort before WSOL.
3. **Pass roles explicitly** when creating the DLMM Pro pool: our mint as token X, WSOL as token Y. A pool's address through Bench's config follows from the config and the two mints, the larger first (the SDK's `derivePool`), so with measure 1 it is always `["pool", Bench's config, WSOL, our mint]`, and the program takes no other account as the token's pool (`dlmm-pro.md`, section 2, item 2; since 2026-12-10, before that the launch pool `["l_pool", WSOL, our mint]`). The first step reads the created pool back and refuses it unless its token X is the token's mint and its token Y wrapped SOL. What DLMM Pro would do with a mint that sorts after WSOL was never tried: measure 2 leaves no such mint.

With every token as token X, there is one code path for positions, the price drop, indexing and charts. Don't add branches for a token Y case.

## Why it matters

A pool stores its price as "token Y per 1 token X". If our token were token Y, everything would flip:

| Our token is | Pool price means | Buying our token moves the pool price | Token-only position sits | Display price |
|---|---|---|---|---|
| **X** (required) | SOL per token | up | above the current price | `pool_price` |
| Y (must never happen) | tokens per SOL | down | below the current price | `1 / pool_price` |

A wrong order would put positions on the wrong side, invert every price in the UI and the indexer, reverse the price drop after a pull, and break "same SOL → same price" across tokens.

## Acceptance criteria

- [x] DLMM Pro takes X and Y as Bench passes them: every launch of Bench's program, in LiteSVM and on devnet (TT 35 and TT 36, 2026-11-24), read the pool back with the token's mint as token X and wrapped SOL as token Y (`dlmm_create_pool`'s read-back).
- [x] Mint grinding at token creation; the program rejects mints that don't sort before WSOL (built 2026-11-09: the backend's `grindMint` compares raw bytes; `create_token` refuses with `MintNotBeforeWsol`, covered by the LiteSVM tests, and the read-back checks the order again).
- [x] The launch position is token-only, from the floor up (built in step 11: `dlmm_create_pool` creates the pool, through Bench's config since 2026-12-10, at the floor's price and passes the mint as token X and WSOL as token Y, and `dlmm_launch` puts the whole supply into the position, tokens only; the first step's read-back checks the two mints and the floor: `dlmm-pro.md`, section 2, items 2 and 5).
- [x] The pull's sale moves the price down to the start: on DLMM Pro it ends exactly on the floor's tick (verified on devnet 2026-11-24 with TT 35's two full pulls: `docs-index.md`, step 12).
- [x] Bench's market routes report every price as SOL per token (built 2026-11-11, step 8: there is no indexer of swaps; the routes read the pool, `app/lib/market/numbers.ts`, and leave out a token whose pool doesn't have it as token A and WSOL as token B. On devnet the five live tokens' prices are the ones Meteora's SDK works out, to 15 decimal places).
- [x] UI, chart and market cap show the normal price for every token (USD via a SOL/USD feed where shown). The routes give every figure in dollars and in SOL; the chart is GeckoTerminal's (`docs-index.md`, step 61). **Seen on mainnet 2026-12-14** with the three test tokens: each is the pool's base token there, priced in SOL per token (0.00000477 SOL, the chain's own price to within 0.3%), and in dollars.
- [ ] Devnet test: no token ever ends up as token Y.
