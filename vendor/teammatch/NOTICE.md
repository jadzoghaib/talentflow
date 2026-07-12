# Vendored TeamMatch engine

These files are vendored **unmodified** (except import specifiers gaining `.ts`
extensions for Node's native type-stripping) from the TeamMatch recommender:

- Source: https://github.com/jadzoghaib/Google-Talent-Project-Matching-Recommender-System
- Commit: `e596c452663ddd891c16a6685cb64c9f224e3f67` (2026-06-23)
- Files: `scorer.ts`, `roles.ts`, `types.ts`, `catalog.ts` (from `frontend/src/lib/`)

TalentFlow deliberately runs the *same* hybrid scorer that powers the TeamMatch
UI — external candidates are scored by the identical code path used for
internal mobility, entering as cold-start profiles (no history, no MF row), so
the collaborative signal falls back to its neutral prior exactly as designed
by the engine.
