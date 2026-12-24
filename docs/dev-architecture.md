# 架构与改动指南

> **给谁看**：接手这个仓库的人或下一次对话。先读这一页，知道东西在哪、改哪里、别踩什么坑，再去读具体模块或 [README](../README.md)、[工作原理](architecture.md)、[开发与发布](development.md)。
> 这份文档只讲**结构与约定**；面向使用者的原理讲解看 [压缩原理详解](principles.md)，配置项看 [配置指南](configuration.md)。

## 1. 一页纸

这是 DSH 的上下文压缩插件。它做三件事、分两个平面：

- **主插件平面**（`lib/index.js` 的 `apply`）：改写配置树把官方 `@deepseek-ai/dsh-compaction-basic` 的行换成自己的引擎、把官方 `/compact` 命令行改写成 `dsh-compaction-weave/command-compact`、每轮往系统提示里注入上下文占用行与压缩档位决策卡、提供设置页 RPC 与单文件 Web 客户端。
- **引擎平面**（`lib/engine.js` 的 `WeaveCompactionEngine`，每个 realm 一个实例，入口是 `lib/engine-entry.js`）：量测与锁窗、选区、把历史压成 v2 检查点、归档原文、原子替换消息表；还负责注册回查工具（`history_search` / `history_read`）与 `context_compact` 工具（`lib/engine-entry.js` 在 `ctx.inject(["tools"], ...)` 子 fiber 里调 `registerCompactionTool`，工具定义在 `lib/proactive.js`）。
- **构建产物**：`lib/bundle-index.mjs`（`main` 与 `exports["."]`）和 `lib/bundle-engine.mjs`（`exports["./engine"]`）是全部内部模块打包出的单文件自包含入口，运行时实际走的是这两个文件——改 `lib/*.js` 后不重建 bundle，生效的是旧代码。

```
                     ┌──────────────────────────────────────┐
        主插件平面   │ index.js（唯一 apply）              │
                     │ 工具/命令 设置页 RPC 占用行与决策卡 │
                     └──────────────┬───────────────────────┘
                                    │ 改写配置行 → 加载 /engine
                     ┌──────────────▼───────────────────────┐
        引擎平面     │ engine-entry.js → engine.js          │
                     │ engine/*（8 模块）  proactive.js     │
                     │ summary.js  checkpoint-compile.js    │
                     │ audit/*  cache-policy.js  region.js  │
                     └──────────────┬───────────────────────┘
                                    │ 归档 + 事务 + 状态
                     ┌──────────────▼───────────────────────┐
        存储         │ $DSH_HOME/storages/dsh-compaction-weave/ │
                     │ sessions/ journal/ state/ backups/   │
                     │ diagnostics/ audit-reject/ 等         │
                     └──────────────────────────────────────┘
```

存储根由 `config.archiveDir` 决定，默认 `join($DSH_HOME, "storages", "dsh-compaction-weave", "sessions")`；`journal/`、`backups/`、`state/`、`diagnostics/`、`audit-reject/`、`session-memory/`、`gate-receipts.jsonl`、`summary-config.json` 都在同一父目录下以「旁边」方式定位（`alongside()`）。

## 2. 分层与模块

`lib/` 按职责分十一组（模块数随版本变化，以 `lib/` 实际文件为准）：

| 层 | 模块 | 负责什么 |
|---|---|---|
| 入口与装配 | `index.js` `engine-entry.js` `hooks.js` `config.js` `compact-tier.js` | `apply` 装配顺序、预设检测与引擎替换（`hasReplaceableEngine`）、`ENGINE_SPECIFIER` 指向 `dsh-compaction-weave/engine`、跨重载全局槽、配置归一化与档位别名 |
| 引擎核心 | `engine.js` `engine/shared.js` `engine/routing-budget.js` `engine/span-commit.js` | `WeaveCompactionEngine` 主体；共享态与跨入口锁；规划期预算与锁窗；检查点落盘与消息表替换 |
| 引擎兜底 | `engine/fallback-guards.js` `engine/parallel-fold.js` `engine/recovery.js` `engine/resumable.js` `engine/migration.js` | 预算墙与强制兜底、并发分块/波次折叠、日志恢复与断路器、断点续传、`billion-context` 兼容迁移 |
| 量测与选区 | `meter.js` `window.js` `region.js` `cache-policy.js` `cache-health.js` `date-grounding.js` | token 计量、四级锁窗、工具配对与边界对齐、增量前缀复用选区、缓存健康校准 |
| 摘要与接续 | `summary.js` `summary-budget.js` `summary-config.js` `summary-progress.js` `summary-retry.js` `summary-timeout.js` `continuation*.js` `session-memory.js` `stage-trace.js` | 摘要提示词与请求、预算规划、设置存取、分页接续、重试与超时、`jit` 预热 |
| 压缩前减重 | `observation-mask.js` `microcompact.js` `snip.js` `context-collapse.js` `persisted-output.js` `tool-preview.js` `image-budget.js` `attachments.js` | Stage-1 非报错工具输出归档折叠、闲置/急救 0-LLM 压缩、溢出拦截、图片与附件预算 |
| 检查点与审计 | `checkpoint-compile.js` `checkpoint-source.js` `audit.js` `audit/*`（6 层）`audit-fallback.js` `audit-reject.js` `memory-policy.js` `source-refs.js` `instruction-source.js` `source-provenance.js` `reference-input.js` `work-report.js` `progress-facts.js` | v2 检查点编译与版本身份、确定性红线审计、要求生命周期与来源坐标、通道隔离、工作报告与结构化进度 |
| 注入与每轮提示 | `context-truth.js` `prompt.js` | 上下文占用行、摘要假话过滤、压缩档位决策卡、系统提示注入节奏 |
| 工具与历史 | `tools.js` `proactive.js` `command-compact.js` `command-heartbeat.js` `history.js` `history-search.js` `history-source.js` `idle-compaction.js` | `history_search` / `history_read` 回查、`context_compact` 工具、`/compact` 命令、zstd 归档与 BM25F 检索 |
| 存储与状态 | `transaction-host.js` `transaction.js` `journal.js` `state.js` `session-backup.js` `disk-liveness.js` `atomic-replace.js` `storage-path.js` `redact.js` `failure-diagnostics.js` `file-reinject.js` `foreign-fold.js` `bili-conflict.js` | 原子事务与宿主指纹、并发锁、会话备份、诊断、脱敏、压缩后文件重注入、第三方折叠迁移 |
| 客户端与设置 | `client.js` `settings-schema.js` `runtime-report.js` | 单文件 Web 设置页与对话进度卡片、设置元数据单一来源 |

测试与脚本：`test/` 放离线回归（`scripts/test.mjs` 自动发现，旧散文正则测试已归档到 `test/archived-regex/` 并退出默认运行），`test/integration/` 放真实 DSH 宿主集成测试；`scripts/` 放构建（`build-bundles.mjs`）、静态检查（`check.mjs`）、发布打包（`release.mjs`）与测试驱动（`test.mjs`）。

## 3. 一次压缩的数据流

1. **触发**：自动压缩 `engine/fallback-guards.js` 的 `compactIfNeededInner`；手动 `/compact` 走 `engine/parallel-fold.js` 的 `compactManualInner`；模型主动调用 `context_compact` 走 `proactive.js` 的 `registerCompactionTool` → `ProactiveCompaction`（`choice` 必选：`files` 附 `files` 数组，或 `skip`；可选 `tier`、`keepFrom`）；闲置压缩走 `idle-compaction.js`。
2. **量测与锁窗**：`engine/routing-budget.js` 的 `resolveSpec` 用 `window.js` 的 `lookupProviderWindow`（`provider/model` > 适配器 > `provider/*` > `windowFallback`）核对安全窗口；`meter.js` 结合实测 usage 校准。
3. **Stage-1 减重**：`observation-mask.js` / `microcompact.js` 把近期热尾之外的非报错工具输出归档折叠；`persisted-output.js` 拦截超大输出；不调用模型，重新量测达标即结束。
4. **选区**：`cache-policy.js` 的 `selectCachePreservingRange` 优先选最后一个检查点之后的区间；`region.js` 对齐工具配对与合法边界；`memory-policy.js` 要求生命周期决定是否必须合并重写。
5. **摘要**：`summary.js` 构造 v2 四节请求（经 `summary-budget.js` 规划预算），大段历史由 `continuation.js` 分页、`engine/parallel-fold.js` 并发折叠；`summary-retry.js` 负责有限重试与超时。
6. **编译与审计**：`checkpoint-compile.js` 的 `compileAndValidateCheckpoint` 编译并校验检查点（`CHECKPOINT_TEMPLATE_VERSION = 2`、`AUDIT_KERNEL_VERSION = 2`、`LIFECYCLE_RULES_VERSION = 2`）；`audit.js` 聚合 `lib/audit/*` 六层确定性红线；`audit-fallback.js` 提供受控瞬时 Pin 兜底。
7. **归档**：`history.js` 把选区原文（先脱敏、`32 MiB` 未压缩字节预检）写成 zstd 归档并记 `index.jsonl`（含 `firstSurfaceSeq` / `lastSurfaceSeq`）。
8. **提交**：`transaction.js` / `transaction-host.js` 按「单趟拷贝兼哈希备份 → 持久化替换 → 持久化成功决定 → 发布」提交；`engine/span-commit.js` 落检查点；默认 `strictHostFingerprints: false` 下宿主私有方法指纹变化会平顺降级到公开 `Session.append(replace)` + `sessions.flush()`。
9. **失败恢复**：`engine/recovery.js` 读 `.rollback` / `.tail` 日志回滚或补完，`engine/resumable.js` 承接断点，`engine/fallback-guards.js` 在预算墙前触发紧急压缩；`failure-diagnostics.js` 写脱敏诊断。
10. **每轮注入**（与压缩独立）：`context-truth.js` 的 `apply` 与 `installTierDecisionCard` 在 `index.js` 里以 `ctx.inject(["systemPrompt", "tokenMeter"], ...)` 安装，读取引擎 `contextPressure` 投影并渲染占用行与决策卡；阈值通过 getter 热读设置。

## 4. 跨层契约（改这里要两边一起动）

| 契约 | 涉及位置 | 说明 |
|---|---|---|
| 源码 ↔ bundle | 任意 `lib/**/*.js` ↔ `lib/bundle-index.mjs`、`lib/bundle-engine.mjs`、`scripts/build-bundles.mjs`、`scripts/check.mjs` | 改源码必须重建 bundle；`check.mjs` 校验 bundle 文件头的 `sourceSha256` 与源码一致；版本号通过 `__WEAVE_BUILD_VERSION__` 编进 bundle，改版本号也要重建 |
| 包声明 ↔ 断言 ↔ 文档 | `package.json` 的 `engines.dsh` ↔ `scripts/check.mjs` 的 `pkg.engines.dsh` 断言 ↔ README 徽章/正文、`docs/development.md`、`docs/troubleshooting.md` 及英文版 | 宿主用 `semver.satisfies(版本, 范围, { includePrerelease: true })` 判定 `engines.dsh`，预发布版本也参与匹配；范围改了三处必须同步，`check.mjs` 会抓不一致 |
| 双入口共享态 | `lib/engine/shared.js`（`Symbol.for("dsh-compaction-weave.sharedState.v1")`）、`lib/state.js` / `lib/session-memory.js`（`Symbol.for("dsh-compaction-weave.activeLockTokens")`） | bundle 主入口与引擎入口在同一进程里是两个副本，模块级变量不共享，跨入口状态必须走 `globalThis` 槽 |
| 会话级档位 | `lib/compact-tier.js` ↔ `proactive.js` ↔ `engine.js` 的 `_compactTierForSession` ↔ `state.js` 的 `sessionState.compactTier` ↔ `context-truth.js` 决策卡 | 写入两处：`session.__weaveCompactTier` 与 `sessionState.compactTier`；读取顺序是会话属性 → 运行中引擎 → 默认状态存储 |
| 占用节奏与阈值 | `lib/context-truth.js` 的 `shouldEmitOccupancy` ↔ `config.js` 的 `thresholdRatio`（默认 0.8）↔ `test/occupancy-projection.mjs` | 占用行与决策卡共用同一判定 `shouldEmitOccupancy`：`<50%` 只在上升跨过 20% / 40% 时各提醒一次（回落不提醒）；`50%` 静默；`>50%` 每跨 5 个百分点一次；`≥75%` 每次装配都提醒；决策卡 `minRatio = 0.2`，与占用行同进同退 |
| 设置单一来源 | `settings-schema.js` ↔ `summary-config.js` ↔ `config.js` ↔ `client.js` ↔ `locale/zh.json` / `locale/en.json` ↔ `docs/configuration.md` | 加配置项要五处一起改；设置页保存走 RPC（`webserver/index-inject` 注入 `x-weave-rpc-token`，`timingSafeEqual` 校验） |
| 检查点格式 | `checkpoint-compile.js` 的版本常量与 `computePinnedRulesHash` / `computeSourceIdentityHash` ↔ `memory-policy.js` ↔ `history.js` 归档记录 | 改模板或版本身份要同时看旧检查点复用与源坐标恢复，不能只改常量 |
| 宿主指纹 | `lib/transaction-host.js` 的 `HOST_FINGERPRINTS` ↔ `transaction.js` ↔ `engine/recovery.js` | 指纹数组覆盖经审查的宿主版本；新增宿主适配需补指纹并跑宿主集成测试 |
| 可见表面 ↔ 原始日志 | `engine/span-commit.js` 的 `surfaceOp: replace` ↔ 第三方记账插件 | 压缩后 `surface` 是整表替换而磁盘 JSONL 仍只追加；按轮统计必须订阅 `surface` 变更，不能数 JSONL 行 |
| 预设替换 | `index.js` 的 `hasReplaceableEngine` / `renameOfficialRows` / `injectBesideOfficial` ↔ `cordis.patch.yml` | 只在预设含官方压缩引擎且没有其他非官方压缩引擎时接管；第三方自带压缩引擎的预设一律退让 |

## 5. 改 X 要碰哪些文件

| 想改什么 | 先看/必改 | 验收 |
|---|---|---|
| 配置项 | `config.js`（归一化与裁剪）、`settings-schema.js`（元数据）、`summary-config.js`（读写与预设）、`client.js`（渲染文案）、`locale/*.json`、`docs/configuration.md` 与英文版 | `node scripts/check.mjs`；`node scripts/test.mjs`（设置相关套件） |
| `context_compact` 参数或提示语 | `proactive.js`（工具 schema 与 `ProactiveCompaction` 状态机）、`context-truth.js`（决策卡文案）、`docs/configuration.md` | `test/proactive*.mjs` 与 `test/occupancy-projection.mjs` |
| 上下文占用提醒 / 决策卡 | `lib/context-truth.js`（`shouldEmitOccupancy`、`readOccupancy`、`installTierDecisionCard`）、`test/occupancy-projection.mjs` | 专项测试 + 重建 bundle + `node scripts/check.mjs` |
| 摘要提示词 / 预算 / 重试 | `summary.js`、`summary-budget.js`、`summary-config.js`、`summary-retry.js`、`region.js` | 对应 `test/summary*.mjs`、`test/continuation*.mjs` |
| 审计规则（确定性红线） | `lib/audit/*`（保持 6 层无环：`normalize` → `numeric` → `clauses` → `polarity`/`provenance` → `compaction`，由 `audit.js` 聚合）、`audit-fallback.js`、`test/audit-*.mjs` | `node scripts/test.mjs` 审计套件 |
| 检查点模板 | `checkpoint-compile.js`、`memory-policy.js`、`source-refs.js`、`summary.js`（v2 四节） | `test/checkpoint-*.mjs`、`test/phase1-v070-experience.mjs` |
| 归档 / 回查 | `history.js`、`history-search.js`、`storage-path.js`、`tools.js` | `test/archive-zstd-governance.mjs`、`test/history-search-bm25f.mjs` |
| 事务 / 恢复 | `transaction.js`、`transaction-host.js`、`engine/recovery.js`、`journal.js`、`session-backup.js`、`test/integration/*` | 宿主集成：`node scripts/test.mjs --host-modules <DSH 的 node_modules>` |
| 宿主版本适配 | `package.json` 的 `engines.dsh`、`scripts/check.mjs` 断言、`.github/workflows/ci.yml` 与 `release.yml` 的 `matrix.dsh`、`docs/development.md` 与英文版、`docs/troubleshooting.md` 与英文版、`README*.md` 兼容声明 | `node scripts/check.mjs`；CI 矩阵会装对应 `@deepseek-ai/*@版本` 跑宿主集成 |
| 版本号与发版 | `package.json` 的 `version`、`CHANGELOG.md`、重建 bundle、文档里的 `dsh-compaction-weave-<版本>.tgz` 示例（`check.mjs` 会比对非 CHANGELOG 文档里的示例版本） | `node scripts/check.mjs`、`node scripts/test.mjs`、`npm run pack:release` |
| 客户端设置页 | `client.js`（单文件、无外部 ESM 导入、无 `setInterval`）、`settings-schema.js`、`locale/*.json` | `node --check lib/client.js`、`test/client-progress.mjs`、`test/focus-and-settings.mjs` |
| 文档 | 中文 `docs/*.md` 与 `docs/en/*.md` 成对；README 文档表格逐行对应 | `node scripts/check.mjs`（相对链接存在性） |

## 6. 改完必跑

```bash
node --check <改过的 .js>
node scripts/build-bundles.mjs      # 改了任何 lib/ 源码都必须重建
node scripts/check.mjs             # 语法、JSON、包入口、文档链接、版本、敏感串、bundle SHA-256、0 环 DAG
node scripts/test.mjs              # 全量离线回归（137 套）
node scripts/test.mjs --host-modules <DSH 的 node_modules>   # 宿主集成（test/integration 11 套）
npm run pack:release               # 发版前：生成 tgz / 源码包 / SHA256SUMS / manifest.json
```

单项排查可只跑对应套件：`node test/occupancy-projection.mjs` 等；`scripts/test.mjs` 用独立进程与临时 `DSH_HOME` 执行，失败日志与汇总写到 `.local/test-results/<时间戳>/`。

## 7. 结构性坑（踩过，别再来一次）

1. **只改源码不重建 bundle 等于没改**：`package.json` 的 `main` 与 `exports["./engine"]` 指向 `lib/bundle-index.mjs` 与 `lib/bundle-engine.mjs`；`scripts/check.mjs` 会用 `sourceSha256` 抓不一致。重建后要一起提交。
2. **cordis 受控代理读属性会抛错**：`engine-entry.js` 的 `inject = ["llm", "tokenMeter", "sessions"]` 必须声明；`tools` 走 `ctx.inject(["tools"], ...)` 子 fiber，不能写 `ctx.tools?.register`（未声明注入时可选链拦不住属性读取异常）。
3. **模块级状态不跨 bundle 副本**：主入口与引擎入口是两份打包代码，跨入口共享只能走 `globalThis` 的 `Symbol.for(...)` 槽（见第 4 节）。
4. **`scripts/check.mjs` 强制 0 环 ESM DAG**：`lib/` 非客户端模块之间不允许循环依赖，新 import 前先看指向方向（基础层不反向依赖上层）。
5. **`client.js` 是单文件独立模块**：不允许外部 ESM 导入，也不允许 `setInterval`；设置元数据与文案放在 `settings-schema.js` 与 `locale/*.json`。
6. **宿主兼容范围三处会不一致**：`package.json`、`scripts/check.mjs` 断言、文档（中英）必须一起改；宿主按 `semver.satisfies(..., { includePrerelease: true })` 判定，预发布版本（如 `0.2.2-rc.5`）也要写进范围下限与 CI 矩阵。
7. **`docs/` 双语成对**：新增或改名文档要同步 `docs/en/` 与 README 两处文档表格；`check.mjs` 会报相对链接断链。
8. **版本号会进 bundle**：`scripts/build-bundles.mjs` 把 `__WEAVE_BUILD_VERSION__` 编进产物；升版本号后不重建 bundle，产物里仍是旧版本。
9. **测试基线有 1 条已知失败**：离线全量 `unit/phase1-v070-experience.mjs` 的「task5-proactive-skips-cleanly-on-unavailable-incremental-even-above-25pct-growth」自 `0.8.27` 基线（`cebd5ed`）起就失败，`0.8.28` 与当前工作区同样失败（期望 `skipped` 实得 `compacted`），与占用提醒等改动无关；看全量结果时按套件定位，不要把它当成自己改出来的回归。
10. **初始化加载时不要用 `fs` 同步读插件清单之外的东西**：`failure-diagnostics.js` 的 `SUPPORTED_DSH_VERSION` 与 `version.js` 只读自己的 `package.json`，缺文件时降级为 `null`，避免更新半写状态拖垮加载。
11. **脱敏与安全边界是有界的**：`redact.js`、`audit/*`、`file-reinject.js` 面向常见格式与宿主原生输出，不追求覆盖开放域散文；新增规则先加测试夹具再改实现。

## 8. 文档分工

| 文档 | 写什么 |
|---|---|
| `README.md` / `README.en.md` | 安装、升级、快速上手、文档索引 |
| `docs/architecture.md` / `docs/en/architecture.md` | 工作原理与代码导航（使用者向） |
| `docs/dev-architecture.md`（本页） | 架构与改动指南（接手者向）：分层、数据流、跨层契约、改哪、坑 |
| `docs/development.md` / `docs/en/development.md` | 环境、命令、目录、构建与发布顺序 |
| `docs/configuration.md` / `docs/en/configuration.md` | 配置项与设置页说明 |
| `docs/principles.md` / `docs/en/principles.md` | 压缩原理详解与保证边界 |
| `docs/testing.md` / `docs/en/testing.md` | 测试记录与历史数据 |
| `docs/troubleshooting.md` / `docs/en/troubleshooting.md` | 排障与诊断 |
| `docs/local-changes.md` / `docs/en/local-changes.md` | 本 fork 相对上游的改动 |
| `docs/ai-reference.md` / `docs/en/ai-reference.md` | 给 AI 助手与第三方记忆插件的速查 |
| `CHANGELOG.md` | 面向用户的版本更新日志 |

改代码时同步对应文档；中英文成对提交。
