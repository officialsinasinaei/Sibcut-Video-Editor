# Coding Standards

Judgement-call conventions for **Sibcut** (mechanical syntax/API checks live in `npm run check:electron` and `npm run check:licenses`).

## Domain & Naming
- Use terms from `GLOSSARY.md` (**Project**, **Timeline**, **Media Asset**, **Desktop Shell**, **Storage Backend**, **Export Engine**, **Portable Bundle**) in new modules, UI copy, and tests.
- Name UI controls and helpers for what they actually do (e.g. `partActionBtn` when a button copies on desktop and downloads on web).

## Shared Helpers & Panel Size
- Centralize shared option builders and formatting helpers (such as `fontOptions` in `src/model/catalog.js` and `applyTextDir` in `src/engine/text-layout.js`) instead of duplicating them across panels and inspectors.
- Keep UI panel files focused: extract self-contained sub-panels (such as `captions-generate.js`) when a file grows past ~500 lines.
- Remove dead functions and unused tab routes immediately when a feature is retired.
