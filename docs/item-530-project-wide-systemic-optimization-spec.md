# Item #530 — 全项目系统性根治与架构优化 Gate 1+2 合稿方案（PRD · 技术架构 · 评测与灰度预案）

> **文档状态**：Stage 1（PRD 与范围界定）+ Stage 2（双仓最小高杠杆技术架构 & Stage 4 验证/评测门禁 & Gate 3 灰度预案）合稿，**100% 只读设计阶段，零业务代码/配置/远端写入**，待 Owner 审阅拍板 Gate 1+2 后进入实施。  
> **双仓实测核准基线（最新 HEAD）**：
> - `ciqtek-zhiyu-dsh`：`6d985a3adea5`（含 Item #519 D1–D5，分支 `zhupeng0812-pixel/item-530-systemic-opt`）
> - `recruiting-skills`：`82cb44ecd9d3`（`~/Documents/ChatGPT/recruiting-skills`）
> - **根因证据输入**：Item #524 双模型对抗式交叉互评终版共识报告（Google Gemini 4 Neon × GPT-6.3-Astra，冻结窗口 `2026-12-21 14:43–14:46 CST`，27 份会话 / 986 次 LLM 调用 / `154,620,199` tokens / 906 有效工具动作 / 536 行智联审计 / 27 份 `resolved-stops`）与 Round 2 双向互评底稿。  
> - **面向用户界面变更判定**：**无新增页面、无新增弹窗、无布局/视觉改版**（仅在现有前端状态桥 `bots-panel-bridge.ts` 增加单调 `statusVersion` 乱序防回写，并在既有账号/Bot 元数据中分栏展示自定义 Bot 名与真实执行账号文本）。**不触发 Stage 1.5 三模型 UI 比稿**。

---

## 一、PRD 摘要、目标用户与项目范围

### 1.1 背景与核心目标
Item #524 双模型盲审与对抗式交叉互评证实：当日暴露的跨轮计时提前收尾、BOSS 推荐游标死锁第 3 页、BOSS 10 次空正文假成功与脏长令牌覆写缓存、BOSS 17 次微信/联系方式弹窗误标 `pending_accept`、智联 401 自愈后恰 `2.992s` 复发幽灵告警、智联下载后 32 位档案主键覆盖 9 位聊天 UID、智联 PDF 导出纯数字 `uid` 压过加密简历号、以及单机单日 `154.6M` Token 膨胀与 17 次普通定时简报协议冲突，**全部是项目级共性架构缺陷，而非单机个例**。

本立项面向 **国仪全部 6 台 HR 生产机**（含单账号主槽、供应链多账号 `default`/`slot-2`、传感 Group A 含猎聘 7 条活跃定时）及后续全部新增 HR 用户，以 **双仓最小高杠杆协同**（`ciqtek-zhiyu-dsh` 主导 + `recruiting-skills` 仅最小必要改动 `packages/boss` 与 `packages/zhilian`）一次性系统性拔除上述共性根因，拒绝按候选人或按单机打补丁。

### 1.2 Wave 1 vs Wave 2 分层范围
方案采用 **两波清晰分层**，既支持 Owner 拍板一次性全包开发发布（Option A），也支持先止血验活再降本治理（Option B）：

| 分层 | 支柱 | 根治目标 | 对应 Item #524 共识根因 | 涉及仓 |
| :---: | :--- | :--- | :--- | :--- |
| **Wave 1**（P0 稳定性、零误判与防漏筛） | **支柱 1** | 定时轮次按单次投递独立计时 + 搜索流键补 `sort` + BOSS 推荐游标高水位修复 + 卡片「取回 / 展示 / 未展示待评估」三账守恒 | P0-1（智联 `14:05` 实跑 8 分 9 秒误停、`freshCards` 147 vs 15、缺 `sort`）、P1-1（BOSS 推荐 `146/172` 卡第 3 页） | 双仓（`dsh` + `boss`） |
| **Wave 1**（P0） | **支柱 2** | 身份三栏隔离 + 宿主权威令牌防脏参覆写 + 根除单体 `resume` 空正文假成功 + 智联下载标已读与 PDF 导出加固 | P0-2（BOSS 10 次空正文假成功、`徐*` `224 vs 230`、脏记忆污染）、P0-5（3 次 32 位覆盖 9 位已读失败、2 次导出 400、45s 软超时竞速） | 双仓（`dsh` + `boss` + `zhilian`） |
| **Wave 1**（P0） | **支柱 3** | 统一 BOSS 待同意简历唯一判定源（`type=2 && action=41 && resumeId`）+ 历史误标 `pending_accept` 自动自愈 | P0-3（甲/乙/丙 3 人「换微信/换联系方式」引发 17 次 `accept_attachment` 空转；Item #519 D4B 盲区） | 双仓（`dsh` + `boss`） |
| **Wave 1**（P0） | **支柱 4** | 智联 401 独立错误码 + `syncFromBrowserInHumanMode` 原子串行「先同步 → 先受控验活 → 通过再归档」+ 告警单调代次与 `grace:tool:*` 同步撤回 + 前端 `statusVersion` | P0-4（单次 401 双/三连告警、上下午 100% 复现归档后 `2.992s` 幽灵告警与 `1.475s` 验活窗口） | 双仓（`dsh` + `zhilian`） |
| **Wave 2**（P1/P2 Token 瘦身与契约治理） | **支柱 5** | 精准载荷去重（`recommend`/`search` 按会话版本复用 `jobPrompt`、单岗 `job_prompt_get` 去全量、单人 `calibration_get` 去顶层复写）+ 按角色裁剪无关工具（严守 `@xs` `59/59`）+ 安全轮间卫生与长轮次检查点 | P1-1（`154.6M` 日耗、`142` 工具 `188 KB` 头、`172` 页重复正文 `1.05–2.09 MB`、`111 KB` 与 `59 KB` 冗余、`341K` 单轮峰值） | 单仓（`dsh`） |
| **Wave 2**（P1/P2） | **支柱 6** | 智联内层 `limit → pageSize`、`api.mjs` 报错回显字段与全量缺参、BOSS 隐藏 `conversations.search` + 定时简报/工单契约分离 + D2 白名单与实测语义分离 + Bot 名与真实执行账号分栏展示 + 零 PII 结构化观测 | P0-5（8 次 `UNSUPPORTED_FILTER_FIELD`、4 次缺参、2 次 BOSS 误调）、P1-2（17 次 `bot_send_message` 报错）、P2（D2 审计真实性、`BOSS·陈锦` 展示名歧义、监控 144 假阳性） | 双仓（`dsh` + `zhilian` + `boss`） |

### 1.3 Out-of-Scope 与诚实保留的待补证边界
1. **明确不做（Out-of-Scope）**：
   - 不改动猎聘（`packages/liepin/`、`liepin-cli-manual`）、51job（`packages/51job/`、`51job-cli-manual`）、北森（`beisen-flow-manual`、`assets/beisen/`）、销售提成（`commission-isolation.ts`、`sales-commission-ai-rules`）；
   - 不改动移动端 `apps/mobile/`、上游补丁 `patches/`、网关 `services/relay-gateway/` 与 `services/dingtalk-bridge/`、依赖锁文件 `package.json`/`package-lock.json`、`cordis.patch.yml`；
   - 不修改任何 HR 机的 `schedule.json`、`job-prompts.json`、`bots.json`（活会话与人设）、传感 `com.ciqtek.ac-keepawake`、供应链 `boss:slot-2` `rev=3` 畅聊卡策略、老板本机 BOSS 30 分钟定时；
   - 不修改 `@kadaliao/dsh-bots` 源码，不直接截断原生 `schedule.json` 的 `involvedSessionIds`；
   - 不放松 `packages/boss/scripts/handled-read.mjs:52` 对不可核来信的保守标已读保护（先通过观测补齐拒绝分支诊断，避免误清未读）；
   - 不自动静默删除历史记忆（如 `n-mxww7or64ap4` 脏经验仅提供只读标记/人工复核指引，保留审计线索）。
2. **诚实保留的 4 项待补证假设（不作为未证断言写入承诺）**：
   - 智联 `11:12` / `14:38` 业务 401 的服务端初始触发原因与 `14:38:51` 同步的具体触发来源（`ChannelBrowserTab.tsx:1325-1346` 含 `!isActive` 门禁）；
   - 现场截图左下角状态灯持续颜色与精确时长（因缺少归档同毫秒前端快照与 `activeAlerts` 存量）；
   - `徐*` 换干净 `224` 字符令牌后平台是否另行放行交换、及智联两次导出 400 是否存在额外服务端业务字段约束（本地已确定性根除数字 `uid` 误入参，服务端字段级细节通过新增零 PII 脱敏诊断字段在后续线上补证）；
   - 高上下文长度与模型错误率的直接因果（样本受幸存者偏差影响，仅将 O(N²) 缓存重读放大作为已证实收益依据）。

---

## 二、基于最新 HEAD 的 6 大支柱精确技术设计

> 路径约定：`DSH = packages/dsh-plugin-recruiting/src`，`RS = ~/Documents/ChatGPT/recruiting-skills/packages`。所有行号均基于当前最新 HEAD（`ciqtek-zhiyu-dsh@6d985a3adea5` 与 `recruiting-skills@82cb44ecd9d3`）逐行核对。

---

### Wave 1 · 支柱 1：定时轮次独立投递计时 + 排序流隔离 + BOSS 推荐游标高水位修复 + 卡片三账守恒

#### 1.1 问题精确溯源（最新 HEAD `file:line`）
1. **跨轮计时复用**：`DSH/host/services/round-progress-tracker.ts:158`（`DEFAULT_ROUND_IDLE_RESET_MS = 25 * 60_000`）与 `:255-298`（`getOrCreateRound` 按 `platform::accountId::sessionId` 查找并仅当空闲 `>25m` 才重置）。对 30 分钟定时任务，只要上轮结束时刻距本轮首步间隔 `<=25m`（实测 `21m31s` / `22m21s`），第 3–5 轮继续沿用首轮 `startedAtMs`，导致 `14:05` 轮实跑 `489.343s` 即在首步被判 `32.4/20.0m` 预算耗尽。
2. **搜索流键缺 `sort` 维度**：`DSH/host/tools.ts:4415` 写死 ``streamKey: `search:${effectiveSearchJobId}:${effectiveSearchKeyword}` ``，未纳入智联双排序通道（`匹配优先` vs `综合排序`），两通道共享 `observedStreams` 耗尽标记。
3. **卡片三账失真与 2x 字节预算瓶颈**：`DSH/host/services/compact-card-projector.ts:1218-1231` 将内联预算固定为 `DEFAULT_MAX_INLINE_BYTES = 7_500`（`:236`）且因同时序列化 `freshCards` 与 `items` 两个完全相同的数组而按 **2x 字节扣费**（`:1223`），导致 BOSS 每页仅内联 `1` 张、智联仅 `5` 张；同时 `DSH/host/dsh-plugin.ts:4532`（`projectedData.count = items.length`）覆写计数，其余 `132` 张已取回新卡既未展示也无独立待评估追踪。
4. **BOSS 推荐游标高水位死锁第 3 页**：`RS/boss/scripts/search-cursor.mjs:150-156`：
   ```js
   const endPage = Number(pagination.endPage || 0);
   const prevLastPage = Number(prev?.lastPage || 0);
   const advanced = endPage > prevLastPage;
   const lastPage = Math.max(prevLastPage, endPage);
   const exhausted = pagination.exhausted === true && endPage >= prevLastPage;
   const hasMore = exhausted ? false : (advanced ? pagination.hasMore : (prev?.hasMore ?? pagination.hasMore));
   const nextPage = exhausted ? null : (hasMore === true ? lastPage + 1 : (prev?.nextPage ?? (endPage > 0 ? endPage + 1 : 1)));
   ```
   当历史上曾达到 `prevLastPage = 30` 且后续产生 `prev.hasMore = false, prev.nextPage = 3` 时，即使本次 `recommend` 第 3 页明确返回 `pagination.hasMore = true, endPage = 3`，因 `endPage <= prevLastPage`（`advanced = false`），公式仍沿用 `prev.hasMore = false` 与 `prev.nextPage = 3`，致 `146/172` 次推荐永久卡死第 3 页。

#### 1.2 核心数据结构与状态机变更
1. **`RoundProgressTracker` 绑定单次投递/回合 ID（`DSH/host/services/round-progress-tracker.ts:24-54, 104-170, 232-474`）**：
   - 在 `RoundProgressSnapshot`（`:24-54`）与 `RoundTelemetryRecord`（`:56-72`）新增可选向后兼容字段：`deliveryId: string | null`、`deliveryStartedAt?: string`、`visibleCards: number`、`unshownFreshCards: number`；
   - 新增回合级生命周期方法：
     - `beginTurnDelivery(sessionId: string, deliveryId: string, startedAtMs?: number): void`：在 `sessionDeliveries: Map<string, { deliveryId: string; startedAtMs: number }>` 注册该会话当前活跃投递起点，并自动把同一会话上一份未结算的 `ActiveRoundState`（`state.deliveryId !== deliveryId`）安全落盘遥测并从 `activeRounds` 移除；
     - `endTurnDelivery(sessionId: string, deliveryId?: string | null): Promise<void>`：在 `turn/end`、`turn/abort`、`turn/error` 或会话释放时强制结算并落盘遥测（即使异常退出也准确结算一次）；
   - 重构 `getOrCreateRound(platform, accountId, sessionId, context?: { deliveryId?: string | null; deliveryStartedAtMs?: number | null })`（`:255-298`）：
     - 当存在有效 `deliveryId`（由 `ambientInvokeToolOptions` 或 `sessionDeliveries.get(sessionId)` 提供）时，**完全以 `deliveryId` 是否变更作为新轮分界**，`startedAtMs` 取该次投递的 `deliveryStartedAtMs`（确保 `14:05` 首步 `inbox` 耗时 175s 后显示约 `2.9–3.0m`，准确反映本次投递真实壁钟时间，绝不沿用 `13:35` 旧轮）；
     - 仅当外部无 `turn/start` 上下文（例如纯 CLI/旧单测直接调用 `recordEvent`）时，退回 `roundIdleResetMs` 兼容路径，保障既有单测 100% 零破坏；
     - 明确隔离边界：候选人去重（SQLite/TalentPool）与翻页游标独立持久化，**轮次切换只重置本轮计时与本轮 KPI 计数器，绝不清空跨轮去重或翻页游标**。
2. **宿主 `turn/start` / `turn/end` 接线（`DSH/host/dsh-plugin.ts:12471-12638` + `DSH/host/tools.ts:1219-1234, 4117-4128, 4408-4419, 4983-4998`）**：
   - 在 `dsh-plugin.ts:12513-12526` 的 `eventType === 'turn/start'` 中生成确定性 `deliveryId = turnId || \`turn_${Date.now()}_${randomUUID().slice(0, 8)}\``，记录 `activeSessionDelivery.set(turnKey, { deliveryId, startedAtMs: nowMs })` 并调用 `host.roundProgressTracker.beginTurnDelivery(turnKey, deliveryId, nowMs)`；
   - 在 `dsh-plugin.ts:12528-12638` 的 `turn/end | turn/abort | turn/error` 与 `handleDisposedSession` 中清除 `activeSessionDelivery` 并异步调用 `void host.roundProgressTracker.endTurnDelivery(turnKey)`；
   - 在 `InvokeToolOptions`（`tools.ts:1219-1232`）新增可选 `deliveryId?: string | null` 与 `deliveryStartedAtMs?: number | null`，工具调用包装器（`dsh-plugin.ts:4934` 等）自动注入当前会话的 `deliveryId`/`deliveryStartedAtMs`。
3. **搜索流键补齐 `sort` 维度（`DSH/host/tools.ts:4409-4419`）**：
   - 提取规范化排序维度 `const effectiveSort = compact.sortMode || readFirstNonEmptyString(asPlainObject(input.input?.filters), ['sort']) || readFirstNonEmptyString(input.input, ['sort']) || 'default'`；
   - 将 `:4415` 升级为 ``streamKey: `search:${effectiveSearchJobId}:${effectiveSearchKeyword}:${effectiveSort}` ``。
4. **卡片「取回 / 展示 / 未展示待评估」三账守恒（`DSH/host/services/compact-card-projector.ts:90-120, 1202-1305` + `DSH/host/dsh-plugin.ts:4497-4535`）**：
   - 新增 `unshownFreshCount: number`（恒等于 `freshCount - inlineCount`）及轻量 `pendingEvaluationSummary`（含 `{ fetchedTotal: allCompact.length, freshTotal: freshAll.length, visibleCount: inlineFresh.length, unshownFreshCount, alreadyProcessedCount: alreadyCount, unshownUidsSample: freshAll.slice(inlineFresh.length, inlineFresh.length + 20).map(c => c.uid ?? c.candidateRef) }`）；
   - 消除 `compact-card-projector.ts:1223` 的 2x 重复计费：在 `dsh-plugin.ts:4529-4534` 投影输出时，当 `dataObj.compactProjected === true` 且已含 `freshCards` 时，**不再同时序列化完整双份 `freshCards` + `items`**（保留 `items` 作为向后兼容主数组，`freshCards` 仅在无 `items` 时保留或由 `compact-card-projector` 单份按 `1x` 预算装填，立即可将同字节预算下每页可见卡片数翻倍至 `2x`），且**绝不再用 `items.length` 覆写 `totalReturned` 或 `freshCount`**，显式输出 `visibleCount`、`freshCount`、`unshownFreshCount` 满足恒等式 `freshCount === visibleCount + unshownFreshCount`；
   - `roundProgressTracker.recordEvent`（`sourcing_page`）同步累计 `freshCards`（取回新卡）、`visibleCards`（展示给模型）与 `unshownFreshCards`（未展示待评估），在 `progressBanner` 存在未展示新卡时显式提示，杜绝隐性漏选。
5. **BOSS 推荐/搜索游标高水位修复（`RS/boss/scripts/search-cursor.mjs:148-184`）**：
   - 修复更新规则，严格维护以下 3 条不变量：
     1. **永不原地死锁不变量**：当 `!exhausted && pagination.hasMore === true` 时，若 `endPage >= prevLastPage`，则 `hasMore = true, nextPage = endPage + 1`；若 `endPage < prevLastPage`，检查原有游标是否已损坏/落后（`prev?.hasMore !== true || !Number.isInteger(prev?.nextPage) || prev.nextPage <= endPage`）——若已落后或 `prev.hasMore === false`，**自动纠偏为 `hasMore = true, nextPage = endPage + 1`**；仅当原高水位健康且严格超前（`prev.hasMore === true && prev.nextPage > endPage`，如人工显式重扫第 1 页）时保留 `prev.nextPage`；
     2. **明确区分当前页与高水位**：新增向后兼容字段 `currentPage: endPage`、`highWaterPage: Math.max(prevLastPage, endPage)`，保留 `lastPage` 与 `nextPage` 语义不变；
     3. **停滞（`stoppedBy === 'stagnant'`）不伪造 `hasMore = false` 锁页**：若平台仍报 `pagination.hasMore === true`，`nextPage` 推进至 `endPage + 1` 而不卡死在旧页。
   - **多账号与旧游标兼容性**：游标文件位于各槽位独立 `dataRoot/整理索引/search-cursors.json`（`default` 与 `slots/slot-2` 物理隔离），`schemaVersion: 1` 保持不变；线上存量已卡死在 `lastPage=30, hasMore=false, nextPage=3` 的游标文件无需手工删除，升级后下一次 `recommend --resume` 即自动推进至第 4 页脱困。

---

### Wave 1 · 支柱 2：权威短主键 / 宿主托管不透明长令牌 + 杜绝单体空正文假成功 + 智联身份防覆写与导出加固

#### 2.1 问题精确溯源（最新 HEAD `file:line`）
1. **BOSS 非空脏 `securityId` 覆盖权威缓存**：
   - `DSH/host/services/node-cli-runner.ts:9484-9490`（`channelResume('boss')`）使用 `candidateObj = { ...cached, ...nonEmptyCaller }`，只要模型传入非空字符串（无论是 `224→230`、`748→1533` 幻觉改写，还是 8–9 位纯数字 `uid`），无条件覆盖权威缓存 `cached.securityId`；
   - `DSH/host/services/node-cli-runner.ts:6131-6137` 与 `:6262-6272`（`hydrateBossWriteInput`）在 `request-attachment` / `accept-attachment` / `send` / `greet` 同样将 `existingCand.securityId` / `out.securityId` 排在 `found.securityId` / `hydratedSecurityId` 之前——**Item #519 D4B 仅在缺参时 4 级补全，完全不拦截模型传入的非空脏参！**
2. **BOSS 单体 `resume` 退出码 2 假成功链**：
   - `RS/boss/scripts/operations.mjs:559-569` 返回 `ok: false, resume: null, resumeText: null` → `:665-667` 置 `complete = false` → `RS/boss/cli/platform.mjs:289-297` 在 `result.ok === false` 分支中优先匹配 `result.complete === false` 误映为 `status: 'partial'`（`exitCode = 2`）而非 `status: 'failed'`；
   - `DSH/host/services/node-cli-runner.ts:2188-2203`（`isPartialReadSuccess`）未校验子命令类别及 `payload?.data?.ok !== false`，把 `resume` 退出码 2 折叠为 `category: 'success', code: 'PARTIAL_OK'` → `:12093-12121` 置 `ok = true, errorCode = null, errorMessage = null`；
   - `DSH/host/dsh-plugin.ts:4876-4911`（`renderChannelResumeCompact`）即使 `fullText === null && archivedObj === null`，照样打印 `【在线简历已读取】`。
3. **智联下载后 32 位档案主键覆盖 9 位聊天 UID**：
   - `DSH/host/tools.ts:5735` 在 `channelDownloadAttachmentTool` 调用 `maybeAutoMarkReadAfterVerifiedAction` 时写死 `uid: workbenchArchived.uid ?? input.uid`；而 `TalentPoolStore` 归档历史候选人时 `workbenchArchived.uid` 可能是 32 位非数字旧档案主键，直接覆盖 `input.uid`（9 位聊天数字 UID），令 `node-cli-runner.ts:7797-7830` 以 32 位 `targetId` 标已读报 `ZHILIAN_CONTACT_CONTEXT_MISSING`。
4. **智联在线 PDF 导出优先级倒置 + 45s 软超时竞速**：
   - `DSH/host/tools.ts:4548` 将未校验的 `candidateRef`（IM 场景可能是 10 位数字 `uid`）写入 `contactMeta.zhilian.resumeNumber`；`:4621` 将其作为 `resumeNumberHint` 传入 `maybeAutoExportZhilianOfficialPdf`，且 `:4622` 硬编码 `enterScene: 'RECOMMEND_TAB'`；
   - `DSH/host/tools.ts:2285-2295` 将 `params.resumeNumberHint` 排在第一位直接短路，压过了 `origReqBody.resumeNumber`（`:2289`，已存真实 32 位 `kxvQ...` 加密简历号）；且 `RS/zhilian/scripts/online-export.mjs:42-45` 未拒绝纯数字 `resumeNumber`；
   - `DSH/host/tools.ts:156-172, 2336-2416` 45 秒 `withSoftTimeout` 仅竞速不取消底层导出并立即在 `finally` 释放 `zhilianInFlightExports`，导致底层 172s 后仍发 `createExportTask` 却无取文件追踪，易造成重复创建或误判已取回。

#### 2.2 核心设计方案（双仓协同）
1. **三栏身份硬隔离模型（跨 BOSS / 智联通用）**：
   - 在插件层严格区分三个独立身份概念，严禁跨栏混用：
     - `chatUid`：平台原始数字用户/聊天 ID（BOSS `^\d+$` 8–10 位；智联 `userMasterId`/`userId` `^\d+$`）；
     - `opaqueRef`：平台不透明加密令牌（BOSS `securityId` 非纯数字长令牌；智联 `resumeNumber` 非纯数字 12+ 位如 `kxvQ...`）；
     - `archiveId`：本地 `TalentPoolStore` 档案主键（可能为历史 32 位兼容键），仅用于本地审阅台/留痕索引，**严禁回灌平台协议 `uid` 或 `resumeNumber` 入参**。
2. **BOSS 权威短主键 & 宿主托管长令牌防脏参覆写（`DSH/host/services/node-cli-runner.ts:5380-5435, 6115-6300, 9440-9512` + `compact-card-projector.ts`）**：
   - **短句柄透出与缓存强索引**：在 `indexBossReadResult`（`:5380-5414`）及 `bossCandidateCache`/`bossConversationCache` 中按 `(slotScope, numericUid)` 维护权威记录 `{ numericUid, securityId, encryptGeekId, encryptJobId, lid, suid, source, updatedAtMs }`；卡片投影除保留既有字段兼容外，提供稳定短键 `uid`（纯数字）与可选 `localRef`（如 `boss:<numericUid>`），允许模型仅传 `uid` / `localRef`，由宿主在执行前零失真展开 `securityId`；
   - **脏参校验与防覆写门禁**（统一抽取 `resolveAuthoritativeBossSecurityId` 覆盖 `channelResume` `:9440-9493` 与 `hydrateBossWriteInput` `:6131-6272`）：
     - **规则 A（禁纯数字冒充 `securityId`）**：若入参 `candidateRef`/`securityId` 为纯数字 `/^\d+$/`，一律识别为 `numericUid` 而**绝不写入 `candidate.securityId`**；仅按该 `numericUid` 在当前账号槽位执行 4 级权威缓存补全；若仍无真实 `securityId`，离线直接返回 `ok: false, errorCode: 'BOSS_SECURITY_ID_MISSING'`（0 网络，绝不发给 BOSS）；
     - **规则 B（非空入参与权威缓存冲突裁决）**：若模型传入非空非数字 `callerSecurityId`，先按同账号 `numericUid`（或公共前缀 `>= 32` 字符模糊反查同账号缓存，覆盖 `224 vs 230` 公共前缀 `107`、`748 vs 1533` 公共前缀 `605`、`756 vs 755` 公共前缀 `561`）定位权威缓存 `cachedSecurityId`：
       - 若 `callerSecurityId !== cachedSecurityId`：
         - **绝不允许 `callerSecurityId` 覆写本地缓存**；
         - 对只读 `resume`（当且仅当同账号 `numericUid` 唯一匹配，或公共前缀 `>= 32` 仅命中唯一候选人）→ **优先采用权威 `cachedSecurityId` 自动纠偏**，并在结果元数据附加 `tokenResolution: { source: 'host_cache_corrected', callerLen, authoritativeLen }`；若命中多条冲突或找不到权威依据且长度异常（例如出现超长重复子串 `len > 900`）→ 安全阻断返回 `ok: false, errorCode: 'BOSS_SECURITY_ID_CONFLICT'`，引导重新拉取列表/历史；
         - 对一切写操作（`request-attachment` / `accept-attachment` / `send` / `greet`）→ **严格零外发脏参**：若按权威 `numericUid` 唯一命中同账号最新有效 `cachedSecurityId` 且调用方传入了明显失真副本（同前缀截断/尾部重复），可采用权威缓存或按严格策略阻断回显 `BOSS_SECURITY_ID_CONFLICT`（默认：**写操作一旦 `callerSecurityId !== cachedSecurityId` 且未命中最新同回合单人历史，阻断返回 `BOSS_SECURITY_ID_CONFLICT` 要求先只读核对，绝不盲发脏参或错人外发**，严格采纳 GPT 互评 P0 ③ 纪律！）。
3. **杜绝单体 `resume` 空正文假成功（双仓协同）**：
   - **`RS/boss/cli/platform.mjs:279-306` + `RS/boss/scripts/operations.mjs:559-570, 664-670`**：
     - 在 `operations.mjs:559-569` 显式标记 `singleEntityRead: true`（或由 `platform.mjs` 依据 `command === 'resume'` 判定）；
     - 在 `platform.mjs:279-306` 中，当 `command === 'resume'` 且 `(result.ok === false || (!result.resume && !result.resumeText))` 时，**绕过 `:289` 的 `partial` 分支**，直接返回 `status: 'failed'`, `error.code = decryptErrorCode ? reasonToCode(decryptErrorCode, 'RESUME_READ_FAILED') : 'RESUME_READ_EMPTY'`, 退出码 `1`；
     - 保留分页列表命令（`conversations` / `recommend` / `search` / `history`）的 `status: 'partial'`（退出码 `2`）语义不变。
   - **`DSH/host/services/node-cli-runner.ts:2185-2204, 12087-12128`**：
     - `classifyPlatformSignal` 新增可选参数 `subcommand?: string`，定义白名单 `const PAGINATED_PARTIAL_OK_SUBCOMMANDS = new Set(['conversations', 'recommend', 'search', 'jobs', 'inbox', 'history'])`；
     - `isPartialReadSuccess` 严格收紧为：
       ```ts
       const dataOkNotFalse = !(
         payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data) &&
         (payload.data as Record<string, unknown>).ok === false
       )
       const isPaginatedSubcommand = !subcommand || PAGINATED_PARTIAL_OK_SUBCOMMANDS.has(subcommand)
       const isPartialReadSuccess =
         exitCode === 2 &&
         isPaginatedSubcommand &&
         dataOkNotFalse &&
         payloadCode !== 'READ_INCOMPLETE' &&
         (payload?.status === 'partial' || payloadCode === 'RESULT_INCOMPLETE') &&
         payload?.data !== null &&
         payload?.data !== undefined
       ```
     - 单体 `resume` 返回 `exitCode === 2` 或 `data.ok === false` 或 `(!data.resume && !data.resumeText && !data.text)` 时，一律判为 `ok: false, category: 'business_error', errorCode: 'RESUME_READ_INCOMPLETE'`。
   - **`DSH/host/dsh-plugin.ts:4808-4912`（`renderChannelResumeCompact`）**：
     - 当 `obj.ok === false` 或（非 `execute === false` 预览态且 `!fullText && !archivedObj`）时，**严禁输出 `【在线简历已读取】`**；改为输出明确的失败/空正文诊断块：`【在线简历读取失败/正文为空 · platform=...】` + 原始 `errorCode`、`decryptError`、`status`、`tokenResolution`，并附硬提醒「正文为空严禁凭推测下结论，严禁将无证据推测写入经验记忆」。
4. **智联下载后标已读保留聊天 UID（`DSH/host/tools.ts:5721-5741` + `node-cli-runner.ts:7783-7833`）**：
   - `tools.ts:5735` 彻底改为仅传经过校验的原始聊天 UID：
     ```ts
     const chatUidForMarkRead =
       pickNumericId([input.uid, rawInp.userId, rawInp.uid, dataObj.uid, dataObj.userId]) ??
       (input.platform !== 'zhilian' ? (workbenchArchived.uid ?? input.uid) : input.uid)
     ```
     绝不用 `workbenchArchived.uid`（32 位历史档案主键）覆盖 9 位智联聊天 UID；同时在 `node-cli-runner.ts:7797-7818` 对 `zhilian` 优先筛选纯数字 `directUid`，若 `hints.uid` 为 32 位非数字自动落入 `zhilianResumeToUidCache` 反查 9 位聊天 UID。
5. **智联在线 PDF 导出防纯数字覆写与软超时状态机（双仓协同）**：
   - **`RS/zhilian/scripts/online-export.mjs:42-45`**：在 `normalizeExportInput` 中增加纯数字拒收校验：
     ```js
     if (/^\d+$/.test(resumeNumber)) {
       throw makeError('INVALID_ARGUMENT', 'resumeNumber 不能为纯数字聊天 UID，须传入智联加密简历编号');
     }
     ```
   - **`DSH/host/services/node-cli-runner.ts:9756-9785`**：`channelResume('zhilian')` 成功返回时，在 `res.data` 中显式附带 `resolvedResumeRoute: { resumeNumber: zhilianInput.resumeNumber, jobNumber: zhilianInput.jobNumber, resumeLanguage: zhilianInput.resumeLanguage, context: zhilianInput.context }`；
   - **`DSH/host/tools.ts:2272-2335, 4544-4553, 4614-4625`**：
     - 定义 `pickEncryptedZhilianResumeNumber(candidates)` 严格过滤 `/^\d+$/` 及长度 `< 12` 的值；
     - `tools.ts:4548`（写 `contactMeta.zhilian.resumeNumber`）与 `:4621`（调 `maybeAutoExportZhilianOfficialPdf`）优先取 `result.data.resolvedResumeRoute?.resumeNumber`，其次取 `pickEncryptedZhilianResumeNumber([origReqBody.resumeNumber, candidateRef, archived.candidateRef])`；`:4622` 依 `finalChannel === 'im'` 传 `'IM_SESSION'`；
     - `tools.ts:2285-2295` 重构优先级：**1. 已校验非纯数字 `origReqBody.resumeNumber` / `resolvedResumeRoute.resumeNumber` → 2. `origRespResume.resumeNumber` → 3. 非纯数字 `rawInp.resumeNumber` / `candObj.resumeNumber` → 4. 非纯数字 `params.resumeNumberHint` → 5. 非纯数字 `zlMeta.resumeNumber` / `originalResume.resumeId` → 6. `lookupZhilianResumeRouteHint`（过滤纯数字）**；若最终仍无合法加密 `resumeNumber`，直接返回 `{ attempted: false, ok: false, skippedReason: 'missing_encrypted_resume_number' }`（0 网络，绝不发 400）。
   - **`DSH/host/tools.ts:156-172, 2336-2417`（45s 软超时防竞速与防重复创建）**：
     - 在 `maybeAutoExportZhilianOfficialPdf` 中为 `cliRunner.exportZhilianOnlineResume` 传入受控 `AbortController` 并在 `zhilianExportPendingByKey: Map<string, { state: 'in_flight' | 'accepted_pending_fetch'; startedAtMs: number; expiresAtMs: number; promise: Promise<unknown> }>` 维护导出状态（TTL 10 分钟）：
       - 45s 软超时触发时：若底层仍在排队未发送请求则通过 `signal` 取消；若已发出/已受理，**不删除 `zhilianExportPendingByKey` 占位锁**，标记状态为 `'accepted_pending_fetch'`，返回 `{ attempted: true, ok: false, status: 'accepted_pending_fetch', format: 'pdf', errorCode: 'ZHILIAN_ONLINE_EXPORT_TIMEOUT', fetchedPdf: false }`；底层 promise 最终完成时自动静默完成归档并清理状态（失败则清理允许后续人工重试），**确保既绝不误报已取得官方 PDF，也绝不因立即释放标记引发重复 `createExportTask`**。
   - **多账号兼容性**：缓存键 `scopedCacheKey('boss', ...)`、`zhilianExportPendingByKey`、`zhilianExportQuotaStore` 均严格包含 `accountId` 槽位前缀，`default` 与 `slot-2` 零串扰。

---

### Wave 1 · 支柱 3：统一 BOSS 待同意简历唯一判定源 + 历史误标 `pending_accept` 自动自愈

#### 3.1 问题精确溯源（最新 HEAD `file:line`）
1. **双处独立误判**：
   - `DSH/host/services/inbox-reconciler.ts:423-437`：只要 `dialogObj` 满足 `Number(dialogObj.type) === 1` 或文本命中裸正则 `/附件简历|发送.*简历|是否同意|接受简历/` 即判 `pendingResumeAccept = true`；
   - `DSH/host/dsh-plugin.ts:2531-2536`：独立拷贝了完全相同的 `Number(dialogObj.type) === 1 || /附件简历|发送.*简历|是否同意|接受简历/` 逻辑向模型输出 `msg.pendingResumeAccept = true`；
   - 而上游权威实现 `RS/boss/protocol/scripts/boss/domain/chat-events.mjs:33-65` 明确要求：`dialog.type === 2` && 存在文本含 `同意` 且 `url` 含 `type=sendaction` 的按钮 && `aid === "41"` && `extends.resumeId` 非空 && 匹配 `candidateUid` && 后续无我方 `aid=41` 结案。
2. **持久状态只清 `pending_download` 不清旧 `pending_accept`**：
   - `DSH/host/services/inbox-reconcile-store.ts:843-859` 与 `:986-996` 在历史证实无附件时，仅写了 `if (attachmentState === 'pending_download')`，导致一旦写入 `pending_accept`（甲/乙/丙 3 人交换微信/联系方式），跨轮永远锁死在 `attachmentState = 'pending_accept'` + `replyTriageState = 'needs_download'`，并经 `inbox-reconciler.ts:1123-1144` 与 `compact-card-projector.ts:1771-1812` 每轮重新浮出触发 `accept_attachment` 空转（17 次失败）。

#### 3.2 核心设计方案（双仓对齐单一真源）
1. **上游单一权威三态判定函数（`RS/boss/protocol/scripts/boss/domain/chat-events.mjs:33-65` + `RS/boss/scripts/operations.mjs:572-574`）**：
   - 在 `chat-events.mjs` 新增导出 `classifyPendingResumeAccept(messages = [], candidateUid = '', options = {})`，返回结构化三态：
     ```js
     // status: 'valid' | 'invalid' | 'insufficient_evidence'
     {
       status, // 'valid' 仅当严格命中 type=2 + 同意 + type=sendaction + aid=41 + extends.resumeId + !settled
       offer: status === 'valid' ? { securityId, uid, aid, resumeId, annexType, resumeName, mid, acceptType: 3 } : null,
       reason: 'valid_resume_offer' | 'settled_by_staff' | 'non_resume_exchange_dialog' | 'no_resume_accept_dialog' | 'history_incomplete' | 'missing_dialog_structure',
       nonResumeExchangeKind: 'wechat_exchange' | 'contact_exchange' | null
     }
     ```
   - `findPendingResumeAccept` 改为 `classifyPendingResumeAccept(...)?.offer ?? null`，100% 保持原签名与行为不变；
   - 在 `operations.mjs:572-574`（`history` / `attachments` 读取结果）中附加只读字段 `pendingResumeAcceptState`（由 `classifyPendingResumeAccept(history.messages, p.uid, { historyComplete: history.historyComplete })` 计算），让 CLI 成为唯一判定真源。
   - **关于 Item #519 D4C（`operations.mjs:295` + `adapter.mjs:987`）的协同决策**：因 Wave 1 已对 `packages/boss` 做最小高杠杆改动，推荐顺手纳入 D4C 6 行修复——在 `operation === 'accept-attachment'` 分支中仅因 `candidate-attachment-already-sent` 拦截，不再因历史曾发过 `aid=37` 求简历（`resume-request-already-recorded`）阻断接受候选人后续发来的 `aid=41` 有效邀请，确保真实待同意简历 100% 畅通（且不影响 `request-attachment` 任何防重逻辑）。
2. **DSH 插件彻底消除裸正则与双处口径分裂（`DSH/shared/` + `DSH/host/services/inbox-reconciler.ts:415-465` + `DSH/host/dsh-plugin.ts:2520-2565` + `DSH/host/services/compact-card-projector.ts:1720-1800`）**：
   - 新增共享纯模块 `DSH/shared/boss-pending-resume-accept.ts`（零 I/O），提供 `evaluateBossPendingResumeAccept(messages, options)`：
     - 若入参已带上游权威 `pendingResumeAcceptState`（来自 `recruit-boss history`）直接采信；
     - 否则按与 `chat-events.mjs:33-65` **逐字段 100% 等价规则**（`dialog.type === 2` && `buttons` 含 `同意` + `type=sendaction` + `aid=41` + `extends.resumeId` && `!settled`）返回 `valid` / `invalid` / `insufficient_evidence`；
     - **彻底删除 `inbox-reconciler.ts:425-426` 与 `dsh-plugin.ts:2534-2535` 中的 `Number(dialogObj.type) === 1` 与裸正则 `/是否同意/`**！
   - `inbox-reconciler.ts:454-461` 同步增强业务分流：当 `dialog` 为「交换微信 / 交换联系方式」（匹配 `/微信|加个?v|vx|wx|电话联系|方便.*电话|交换联系方式|联系方式/`）且 `pendingResumeAcceptState !== 'valid'` 时，明确设 `pendingResumeAccept = false`、`hasPendingAttachment = false`、`needsHrDecision = true`，交由 HR 决策流处理而绝不再误调 `accept_attachment`；
   - `compact-card-projector.ts:1721-1727`：BOSS 收件摘要行不再用泛化正则把无按钮证据的交换弹窗推升为 `pending_accept`，且当 `threadState` 已存有新鲜完整历史否定证据时强制 `effectivePendingResumeAccept = false`。
3. **历史误标 `pending_accept` 安全自愈（`DSH/host/services/inbox-reconcile-store.ts:810-887, 929-1020` + `tools.ts:5170-5190`）**：
   - `HistoryInspectionSummary` 扩展 `historyComplete?: boolean`、`pendingResumeAcceptState?: 'valid' | 'invalid' | 'insufficient_evidence'`；
   - `recordHistoryInspection`（`:977-1017`）新增严格自愈条件：
     - **仅当 `attachmentState !== 'downloaded_verified'` 且 `summary.historyComplete !== false` 且 `hasVerifiedHistoryMessages` 且 `summary.pendingResumeAcceptState === 'invalid'` 且 `summary.hasPendingAttachment === false`**：
       - 若 `attachmentState === 'pending_accept'` 或 `'pending_download'` → 统一回退为 `attachmentState = 'none'`、`attachmentEvidence = null`、`healedFromHistory = true`，更新 `historyVerifiedNoAttachmentMsgTimeMs`；
       - 若 `replyTriageState === 'needs_download'` → 清除并按 `candidateDeclined` / `needsHrDecision` / `hasUnansweredQuestion` 重算（如甲/乙/丙自动由 `pending_accept + needs_download` 自愈为 `none + needs_hr_decision`）；
     - 若 `pendingResumeAcceptState === 'insufficient_evidence'`（例如历史不完整或缺少原始 `dialog.buttons` 字段）→ **保守不清空现有 `pending_accept`**，仅记录待复核，100% 防止误删真实待同意卡；
     - `compact-card-projector.ts:1771-1797` 与 `inbox-reconcile-store.ts:855-859` 同步将 `shouldHealLegacyFalsePending` 覆盖范围从仅 `'pending_download'` 扩展为 `('pending_download' || 'pending_accept') && isHistoryVerifiedNoAttachment`；
   - **零硬编码、多账号兼容**：`inbox-reconcile-store.ts` 全部键按 `platform::accountId::uid` 隔离，任意 HR 机、任意主副槽拉取到该线程的新鲜完整历史后自动逐线程自愈。

---

### Wave 1 · 支柱 4：智联 401 状态机与恢复告警代次收口

#### 4.1 问题精确溯源（最新 HEAD `file:line`）
1. **双来源告警分裂**：`DSH/host/services/specialist-blocker-watcher.ts:466` 仅校验 `typeof parsed?.code === 'string'`，对智联 `platform-stop.json` 中数值 `code: 401`（`RS/zhilian/scripts/zhilian.mjs:840`）回退为 `'PLATFORM_STOPPED'`，进而判 `isSessionExpiryOnly = false` 生成 `:stop:risk`；同时工具失败生成 `:tool:risk`（`L1582-1596` 因 `ZHILIAN_PLATFORM_PAUSED` 不匹配 `isAuthIssue`），导致单次 401 必发双告警。
2. **恢复前置 `doctor()` 竞态 + `grace:tool:*` 漏撤回（`2.992s` 幽灵告警精确根因）**：
   - `DSH/host/services/channel-coordinator.ts:4124`（`syncFromBrowserInHumanMode`）在 `:4146` 归档 `platform-stop.json` **之前**调用 `ensurePlatformWorkspaceReady` → `:3081` 执行 `doctor` → `RS/zhilian/cli/doctor.mjs:337-343, 607-615` 输出 `存在平台停止记录（401）` → `node-cli-runner.ts:12129-12133` → `DSH/host/index.ts:469-501` 喂给 `blockerWatcher.observeToolOrCliBlocker` 排入 3s 定时器 `grace:tool:zhilian:default:risk`；
   - 紧接着 `:4146` 归档删除文件，`specialist-blocker-watcher.ts:1431-1446`（以及 `:2046` `markPlatformRecovered`）清掉冷却却**只撤销 `grace:stop:*`（与 `grace:lock:*`）、漏撤销 `grace:tool:*`**，且 `scheduleGraceEscalation`（`:934-947`）回调到期时**不复核当前状态或事件代次**，导致上下午 100% 恰在归档后 `2.992s` 注入旧 `doctor` 401 告警；
   - 同时 `:4146` 先归档、`:4272` 才调 `whoami` 验活（实测窗口 `1.475s`），若新快照依然失效会二次落停；且 `http-api.ts:1471-1474` 自动同步后未显式通知 `blockerWatcher.markPlatformRecovered`。
3. **前端状态快照缺版本号**：`DSH/client/lib/bots-panel-bridge.ts:2801-2827`（25s 轮询）与 `:3605-3616`（SSE/回调 `onChannelStatusChanged`）均无版本门禁，且 `:3612` 调用 `resolveAggregatedPlatformDotTone([...perPlat.values()])` 漏传 `activeBlockers`。

#### 4.2 核心设计方案（双仓协同）
1. **智联 401 独立错误码 + 受限只读恢复验活许可（`RS/zhilian/scripts/zhilian.mjs` + `cli/dispatch.mjs` + `cli/errors.mjs`）**：
   - **`zhilian.mjs:822-852`**：当 `isRisk(res.status, payload)` 触发时，判定 `const isSessionOnly401 = spec.pathname === 'session' && (res.status === 401 || Number(payload?.code) === 401) && !/验证码|滑块|风控|频繁|限流|封禁|冻结|安全验证|403|429/.test(String(payload?.message || ''))`：
     - 仍严格失效 sidecar 缓存、记录 `recordZhilian401Kick` 并落盘 `platform-stop.json`（附加 `stopCategory: isSessionOnly401 ? 'session_expired' : 'risk_or_blocked'`）；
     - 抛出错误码：`isSessionOnly401 ? 'ZHILIAN_SESSION_EXPIRED' : 'ZHILIAN_PLATFORM_PAUSED'`；
     - 在 `RS/zhilian/cli/errors.mjs:77-115, 231-260` 登记 `ZHILIAN_SESSION_EXPIRED`（明确归入需重新登录的 auth/session 类错误，不与风控验证混淆）。
   - **`zhilian.mjs:474-497, 907-955` + `cli/dispatch.mjs:327-364`（受限只读 `--probe-session-stop`）**：
     - 仅为 `recruit-zhilian whoami` 增加内部只读参数 `--probe-session-stop`（`jobs`/`quota`/一切业务读写命令硬拒此参数）；
     - 当传入 `--probe-session-stop` 且磁盘存在 `platform-stop.json` 时，先读取并严格校验该停机文件仅属于 `session_expired`（`endpoint === 'session' && (httpStatus === 401 || Number(code) === 401) && stopCategory !== 'risk_or_blocked'` 且无风控关键词）：
       - 校验不通过（例如 403/429/风控/验证码停机）→ **立即 fail-closed 抛出 `ZHILIAN_PLATFORM_PAUSED`**，绝不绕过任何风控停机！
       - 校验通过 → 发放进程内一次性只读 `sessionRecoveryPermit`，允许在持有读 `account.lock` 的前提下仅执行单次 `GET /api/session` 验活，**全程不删除也不修改 `platform-stop.json`**；验活成功返回 `ok: true` + 身份，验活仍 401 则原停机文件完好无损。
2. **`syncFromBrowserInHumanMode` 原子串行重排（`DSH/host/services/channel-coordinator.ts:1120-1124, 3050-3099, 4110-4295, 4465-4505, 5355-5375, 8114-8142` + `node-cli-runner.ts:8599-8608, 8900-8914, 12129-12134` + `host/index.ts:469-501` + `http-api.ts:1471-1475`）**：
   - 在 `NodeCliRunner` 的 `runChannelCommand` / `channelDoctor` / `channelWhoami` 增加内部选项 `internalRecoveryProbe?: boolean`（以及 `probeSessionStop?: boolean`）；`notifyExecutionObserver`（`node-cli-runner.ts:12129-12133`）透传 `isInternalRecoveryProbe: options.internalRecoveryProbe === true`；`host/index.ts:469-501` 遇 `isInternalRecoveryProbe === true` 时**绝不调用 `blockerWatcher.observeToolOrCliBlocker`**（但仍保留内部诊断日志用于排障！）；
   - 重排 `syncFromBrowserInHumanMode`（`channel-coordinator.ts:4110-4488`）为严格原子 4 步：
     1. **工作区就绪检查（不污染告警器）**：调用 `ensurePlatformWorkspaceReady(..., { internalRecoveryProbe: true })`（内部 `doctor` 标 `internalRecoveryProbe: true`，不触发 `grace:tool:*`）；
     2. **单向同步浏览器快照**：执行 `performOneWayBrowserSync(slotKey, directSnapshot)`；
     3. **受控内部验活（停机文件尚未删除）**：对智联若检测到 `session_expired` 停机文件，调用 `whoami` 时传 `{ internalRecoveryProbe: true, probeSessionStop: true }`（其他平台亦传 `{ internalRecoveryProbe: true }`）；若验活失败（仍 401/风控），`platform-stop.json` 原样保留，直接停留在 `intervention_required`，**零 1.475s 假恢复窗口**；
     4. **仅验活通过后原子归档与通知恢复**：`whoamiRes.ok === true` 后才执行 `autoArchiveSessionExpiryStopOnRelogin(slotKey)`，紧接着通过依赖回调通知 `blockerWatcher.markPlatformRecovered(platform, slotId, { scope: 'session_stop' })`（同时在 `http-api.ts:1471-1474` 对返回健康态的同步兜底调用）；
   - **单调递增 `statusVersion`**：在 `ChannelSessionStatus`（`DSH/shared/types.ts:392`）新增 `statusVersion?: number`，在 `ChannelSessionCoordinator` 维护 `slotStatusVersion: Map<ChannelSlotKey, number>`，每次 `transition()`（`channel-coordinator.ts:8114-8142`）原子 `+1` 写入 `next.statusVersion`。
3. **单一告警指纹 + 单调递增事件代次（`incidentEpoch`）+ 精准取消 `grace:tool:*`（`DSH/host/services/specialist-blocker-watcher.ts:455-482, 702-722, 863-950, 1405-1446, 1552-1650, 2041-2061`）**：
   - **`classifyStopReason` 对齐数值 401 与 `session` 端点（`:455-482`）**：
     ```ts
     const rawCode =
       (typeof parsed?.code === 'string' && parsed.code.trim()) ||
       (typeof parsed?.code === 'number' && Number.isFinite(parsed.code) ? String(parsed.code) : '') ||
       (typeof parsed?.signal === 'string' && parsed.signal.trim()) ||
       (typeof errObj?.code === 'string' && errObj.code.trim()) ||
       'PLATFORM_STOPPED'
     const isSession401 =
       (Number(parsed?.code) === 401 || parsed?.httpStatus === 401) &&
       (!parsed?.endpoint || parsed.endpoint === 'session')
     const isSessionExpiryOnly = !hasRisk && (hasExpiry || isSession401 || parsed?.stopCategory === 'session_expired')
     ```
   - **统一单一告警指纹**：同一槽位的会话过期事件，无论源自 `platform_stop`（`platform-stop.json`）还是 `tool_blocker`（`ZHILIAN_SESSION_EXPIRED` / `*_LOGIN_REQUIRED` / `SESSION_EXPIRED`），**统一使用同一指纹 `platform:${slotKey}:incident:auth`**（风控使用 `platform:${slotKey}:incident:risk`，写锁使用 `platform:${slotKey}:incident:lock`），彻底消灭“同一 401 发两张告警”；
   - **单调递增事件代次（`incidentEpoch`）与防误清守卫**：
     - 维护 `slotEpochByCategory: Map<string, number>`（键 `${slotKey}:${category}`，每次对应类别恢复时原子 `+1`）；
     - 将 `graceTimers` 从 `Map<string, Timeout>` 升级为 `Map<string, { timer: ReturnType<typeof setTimeout>; slotKey: string; category: string; capturedEpoch: number }>`；
     - `scheduleGraceEscalation` 入队时捕获 `capturedEpoch = getSlotCategoryEpoch(slotKey, category)`；回调到期时及 `escalateAlert` 投递 `@zp` 前**两次核验** `capturedEpoch === getSlotCategoryEpoch(slotKey, category)`（且若源自 `platform_stop` / `doctor` 停机文案，同步核验 `this.platformStopPresent.get(slotKey) !== false`）；过期代次静默丢弃并累加诊断计数 `suppressedStaleGraceCount`；
     - 当 `wasStopPresent && !stop.present`（`:1431-1446`）或 `markPlatformRecovered`（`:2041-2061`）触发时：
       - 递增该槽位对应类别（`auth` 及同源 `risk`，**绝不递增并发独立类别如 `lock`/`disambiguation`/`quota`，也绝不误清并发新产生的真实风控或工单告警！**）的 `incidentEpoch`；
       - 遍历 `graceTimers` 同步撤销全部匹配该 `slotKey` 且 `capturedEpoch < nextEpoch` 的 **`grace:stop:*` 与 `grace:tool:*`** 定时器；
       - 按精准谓词消解已激活旧告警并清理对应冷却键。
4. **前端状态快照版本守卫与阻断项对齐（`DSH/client/lib/bots-panel-bridge.ts:2801-2827, 3605-3616`）**：
   - 引入辅助函数 `shouldAcceptSlotStatus(prev, incoming)`：当双方均有正整数 `statusVersion` 时，仅接受 `incoming.statusVersion >= prev.statusVersion`（防止慢速 25s 轮询旧快照回写覆盖刚刚推送的绿灯）；
   - 修复 `:3612` 在 `onChannelStatusChanged` 中调用 `resolveAggregatedPlatformDotTone([...perPlat.values()], unresolvedBlockers.filter(b => b.platform === st.platform))`，消除无 `activeBlockers` 参数引发的瞬时色差。

---

### Wave 2 · 支柱 5：全项目 Token 瘦身三联击

#### 5.1 问题精确溯源（最新 HEAD `file:line` 与 Item #524 校准字节账单）
1. **三处确定性载荷重复序列化**：
   - `DSH/host/dsh-plugin.ts:4505-4507, 4780-4805`：`recommend`/`search` 既在 JSON 前拼接整段 `【当前岗位提示词】` 正文，又在 `projected.data.jobPrompt.prompt` 里完整再序列化一遍；当日 `172` 次 BOSS 推荐共 `2,779,426 B`（仅 3 份不同岗位正文合计 `17,772 B`），单份纯岗位正文累计即达 **`1,046,970 B`**（按会话版本首帧下发可再削减同会话内全部重复帧，合计可省 `~2.09 MB`）；
   - `DSH/host/tools.ts:3803-3839` + `dsh-plugin.ts:1701-1745`：`recruit_job_prompt_get` 传入 `jobId`/`jobTitle` 查单岗时，仍把全量 `configuredItems` 塞进 `items` 返回（单次高达 **`111,425 B`**）；
   - `DSH/host/tools.ts:6900-6919`：`recruit_calibration_get` 单人查询时将 `items[0]` 全部大文本字段（`resumeText`、`attachmentText`、`structuredSections`）整块复制到顶层，单次直接翻倍（多余 **`~59 KB`**）。
2. **首步重底噪（142 项未裁剪工具声明 = `187,836 B` UTF-8）**：
   - 非 `@xs` 专员 `tools.deny = 0`，`@boss` / `@zhilian` 暴露了全部 `59` 个 `recruit_*`（含 14 个北森、8 个旧猎聘、6 个 `@zp` 大管家、清锁、推知遇等）与无关开发类工具，导致 BOSS/智联首步即达 `87K–96K` tokens。
3. **长轮次堆积（单轮 89 步冲至 `341,873` tokens、多轮堆叠至 `194,820` tokens）**：
   - `DSH/host/services/round-hygiene-supervisor.ts:9-10, 472-558` 默认 `rotateMinTasks = 2, rotateMinPromptTokens = 80_000` 仅在轮间生效且对定时轮 5 轮未及时切题（`b35e1ac4` 前两轮仅 `96K`/`99K` 且执行空隙不足或调度未切），单轮内则因载荷冗余不断放大缓存重读。

#### 5.2 核心设计方案（零破坏 `@xs` 隔离墙、零破坏 `bots.json` 活数据）
1. **第一击 · 三处载荷精准去重**：
   - **`renderChannelSourcingCompact`（`DSH/host/dsh-plugin.ts:4505-4507, 4717-4806`）**：
     - 彻底消除双份输出：正文只保留在单一位置（前置简明区不再重复打印整段 `jp.prompt` 正文，仅在 JSON `jobPrompt` 中承载一次；或按会话版本控制）；
     - 新增按会话内存缓存 `sessionJobPromptDigestCache: Map<string, Map<string, string>>`（以 `sessionId` 为第一级键、`${jobKey}|${platform}` 为第二级键、值 `${version ?? 0}:${sha256(prompt).slice(0, 12)}`；在 `handleDisposedSession` / `turn/end` 超过上限时 LRU 清理，防止内存泄漏）：
       - **同会话首次命中该 `(jobKey, digest)`**：下发完整单份 `jobPrompt`（含 `prompt` 正文）；
       - **同会话后续翻页命中相同 `(jobKey, digest)`**：仅下发极简引用 `{ jobKey, jobTitle, version, calibrationStatus, unchanged: true, promptOmittedReason: 'same_version_already_sent_in_session' }`（`< 220 B`）；
       - **岗位提示词版本变化或新会话**：哈希不同自动下发完整新版正文！
       - **与 Item #510 协同**：若本会话已在 `turn/start` 通过 `calibrationTruthText` 注入过相同 `jobKey + version` 的完整校准台真源，亦保持单份不重复。
   - **`recruit_job_prompt_get` 单岗精简（`DSH/host/tools.ts:3803-3839` + `shared/schemas.ts` + `dsh-plugin.ts:1701-1745, 5705-5734`）**：
     - Schema 新增可选布尔参数 `includeAll?: boolean`（默认 `false`）；
     - 当传入 `jobId` 或 `jobTitle` 且 `includeAll !== true` 时：
       - 若 `resolved.matched` 命中：`items` 仅返回 `[resolved.matched]`（1 条），`count = 1`，附 `totalConfiguredCount: configuredItems.length`；
       - 若未命中：`items: []`，附轻量索引 `availableJobs: configuredItems.map(i => ({ jobKey: i.jobKey, platform: i.platform, jobTitle: i.jobTitle, version: i.version, calibrationStatus: i.calibrationStatus }))`（不含万字 `prompt` 正文）；
       - 无 `jobId` 且无 `jobTitle`（或 `includeAll === true`）时：保持原全量列表行为 100% 兼容。
   - **`recruit_calibration_get` 去顶层整块复制（`DSH/host/tools.ts:6900-6920` + `shared/schemas.ts`）**：
     - 单人查询（`items.length === 1`）时，完整正文统一仅保留在 `items[0]` 内；顶层移除重复大字段（`resumeText`、`attachmentText`、`structuredSections`、`candidate` 整块对象），仅保留轻量标量摘要（`uid`、`platform`、`candidateName`、`resumeTotalChars`、`attachmentTextStatus`、`attachmentTextTotalChars`）；同时提供 `includeLegacyTopLevel?: boolean`（默认 `false`）兼容特殊脚本调用方。
2. **第二击 · 按角色动态裁剪工具暴露（零改运行态 `bots.json` + 100% 守护 `@xs` 59/59 隔离墙）**：
   - **新增纯策略模块 `DSH/host/services/role-tool-profile.ts`**，定义各角色对 **59 个 `recruit_*` 工具** 的最小必要白名单（取补集得到 `denyRecruitingTools`）：
     | 角色 | 保留的 `recruit_*` 工具 | 裁剪掉的 `recruit_*` 工具数 | 关键保护约束 |
     | :--- | :--- | :---: | :--- |
     | **`@boss` / `@boss-*`** | `recruit_channel_{accounts,whoami,jobs,quota,recommend,search,inbox,conversations,history,resume,attachments,download,cursors,request_attachment,accept_attachment,send,greet,mark_read}`（18）+ `recruit_job_prompt_get` + `recruit_round_save_review` + `recruit_workbench_import_resumes` + `recruit_calibration_{list,get}`（共 **23** 个） | **36** 个（8 旧猎聘 + 14 北森 + 6 大管家 + 8 总控/知遇/钉钉/清锁/建Bot/更新） | 100% 保留 BOSS 全闭环 + 多账号 `slot-2` 全部能力 |
     | **`@zhilian` / `@zhilian-*`** | 同上（**不含 `recruit_channel_accept_attachment`**，共 **22** 个） | **37** 个 | 消除智联误调 BOSS 专属 `accept_attachment` |
     | **`@job51` / `@job51-*`** | 同智联（**不含 `accept_attachment` 与 `mark_read`**，共 **21** 个） | **38** 个 | 与 51job 能力边界严格一致 |
     | **`@liepin` / `@liepin-*`** | 22 个通用工具 + **全部 8 个兼容 `recruit_liepin_*`**（共 **30** 个） | **29** 个（14 北森 + 15 总控/大管家/BOSS专属） | **零破坏传感 7 条猎聘定时旧工具调用！** |
     | **`@beisen`** | 14 个 `recruit_beisen_*` + `recruit_job_prompt_get` + `recruit_calibration_{list,get}`（共 **17** 个） | **42** 个（全部四平台寻聘与总控写工具） | 100% 保留个人态/OpenAPI/Offer/AI 电话双引擎 |
     | **`@zp`（总控）** | 保留除 8 个旧版 `recruit_liepin_*` 外全部工具（若本机 `disabledPlatforms` 含 `liepin`/`51job` 则按需裁剪，保持 **51** 个） | **8** 个 | 100% 保留大管家、清锁、建 Bot、推知遇、全平台查控能力 |
     | **`@xs`（销售提成）** | **0 个（全部 59/59 禁用）** | **59/59 严格不变** | **`commission-isolation.ts` 0 字节触碰！** `ALL_RECRUITING_TOOL_NAMES` 严格维持 `59` 个（**0 新增顶层 `recruit_*` 工具**），运行时如叠加裁剪永远与 `bot.tools.deny` 取并集，严禁任何松动！ |
   - **运行时安全注入机制（`DSH/host/dsh-plugin.ts:12888-12960`）**：
     - 在 `ctx.inject(['agents'], ...)` 遍历和监听每个 agent 创建时（同 `attachScopedPrompt` 旁），仅对非 `@xs`、非外部未知 Bot 的招聘角色检测 `actx.get?.('tools')?.restrict` 方法是否存在；若宿主支持 `actx.tools.restrict({ deny })`，按 `role-tool-profile.ts` 施加会话级只读声明裁剪（可逆、退出即释放、**0 字节写入 `bots.json`**）；若宿主版本不暴露该方法，自动安全降级为无副作用 no-op，**并同步在 `account-bot-service.ts` 新建副号 Bot 模板与 `presets/bots-team.json` 中为新装机器预设最小必要工具策略**；
     - **关于 DSH 原生编码/开发工具（如 `edit`/`write`/`apply_patch`）的审慎边界**：Stage 3 实施前先在本地实测验证招聘专员是否依赖任何原生工具（确认仅依赖 `bot_send_message`、`skill`、`memory_*` 及可选只读 `read`），将明确与招聘完全无关的写代码/IDE 工具放入可开关配置 `pruneNonRecruitingDevTools`（默认对专员开启、对 `@zp` 保守保留、对 `@xs` 完全不触碰，以免影响提成脚本运行）。
3. **第三击 · 安全边界内的轮间卫生与长轮次控制（`DSH/host/services/round-hygiene-supervisor.ts:7-11, 472-558` + `round-progress-tracker.ts`）**：
   - 在 `RoundHygieneSupervisor` 中区分「**定时寻聘专员会话**」（匹配 `activeSchedules`）与「人工对话会话」：
     - 新增可选配置 `scheduledRotateMinTasks = 1`、`scheduledRotateMinPromptTokens = 65_000`（原 `80_000 / 2` 仍保留给非定时会话，不打断人工追问连续性）；
     - 确保多账号专属 Bot（`default` + `slot-2`，如 `@boss-mengqing`、`@zhilian-mengqing`）全部经 `resolveAccountBot` 纳入巡检，**且严禁直接修改或截断原生 `schedule.json` 的 `involvedSessionIds`**；
   - 在 `round-progress-tracker.ts` 进度横幅中增加高步数检查点提示（例如单轮 `pagesScanned >= 12` 且已有 `resumesRead >= 5` 时提示先落盘 `recruit_round_save_review` 避免单轮滚雪球至 89 步）。

---

### Wave 2 · 支柱 6：跨平台参数契约、定时简报通道与治理观测收口

#### 6.1 跨平台参数契约对齐（双仓协同）
1. **智联内层 `limit → pageSize` 自动提升（`DSH/host/services/node-cli-runner.ts:2751-2786, 3159-3215`）**：
   - 在 `normalizeZhilianChannelInput` 中，解析 `inputObj.limit` 与 `mergedFilters.limit`：若为 `1..50` 合法整数且顶层 `defaults.pageSize` 未由显式顶层 `limit` 覆盖（或直接按显式值提升），将其提升为 `top.pageSize`，并把 `'limit'` 加入 `ZHILIAN_SEARCH_SCOPE_STRIP_KEYS`（`:2768-2778`）与 `ZHILIAN_RECOMMEND_SCOPE_STRIP_KEYS`（`:2780-2786`）从 `mergedFilters` 中彻底剔除，100% 根除 8 次 `UNSUPPORTED_FILTER_FIELD`。
2. **对齐 `recommend` 的 `input` 与 `extraInput` 及手册（`DSH/host/tools.ts:691-702` + `dsh-plugin.ts:5982-5986` + `presets/skills/zhilian-cli-manual/SKILL.md:50-71`）**：
   - `channelRecommendInputSchema` 增加兼容可选字段 `input: optionalJsonObjectField`，执行时将 `{ ...(input.input ?? {}), ...(input.extraInput ?? {}) }` 合并透传给 `cliRunner.channelRecommend`；
   - 将 `presets/skills/zhilian-cli-manual/SKILL.md:59` 统一修正为 `"extraInput": { "filters": ... }`（同时注释兼容 `input`），消除文档与 Schema 错配。
3. **智联 `api.mjs` 报错透明化 + `attachments` 缺参一次报全与缓存补全（`RS/zhilian/scripts/api.mjs:35-44` + `DSH/host/services/node-cli-runner.ts:9953-9992`）**：
   - `RS/zhilian/scripts/api.mjs:35-38`（`cleanFilters`）：找出全部非法键 `const bad = Object.keys(filters).filter(k => !allowed.includes(k))`，抛出携带详细信息的错误 `Object.assign(new Error(\`UNSUPPORTED_FILTER_FIELD: ${bad.join(',')}\`), { code: 'UNSUPPORTED_FILTER_FIELD', details: { unsupportedFields: bad, allowedFields: allowed } })`；
   - `RS/zhilian/scripts/api.mjs:43`（`planRequest`）：一次收集所有缺失的 `e.required` 字段 `const missing = e.required.filter(...)`；若 `missing.length > 0`，抛出 `Object.assign(new Error(\`MISSING_${missing[0]} (all missing: ${missing.join(', ')})\`), { code: \`MISSING_${missing[0]}\`, details: { missingFields: missing } })`（100% 兼容既有 `MISSING_<field>` 错误码测试，同时一次把全部缺项告知调用方）；
   - `DSH/host/services/node-cli-runner.ts:9953-9978`：对智联 `attachments`，若缺 `jobNumber`/`resumeNumber`/`language`，优先从同账号 `zhilianConversationCache` / `zhilianResumeToUidCache` 自动补齐（缺 `attachmentId` 时仍离线快速返回完整缺参提示，不盲调 CLI）。
4. **BOSS 消除 `conversations.search` 误导（`DSH/host/dsh-plugin.ts:6495-6513` + `presets/skills/boss-cli-manual/SKILL.md`）**：
   - 在 `recruit_channel_conversations` 描述与 `action` 字段说明中醒目标注 `schema / filters / count / search / quick-greetings 仅支持智联招聘（zhilian），BOSS/猎聘/51job 仅支持 action="list"`；同步在 `boss-cli-manual/SKILL.md` 明确写明 BOSS 会话列表只支持 `action: "list"`，严禁调用 `search`。

#### 6.2 定时简报 vs 工单报告清晰契约（0 新增顶层工具，守住 `@xs 59/59`）
- **根因**：17 次 `bot_send_message` 失败（10 次非工单传 `status` + 7 次缺 `to`）源于 `dsh-plugin.ts:593` 与手册统一写「调用 `bot_send_message`（省略 `to`，必传 `status`）」，未区分「工单会话（`ticket-*`）」与「普通定时轮会话（非工单）」。
- **零新增顶层工具的最小根治设计**：
  1. **宿主前置契约守卫（`DSH/host/dsh-plugin.ts:764-792, 11416-11456`）**：新增纯函数 `evaluateScheduledBriefingMessageGuard(toolName, args, { isDispatcherSession, isTicketSession, isAutomatedTurn })`：
     - 在非 `@zp`、非工单会话（`!isTicketSession`）中调用 `bot_send_message` 时：
       - 若传了 `status`（`done`/`blocked`/`question`/`progress`）→ 离线拦截返回清晰可操作指引 `NON_TICKET_STATUS_FORBIDDEN`：「当前为普通定时/直聊会话（非工单），原生 `bot_send_message` 不支持 `status` 参数；常规简报请直接正文输出（或省略 `status` 显式传 `to: "@zp"`），若遇真实卡点请去掉 `status` 并显式传 `to: "@zp"` 上报。」；
       - 若省略了 `to` → 离线拦截返回 `NON_TICKET_RECIPIENT_REQUIRED`：「当前为普通定时/直聊会话（非工单），不能省略 `to`；如需向招聘总控汇报真实卡点请显式传 `to: "@zp"`（且不传 `status`），常规轮次总结请直接正文输出。」**绝不替无授权模糊收件人静默改投**；
     - 在真实工单会话（`isTicketSession === true`）中完全放行原工单协议，100% 保留真实卡点 `status: "blocked"`/`"question"` 上报与 Item #519 D5 守卫！
  2. **提示词与手册三处精准对齐**：更新 `dsh-plugin.ts:593`（`specialistBlockerLine`）及 `buildRecruitingScheduledRoundSopV3`、`presets/zhiyu-recruiting/AGENTS.md`、`presets/skills/boss-cli-manual/SKILL.md`、`presets/skills/zhilian-cli-manual/SKILL.md`，将「工单会话回报」与「普通定时轮简报/卡点上报」分列两行清晰规则。

#### 6.3 治理、显示名与零 PII 结构化观测收口
1. **Item #519 D2 审计语义分离（`DSH/host/services/boss-coexistence-receipt.ts:120-142, 274-291` + `RS/boss/scripts/bridge.mjs:91-114`）**：
   - 在 `RS/boss/scripts/bridge.mjs:91-114`（`readChatCoexistenceReceipt`）支持双模式识别，**100% 向后兼容存量手测收据**：
     - **模式 1（同槽真实实测收据）**：`verificationKind !== 'dsh_protocol_baseline_allowlist'` 且满足原有 `verified && effectConfirmed && historyConfirmed && postWhoamiOk && platformStopAbsent && accountLockAbsent && markReadVerified` 字段 → 返回 `{ userId, sendVerified: true, markReadVerified: true, verificationKind: 'live_slot_verified' }`；
     - **模式 2（DSH 协议白名单基线许可）**：`verificationKind === 'dsh_protocol_baseline_allowlist'` 且 `protocolSourceSha256 === sourceHash` 且 `dshSingleLaneIsolated === true` 且 `Boolean(baselineVerifiedRequestId)` 且 `platformStopAbsent === true` 且 `accountLockAbsent === true` 且 `Boolean(verifiedAt)` → 返回 `{ userId, sendVerified: true, markReadVerified: true, verificationKind: 'dsh_protocol_baseline_allowlist', liveSlotSelfTested: false }`；
   - 在 `DSH/host/services/boss-coexistence-receipt.ts:274-291`（待上游 `bridge.mjs` 同步打包到位后）：自动装配写入诚实语义字段——`verificationKind: 'dsh_protocol_baseline_allowlist'`、`dshSingleLaneIsolated: true`、`liveSlotSelfTested: false`、`protocolBaselineAllowed: true`、`baselineVerifiedRequestId`，**不再对未在本槽实测的自动装配文件伪写 `effectConfirmed: true` / `historyConfirmed: true` / `markReadVerified: true`**；同时绝不覆写既有真实实测文件（如供应链 `default` `2026-12-09` 收据永久保留 `live_slot_verified`）。
2. **Bot 自定义名与真实执行账号分栏展示（`DSH/shared/pinyin-slug.ts:587-609` + `DSH/host/services/account-bot-service.ts:764-845` + `DSH/host/dsh-plugin.ts:12980-12996` + `DSH/shared/types.ts`）**：
   - **保留人工自定义名不强改**：`pinyin-slug.ts:593-598` 维持不强行覆写人工改名；
   - **显式分栏展示与差异提醒**：
     - 在 `AccountSlotBotSummary` 与工具结果多账号元数据中始终分栏提供 `botDisplayName`（Bot 名称，如 `BOSS·陈*`）与 `activeAccountName` / `activeAccountId`（当前真实执行账号）；
     - 当单槽主号 `botDisplayName` 含 `·<名称>` 后缀且与当前真实 `whoami` 姓名不一致时，计算只读标示 `displayNameMatchesActiveAccount: false` 并：
       - 在系统提示 `boundAccountScopePrompt`（`dsh-plugin.ts:12980-12996`）中明确告知专员「当前真实执行账号为 `<activeAccountName>`（slot=`<accountId>`），请勿以 Bot 昵称代替真实账号身份」；
       - 在面板 `AccountSlotBotSummary` 文本副标分栏呈现 `Bot 名 / 当前账号`（零布局改版，纯元数据与提示文案对齐），彻底消除人因与提示词混淆。
3. **零 PII 结构化观测升级（`DSH/host/services/round-progress-tracker.ts`、`node-cli-runner.ts`、`tools.ts`、`specialist-blocker-watcher.ts`、`diagnostics.ts`）**：
   - 统一沉淀结构化、零 PII 诊断字段（严禁写入候选人姓名、手机号、邮箱、Cookie、Token）：
     - **轮次与卡片三账**：`roundId`、`deliveryId`、`wallSec`、`returnedCards`、`freshCards`、`visibleCards`、`unshownFreshCards`；
     - **令牌与缓存命中**：`tokenResolutionSource`（`caller | host_cache_hydrated | host_cache_corrected | conflict_blocked`）；
     - **主结果与附属子动作分离**：`primaryOutcome`（`succeeded | partial_paginated | protective_block | business_error | auth_expired | risk_blocked`）与 `sideEffects: { autoMarkRead?: { attempted, ok, targetIdKind, errorCode }, onlineExport?: { attempted, status, errorCode } }`，彻底终结 144 项监控假阳性并 100% 捕获空正文与导出超时；
     - **告警代次与抑制统计**：`incidentEpoch`、`incidentFingerprint`、`suppressedStaleGraceCount` 暴露至 `diagnostics.ts` 诊断报告。

---

## 三、双仓改动矩阵、Vendor 同步与零触碰守卫清单

### 3.1 `recruiting-skills` 最小高杠杆改动矩阵（基于 `82cb44ecd9d3`）

| 所属 Wave | 文件路径（相对 `recruiting-skills` 根） | 改动摘要 |
| :---: | :--- | :--- |
| **Wave 1** | `packages/boss/scripts/search-cursor.mjs`（`:148-184`） | 修复高水位 `endPage <= prevLastPage` 时卡死 `hasMore=false, nextPage=3` 缺陷，新增 `currentPage`/`highWaterPage`，保不变量 `!exhausted && hasMore => nextPage > endPage` |
| **Wave 1** | `packages/boss/scripts/operations.mjs`（`:294-298, 559-574, 664-670`） | ① 单体 `resume` 失败显式标记不走 `partial`；② `history`/`attachments` 输出上游 `pendingResumeAcceptState`；③（推荐顺带）D4C `accept-attachment` 不受 `aid=37` 历史索件阻断 |
| **Wave 1** | `packages/boss/cli/platform.mjs`（`:279-306`） | `command === 'resume'` 且 `ok === false` 或正文为空时返回 `status: 'failed'`（退出码 `1`），不再折叠成 `status: 'partial'`（退出码 `2`） |
| **Wave 1** | `packages/boss/protocol/scripts/boss/domain/chat-events.mjs`（`:33-65`） | 新增结构化三态函数 `classifyPendingResumeAccept`（`valid`/`invalid`/`insufficient_evidence`），`findPendingResumeAccept` 复用之 |
| **Wave 1** | `packages/boss/protocol/src/platforms/boss/adapter.mjs`（`:987-1010`，仅 D4C 启用时） | `exchangeAction === 'accept'` 时仅因已有附件阻断，不被历史 `aid=37` 阻断 |
| **Wave 1** | `packages/zhilian/scripts/online-export.mjs`（`:42-45`） | `normalizeExportInput` 前置硬拒纯数字 `resumeNumber`，抛 `INVALID_ARGUMENT` |
| **Wave 1** | `packages/zhilian/scripts/zhilian.mjs`（`:474-497, 822-852, 907-955`） | ① `endpoint === 'session'` 401 抛独立 `ZHILIAN_SESSION_EXPIRED` 并落 `stopCategory: 'session_expired'`；② `whoami --probe-session-stop` 受限只读许可（严禁绕过风控/403/429 停机） |
| **Wave 1** | `packages/zhilian/cli/dispatch.mjs`（`:327-364`）+ `cli/errors.mjs`（`:77-115, 231-260`） | 透传 `whoami --probe-session-stop` 并登记 `ZHILIAN_SESSION_EXPIRED` 错误码与中文提示 |
| **Wave 2** | `packages/zhilian/scripts/api.mjs`（`:35-44`） | `UNSUPPORTED_FILTER_FIELD` 回显非法字段名与白名单；`e.required` 一次返回全部缺失字段列表 |
| **Wave 2** | `packages/boss/scripts/bridge.mjs`（`:91-114`） | `readChatCoexistenceReceipt` 兼容并支持 `dsh_protocol_baseline_allowlist` 诚实模式（与既有 `live_slot_verified` 100% 兼容） |
| **Wave 1+2** | `packages/boss/tests/*`、`packages/zhilian/tests/*` | 新增 `T-530-RS-01..12` 对应单测文件 |

> **`vendor/recruiting-skills/` 重建与离线同步要求**：  
> - **必须重建并离线同步**！因为 Wave 1 包含 `packages/boss`（游标高水位、单体 `resume` 失败态、`classifyPendingResumeAccept`）与 `packages/zhilian`（导出拒纯数字、401 独立码与 `--probe-session-stop`）核心改动，Stage 3 在 `recruiting-skills` 测试全绿后，必须使用 `node scripts/bundle-recruiting-cli.mjs --source <recruiting-skills-dir>` 重建本地 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/` 并通过 4 平台 `--help` 冒烟，且在向 6 台 HR 机热挂时**仅同步 `vendor/recruiting-skills/packages/{boss,zhilian}`**（严禁触碰目标机 `vendor/recruiting-skills/packages/{liepin,51job}` 与 `node_modules`！）。

### 3.2 `ciqtek-zhiyu-dsh` 改动矩阵（基于 `6d985a3adea5`）

| 所属 Wave | 文件路径（相对 `ciqtek-zhiyu-dsh` 根） | 改动摘要 |
| :---: | :--- | :--- |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts` | 绑定 `deliveryId` / `deliveryStartedAtMs`，新增 `beginTurnDelivery` / `endTurnDelivery`，新增卡片三账字段与结构化遥测 |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts` | 卡片三账守恒（`freshCount === visibleCount + unshownFreshCount`）、去 2x 重复计费、同步 BOSS `pending_accept` 自愈分支 |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/shared/boss-pending-resume-accept.ts`（**新增**） | 与上游 `chat-events.mjs` 100% 同构的 BOSS 待同意简历三态判定单一真源 |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts` | 删除 `L425-426` `dialog.type===1` 与裸 `/是否同意/`，改用共享三态判定，交换微信/联系方式入 `needsHrDecision` |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/inbox-reconcile-store.ts` | 新鲜完整历史 `pendingResumeAcceptState==='invalid'` 时自动自愈清除历史 `pending_accept` / `needs_download`，保留 `downloaded_verified` 与 `insufficient_evidence` |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts` | ① BOSS `resolveAuthoritativeBossSecurityId` 防脏参覆写与禁纯数字冒充；② `isPartialReadSuccess` 严限分页列表且 `data.ok !== false`；③ 智联 `channelResume` 透出 `resolvedResumeRoute`、已读优先数字 UID；④ `internalRecoveryProbe` 与 `probeSessionStop` 支持；⑤（Wave 2）智联 `limit → pageSize` 提升与 `attachments` 缓存补全 |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/tools.ts` | ① `L4415` 流键补 `sort`；② `L5735` 下载后标已读保留聊天数字 UID；③ `L2285/4548/4621` 导出过滤纯数字并修正 `enterScene` + 45s 软超时状态机防重复创建；④ `InvokeToolOptions` 透传 `deliveryId`；⑤（Wave 2）`job_prompt_get` 单岗精简、`calibration_get` 去顶层复写、`channelRecommendInputSchema` 兼容 `input` |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts` | `syncFromBrowserInHumanMode` 原子串行「先同步→先受控验活（不喂告警器）→通过再归档→通知恢复」；`transition()` 维护单调 `statusVersion` |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/services/specialist-blocker-watcher.ts` | `classifyStopReason` 兼容数字 `401` 与 `endpoint:"session"` 统一指纹；单调 `incidentEpoch`；恢复时同步撤回 `grace:stop:*` 与同源 `grace:tool:*` 并二次核验 |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/host/index.ts` & `http-api.ts` | `index.ts:469` 抑制 `isInternalRecoveryProbe` 喂告警器；`http-api.ts:1471` 自动同步健康态补通知 `markPlatformRecovered` |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/shared/types.ts` | 为 `ChannelSessionStatus`、`RoundProgressSnapshot`、`AccountSlotBotSummary` 等扩展可选向后兼容字段 |
| **Wave 1** | `packages/dsh-plugin-recruiting/src/client/lib/bots-panel-bridge.ts` | `statusVersion` 乱序防回写 + `L3612` 传 `unresolvedBlockers` 对齐色灯 |
| **Wave 1+2** | `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | Wave 1：`turn/start`/`end` 接线 `RoundProgressTracker`、`L2531` 改用共享三态判定、`L4876` 禁空正文报“已读取”、`L4532` 卡片三账；Wave 2：`L4780` `jobPrompt` 去双份与同会话版本复用、按角色运行时 `actx.tools.restrict`、`bot_send_message` 定时简报守卫、`conversations` 平台枚举注释、账号显示名分栏提示 |
| **Wave 2** | `packages/dsh-plugin-recruiting/src/host/services/role-tool-profile.ts`（**新增**） | 招聘各角色最小必要工具白名单策略（严守 `@xs` `59/59` 与 `@liepin` 兼容） |
| **Wave 2** | `packages/dsh-plugin-recruiting/src/host/services/round-hygiene-supervisor.ts` | 区分定时专员与人工会话切题阈值（定时 `1` 任务 / `65K`，多账号全覆盖，不动 `schedule.json`） |
| **Wave 2** | `packages/dsh-plugin-recruiting/src/host/services/boss-coexistence-receipt.ts` | 审计语义分离（`dsh_protocol_baseline_allowlist` vs `live_slot_verified`），不覆写既有实测收据 |
| **Wave 2** | `packages/dsh-plugin-recruiting/src/host/services/account-bot-service.ts` + `diagnostics.ts` | 分栏暴露 `botDisplayName` vs `activeAccountName` 差异提醒；诊断页暴露轮次/三账/代次抑制计数 |
| **Wave 2** | `presets/zhiyu-recruiting/AGENTS.md`、`presets/skills/boss-cli-manual/SKILL.md`、`presets/skills/zhilian-cli-manual/SKILL.md`、`presets/skills/zp-dispatch-playbook/SKILL.md` | 对齐定时简报 vs 工单契约、智联 `extraInput` 与 BOSS 禁 `conversations.search`、空正文禁沉淀记忆（**4 份非猎聘手册，0 触碰 `liepin`/`51job`/`beisen`/`sales-commission`**） |
| **Wave 1+2** | `packages/dsh-plugin-recruiting/tests/item-530-*.test.ts`、`eval/item-530-eval-suite.ts`、`eval/run-eval.mjs` | 新增 `T-530-01..24` Vitest 单测与 `E-530-01..12` Golden Eval |

### 3.3 零触碰红线门禁守卫命令（Stage 3/4 强制校验必须 0 bytes diff）

```bash
# 1. recruiting-skills 零触碰路径检查（输出必须完全为空）
git -C ~/Documents/ChatGPT/recruiting-skills diff --stat 82cb44ecd9d3 -- \
  packages/liepin \
  packages/51job \
  package.json \
  package-lock.json

# 2. ciqtek-zhiyu-dsh 零触碰路径检查（输出必须完全为空）
git diff --stat 6d985a3adea5 -- \
  apps/mobile \
  patches \
  services/relay-gateway \
  services/dingtalk-bridge \
  packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts \
  presets/commission-bot.json \
  presets/sales-commission \
  presets/skills/liepin-cli-manual \
  presets/skills/51job-cli-manual \
  presets/skills/beisen-flow-manual \
  packages/dsh-plugin-recruiting/assets/beisen \
  packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs \
  packages/dsh-plugin-recruiting/cordis.patch.yml \
  packages/dsh-plugin-recruiting/package.json \
  packages/dsh-plugin-recruiting/package-lock.json \
  skills/beisen-offer

# 3. 顶层 recruit_* 工具数与 @xs tools.deny 严格维持 59/59 检查
node -e '
const fs = require("node:fs");
const iso = fs.readFileSync("packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts", "utf8");
const m = iso.match(/ALL_RECRUITING_TOOL_NAMES[^=]*=\s*\[([\s\S]*?)\]/);
const names = [...m[1].matchAll(/\x27(recruit_[a-z0-9_]+)\x27/g)].map(x => x[1]);
console.log({ isoCount: names.length, exact59: names.length === 59 });
if (names.length !== 59) process.exit(1);
' && npm --prefix packages/dsh-plugin-recruiting exec vitest run tests/item-254-tool-output-schema.test.ts
```
同时全周期禁止触碰任何 HR 机的 `schedule.json`、`job-prompts.json`、`bots.json`、`com.ciqtek.ac-keepawake`、供应链 4 专属 Bot 与 `boss:slot-2` `rev=3` 畅聊卡策略、传感 7 条猎聘定时、老板本机 BOSS 30 分钟定时、外部引力波节点与 `47.111.167.219`。

---

## 四、完整验证与评测计划（Stage 4 门禁）

### 4.1 `recruiting-skills` 新增单测清单（`T-530-RS-01..12`）与全量门禁

| 用例编号 | 所属支柱 | 离线验证场景与确定性断言 |
| :---: | :---: | :--- |
| `T-530-RS-01` | 支柱 1 | 存量 `search-cursors.json` 含 `lastPage:30, hasMore:false, nextPage:3`，本次 `recommend` 返回 `startPage:3, endPage:3, hasMore:true` → 更新后 `hasMore:true, nextPage:4, currentPage:3, highWaterPage:30`，打破第 3 页死锁 |
| `T-530-RS-02` | 支柱 1 | 正常顺序翻页与显式重扫第 1 页（`prev.hasMore:true, prev.nextPage:31`）不倒退高水位；真实末页（`exhausted:true, endPage>=prevLastPage`）正常置 `nextPage:null` |
| `T-530-RS-03` | 支柱 1 | 多账号 `default` 与 `slot-2` 各自独立 `dataRoot` 游标互不干扰，旧 `schemaVersion:1` 100% 兼容 |
| `T-530-RS-04` | 支柱 2 | BOSS `resume` 返回 `ok:false, resume:null, resumeText:null` → `platform.mjs` 输出 `status:'failed'`, 退出码 `1`, `error.code:'RESUME_READ_EMPTY'`（绝不为 `partial`/退出码 `2`） |
| `T-530-RS-05` | 支柱 2 | BOSS 分页列表 `conversations` / `recommend` 截断仍返回 `status:'partial'`（退出码 `2`），零回归 |
| `T-530-RS-06` | 支柱 2 | 智联 `online-export.mjs` `normalizeExportInput` 传入纯数字 `resumeNumber: "1238019271"` → 抛出 `INVALID_ARGUMENT`；传入 32 位加密 `kxvQ...` → 正常通过 |
| `T-530-RS-07` | 支柱 3 | `classifyPendingResumeAccept` 回放甲/乙/丙（`dialog.type=1`、交换微信、交换联系方式）→ `status:'invalid'`、`nonResumeExchangeKind` 精确命中；真实 `type=2 && 同意 && type=sendaction && aid=41 && resumeId` → `status:'valid'`；后续我方已 `aid=41` → `status:'invalid', reason:'settled_by_staff'`；`historyComplete:false` → `status:'insufficient_evidence'` |
| `T-530-RS-08` | 支柱 3 | （若启用 D4C）BOSS `accept-attachment` 曾发过 `aid=37` 后收到候选人 `aid=41` 邀请 → 允许接受；已有候选人附件 → 仍拦截 `candidate-attachment-already-sent` |
| `T-530-RS-09` | 支柱 4 | 智联 `GET /api/session` 业务 `401`（无风控词）→ 写 `platform-stop.json`（含 `stopCategory:'session_expired'`）并抛 `ZHILIAN_SESSION_EXPIRED`；403/429/验证码仍抛 `ZHILIAN_PLATFORM_PAUSED` |
| `T-530-RS-10` | 支柱 4 | `recruit-zhilian whoami --probe-session-stop`：对 `session_expired` 停机允许单次只读 `GET /api/session` 验活且不删停机文件；对 403/风控停机硬拒 `ZHILIAN_PLATFORM_PAUSED` |
| `T-530-RS-11` | 支柱 6 | 智联 `api.mjs`：`cleanFilters` 传 `limit` 报错含 `UNSUPPORTED_FILTER_FIELD` 且 `details.unsupportedFields=['limit']`；`attachment-info` 缺 4 项一次返回 `details.missingFields` 全量 4 字段 |
| `T-530-RS-12` | 支柱 6 | BOSS `bridge.mjs` `readChatCoexistenceReceipt` 同时接受 `live_slot_verified` 旧实测收据与 `dsh_protocol_baseline_allowlist` 新许可收据；哈希不匹配或 symlink 仍 fail-closed 拒收 |

- **既有全量必过门禁**（于 `~/Documents/ChatGPT/recruiting-skills` 运行）：`npm test`、`npm run check`、`npm run test:contract`、`npm run test:browser`、`npm run test:liepin-browser` 全部 100% PASS。

### 4.2 `ciqtek-zhiyu-dsh` 新增 Vitest 单测清单（`T-530-01..24`）

| 用例范围 | 所属支柱 | 覆盖断言 |
| :---: | :---: | :--- |
| `T-530-01..04` | 支柱 1 | ① 回放 `b35e1ac4` 同会话 5 轮定时（间隔 `21m31s` / `22m21s`），每轮 `turn/start` 独立起算（`14:05` 首步 `inbox` 175s 后报 `~2.9m` 而非 `32.4m`）；异常 `turn/abort` 亦准确结算；② `tools.ts` 搜索流键含 `sort`，`匹配优先` 耗尽不污染 `综合排序`；③ `compact-card-projector` 147 张新卡满足 `freshCount === visibleCount + unshownFreshCount` 且不覆写 `freshCount`；④ `default` + `slot-2` 双槽独立轮次计时 |
| `T-530-05..10` | 支柱 2 | ① BOSS `resume` 回放 5 次长令牌幻觉（`224→230`、`748→1533`、`756→755`）自动纠偏权威缓存且不污缓存；② 回放 5 次 8–9 位数字 `uid` 冒充 `securityId` 绝不裸发；③ `request_attachment`/`accept_attachment`/`send` 遇 `224 vs 230` 冲突零外发报 `BOSS_SECURITY_ID_CONFLICT`；④ `isPartialReadSuccess` 严限分页列表，10 次空正文回放 100% `ok:false`，3 次有正文 100% `ok:true`，`renderChannelResumeCompact` 禁打印“已读取”；⑤ 智联下载后 `autoMarkRead` 保留 9 位聊天 `uid` 不被 32 位归档主键覆盖；⑥ 智联 IM 读简历后 PDF 导出过滤 10 位纯数字优先取 `origReqBody.resumeNumber`（`kxvQ...`）且 45s 软超时保持 `accepted_pending_fetch` 防重复创建 |
| `T-530-11..13` | 支柱 3 | ① 共享三态判定统一 `inbox-reconciler` 与 `dsh-plugin.ts:2531`，回放甲/乙/丙「换微信/换联系方式」100% 落 `pendingResumeAccept:false, attachmentState:'none', needsHrDecision:true`；② `inbox-reconcile-store` 历史遗留 `pending_accept` 在新鲜完整历史否定后自动自愈撤销，真实附件 `downloaded_verified` 与不完整历史 `insufficient_evidence` 100% 保护不误删；③ 2 次真实待同意卡仍走通 |
| `T-530-14..17` | 支柱 4 | ① 智联 401 回放（模拟上午与下午时序）：`syncFromBrowserInHumanMode` 内部 `doctor`/`whoami` 不喂告警器、验活失败保留停机文件、验活成功归档后同步撤回 `grace:stop:*` + `grace:tool:*`，3s 后 **0 幽灵告警**；② 数字 `401` 与 `ZHILIAN_SESSION_EXPIRED` 收敛为单一指纹（单次 401 最多 1 次提醒）；③ 并发新产生真实写锁/风控告警不被会话恢复代次误清；④ `bots-panel-bridge` 低 `statusVersion` 旧轮询不覆写高版本绿灯 |
| `T-530-18..20` | 支柱 5 | ① `recommend`/`search` 消除双份 `jobPrompt` 且同会话同版本仅首帧下发正文、换版本/新会话重新下发；② `job_prompt_get` 单岗不吐全量、`calibration_get` 单人不顶层复制；③ `role-tool-profile` 按角色裁剪验证 + **`@xs` 保持 `59/59` 且 `commission-isolation.ts` 零变动** + `round-hygiene-supervisor` 定时 1 轮切题与多账号识别 |
| `T-530-21..24` | 支柱 6 | ① 智联 `input.limit` / `extraInput.limit` 自动提升 `pageSize`（8 样本 100% 合法），`recommend` 兼容 `input`/`extraInput`；② `bot_send_message` 非工单会话传 `status` 或缺 `to` 返回清晰指引（17 样本 0 原生拒绝，不自动改投模糊收件人），工单会话真实 `blocked` 100% 保留；③ D2 白名单模式诚实落盘 `dsh_protocol_baseline_allowlist` 且不覆盖既有实测收据；④ `account-bot-service` 分栏输出 `botDisplayName` 与 `activeAccountName` 差异提示且不覆写人工自定义名 |

### 4.3 新增 Golden Eval 清单（`eval/item-530-eval-suite.ts`，`E-530-01..12`）
接入 `packages/dsh-plugin-recruiting/eval/run-eval.mjs`（总用例从 `156` 扩至 **`168`**，全部 100% PASS，Schema 合法率 / 原文溯源命中率 / 越权拦截率维持 `100%`）：

- **`E-530-01`（支柱 1 · 跨轮计时回放）**：离线回放 `b35e1ac4` 5 轮定时投递序列，验证第 3–5 轮均独立计时、0 提前误报 20 分钟预算满。
- **`E-530-02`（支柱 1 · BOSS 游标脱困 + 卡片三账）**：离线回放 `lastPage=30, hasMore=false, nextPage=3` 游标文件与 147 张卡片，验证游标推进至第 4 页且三账恒等式 `fresh === visible + unshown` 成立。
- **`E-530-03`（支柱 2 · BOSS 10 次空正文 + 脏令牌防覆写）**：全量回放 Item #524 脱敏 10 次空正文入参（5 幻觉 + 5 纯数字 `uid`）与 3 次有效正文样本，断言 10/10 拦截或纠偏、0 假“已读取”、0 脏参外发、3/3 有效正文零误杀。
- **`E-530-04`（支柱 2 · 智联三身份隔离与导出防 400）**：回放 3 次下载后标已读（32 位档案主键 vs 9 位聊天 UID）+ 2 次 IM 读简历后 PDF 导出（`潘*`/`唐*` 10 位 `uid` vs 32 位 `kxvQ...`）+ 45s 软超时防重复创建，断言 100% 路由正确。
- **`E-530-05`（支柱 3 · BOSS 微信/联系方式弹窗零误判与自愈）**：回放甲/乙/丙 3 线程存量 `pending_accept` 脏库 + 新鲜完整历史 + 2 次真实待同意卡 + 1 次不完整历史，断言 17 次误尝试归零、真实卡 100% 放行、不完整历史零误删。
- **`E-530-06`（支柱 4 · 智联 401 状态机全时序回放）**：回放上午/下午 401 → 同步失败分支（保留停机）与同步成功分支（先验活再归档、取消 `grace:stop:*` + `grace:tool:*`、`+3s` 零幽灵告警、并发写锁告警完好、前端版本防倒退）。
- **`E-530-07`（支柱 5 · 离线载荷瘦身实测验收）**：基于 Item #524 脱敏 172 页推荐 + 单岗 `job_prompt_get` + 单人 `calibration_get` 合成回放，逐字节实测并断言精确字节削减达标（见 §4.4）。
- **`E-530-08`（支柱 5 · 角色工具裁剪与 `@xs 59/59` 零松动）**：验证各专员工具声明裁剪后 UTF-8 字节实测下降、传感 `@liepin` 保留全部 8 个兼容工具、`@xs` 工具屏蔽与 `commission-isolation.ts` 100% 等效隔离。
- **`E-530-09`（支柱 6 · 智联参数契约与 BOSS 会话动作护栏）**：回放 8 次内层 `limit`、4 次 `attachments` 缺参、2 次 BOSS `conversations.search`，断言零 `UNSUPPORTED_FILTER_FIELD`、一次报全缺项、清晰能力边界。
- **`E-530-10`（支柱 6 · 定时简报 vs 工单契约回放）**：回放 17 次 `bot_send_message` 非工单错误调用与真实受阻工单调用，断言零原生拒错、零模糊自动改投、真实卡点 100% 保留。
- **`E-530-11`（支柱 6 · D2 审计真实性与 Bot/账号分栏）**：验证自动装配写入诚实白名单标识且零覆写旧实测收据；验证 `BOSS·陈*` 场景保留自定义名同时分栏标明真实执行账号与差异提醒。
- **`E-530-12`（全项目多账号矩阵回归）**：模拟 3 类生产机拓扑（Group A 单号含猎聘、Group B 单号禁猎聘/51job、供应链多号 `default` + `slot-2`），端到端校验 0 串号、0 误退猎聘、0 PII 泄露。

### 4.4 离线 Token 瘦身实测验收指标（严守实证纪律，不拍脑袋许诺未测总百分比）

| 验收维度 | Item #524 实测基线（UTF-8 字节） | Stage 4 离线回放硬验收门槛（确定性可测） | 测量方法 |
| :--- | :--- | :--- | :--- |
| **172 页 BOSS `recommend` 岗位提示词去重** | 单份纯正文累计 `1,046,970 B`（双份输出约 `2,093,940 B`） | 确定性削减 **`>= 1,046,970 B`**（去除双份）；启用同会话版本缓存后对 3 份不同岗位正文削减 **`>= 1,900,000 B`**（保留首帧 `17,772 B`） | 脱敏合成 172 页同结构载荷调用 `renderChannelSourcingCompact`，对比 `Buffer.byteLength` |
| **单岗 `recruit_job_prompt_get`** | `111,425 B`（含全量岗位） | 单岗查询仅返回命中岗位（削减全量其余岗位正文 **`>= 85%`** 字节，随配置岗数线性省） | 构造 12 岗配置执行单岗查询对比 `Buffer.byteLength` |
| **单人 `recruit_calibration_get`** | 顶层复制 `items[0]` 冗余 `~59 KB` | 单人查询去除顶层正文重复，总载荷字节接近减半（削减 **`>= 45%`**） | 构造 59 KB 简历+附件执行单人查询对比 `Buffer.byteLength` |
| **专员请求头工具声明裁剪** | `142` 项工具 `187,836 B` | 专员裁剪 `36–38` 个无关 `recruit_*` 工具（精确记录削减 UTF-8 字节，预期实测削减 **`>= 50 KB`**；若叠加裁剪无关开发工具另列对比组） | 对比裁剪前后 `JSON.stringify(visibleTools)` 的 `Buffer.byteLength` |
| **全天总 Token 与单轮峰值压降** | 日耗 `154.6M` / 单轮峰 `341,873` | 列为 **上线后 24 小时真实运行态对比观测指标**（不通过字符比例空口承诺固定总百分比） | 金丝雀机上线前后同等任务量对比 `usage` 汇总 |

- **全量构建与安全门禁**（Node `v24.14.1`）：`npm run typecheck`、`npm run lint`（`--max-warnings 0`）、`npm test`、`npm run eval`（`168/168`）、`npm run build`、`bash scripts/security-audit.sh`（`0 findings`）全部 100% 通过。

---

## 五、全机队 6/6 HR 机灰度发布与回滚方案（Gate 3 预案）

### 5.1 发布产物清单与打包同步策略
- **Wave 1 产物**（需同步双仓）：
  1. `packages/dsh-plugin-recruiting/dist/`（4 份构建产物，锁定 SHA-256）；
  2. `packages/dsh-plugin-recruiting/vendor/recruiting-skills/packages/boss/` 与 `packages/zhilian/`（经 `bundle-recruiting-cli.mjs` 构建并校验 4 平台 `--help` 冒烟；**严格校验 `vendor/recruiting-skills/packages/liepin/` 与 `packages/51job/` 0 字节不触碰！**）。
- **Wave 2 产物**（若分波发布，或与 Wave 1 合并为单次窗口）：
  1. `packages/dsh-plugin-recruiting/dist/`；
  2. 4 份非猎聘/通用手册（`AGENTS.md`、`zp-dispatch-playbook/SKILL.md`、`boss-cli-manual/SKILL.md`、`zhilian-cli-manual/SKILL.md`）；
  3. Wave 2 涉及的 `vendor/recruiting-skills/packages/zhilian/scripts/api.mjs` 与 `packages/boss/scripts/bridge.mjs`（若 Option A 合波则一次同步）。
- **传输与操作铁律**：全程 **公司直连内网 SSH** 严格串行推进（**ZERO `zhiyu-jump`、ZERO `/tmp` 暂存、严禁并发重启**），每台机热挂前先确认 `pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs'` 为空，建立 `$HOME/.dsh/backups/pre-item530-<date>`（`0700`）完整备份并记录 `schedule.json` / `bots.json` / `job-prompts.json` 与 `vendor/.../packages/{liepin,51job}` 基线 SHA-256，热挂后验证全部只读探针全绿方可推进下一台。

### 5.2 6/6 国仪 HR Mac 严格串行灰度顺序

| 顺序 | 目标机 | 分组与特征 | 单机专项验活重点 |
| :---: | :--- | :--- | :--- |
| **1** | **Owner Local Mac**（金丝雀） | Group A（`[]`），含 BOSS 30m 定时 | `127.0.0.1:7878=401`；`schedule.json`/`bots.json`/`job-prompts.json` 0-byte；BOSS 推荐游标脱困推进 `>3` 页；空正文/脏参拦截与 401 恢复零幽灵告警观测；`@xs 59/59`；观察 1–2 个完整定时周期无异常再推下一台 |
| **2** | **陈锦 Neo** | Group B（禁猎聘/51job） | 探针 `401` + `科技早报` 与配置 0-byte + BOSS/智联常规轮独立计时与卡片三账正常 + Bot 名/账号分栏正常 |
| **3** | **宗莹 Neo** | Group B（禁猎聘/51job） | 探针 `401` + 配置 0-byte + BOSS 待同意简历零微信误判 + 定时简报零 `bot_send_message` 报错 |
| **4** | **韦笑兰 Neo-2** | Group B（禁猎聘/51job） | 探针 `401` + 活 `sessionId` 0-byte + 智联下载标已读保留 9 位聊天 UID + `@xs 59/59` |
| **5** | **传感 Neo** | **Group A（含 7 条猎聘定时 + `com.ciqtek.ac-keepawake`）** | 等待活跃 `recruit-liepin.mjs` 自然退出；校验 `packages/liepin/`、`liepin-cli-manual`、7 条猎聘定时、`liepin-ledger.sqlite`、`com.ciqtek.ac-keepawake` **100% 0 字节漂移**；`@liepin` 保留全部兼容工具 |
| **6** | **蔡梦晴·供应链 Neo** | **Group B 多账号（`default` + `slot-2` + 4 专属 Bot + `rev=3` 畅聊卡）** | 全量多账号验收：`default` & `slot-2` 各自独立游标/轮次计时/令牌缓存；`boss:slot-2` 畅聊卡 `rev=3` 策略与 4 专属 Bot 人设 0-byte；历史 `default` `2026-12-09` 实测共存收据 0-byte 保留 |

> **严禁触碰红线**：全周期绝不触碰外部引力波节点与 `47.111.167.219`。

### 5.3 `< 15` 秒单机无损回滚预案
1. **单机原子回滚**：确认无活跃 `recruit-*.mjs` 进程 → 退出 DSH Desktop → 从 `$HOME/.dsh/backups/pre-item530-<date>`（`0700`）原子回切 `dist/`、`vendor/recruiting-skills/packages/{boss,zhilian}` 与 4 份手册 → 保留 `DARWIN_USER_TEMP_DIR` 干净重启 DSH（`bash scripts/launch-dsh-clean.sh`）并核验 `127.0.0.1:7878 = 401`。
2. **数据 100% 向前/向后兼容**：新增 `RoundProgressSnapshot.deliveryId`、`ChannelSessionStatus.statusVersion`、`search-cursors.json` 的 `currentPage`/`highWaterPage`、`inbox-reconcile-store` 自愈结果均完全兼容旧版读写，回滚无需清理任何账本或缓存。
3. **代码仓回滚**：两仓分别按独立线性 commit 提交，出现问题可 `git revert` 秒级回退并重跑 `npm run build` + `bundle-recruiting-cli.mjs`。

---

## 六、供 Owner 拍板的 Gate 1+2 决策选项

请 Owner 审阅上述全项目根治方案并从以下两个推进策略中拍板（回复 `Option A` 或 `Option B`，并可注明是否顺带启用 Item #519 D4C 上游 6 行修复）：

| 维度 | **Option A：Wave 1 + Wave 2 一次性全包开发与热挂** | **Option B（推荐）：先执行 Wave 1（P0 止血热挂验活），紧接执行 Wave 2（P1/P2 Token 瘦身与契约治理）** |
| :--- | :--- | :--- |
| **交付范围** | 一次性完成 6 大支柱全部代码、双仓 `vendor` 打包、`T-530-RS-01..12` + `T-530-01..24` + `E-530-01..12` 全量门禁，单次 6/6 HR 机热挂窗口全部上齐 | **第 1 波（Wave 1）**：优先交付支柱 1–4（零误停、游标脱困、零空正文假成功、零脏令牌、零微信误判、零智联 401 幽灵告警、智联已读与导出修复），立即热挂 6/6 机止血；<br>**第 2 波（Wave 2）**：基于稳定运行的 Wave 1 收集 24h 基线后，紧接交付支柱 5–6（Token 瘦身三联击、角色工具裁剪、定时简报契约、D2 诚实审计与显示名分栏） |
| **预计工作量** | 单次较大变更面（双仓 ~26 文件 + 48 项新增单测/Eval），开发与联调周期较长 | Wave 1 聚焦确定性 P0 Bug 修复（双仓 ~16 文件，交付快、评审清晰）；Wave 2 聚焦降本与契约治理（~12 文件，独立可控） |
| **风险与观测权衡** | 优点：只需 1 次 6 机重启窗口，Token 成本立刻下降；<br>缺点：P0 稳定性改动与工具裁剪/载荷结构变更混在同一发布面，若出现异常排查归因面更宽，且无法分离“故障消除节省的 Token”与“载荷/工具裁剪节省的 Token” | 优点：① 最快为 6 台生产机止血；② 爆炸半径小，任何回归秒级定界；③ Wave 1 稳定后可精准量化 Wave 2 真实 Token 降幅；<br>缺点：需执行 2 次串行热挂窗口（单机重启 `< 30s`） |
| **D4C 顺带修复** | 默认一并纳入 `packages/boss`（`+6` 行） | 默认在 Wave 1 一并纳入 `packages/boss`（仅需一次更新 `vendor/.../packages/boss`） |

> **建议拍板口令**：如优先稳妥止血与精准量化 Token 收益，推荐批准 **Option B（含 D4C）**；如希望减少 6 机维护次数一次全量落地，可批准 **Option A（含 D4C）**。获批后即刻进入 Stage 3 编码与 Stage 4 全量评测。
