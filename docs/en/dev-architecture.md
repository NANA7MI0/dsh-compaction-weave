# Architecture & change guide

> **Who this is for**: anyone taking over this repository, or the next session. Read this page first to learn where things live, what to change, and which traps to avoid; then read [README](../../README.en.md), [how it works](architecture.md) and [development](development.md) for details.
> This page covers **structure and conventions only**. For user-facing explanations see [principles](principles.md); for settings see [configuration](configuration.md).

## 1. One page

This is a context-compaction plugin for DSH. It does three things across two planes:

- **Host plugin plane** (`apply` in `lib/index.js`): rewrites the config tree to replace the official `@deepseek-ai/dsh-compaction-basic` row with its own engine, rewrites the official `/compact` command row to `dsh-compaction-weave/command-compact`, injects the context-occupancy line and the tier decision card into each turn's system prompt, and serves the settings RPC and the single-file web client.
- **Engine plane** (`WeaveCompactionEngine` in `lib/engine.js`, one instance per realm, entry `lib/engine-entry.js`): measures and locks the window, selects a range, compresses history into a v2 checkpoint, archives the source, and atomically replaces the message table; it also registers the history lookup tools (`history_search` / `history_read`) and the `context_compact` tool (via `registerCompactionTool` in `ctx.inject(["tools"], ...)` in `lib/engine-entry.js`; the tool is defined in `lib/proactive.js`).
- **Build artifacts**: `lib/bundle-index.mjs` (`main` and `exports["."]`) and `lib/bundle-engine.mjs` (`exports["./engine"]`) are self-contained single-file bundles of all internal modules. Runtime loads these files — editing `lib/*.js` without rebuilding the bundles ships old code.

```text
                     ┌──────────────────────────────────────┐
        host plane   │ index.js (the only apply)            │
                     │ tools/commands, settings RPC,        │
                     │ occupancy line + tier decision card  │
                     └──────────────┬───────────────────────┘
                                    │ rewrites config row → /engine
                     ┌──────────────▼───────────────────────┐
        engine plane │ engine-entry.js → engine.js          │
                     │ engine/* (8 modules)  proactive.js   │
                     │ summary.js  checkpoint-compile.js    │
                     │ audit/*  cache-policy.js  region.js  │
                     └──────────────┬───────────────────────┘
                                    │ archives + transactions + state
                     ┌──────────────▼───────────────────────┐
        storage      │ $DSH_HOME/storages/dsh-compaction-weave/ │
                     │ sessions/ journal/ state/ backups/   │
                     │ diagnostics/ audit-reject/ ...       │
                     └──────────────────────────────────────┘
```

The storage root comes from `config.archiveDir`, defaulting to `join($DSH_HOME, "storages", "dsh-compaction-weave", "sessions")`; `journal/`, `backups/`, `state/`, `diagnostics/`, `audit-reject/`, `session-memory/`, `gate-receipts.jsonl` and `summary-config.json` are located "alongside" under the same parent (`alongside()`).

## 2. Layers and modules

`lib/` is grouped into eleven areas (the exact module count changes per release; trust the files in `lib/`):

| Layer | Modules | Responsibility |
|---|---|---|
| Entry & wiring | `index.js` `engine-entry.js` `hooks.js` `config.js` `compact-tier.js` | `apply` order, preset detection and engine replacement (`hasReplaceableEngine`), `ENGINE_SPECIFIER` pointing at `dsh-compaction-weave/engine`, cross-reload global slots, config normalization and tier aliases |
| Engine core | `engine.js` `engine/shared.js` `engine/routing-budget.js` `engine/span-commit.js` | `WeaveCompactionEngine` body, shared state and cross-entry locks, planning budget and window locking, checkpoint commit and message-table replacement |
| Engine fallbacks | `engine/fallback-guards.js` `engine/parallel-fold.js` `engine/recovery.js` `engine/resumable.js` `engine/migration.js` | Budget-wall and forced fallbacks, parallel chunk/wave folding, journal recovery and breaker, resumable work, `billion-context` compatibility migration |
| Measurement & range | `meter.js` `window.js` `region.js` `cache-policy.js` `cache-health.js` `date-grounding.js` | Token metering, four-level window lock, tool-pairing and boundary alignment, incremental prefix-preserving range selection, cache-health calibration |
| Summary & continuation | `summary.js` `summary-budget.js` `summary-config.js` `summary-progress.js` `summary-retry.js` `summary-timeout.js` `continuation*.js` `session-memory.js` `stage-trace.js` | Summary prompt and requests, budget planning, settings storage, paged continuation, retries and timeouts, `jit` warm-up |
| Pre-compaction reduction | `observation-mask.js` `microcompact.js` `snip.js` `context-collapse.js` `persisted-output.js` `tool-preview.js` `image-budget.js` `attachments.js` | Stage-1 archive-and-fold of non-error tool output, idle/emergency zero-LLM compaction, overflow interception, image and attachment budgets |
| Checkpoint & audit | `checkpoint-compile.js` `checkpoint-source.js` `audit.js` `audit/*` (6 layers) `audit-fallback.js` `audit-reject.js` `memory-policy.js` `source-refs.js` `instruction-source.js` `source-provenance.js` `reference-input.js` `work-report.js` `progress-facts.js` | v2 checkpoint compilation and version identity, deterministic red-line audit, requirement lifecycle and source coordinates, channel isolation, work report and structured progress |
| Injection & per-turn prompt | `context-truth.js` `prompt.js` | Context occupancy line, summary-lie filter, tier decision card, system-prompt injection cadence |
| Tools & history | `tools.js` `proactive.js` `command-compact.js` `command-heartbeat.js` `history.js` `history-search.js` `history-source.js` `idle-compaction.js` | `history_search` / `history_read` lookup, `context_compact` tool, `/compact` command, zstd archive and BM25F search |
| Storage & state | `transaction-host.js` `transaction.js` `journal.js` `state.js` `session-backup.js` `disk-liveness.js` `atomic-replace.js` `storage-path.js` `redact.js` `failure-diagnostics.js` `file-reinject.js` `foreign-fold.js` `bili-conflict.js` | Atomic transactions and host fingerprints, concurrency locks, session backups, diagnostics, redaction, file re-injection after compaction, third-party fold migration |
| Client & settings | `client.js` `settings-schema.js` `runtime-report.js` | Single-file web settings page and conversation progress cards, single source of settings metadata |

Tests and scripts: `test/` holds offline regressions (discovered by `scripts/test.mjs`; old prose-regex tests are archived under `test/archived-regex/` and excluded by default), `test/integration/` holds real DSH host integration suites; `scripts/` holds bundling (`build-bundles.mjs`), static checks (`check.mjs`), release packaging (`release.mjs`) and the test driver (`test.mjs`).

## 3. Data flow of one compaction

1. **Trigger**: automatic compaction via `compactIfNeededInner` in `engine/fallback-guards.js`; manual `/compact` via `compactManualInner` in `engine/parallel-fold.js`; model-driven `context_compact` via `registerCompactionTool` → `ProactiveCompaction` in `proactive.js` (`choice` is required: `files` with a `files` array, or `skip`; optional `tier`, `keepFrom`); idle compaction via `idle-compaction.js`.
2. **Measure and lock window**: `resolveSpec` in `engine/routing-budget.js` checks the safe window through `lookupProviderWindow` in `window.js` (`provider/model` > adapter > `provider/*` > `windowFallback`); `meter.js` calibrates against reported usage.
3. **Stage-1 reduction**: `observation-mask.js` / `microcompact.js` archive and fold non-error tool output outside the recent hot tail; `persisted-output.js` intercepts oversized output; no model call, and the pass ends if re-measurement is within target.
4. **Range selection**: `selectCachePreservingRange` in `cache-policy.js` prefers the range after the last checkpoint; `region.js` aligns tool pairings and legal boundaries; the requirement lifecycle in `memory-policy.js` decides whether a merge rewrite is mandatory.
5. **Summary**: `summary.js` builds the v2 four-section request (budget planned by `summary-budget.js`); large histories are paged by `continuation.js` and folded concurrently by `engine/parallel-fold.js`; `summary-retry.js` handles bounded retries and timeouts.
6. **Compile and audit**: `compileAndValidateCheckpoint` in `checkpoint-compile.js` compiles and validates the checkpoint (`CHECKPOINT_TEMPLATE_VERSION = 2`, `AUDIT_KERNEL_VERSION = 2`, `LIFECYCLE_RULES_VERSION = 2`); `audit.js` aggregates the six deterministic red-line layers under `lib/audit/*`; `audit-fallback.js` provides the controlled transient pinned fallback.
7. **Archive**: `history.js` redacts and writes the selected range (with a `32 MiB` uncompressed pre-check) as a zstd archive and records `index.jsonl` (including `firstSurfaceSeq` / `lastSurfaceSeq`).
8. **Commit**: `transaction.js` / `transaction-host.js` run "copy plus hash backup → persisted replacement → persist success decision → publish"; `engine/span-commit.js` stores the checkpoint. With the default `strictHostFingerprints: false`, a changed private host fingerprint degrades smoothly to public `Session.append(replace)` + `sessions.flush()`.
9. **Failure recovery**: `engine/recovery.js` rolls back or completes from `.rollback` / `.tail` journals, `engine/resumable.js` resumes interrupted work, `engine/fallback-guards.js` triggers emergency compaction before the budget wall, and `failure-diagnostics.js` writes sanitized diagnostics.
10. **Per-turn injection** (independent of compaction): `apply` and `installTierDecisionCard` in `context-truth.js` are wired from `index.js` through `ctx.inject(["systemPrompt", "tokenMeter"], ...)`; they read the engine `contextPressure` projection and render the occupancy line and decision card; thresholds are read hot through getters.

## 4. Cross-layer contracts (change both sides together)

| Contract | Where | Notes |
|---|---|---|
| Source ↔ bundles | any `lib/**/*.js` ↔ `lib/bundle-index.mjs`, `lib/bundle-engine.mjs`, `scripts/build-bundles.mjs`, `scripts/check.mjs` | Rebuild bundles after editing source; `check.mjs` verifies the `sourceSha256` header against source; the version is baked into bundles via `__WEAVE_BUILD_VERSION__`, so a version bump also needs a rebuild |
| Package range ↔ assertion ↔ docs | `package.json` `engines.dsh` ↔ the `pkg.engines.dsh` assertion in `scripts/check.mjs` ↔ README badges/text, `docs/development.md`, `docs/troubleshooting.md` and their English versions | The host evaluates `engines.dsh` with `semver.satisfies(version, range, { includePrerelease: true })`, so prereleases participate; changing the range means updating all three places |
| Shared state across bundles | `lib/engine/shared.js` (`Symbol.for("dsh-compaction-weave.sharedState.v1")`), `lib/state.js` / `lib/session-memory.js` (`Symbol.for("dsh-compaction-weave.activeLockTokens")`) | The host bundle and the engine bundle are two copies in one process; module-level variables are not shared, so cross-entry state must use `globalThis` slots |
| Session tier | `lib/compact-tier.js` ↔ `proactive.js` ↔ `_compactTierForSession` in `engine.js` ↔ `sessionState.compactTier` in `state.js` ↔ the decision card in `context-truth.js` | Written in two places: `session.__weaveCompactTier` and `sessionState.compactTier`; read order is session property → live engine → default state store |
| Occupancy cadence and threshold | `shouldEmitOccupancy` in `lib/context-truth.js` ↔ `thresholdRatio` in `config.js` (default 0.8) ↔ `test/occupancy-projection.mjs` | The occupancy line and the decision card share one decision (`shouldEmitOccupancy`): below 50%, remind once at 20% and once at 40%, rising only (falls do not emit); 50% is silent; above 50%, once per 5-point step; at or above 75%, every assembly. The decision card uses `minRatio = 0.2` and appears or stays silent together with the occupancy line |
| Single settings source | `settings-schema.js` ↔ `summary-config.js` ↔ `config.js` ↔ `client.js` ↔ `locale/zh.json` / `locale/en.json` ↔ `docs/configuration.md` | A new setting requires all five sides; the settings page saves through RPC (`x-weave-rpc-token` injected via `webserver/index-inject`, checked with `timingSafeEqual`) |
| Checkpoint format | Version constants and `computePinnedRulesHash` / `computeSourceIdentityHash` in `checkpoint-compile.js` ↔ `memory-policy.js` ↔ archive records in `history.js` | Template or identity changes touch checkpoint reuse and source-coordinate recovery; never change constants alone |
| Host fingerprints | `HOST_FINGERPRINTS` in `lib/transaction-host.js` ↔ `transaction.js` ↔ `engine/recovery.js` | The fingerprint array covers reviewed host versions; adding host support means adding fingerprints and running host integration tests |
| Visible surface ↔ raw log | `surfaceOp: replace` in `engine/span-commit.js` ↔ third-party accounting plugins | After compaction the `surface` is replaced as a whole while the on-disk JSONL stays append-only; per-turn accounting must subscribe to `surface` changes, not count JSONL lines |
| Preset replacement | `hasReplaceableEngine` / `renameOfficialRows` / `injectBesideOfficial` in `index.js` ↔ `cordis.patch.yml` | Take over only when the preset contains the official compaction engine and no other unofficial compaction engine; presets shipping their own engine back off in both modes |

## 5. What to touch for a given change

| Goal | Look at / change | Verify |
|---|---|---|
| A setting | `config.js` (normalization and clamping), `settings-schema.js` (metadata), `summary-config.js` (read/write and presets), `client.js` (rendering text), `locale/*.json`, `docs/configuration.md` and its English version | `node scripts/check.mjs`; settings suites in `node scripts/test.mjs` |
| `context_compact` parameters or wording | `proactive.js` (tool schema and `ProactiveCompaction` state machine), `context-truth.js` (decision card text), `docs/configuration.md` | `test/proactive*.mjs` and `test/occupancy-projection.mjs` |
| Occupancy reminder / decision card | `lib/context-truth.js` (`shouldEmitOccupancy`, `readOccupancy`, `installTierDecisionCard`), `test/occupancy-projection.mjs` | Targeted test + rebuild bundles + `node scripts/check.mjs` |
| Summary prompt / budget / retry | `summary.js`, `summary-budget.js`, `summary-config.js`, `summary-retry.js`, `region.js` | `test/summary*.mjs`, `test/continuation*.mjs` |
| Audit rules (deterministic red lines) | `lib/audit/*` (keep six acyclic layers: `normalize` → `numeric` → `clauses` → `polarity` / `provenance` → `compaction`, re-exported by `audit.js`), `audit-fallback.js`, `test/audit-*.mjs` | Audit suites in `node scripts/test.mjs` |
| Checkpoint template | `checkpoint-compile.js`, `memory-policy.js`, `source-refs.js`, `summary.js` (v2 four sections) | `test/checkpoint-*.mjs`, `test/phase1-v070-experience.mjs` |
| Archive / lookup | `history.js`, `history-search.js`, `storage-path.js`, `tools.js` | `test/archive-zstd-governance.mjs`, `test/history-search-bm25f.mjs` |
| Transactions / recovery | `transaction.js`, `transaction-host.js`, `engine/recovery.js`, `journal.js`, `session-backup.js`, `test/integration/*` | Host integration: `node scripts/test.mjs --host-modules <DSH node_modules>` |
| Host version support | `package.json` `engines.dsh`, the assertion in `scripts/check.mjs`, `matrix.dsh` in `.github/workflows/ci.yml` and `release.yml`, `docs/development.md` + English, `docs/troubleshooting.md` + English, compatibility statements in `README*.md` | `node scripts/check.mjs`; CI installs the matching `@deepseek-ai/*@version` packages for host integration |
| Version bump / release | `package.json` `version`, `CHANGELOG.md`, rebuilt bundles, `dsh-compaction-weave-<version>.tgz` examples in docs (`check.mjs` compares non-CHANGELOG docs against the package version) | `node scripts/check.mjs`, `node scripts/test.mjs`, `npm run pack:release` |
| Settings page | `client.js` (single file, no external ESM imports, no `setInterval`), `settings-schema.js`, `locale/*.json` | `node --check lib/client.js`, `test/client-progress.mjs`, `test/focus-and-settings.mjs` |
| Docs | Chinese `docs/*.md` and English `docs/en/*.md` in pairs; README doc tables line up | `node scripts/check.mjs` (relative links exist) |

## 6. Must run after a change

```bash
node --check <edited .js>
node scripts/build-bundles.mjs      # always after editing any lib/ source
node scripts/check.mjs             # syntax, JSON, package exports, doc links, version, secrets, bundle SHA-256, 0-cycle DAG
node scripts/test.mjs              # full offline regression (137 suites)
node scripts/test.mjs --host-modules <DSH node_modules>   # host integration (11 suites in test/integration)
npm run pack:release               # before release: tgz / source archive / SHA256SUMS / manifest.json
```

To isolate a failure, run a single suite directly (for example `node test/occupancy-projection.mjs`); `scripts/test.mjs` runs each suite in its own process with a temporary `DSH_HOME` and writes logs and summaries under `.local/test-results/<timestamp>/`.

## 7. Structural traps (learned the hard way)

1. **Editing source without rebuilding bundles changes nothing at runtime**: `main` and `exports["./engine"]` point at `lib/bundle-index.mjs` and `lib/bundle-engine.mjs`; `scripts/check.mjs` catches a stale `sourceSha256`. Commit the rebuilt bundles too.
2. **Reading undeclared properties on a cordis proxy throws**: `engine-entry.js` must declare `inject = ["llm", "tokenMeter", "sessions"]`; `tools` goes through a `ctx.inject(["tools"], ...)` sub-fiber, never `ctx.tools?.register` (optional chaining does not stop the property-read exception).
3. **Module-level state does not cross bundle copies**: the host and engine entries are two bundled copies; cross-entry sharing must use `globalThis` `Symbol.for(...)` slots (section 4).
4. **`scripts/check.mjs` enforces a 0-cycle ESM DAG**: non-client `lib/` modules must not form cycles; check dependency direction before adding an import (base layers never depend upward).
5. **`client.js` is a standalone single file**: no external ESM imports and no `setInterval`; keep settings metadata and text in `settings-schema.js` and `locale/*.json`.
6. **The host compatibility range drifts easily**: `package.json`, the `scripts/check.mjs` assertion and the docs (Chinese and English) must change together; the host evaluates with `semver.satisfies(..., { includePrerelease: true })`, so prereleases such as `0.2.2-rc.5` belong in the range and the CI matrix.
7. **`docs/` is bilingual in pairs**: a new or renamed doc needs its `docs/en/` twin and both README doc tables; `check.mjs` reports broken relative links.
8. **The version is baked into bundles**: `scripts/build-bundles.mjs` inlines `__WEAVE_BUILD_VERSION__`; bumping `package.json` without rebuilding leaves the old version inside the artifacts.
9. **One known failing test on the baseline**: offline `unit/phase1-v070-experience.mjs` case "task5-proactive-skips-cleanly-on-unavailable-incremental-even-above-25pct-growth" has failed since the `0.8.27` baseline (`cebd5ed`), and still fails on `0.8.28` and the current workspace (expected `skipped`, got `compacted`) and is unrelated to occupancy reminders and similar edits; locate failures by suite rather than treating a full-suite count as caused by your change.
10. **Never read more than your own manifest at load time**: `SUPPORTED_DSH_VERSION` in `failure-diagnostics.js` and `version.js` only read the plugin's own `package.json` and degrade to `null` on error, so a half-written update cannot break loading.
11. **Redaction and safety boundaries are bounded**: `redact.js`, `audit/*`, `file-reinject.js` target common formats and native host output, not open-domain prose; add fixtures before changing rules.

## 8. Documentation map

| Document | Content |
|---|---|
| `README.md` / `README.en.md` | Install, upgrade, quick start, doc index |
| `docs/architecture.md` / `docs/en/architecture.md` | How it works and code navigation (user-facing) |
| `docs/dev-architecture.md` / this page | Architecture and change guide (contributor-facing): layers, data flow, cross-layer contracts, what to touch, traps |
| `docs/development.md` / `docs/en/development.md` | Environment, commands, layout, build and release order |
| `docs/configuration.md` / `docs/en/configuration.md` | Settings and settings page |
| `docs/principles.md` / `docs/en/principles.md` | Compaction principles and guarantees |
| `docs/testing.md` / `docs/en/testing.md` | Test records and historical data |
| `docs/troubleshooting.md` / `docs/en/troubleshooting.md` | Troubleshooting and diagnostics |
| `docs/local-changes.md` / `docs/en/local-changes.md` | Fork changes relative to upstream |
| `docs/ai-reference.md` / `docs/en/ai-reference.md` | Quick reference for AI assistants and third-party memory plugins |
| `CHANGELOG.md` | User-facing release notes |

Update the matching docs when code changes; commit Chinese and English together.
