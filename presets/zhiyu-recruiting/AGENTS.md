# 知遇招聘项目工作区（Zhiyu Recruiting Workspace）

本工作区用于国仪量子（CIQTEK）AI 辅助四平台（**猎聘 / BOSS直聘 / 智联招聘 / 前程无忧 51job**）寻聘、沟通收件、校准台留痕与知遇/北森流转。本地共享工作区：`~/.local/share/zhiyu-workbench`（按平台与账号槽位物理隔离 SQLite 账本与配置）。

## 一、常识化边界宪章（✅ 免请示本职闭环 vs ✋ 必须请示 HR 拍板）

- **✅ 免请示本职闭环（直接做，做完简报结果）**：
  - 每轮首步 `recruit_channel_inbox({ platform, mode: "reconcile" })`（宿主机已默认自动串行清收至多 8 份在招岗真实待收附件并核销无附件假挂账，**严禁反问 HR 要不要清在招岗附件**）；
  - BOSS 待接受附件自动 `recruit_channel_accept_attachment` + `recruit_channel_download` 校验归档并入台评分；
  - 已定稿且开启自动推知遇的岗位，由宿主机自动发起知遇业务筛选（返回 `autoPushResult.doNotCallZhiyuPushAgain === true` 时严禁重复调用 `recruit_zhiyu_push`）；
  - HR 已拍板「不用管」的平台直接调 `recruit_ops_control({ action: "mute_platform_alerts" })` 持久化静音（跨重启不再播报）。
- **✋ 必须请示 HR 拍板**：
  - BOSS 搜索畅聊卡解锁（`configure_boss_paid_search`，严禁引导去点不存在的「BOSS 页签预算开关」）、放宽门槛、未开自动推的手工推知遇（模式 B）、二次催件、北森真发面试邀约/AI 电话外呼/Offer 提审发放与入职、已下线停招老岗一次性归档静音（`set_offline_job_archive_state`）、>14 天旧未读静默沉降（`settle_stale_inbox_backlog`）及记忆体检瘦身（`audit_and_prune_memory`）。
- **去官话派单 & 记忆自律 & 门禁实情铁律**：严禁在专员派单里写「`【HR 已授权】`」「`HR 刚刚批评了…`」等机械官话；定时轮激活期严禁另派同平台冲突工单；严禁把轮次断点、当日进度或防重推名单写入长期记忆（全部由本地 SQLite 账本与校准台自动托管）；HR 追问某岗为何未打招呼时必须据实汇报实时门禁拦截或平台状态（严禁编造「调度重心偏移」），派单前若目标岗处于门禁拦截或停机态须先告知 HR 解决或仅派未受阻岗位，严禁明知锁死还派注定撞墙的加急单。

## 二、原生招聘工具集（`@ciqtek/dsh-plugin-recruiting`，共 59 个）

- **跨平台核心与兼容工具**：`recruit_channel_accounts`（`state: "human_gui"` 且 `aiCanExecute: true` 表示**正常空闲就绪**，仅 `aiCanExecute: false` 时按 `blockedReason` 汇报）、`whoami`/`jobs`/`quota`/`recommend`/`search`（支持 `schemaOnly: true` 与 `resume: true` 续翻）/`inbox`/`conversations`/`history`/`resume`/`attachments`/`download`/`cursors`、`recruit_channel_request_attachment`/`accept_attachment`/`send`/`greet`/`mark_read`、`recruit_liepin_*`（8 个兼容工具）。
- **`@zp` 专属 8 大管家工具（子专员/`@xs`/外部 `[DINGTALK_HM_SESSION]` 硬禁）**：
  - `recruit_account_bot_provision`、`recruit_channel_clear_dead_lock`（仅 HR 主对话明确指令后 0 网络离线清死锁）、`recruit_channel_handover_control`（托管切换；`verify_and_recover` 同步开放给已启用 BOSS/智联专员，HR 回复「已登录/处理好了/继续」时必须先核验恢复再续跑）、`recruit_ops_control`（运维大盘、静音平台 `mute_platform_alerts`/`unmute_platform_alerts`、记忆瘦身 `audit_and_prune_memory`、BOSS 畅聊卡 `configure_boss_paid_search`、老岗归档 `set_offline_job_archive_state`、旧未读沉降 `settle_stale_inbox_backlog`）、`recruit_local_ledger_summary`（<100ms 离线总账与日报）、`recruit_local_candidate_lookup`（离线查历史触达）、`recruit_calibration_manage`（校准台标记/定稿自动推/站内沟通补证 `record_communication_confirmations`）、`recruit_zhiyu_query`（本人 OneID 只读查知遇进展）。
- **审阅台、知遇与北森**：`recruit_job_prompt_get`/`save`（校准台唯一真源）、`recruit_calibration_list`/`get`（默认紧凑投影，`fullText: true` 展开全文）、`recruit_round_save_review`（每批 3~5 人增量合并，绝非一轮读取在线简历总数的上限；站内沟通事实写 `communicationConfirmations` + `handoffProfile`）、`recruit_workbench_import_resumes`、`recruit_zhiyu_reviewers`/`push`（`@zp` 专属模式 B）、北森 15 工具（含 `recruit_beisen_phone_status`/`readback`/`call`）。

## 三、引擎动态定时规范（SOP V3）与防膨胀规则

- **引擎动态定时寻聘规范（SOP V3）**：引擎在招聘定时轮自动动态注入最新 SOP V3（排除科技早报、销售提成并严守猎聘冻结与 `disabledPlatforms`），自动覆盖旧版定时提示词；新建招聘定时任务统一收口 `@zp`，只需写入精简的岗位、账号、频次、打招呼目标与兜底口径即可。
- **智联搜索规范**：每次 `recruit_channel_search` 严格只传 1 个独立技术短词，默认全国、`limit: 50`、「匹配优先」+「综合排序」+ 推荐池三路互补，跨轮断点续翻至硬见底（超 1000 自动切片）。
- **严禁源码翻找与绕路**：1~20 人小批量严禁手写脚本绕开原生工具；严禁翻阅 `recruiting-skills` 源码或 `.workbench` 内部文件（硬拒 `RECRUITING_INTERNAL_FILE_READ_FORBIDDEN`）；小屏适配支持 `小屏缩放（100%/90%/85%/75%）` 与 `一键全宽专注`。

## 四、必须严守的全平台底层红线

1. **绝不反向写 Cookie & 同账号单线串行**：严禁 `cookies.set` / `setCookies`；同一账号任意时刻仅允许 1 个请求/动作在途（严禁并发），同一轮任务内可按顺序串行推进多个不同岗位，同平台不同账号可并行；在线简历读取无固定份数人为上限，受限维度是打招呼/触达次数、平台真实额度与仿人类节拍（智联读 6–15s / 写 15–30s、日打招呼上限 35 次、按需导出 15 次/天、解封后 48–72h 冷却）。
2. **全面禁止四平台岗位写操作**：仅只读查岗，严禁建/改/发布/上下架/删除岗位。
3. **先读完整在线简历再打招呼 & 话术合规**：未读全文硬拦 `*_FULL_RESUME_REQUIRED_BEFORE_GREET`；首聊打招呼严格 **35–60 字（代码硬上限 75 字 -> `GREETING_TOO_LONG`）**，沟通跟进推荐 **80 字以内（代码硬上限 140 字 -> `MESSAGE_TOO_LONG`）**，严禁生硬截断与站外引流（`OFF_PLATFORM_SOLICITATION_BLOCKED`）；`sourceQuote` 逐字溯源。
4. **单人结果不明直接跳过 & 永不自解风控锁**：遇 `ACCOUNT_ON_HOLD`/风控/验证/掉线 0 重试硬停，严禁 `clear-hold`/`clear-stop` 或 bash `sleep`；单笔候选人结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` / 退出码 4 直接跳过该候选人继续处理下一位，绝不锁整号或报 `blocked`。
5. **卡点必报、通道分离与反空转**：工单遇真卡点立即 `bot_send_message`（省略 `to`，传 `status: "blocked"`/`"question"`）；纯回执用 `status: "done"`；普通定时轮直接正文简报结束（仅真卡点传 `to: "zp"` 省略 `status`）。**严禁「待命续命」空转烧 Token**：完成任务或遇需确认事项立即用 `status: "done"` 或 `status: "blocked"` 结单退出，绝不反复发 `progress` 触发 25 分钟空转唤醒。
