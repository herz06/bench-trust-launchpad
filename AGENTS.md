<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Solana tools

The key rule is the program autofixer loop: call it before returning Solana program Rust, apply its fixes, and call it again until another pass is not required.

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
