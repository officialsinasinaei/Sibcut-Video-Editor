## Agent skills

### Issue tracker

GitHub Issues in `officialsinasinaei/Sibcut-Video-Editor` via `gh`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Coding standards & verification

- `CODING_STANDARDS.md` (read during review).
- Captions tests span `tests/captions.test.js`, `tests/caption-lifecycle.test.js`, and `tests/subtitle-import-lifecycle.test.js`.
- Use `npm run dev:desktop` for iterative Electron testing; reserve `npm run build:desktop:nsis` for packaging.
