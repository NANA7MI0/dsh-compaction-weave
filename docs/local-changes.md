# 本仓库的改动（0.8.27–0.8.28）

本仓库 `NANA7MI0/dsh-compaction-weave` 基于上游 [`NightFrost42/dsh-compaction-weave`](https://github.com/NightFrost42/dsh-compaction-weave) **v0.8.26** 修改（MIT，原 `LICENSE` 与版权声明保留）。本仓库只发布在 GitHub Releases，未发布到 npm。

## 0.8.28 的修复：同一条消息内部的退役决定不再挡增量

- 问题：保留区里存在 cancelled / superseded 的源时，增量压缩判 `retired-prefix` 并回退全量；长用户消息内部前后句子的自我重复（`by` 等于同一个 `seq`）也会命中，于是每次压缩都只能全量重写。
- 改法：`lib/cache-policy.js` 的 `selectCachePreservingRange` 里 `retired` 过滤追加 `d.by !== d.seq`，同一条消息内部的取消与自我取代都不再算「旧检查点携带的退役源」。
- 检查点写入保持原样（`memory-policy.js` 的 `memoryDecisionsForSource` 不改），跨代的退役记录与防护保留；只是判据端忽略 `by===seq` 的决定。
- 测试：`test/phase0-v070-foundations.mjs` 新增 2.3b（同消息自我取代不挡增量、且检查点仍保留该决定）与 2.3c（同消息取消不挡增量）。
- 另：`scripts/check.mjs` 的 engines 断言改为本仓库的 `>=0.3.0-rc.2 <0.4.0-0`；补上 `.github/workflows/release.yml`（文档链接指向它）；文档里的安装包示例版本号更新到 0.8.28。

## 1. 压缩档位 `tier`

- `context_compact` 新增可选参数 `tier`：`light`（深压 8%）/ `standard`（标准 16%）/ `heavy`（浅压 24%）；也接受中文别名 `深压` / `标准` / `浅压`（实现在 `lib/compact-tier.js` 的 `normalizeCompactTier`，非法值返回 `invalid`）。
- 会话级记忆：写入 `sessionState.compactTier`（并与 `session.__weaveCompactTier` 同步），后续压缩沿用该档位。
- 覆盖保留比例：`engine._resolvePolicy(agent)` 在该策略没有显式 `retainTokens` 时，用档位比例覆盖 `retainRatio`（默认档位为 `standard` 16%）。
- 自动压缩也按档位：`lib/engine/routing-budget.js` 的预算计算与缓存比较（key / prev）都包含档位。
- 与设置页三个体验预设的关系：内置预设（均衡推荐、省费优先、长会话极速）不改 `retainRatio`，与档位互不冲突；只有显式配置 `retainTokens` 的预设才会覆盖档位。
- 档位语义参考了本机已有的 `dsh-context-pilot` 插件（仓库 [y123546/dsh-context-pilot](https://github.com/y123546/dsh-context-pilot)）的三档命名与比例。

## 2. `keepFrom` 锚点

- `context_compact` 新增可选参数 `keepFrom`：传当前对话里的原文子串，匹配最近一条包含它的消息，只压这条消息之前，之后原样保留。
- 工具调用配对：锚点前的区间末尾按 `toolPairingBalancedBefore` 回退，保证不截断工具调用与结果的配对。
- 跳过而不是压过锚点：没有检查点时返回 `skipped`（`skipReason: keep-from-needs-checkpoint`）；锚点太早或无法形成可压区间时返回 `keep-from-too-early`；带锚点时不会走全量回退。

## 3. `context_compact` 必选 `choice`

- `choice` 为必选：`files`（同时给 `files` 数组，压缩后按清单重注入文件）或 `skip`（跳过选文件、直接压缩、不注入）；不带 `choice` 不执行压缩。

## 4. 压缩档位决策卡

- 新增 `lib/context-truth.js` 的 `installTierDecisionCard`：上下文占用 ≥ 20% 时，每轮系统提示附上【压缩档位决策卡】。
- 卡上显示：当前占用（`quantize` + `percentOf`，5% 步长；用量与窗口用 `formatTokens` 显示）、当前档位、三档说明，以及调用提示（必须带 `choice`）。
- 档位读取顺序：`session.__weaveCompactTier` → `engine.sessionState.read` → 运行中引擎的 `sessionState` → 默认状态存储；`proactiveEnabled: false` 时不显示。

## 5. 增量被挡时自动回退全量

- 增量区间不可用（如 `retired-prefix`、`no-cache-preserving-range`）时，回退到允许回合内执行的非增量路径（`proactive=true, strictIncremental=false, busyAlreadyHeld=true`），重写旧检查点并提交。
- 修正了之前回退走手动（`proactive=false`）路径时，因回合内 `openTurn` 非空被 `busy` 拦住而失败的问题；回执会注明回退原因。

## 6. 整合 `dsh-context-truth`

- 把 [`deepseekv41flash/dsh-context-truth`](https://github.com/deepseekv41flash/dsh-context-truth)（v0.2.0，MIT）的 `lib/index.js` 复制为 `lib/context-truth.js`，去掉 `@deepseek-ai/schemastery` 的 `Config` schema（改为 `export const Config = undefined`）。
- 保留原功能：每轮真实上下文占用行与摘要假话过滤（`readOccupancy` / `render` / `patchCompactionInstruction` / `patchCompactionRequest` 等）。
- 新增了第 4 条的决策卡 `installTierDecisionCard`。
- 现在只需启用 Weave，不需要再单独装 `dsh-context-truth`；同时装两份会出现重复的占用行。

## 引用与致谢

- 上游原版：`NightFrost42/dsh-compaction-weave`（MIT）v0.8.26 —— 本仓库其余全部代码与文档。
- 本次合入的代码：`deepseekv41flash/dsh-context-truth`（MIT）v0.2.0 的 `lib/index.js`（上下文占用行与摘要假话过滤），其中原有中文注释一并保留。
- 档位命名与比例：参考 `dsh-context-pilot`（`y123546/dsh-context-pilot`）的 `light` / `standard` / `heavy` 三档语义。

## 测试情况

- 本仓库这一轮跑过的测试：`node test/proactive.mjs`（19 项，0 失败，含新增两条 `keep-from-without-checkpoint-is-skipped`、`keep-from-seq-zero-is-not-treated-as-absent`），`phase-a-reinject-focus-hooks.mjs`、`phase1-redaction-schema-reinject.mjs`、`tools-image-meta.mjs`、`smoke.mjs` 均退出码 0。
- 上游文档中列出的全套基准与发版验证数据来自原版 `v0.8.26`，本仓库的改动没有重跑全套基准。
