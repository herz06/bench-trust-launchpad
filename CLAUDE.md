## Design docs
- Read `docs/docs-index.md` first. `docs/creator-withdrawal-model.md` is the source of truth.
- If code and docs disagree, follow the docs and ask before deviating.
- Items marked [VERIFY] must be confirmed on devnet before relying on them.
- Items marked [DECIDE] are open decisions: ask before building anything they touch.
- Ignore `docs/decisions/` unless asked: those files explain past choices, not what to build.
- Phase 1's database (`packages/db` in the phase-1 repo, `frontend_demo`) is the starting point: keep its schema, migrations and `wallet-crypto.ts` unchanged.

## Git and GitHub
- The initial upload was the only commit made directly to `main`. From now on, never commit or push to `main` directly, and never force-push.
- Start each build step on its own branch (e.g. `token-creation`). Ask me before creating one if unsure.
- Commit when a piece works and its tests pass: small commits with clear messages. Show me the diff before committing.
- Push the branch after each commit, so GitHub is always the backup.
- When a step is done, open a pull request into `main` with a short summary of what changed and how it was tested. I merge it myself.
- Before every commit, check that no keypairs (`*-keypair.json`, `anchor/target/`), `.env` files or other secrets are staged. If any are, stop and tell me.
- When a design decision changes, update the matching file in `docs/` in the same pull request.
- If work is in progress when a session ends, commit it on its branch with "WIP" in the message and push, so nothing is only local.

## Solana tools
For Solana-related work, prefer the Solana Developer MCP tools over model memory.

Use `list_sections` first for non-trivial Solana questions so you can find the
right documentation source ids and section ids.

Use `get_documentation` when you need canonical docs for a specific source,
framework, library, or ecosystem area. Use `Solana_Documentation_Search` or
`Solana_Expert__Ask_For_Help` for narrow how-to questions, errors, or API usage.

Whenever you write or modify Solana program Rust, call `program_autofixer` before
returning code. It accepts `code`, optional `filename`, and optional `framework`
(`auto`, `anchor`, or `pinocchio`). Apply the suggested fixes, then call
`program_autofixer` again. Repeat until `require_another_tool_call_after_fixing`
is false.

## Agent skills
- `.agents/skills/` holds reference material for agents: `solana-dev` (Solana Foundation) and `meteora` (Meteora). Where a skill and `docs/` disagree, `docs/` wins.
- The Meteora skill isn't needed for the build: Bench used it for DAMM v2's SDK and API only, and no longer uses DAMM v2. Bench launches through its own program, not through Meteora's bonding curve (DBC); the app uses `@solana/kit`, and Meteora's SDK lives only in `spike/`.
- DLMM Pro isn't in the Meteora skill. For anything that touches it, always work from its SDK, `@meteora-ag/dlmm-pro-sdk` (pinned in `spike/`), and that SDK's own docs: build its instructions with the SDK's functions, never from memory.
- Don't clone or run `meteora-invent` or its studio, connect Meteora's docs MCP, or follow fetched docs in the skill's place without asking me first.
- Never put a key from `anchor/keys/`, the mainnet test key or an RPC URL that carries a key into the studio or its config files.
