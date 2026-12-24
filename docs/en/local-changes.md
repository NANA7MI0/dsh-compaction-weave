# Local changes in this fork (0.8.27–0.8.31)

This repository ([`NANA7MI0/dsh-compaction-weave`](https://github.com/NANA7MI0/dsh-compaction-weave)) is a modified fork of upstream [`NightFrost42/dsh-compaction-weave`](https://github.com/NightFrost42/dsh-compaction-weave) **v0.8.26** (MIT; the original `LICENSE` and copyright notice are kept). It is published only on GitHub Releases and is not published to npm.

## 0.8.28 fix: retired decisions inside one message no longer block incremental compaction

- Problem: a cancelled / superseded source in the retained prefix made incremental compaction return `retired-prefix` and fall back to a full rewrite; self-repetition of sentences inside one long user message (`by` equals the same `seq`) also matched, so every compaction was a full rewrite.
- Fix: in `selectCachePreservingRange` (`lib/cache-policy.js`), the `retired` filter now also skips `d.by === d.seq`; cancellations and supersessions within one message are no longer treated as retired sources carried by an old checkpoint.
- Checkpoint writing is unchanged (`memoryDecisionsForSource` in `memory-policy.js`): cross-generation retirement records stay; only the selector ignores `by===seq` decisions.
- Tests: `test/phase0-v070-foundations.mjs` adds 2.3b (same-message supersession does not block, decision still stored) and 2.3c (same-message cancellation does not block).
- Also: the engines assertion in `scripts/check.mjs` matches `package.json`'s `engines.dsh` (currently `>=0.2.2-rc.1 <0.4.0-0`, see below); `.github/workflows/release.yml` was added (documentation links point to it); install example versions in the docs were bumped to 0.8.28.

## 0.8.31 DSH 0.2.2-rc.5 support, architecture and change guide

- `engines.dsh` in `package.json` changes from `>=0.3.0-rc.2 <0.4.0-0` to `>=0.2.2-rc.1 <0.4.0-0`: the host evaluates ranges with `semver.satisfies(version, range, { includePrerelease: true })`, so `0.2.2-rc.5` now satisfies the declaration; the upper bound stays `<0.4.0-0`.
- The `scripts/check.mjs` engines assertion follows; the host matrix in `.github/workflows/ci.yml` and `release.yml` gains `0.2.2-rc.5`, so host integration covers `0.2.2-rc.1`, `0.2.2-rc.3` and `0.2.2-rc.5`.
- The compatibility range and CI version list are synced across the README badges/text, `docs/development.md`, `docs/troubleshooting.md` and their English versions.
- New contributor-facing document `docs/dev-architecture.md` (English: `docs/en/dev-architecture.md`), linked from both README doc tables: layers and modules, compaction data flow, cross-layer contracts, what to touch for each change, what to run after a change, structural traps and the documentation map.
- Context-occupancy reminders: below 50%, each of the 20% / 40% milestones is now reminded only when occupancy rises across it, so a fall no longer emits a spurious reminder; the rest of the cadence (silent at 50%, every 5 points above 50%, every assembly at or above 75%) is unchanged (`lib/context-truth.js`, with regression cases in `test/occupancy-projection.mjs`).

## 1. Compaction tier `tier`

- `context_compact` accepts an optional `tier`: `light` (deep, 8%) / `standard` (16%) / `heavy` (light, 24%). Chinese aliases `深压` / `标准` / `浅压` are accepted too (implemented in `normalizeCompactTier` in `lib/compact-tier.js`; invalid values return `invalid`).
- Stored per session in `sessionState.compactTier` (also mirrored on `session.__weaveCompactTier`) and reused by later compactions.
- Overrides retention: when the resolved policy has no explicit `retainTokens`, `engine._resolvePolicy(agent)` overrides `retainRatio` with the tier ratio (default tier is `standard`, 16%).
- Automatic compaction follows the tier too: the budget selection and cache comparison (key / prev) in `lib/engine/routing-budget.js` include the tier.
- Relation to the three Settings presets (Balanced, Cost Control, Fast Long-Horizon): the built-in presets do not change `retainRatio`, so they do not conflict with the tier; only a preset that explicitly sets `retainTokens` overrides the tier.
- The three tier names and ratios are defined by this plugin itself: light 8% / standard 16% / heavy 24%.

## 2. `keepFrom` anchor

- `context_compact` accepts an optional `keepFrom`: a verbatim substring from the current conversation; the newest matching message becomes the anchor, only messages before it are compacted, and everything after it is kept as is.
- Tool pairing: the end of the range before the anchor walks back via `toolPairingBalancedBefore` so tool-call/result pairs are never split.
- Skip instead of compacting past the anchor: with no checkpoint the result is `skipped` (`skipReason: keep-from-needs-checkpoint`); when the anchor is too early or no compactable range exists it returns `keep-from-too-early`; with an anchor set, no full fallback is taken.

## 3. `choice` is required on `context_compact`

- `choice` is mandatory: `files` (with a `files` array of workspace files to re-inject after compaction) or `skip` (compact without re-injecting); without `choice` nothing runs.

## 4. Tier decision card

- New `installTierDecisionCard` in `lib/context-truth.js`: once context occupancy reaches 20%, each turn's system prompt carries a "压缩档位决策卡" (compaction-tier decision card).
- It shows: current occupancy (`percentOf` on the raw reading, no 5% quantization; used/window via `formatTokens`), the active tier, the three tier options, and the call reminder (must pass `choice`).
- Tier lookup order: `session.__weaveCompactTier` -> `engine.sessionState.read` -> live engines' `sessionState` -> default state store; hidden when `proactiveEnabled: false`.

## 5. Auto fallback to full compaction when incremental is blocked

- When the incremental range is unavailable (e.g. `retired-prefix`, `no-cache-preserving-range`), we fall back to the non-incremental path allowed inside an open turn (`proactive=true, strictIncremental=false, busyAlreadyHeld=true`), rewriting the old checkpoint and committing.
- Fixes the earlier failure where the fallback used the manual (`proactive=false`) path and was rejected with `busy` because the turn was still open; the receipt names the fallback reason.

## 6. Merged `dsh-context-truth`

- Copied `lib/index.js` of [`deepseekv41flash/dsh-context-truth`](https://github.com/deepseekv41flash/dsh-context-truth) (v0.2.0, MIT) into `lib/context-truth.js`, dropping the `@deepseek-ai/schemastery` `Config` schema (`export const Config = undefined`).
- Keeps the original features: the per-turn real context-occupancy line and the summary stale-claim filter (`readOccupancy` / `render` / `patchCompactionInstruction` / `patchCompactionRequest`, etc.).
- Adds the tier decision card from section 4.
- With Weave enabled you no longer need to install `dsh-context-truth` separately; installing both duplicates the occupancy line.

## Credits and references

- Upstream: `NightFrost42/dsh-compaction-weave` (MIT) v0.8.26 — the rest of the code and docs.
- Merged code: `deepseekv41flash/dsh-context-truth` (MIT) v0.2.0 `lib/index.js` (occupancy line and stale-claim filter), including its original comments.

## Tests run for this fork

- `node test/proactive.mjs` (19 checks, 0 failures, including the new `keep-from-without-checkpoint-is-skipped` and `keep-from-seq-zero-is-not-treated-as-absent`), plus `phase-a-reinject-focus-hooks.mjs`, `phase1-redaction-schema-reinject.mjs`, `tools-image-meta.mjs`, `smoke.mjs` — all exit 0.
- The full benchmark and release-verification numbers elsewhere in the docs come from upstream `v0.8.26`; this fork did not re-run the full benchmark suite.
