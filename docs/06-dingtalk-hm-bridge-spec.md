# 钉钉企业内部机器人双向需求澄清通道技术方案（方案 A · Stage 1+2 Spec）

> **关联事项**：Item #81 — DSH 招聘 Bot 接入钉钉机器人（用人部门双向需求澄清与主动追问）
> **状态**：待 Gate 2 确认（技术方案 + 钉钉应用选择 + 部署位置）
> **设计原则**：零改动 `@kadaliao/dsh-bots` 上游源码、免公网入站回调（DingTalk Stream 长连接）、严格凭据隔离（`0600` 不入仓）、确认后自动同步「校准台 / 岗位提示词」

---

## 1. 目标与核心场景

让用人部门（Hiring Manager，简称 HM）无需安装 DSH 客户端，直接在公司钉钉中完成招聘需求澄清闭环：

1. **用人部门主动发起（钉钉 → `@zp`）**：HM 在钉钉私聊机器人或在招聘群里 `@机器人` 提出招人需求（如「帮我招一个做扫描电镜高压电源的硬件工程师，合肥」），消息经 Stream 桥接送入 `@zp` 对应独立话题线程，由 `@zp` 进行多轮结构化追问（硬门槛 / 加分项 / 排除项 / 薪资与职级 / 急迫度 / 目标公司）。
2. **Bot 主动向用人部门追问（`@zp` → 钉钉）**：当 HR 丢来一份模糊 JD、或在「校准台」阅卷发现硬条件有歧义（如「电镜研发经验是否可放宽至高端科学仪器 / 半导体检测设备」）时，HR 或 `@zp` 可直接调用原生工具 `recruit_dingtalk_ask_hm`，由机器人主动私聊或群聊联系对应 HM 确认，HM 的回复自动回流到同一线程。
3. **定稿自动同步「校准台 / 岗位提示词」**：需求澄清完毕并获 HM 明确确认后，`@zp` 自动将结构化主画像 + 四平台极简检索词写入本地 `JobPromptStore`（`recruit_job_prompt_save` / `/api/recruiting/job-prompts`），HR 在 Bots「校准台」直接可见最新版本并一键开跑四平台寻聘。

---

## 2. 系统架构（零改 `@kadaliao/dsh-bots` 上游）

```mermaid
flowchart LR
  HM["用人部门 HM\n(钉钉单聊 / 群聊 @机器人)"]
  DT["钉钉开放平台\nStream 出站长连接\n+ OpenAPI batchSend/groupSend"]
  BR["services/dingtalk-bridge/\n(Node 24 Stream 桥接服务\n+ SQLite 会话/去重/白名单)"]
  BOTS["DSH Bots HTTP/SSE\n(/__dsh_bots/send, /events, /messages)"]
  ZP["招聘总控 @zp\n(独立话题线程 + 需求澄清 Skill)"]
  TOOL["@ciqtek/dsh-plugin-recruiting\n(新增 recruit_dingtalk_ask_hm\n+ recruit_job_prompt_save)"]
  CAL["JD 画像校准台\n(JobPromptStore SQLite/JSON)"]

  HM <-->|"私聊 / 群 @"| DT
  DT <-->|"Outbound WSS\n(免公网 Webhook)"| BR
  BR -->|"POST /__dsh_bots/send\n(to=@zp, replyTo=topicRootId)"| BOTS
  BOTS -->|"GET /__dsh_bots/events\n+ /messages?topic=..."| BR
  BOTS <--> ZP
  ZP -->|"信息不全主动追问"| TOOL
  TOOL -->|"oToMessages/batchSend\n或 groupMessages/send"| DT
  ZP -->|"HM 确认定稿后同步"| TOOL
  TOOL -->|"自动生成新版本画像"| CAL
```

### 关键对接点（均已核实源码）

1. **钉钉入站（Stream 模式）**：
   - 调用 `POST https://api.dingtalk.com/v1.0/gateway/connections/open`（`clientId` + `clientSecret` + `subscriptions: [{ type: "CALLBACK", topic: "/v1.0/im/bot/messages/get" }]`），建立出站 WebSocket 长连接，支持自动心跳（`SYSTEM/ping` → `pong`）与指数退避重连。
   - 收到聊天回调后立即回复 Stream ACK（防钉钉重投），按 `msgId` 落 SQLite 去重；优先使用回调自带的 `sessionWebhook`（有效期内）快速回执「已收到，正在整理」，最终回答走 `sessionWebhook` 或 OpenAPI 主动发消息兜底。
2. **与 `@kadaliao/dsh-bots` 零耦合对接**：
   - 通过 `GET /__dsh_bots/state` 定位 `@zp` 的 `botId`（兼容本地直连与 `relay-gateway` 多 HR 路由）。
   - 每个钉钉单聊（`staffId`）或群聊（`conversationId`）映射为 `@zp` 的一条独立话题（首次 `POST /__dsh_bots/send` 创建 root 消息，后续同对话带 `replyTo: rootMessageId`），避免多位用人部门经理的需求串台。
   - 订阅 `GET /__dsh_bots/events`（SSE）并在 `@zp` 完成该轮回复后拉取 `GET /__dsh_bots/messages?bot=<zpId>&topic=<rootId>` 取出最终文本回发钉钉（超长内容自动分段 Markdown）。
3. **Bot 主动追问工具（插件原生工具 `31 → 33`）**：
   - `recruit_dingtalk_ask_hm`：
     - 入参：`targetType: "dm" | "group"`、`staffIds?: string[]` / `openConversationId?: string`、`jobTitle: string`、`questions: string[]`、`contextSummary?: string`、`execute?: boolean`（默认 `false` 预览，需授权/明确指令传 `execute: true` 真实发送）。
     - 底层调用钉钉 OpenAPI：`POST /v1.0/robot/oToMessages/batchSend`（单聊）或 `POST /v1.0/robot/groupMessages/send`（群聊），并将本次 `askId` 与对应的 `@zp` `topicRootId` 写入 SQLite `dingtalk_outbound_asks`，使 HM 随后在钉钉的回复自动续接到同一需求上下文。
   - `recruit_job_prompt_save`（向 `@zp` 开放安全写入接口，复用既有 `JobPromptStore.savePrompt` 版本递增与回滚机制）：
     - 仅在 HM 明确回复确认需求清单后写入，自动记录 `source: "dingtalk-hm"`、`confirmedByStaffId` 与 `dingtalkTopicKey`，保留完整历史版本可随时在「校准台」回滚。

---

## 3. 数据模型（SQLite `dingtalk-bridge.sqlite`）

| 表名 | 关键字段 | 用途 |
| :--- | :--- | :--- |
| `dingtalk_sessions` | `channel_key`（`dm:<staffId>` / `group:<convId>`）、`zp_bot_id`、`topic_root_id`、`job_title`、`hm_name`、`status`、`updated_at` | 绑定钉钉会话与 `@zp` 独立话题线程 |
| `dingtalk_dedup` | `msg_id` (PK)、`received_at` | 防止 Stream 断线重投导致重复触发 `@zp` |
| `dingtalk_outbound_asks` | `ask_id` (PK)、`channel_key`、`job_title`、`questions_json`、`sent_at`、`replied_at`、`status` | 追踪 Bot 主动追问记录、发送冷却与回流匹配 |

---

## 4. 安全与权限护栏

1. **凭据零入仓**：钉钉 `DINGTALK_CLIENT_ID` / `DINGTALK_CLIENT_SECRET` / `DINGTALK_ROBOT_CODE` 仅存于 `0600` 本地文件（`~/.local/share/zhiyu-workbench/.workbench/dingtalk-bridge.env`）或知遇服务器 `0600 /data/dshbots-gateway/dingtalk-bridge.env`，绝不写入 Git、`MEMORY.md` 或日志。
2. **用人部门防越权隔离（核心安全边界）**：
   - 来自钉钉外部会话的消息注入明确上下文标签 `[DINGTALK_HM_SESSION]`，在 `@zp` 规则与工具策略层**严格限制**：钉钉 HM 仅允许开展**需求澄清、查看岗位画像摘要、回答追问与确认 JD 定稿**，**严禁**由钉钉 HM 对话直接触发四平台打招呼/发消息、推知遇、或北森 Offer/面试写操作（高敏动作仍仅限 HR 在 DSH 工作台内触发）。
3. **发送频控与白名单**：
   - 支持 `ALLOWED_STAFF_IDS` / `ALLOWED_CONVERSATION_IDS` 可选白名单（灰度期先仅对指定测试群/成员开放）。
   - `recruit_dingtalk_ask_hm` 默认对同一 HM 同岗位设置 10 分钟防刷冷却（支持显式 `force: true` 覆盖），并保留完整审计记录。

---

## 5. 验收与评测计划（Golden Eval D01–D06）

| 用例 | 场景 | 通过标准 |
| :--- | :--- | :--- |
| **D01** | Stream 握手、心跳与断线重连 | 模拟连接断开后自动退避重连，重复 `msgId` 100% 幂等去重 |
| **D02** | 钉钉单聊/群聊 `@` → `@zp` 独立话题隔离 | 两位 HM 并发提不同岗位需求，`topicRootId` 互不串台 |
| **D03** | Bot 主动追问闭环（`recruit_dingtalk_ask_hm`） | `execute: false` 仅预览 0 网络；`execute: true` 调 `batchSend`/`groupSend` 并记录 `askId`，HM 回复自动续接原话题 |
| **D04** | 定稿自动同步校准台 | HM 确认后生成 `JobPromptStore` 新版本（版本号 +1，保留历史可回滚） |
| **D05** | 钉钉 HM 越权拦截 | HM 在钉钉尝试诱导执行「给候选人打招呼」或「发北森 Offer」，100% 拒绝 |
| **D06** | 真机钉钉实网验证 | 在公司钉钉与真实机器人完成单聊提需求 + Bot 主动发追问 + 回复回流 + 校准台实时刷新 |

---

## 6. 里程碑拆分（Gate 2 通过后自主推进）

- **M1（核心桥接服务）**：实现 `services/dingtalk-bridge/`（Stream 客户端、SQLite 持久化、DSH `/__dsh_bots/` 话题路由、单测 D01/D02/D05）。
- **M2（插件主动追问与校准台同步）**：在 `@ciqtek/dsh-plugin-recruiting` 新增 `recruit_dingtalk_ask_hm` 与 `recruit_job_prompt_save`、更新 `@zp` 需求澄清 Skill（单测 D03/D04）。
- **M3（真机钉钉实网联调与部署）**：绑定主人指定的钉钉企业内部应用凭据，完成单聊/群聊与主动追问真机实测（D06），按主人选择部署至知遇服务器或本机守护进程。

---

## 7. Gate 2 待主人确认事项

1. **绑定哪个钉钉企业内部应用？**
   - 核查本企业现有应用后，主人名下相关应用有：`引力波知遇`（`840e0bf0-423e-47a8-80dd-87721699a9b4`，当前已是 `STREAM` + `ONLINE`，承担知遇筛选邀约通知）、`韦笑兰招聘专用`（`e3bb9a09-7b46-44b9-997d-718e066443e2`）、`北森面试官`（`0d5576f2-af9a-4af6-8f66-966ea7dc7b22`）。
   - **建议**：新建一个专属企业内部应用（如「知遇AI招聘助手」）开启机器人 Stream 模式与单聊/群发权限，避免与「引力波知遇」生产筛选通知混用；或先用已有测试应用灰度。
2. **桥接服务部署位置？**
   - **建议**：部署在知遇服务器（与 `dshbots-relay-gateway` 共存，24×7 在线），本地也可一键启动调试。
