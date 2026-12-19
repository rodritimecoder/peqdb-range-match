# peqdb-range-match

Closest-graph frequency-band matcher over PEQdB and squig.link data, served as
a local Node workbench.

## Golden Invariant

- `data/` is a gitignored runtime cache (never commit it); `GEMINI.md` and `CLAUDE.md` are one-line `@AGENTS.md` pointer stubs.
- There is no `CONTEXT.md`: this repo carries no normative schema, so conventions live in this router and `README.md`.

## Where Things Live

| Path | Purpose |
|---|---|
| `server.mjs` | Node HTTP server: static UI plus `/api` endpoints |
| `public/` | Browser UI (`index.html`, `app.mjs`, `app.css`, `eq.mjs`, tokens/sprites) |
| `lib/targets.mjs` | Target catalogue loader |
| `test.mjs` | Test suite executed by `npm test` |
| `ci-smoke.mjs`, `ci-fixture.mjs` | CI smoke run and fixture builder |
| `data/` | Gitignored runtime cache: graph binaries, indices, targets, squig data |
| `bin/autoeq` | Compiled AutoEQ helper binary (gitignored build artifact) |
| `tools/build-autoeq.mjs` | Builds `bin/autoeq` from `vendor/autoeq-c/` |
| `vendor/autoeq-c/` | LGPL AutoEQ C sources (do not edit) |
| `build-squig.mjs`, `rank-squig.mjs` | Squig data builder and ranker |
| `docs/screenshot.png` | README screenshot |
| `.github/workflows/ci.yml` | CI workflow |
| `README.md` | Front door: what this is and how to run it |
| `readme-check.json` | `readme-check` config for README drift lint |
| `.apiv/` | Gitignored local plan state |

## Route by Task

| Task | Action |
|---|---|
| Run tests | `npm test` |
| Run the app | `node server.mjs`, then open the local URL it prints |
| Rebuild AutoEQ helper | `npm run build:autoeq` (needs a C compiler) |
| Rebuild squig data | `npm run build:squig` then `npm run rank:squig` |
| Docs drift after structural work | Run `readme-check` (config `readme-check.json`) until clean; `README.md` is the front door |
| Conventions / schema decisions | No `CONTEXT.md`; record decisions here in `AGENTS.md` |
