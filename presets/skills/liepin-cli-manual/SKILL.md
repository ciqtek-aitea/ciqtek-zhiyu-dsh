---
name: liepin-cli-manual
description: 猎聘（liepin）27 原生工具与 recruit-liepin CLI 精确参数契约、扁平搜索字段白名单、游标续翻、商业额度保护与附件归档手册。执行任何猎聘寻聘、读简历、收附件或沟通任务时严格遵照本手册。
---

# 猎聘（`liepin`）精准 CLI 与原生工具手册

> **总原则**：统一调用 DSH 内置 `recruit_channel_*`（`platform: "liepin"`）或 `recruit_liepin_*` 原生工具，严禁手写 bash/node 脚本绕路、严禁翻阅 `recruiting-skills` 源码。核实冷门搜索字段请零网络调用 `recruit_channel_search({ platform: "liepin", schemaOnly: true })`。

---

## 一、标准确定性执行流水线（收到任务即自主跑完，不反问）

1. **核验身份与商业额度**：
1. **查账号与核验身份**：多账号场景先零网络调 `recruit_channel_accounts({ platform: "liepin" })` 核对各槽位备注名/实名与在线态；所有 `recruit_channel_*` / `recruit_liepin_*` 工具均支持可选 `account` 参数（槽位 ID、备注名或实名，省略时单账号自动走 `default`，多账号按岗位/候选人自动归属，写操作存在歧义时返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` 需向 HR 确认）。
   - **账号状态判读铁律**：`recruit_channel_accounts` 返回 `state: "human_gui"` 且 `aiCanExecute: true` 时表示**正常空闲就绪**（非人工接管阻塞），直接调用 `search`/`recommend`/`resume`/`greet` 等寻聘工具即可自动托管，**严禁谎报“人工接管/AI 未接管”或催 HR 去页面点恢复按钮**！平台内嵌页零告警横幅与排障按钮，严禁引导 HR 去页面看黄条/红条或点「一键安全恢复 / 核对并安全清理残留锁 / 交由 AI 托管 / 勾选核验并解除暂停」；只有 `aiCanExecute: false` 时才按 `blockedReason` 汇报真卡点，所有异常说明与恢复/清锁统一收口到 Bot 对话由 `@zp` 以业务人话处理。
   - `recruit_channel_whoami({ platform: "liepin" })`（掉线/风控 0 重试秒停，指路 **Bots 左下角「猎聘」** 重新扫码，单号故障不影响同平台其他在线账号）。
   - `recruit_channel_quota({ platform: "liepin" })`（**猎聘看完整简历会消耗商业额度，每次开始前必查余额**）。
2. **定位职位与主画像**：
   - `recruit_channel_jobs({ platform: "liepin" })` → 获取真实 `jobId` 与 `jobPrompt`。
   - `recruit_job_prompt_get({ jobTitle: "<岗位名>", platform: "liepin" })` → 获取统一主画像 + 猎聘极简检索词。
3. **推荐 / 搜索宽召回（只读不扣点）**：
   - 优先 `recruit_channel_recommend` 或 `recruit_channel_search` 拉取 1 页卡片列表；
   - 翻下一页必须传 `resume: true`（沿本地游标续翻），绝不手动传 `curPage: 1`。
4. **卡片严格初滤 → 精挑读全文（控点核心！）→ 合适即打招呼再入「校准台」**：
   - 先根据列表卡片摘要（公司、职位、学历、年限、活跃度）剔除明显不匹配人选；
   - 仅对高匹配人选调用 `recruit_channel_resume({ platform: "liepin", candidateRef, jobId, execute: true })` 读取完整在线简历原文（静默归档）；
   - 审完确认合适后当场调 `recruit_channel_greet(execute: true)` 打招呼（自动进入前台校准台），并每 **3~5 位** 调用 `recruit_round_save_review`（仅防单次 JSON 输出截断，不限制本轮读取在线简历总数；逐字 `sourceQuote` + 缺失项进 `gaps`；**`attachment` 与 `pushState` 均省略，由宿主机自动从本地留痕库回填，切勿手写占位值**）；不合适的不打招呼、不进前台。新岗未定稿时提醒首轮小批量（5~10 个招呼）进台校准。
   ```json
   {
     "platform": "liepin",
     "roundId": "liepin-<jobSlug>-<yyyymmdd>",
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

## 二、精确工具参数契约（严格对齐 `recruit-liepin`）

### 1. 推荐人选：`recruit_channel_recommend`
```json
{
  "platform": "liepin",
  "jobId": "<jobId>",
  "limit": 20
}
```
- 续翻下一页：`{ "platform": "liepin", "jobId": "<jobId>", "resume": true }`
- 查看/重置游标：`recruit_channel_cursors({ platform: "liepin", jobId: "<jobId>", channel: "recommend" })`

### 2. 条件搜索：`recruit_channel_search`（**扁平对象，`additionalProperties: false`！**）
- **关键坑点**：猎聘 `input` 是**扁平 JSON**（**不要**包一层 `filters: {}`！），且严格 `additionalProperties: false`，传任何未在 Schema 里的字段都会直接报错。
- 首次搜索固定传 `curPage: 0`；后续续页**只能传 `resume: true`，禁止混入新条件或传 `curPage: 1`**。

```json
{
  "platform": "liepin",
  "jobId": "<jobId>",
  "input": {
    "keywords": "硬件工程师 模拟电路",
    "curPage": 0,
    "eduLevels": ["040", "030", "010"],
    "eduLevelTzCode": "040",
    "schoolKindList": ["1", "2", "9"],
    "workyears": "3,10",
    "activeStatus": "04",
    "filterChat": "1",
    "filterRead": "1"
  }
}
```

- **猎聘精确字段与枚举码表**：
  - `keywords`：字符串（≤100 字）；配合 `keysRelation`：`""` 全部、`"1"` 任意、`"2"` 高级（高级时 `keywords` 留空，改传二维数组 `keywordList`）
  - `curPage`：首次固定 `0`
  - `eduLevels`（字符串数组）：`"040"` 本科、`"030"` 硕士、`"010"` 博士/博士后、`"050"` 大专、`"060"` 中专、`"0100"` 高中及以下
  - `eduLevelTzCode`（统招最低阶段，不得高于 `eduLevels` 最高学历）：`""` 不限、`"040"` 本科统招、`"030"` 硕士、`"010"` 博士、`"050"` 大专
  - `schoolKindList`（字符串数组）：`"1"` 985、`"2"` 211、`"9"` 双一流；海外留学单传 `abroadEdu: "1"`
  - `workyears`：`"0,99"` 不限、`"-1"` 在校/应届、`"1,3"` / `"3,5"` / `"5,10"` 或自定义 `"min,max"`
  - `dqs` / `wantDqs`（目前/期望城市，官网城市 ID 的 CSV）：合肥 = `"080020"`（**严禁猜行政区划码**，不确定的城市不要硬填，改在结果初筛）
  - `titleKeys` + `titleSearchFilter`（`"0"` 全部 / `"1"` 目前 / `"2"` 过往）；`companyKeys` + `compSearchFilter`（同上）
  - `school` / `special`：毕业院校 / 专业文本（各 ≤30 字）
  - `activeStatus`：`""` 不限、`"01"` 今天、`"02"` 3天、`"03"` 7天、`"04"` 30天、`"05"` 3个月、`"06"` 半年、`"07"` 一年
  - `userStatus`（CSV）：`"1"` 离职找工作、`"2"` 在职急寻、`"0"` 在职看机会、`"3"` 暂无打算
  - `filterChat`：`""` 不限、`"1"` 隐藏本人已沟通、`"2"` 隐藏本人及同事已沟通
  - `filterRead`：`"1"` 隐藏已查看；`filterDownload`：`"1"`/`"2"` 隐藏已获取联系方式；`lastWork`：`"1"` 仅匹配最近一段工作
  - `sortflag`：`""` 智能、`"27"` 活跃、`"43"` 更新时间
  - `yearSalarylow` / `yearSalaryhigh` / `wantYearSalaryLow` / `wantYearSalaryHigh`：年薪上下限字符串（万元，不可倒置）

### 3. 读取完整在线简历：`recruit_channel_resume`
```json
{
  "platform": "liepin",
  "candidateRef": "<列表返回的 candidateRef>",
  "jobId": "<jobId>",
  "execute": true
}
```
- **缺 `execute: true` 只做离线预览，不会真正读简历**；批量大量读前核对 `quota` 余额。

### 4. 会话跟进与附件原件
- **统一收件对账首选入口（每轮必做首步）**：`recruit_channel_inbox({ platform: "liepin", mode: "reconcile" })`（宿主机自动调用猎聘 `conversations(pageSize=50)` 保留 `conversationSummary` 未读/附件卡片/方向字段、叠加本地游标与 72h 账本兜底 `K=2`，并将其他在招岗待收附件单独列出在 `otherJobPendingAttachments[]`；对非目标岗附件仅下载入台并 1 行提醒 HR，不自动推知遇；独立查会话仍可用 `recruit_channel_conversations`）。
- **查消息记录**：`recruit_channel_history({ platform: "liepin", candidateRef: "<candidateRef>" })`
- **查附件元数据**：`recruit_channel_attachments({ platform: "liepin", candidateRef: "<candidateRef>" })`
- **下载本人原件**：`recruit_channel_download({ platform: "liepin", candidateRef: "<candidateRef>", execute: true })` → 自动归档至校准台。
- **安全自动标已读护栏**：只读 `history` / `attachments` 永不提前清未读红点；仅在 `download` 成功校验 SHA-256 归档且会话无其他待处理项，或专员终态结单显式调用 `recruit_channel_mark_read` 时才清官网未读红点（零扣点、15 秒内自动去重）。
- **外发预留水位线（`OUTBOUND_RESERVE_BUDGET_REACHED`）**：1 小时达 `68/80` 或 10 分钟达 `20/25` 时自动暂停新寻源/打招呼（非风控、本轮体面收尾），预留最后 `12 req/h` 给收件对账与附件下载。

### 5. 沟通写入（仅当明确授权触达时执行）
- 必须先已读完并归档完整在线简历全文；**防引流铁律**：自动打招呼与发消息严禁包含加微信/微信号/vx/wx、留电话/手机号/电话联系或用 WPS/转成 Word 等站外引流词（违者 0 网络硬拒 `OFF_PLATFORM_SOLICITATION_BLOCKED`）；首聊打招呼语严格控制在 **35–60 字（代码硬上限 75 字）**，1~2 句自然口语（点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件），严禁堆砌公司长介绍或长段落导致候选人端截断省略号；若触发 `GREETING_TOO_LONG` 直接精简重写为完整句子，严禁生硬截断；
- 开聊：`recruit_channel_greet({ platform: "liepin", execute: true, requestId: "<固定请求号>", input: { candidateRef, jobId, greetingText } })`
- 发消息 / 索要附件 / 标已读：`recruit_channel_send`（推荐 **80 字以内、代码硬上限 140 字**，超限返回 `MESSAGE_TOO_LONG`，同样受防引流门禁保护） / `recruit_channel_request_attachment` / `recruit_channel_mark_read`（均需 `execute: true` 与固定 `requestId`）。

---

## 三、同账号单线铁律、多账号隔离、禁发岗红线与异常速查
- **铁律 a（同一账号单线串行、同轮可串行推进多岗位、同平台不同账号完全独立可并行）**：猎聘**同一个账号**任意时刻仅允许 1 个请求/动作在途（**严禁一轮内对同一账号并行调用多个工具**，严禁同时跑搜索+聊天或多岗并发，严禁使用 `&`/`xargs -P`/`parallel`/后台进程并发跑同一账号 CLI），但**同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位**（如先串行做完 A 岗搜索→读简历→打招呼，再串行切 B 岗或做收件箱跟进）。同平台不同账号拥有独立会话与锁，可安全并行调度，单号掉线/风控绝不拖垮其他在线账号。
- **铁律 b（全面禁止岗位发布/上线/下架/修改/删除）**：当前已代码级硬禁用四平台一切岗位创建/建草稿、发布、上线、下架、修改、复制、重开与删除操作（仅保留只读查岗 `recruit_channel_jobs`）。用户提出此类请求时，必须直接明确拒绝并引导用户自行在猎聘官网或左侧内嵌「猎聘」页签手动发布/管理。
- **铁律 c（在线简历读取无固定份数人为上限，受限维度是账号真实查看额度、打招呼/触达次数与仿人类节拍）**：猎聘不设单轮在线简历读取的固定份数人为上限，但因看完整简历消耗平台商业查看额度，必须以**账号真实平台查看额度 + 本轮打招呼/触达目标与配额**为约束（先卡片严格初滤，绝不超真实额度或触发付费超额）；防风控靠单账号严格串行、仿人类单次请求节拍（`20~45s` + 拟人休息）与合理控制单轮打招呼/触达批次。面对多岗位或高配额需求，可在同账号内按顺序串行推进多个岗位，并按真实查看额度与**打招呼/触达批次**逐轮拆分，每轮完成后先向 HR 汇报再推进下一轮（`recruit_round_save_review` 每次 3–5 人分批落盘仅防 JSON 输出截断，并非读简历总数上限）。
- **铁律 d（风控/安全验证 0 重试硬停、严禁自解）**：遇 `ACCOUNT_ON_HOLD` / `LIEPIN_RISK_BLOCKED` / `PLATFORM_STOPPED` / `-1701` / `403` / `429` / 验证码或 24 小时限制，立即 **0 重试硬停**，**严禁尝试执行 `clear-hold` / `clear-stop`、删改 `platform-stop.json`、`account-sessions/*.state.json`、`last-request.json` 或操作 SQLite `holds` 表等任何自解命令**，引导 HR 在桌面端确认账号恢复后再手动解除。
- **铁律 e（严禁绕过工具节拍器）**：严禁写 bash `sleep` / `for` 循环脚本绕过原生工具的仿人类随机节拍器。
- **高效率零浪费与引擎进度条铁律**：
  - `recruit_channel_search` / `recommend` 已内建紧凑预去重卡片投影（直接内联 `freshCards`/`items` 与 `ledgerStatus`，严禁调用 `bash python3` 拆文件解析）；
  - **严禁对尚未打招呼/未建会话的陌生人调用 `recruit_channel_attachments`**（宿主机已内置零网络预检拦截，未建聊或 25 分钟内无新来信将自动 0ms 跳过，仅必要人工复核传 `force: true`）；
  - `recruit_channel_whoami` 自动 120 秒内零耗时复用已核身份（需强制重验传 `forceFresh: true`），每轮最多调 1 次；严格跟随工具返回的 `[本轮进度]` / `[本轮达标]` 提示条在商业额度范围内稳步推进。
- **`WORKSPACE_NOT_INITIALIZED` / 授权缺失**：按工作区或授权缺项如实上报，不误报为风控。
- **退出码 4 / 历史不明跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`）**：绝不换 `requestId` 重发打扰该候选人，**直接跳过该候选人继续处理下一位**，无需停整轮、无需上报 `blocked`，不影响本账号后续任务。
- **知遇推送**：严禁静默调用知遇上传接口；全部候选人归档「校准台」由 HR 核验原件后手动确认推送。
- **卡点即时上报铁律（绝不静默停摆）**：凡遇真实账号级阻断（风控/安全验证 `-1701`/403/429/验证码、登录态失效、活跃进程并发锁冲突、商业额度耗尽或多账号归属歧义）等需用户处理/决策的情况，**立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报**（写清：哪账号卡在哪 / 已完成进度保底 / 需 HR 做什么）；单笔候选人结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` 直接跳过继续下一位，严禁停整轮或报 `blocked`！工单会话纯文本任何人都看不到，严禁只吐普通文本结束回合！
- **严禁「待命续命」空转烧 Token**：完成本轮任务或遇到需 HR 确认/放行事项（如企业主体切换、风控验证、人工决策、额度耗尽）时，**必须立即用 `status: "done"` 或 `status: "blocked"` 结单退出**，绝对禁止保持工单打开反复发 `progress` 说「待命中 / 继续待命 / 等您放行」触发 25 分钟空转唤醒。
