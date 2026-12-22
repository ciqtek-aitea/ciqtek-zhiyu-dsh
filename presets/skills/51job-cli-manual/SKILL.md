---
name: 51job-cli-manual
description: 前程无忧（51job）27 原生工具与 recruit-51job CLI 精确参数契约、搜索与推荐白名单字段、严格串行读简历规则、单人额度预检与风控秒停手册。执行任何 51job 寻聘、读简历、收附件或沟通任务时严格遵照本手册。
---

# 前程无忧（`51job`）精准 CLI 与原生工具手册

> **总原则**：统一调用 DSH 内置 `recruit_channel_*` 原生工具（固定传 `platform: "51job"`），严禁手写 bash/node 脚本绕路、严禁翻阅 `recruiting-skills` 源码。需要核实完整白名单字段时零网络调用 `recruit_channel_search({ platform: "51job", schemaOnly: true })`。

---

## 一、标准确定性执行流水线（收到任务即自主跑完，不反问）

1. **查账号与核验身份**：多账号场景先零网络调 `recruit_channel_accounts({ platform: "51job" })` 查看各槽位备注名/实名与在线态；所有 `recruit_channel_*` 工具均支持可选 `account` 参数（槽位 ID、备注名或实名；写操作多号歧义时返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` 需向 HR 确认）；核验身份调 `recruit_channel_whoami({ platform: "51job" })`
   - **账号状态判读铁律**：`recruit_channel_accounts` 返回 `state: "human_gui"` 且 `aiCanExecute: true` 时表示**正常空闲就绪**（非人工接管阻塞），直接调用 `search`/`recommend`/`resume`/`greet` 等寻聘工具即可自动托管，**严禁谎报“人工接管/AI 未接管”或催 HR 去页面点恢复按钮**！平台内嵌页零告警横幅与排障按钮，严禁引导 HR 去页面看黄条/红条或点「一键安全恢复 / 核对并安全清理残留锁 / 交由 AI 托管 / 勾选核验并解除暂停」；只有 `aiCanExecute: false` 时才按 `blockedReason` 汇报真卡点，所有异常说明与恢复/清锁统一收口到 Bot 对话由 `@zp` 以业务人话处理。
   - 若返回 `FIFTYONEJOB_SESSION_EXPIRED` / `FIFTYONEJOB_RISK_BLOCKED` → **0 重试秒停**，汇报总控引导 HR 去 **Bots 左下角「51job」** 重新扫码登录。
2. **定位职位与主画像**：
   - `recruit_channel_jobs({ platform: "51job" })` → 获取本账号完整在招岗位列表、真实 `jobId` 与 `jobPrompt`。
   - `recruit_job_prompt_get({ jobTitle: "<岗位名>", platform: "51job" })` → 获取统一主画像 + 51job 极简检索词。
3. **推荐 / 搜索宽召回（只读列表）**：
   - 优先 `recruit_channel_recommend` 扫推荐人才，或 `recruit_channel_search` 按关键词与白名单字段搜索；
   - 翻下一页传 `resume: true`（沿 SQLite 游标自动续翻，末页会离线返回 `exhausted: true`）。
4. **卡片严格初滤 → 绝对串行逐人读全文 → 合适即打招呼再入「校准台」**：
   - **严禁并发读取多个候选人简历，严禁调用任何批量看简历动作**（CLI `resume-batch` 已永久禁用）。
   - 先靠卡片精选高匹配候选人，再**逐个串行**调用 `recruit_channel_resume({ platform: "51job", candidateRef, jobId, execute: true })`（静默归档）；
   - 确认合适后当场调 `recruit_channel_greet(execute: true)` 打招呼（自动进入前台校准台），并每 **3~5 位** 调用 `recruit_round_save_review`（仅防单次 JSON 输出截断，不限制本轮读取在线简历总数；逐字 `sourceQuote` + 缺失项进 `gaps`；**`attachment` 与 `pushState` 均省略，由宿主机自动从本地留痕库回填，切勿手写占位值**）；不合适的不打招呼、不进前台。新岗未定稿时提醒首轮小批量（5~10 个招呼）进台校准。
   ```json
   {
     "platform": "51job",
     "roundId": "51job-<jobSlug>-<yyyymmdd>",
     "mergeMode": "merge",
     "jobContext": { "key": "<jobId>", "title": "<岗位名>", "requirements": "<核心硬门槛>" },
     "candidates": [
       { "uid": "<uid>", "name": "<姓名>", "decision": "recommend", "score": 82, "summary": "<一句话结论>", "evidence": [{ "claim": "<要点>", "sourceQuote": "<简历原文逐字子串>" }], "gaps": ["<待核项>"], "draftReason": "<推荐理由>" }
     ]
   }
   ```
5. **校准台跟进方案 B 确认**：
   - 若 HR 要求跟进校准台候选人（索要附件/发消息），先调 `recruit_calibration_list` 查清原 `accountId` 与原件/会话态，列简洁确认清单等 HR 回「确认」后再按原账号 `execute: true` 执行。

---

## 二、精确工具参数契约（严格对齐 `recruit-51job`）

### 1. 推荐人才：`recruit_channel_recommend`
```json
{
  "platform": "51job",
  "jobId": "<jobId>",
  "limit": 20
}
```
- 续翻下一页：`{ "platform": "51job", "jobId": "<jobId>", "resume": true }`
- 如需附加筛选，条件必须放在 `input.filters` 内，仅允许白名单 `recommendFields`：
  - `jobName`、`education`、`degree`、`degreeRange`、`workYearRange`、`areaCode`、`chatFlag`、`readFlag`、`newTalentFilter`、`upgradeFromJunior`、`goldPanningFlag`、`advancedCondition`（严禁传未核实字段，否则报 `FIFTYONEJOB_RECOMMEND_FILTER_UNSUPPORTED`）。

### 2. 条件搜索：`recruit_channel_search`
- **必填**：`jobId` + `keyword`。
- **筛选条件必须放在 `input.filters` 内**（仅允许白名单 `searchFields`，严禁发明字段；布尔值 `true` 会自动转 `'1'`，数组会自动逗号拼接）：

```json
{
  "platform": "51job",
  "jobId": "<jobId>",
  "keyword": "硬件工程师",
  "input": {
    "filters": {
      "is985": true,
      "is211": true,
      "isDoubleFirst": true,
      "isFullTime": true,
      "chkUnreadResume": true,
      "graduateSchool": "",
      "major": ""
    }
  }
}
```

- **常用已核白名单 `searchFields`**：
  - 院校布尔标签：`is985`、`is211`、`isDoubleFirst`、`isFullTime`（统招全日制）、`isOverseasEdu`（海外学历）—— 传 `true` 或 `"1"`
  - 文本筛选：`graduateSchool`（毕业院校）、`major`（专业）、`companyName`（公司名，配合 `isLastCompany: true` 仅看最近一家）、`jobName`（职位名，配合 `onlyCurJobName: true`）
  - 学历与年限码：`degreeFrom` / `degreeTo`、`workYearFrom` / `workYearTo`（**不确定的数字编码不要盲猜**，不确定时先只传 `keyword` + `is985`/`is211`/`isFullTime` 宽召回，再读简历核验学历与年限）
  - 城市与活跃：`area` / `expectJobArea`（需官方地区码如 `"020000"`，不确定时不硬填）、`resumeActiveDate`、`chkUnreadResume`（仅看未读）、`sortType`
- 续翻下一页：保持相同 `jobId` 与 `keyword`，传 `resume: true`。

### 3. 读取完整在线简历：`recruit_channel_resume`（**单人串行 + 必传 `execute: true`**）
```json
{
  "platform": "51job",
  "jobId": "<jobId>",
  "candidateRef": "<列表返回的 candidateRef>",
  "execute": true
}
```
- 缺 `execute: true` 只返回离线预览，不会真正读简历；
- 每次只读 **1 人**，拿到结果再决定是否读下 1 人。

### 4. 单人权益预检：`recruit_channel_quota`
- **51job 特殊点**：查询额度预检时需传具体候选人的 `candidateRef`：
  ```json
  { "platform": "51job", "candidateRef": "<candidateRef>" }
  ```

### 5. 会话跟进与本人附件原件
- **统一收件对账首选入口（每轮必做首步）**：`recruit_channel_inbox({ platform: "51job", mode: "reconcile" })`（宿主机自动调用 51job `conversations(pageSize=50)` 精准映射布尔 `unread`、叠加本地持久化游标过滤已处理会话、并严格按每轮最多 `3` 人的安全上限输出 `recommendedHistoryChecks` 与 72h 账本兜底；跨岗待收附件入 `otherJobPendingAttachments[]` 仅下载入台并 1 行提醒 HR，不自动推知遇）。
- **查单会话原生消息历史**：`recruit_channel_history({ platform: "51job", candidateRef: "<candidateRef>" })`（只读 `history` 永不触发标已读；处理完成后由本地游标推进避免重复拉取）。
- **查并下载签名附件原件**：
  1. `recruit_channel_attachments({ platform: "51job", candidateRef: "<candidateRef>" })`
  2. `recruit_channel_download({ platform: "51job", candidateRef: "<candidateRef>", execute: true })` → 以 SHA-256 落盘并自动入库「校准台」。

### 6. 沟通写入（仅当明确授权触达时执行）
- 必须先已读完完整在线简历全文；**防引流铁律**：自动打招呼与发消息严禁包含加微信/微信号/vx/wx、留电话/手机号/电话联系或用 WPS/转成 Word 等站外引流词（违者 0 网络硬拒 `OFF_PLATFORM_SOLICITATION_BLOCKED`）；首聊打招呼语严格控制在 **35–60 字（代码硬上限 75 字）**，1~2 句自然口语（点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件），严禁堆砌公司长介绍或长段落导致候选人端截断省略号；若触发 `GREETING_TOO_LONG` 直接精简重写为完整句子，严禁生硬截断；
- 开聊打招呼（CLI 会先核免费资格，已有关系不重发）：`recruit_channel_greet({ platform: "51job", execute: true, requestId: "<固定请求号>", input: { candidateRef, jobId, greetingText } })`
- 发消息 / 官方索要附件简历：`recruit_channel_send`（推荐 **80 字以内、代码硬上限 140 字**，超限返回 `MESSAGE_TOO_LONG`，同样受防引流门禁保护） / `recruit_channel_request_attachment`（均需 `execute: true` 与固定 `requestId`）。

---

## 三、同账号单线铁律、多账号隔离、禁发岗红线与异常速查
- **铁律 a（同一账号单线串行、同轮可串行推进多岗位、同平台不同账号完全独立可并行）**：前程无忧**同一个账号**任意时刻仅允许 1 个请求/动作在途（**严禁一轮内对同一账号并行调用多个工具**，严禁同时跑搜索+聊天或多岗并发，严禁使用 `&`/`xargs -P`/`parallel`/后台进程并发跑同一账号 CLI），但**同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位**（如先串行做完 A 岗搜索→读简历→打招呼，再串行切 B 岗或做收件箱跟进）。同平台不同账号拥有独立会话与锁，可安全并行调度，单号掉线/风控绝不拖垮其他在线账号。
- **铁律 b（全面禁止岗位发布/上线/下架/修改/删除）**：当前已代码级硬禁用四平台一切岗位创建/建草稿、发布、上线、下架、修改、复制、重开与删除操作（仅保留只读查岗 `recruit_channel_jobs`）。用户提出此类请求时，必须直接明确拒绝并引导用户自行在前程无忧（51job）官网或左侧内嵌「51job」页签手动发布/管理。
- **铁律 c（在线简历读取无固定份数人为上限，受限维度是账号真实平台额度、打招呼/触达次数与仿人类节拍）**：前程无忧不设单轮在线简历读取的固定份数人为上限，但查看简历受平台账号查看/下载额度约束，必须以**账号真实平台额度 + 本轮打招呼/触达目标与配额**为约束（先卡片严格初滤、逐人串行读取，绝不超真实额度或触发付费拦截）；防风控靠单账号严格串行、仿人类单次请求节拍（`15~30s`）与合理控制单轮打招呼/触达批次。面对多岗位或高配额需求，可在同账号内按顺序串行推进多个岗位，并按真实额度与**打招呼/触达批次**逐轮拆分，每轮完成后先向 HR 汇报再推进下一轮（`recruit_round_save_review` 每次 3–5 人分批落盘仅防 JSON 输出截断，并非读简历总数上限）。
- **铁律 d（风控/安全验证 0 重试硬停、严禁自解）**：遇 `ACCOUNT_ON_HOLD` / `FIFTYONEJOB_RISK_BLOCKED` / `PLATFORM_STOPPED`（验证码/访问频繁），**0 重试立即硬停**，**严禁尝试 `clear-hold` / `clear-stop`、删改 `platform-stop.json`、`account-sessions/*.state.json`、`last-request.json` 或操作 SQLite `holds` 表等任何自解命令**，汇报总控引导 HR 人工确认恢复。
- **铁律 e（严禁绕过工具节拍器）**：严禁写 bash `sleep` / `for` 循环脚本绕过原生工具的仿人类随机节拍器。
- **高效率零浪费与引擎进度条铁律**：
  - `recruit_channel_search` / `recommend` 已内建紧凑预去重卡片投影（直接内联 `freshCards`/`items` 与 `ledgerStatus`，严禁调用 `bash python3` 拆文件解析）；
  - **严禁对尚未打招呼/未建会话的陌生人调用 `recruit_channel_attachments`**（宿主机已内置零网络预检拦截，未建聊或 25 分钟内无新来信将自动 0ms 跳过，仅必要人工复核传 `force: true`）；
  - `recruit_channel_whoami` 自动 120 秒内零耗时复用已核身份（需强制重验传 `forceFresh: true`），每轮最多调 1 次；严格跟随工具返回的 `[本轮进度]` / `[本轮达标]` 提示条在平台查看额度范围内稳步推进。
- **`FIFTYONEJOB_SESSION_EXPIRED`**：立刻停手，引导 HR 去 **Bots 左下角「51job」** 重新扫码。
- **`FIFTYONEJOB_PAID_REQUIRED` / `FIFTYONEJOB_PERMISSION_REQUIRED`**：立刻停手并向总控如实说明，严禁强试。
- **退出码 4 / 历史不明跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`）**：绝不换 `requestId` 重发打扰该候选人，**直接跳过该候选人继续处理下一位**，无需停整轮、无需上报 `blocked`，不影响本账号后续任务；严禁静默推知遇。
- **卡点即时上报铁律（绝不静默停摆）**：凡遇真实账号级阻断（`FIFTYONEJOB_RISK_BLOCKED`/验证码/风控暂停、`FIFTYONEJOB_SESSION_EXPIRED` 掉线、活跃进程并发锁冲突、`FIFTYONEJOB_PAID_REQUIRED`/权限或额度受限或多账号归属歧义）等需用户处理/决策的情况，**立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报**（写清：哪账号卡在哪 / 已完成进度保底 / 需 HR 做什么）；单笔候选人结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` 直接跳过继续下一位，严禁停整轮或报 `blocked`！工单会话纯文本任何人都看不到，严禁只吐普通文本结束回合！
- **严禁「待命续命」空转烧 Token**：完成本轮任务或遇到需 HR 确认/放行事项（如企业主体切换、风控验证、人工决策、额度耗尽）时，**必须立即用 `status: "done"` 或 `status: "blocked"` 结单退出**，绝对禁止保持工单打开反复发 `progress` 说「待命中 / 继续待命 / 等您放行」触发 25 分钟空转唤醒。
