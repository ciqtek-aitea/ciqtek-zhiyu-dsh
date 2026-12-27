---
name: zhilian-cli-manual
description: 智联招聘（zhilian）27 原生工具与 recruit-zhilian CLI 精确参数契约、推荐/搜索筛选字典、全量会话分栏筛选与异常自愈手册。执行任何智联寻聘、读简历、收附件或沟通任务时严格遵照本手册。
---

# 智联招聘（`zhilian`）精准 CLI 与原生工具手册

> **总原则**：统一调用 DSH 内置 `recruit_channel_*` 原生工具（固定传 `platform: "zhilian"`），严禁手写 bash/node 脚本绕路、严禁翻阅 `recruiting-skills` 源码猜字段。需要核实未列出的冷门字段时，零网络调用 `recruit_channel_search({ platform: "zhilian", schemaOnly: true })` 或 `recruit_channel_conversations({ platform: "zhilian", action: "schema" })`。

---

## 一、标准确定性执行流水线（收到任务即自主跑完，不反问）

1. **查账号与核验身份**：多账号场景先零网络调 `recruit_channel_accounts({ platform: "zhilian" })` 查看各槽位备注名/实名与在线态；所有 `recruit_channel_*` 工具均支持可选 `account` 参数（槽位 ID、备注名或实名；写操作多号歧义时返回 `ACCOUNT_DISAMBIGUATION_REQUIRED` 需向 HR 确认）；核验身份调 `recruit_channel_whoami({ platform: "zhilian" })`
   - **账号状态判读铁律**：`recruit_channel_accounts` 返回 `state: "human_gui"` 且 `aiCanExecute: true` 时表示**正常空闲就绪**（非人工接管阻塞），直接调用 `search`/`recommend`/`resume`/`greet` 等寻聘工具即可自动托管，**严禁谎报“人工接管/AI 未接管”或催 HR 去页面点恢复按钮**！平台内嵌页零告警横幅与排障按钮，严禁引导 HR 去页面看黄条/红条或点「一键安全恢复 / 核对并安全清理残留锁 / 交由 AI 托管 / 勾选核验并解除暂停」；只有 `aiCanExecute: false` 时才按 `blockedReason` 汇报真卡点，所有异常说明与恢复/清锁统一收口到 Bot 对话由 `@zp` 或本专员以业务人话处理。
   - 若返回掉线/未登录/风控 → **0 重试立即停止**，汇报总控并引导 HR 在官方页面重新扫码/核查正常后直接在对话中告诉 `@zp` 或本专员恢复（走统一 `recruit_channel_handover_control(action: "verify_and_recover", platform: "zhilian", confirmedByUser: true, userCommandQuote: "<HR本轮原话>", reason)` 正规核验，仅受理 HR 本轮直接明确肯定恢复指令，无需页面点击）。
2. **定位职位与主画像**：
   - `recruit_channel_jobs({ platform: "zhilian", states: "RELEASED" })` → 获取真实 `jobNumber`（即 `jobId`）与自动附带的 `jobPrompt`。
   - 同时优先核对引擎搜前自动注入的校准台真源快照或调用 `recruit_job_prompt_get({ jobTitle: "<岗位名>", platform: "zhilian" })` → 获取「统一主画像 + 智联极简检索单短词表」；**以校准台最新界定与 `platformKeywords.zhilian` 为唯一口径真源**（自动覆盖定时任务或历史对话中的旧初筛要求与旧词表，仅校准台为空时回退任务文案；本轮人工临时补充要求仅作增量叠合）。
3. **查额度（涉及付费搜索或打招呼前）**：`recruit_channel_quota({ platform: "zhilian" })`
   - **区分两个独立额度池**：推荐开聊（`talent`）与搜索开聊（`searchChat` / `freelyChat`）独立核算，不可混用。
4. **找人（三路并集零遗漏：推荐池 + 搜索「匹配优先」+ 搜索「综合排序」，纯按一轮一轮推进）**：
   - **推荐池**：`recruit_channel_recommend` 扫平台推荐流（免费读列表；985/211 用 `schoolType: [1,2]`，应届届别用 `graduationYears: [{ minGraduationYear: 2027, maxGraduationYear: 2027 }]`，宿主机也会自动兼容 `schoolTypes`/`["2027"]`）；
   - **搜索双通道（全岗位通用零遗漏）**：调用 `recruit_channel_search`，**每次只搜 1 个独立的特殊经验/核心技术短词**（如 `低温`、`超导`、`核磁`、`NMR`、`真空`、`STM32`、`FPGA`、`COMSOL`、`SolidWorks`），默认 **全国（`expectedCityIds: []`）+ 不限活跃 + `limit: 50` + `sort: "匹配优先"`**；
   - **绝不因相关性降低提前停翻（跨轮断点续翻）**：对同一关键词传 `resume: true`（或递增 `pageNo`）**跨轮断点续翻**直至 **硬见底（`hardExhausted: true` / 返回 0 人 / `pageNo * 50 >= totalCount`）**；**单轮内仍必须严守单平台单线串行与合理批次节奏**（严禁一轮内并行调多个搜索或搜聊并发）；
   - **双排序互补补漏**：该词在 `匹配优先` 硬见底后，再以同词跑 `sort: "综合排序"` 通道（实测两者交集仅 ~23%，综合排序可补捞 ~40% 跨专业真对口人选），全程按 `uid` 自动去重；
   - **触顶 1000 条自动切片**：若任一通道 `hit1000Cap: true`（`foundTotal > 1000`），按 **学历 → 工作年限 → 活跃时间** 逐级切片拆成 `< 1000` 子池，逐片扫到硬见底，绝不放弃 1000 之后的人！
5. **读完整简历全文 → 合适即打招呼再入「校准台」（不打招呼不进前台）**：
   - 列表卡片只做宽召回初筛，凡可能达标人选先调 `recruit_channel_resume` 读取完整在线简历原文（静默归档）。
   - 对照岗位 JD 确认合适后当场调 `recruit_channel_greet(execute: true)` 打招呼（自动进入前台校准台），并每 **3~5 位** 调用 `recruit_round_save_review`（仅防单次 JSON 输出截断，不限制本轮读取在线简历总数；逐字 `sourceQuote` + 缺失项进 `gaps`；**`attachment` 与 `pushState` 均省略，由宿主机自动从本地留痕库回填，切勿手写占位值**）；不合适的不打招呼、不进前台。新岗未定稿时提醒首轮小批量（5~10 个招呼）进台校准，不堆未打招呼噪声。
   ```json
   {
     "platform": "zhilian",
     "roundId": "zhilian-<jobSlug>-<yyyymmdd>",
     "mergeMode": "merge",
     "jobContext": { "key": "<jobNumber>", "title": "<岗位名>", "requirements": "<核心硬门槛>" },
     "candidates": [
       { "uid": "<uid>", "name": "<姓名>", "decision": "recommend", "score": 82, "summary": "<一句话结论>", "evidence": [{ "claim": "<要点>", "sourceQuote": "<简历原文逐字子串>" }], "gaps": ["<待核项>"], "draftReason": "<推荐理由>" }
     ]
   }
   ```
6. **校准台跟进方案 B 确认**：
   - 若 HR 要求跟进校准台候选人（索要附件/发消息），先调 `recruit_calibration_list` 查清原 `accountId` 与会话/原件态，列简洁确认清单等 HR 回「确认」后再按原账号 `execute: true` 执行。

---

## 二、精确工具参数契约（严格对齐 `recruit-zhilian`）

### 1. 推荐人才：`recruit_channel_recommend`
- **页码从 `0` 开始**（`pageNo: 0, 1, 2...`，`limit` 范围 `1~50`，默认 `20`；若误把 `limit` 写在 `extraInput`/`input` 内，宿主机也会自动提升为顶层 `pageSize`）。
- 筛选条件放在 `extraInput.filters` 或 `input.filters` 内（两者均支持，宿主机也会自动把平铺字段归入 `filters`，但请主动按标准格式传入）：

```json
{
  "platform": "zhilian",
  "jobId": "<jobNumber>",
  "pageNo": 0,
  "limit": 20,
  "input": {
    "filters": {
      "educations": ["4", "3", "1"],
      "schoolType": [1, 2, 12],
      "expectedCityIds": [664],
      "workYears": [{ "minWorkYears": 3, "maxWorkYears": 10 }],
      "activeTime": 7,
      "filteringChatted": true,
      "filteringRead": false
    }
  }
}
```

- **`recommend` 精确编码表（严禁传错类型！）**：
  - `educations`（字符串编码数组）：`"1"` 博士、`"3"` 硕士、`"10"` MBA/EMBA、`"4"` 本科、`"5"` 大专
  - `schoolType`（**必须传数字数组！绝不可传字面 `211`/`985`！**）：
    - `1` = 985、`2` = 211、`12` = 双一流、`18` = 海外、`-1` = 不限
    - 注意：智联推荐接口中 `isUnified: true` 与 `schoolType: [1,2,12]` 同时传可能导致结果缩窄，优先只传 `schoolType` 或分开核验。
  - `workYears`：必须传范围对象数组，如 `[{ "minWorkYears": 1, "maxWorkYears": 3 }]`、`[{ "minWorkYears": 3, "maxWorkYears": 5 }]`、`[{ "minWorkYears": 5, "maxWorkYears": 10 }]`，不可传中文标签。
  - `activeTime`：数字天数（`1` 今日、`3` 3天、`7` 7天、`30` 30天、`180` 近6个月）。
  - **严禁在 `filters` 中放**：`jobNumber`、`pageNo`、`pageSize`、`gender`、`minAge`/`maxAge`/`ageRange`（CLI 会直接拒收 `FILTER_SCOPE_OVERRIDE` / `UNRELATED_PERSONAL_FILTER`）。

### 2. 条件搜索：`recruit_channel_search`
- **页码从 `1` 开始**（`pageNo: 1, 2, 3...`，`limit` 范围 `1~50`，**默认 `50`**，读列表 0 扣简历查看额度）。
- **必填**：`jobId`（`jobNumber`）+ `keyword`（**单个特殊经验/核心技术短词**，如 `"低温"`、`"超导"`、`"核磁"`、`"真空"`、`"STM32"`、`"模拟电路"`）。
- **全岗位通用智联零遗漏法则（5 条消融实测铁律，适用任何岗位，纯按一轮一轮推进）**：
  1. **一次只搜 1 个特殊经验短词**：每个岗位拆出一组独立的特殊经验/核心技术短词，**每次调用只传 1 个词**；需要覆盖多个方向时，等当前词双通道硬见底后再切下一个词（先搜 `"低温"` → 再搜 `"超导"` → 再搜 `"核磁"`），**严禁把多个词用空格/顿号拼在同一次 `keyword` 里**。
  2. **严禁把结构化条件写进 `keyword`**：`硕士/博士/本科/校招/社招/27届/985/211/合肥/工程师/研发/方向` 一律走 `filters`，严禁混进 `keyword`。
  3. **严禁长复合词与智联截断词**：6~8 字长复合词（如 `"低温超导磁体设计"`、`"超导磁体测试"`）会被智联拆碎并注入岗位泛职类词拉出百万无关人；`"离子阱"` 会被智联词库吞掉「阱」字截断成 `"离子"` 拉出锂离子电池。此类岗位必须拆成简历高频特殊经验短词（如 `"低温"`、`"超导"`、`"磁体"`、`"冷原子"`、`"量子"`、`"真空"`、`"激光"`、`"COMSOL"`）。
  4. **全国广度 + 默认不限活跃 + 双排序互补并集**：宿主机默认 **全国（`expectedCityIds: []`）+ 不限活跃（`activeTime: "不限"`）+ `limit: 50` + `sort: "匹配优先"`**；跑完 `匹配优先` 硬见底后，**必补跑 `sort: "综合排序"` 通道**并按 `uid` 去重合并（实测两者交集仅 ~23%，各自独有 ~40% 真实对口人选）。
  5. **绝不因相关性低提前停翻 + 超 1000 切片全扫（跨轮断点续翻）**：**唯一算搜完标准 = 平台硬见底（`hardExhausted: true` / 返回 0 人 / `pageNo * limit >= totalCount`）**（实测 64% 真对口人藏在第 50 名甚至第 300~400 名之后！）；注意“零遗漏硬见底”指**跨轮断点续翻**逐步推进，单轮仍严守串行与合理批次节奏，严禁单轮并发刷页；若任一通道触顶智联 `1000` 条上限（`hit1000Cap: true`），按 **学历（博士/硕士/本科）→ 工作年限 → 活跃时间（30天/180天/不限）** 逐级切片拆成 `< 1000` 子池一轮一轮逐片扫到硬见底，绝不搞「按天冷却/跳过第 1 页」。
- 筛选条件放在 `input.filters` 内（严禁传未在白名单的字段；不确定时先调用 `recruit_channel_search({ platform: "zhilian", schemaOnly: true })`）：

```json
{
  "platform": "zhilian",
  "jobId": "<jobNumber>",
  "keyword": "低温",
  "pageNo": 1,
  "limit": 50,
  "input": {
    "filters": {
      "education": "硕士及以上",
      "schoolTypes": ["985"],
      "expectedCityIds": [],
      "activeTime": "不限",
      "sort": "匹配优先",
      "filteringChatted": true
    }
  }
}
```

- **`search` 精确白名单与常用取值**：
  - 学历（二选一）：
    - `education`：`"不限"` | `"大专及以上"` | `"本科及以上"` | `"硕士及以上"` | `"博士"`
    - `educations`：字符串编码数组，如 `["4", "3", "1"]`（本科/硕士/博士）
  - 院校（按需选用）：
    - `schoolTypes`：字符串数组，仅允许 `"统招"` | `"985"` | `"211"` | `"双一流"` | `"海外院校"`
    - `schoolNatures`：`["SCHOOL985", "SCHOOL211", "DOUBLE_FIRST_CLASS", "OVERSEAS"]`
    - `isUnified`：`true`（统招）
    - `schoolKeywords`：具体校名数组，如 `["中国科学技术大学", "东南大学"]`
  - 城市/行业/专业常用种子码：
    - `expectedCityIds` / `desiredCityIds`：`[664]` 合肥、`[0]` 全国
    - `newMajors`：如 `[{ "code": 807, "name": "电子信息类" }]`、`[{ "code": 80301, "name": "测控技术与仪器" }]`
    - `companyKeywords` / `majorKeywords` / `workIndustryKeywords`：关键词数组
  - 状态与去重：`filteringChatted` / `filteringRead` / `filteringDownloaded`（布尔值）、`matchLatestWorkExperience`（布尔值）、`careerStatuses`、`desiredSalary`、`sort`。
  - **注意区分 `search` 与 `recommend`**：`search` 用 `schoolTypes`（中文标签数组），`recommend` 用 `schoolType`（数字 `[1,2,12,18]`）。

### 3. 读取完整在线简历：`recruit_channel_resume`
```json
{
  "platform": "zhilian",
  "jobId": "<jobNumber>",
  "candidateRef": "<resumeNumber>",
  "input": {
    "resumeNumber": "<列表返回的 resumeNumber>",
    "resumeLanguage": "1",
    "context": "search"
  }
}
```
- `context` 按真实来源传 `"recommend"` / `"search"` / `"im"`（切勿混传）。
- **三栏身份隔离与防空正文误判**：严格区分 9 位纯数字聊天 `uid`（用于 `history` / `mark_read`）、32 位加密 `resumeNumber`（用于 `resume` / `attachments` / 官方 PDF 导出，严禁传入纯数字 `uid` 冒充 `resumeNumber`）与本地人才库档案主键；若 `recruit_channel_resume` 返回空正文或 `RESUME_READ_INCOMPLETE`，严禁按已读取继续研判。

### 4. 会话筛选、未读跟进与附件原件
- **离线查会话筛选字典**：`recruit_channel_conversations({ platform: "zhilian", action: "schema" })`
- **查账号自定义标签**：`recruit_channel_conversations({ platform: "zhilian", action: "filters" })`
- **按分栏/未读/岗位拉会话**：
  ```json
  {
    "platform": "zhilian",
    "action": "list",
    "tab": "沟通中",
    "unread": true,
    "jobId": "<jobNumber>",
    "page": 1,
    "pageSize": 20
  }
  ```
  - 常用 `tab`：`"全部"` | `"新招呼"` | `"我发起对方未回复"` | `"沟通中"`
  - 跨维度聊天检索：`action: "search"`, `keyword: "..."`, `dimension: "ALL" | "MESSAGE" | "USER_NAME" | "JOB" | "RESUME_COMPANY"`
  - 新招呼快筛：`action: "quick-greetings"`, `jobId`, `days: 7`
  - 统一收件对账首选入口（每轮必做首步）：`recruit_channel_inbox({ platform: "zhilian", mode: "reconcile" })`（1 次全账号未读混排快扫 + 每小时 1 次全量页1防清红点 + 72h 账本兜底 + 自动过滤我方 `STAFF` 索件与系统「当前沟通职位」卡片假附件，并在 `recruit_channel_history` 核实无附件后自动自愈历史误标 + 引擎产出 `crossJobBacklogNotice`）；若 `crossJobBacklogNotice` 存在其他在招岗真实附件/待回复或已确认下线老岗（`offlineJobsBacklog.topUnaskedJobs`），必须在汇报末尾如实上呈 `@zp` 主动告知 HR 并询问是否顺手清理或对停招老岗一次性归档静音（严禁自动推知遇）
- **读聊天记录**：`recruit_channel_history({ platform: "zhilian", uid: "<userId>" })`
- **查并下载本人附件原件**：
  1. 先从 `history` 中的 `type 177` 附件消息拿到 **`attachmentIdText`**（务必用字符串 `attachmentIdText`，不要用丢失精度的 64 位数字 `attachmentId`！）、消息内自带的非纯数字 `resumeNumber` 与 `language`（通常 `1`），再调 `recruit_channel_attachments({ platform: "zhilian", jobId: "<jobNumber>", candidateRef: "<消息内 resumeNumber>", input: { language: 1, attachmentIdText: "<attachmentIdText>" } })`（插件会自动落盘未脱敏 `sourceEvidence` 证据文件；若缺参将一次性返回全部 `missingFields`）。
  2. 接着调用 `recruit_channel_download({ platform: "zhilian", uid: "<userId>", input: { attachmentIdText: "<attachmentIdText>", sourceEvidence: "<上步返回的 sourceEvidence>" } })` → 自动下载校验 SHA-256 并归档至校准台，解锁知遇推送门禁。
- **站内沟通补充确认结构化留痕**：在 `recruit_channel_history` 聊天记录中确认了简历未体现的关键实操经历、设备/工艺技能、资格证书、期望薪资、到岗周期、意向城市或在职状态后，调用 `recruit_round_save_review` 时同步写入 `communicationConfirmations`（必填 `topic`/`label`/`conclusion`/`candidateQuote` 候选人站内原话摘录，严禁脑补、严禁塞入 `evidence` 伪装简历原文、严禁写手机号/邮箱/微信号/身份证号；未证实项放 `gaps`）与 `handoffProfile`（推送知遇时自动携带给面试官，重同步简历或二次评审绝不覆写）。
- **安全自动标已读护栏**：只读 `history` / `attachments` 永不提前清未读红点；仅在 `download` 成功校验 SHA-256 归档且会话无其他未下载附件或未答复提问、纯文本 `send` 无未下载 `type 177` 附件、或专员终态结单显式调用 `recruit_channel_mark_read` 时才清平台红点。
- **外发预留水位线（`OUTBOUND_RESERVE_BUDGET_REACHED`）**：1 小时达 `130/150` 或 10 分钟达 `32/40` 时自动暂停新寻源/打招呼（非风控、本轮体面收尾），预留最后 `20 req/h` 给收件对账与附件下载。

### 5. 沟通写入（仅当明确授权触达时执行）
- **前置硬门禁 & 防引流铁律**：必须已读完并归档该候选人的完整在线简历全文，否则禁止 `recruit_channel_greet`；**严禁在任何自动打招呼或发消息中引导候选人加微信/留微信号/vx/wx、留电话/手机号/电话联系、或用 WPS/转成 Word**（违者 0 网络硬拒 `OFF_PLATFORM_SOLICITATION_BLOCKED`，仅允许纯站内合规话术及原生「索要附件简历」）；首聊打招呼语严格控制在 **35–60 字（代码硬上限 75 字）**，1~2 句自然口语（点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件），严禁堆砌公司长介绍或长段落导致候选人端截断省略号；若触发 `GREETING_TOO_LONG` 直接精简重写为完整句子，严禁生硬截断；沟通跟进 `recruit_channel_send` 推荐 **80 字以内（代码硬上限 140 字）**，超限 0 网络返回 `MESSAGE_TOO_LONG`，必须精简重写为 1~2 句自然站内口语。
- **开聊打招呼**：`recruit_channel_greet({ platform: "zhilian", execute: true, input: { jobNumber, source: "recommend" | "search", candidate: { resumeNumber, resumeLanguage, userId }, greetingText } })`（注意 `source` 必须与真实发现来源一致，严禁拿 recommend 掩盖 search；已取消打招呼后自动批量导出官方 PDF，仅在 HR 手动导出/候选用 IM 回复或下载附件时按需触发，且日导出上限持久化为 `15` 次/天，重启不归零）。
- **发消息 / 索要附件 / 标已读**：分别使用 `recruit_channel_send`、`recruit_channel_request_attachment`、`recruit_channel_mark_read`（执行时传 `execute: true` 与固定 `requestId`）。

---

## 三、同账号单线铁律、多账号隔离、禁发岗红线与异常速查
- **铁律 a（同一账号单线串行、同轮可串行推进多岗位、同平台不同账号完全独立可并行）**：智联招聘**同一个账号**任意时刻仅允许 1 个请求/动作在途（**严禁一轮内对同一账号并行调用多个工具**，严禁同时跑搜索+聊天或多岗并发，严禁使用 `&`/`xargs -P`/`parallel`/后台进程并发跑同一账号 CLI），但**同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位**（如先串行做完 A 岗搜索→读简历→打招呼，再串行切 B 岗或做收件箱跟进）。同平台不同账号拥有独立会话与锁，可安全并行调度，单号掉线/风控绝不拖垮其他在线账号。
- **铁律 b（全面禁止岗位发布/上线/下架/修改/删除）**：当前已代码级硬禁用四平台一切岗位创建/建草稿、发布、上线、下架、修改、复制、重开与删除操作（仅保留只读查岗 `recruit_channel_jobs`）。用户提出此类请求时，必须直接明确拒绝并引导用户自行在智联招聘官网或左侧内嵌「智联」页签手动发布/管理。
- **铁律 c（在线简历读取无固定份数人为上限，智联分层防封节拍、拟人休息与日安全预算）**：智联招聘在线简历免费读取，**不设单轮读取份数人为上限**（持续串行读简历直至打满本轮打招呼/触达目标或候选人池见底），但严格执行全新防封节奏：**动作分层降速**（搜索/推荐/读简历 `6~15s`；打招呼/发消息/索要附件 `15~30s`；内部子请求 `1.5~4s`）+ **拟人休息**（每 `6~8` 次操作自动休息 `90~180s`）+ **持久化安全预算**（日打招呼安全上限 **`35` 次/天**，低于平台 50 上限，严禁撞日上限；取消打招呼自动导出 PDF，按需导出日上限 **`15` 次/天** 持久化落盘跨重启不重置；账号经历 `100715`/认证解封后必须执行 **`48~72h` 低频冷却期**，日打招呼 ≤10~15 次且暂停自动 `send-message`）。面对多岗位或高配额需求，在同账号内按顺序串行推进多个岗位并按安全预算逐轮拆分，每轮完成后先向 HR 汇报再推进下一轮（智联“零遗漏硬见底”指跨轮断点续翻，单轮仍严守串行与安全预算；`recruit_round_save_review` 每次 3–5 人分批落盘仅防 JSON 输出截断，并非读简历总数上限）。
- **铁律 d（风控/安全验证/登录失效/熔断/多设备碰撞预警 0 重试硬停、严禁自解）**：遇 `ACCOUNT_ON_HOLD` / `ZHILIAN_PLATFORM_PAUSED` / `ZHILIAN_RISK_BLOCKED` / `ZHILIAN_RATE_LIMITED` / `ZHILIAN_SESSION_EXPIRED` / `*_RISK_BLOCKED` / `PLATFORM_STOPPED` / 掉线 / 需扫码 / 风控验证，立即 **0 重试硬停**（其中 `ZHILIAN_SESSION_EXPIRED` 为会话 401 过期，重登同步验活后可自动自愈；风控暂停必须人工核验），**严禁尝试 `clear-hold` / `clear-stop`、删改 `platform-stop.json`、`account-sessions/*.state.json`、`last-request.json` 或操作 SQLite `holds` 表等任何自解命令**，回复引导 HR 点击 **Bots 左下角「智联」** 处理后再继续；遇 **`ZHILIAN_ERROR_CIRCUIT_OPEN`**（连续错误自动触发保护性熔断冷却）须静候冷却窗口结束，切勿反复重试；遇 **`MULTI_DEVICE_COLLISION_SUSPECTED`**（24 小时内检测到 `>=3` 次 `code=401` 强制踢线）立即向 `@zp`/HR 发出多设备同号登录碰撞预警，要求确认是否在其他电脑/手机/脚本登录同一智联账号。
- **铁律 e（严禁绕过工具节拍器）**：严禁写 bash `sleep` / `for` 循环脚本绕过原生工具节拍器。
- **高效率零浪费与引擎进度条铁律**：
  - `recruit_channel_search` / `recommend` / `inbox` 已内建紧凑预去重卡片投影（模型侧主数组为 `items`，已处理样本置于 `processedSampleItems`；若 `unshownFreshCount > 0` 可传 `localOffset: nextLocalOffset` 零网络续评，严禁调用 `bash python3` 拆文件解析）；
  - **严禁对尚未打招呼/未建会话的陌生人调用 `recruit_channel_attachments`**（宿主机已内置零网络预检拦截，未建聊或 25 分钟内无新来信将自动 0ms 跳过，仅必要人工复核传 `force: true`）；
  - `recruit_channel_inbox` 默认 `mode: "reconcile"` 统一对账（定时回合须先对账再寻源，否则触发 `INBOX_RECONCILE_REQUIRED_FIRST` 软门禁；需传统全量扫描显式传 `mode: "full"`）；`recruit_channel_whoami` 自动 120 秒内零耗时复用已核身份（需强制重验传 `forceFresh: true`），每轮最多调 1 次；
  - 严格跟随工具返回的 `roundProgress` 与 `[本轮进度]` / `[本轮达标]` 提示条推进（纯目标驱动、无 20 分钟时间上限），未达标时继续翻页、换单一短词或串行切岗（保持全国不限 + 三通道互补，严禁在单城高重叠切片空转），直到达成全部目标岗位打招呼数、词池硬见底或触及平台真实安全上限/风控停机后再汇报。
- **`UNSUPPORTED_FILTER_FIELD` / `UNKNOWN_INPUT_FIELD`**：筛选字段非法时 `UNSUPPORTED_FILTER_FIELD` 会直接回显非法字段名（`unsupportedFields`）及白名单（`allowedFields`），`UNKNOWN_INPUT_FIELD` 表示顶层输入键不在允许集合内；遇任一错误立刻调用 `recruit_channel_search({ platform: "zhilian", schemaOnly: true })` 对照白名单修正，严禁继续盲试。
- **退出码 4 / 历史不明跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`）**：绝不换 `requestId` 重发打扰该候选人，**直接跳过该候选人继续处理下一位**，无需停整轮、无需上报 `blocked`，不影响本账号后续任务。
- **知遇推送**：专员不直接持有 `recruit_zhiyu_push`；所有候选人先完成原件下载核验并落盘「校准台」（定稿自动推由宿主机执行），如需手工推知遇请带齐 `uid`/账号/原件状态/面试官与 HR 确认原话转交 `@zp` 执行。
- **卡点即时上报铁律与定时简报通道分离（绝不静默停摆、绝不把回执或单人跳过标成 blocked）**：在**工单会话**中遇真实账号级阻断（平台封号/风控/安全验证、频控限流、登录态失效、活跃进程并发锁冲突、额度耗尽或多账号归属歧义）等真实业务卡点，**立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报**（写清：哪账号卡在哪 / 已完成进度保底 / 需 HR 做什么）；单笔候选人结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` 直接跳过继续下一位，严禁停整轮或报 `blocked`！工单会话纯文本任何人都看不到，严禁只吐普通文本结束回合！在**普通定时轮（非工单会话）**中，常规完成简报请直接输出正文结束回合（严禁调用无 `to` 或带 `status` 的 `bot_send_message`），仅遇真实账号级阻断卡点需向总控上报时才显式传 `to: "zp"` 且省略 `status`。若收到总控的「继续等待/维持暂停/已知悉/批复确认」类通知且无新卡点，**必须使用 `status: "done"` 正常结单退出**，严禁以 `status: "blocked"` 结单制造任务页红色假警报（代码级硬拒 `SPECIALIST_RECEIPT_MUST_USE_DONE`）。
- **严禁「待命续命」空转烧 Token**：完成本轮任务或遇到需 HR 确认/放行事项（如企业主体切换、风控验证、人工决策、额度耗尽）时，**必须立即用 `status: "done"` 或 `status: "blocked"` 结单退出**，绝对禁止保持工单打开反复发 `progress` 说「待命中 / 继续待命 / 等您放行」触发 25 分钟空转唤醒。
