# 招聘 Bot「去智障化 + 高 Token 瘦身」只读深度诊断报告与产品级治理方案

> **审计日期**：2026-12-28（北京时间 UTC+8，取证截止 17:40）  
> **审计模式**：100% 只读零干扰（本机运行态 `~/.dsh/` 与 `~/.local/share/zhiyu-workbench/.workbench/` 零修改、DSH 零重启、仓库源码零改动、全篇零 PII 脱敏）  
> **触发实证**：2026-12-28 17:31–17:34 `@zp` 四连击——顶栏显示 `今天 16M tokens`、`记忆 118`、`16:25 + 新话题 · 对话太长自动开启`；14:23 已拍板「猎聘不用管」后仍重复上报猎聘冻结「不新增动作」；17:31 把 36 份智联 + 2 份 BOSS 待收附件反问 HR「需要我让两线下一轮优先把这批原件清完吗？」；被批评后向专员发机械授权派单 `【@zp 派单 · HR 已授权直接清件】HR 刚明确批评了...`。

---

## 执行摘要（4 组硬数据 + 4 大根因 + 4 刀治本）

| 诊断维度 | 实测硬数据（2026-12-28 截至 17:40） | 一句话真凶定位 |
| :--- | :--- | :--- |
| **36+2 待收附件积压** | 智联 **36 份中 0 份来自近 3 天**（100% 为 4–12 天前旧挂账：22 条弱 `text_hint`、9 条无附件 ID `card`、4 条**已核验且已推知遇**、14 条人才库已判 `reject`）；BOSS **2 份中 1 份已核验已推知遇**、1 份查 `attachments` 返回 `0` 附件 | `InboxReconcileStore` 4 处核销死锁（`STAFF` 后续消息误判新附件、`attachments=0` 不回写核销、`history` 负向自愈门槛过死、幽灵沉降要求 ≥14 天且 `unavail≥2`），导致 11:07–12:37 专项清完仍挂死 36+2 |
| **Token 暴烧** | 顶栏 `16M` 只是 `@zp` 单个 Bot（**16.45M**）；**全招聘团队当日实耗 `249.97M`（968 次调用，96.5% 缓存读，有效输出仅 0.24%）**，其中 `@boss` **144.77M**（单次峰值 **665K**）、`@zhilian` **88.75M**（峰值 **562K**） | ① **`B08` 轮转死锁 Bug**：`round-hygiene-supervisor.ts` 要求 `currentTopic.topicId` 非空，但 `dsh-bots/lib/topics.mjs` 根本不写 `topicId`，致专员连续 **7 天 0 轮转**；② **品牌新话题 Turn 1 固定税高达 98.9K tokens**（4 重规则复制 + 37K 无关全局技能 + 51 工具 Schema），仅剩 29K 空间致 `@zp` 日重置 4 次 |
| **记忆 118 条污染** | `@zp` **118 条中 109 条（92.4%）为废料/毒规则**（60 条已固化进代码/手册、27 条过时候选人/单日流水账、22 条引用已删除 UI 按钮或自相矛盾旧规，仅 **9 条/7.6%** 有长期价值）；`@zhilian` 更已顶满 **150 条上限（51,656 字）**，**88% 是每 30 分钟写 1 条的 400 字轮次日记** | `memory.auto: true` 默认无 `until`（88% 永不过期）、`same()` 仅精确字面去重、`BOT_CAP` 淘汰优先保 `source:"tool"` 反向保护流水账、夜间 `dream` 整合在三大活跃 Bot 上 **100% 崩溃** |
| **弱智反问 & 猎聘复读** | `proactiveReminderZh` 与 4 处提示词白纸黑字命令 Bot 对在招岗待收附件「**询问 HR 是否顺手清理**」；`config.json` 中 `disabledPlatforms: []`，17 天前的旧猎聘 `hold` 在 13:58 与 15:50 重启后两次触发 `URGENT_BLOCKER_ESCALATION`（禁 `NO_REPLY`） | ① 产品规则把「零风险本职收件」错划进「需请示」边界；② 缺少持久化「用户静音/冻结平台」状态机与跨重启 `stopHash` 去重，强制 `严禁 NO_REPLY` 逼出复读废话 |

---

## 一、36 份智联 + 2 份 BOSS 待收附件积压穿透取证

### 1.1 逐条交叉核验真相（`inbox-reconcile-state.json` × `talent-pool/index.json` × `job-prompts.json`）

经对本机 `inbox-reconcile-state.json`（1,425 KB，共智联 559 线程、BOSS 1,000 线程）与 `talent-pool/index.json`（3,878 份留痕档案）及 `job-prompts.json`（22 岗）全量交叉比对，17:31 `@zp` 汇报的「智联 36 份 + BOSS 2 份」**全部为历史挂账，当日（12-28）新增待收为 `0` 份**（今日实际已核验归档的新本人原件为 **17 份**：BOSS 14 + 智联 3，与台账一致）：

#### A. 智联 36 份 `pending_download` 精确拆解

| 剖析维度 | 细分项 | 数量 | 占比 | 关键发现 |
| :--- | :--- | :---: | :---: | :--- |
| **消息发生时间** | 今日（12-28）/ 近 3 天（12-25~27） | **0** | **0.0%** | **没有任何一份是最近 3 天的新来件** |
| | 4–7 天前（12-21~12-24） | 8 | 22.2% | 含 12-24 1 份、12-23 1 份、12-22 4 份、12-21 晚 2 份 |
| | 7–12 天前（12-16~12-21 午前） | **28** | **77.8%** | 全部集中于 12-16（4）、12-17（8）、12-18（1）、12-19（2）、12-20（5）、12-21（8） |
| **附件证据等级** | `text_hint`（弱文本关键词猜想） | **22** | **61.1%** | 0 个 `pendingAttachmentIds`，多为纯文本自荐误判 |
| | `card`（旧版卡片标记） | 9 | 25.0% | 0 个 `pendingAttachmentIds`，全部为 12-20~21 旧记录 |
| | `history`（历史消息扫描标记） | 4 | 11.1% | **全部 4 条在人才库均已 `attachmentVerified=true` 且已成功推知遇！** |
| | `null`（遗留空证据） | 1 | 2.8% | 12-17 旧记录，`lastSenderType = STAFF` |
| **最后发言方** | `CANDIDATE`（候选人） | 19 | 52.8% | — |
| | `STAFF`（我方 HR/Bot） | **12** | **33.3%** | 近三分之一会话最后一条是我方发出，并非对方新发附件 |
| | `SYSTEM`（平台系统自动消息） | **5** | **13.9%** | 平台自动追聊/卡片消息 |
| **人才库真实终态** | **已下载核验 + 已推送知遇** (`ver=true, push=succeeded`) | **4** | **11.1%** | `downloadedAttachmentIds` 已有值，100% 伪积压 |
| | 已评估终判 **`reject`** (`ver=false`) | **14** | **38.9%** | 多为 12-24/25 及 12-28 11:07 专项清件已读全文淘汰的纯文本自荐 |
| | 已评估 `review` (`ver=false`) | 6 | 16.7% | 无 `pendingAttachmentIds` |
| | 已评估 `recommend` (`ver=false`) | 7 | 19.4% | 无 `pendingAttachmentIds`，其中 6 条最后发言为 `STAFF`/`SYSTEM` |
| | 未入人才库 | 5 | 13.9% | 全部为 12-16~17 弱 `text_hint` |
| **核销/失败状态** | `pendingAttachmentIds` 非空数 | **0** | **0.0%** | 没有任何一条携带可下载的精确附件 ID |
| | `historyVerifiedNoAttachmentMsgTimeMs` 非空数 | **0** | **0.0%** | **从未成功触发过哪怕 1 次负向核销** |
| | `historyUnavailableCount > 0` 数 | **0** | **0.0%** | 从未累计过幽灵失败计数 |
| **岗位分布** | 在招活跃岗（结构 9 / 数车 9 / AI 效率 8 / 电镜硬件 2 / 加工中心 2 / CNC 编程 2 / CNC 工程师 1 / 未命名活跃 ID 1） | 34 | 94.4% | 另有 **2 份**归属不在智联活跃在招清单中的历史岗位（陶瓷工艺研发工程师） |

#### B. BOSS 2 份 `pending_download` 精确拆解

1. **记录 #1（已核验且已推送知遇的伪积压，占 50%）**：12-21 `加工中心调试员`候选人，人才库早在 `12-20T14:55Z` 已归档核验本人原件且 `latestPushStatus = "succeeded"`；仅因对方于 `12-21 09:56` 发来后续沟通消息，满足 `lastSeenMsgTimeMs > archivedAtMs + 60s`，就被持续统计为「待下载附件」。
2. **记录 #2（查空却永不核销的僵尸挂账，占 50%）**：12-25 23:31 `jobId = null`（未归类岗）候选人。17:35–17:36 在 `ticket-txfxdl5bq` 中实查 `recruit_channel_history`（27 条消息，`atts=0`）、`recruit_channel_attachments` 返回明确 **`ok: true, complete: true, historyComplete: true, attachments: [], hasAttachmentEvidence: false`**、`accept_attachment(preflight)` 返回 `PENDING_RESUME_OFFER_AMBIGUOUS`——明明已证实无待下原件，却依然死挂 `pending_download`！

### 1.2 为何 09:00–17:30 跑了 17+ 轮定时寻聘 + 11:07 专项清件仍清不干？

回放今日 `ticket-tohir4m52`（11:07–12:37 智联专项清件，HR 已在 11:02 回复「需要」批准！）与 `ticket-t1kd1quh8`（17:33 二次清件），查明 **4 道叠加的代码级死锁**：

1. **死锁 ①：`recordHistoryInspection` 负向自愈门禁过死（`inbox-reconcile-store.ts:1540-1755`）**
   - 11:22–11:25 智联专员实查了多条挂账线程的 `recruit_channel_history`，结果全部返回 `ok: true, msgs: 3~5, atts: 0`，但响应体中 **`complete` / `historyComplete` 为 `undefined`**，导致 `isCompleteVerifiedHistory`（`inbox-reconcile-store.ts:1547`）恒为 `false`。
   - 退而走智联弱线索正向自愈分支 `matchingPositiveNonAtt`（`inbox-reconcile-store.ts:1661-1695`）时，又被双重拦死：① 36 条中 23 条缺少 `lastMessageFingerprint`，且 `analyzeHistoryMessagesForReconcile`（`inbox-reconciler.ts:404`）未对无 `fingerprint` 的消息放行核销；② 对 `attachmentEvidence === 'card'`（9 条）和 `'history'`（4 条），代码硬写 `prevIsWeakOrLegacyPending = false`（`inbox-reconcile-store.ts:1656,1749`），**即使完整历史已证明 0 附件，也永远禁止清掉 `pending_download`**！
   - 于是 12:37 `@zhilian` 虽向 `@zp` 汇报「36 份待下载附件逐一核验完毕——全部为噪音标记」，但**磁盘上的 `inbox-reconcile-state.json` 一条也没核销（`hv=False` 36/36）**！到了 17:33 `@zp` 二次派单时，`@zhilian` 甚至未逐条复查完就遭遇 401 掉登录，仅凭列表 `lastSenderType` 拍脑袋反口报「约 13 份真人附件」，造成前后口径自相矛盾。
2. **死锁 ②：`recruit_channel_attachments` 查空不回写 `reconcileStore`（`tools.ts:8329-8520`）**
   - 全仓搜索 `reconcileStore.` 调用点可见：`recruit_channel_attachments` 仅在命中本地已归档同版本附件时调 `markAttachmentVerified`（`tools.ts:8390`）；当平台接口明确返回 `complete: true, attachments: [], hasAttachmentEvidence: false` 时（如 BOSS 记录 #2），**没有任何回写核销逻辑**。
3. **死锁 ③：`STAFF`/`SYSTEM` 后续消息误判为「归档后又有新附件」（`inbox-reconciler.ts:806`、`inbox-reconcile-store.ts:2349`）**
   - `computeCrossJobBacklogNotice`（`inbox-reconciler.ts:803-808`）与 `reconcileVerifiedAttachmentsFromLedger`（`inbox-reconcile-store.ts:2349`）仅用 `lastSeenMsgTimeMs > archivedAtMs + 60_000` 判定「归档后有新动态」，**完全不检查 `lastSenderType !== 'STAFF' && lastSenderType !== 'SYSTEM'`**，也不要求有新 `pendingAttachmentIds` / 新 `type 177` 卡片。因此 4 份智联已推知遇原件在己方发过跟进消息后，被永久锁回 `pending_download`。
4. **死锁 ④：幽灵沉降阈值与日常挂账年龄错位（`inbox-stale-settler.ts:10-14,151-162`）**
   - `evaluateGhostAttachmentSettlement` 要求同时满足 `age >= 14 天` 且 `historyUnavailableCount >= 2`（本批全为 4–12 天且 `unavail=0`）；
   - `selectStaleInboxThreadsForSettlement` 默认 `14 天` 且硬保护所有在招岗 `card`/`history` 记录，导致无 `attachmentId` 的历史僵尸记录既不被自动下载、也不被自动沉降，每半小时被 `missingStorePendingRows`（`inbox-reconciler.ts:1871`）重新挖出来挂在 `crossJobBacklogNotice` 顶部。
5. **叠加放大器**：16:25 `@zp` 因上下文超 128K 自动开启新话题，彻底丢失 11:02（HR 已批准清件）与 12:37（专员已结案汇报）的对话上下文；17:31 调用 `recruit_local_ledger_summary` 看到未核销的 `36+2` 提醒后，机械复读反问 HR。

### 1.3 可行性评估：零风险收件与下载附件下沉为确定性宿主代码

**结论：100% 可行、零架构冲突、是消除「附件积压 + LLM 机械派单」的最优治本路径。**

- **现存反模式**：当前每收到 1 份候选人主动发来的附件，需要走「`@zp` 发现/被问 → 派单给专员 → 专员调 `inbox(reconcile)` → 专员调 `history` 提取 `attachmentId` →（BOSS 调 `accept_attachment`）→ 专员调 `download` → 专员调 `save_review` → 回报 `@zp`」**6~8 次 LLM 推理往返**（消耗 300K~2M tokens 且极易漏单、断电、抢锁）。
- **确定性下沉方案（零 LLM 派单直通）**：
  - 「收件对账 → 拉取新来信 `history` → BOSS 自动接受候选人主动发起的附件邀请（`accept_attachment`）→ 静默下载已发原件（`download` + SHA-256 核验归档入人才库）→ 无附件明确核销 `pending_download -> none` → 已定稿且开启自动推岗位的已评人选直推知遇」整条链路**100% 是确定性、零外发风险的纯收件归档动作**（不发陌生招呼、不消耗商业搜索卡、不修改岗位、不绕过人工推知遇审批）。
  - 复用宿主现有 `ChannelSessionCoordinator` 单账号互斥锁、`NodeCliRunner` 内置拟人节拍器与 `ZhilianExportQuotaStore`（日导出上限 15 次保护，仅对真实 `type 177` 附件下载，不触发在线简历 PDF 导出），**完全不破坏单账号单线串行与防封底线**。
  - 宿主机排干后，仅将 **「本次真实新下载、尚未评分的 N 份原件」**（带脱敏摘要）打包喂给专员做 1 次纯文本 AI 评分与 `recruit_round_save_review`；已核验无附件的假标记直接静默核销，彻底终结「36 份幽灵挂账」。

---

## 二、今日 `16M tokens`（暨全队 `249.97M tokens`）精确烧毁拆解

### 2.1 全招聘团队 Token 消耗全景（`~/.dsh/cache/bots/usage.jsonl`，2026-12-28 00:00–17:40 CST）

**核心发现**：UI 顶栏显示的 `今天 16M tokens` 仅统计当前对话窗口 `@zp` 本人；**本机招聘 Bot 团队当日真实总消耗高达 `249.97M tokens`**（近 7 日每天均在 **137.6M–271.5M** 之间高位运行）：

| Bot | 模型 | 总 Tokens | 占比 | 未缓存输入 (`i`) | 缓存读 (`cr`) | 输出 (`o`) | LLM 调用 | 任务/会话 | Prompt 分布 (Min / P50 / Avg / Max) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`@boss`** | `glm-5.3-flash` | **144.771M** | **57.9%** | 3.174M | **141.369M** | 228.0K | 495 | 23 / 4 | 9.5K / **279.8K** / 292.0K / **665.4K** |
| **`@zhilian`** | `glm-5.3-flash` | **88.752M** | **35.5%** | 3.502M | **85.062M** | 187.7K | 346 | 23 / 4 | 37.6K / **222.6K** / 256.0K / **562.5K** |
| **`@zp`** | `glm-5.3` (`high`) | **16.447M** | **6.6%** | 2.021M | **14.251M** | 175.2K | 127 | 23 / 5 | 9.0K / **134.4K** / 128.1K / **227.6K** |
| `@beisen`/`@liepin`/`@job51`/`@xs` | — | 0 | 0% | 0 | 0 | 0 | 0 | 0 | 今日无活跃调用 |
| **团队合计** | — | **249.970M** | **100%** | **8.696M (3.5%)** | **240.682M (96.3%)** | **590.8K (0.24%)** | **968** | — | 缓存读占输入 **96.5%**，输出仅 **0.24%** |

> **按调用类型 (`r`) 拆解**：`chat` 占 **248.55M（99.43%）**；后台 `memory` 自动反思占 **1.323M（55 次调用）**；凌晨 `dream` 整合占 **0.099M（3 次调用，全部失败报错）**。  
> **`@zp` 16.447M 按会话拆解**：仅 15:21–15:50 一次「抓取智联 IT 实习生 JD 填校准台」测试会话（`session-260d174c`，58 次调用、含 8 次 `bash` + 16 次会话历史搜索 + 2 次 50K `jobs`）就烧掉 **9.573M（占 `@zp` 全天 58.2%）**；其余 4 个会话分别消耗 `2.191M`（01:46–10:42）、`2.037M`（10:42–11:02）、`1.816M`（11:02–15:21）、`1.094M`（16:25–17:40）。

### 2.2 单轮上下文「固定税」量化拆解（为什么 `@zp` 每 2~5 句就爆 128K 开新话题？）

实测 Brand-New 零历史会话的 **Turn 1 Call 1 真实 Prompt Token 数**（取自 `usage.jsonl` 首次调用与 `.v4.jsonl.zstd` 原文字节统计）：
- **`@zp` 新话题第 1 步**（17:31 用户仅发 6 字「今天什么进度」）：**`98,882` tokens**（直接吃掉 `settings.json` `topics.maxContextK = 128` 的 **77.3%**，剩余净对话空间仅 **~29K tokens**！）
- **`@boss` 新话题第 1 步**（09:00 定时首轮）：**`83,803` tokens**
- **`@zhilian` 新话题第 1 步**（09:05 定时首轮）：**`82,783` tokens**

#### `@zp` Turn-1 98,882 Tokens 精确组成表

| 注入层 | 模块组成 | 实测字符数 | 估算 Token | 问题定性 |
| :--- | :--- | :---: | :---: | :--- |
| **A. `system/message`**（61,556 字） | `## 知遇 · AI 招聘工作台操作规范`（`dsh-plugin.ts:379`） | 13,331 | ~7.2K | **与 persona & AGENTS.md 第 2 份全文重复** |
| | `## Your memory`（Bot 47/117 条 6,051 字 + Team 37/59 条 4,033 字 + journal/digest） | 11,843 | ~6.4K | 92% 为废料/冗余规则 |
| | `## Your persona`（`bots-team.json`） | 11,736 | ~6.3K | 含大量已固化进代码的工程细则 |
| | `## You are the dispatcher` + `Working with other bots` + `The bot team` | 8,784 | ~3.5K | `dsh-bots` 框架层 |
| | `## 记忆系统`（DSH 另一套 `.dsh-memory` 插件提示词） | 5,952 | ~3.2K | **双记忆系统叠加，纯冗余** |
| | `## MCP resource servers` | 2,771 | ~1.2K | 非招聘 MCP 提示 |
| | `## 校准台在招岗真源快照`（`dsh-plugin.ts:515`） | 2,143 | ~1.2K | 有用（可按需再精简） |
| | `## 引擎动态定时寻聘规范（SOP V3）`（`dsh-plugin.ts:430`） | 2,117 | ~1.1K | 非定时对话也被固定注入 |
| | `## @zp 产品功能与审阅台规则认知`（`dsh-plugin.ts:671`） | 1,945 | ~1.0K | **第 4 份重复拷贝**（persona/AGENTS/SKILL 已有 3 份） |
| | 其余头尾 | 934 | ~0.5K | — |
| **B. Turn-1 `<system-reminder>`**（56,480 字） | **`<available_skills>` 全局技能目录（155 个技能）** | **37,073** | **~18K–20K** | **严重泄漏！117/155 为无关个人技能**（阿里云 ECS/CRM/ERP/OA/钉钉/Apple Design 等）全量灌入每个招聘 Bot！ |
| | **工作区 `AGENTS.md`**（`~/.local/share/zhiyu-workbench/AGENTS.md`） | **15,396** | **~8.3K** | **第 3 份完整重复规矩**（且 15:50 文件变更热重载时还会二次重注！） |
| | `[SCHEDULE CHANGE]`×3 + `[Panel]` + session info + `.dsh-memory` 摘要 + 时间锚点 | 4,011 | ~1.8K | — |
| **C. 工具 JSON Schema** | `@zp` 持有 **51/59** 招聘工具（TS schema 源码 89.5KB）+ DSH 内置/Bots/MCP 工具 | — | **~33K–37K** | `@zp` 多持 27 个非总控工具（如全套单人简历/搜索/北森细粒度工具），导致比 `@boss`/`@zhilian` 起点多出 ~15K tokens |
| **合计（Turn 1 零对话起点）** | **纯文本 118,036 字 + 80+ 工具 Schema** | **118,036+** | **98,882（实测）** | **还没说话就用掉 77.3% 上下文窗口！** |

> **高频触发「对话太长自动开启新话题」的直接原因**：`@zp` 起点已是 98.9K，只要调 1 次 `recruit_channel_jobs`（50KB）或 `recruit_calibration_get`（50KB），加上 `glm-5.3` `reasoningEffort: "high"` 的长思维链，**仅 2~5 个任务就冲破 128K**（今日 4 次 `reason=context` 轮转：10:42 `134K`/5 tasks、11:02 `227.6K`/5 tasks、15:21 `152.3K`/8 tasks、16:25 `209.0K`/2 tasks）。

### 2.3 专员 233.5M 天量烧毁的真正元凶：双重轮转死锁

`@boss`（144.8M）和 `@zhilian`（88.8M）今日双双跑出 **560K–665K tokens/call** 的天文数字且 **全天 0 次话题轮转**（`topics.json` 显示两者自 `12-27 20:01/20:11` 起连续累积 18/17 个任务未切会话），原因在于**两套轮转机制同时失灵**：

1. **宿主机 `RoundHygieneSupervisor` 自 12-21 起 100% 死亡（代码级 Bug）**：
   - 核查 `rounds/hygiene-audit.jsonl`：`topic_rotated` 在 `2026-12-21` 曾正常工作 14 次，但在 **`2026-12-21T11:36:46Z` 之后连续 7 天为 0 次**！
   - 精准定位 `packages/dsh-plugin-recruiting/src/host/services/round-hygiene-supervisor.ts:815-824`：
     ```ts
     const currentTopicId =
       typeof currentTopic.topicId === 'string' && currentTopic.topicId.trim()
         ? currentTopic.topicId.trim() : null
     const completionTopicMatches = (candidateTopicId?: string | null): boolean => {
       // B08: Fail-closed — when `currentTopic.topicId` is missing, ...
       if (!currentTopicId) return false
     ```
   - 而上游 `~/.dsh/profiles/desktop/.local-plugins/dsh-bots/lib/topics.mjs:55,76` 写入 `topics.json` 的结构为 `{ sessionId, startedAt, lastActiveAt, lastPrompt, tasks, titles }`——**根本不存在 `topicId` 字段**！`currentTopic.topicId` 永远是 `undefined`，导致 `sweepTopicRotations()` 永远提前 `continue`！
2. **`dsh-bots` 原生 `topics.mjs` 节拍死锁**：
   - `dsh-bots/lib/topics.mjs:15,28` 规定后台定时巡检切话题必须满足 `quiet >= PRESSURE_QUIET_MS (30 分钟)`；
   - 而 BOSS（09:00–19:30）与智联（09:05–19:35）均配置为**每 30 分钟触发一次**，单轮耗时 5–15 分钟，轮间静默窗口仅 **15–25 分钟 < 30 分钟**，永远达不到轮转条件！
   - 此外，`schedule.json` 中两条定时任务提示词各长达 **5,522 字**与 **5,839 字**（每半小时重复追加进同一长会话历史！），叠加 18 轮累积，Prompt 呈线性雪球滚至 **665K / 562K**！

### 2.4 撑爆上下文的高频巨型工具 Top 排行（今日 11 份 `.v4.jsonl.zstd` 解压实测）

| 排名 | 工具名 | 今日调用 | 累计返回体积 | 单次均值 | 单次峰值 | 膨胀主因 |
| :---: | :--- | :---: | :---: | :---: | :---: | :--- |
| 1 | `recruit_channel_search` | 50 | **490.2 KB** | 10.0 KB | 12.0 KB | 每页返回多卡摘要 + 首次附带完整 `jobPrompt` |
| 2 | `recruit_channel_recommend` | 47 | **489.0 KB** | 10.7 KB | 13.1 KB | 同上，BOSS 单日 46 次累积 485 KB 永不释放 |
| 3 | `recruit_channel_resume` | 169 | **409.8 KB** | 2.5 KB | 7.2 KB | 高频读全文，在 665K 不轮转会话里反复重读 |
| 4 | `recruit_channel_inbox` | 45 | **366.6 KB** | 8.3 KB | **21.3 KB** | BOSS 每次 13.1–14.2 KB，智联最高 21.3 KB（含大量旧挂账列表 + 冗余 `crossJobBacklogNotice`） |
| 5 | `recruit_calibration_get` | 18 | **348.4 KB** | **19.8 KB** | **49.9 KB** | `@zp` 5 次均值 **39.8 KB**，直接全量灌回在线简历+PDF 正文撞 50K 截断 |
| 6 | `recruit_channel_history` | 96 | 147.5 KB | 1.6 KB | 3.8 KB | 高频巡检累积 |
| 7 | `recruit_channel_jobs` | 3 | **146.3 KB** | **49.9 KB** | **49.9 KB** | **最猛单次炸弹！每次直接顶满 50K 上限**（内嵌每岗完整 `jobPrompt` 原文） |
| 8 | `recruit_channel_greet` | 44 | 143.5 KB | 3.3 KB | 24.5 KB | 返回冗长回执 + 进度条 + 附带上下文 |
| 9 | `skill` | 6 | 79.2 KB | **13.5 KB** | **16.5 KB** | 规则已 3 重注入却仍被反复整本加载 16KB 手册 |
| 10 | `recruit_channel_accounts` | 15 | 77.7 KB | 5.3 KB | **15.3 KB** | `@zp` 返回附带全量 `activeSchedules` 超长 prompt 预览 |
| 11 | `recruit_calibration_list` | 6 | 59.9 KB | 10.2 KB | **44.4 KB** | 大批量查询单次冲到 44.4 KB |
| 12 | `recruit_job_prompt_get` | 2 | 53.8 KB | **27.6 KB** | **49.9 KB** | 不带单岗过滤时整库倾倒撞 50K 上限 |
| 13 | `recruit_local_ledger_summary` | 3 | 42.8 KB | **14.6 KB** | **15.2 KB** | 明明只需 5 行日报，却附带巨型多维明细与未核销跨岗结构 |

---

## 三、`记忆 118 条`（暨全队 426 条）构成与污染源头审计

### 3.1 全队记忆库盘点（`~/.dsh/cache/bots/memory/notes.json`）

| 作用域 | 条数 | 总字符数 | 来源分布 (`auto` / `dream` / `tool`) | 含 `until` 过期日 | 污染判定 |
| :--- | :---: | :---: | :--- | :---: | :--- |
| **`@zp`** | **118** | 10,561 | 79 / 27 / 12 | 14（11.9%） | **92.4% 废料/冗余/毒规则** |
| **`@zhilian`** | **150（顶满上限！）** | **51,656** | 7 / 5 / **138** | 16（10.7%） | **极重污染！88.0%（132 条）为 400 字轮次断点流水账**，12-28 单日狂增 15 条 |
| **`team`（全局共享）** | **59** | 4,944 | — | **0（0%）** | 与 `@zp` 个人记忆有 12 条高度重复，含过时旧 UI 指引 |
| **`@boss`** | 51 | 6,988 | 17 / 17 / 17 | **0（0%）** | 含多条过时岗位临时口径与已修复旧错 workaround |
| `@beisen` / `@liepin` / `@xs` / `@job51` | 48 | 5,575 | — | 1 | 少量冗余 |
| **合计** | **426** | **79,724** | — | **31（7.3%）** | 叠加另一套 `.dsh-memory`（13 条，14.4KB）形成双记忆 |

### 3.2 `@zp` 118 条记忆精确互斥分类（总计 118 条，零重叠）

| 分类 | 条数 | 占比 | 字符数 | 典型脱敏案例（已去 PII） |
| :--- | :---: | :---: | :---: | :--- |
| **① 已固化进代码 / `AGENTS.md` / `SKILL.md` / `team` 的冗余规矩** | **60** | **50.8%** | 5,123 | `bot_send_message 须带 to 字段`、`同账号单线互斥锁`、`先读全文再打招呼`、`智联单短词超 1000 切片`、`定时任务挂在专员名下`、`北森 AI 电话 confirmToken 5 分钟过期` |
| **② 过时临时状态 / 具体候选人防重推 / 某日某岗静态快照** | **27** | **22.9%** | 2,053 | 12-12~12-26 十余条「`<候选人X>`（某岗 XX 分）已直推 `<面试官A>`，防重推」；12-16 19:30 轮高分待回件名单；某岗当时薪资/在招数；**12-28 甚至相邻写入自打架两条**：#116「`<候选人Y>` 待拍板不推不追问」与 #117「`<候选人Y>` 已拍板不推」 |
| **③ 已失效旧 UI 按钮 / 已修复旧 Bug / 互相打架的毒规则** | **22** | **18.6%** | 2,538 | **直接制造智障行为！** ① **5 条**仍教 Bot 引导 HR 去点**早已删除的不存在按钮**（`点「处理完成，继续 AI」`、`跑「本机诊断」清锁`、`点「核对并安全清理残留锁」`、`点「历史旧账归档结案」`、`在页签手动点「接受」`）；② **直接与现行铁律打架**：#71 写「单轮读简历 ≤15 份」（违背无固定读简历上限铁律）、#98 写「12-16 起 BOSS 搜索已停」与 #96「12-21 已解锁畅聊卡」直接冲突；③ 已根治的 `/tmp/oacp-501`、`UNKNOWN_INPUT_FIELD`、知遇响应 schema 缺失等旧 Bug workaround |
| **④ 真正有价值的长期偏好 / 组织专属口径** | **9** | **7.6%** | 847 | 外部钉钉沟通直给结论不客套、选人分档偏好、请示未获拍板不逐轮追问、跨城意向并入首聊不另发、智联高频复现风控当日收班不连环催验、待收附件必办闭环严禁反问 |

### 3.3 记忆一路膨胀失控的 4 大机制根因（`dsh-bots/lib/memory.mjs` 取证）

1. **每轮自动反思无节制写入且缺 `until`**：`settings.json` 开启 `memory.auto: true`，每次任务结束均调 LLM 写笔记；`@zp` 79/118 条来自 `auto`，**88.1% 未填 `until`**（`team` 与 `@boss` 更是 **0%**），导致一次性事件变成「永久记忆」。
2. **字面精确去重几乎无效**：`memory.mjs:46` 的 `same(a, b)` 仅去标点后逐字比对，只要换两个字或加个日期就会当作全新条目叠加。
3. **淘汰策略反向保护流水账**：`memory.mjs:119-126` 在超出 `BOT_CAP = 150` 时**优先淘汰 `source: "auto" | "dream"`，保留 `source: "tool"`**——而 `@zhilian` 每半小时主动调用 `bots_memory_save`（`source: "tool"`）写 400 字轮次断点，结果这 138 条流水账享有「免死金牌」，把 Prompt 6,000 字可见窗口（`PROMPT_BUDGET.bot = 6000`）全占满（最新 14 条全为今日轮次流水账），把真正规则全挤出视线！
4. **夜间 `dream` 整合在三大活跃 Bot 上全军覆没**：查 `~/.dsh/cache/bots/memory/dream.json`（2026-12-28 03:00 执行记录），`errors` 显示 `@zp`、`@zhilian` 均报 `"the model did not answer with JSON"`、`@boss` 报 `"Request was aborted"`——每日清理合并引擎已瘫痪，记忆只进不出。

---

## 四、弱智反问、机械「已授权」派单与猎聘复读的精确源码/规则定位

### 4.1 谁逼着 `@zp` 把零风险待收附件反问 HR「要不要下一轮清」？

这是一条**从宿主代码 → 动态系统提示 → 人设/手册 → 记忆四层同步灌输**的强指令链：

1. **源头代码硬编码反问句**（`packages/dsh-plugin-recruiting/src/host/services/inbox-reconciler.ts:985-987`）：
   ```ts
   parts.push(
     `其他在招岗（${scopeDesc}）还有 ${countsDesc}，请在本次回复末尾主动告知 HR 并询问是否顺手清理`
   )
   ```
   该字符串通过 `proactiveReminderZh` 透出到 `recruit_channel_inbox`（`dsh-plugin.ts:5866` 直接置顶拼在工具返回正文最前面！）与 `recruit_local_ledger_summary`（`local-ledger-aggregator.ts:1156`、`tools.ts:13297`）。
2. **动态系统提示双处硬逼问**：
   - `dsh-plugin.ts:387`（`RECRUITING_SYSTEM_PROMPT_BASE` 第 8(⑦) 条）：`若 crossJobBacklogNotice / crossJobBacklogNotices 存在其他在招岗真实附件/待回复，必须在本次回复末尾用 1~2 行大白话主动告知 HR 并询问是否顺手清理`；
   - `dsh-plugin.ts:436`（SOP V3 第 4 条）：再次要求在汇报末尾主动提醒跨岗积压。
3. **人设与技能手册双处复读**：
   - `presets/bots-team.json`（`@zp` persona 第 9 条）与 `presets/skills/zp-dispatch-playbook/SKILL.md`（第九节第 1 条）均原样写死：`必须在回复末尾用 1~2 行大白话主动提醒其他在招岗附件/待回复并问是否顺手清掉`。
4. **团队记忆再补一刀**：`team` 记忆 #52 写着 `新积压经 HR 确认后插专项清件轮随日间轮消化`。

**根因定性**：产品设计错误地将 **「已下线老岗要不要归档静音（需要 HR 决策）」** 与 **「在招岗候选人已发来的附件要不要下载评估（100% 零风险必办本职）」** 绑在同一个 `proactiveReminderZh` 反问话术里！只要台账里还有未核销的 `pending_download`，`@zp` 每次查总账都会乖乖照着系统提示反问老板。

### 4.2 为何被批评后 `@zp` 写出机械的 `【@zp 派单 · HR 已授权直接清件】HR 刚明确批评了...`？

1. **「授权焦虑（Authorization Anxiety）」副作用**：规则体系在数十处强调 `confirmedByUser: true`、`带齐 HR 确认原话`、`获 HR 明确确认后再执行`，却未给「零风险纯读/收件归档」划出清晰的**免请示白名单**；导致模型在被批评后本能地把老板批评原话包装成「授权凭证」塞进派单标题与正文，向子 Bot 证明自己「已获授权」。
2. **架构强耦合派单**：因为缺少宿主机确定性自动下附件能力，`@zp` 只能通过 `bot_send_message` 另开临时工单去让 `@boss`/`@zhilian` 清件，不仅多出机械派单文案，还**直接违背了「定时轮激活期禁另派冲突工单」的自身规则**（17:33 开单与 17:35 智联定时轮正面撞锁）。

### 4.3 为何 14:23 已拍板「猎聘不用管」，15:50（紧邻 16:25 新话题）仍重复上报？

精确还原 `13:58` → `14:23` → `15:50` → `16:25` 全链路源码证据：

1. **无持久化用户静音态**：14:23 HR 说「猎聘不用管」时，`@zp` 无任何工具可将该决策写入宿主状态，只能口头答应；`~/.local/share/zhiyu-workbench/.workbench/config.json` 中 **`disabledPlatforms` 始终为 `[]`**。
2. **17 天旧 `hold` 长期驻盘**：`~/.local/state/liepin-operations/account-sessions/75404818...state.json` 仍保留 `2026-12-11T09:49:01Z` 的 `hold: { code: "LIEPIN_LOGIN_REQUIRED" }`。
3. **重启清零内存冷却 + 后台探针再触发**：
   - `15:50` 本机 DSH 重启（`cas-setup-proxy.log` 与 `desktop.log` 均有 15:50 记录），`SpecialistBlockerWatcher` 启动时**纯内存的 `cooldownMap`（`specialist-blocker-watcher.ts:555`，且 `DEFAULT_COOLDOWN_MS` 仅 5 分钟！）与 `activeAlerts` 全部归零**；
   - 启动/渠道同步触发猎聘只读核验返回旧 `hold`（`channel-coordinator.ts:7108`），经 `index.ts:579` 进入 `blockerWatcher.observeToolOrCliBlocker`（`specialist-blocker-watcher.ts:2387`）；
   - `SpecialistBlockerWatcher` 只判断 `configStore.isPlatformDisabledSync('liepin')`（为 `false`），遂在 `15:50:35` 强行向 `@zp` 注入 `[URGENT_BLOCKER_ESCALATION]`（与 13:58:01 同款）。
4. **死命令 `严禁输出 NO_REPLY` 逼出复读废话**：注入文本与 `dsh-plugin.ts:687`、`bots-team.json`、`SKILL.md` 均以最高优先级命令 `@zp`「**凡收到 `[URGENT_BLOCKER_ESCALATION]` 一律严禁输出 `NO_REPLY`，必须立即回复用户**」。`@zp` 明知 14:23 HR 已冻结猎聘，却被禁言 `NO_REPLY`，只能硬吐出一句 `「猎聘这单是已知冻结态的重复上报，不新增动作：你今天 14:23 已拍板『猎聘不用管』...」`；35 分钟后 `16:25:31` 上下文满载（209K > 128K + 静默满 30 分钟），`dsh-bots` 在这条废话正下方打出 `+ 新话题 · 对话太长自动开启` 分隔线。
5. **同类连环轰炸复发**：17:40:00–17:40:15 智联掉登录时，`observeToolOrCliBlocker`、`scanPlatformFilesOnce`、`@zhilian` 工单 `blocked` 在 **15 秒内连续 3 次**向 `@zp` 注入/上报同一事件，逼出重复回复「还是同一个事（我上一条刚报过）」。

### 4.4 专员 Bot 同类「背规则废话 / 过度请示 / 失真复读」源头清单

| 专员 | 实测智障表现（2026-12-28 `messages.jsonl`） | 根因定位 |
| :--- | :--- | :--- |
| **`@boss`** | ① 09:00 / 09:30 / 10:00 / 10:30 账号已知暂停下**连发 4 遍完全相同的 135 字「静默收尾」刷屏**；② **10:42 `@zp` 已把 20 份精益实习生推完，但 `@boss` 直到 17:32（7 小时后！）仍在每半小时机械复读「精益实习生 22 份待 HR 拍板」** | ① 暂停态未在定时触发入口短路，仍每 30 分钟唤醒 84K+ 上下文 LLM 说「我不干活」；② 665K 巨型不轮转会话惯性复读旧摘要 + 定时轮缺少宿主注入的「已推知遇状态增量」 |
| **`@zhilian`** | ① 09:06 / 09:35 / 10:05 暂停态连发 3 轮「按不重复追问铁律不再重复上报」；② 每 30 分钟写 400 字轮次断点进长期记忆（132/150 条）；③ 12:37 报 36 份全噪音，17:40 改口猜 13 份真附件 | ① 同上缺暂停态短路；② 缺少对 `bots_memory_save` 的定时轮/流水账守卫；③ 附件未走宿主确定性核销，全靠 LLM 读列表脑补 |
| **全队共病** | `bots-team.json` + `AGENTS.md` + `dsh-plugin.ts` + `SKILL.md` **4 处重复维护同一套规则**，互相漂移且挤占 50%+ 上下文 | 历史迭代只做「追加补丁式提示词」，未做单源收口与代码下沉 |

---

## 五、产品级「去智障化瘦身治理」改造方案

### 5.0 架构原则与不可逾越的产品底线

1. **全体 HR 开箱即用**：所有治理均通过插件代码、共享预设与宿主机状态机落地，**严禁靠给某台电脑手改记忆/手改提示词打补丁**；严格保持多租户中性化（零硬编码内部公司/同事/岗位名）。
2. **纯 `dist/` 热更零风险**：**`bin/desktop-startup.mjs` 与 `bin/schedule-rebind.mjs` 0 字节改动**（严守签名 `.app` 逐字节校验防回滚红线）；零改动上游 `dsh-bots` 源码（或仅在未来重打 DMG 时做可选上游优化，核心治本 100% 在插件侧闭环）。
3. **防封与安全底线零妥协**：严守单账号单线串行（不并发）、拟人节拍、严禁自解风控锁、严禁反向写 Cookie、四平台禁发岗、单笔结果不明仅跳单人不锁整号、`@xs` 与招聘工具 59/59 严格隔离（本方案**优先扩展现有工具 action，保持 59/59 工具数不膨胀**）。
4. **反上帝文件膨胀**：`dsh-plugin.ts`、`tools.ts`、`channel-coordinator.ts`、`node-cli-runner.ts` 单次净增严格 `<150` 行，新能力全部拆分独立 service 模块并配单测。

---

### 第一刀（P0 · 立即止血）：修轮转死锁 + 砍 60% 固定税 + 工具返回瘦身

> **目标**：把全队日均 Token 从 **250M 压至 50M–75M（直降 70%–80%）**；把 `@zp` 新话题 Turn-1 起点从 **98.9K 压至 35K–42K（直降 ~60%）**，让「对话太长自动开新话题」从每天 4 次降至 0~1 次。

1. **修复 `RoundHygieneSupervisor` `B08` 轮转死锁**（`packages/dsh-plugin-recruiting/src/host/services/round-hygiene-supervisor.ts`）：
   - 当 `topics.json` 的 `currentTopic.topicId` 缺失（现网 `dsh-bots` 常态）时，改为使用 **`(sessionId, startedAt)` 复合锚点**证明完成事件归属当前话题，仅在 `currentTopic.topicId` 非空时强制匹配 `topicId`；
   - 同步保留全部人工保护门禁（`status === 'idle'`、无打开工单、无活跃 CLI、`lastHumanAt < completedScheduledMs`、非 `pendingConfirmation`、实读复核），做到**既 100% 恢复 BOSS/智联每 1~2 轮自动轮转，又 0 误打断人工对话**。
   - **独立收益**：`@boss` / `@zhilian` 单次 Prompt 从均值 292K/256K（峰值 665K/562K）回落至 **55K–95K**，仅此一项预计砍掉 **~160M–175M tokens/天（占全队 65%+）**！
2. **消灭 4 重规则复制 + 按需加载 + 屏蔽无关全局技能**：
   - 新建独立模块 `packages/dsh-plugin-recruiting/src/host/services/prompt-budget-composer.ts`：
     - **单源分层去重**：`RECRUITING_SYSTEM_PROMPT_BASE`（当前 13,331 字）压缩至 **≤2,800 字**（仅保留真正依赖 LLM 判断的行为边界与工具调用契约；所有已由代码硬拦截的细节——如防引流词表、字数上限、Cookie 禁写、岗位禁写、单人未知态跳过细则——从系统提示移出，仅在工具报错文案里精准返回！）；
     - **`ZP_PRODUCT_CAPABILITY_GUIDE`（1,945 字）改为意图按需注入**：仅当用户提问包含「怎么用/怎么配/为什么没进审阅台/自动推怎么开/手机端/指南」等咨询意图时注入，日常调度 0 注入；
     - **`SOP V3`（2,117 字）严格限定仅在定时触发回合注入**（当前非定时主对话也常驻注入 2.1K）；
     - 同步精简 `presets/bots-team.json`（`@zp` persona 从 11.7K 压至 **≤3.5K**；专员 `commonRules` + `specificRules` 从 10K 压至 **≤3K**）、`presets/zhiyu-recruiting/AGENTS.md`（从 15.4K 压至 **≤3.5K**，与 `dsh-plugin.ts` 零重叠），并将定时任务 `schedule.json` 冗余 5.5K 模板下沉为引擎单源注入（定时任务正文本身控制在 ≤600 字）。
   - **屏蔽非招聘全局 `<available_skills>`（37,073 字 → ~3,500 字）**：在招聘 Bot 会话启动钩子（或经 `dsh-plugin` 会话上下文过滤/工作区技能白名单配置）仅暴露本 Bot 所需招聘技能（1~3 个），隔离本机其他 117 个无关个人技能，单次立省 **~15K–18K tokens/步**！
   - **收紧 `@zp` 工具集（`role-tool-profile.ts`）**：`@zp` 作为总控默认不亲自翻页搜简历/单人抓简历，在 `role-tool-profile.ts` 为 `@zp` 隐藏底层平台高频寻源写工具与北森 15 个细粒度工具（仅保留总控大管家 6 工具 + `accounts`/`jobs`/`job_prompt`/`calibration`/`zhiyu`/`dingtalk`/`clear_dead_lock`/`beisen_phone_status+readback` 共 ~22 个工具），立省 **~15K tokens** 的 Tool Schema 固定税！（若用户开启直操模式或调回专员，仍由专员 100% 承接。）
3. **巨型工具返回瘦身**（独立投影器增强 `compact-card-projector.ts` + `tools.ts` 极薄接入）：
   - `recruit_channel_jobs`（当前 **49.9 KB**）：默认 `includeFullPrompt: false`，每岗仅返回 `jobId / title / status / hasPrompt / calibrationStatus / version`，体积压至 **≤3 KB（降 94%）**；
   - `recruit_job_prompt_get`（当前 **49.9 KB**）：不传 `jobTitle`/`jobId` 时仅返回岗位摘要目录（≤3 KB），单岗查询才返回正文；
   - `recruit_calibration_get`（当前 **49.9 KB**）：默认返回结构化要点 + `resumeExcerpt <= 1,500 字`，显式传 `fullText: true` 才出完整原始全文；
   - `recruit_calibration_list`（峰值 **44.4 KB**）：默认 `limit = 15`、单人字段压缩至 ≤220 字（单次 ≤4 KB）；
   - `recruit_channel_inbox`（当前 **13–21 KB**）：默认仅返回**真正待办项**（新回复 / 新附件 / 待接受），已核销与历史沉降项仅报汇总数字，单次压至 **≤3.5 KB**；
   - `recruit_local_ledger_summary`（当前 **14.6 KB**）：默认 `detailLevel: "compact"`（≤2.5 KB，直接出 `shiftReportMarkdown` + 关键数字 + 真正未核销异常），按需传 `detailLevel: "full"` 展开。

---

### 第二刀（P0 · 根治 36+2 假积压与弱智反问）：宿主机确定性收件自闭环 + 核销修复

> **目标**：彻底清零「36+2」类幽灵假挂账，把「收件下载附件原件」从 6~8 轮 LLM 派单下沉为 0 LLM 干预的确定性流水线，彻底删除「要不要顺手收附件」类弱智反问。

1. **修复 `InboxReconcileStore` & `InboxReconciler` 4 处核销漏洞**：
   - **修复 ①（`STAFF`/`SYSTEM` 后续消息过滤）**：`computeCrossJobBacklogNotice`（`inbox-reconciler.ts:806`）与 `reconcileVerifiedAttachmentsFromLedger`（`inbox-reconcile-store.ts:2349`）判定 `hasNewerActivityAfterArchive` 时，必须要求 `lastSenderType === 'CANDIDATE'` 且存在新未归档 `pendingAttachmentIds` 或新显式附件卡；己方跟进（`STAFF`）或系统消息（`SYSTEM`）绝不再把已核验原件重新标成待下载。
   - **修复 ②（`attachments` 空结果确定性核销）**：在 `InboxReconcileStore` 新增 `recordAttachmentsInspectionEmpty(platform, accountId, uid, nowMs)`，当 `recruit_channel_attachments` 返回 `ok: true, complete: true, attachments: [], hasAttachmentEvidence: false`（非 guard 跳过）时，立即把 `pending_download -> none` 并写 `historyVerifiedNoAttachmentMsgTimeMs`。
   - **修复 ③（智联 `history` 无附件核销解锁）**：`analyzeHistoryMessagesForReconcile` 当成功拉取智联会话历史消息（`rawMessages.length > 0`、`!failure`、`!partial`、`validAttachmentIds.length === 0` 且无 `type 177` 附件卡与候选人附件声明）时，允许核销 `text_hint` 及无 `pendingAttachmentIds` 且超 72h 的历史 `card` 挂账，不再被「缺 `lastMessageFingerprint`」或「智联 `history` 未显式传 `complete: true`」永久卡死。
   - **修复 ④（幽灵挂账分级自沉降）**：扩展 `inbox-stale-settler.ts`——对同时满足「`age > 7 天`、`pendingAttachmentIds` 为空、且（`lastSenderType !== 'CANDIDATE'` 或 人才库已终判 `reject` 或 弱 `text_hint`）」的历史挂账，在 `reconcile` 阶段自动静默沉降为 `stale_unrecoverable`（若候选人未来发来任何新消息立即自动唤醒），不再污染在招岗待收计数。
2. **新建宿主机确定性自动清件服务**（`packages/dsh-plugin-recruiting/src/host/services/inbox-attachment-auto-drainer.ts`）：
   - **触发时机**：在 `recruit_channel_inbox({ mode: "reconcile" })` 完成后（默认 `autoDrainAttachments: true`，亦可由定时轮前宿主自动预执行），按单账号串行队列自动排干真实待收附件：
     1. 仅针对 **真待收队列**（BOSS `pending_accept` / 携带真实附件线索的 `pending_download`，跳过已归档 SHA-256 与已沉降项）；
     2. 严格复用 `ChannelSessionCoordinator` 通道锁与 `NodeCliRunner` 拟人节拍，遵守智联日导出配额与每轮上限（如单轮最多自动排干 `N = 8` 份，超额留待下一轮继续排干，防长阻塞），遇风控/掉线 0 重试秒停；
     3. 确定性顺序执行：BOSS 若为 `pending_accept` → 调 `accept_attachment(execute: true)` → 调 `download(execute: true)` + SHA-256 核验归档入人才库；智联先 `history` 抽取精确 `type 177` `attachmentIdText` → 若无附件立即核销 `none`，若有真实 `attachmentId` → 调 `download(execute: true)` 入人才库；
     4. 对已定稿且已评 `recommend` 且开启自动推知遇的岗位，直接复用现有 `AutoZhiyuPushService` 确定性推知遇；对**新下载但尚未评分**的附件，在 `inbox` 返回结果中仅输出紧凑 `newlyDownloadedAwaitingReview[]`（附脱敏摘要），让专员 1 步完成 `save_review` 即可，**彻底告别 `@zp` 派单让子 Bot 逐人调 3 次工具下附件**！
3. **消灭「询问 HR 是否顺手清理在招岗待收附件」反问**：
   - 修改 `inbox-reconciler.ts:985` 的 `proactiveReminderZh`：在招岗真待收附件不再输出「请询问 HR 是否顺手清理」，改为静默排干后汇报**「已自动收回并归档 X 份附件」**（若本轮触及每轮安全排干上限仍有余量，仅提示「本轮已收 8 份，剩余 Y 份下轮自动续收」，**不反问**）；
   - **仅保留 1 处合法请示**：`offlineJobsBacklog.topUnaskedJobs`（已确认下线停招老岗是否一次性归档静音）；
   - 同步删除 `dsh-plugin.ts:387,436`、`bots-team.json`、`SKILL.md` 中的反问指令。

---

### 第三刀（P0/P1 · 根治猎聘复读与专员刷屏）：持久化静音状态机 + Blocker 跨重启去重 + 暂停态零唤醒

> **目标**：用户说一次「XX 平台不用管」，系统跨重启永久静默直到用户主动恢复；同一卡点绝不 15 秒连发 3 遍；账号暂停期间定时轮 0 Token 静默等待。

1. **持久化用户级平台静音状态机**（独立模块 `packages/dsh-plugin-recruiting/src/host/services/platform-mute-store.ts`，落盘 `.workbench/platform-mute-state.json`，`0600` 原子写）：
   - 独立于设备管理员级 `disabledPlatforms`，面向全体 HR 开放；支持字段 `{ muted: boolean, mode: "until_user_resumes" | "until_ts", mutedAt, mutedReason, mutedStopHash }`；
   - 复用现有 `recruit_ops_control` 新增 2 个 action：`mute_platform_alerts` / `unmute_platform_alerts`（**不新增工具名，保持 59/59 工具表零变动**）；
   - 当 HR 在对话中说「猎聘不用管 / 先暂停提醒 XX 平台」时，`@zp` 立即调 `recruit_ops_control({ action: "mute_platform_alerts", platform: "liepin", confirmedByUser: true, reason })` 持久化落盘；当 HR 后续说「恢复猎聘 / 猎聘好了」时，`verify_and_recover` 自动解除静音。
2. **`SpecialistBlockerWatcher` 跨重启持久化去重与聚合合并**：
   - 将已送达告警的 `(slotKey, category, stopHash / holdAt)` 持久化到 `.workbench/blocker-ack-state.json`（保留 7 天）：DSH 重启后，面对 17 天前的同一个旧 `hold`（同一 `at`/`code`）**直接基线吸收，绝不二次唤醒 `@zp`**！
   - 检查 `platformMuteStore.isMuted(platform, accountId)`：静音平台直接静默跳过所有 `observeToolOrCliBlocker` 与 `scanPlatformFilesOnce` 推送；
   - 合并窗口加强：同一 `(slotKey, category)` 在 15 分钟内来自 `tool_blocker` / `platform_stop` / `ticket_blocked` 的重复信号**严格合并为 1 次推送**，彻底消除 17:40 15 秒 3 连轰炸；
   - 解除僵化 `严禁 NO_REPLY`：在 `[URGENT_BLOCKER_ESCALATION]` 提示中明确「若本会话或系统已明确静音该平台或刚刚报过同一卡点，直接输出 `NO_REPLY` 静默吸收，严禁回复『这是重复上报，不新增动作』」。
3. **定时轮「暂停态零唤醒短路」与跨会话推知遇状态同步**：
   - 在定时任务分发入口（`schedule-dispatch.ts` / `dsh-plugin.ts` 定时钩子）：若目标平台账号处于已告警的 `intervention_required` / `platform-stop` 暂停态且距上次确认状态无任何变化（未收到用户恢复指令、无新登录态同步），**宿主机直接静默跳过本次 LLM 唤醒（0 Token、0 刷屏）**，仅当账号恢复或首次转入暂停时才唤醒；
   - 在定时轮注入极简「当日已推知遇摘要」（<300 字，仅列出刚完成批量推送的岗位名与人数），让 `@boss` / `@zhilian` 第一时间知道 `@zp` 已把某岗推送完毕，彻底终结「上午推完、下午还在每半小时复读待拍板」的跨 Bot 失聪！

---

### 第四刀（P1 · 根治 118/150 条记忆污染 + 常识化沟通重构）：记忆准入治理与边界宪章

> **目标**：把 `@zp` 常驻记忆从 118 条瘦身到 **≤25 条**、`@zhilian` 从 150 条（51.6KB）瘦身到 **≤20 条（≤2.5KB）**；重构 `@zp` 常识化决策边界，彻底消灭机械「已授权」话术。

1. **记忆准入守卫与自动防膨胀**（独立模块 `packages/dsh-plugin-recruiting/src/host/services/memory-hygiene-guard.ts`）：
   - **工具级写前拦截**（在 `dsh-plugin.ts` 工具拦截钩子对 `bots_memory_save` 生效，0 改动 `dsh-bots` 源码！）：
     - **拦截 ①（禁写轮次流水账）**：定时轮会话（`source: schedule`）与专员 Bot 试图写入含「`轮断点` / `轮简报` / `轮收尾` / `今日累计` / `待复` / `已直推.*防重推`」等临时状态流水账时，直接返回轻量提示拒绝写入（`MEMORY_TRANSIENT_LOG_REJECTED`），明确告知「断点与防重推已由本地 SQLite/校准台持久化，严禁写入长期记忆」；
     - **拦截 ②（禁写已废弃 UI/已固化红线）**：拦截包含已删除按钮名（`处理完成，继续 AI`、`本机诊断`、`核对并安全清理残留锁`、`页签预算开关`）的脏笔记；
     - **拦截 ③（强制长度与 `until`）**：单条 `<= 160` 字；含日期/具体候选人/临时暂停词的笔记强制要求 `until`（缺省自动补 `+7 天`），杜绝永久堆积；
     - **拦截 ④（语义/3-gram 相似度去重）**：写入前与当前 Bot + `team` 记忆做归一化 3-gram 重叠检测（阈值 `>= 0.45`），命中则要求改用 `replace_id` 更新而非新增。
   - **存量记忆离线体检与安全瘦身能力**（挂载至 `recruit_ops_control` 新 action `audit_and_prune_memory`，默认 `execute: false` 预览分组清单，支持热更升级后由 HR 一键确认归档清理，备份旧 `notes.json` 至 `.workbench/backups/` 零丢失）：
     - 自动识别并安全归档：① 轮次断点流水账；② 超过 7 天无 `until` 的具体候选人防重推记录；③ 引用已删除按钮/过时 Bug 的毒笔记；④ 与 `AGENTS.md`/规则或 `team` 记忆重复条目；
     - 将每 Bot 常驻记忆控制在 **≤25 条（≤3,000 字）**，`dream` 夜间整合输入体量随之缩小 80%，同步根治 JSON 输出超长崩溃。
   - **清理双记忆叠加**：在招聘工作区关闭/精简与 `dsh-bots` 重复的 `.dsh-memory` 提示注入（立省 5,952 字固定税）。
2. **`@zp` 常识化决策边界宪章与极简派单重构**（同步更新 `presets/bots-team.json`、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md`）：
   - **明确划分「两张清单」**：
     - **✅ 免请示本职闭环（直接干完报结果，严禁反问老板）**：
       1. 查收并下载在招岗候选人已发来的附件原件（含 BOSS 接受主动发来的附件邀请）；
       2. 读完整在线简历并对照定稿 JD 评分入审阅台；
       3. 核销无附件假标记与静默沉降已确认无效的旧挂账；
       4. 对已定稿并开启「自动推知遇」的岗位按规则自动发起业务筛选；
       5. 静音已由 HR 拍板冻结的平台提醒。
     - **✋ 必须请示 HR 拍板（不可逆 / 有商业成本 / 缺口径）**：
       1. 消耗付费畅聊卡/开聊点开启搜索池，或放宽校准台定稿硬门槛；
       2. 未开启自动推岗位的手工推知遇、或遇到重名面试官；
       3. 对校准台候选人发起二次外发消息/定向催件；
       4. 北森真发面试邀约通知、发起 AI 电话外呼、Offer 提审/发放/作废/正式入职；
       5. 已确认下线的停招老岗一次性归档静音。
   - **去机械派单话术**：明令禁止在给专员的 DM 中出现「`【HR 已授权】`」「`HR 刚刚批评了…`」「`按红线…`」等情绪转述与防御性官话；常规清件已下沉宿主机无需派单，确需派单时严格压缩为 3 行结构化业务指令（目标岗位、执行动作、仅报真卡点），并严格禁止在定时轮激活期间另派同平台临时工单。

---

## 六、量化预期收益、分批落地路线与风险控制

### 6.1 Token 降幅量化测算（以 2026-12-28 实测 `249.97M` 为基线）

| 优化刀法 | 作用对象 | 基线消耗（2026-12-28） | 改造后预期 | 预计节流 |
| :--- | :--- | :---: | :---: | :---: |
| **第一刀-A**：修复 `B08` 轮转死锁（专员每 1~2 轮自动轮转） | `@boss` + `@zhilian` 长会话雪球（均值 275K→75K） | 233.52M | ~62M–70M | **-163M ~ -171M（-70%）** |
| **第一刀-B**：砍 4 重规则 + 隔离 117 无关技能 + 工具裁剪 + 记忆瘦身 | 全员 Turn-1 固定税（`@zp` 98.9K→~38K，专员 83K→~36K） | 剩余基线内固定税占比 ~55% | 固定税直降 ~55% | **再降 -30M ~ -38M** |
| **第一刀-C + 第二刀**：工具返回瘦身 + 宿主机确定性自动清件（免 LLM 派单下附件） | `jobs`/`inbox`/`calibration_get` 巨包 + 清件多轮往返 | ~12M–15M | ~3M–4M | **-9M ~ -11M** |
| **第三刀**：暂停态定时轮零唤醒短路 + Blocker 去重 | 早间 09:00–10:30 暂停空转 7 轮 + 猎聘/重复告警唤醒 | ~2.5M | ~0.2M | **-2.3M** |
| **综合预期** | **全招聘团队单日总耗** | **249.97M** | **~32M–45M** | **总降幅 82%–87%** |
| | **`@zp` 单日总耗** | **16.45M** | **~3.5M–5.0M** | **总降幅 70%–79%** |
| | **`@zp` 新话题触发频次** | **4 次/天**（每 2~5 轮） | **0~1 次/天**（可用净空间 29K→90K） | **失忆率降 80%+** |

### 6.2 分批热更落地计划（全部兼容纯 `dist/` 热更，`bin/` 0 改动）

| 批次 | 优先级 | 核心交付 | 改动模块（均遵循上帝文件净增 <150 行红线） | 必跑门禁与验收指标 |
| :--- | :---: | :--- | :--- | :--- |
| **Batch 1**（当日止血） | **P0** | ① 修 `B08` 轮转死锁；② 修 `InboxReconcileStore` 4 处核销漏洞 + 删在招岗待收附件反问话术；③ 平台持久化静音态 + Blocker 跨重启 `stopHash` 去重 | `round-hygiene-supervisor.ts`、`inbox-reconcile-store.ts`、`inbox-reconciler.ts`、`inbox-stale-settler.ts`、新增 `platform-mute-store.ts`、`specialist-blocker-watcher.ts`、`tools.ts`（薄接线） | `pre-release-gate.mjs --mode hotfix-dist --full`；单测覆盖：① 无 `topicId` 轮转 + 人工对话 0 误切；② 36+2 同构语料核销归零；③ 静音平台跨重启 0 告警 |
| **Batch 2**（架构瘦身） | **P0/P1** | ① 宿主机确定性自动清件服务 `inbox-attachment-auto-drainer.ts`；② 4 重提示词单源瘦身 + 无关技能隔离 + `@zp` 工具裁剪；③ 6 个巨型工具默认紧凑返回 | 新增 `inbox-attachment-auto-drainer.ts`、新增 `prompt-budget-composer.ts`、`compact-card-projector.ts`、`role-tool-profile.ts`、`dsh-plugin.ts`（净减行数！）、`presets/*` | `pre-release-gate.mjs --mode hotfix-dist --full` + `npm --prefix packages/dsh-plugin-recruiting run eval`；验收：`@zp` Turn-1 `<45K`、`jobs`/`inbox` 返回 `<4KB`、收件 0 并发严格串行 |
| **Batch 3**（记忆与体验闭环） | **P1** | ① `memory-hygiene-guard.ts` 写前拦截 + `audit_and_prune_memory` 存量清理；② 暂停态定时轮 0 唤醒短路 + 推知遇增量同步；③ 常识化边界宪章与去机械派单 | 新增 `memory-hygiene-guard.ts`、`schedule-dispatch.ts`、`dsh-plugin.ts`（薄钩子）、`presets/bots-team.json`、`presets/skills/zp-dispatch-playbook/SKILL.md`、`presets/zhiyu-recruiting/AGENTS.md` | `pre-release-gate.mjs --mode hotfix-dist --full` + `tests/guard-corpus-replay.test.ts` + `scripts/security-audit.sh`（0 发现）；验收：定时轮禁写断点日记、暂停期 0 刷屏 |

### 6.3 关键风险与防退化护栏

1. **误核销真附件风险**：`recordHistoryInspection` 与 `recordAttachmentsInspectionEmpty` 仅在「无 `partial`、无 `sessionConflict`、非 guard 跳过、且历史消息/附件列表明确为 0 附件」时才清 `pending_download`；任何候选人发送的新消息（`lastSenderType === 'CANDIDATE'`）或新 `attachmentId` 一律无条件重新唤醒 `pending_download`。
2. **自动清件触发平台风控风险**：`inbox-attachment-auto-drainer.ts` 严格单账号单线串行、复用内置节拍器、单轮排干上限 ≤8 份、遵守智联持久化日导出配额、遇任何风控/401 信号 0 重试秒停，**比 LLM 反复盲查 `history`/`attachments` 的 HTTP 频次更低更安全**。
3. **轮转打断 HR 对话风险**：`RoundHygieneSupervisor` 仅对绑定定时任务的专员（`@boss`/`@zhilian` 等）启用无 `topicId` 复合锚点轮转，**绝不轮转 `@zp` 人工主对话**，且严格校验 `status === 'idle'` + `lastHumanAt < completedScheduledMs` + 0 打开工单 + 0 活跃 CLI。
4. **工具隔离与热更回滚红线**：所有新能力复用现有 `recruit_ops_control` 等工具的 `action` 枚举，保持 **59/59 工具清单与 `@xs` 隔离零偏移**；严禁改动 `bin/` 下任何文件；全仓发布前必跑 `pre-release-gate.mjs --mode hotfix-dist --full` 与 `security-audit.sh`。
