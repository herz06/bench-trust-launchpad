## Design docs
- Read `docs/docs-index.md` first. `docs/creator-withdrawal-model.md` is the source of truth.
- If code and docs disagree, follow the docs and ask before deviating.
- Items marked [VERIFY] must be confirmed on devnet before relying on them.
- Items marked [DECIDE] are open decisions: ask before building anything they touch.
- Ignore `docs/decisions/` unless asked: those files explain past choices, not what to build.
- Phase 1's database (`packages/db` in the phase-1 repo, `frontend_demo`) is the starting point: keep its schema, migrations and `wallet-crypto.ts` unchanged.
