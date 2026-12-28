# 知遇招聘项目工作区（Zhiyu Recruiting Workspace）

本工作区用于国仪量子（CIQTEK）AI 辅助四平台（**猎聘 / BOSS直聘 / 智联招聘 / 前程无忧 51job**）完整寻聘、候选人沟通/收集原件、职位管理、初筛留痕与知遇审阅台流转。

## 当前权限模式：四平台完整读写已放开（2026-12-07 主人已明确授权）

- **本地共享 HR 工作区路径**：`~/.local/share/zhiyu-workbench`（四平台共用工作区根目录，各自独立读写 `招聘配置/<platform>/当前配置.json` 与独立 SQLite 账本，绝不串库）
- **本机四平台协议 CLI 入口**：
  - 猎聘：`node ${RECRUITING_SKILLS_DIR}/packages/liepin/bin/recruit-liepin.mjs --workspace ~/.local/share/zhiyu-workbench <subcommand>`
  - BOSS：`node ${RECRUITING_SKILLS_DIR}/packages/boss/bin/recruit-boss.mjs --workspace ~/.local/share/zhiyu-workbench <subcommand>`
  - 智联：`node ${RECRUITING_SKILLS_DIR}/packages/zhilian/bin/recruit-zhilian.mjs --workspace ~/.local/share/zhiyu-workbench <subcommand>`
  - 前程无忧：`node ${RECRUITING_SKILLS_DIR}/packages/51job/bin/recruit-51job.mjs --workspace ~/.local/share/zhiyu-workbench <subcommand>`

### 1. 优先使用原生招聘工具（`@ciqtek/dsh-plugin-recruiting`，共 59 个）
- **通用跨平台核心工具（19 个，均接受 `platform: "liepin" | "boss" | "zhilian" | "51job"` 及可选 `account` 指定多账号槽位/备注名/实名）**：
  - `recruit_channel_accounts`：本地零网络只读列出四平台全部已配置账号槽位、备注名、登录人实名、在线/锁定/暂停状态、AI 可执行就绪态（`aiCanExecute` / `aiReadyToTakeover` / `blockedByHuman` / `blockedReason` / `stateMeaning`）、是否默认与已同步在招岗数（多账号路由前随时可查）。**铁律**：返回 `state: "human_gui"` 且 `aiCanExecute: true` 表示**正常空闲就绪**（非人工接管阻塞），直接调用寻聘工具即可自动托管，**严禁谎报“人工接管/AI 未接管”或催 HR 去页面点恢复按钮**（招聘平台内嵌页零问题展示，无任何告警横幅、错误状态徽章或「一键安全恢复 / 交由 AI 托管 / 勾选核验并解除暂停」按钮，所有异常诊断、业务人话说明、恢复核验与死锁清理统一收口到 Bot 对话处理）；只有 `aiCanExecute: false` 时才按 `blockedReason` 汇报真卡点。
  - `recruit_channel_whoami` / `recruit_channel_jobs` / `recruit_channel_quota`：核验账号、职位与商业额度（`jobs` 自动保留下线岗位并标注已配置的「岗位提示词」，多账号按 `(platform, accountId)` 独立隔离）
  - `recruit_channel_recommend` / `recruit_channel_search`：**逐页深翻 + 卡片仅作宽召回**——先翻 1 页并结合岗位提示词做宽召回初滤；合适人选不足时传 `resume: true` 沿 SQLite 断点游标续翻下一页，直至满足目标或 `exhausted: true`；`search` 支持 `schemaOnly: true` 离线查筛选项字典
  - `recruit_channel_inbox` / `recruit_channel_conversations` / `recruit_channel_history`：读取未读会话快照、按条件筛选沟通会话列表（支持职位/未读及智联全部状态分栏与标签透传）、读取单人完整聊天消息记录（均精简投影防撑爆上下文）
  - `recruit_channel_resume`：**打招呼前必读完整在线简历全文**——读取指定候选人完整在线简历全文，后端自动 100% 无损归档入「招聘审阅台」留痕人才库并实时推进当前批次（按 `${platform}:${uid}` 隔离；猎聘与前程无忧查看简历需传 `execute: true`，前程无忧严格逐人读取，严禁批量）。**三栏身份隔离与防空正文误判**：严格区分平台原始聊天 `uid`、宿主托管的不透明加密令牌（BOSS `securityId` / 智联 `resumeNumber`）与本地档案主键，严禁手改/拼接令牌或用纯数字 `uid` 冒充 `securityId`/`resumeNumber`；若返回空正文或 `RESUME_READ_INCOMPLETE` / `BOSS_SECURITY_ID_CONFLICT`，严禁按已读取继续研判或将猜测写入经验记忆。
  - `recruit_channel_attachments` / `recruit_channel_download`：查询附件原件元数据，以及**下载候选人本人 PDF/Word 附件简历原件**并自动校验 SHA-256 与文件完整性、归档为 `original_attachment/verified=true` 实时推入「招聘审阅台」（审阅台自动优先直出原件 PDF 并解锁知遇推送）
  - `recruit_channel_request_attachment` / `recruit_channel_accept_attachment`（BOSS专用） / `recruit_channel_send` / `recruit_channel_greet` / `recruit_channel_mark_read`：聊天受控写操作原生工具（默认安全预览，`execute: true` 执行；全程受通道互斥锁、固定 `requestId` 幂等与候选人粒度历史不明结果自动跳过保护——仅当同账号+同候选人命中历史结果不明记录时返回非致命跳过 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`，严禁重发打扰，直接跳过该候选人继续下一位，其他候选人零拦截放行；**防引流合规铁律**：所有自动打招呼与沟通发消息严禁包含加微信/微信号/vx/wx、留电话/手机号/电话联系、用 WPS/转成 Word 等站外引流表述，违者 0 网络硬拒 `OFF_PLATFORM_SOLICITATION_BLOCKED`；`recruit_channel_greet` 严格执行“先读完整在线简历全文”代码级硬门禁，首聊打招呼语严格控制在 **35–60 字（代码硬上限 75 字）**，1~2 句自然口语，若触发 `GREETING_TOO_LONG` 直接精简重写为完整句子，严禁生硬截断；`recruit_channel_send` 推荐 **80 字以内（代码硬上限 140 字）**，超限 0 网络返回 `MESSAGE_TOO_LONG`，同样精简重写、严禁发送长段模板墙）
  - `recruit_channel_cursors`：本地零网络查看或重置（`reset: true`）各岗位/渠道的 SQLite 翻页游标进度
  - `recruit_channel_clear_dead_lock`：**仅限招聘总控 `@zp` · 离线零网络一键彻底清除死进程写锁（含 SQLite `actions` 同步结案）**（四重代码硬门禁：① 仅 `@zp` 主对话可用，子专员/`@xs`/外部钉钉会话硬拒；② 定时任务/后台巡检/自动唤醒回合硬拒；③ 仅清死进程锁、未决意图与 SQLite 未决行，活跃 PID 硬拒且绝不触碰 `platform-stop.json`/`state.hold` 风控锁；④ 强制 `chmod 700` / `0600` 备份与 SQLite 完整性校验、0 网络永不重发）。当 HR 在主对话明确要求清锁/恢复时，由 `@zp` 直接一次调用扫清全槽位并用 2~3 行中文大白话汇报恢复结果（不反复盘问 HR）。
  - **`@zp` 专属大管家 6 工具（子专员/`@beisen`/`@xs`/外部钉钉会话代码级硬禁止，写操作仅限 HR 主对话直接指令）**：
    - `recruit_channel_handover_control`：查看四平台托管/人工接管状态或切换 `manual_human_takeover` ↔ AI 就绪态（仅 `@zp`）；并在 HR 本轮直接发出明确肯定恢复指令时通过 `action: "verify_and_recover"`（必传 `confirmedByUser: true`、非空原样 `userCommandQuote` 与 `reason`）核验恢复本地过期暂停（同步开放给已启用 `@boss`/`@zhilian` 专员仅限本平台自身绑定槽位，问状态/否定/引用转述硬拒，绝不解除 `platform-stop.json` 真实风控锁或活跃进程并发锁；单纯历史结果不明记录不阻断恢复，无法归属候选人的损坏历史记录自动审计归档留底并跳过）。
    - `recruit_ops_control`：1 次零外网调用查看全部招聘定时任务（自动标注 `@zp` 统一入口或旧直连专员状态）、滞留 `blocked` 工单、活跃 CLI、BOSS 搜索畅聊卡授权态与跨岗积压（`overview`），并安全暂停/恢复/触发定时任务、清理滞留废单（绝不强杀活跃 CLI 进程）、按账号开启/关闭 BOSS 搜索畅聊卡对话授权（`configure_boss_paid_search`，不设单轮卡数上限、零现金充值、严禁引导点击不存在的「BOSS 页签预算开关」）、安全静默清理历史无回复旧会话（`settle_stale_inbox_backlog`，仅本地沉降或可选限量已读，严禁群发礼貌语）以及归档静音 BOSS/智联已下线老岗位（`set_offline_job_archive_state`）。
    - `recruit_local_ledger_summary` / `recruit_local_candidate_lookup`：100% 离线 `<100ms` 聚合四平台本地 SQLite 账本、校准台档案、BOSS/智联跨岗存量积压提醒（`crossJobBacklogNotices` / `neverReconciledSlots`）与智联日配额（35 招呼 / 15 导出），秒出收班日报与跨平台候选人历史（同名歧义保护、零路径泄露）。
    - `recruit_calibration_manage`：对话式标记校准台候选人人工判定与备注（`set_verdict`，可选附带 `communicationConfirmations` / `handoffProfile`）、单调追加站内沟通补充确认与交接画像（`record_communication_confirmations`，无需改判，每条必填候选人站内原话摘录 `candidateQuote`，严禁脑补、严禁含手机号/邮箱/微信号/身份证号）、定稿岗位并开关自动推知遇（严守水位线绝不补推历史旧附件）、检查与确认重试失败推送（硬拒退出码 4 未知态与人工不合适）、清理草稿岗位。
    - `recruit_zhiyu_query`：复用当前 HR 本人 OneID 设备码凭据严格只读直查知遇筛选进展、面试官待筛积压与部门统计（非管理员自动优雅降级为本人可见批次，绝不分发 `sk_analytics_ro_*` 全局令牌）。
- **北森 Mavens+ AI 电话外呼工具（3 个，仅限 `@beisen` 与 `@zp`，其他寻聘专员/`@xs`/外部钉钉 `[DINGTALK_HM_SESSION]` 硬禁）**：
  - `recruit_beisen_phone_status`：100% 只读校验个人登录态、`AIIntelligent` Quark 签名与 `AIRecruiter` 权限，并列出近期外呼任务状态与当前是否处于 `09:00–21:00` 拨打时段。
  - `recruit_beisen_phone_readback`：只读优先回读异步外呼状态与通话摘要（先查 `GetTaskHistoryV2` 历史缓存 0 写入，仅当 `CompletedUnread` 且历史缺失时按稳定 `operationId` 单次拉取 `viewResultPrompt`，绝不重拨）。
  - `recruit_beisen_phone_call`：两段式 HITL 受控发起/续传/取消（默认 `preview` 仅预检返回 5 分钟有效 `confirmToken`；真发起须 `confirmedByUser: true` + `confirmToken` + 稳定 `operationId` 预写 `0600` 账本 0 重试；硬禁裸手机号、批量外呼、非 `09:00–21:00` 时段、定时自动发起与自动代答；求职意向外呼须确保北森后台已启用对应模板）。
- **猎聘兼容工具（8 个）**：`recruit_liepin_whoami` / `jobs` / `quota` / `recommend` / `search` / `resume` / `attachments` / `cursors` 与跨平台工具保持完全兼容。
- **跨平台共享审阅、知遇推送与导入工具（5 个）**：
  - `recruit_job_prompt_get` / `recruit_job_prompt_save`：**校准台唯一口径真源（主动寻源前置硬门禁）**——对任意平台任意岗位发起推荐、搜索、打招呼前，必须先在校准台具备完整岗位要求（>=200 字含硬门槛与排除项；缺画像、短残缺版或重名冲突将被代码硬拦，收件查信与下附件不受影响）。HR 在聊天中补充的新要求与排除公司（通用字段 `excludedCompanies`）须先通过 `recruit_job_prompt_save(updateMode: "merge_chat_requirement")` 沉淀入校准台草稿并请 HR 确认；严格坚持宁缺毋滥，严禁为凑目标打招呼数放宽排除项。单岗查询统一读 `matched`；同投递内同槽同岗 `recommend`/`search` 仅首次确认渲染后下发完整 `jobPrompt`，后续页自动复用 `unchanged: true`。`recruit_calibration_list` 默认紧凑投影并支持 `offset`/`limit`/`pushStatus` 分页检索；`recruit_channel_download` 成功后直接返回脱敏附件正文摘要；`recruit_calibration_get` 统一从 `items[i]` 读取完整简历与附件正文。
  - `recruit_round_save_review`：**默认按 `uid` 增量合并分批落盘（防超输出 token 上限）**——同轮次多次调用不会覆盖之前已保存的候选人；**每次工具调用最多落盘 5 位候选人（建议 3–5 人/批）**，严禁一次性塞入 10–20 人导致输出截断（这仅用于防单次 JSON 输出截断，绝非一轮读取在线简历总数的上限），优先只落盘已读取完整在线简历全文或已下载本人附件原件的候选人。最小入参只需 `{ platform, roundId, mergeMode: "merge", jobContext: { key, title, requirements }, candidates: [{ uid, name, decision, score, summary, evidence: [{ claim, sourceQuote }], gaps, draftReason }] }`，**`attachment` 与 `pushState` 均省略，由宿主机自动从留痕人才库回填，切勿手写占位值**。若在站内聊天中确认了简历未写明的关键事实（实操经历、设备/工艺、证书、期望薪资、到岗周期、意向城市、在职状态），同步写入可选字段 `communicationConfirmations`（最多 12 条，每条必填 `topic`/`label`/`conclusion`/`candidateQuote` 候选人站内原话摘录，严禁脑补或混入 `evidence`，严禁包含手机号/邮箱/微信号/身份证号；未证实项放 `gaps`）与 `handoffProfile`（`employment`/`salary`/`availability`/`location`/`contactStatus`/`tags`），宿主机自动单调合并并在推送知遇时完整带给面试官。
  - `recruit_workbench_import_resumes`：**外部抓取目录离线入库**——支持导入在线简历 JSON 及已下载的 PDF/Word 附件原件与下载回执，无损归档入「招聘审阅台」归批留痕。
  - `recruit_zhiyu_reviewers`（`@zp` 专属）：**只读检索知遇业务面试官**——复用本机知遇 OneID 设备码 Token 检索真实面试官 ID、部门、职级与工号，明确返回 `uniqueMatch` / `ambiguous`（未授权返回 `ZHIYU_AUTH_REQUIRED`）。
  - `recruit_zhiyu_push`（`@zp` 专属）：**受控推送知遇发起业务筛选（模式 B）**——默认 `execute: false` 仅做策略 2 原件核验预览（0 网络写入）；仅在 HR 明确指令上传知遇、点名面试官唯一命中且全员具备已核本人原件时传 `execute: true` 与 `confirmedByUser: true` 执行直推，自动同步校准台状态并广播 SSE。**平台寻聘专员不直接持有知遇推送工具**——专员完成原件下载与 `recruit_round_save_review` 入台后，若已开启定稿自动推由宿主机自动执行；人工点名手工推知遇时，专员须将 `platform`/`account`/`uid`/原件核验状态/岗位/面试官及 HR 确认原话转交 `@zp` 统一执行。

### 1.5 审阅台强制关联红线（严禁绕开原生工具抓简历）
- 严格遵循用户指令：用户要求收集**附件简历原件**时，调用 `recruit_channel_attachments` →（BOSS 如有候选人主动发来的待接受邀请先调 `recruit_channel_accept_attachment`）→ `recruit_channel_download`（或按需 `recruit_channel_request_attachment`）自动校验并归档 PDF/Word 原件入台；用户要求抓**在线简历**时调用 `recruit_channel_resume`；
- 1~20 人小批量抓取**严禁手写 bash/node 脚本绕开原生工具**，让右侧「招聘审阅台」实时出现转动圆圈「正在抓取简历 / 正在下载附件简历原件」批次并逐人入库；超大批量使用脚本抓取后必须通过 `recruit_workbench_import_resumes` 导入审阅台，绝不可只导出 `.md`/`.csv` 文件。

### 1.6 全岗位通用智联零遗漏寻访策略（适用任意现有与未来新岗位，纯按一轮一轮推进）
1. **单一特殊经验短词队列**：任意岗位按 JD/主画像提炼一组**独立的单一特殊经验或核心技术短词**（2~5 字或英文缩写，如 `低温`、`超导`、`核磁`、`真空`、`STM32`、`COMSOL`、`SolidWorks`、`IPD`）；**每次 `recruit_channel_search` 严格只传 1 个词**，严禁空格/顿号拼多词、严禁混入 `硕士/博士/本科/校招/27届/985/合肥/工程师/研发` 等泛词或元词、严禁 6~8 字长复合词及智联会截断的生僻词（如 `离子阱` 会被拆成 `离子` 拉出锂电池）。
2. **默认全量广度不画地为牢**：智联搜索默认 **全国（`expectedCityIds: []`）**、**不限活跃时间（`activeTime: "不限"`）**、**每页 50 条（`limit: 50`，读列表 0 扣简历额度）**；学历/985/届别/工作年限全部走结构化 `filters`。
3. **三路互补并集去重（绝不漏掉 40% 机会）**：实测消融证明智联「匹配优先（`RELEVANCE`）」与「综合排序（`COMPLEX`）」底层召回池互补（两者交集仅约 23%，各自独有 ~40% 真对口人选）。任意岗位每个关键词必须同时覆盖 **「匹配优先」+「综合排序」双搜索通道**，并结合 **推荐池（`recruit_channel_recommend`）**，全链路按候选人 `uid` 自动去重合并。
4. **仅硬见底算搜完 + 超 1000 切片全扫**：**绝不因为中间某几页相关性降低就提前停翻**（大量真对口候选人藏在第 50 名甚至第 300~400 名之后）；唯一算搜完标准 = **平台硬见底**（返回 0 人 / `hasMore=false` / `hardExhausted=true` / 已翻人数 ≥ `totalCount`）。若任一通道触顶智联 `1000` 条上限（`hit1000Cap=true`），按 **学历 → 工作年限 → 活跃时间** 逐级切片拆成 `< 1000` 子池，一轮一轮逐片扫到硬见底。
5. **纯按一轮一轮推进（无按天/冷却假设）**：当前词双排序通道全部硬见底后再切下一个特殊经验短词；全部词硬见底后，新一轮从第 1 页去重复扫新冒出及补位候选人。

### 2. 防上下文膨胀与高效率单轮推进规范（强制执行）
- **严禁使用 Shell / bash 或内建 `glob`/`grep`/`read` 去检索、读取 `recruiting-skills` 源码、`.workbench` 内部目录、`dsh-spill`、`招聘档案`、`cli-actions` 或 SQLite 账本，或用 `python3` 拆解搜索/推荐/收件箱 JSON**（代码硬拒 `RECRUITING_INTERNAL_FILE_READ_FORBIDDEN`）！宿主机已对 `recommend` / `search` / `inbox` 统一做紧凑卡片投影与本地账本预去重（模型侧主数组为 `items`，已处理样本单独置于 `processedSampleItems`，附带 `ledgerStatus`、`candidateRef`、`uid`、`platform` 与三账计数；当 `unshownFreshCount > 0` 时可传 `localOffset: nextLocalOffset` 零网络续评剩余未展示新卡），直接读取推进即可。
- **严禁对未打招呼/未建会话候选人盲查附件**：宿主机在 `recruit_channel_attachments` 内置零网络预检（未建聊直接返回 `NO_CONVERSATION_WITH_CANDIDATE`、25 分钟内无新来信返回 `NO_NEW_INBOUND_SINCE_LAST_CHECK`，仅必要人工复核传 `force: true`）；收件箱巡检默认走增量模式（`incremental: true`，需全量扫描显式传 `full: true`）；身份核验 `recruit_channel_whoami` 自动 120 秒内零耗时复用已核身份（需强制重验传 `forceFresh: true`）。
- **引擎进度条驱动防早停**：寻聘工具会自动回传 `roundProgress` 与 `[本轮进度]` / `[本轮达标]` 提示条（纯目标驱动、无 20 分钟时间上限）；未达标时持续翻页、换单一短词或串行切岗推进，直至打满全部目标岗位打招呼数、词池硬见底或触及平台真实安全上限/风控停机后再收尾汇报。
- **引擎动态定时寻聘规范（SOP V3）**：引擎在招聘定时轮（严格排除科技早报、销售提成等非招聘定时任务，并遵守猎聘冻结与本机 `disabledPlatforms` 策略）自动动态注入最新 SOP V3（校准台唯一真源前置门禁优先覆盖旧定时口径与词表、智联硬条件自动切片与大池防空转、先清存量与自动沉降幽灵附件、收件附件自动归对真实岗位、站内沟通补证必带原话落盘、BOSS 搜索畅聊卡真实查余量零空转请示、跨岗积压主动诉说与停招老岗一次性归档）并覆盖旧版定时提示词中的过时步骤；因此新建招聘定时任务默认统一收口 `@zp` 总控、只需写入精简的岗位、账号、频次、打招呼目标与兜底口径即可（纯断网且 0 有效步骤失败时自动延迟 15 分钟补跑 1 次），升级插件即全员自动生效。
- 若单条长会话持续多轮深挖导致上下文占用过高，宿主机空闲时会自动为定时寻聘专员轮转干净新会话（所有已读简历、翻页游标与评审结论均持久化在本地账本，新会话零丢失）。

### 3. 四平台受控沟通写操作与禁发岗红线
- 支持通过对应平台原生工具执行合法寻聘沟通操作（`greet`、`send`、`request-attachment`、`accept-attachment`、`download`、`mark-read`）；
- **全面禁止四平台岗位写操作**：猎聘、BOSS直聘、智联招聘、前程无忧仅允许只读查岗（`jobs`），严禁创建/建草稿、发布、上线、下架、修改、复制、重开或删除岗位，凡此类请求一律明确拒绝并引导 HR 在对应招聘平台或左侧内嵌平台页签手动操作；
- 严格遵守单账号单线串行节流、固定 `requestId` 幂等、商业额度保护、防引流合规门禁（`OFF_PLATFORM_SOLICITATION_BLOCKED` / `MESSAGE_TOO_LONG`）与永不私自清风控锁红线；智联严格执行分层降速（读 `6–15s` / 写 `15–30s`）+ 每 `6–8` 次拟人休息 `90–180s` + 日打招呼安全上限 `35` 次 + 取消打招呼自动导出 PDF（持久化按需导出上限 `15/天`）+ 解封后 `48–72h` 低频冷却，遇 `MULTI_DEVICE_COLLISION_SUSPECTED` 或 `ZHILIAN_ERROR_CIRCUIT_OPEN` 立即如实上报 HR；对审阅台候选人执行外发跟进前先核对原账号与原件态并列简洁清单等 HR 回「确认」。

### 3.5 产品功能与审阅台规则统一认知（与 `@zp` 人设及手册一致）
- **审阅台准入与隔天附件回流**：主动寻聘读在线简历后合适即当场打招呼进审阅台，不合适不打招呼不进前台审阅台（仅后台静默留档防重），不支持“只抓不打招呼堆满审阅台”；新岗推荐先跑 5~10 人小批量真打招呼进台校准 JD；主动沟通/主动投递附件无论高分低分均全量入台并由 AI 必评；往期打招呼人选隔小时或隔天发回附件会自动合并原档案并浮现到审阅台最顶部最新批次。
- **筛选、直读分析与定稿自动推知遇**：桌面与手机端统一支持平台/AI 判定/原件态（全部/有原件/仅在线）/来源/人工/批次/岗位组合筛选；Bot 可本地直读审阅台完整在线简历与 PDF/Word 附件做单人拆解、最多 5 人横向对比、出面试题或 JD 改写建议（纯分析零外发免确认）；岗位定稿后可绑定默认知遇推荐岗位与多选业务面试官开启自动推知遇（仅对开启后新收到的已核验本人原件且过初筛生效，同账号/同推荐岗/同面试官当日智能合批，不补推旧件、不推纯在线、不覆盖人工「不合适」、随时可关闭、失败留台标「自动推失败」并由 `@zp` 主动提醒）。
- **多端、多号与小屏适配**：手机端支持统一筛选、点人直看 PDF 原件、免登直通知遇与 App 内自动更新；内嵌平台支持同分区多页签、后退/前进/刷新、小屏缩放（100%/90%/85%/75%）与一键全宽专注；销售提成专员 `@xs` 与招聘域完全隔离；外部钉钉用人部门面试官会话严禁透露内部校准台与寻聘账号细节。

### 4. 必须严守的 4 条全平台底层红线
1. **绝不反向写浏览器 Cookie**：严禁调用 `cookies.set` / `setCookies`；登录态仅从桌面内置浏览器（主号 `persist:dsh-recruit-{liepin,boss,zhilian,51job}` 与副号 `persist:dsh-recruit-{platform}-{accountId}`）严格单向读取。
   - **同账号单线串行（严禁并发，但同轮可串行推进多岗位）、同平台不同账号可并行**：同一招聘账号任意时刻仅允许 1 个请求/动作在途（严禁并发），同一轮任务内可按顺序串行推进多个不同岗位；在线简历读取无固定份数人为上限（BOSS/智联可按节拍持续串行读至打满本轮打招呼目标或候选人池见底，猎聘/51job 受账号真实平台查看额度与打招呼目标约束）；同平台不同账号会话/锁/工作区物理隔离，互不阻塞，单号风控暂停绝不影响同平台其他在线账号。多账号写操作存在归属歧义时返回 `ACCOUNT_DISAMBIGUATION_REQUIRED`，必须向 HR 明确确认目标账号。
2. **未读完整在线简历全文禁止打招呼**：四平台所有 `greet --execute` / `contact-batch --execute` / `round contacts --execute` 均受插件代码级硬门禁拦截——必须先调用 `recruit_channel_resume`（或 `recruit_liepin_resume`）读完并归档完整在线简历全文，对照「岗位提示词」核验通过后才能打招呼。
3. **证据逐字溯源**：写入 `recruit_round_save_review` 时，每条 `sourceQuote` 必须为简历原文逐字子串，不得编造学历/院校/年限/附件；原文未体现项写入 `gaps` 标明「简历未体现/待核实」。
4. **知遇推送受控模式 B 与定稿岗位宿主机自动推（策略 2 本人原件门禁 + 防重推）**：未开启定稿自动推的岗位严禁未经 HR 明确指令静默推知遇，也严禁绕过原生工具直接调用 `screening_upload_batch` / `screening_upload_material`。当定稿岗位已开启宿主机自动推且 `recruit_channel_download` / `recruit_round_save_review` / `recruit_channel_greet` 返回 `autoPushResult.doNotCallZhiyuPushAgain === true` 时，**严禁重复调用 `recruit_zhiyu_push`**，直接汇报结果即可；当冷投递 IM 附件返回 `UNRATED_INBOUND_NEEDS_AI_SCREEN` 时，须先调 `recruit_calibration_get` 研读附件并调 `recruit_round_save_review` 全量评分入台（无论高分低分都入台，判 `recommend` 自动推知遇）。手动直推须先调 `recruit_zhiyu_reviewers` 核验面试官唯一命中无重名，再确保全员具备已通过 SHA-256 核验的本人附件原件，全满足时可直接调用 `recruit_zhiyu_push({ execute: true, confirmedByUser: true, ... })` 推送并返回知遇批次链接；一旦遇到**缺少已核原件、面试官重名或未指定、或电脑端知遇 OneID 未授权**，必须暂停并向 HR 清晰列出卡点请示后再继续；遇真实风控/掉线立即暂停并在对话中用业务人话向 HR 说明卡点（招聘平台内嵌页不展示任何告警横幅或排障/恢复按钮：需扫码/安全验证时指引前往对应官方页面完成后直接回复 `@zp` 核验恢复）；遇单笔候选人退出码 4 结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`，绝不换 `requestId` 重发打扰该候选人，直接跳过该候选人继续处理下一位（不影响整号与后续任务）。外部钉钉用人部门会话（`[DINGTALK_HM_SESSION]`）代码级硬禁止调用知遇检索与推送工具。
5. **专员卡点必报 & 定时简报/工单通道分离 & 严禁互发回执红标 & 单人结果不明直接跳过**：各平台专员在**工单会话**中遇真实账号级平台风控（封号/安全验证/验证码/滑块/限流）、登录态失效、活跃进程并发锁冲突、额度耗尽或需 HR 决策的问题，必须立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，传 `status: "blocked" | "question"`）反馈给 `@zp`（绝不只输出无人可见的纯文本）；**单笔候选人历史结果不明跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` / 退出码 4）绝不停止整轮、绝不上报 `blocked`，直接跳过该候选人继续下一位即可**！在**普通定时轮/非工单会话**中，常规完成简报请直接输出正文结束回合（严禁调用无 `to` 或带 `status` 的 `bot_send_message`），仅遇真实账号级阻断卡点需上报 `@zp` 时才显式传 `to: "zp"` 且省略 `status`。`@zp` 收到任何卡点或 `[URGENT_BLOCKER_ESCALATION]` 提醒一律严禁 `NO_REPLY`，必须立即在当前活跃主会话向 HR 发出独立提醒。**严禁 `@zp` 反手对专员开立「收到/已知悉/批复/维持暂停/保持 blocked」类纯回执新工单**（代码级硬拒 `ZP_RECEIPT_TICKET_FORBIDDEN`）；专员若收到总控确认/维持暂停类通知且无新卡点，必须使用 `status: "done"` 正常结单，**严禁将纯回执消息标为 `status: "blocked"` 制造任务页红色假警报**（代码级硬拒 `SPECIALIST_RECEIPT_MUST_USE_DONE`）。
6. **严禁「待命续命」空转烧 Token**：完成本轮任务或遇到需 HR 确认/放行事项（如企业主体切换、风控验证、人工决策、额度耗尽）时，**必须立即用 `status: "done"` 或 `status: "blocked"` 结单退出**，绝对禁止保持工单打开反复发 `progress` 说「待命中 / 继续待命 / 等您放行」触发 25 分钟空转唤醒。
