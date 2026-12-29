# 本仓库的改动（0.8.27–0.8.39）

本仓库 `NANA7MI0/dsh-compaction-weave` 基于上游 [`NightFrost42/dsh-compaction-weave`](https://github.com/NightFrost42/dsh-compaction-weave) **v0.8.26** 修改（MIT，原 `LICENSE` 与版权声明保留）。本仓库只发布在 GitHub Releases，未发布到 npm。

## 0.8.39 「要求用户同意」不再被当成「用户已批准」

- 问题：摘要里写了一句规则「旧备份清理须用户明确同意、走清单与 rootx 底层删，不得把压缩/审计失败日志里的『已批准』当授权」时，provenance 审计的 `APPROVAL_CLAIM_RE` 抓到了其中的「用户明确同意」，而 `isNegatedOrPendingApproval` 不认「须/需要/必须经/应取得 + 用户 + 同意」这类前置要求，于是把整句当成「摘要声称用户已批准」硬拒（`CONSTRAINT_LOST`，`untrusted-source`，`hard_provenance`）。
- 改法：`lib/audit/provenance.js` 新增 `USER_CONSENT_REQUIRED_RE`（中文「须/需/需要/必须/应当/应先/应取得/要/得先 等 + 可选的经/取得/获得/征得 + 用户/你/你们 + 可选的明确/书面 + 同意/确认/批准/授权/允许」，单字「应」「要」只认行首、标点或空白后（「应」后接连词 应经/应取得/应征求 等时额外排除前面是 对/响/反/适/供 等构成词的场面），避免「对应/响应/摘要/应用」等词内误配；英文 `requires/needs/must obtain + (explicit) user approval`、`subject to user approval`）。`isNegatedOrPendingApproval` 增加可选参数 `requestConsent`，只在核对摘要与不可信引用中的 claim 时传 `true`；解析用户消息本身是不是一次授权/撤销（`isRevoke` / `isFormalGrant` / 口语授权判定）仍用原否定模式，避免「我批准删除旧备份，要你确认一下」被当成待定丢掉合法授权。真正声称已获同意（如「用户已同意删除旧备份」）仍按原样拦下。
- 测试：`test/issue8-provenance-narrowing.mjs` 新增 `request-user-consent-is-pending-not-an-approval-claim`（原句 + 4 个中文变体 + 2 个英文变体不报；3 个真 claim 仍拦）与 `word-collision-claims-and-user-grant-parsing-unaffected`（「对应/响应/摘要/应用」词内碰撞仍拦；用户消息尾句「要你确认一下」不撤掉合法授权）。

## 0.8.38 压缩后 20%/40% 占用提醒重新计数

- `lib/context-truth.js` 的 `shouldEmitOccupancy`：新增 `latestCompactionEndSeq(session)`（回扫最多 200 条事件找最近一条 `compaction/end`，带 error 的不算、按 `session.seq` 缓存）。只要出现新的成功压缩（seq 大于上次记录的 `compactionSeq`），就把 `occupancyEarly.seen` 归零、清 `occupancyBucket`，让 20%、40% 里程碑在压缩后重新各提醒一次；不压缩时的回落再升仍不重复。
- 测试：`test/occupancy-projection.mjs` 新增 `successful compaction re-arms the 20%/40% early milestones` 与 `failed compaction/end does not re-arm the early milestones`。

## 0.8.37 压缩回执带估算上下文

- `lib/proactive.js` 的 `receipt()` 在 `result.status === 'compacted'` 后调用 `estimateContextAfterCompaction(engine, session)`：按原版 dsh-context-truth 的口径读宿主 `engine.ctx.tokenMeter.measure(session).totalTokens`（provider 用量基线 + 当前 surface 增减），窗口取 `session.requestContext().contextWindow`（读不到再由 `contextPressure` 投影的 `contextWindow` 补），回执 JSON 增加 `estimatedContext: { usedTokens, contextWindow, usedPercent }`（percent 保留一位小数；量不到就不带该字段）。`receipt()` 改为 async，三处调用点加了 `await`。
- 测试：`test/proactive.mjs` 新增 `receipt-includes-estimated-context-from-host-token-meter` 与 `receipt-omits-estimated-context-when-token-meter-missing`。

## 0.8.36 全量压缩两处修复

- 模型申请的全量压缩（`context_compact_all`）不再在 `turn/end` 直接发起：`turn/end` 由 dsh-agent-loop 在 running 阶段同步抛出，要等 `kick()` 的 `finally` 才 `setPhase({kind:'idle'})`，此刻调 `compactNow` → `runMaintenance` 会抛 `agent "…" already has active work`（busy），被归为本地预检失败。改为监听 `agent/status` 的 idle（`setPhase` 在 phase 已变 idle 之后同步发出），同步发起 `consumeFull`，抢在 `wakeDriver` 之前占住 maintenance，排队的下一轮输入等压缩完成再跑。
- `/compact --all` 的整段范围由 `canFoldFullSurface(session)`（要求最后一个节点必为「已答完且工具配对平衡」的 assistant/message，否则静默退回 `selectCachePreservingRange` 只压最近一段）改为 `fullFoldRange(session)`：从 system 头之后的第一条节点，到最后一条「已答完且工具配对平衡」的 assistant/message；未答尾部（用户输入、Weave 状态回执、未闭合工具组）留在表面之外但保留。`prepareManualCompactionSetup` 与 `runManualStage1PreMasking` 两处同步改用新范围。
- 测试：`test/maintenance-engine.mjs` 新增 `all-folds-entire-prefix-when-tail-is-pending-user-message`；`test/proactive.mjs` 把 `turn-end-triggers-consumeFull` 改成 `turn-end-does-not-consume-full-until-agent-idle`，并新增 `agent-idle-without-full-request-is-noop`。

## 0.8.35 的说明文案与文档修正

- 工具与参数说明改为中文并精简；`weave-status` 命令说明去英文。
- 设置页删除英文界面字典、只保留中文。
- 修正「0-LLM 轻压缩只在闲置运行」的过时说法：达线自动压缩也会先跑；手动 `/compact` 只跑 Observation Masking，`context_compact` 申请不跑 0-LLM 小切。
- 压缩档位决策卡与 `context_compact` 说明补：压缩后检查点带 `History archive` 指针，可用 `history_*` 回查原文。
- 工具执行回馈与报错全部改为中文。
- 新增模型工具 `context_compact_all`：全量压缩（等同 `/compact --all`），回合结束后执行；说明写明尽量不用、优先 `context_compact` 增量（缓存命中高）。

## 0.8.28 的修复：同一条消息内部的退役决定不再挡增量

- 问题：保留区里存在 cancelled / superseded 的源时，增量压缩判 `retired-prefix` 并回退全量；长用户消息内部前后句子的自我重复（`by` 等于同一个 `seq`）也会命中，于是每次压缩都只能全量重写。
- 改法：`lib/cache-policy.js` 的 `selectCachePreservingRange` 里 `retired` 过滤追加 `d.by !== d.seq`，同一条消息内部的取消与自我取代都不再算「旧检查点携带的退役源」。
- 检查点写入保持原样（`memory-policy.js` 的 `memoryDecisionsForSource` 不改），跨代的退役记录与防护保留；只是判据端忽略 `by===seq` 的决定。
- 测试：`test/phase0-v070-foundations.mjs` 新增 2.3b（同消息自我取代不挡增量、且检查点仍保留该决定）与 2.3c（同消息取消不挡增量）。
- 另：`scripts/check.mjs` 的 engines 断言与 `package.json` 的 `engines.dsh` 保持同步（当前为 `>=0.2.2-rc.1 <0.4.0-0`，见下节）；补上 `.github/workflows/release.yml`（文档链接指向它）；文档里的安装包示例版本号更新到 0.8.28。

## 0.8.31 的 0.2.2-rc.5 适配、架构与改动指南

- `package.json` 的 `engines.dsh` 由 `>=0.3.0-rc.2 <0.4.0-0` 改为 `>=0.2.2-rc.1 <0.4.0-0`：宿主按 `semver.satisfies(版本, 范围, { includePrerelease: true })` 判定，`0.2.2-rc.5` 现在满足声明；上限保持 `<0.4.0-0`。
- `scripts/check.mjs` 的 engines 断言同步；`.github/workflows/ci.yml` 与 `release.yml` 的宿主矩阵加入 `0.2.2-rc.5`，宿主集成跑 `0.2.2-rc.1`、`0.2.2-rc.3`、`0.2.2-rc.5` 三版。
- README 徽章/正文、`docs/development.md`、`docs/troubleshooting.md` 里的兼容范围与 CI 版本列表同步。
- 新增开发向文档 `docs/dev-architecture.md`，并在 README 文档表格挂链；内容为分层与模块、压缩数据流、跨层契约、改 X 要碰哪些文件、改完必跑、结构性坑与文档分工。
- 上下文占用提醒：低于 50% 时只在占用**上升**跨过 20% / 40% 时各提醒一次，回落不再误发（0.8.38 起压缩成功后重新计数，可再次各提醒一次）；50% 静默、55% 起每跨 5 个百分点一次、≥75% 每次装配的规则不变（`lib/context-truth.js`，`test/occupancy-projection.mjs` 补了回落用例）。

## 0.8.34 压缩后占用读数标「待刷新」

- `lib/context-truth.js` 新增 `postCompactionReadingPending(session)`：从最新 session 事件往回扫（上限 200 条），只取最近一条 `compaction/end`——它带 `error` → 不算；否则看它之后有没有带 `usage.inputTokens` 的 `assistant/message`，没有 → 待刷新。压缩刚结束时 tokenMeter/contextPressure 量的还是压缩前的数（实测 616K 与诊断 before 615992 一致），新 usage 回来才更新。
- 占用行在 `installContextLine` 的 line() 里：待刷新时输出固定文案（不带数字）「上下文实况：上一次压缩刚完成，占用读数待刷新（要等下一轮请求回来后更新）——此前看到的占用数字是压缩前的，不要当现状。」；从待刷新切回正常时强制发一次（绕过 shouldEmitOccupancy 节流），避免旧文案留在 runtime context 快照里；`installTierDecisionCard` 待刷新时不显示。
- 测试：`test/occupancy-projection.mjs` 补 7 条用例（待刷新判据、最近一条带 error、成功后又来 error、无 compaction/end、文案 zh/en、line() 状态切换强制 emit）。

## 0.8.33 历史思考剥离默认关闭

- `reasoningOffloadEnabled` 默认值由 `true` 改为 `false`：没改过这项设置时，发给模型的请求不再过滤历史 reasoning 块；设置页「上下文压缩」与 `reasoning_offload` 工具可随时打开，打开后行为与 0.8.32 相同（默认保留最近 2 个用户轮）。

## 0.8.32 历史思考剥离（请求级过滤）

- 新增 `lib/reasoning-offload.js`：在 host 平面的 `llm` 实例上包 `prepareCall` / `stream`，只改发给 provider 的请求副本——把「更早用户轮」里的 assistant reasoning 块过滤掉（打开后保留最近 `reasoningOffloadKeepTurns` 个用户轮，默认 2）。带 `thinkingSignature` 的纯文本思考可剥；`redacted` / `encrypted` 块始终保留。删块时同步裁剪 `source.replayState.blocks` 保持块对齐；不动日志、事件和 session 状态。
- 轮的定义：只有「上一步已正常答完（助手未带工具调用）后的新用户消息」才开启新轮；同一 turn 内的插话、手动或意外终止（aborted / interrupted / error / max-tokens / turn 未闭合）后的追话不算新轮。请求侧用 session 事件快照 + 实时事件维护权威轮边界（`lib/reasoning-index.js` 的 `applyTurnBoundaryEvent` / `rebuildTurnBoundaryState`，恢复旧会话或插件中途加载时用 `session.snapshotEvents()` 回放），拿不到完整快照时退回消息序列启发式。
- 新增 `lib/reasoning-index.js`：`reasoning_offload` 工具的 `list` / `read` 能力——流式解压扫描会话日志，只提取 reasoning 元数据（seq、时间、轮次、字符数，不复制正文），索引缓存到 `$DSH_HOME/storages/dsh-compaction-weave/reasoning-index/`，按日志 size/mtime 复用；`read` 按 `seq` 取原文（可限 `maxChars`）。`sessionId` 只接受 `[A-Za-z0-9._-]` 并校验仍在 sessions 根目录内。
- 设置：`reasoningOffloadEnabled`（0.8.33 起默认 `false`，此前默认 `true`）与 `reasoningOffloadKeepTurns`（默认 `2`，0–10）；设置页「上下文压缩」可热保存，`reasoning_offload` 工具可 `status` / `set`；`lib/config.js`、`lib/settings-schema.js`、`lib/summary-config.js` 同步。
- 测试：`test/reasoning-offload.mjs`、`test/reasoning-index.mjs`；全量离线回归通过（唯一失败为既有 `unit/phase1-v070-experience.mjs`）。
- 实测（单个长会话）：请求 reasoning 从 388 块 / 577,932 字符降到 1 块 / 154 字符；provider `totalTokens` 566,180 → 406,650（-159,530，约 -28%）；上下文占用 57% → 41%。

## 1. 压缩档位 `tier`

- `context_compact` 新增可选参数 `tier`：`light`（深压 8%）/ `standard`（标准 16%）/ `heavy`（浅压 24%）；也接受中文别名 `深压` / `标准` / `浅压`（实现在 `lib/compact-tier.js` 的 `normalizeCompactTier`，非法值返回 `invalid`）。
- 会话级记忆：写入 `sessionState.compactTier`（并与 `session.__weaveCompactTier` 同步），后续压缩沿用该档位。
- 覆盖保留比例：`engine._resolvePolicy(agent)` 在该策略没有显式 `retainTokens` 时，用档位比例覆盖 `retainRatio`（默认档位为 `standard` 16%）。
- 自动压缩也按档位：`lib/engine/routing-budget.js` 的预算计算与缓存比较（key / prev）都包含档位。
- 与设置页三个体验预设的关系：内置预设（均衡推荐、省费优先、长会话极速）不改 `retainRatio`，与档位互不冲突；只有显式配置 `retainTokens` 的预设才会覆盖档位。
- 三档命名与比例由本插件自定：light 深压 8% / standard 标准 16% / heavy 浅压 24%。

## 2. `keepFrom` 锚点

- `context_compact` 新增可选参数 `keepFrom`：传当前对话里的原文子串，匹配最近一条包含它的消息，只压这条消息之前，之后原样保留。
- 工具调用配对：锚点前的区间末尾按 `toolPairingBalancedBefore` 回退，保证不截断工具调用与结果的配对。
- 跳过而不是压过锚点：没有检查点时返回 `skipped`（`skipReason: keep-from-needs-checkpoint`）；锚点太早或无法形成可压区间时返回 `keep-from-too-early`；带锚点时不会走全量回退。

## 3. `context_compact` 必选 `choice`

- `choice` 为必选：`files`（同时给 `files` 数组，压缩后按清单重注入文件）或 `skip`（跳过选文件、直接压缩、不注入）；不带 `choice` 不执行压缩。

## 4. 压缩档位决策卡

- 新增 `lib/context-truth.js` 的 `installTierDecisionCard`：上下文占用 ≥ 20% 时，每轮系统提示附上【压缩档位决策卡】。
- 卡上显示：当前占用（`percentOf` 按真实读数算百分比，不再 5% 步长量化；用量与窗口用 `formatTokens` 显示）、当前档位、三档说明，以及调用提示（必须带 `choice`）。
- 档位读取顺序：`session.__weaveCompactTier` → `engine.sessionState.read` → 运行中引擎的 `sessionState` → 默认状态存储；`proactiveEnabled: false` 时不显示。

## 5. 增量被挡时自动回退全量

- 增量区间不可用（如 `retired-prefix`、`no-cache-preserving-range`）时，回退到允许回合内执行的非增量路径（`proactive=true, strictIncremental=false, busyAlreadyHeld=true`），重写旧检查点并提交。
- 修正了之前回退走手动（`proactive=false`）路径时，因回合内 `openTurn` 非空被 `busy` 拦住而失败的问题；回执会注明回退原因。

## 6. 整合 `dsh-context-truth`

- 把 [`deepseekv41flash/dsh-context-truth`](https://github.com/deepseekv41flash/dsh-context-truth)（v0.2.0，MIT）的 `lib/index.js` 复制为 `lib/context-truth.js`，去掉 `@deepseek-ai/schemastery` 的 `Config` schema（改为 `export const Config = undefined`）。
- 保留原功能：每轮真实上下文占用行与摘要假话过滤（`readOccupancy` / `render` / `patchCompactionInstruction` / `patchCompactionRequest` 等）。
- 新增了第 4 条的决策卡 `installTierDecisionCard`。
- 现在只需启用 Weave，不需要再单独装 `dsh-context-truth`；同时装两份会出现重复的占用行。

## 7. 上下文占用行改读引擎的 `contextPressure` 投影

- `readOccupancy` 先读引擎会话面板用的同一份数字（`contextPressure` 投影；按 `usage-projection.ts` 的 wire.view 公式从宿主状态复算 `pressureTokens + surfaceTokens - sampledSurfaceTokens`，无采样时退回 `pressureTokens`；窗口取投影的 `contextWindow`）；投影没有数字时才退回 `tokenMeter.measure` / `requestContext`。
- 每轮组装都会重试读投影；连续 3 次读不到就不再拿自算读数顶替，注入行按「读不到」渲染；读到一次即清零。读取异常时也不再沿用上一次的旧文本。
- 注入节奏（按窗口占用百分比）：<50% 时只在占用上升跨过 20% / 40% 时各提醒一次（回落不提醒；0.8.38 起成功压缩后重新计数）；恰好 50% 静默；50%–75% 每跨 5 个百分点输出一次（55%、60%、…）；≥75% 每次装配都输出，并附「马上到强制压缩线（80%）」提醒。压缩档位决策卡与占用行共用同一判定（`shouldEmitOccupancy`，卡门槛 `minRatio = 0.2`），同进同退。
- `thresholdRatio` 默认从 0.7 改为 0.8，与 weave 引擎默认一致（此前注入行引用 70% 的折叠点，实际是 80%）。
- 原因：`meter.measure` 在压缩后可能沿用压缩前的 provider 用量或走估算，注入数字会在 50K / 700K 之间跳，与面板显示（如 101K / 1M）对不上。
- 显示不再按 5% 步长取整：占用、窗口剩余、距阈值都直接显示投影的真实读数（文本随读数变化，读数变就重注入一次）。

## 引用与致谢


- 上游原版：`NightFrost42/dsh-compaction-weave`（MIT）v0.8.26 —— 本仓库其余全部代码与文档。
- 本次合入的代码：`deepseekv41flash/dsh-context-truth`（MIT）v0.2.0 的 `lib/index.js`（上下文占用行与摘要假话过滤），其中原有中文注释一并保留。

## 测试情况

- 本仓库这一轮跑过的测试：`node test/proactive.mjs`（19 项，0 失败，含新增两条 `keep-from-without-checkpoint-is-skipped`、`keep-from-seq-zero-is-not-treated-as-absent`），`phase-a-reinject-focus-hooks.mjs`、`phase1-redaction-schema-reinject.mjs`、`tools-image-meta.mjs`、`smoke.mjs` 均退出码 0。
- 上游文档中列出的全套基准与发版验证数据来自原版 `v0.8.26`，本仓库的改动没有重跑全套基准。
