# Item #614 验证与实测报告：国仪北森租户现场面试会议室预约能力核查与全员防漏订护栏

- **日期**：2026-12-23
- **分支**：`zhupeng0812-pixel/beisen-interview-room-booking`
- **红线遵守**：全程对北森 **0 写操作**（仅只读查询）、未修改冻结资产 `recruitment_workflows.json` / `recruitment_readonly.json`（SHA-256 零变动）、工具总数保持 **59/59**（`@xs tools.deny` 保持 **59/59**）、未触碰 Offer 18 项硬封禁 / `apps/mobile` / `vendor/recruiting-skills` / `patches/` / `services/` / 任何远端 HR 机，未 `git push` 或热挂任何机器。

---

## 一、北森 181 官方接口注册表只读核查结论

对 `packages/dsh-plugin-recruiting/assets/beisen/assets/data/recruitment_workflows.json`（181 接口，其中 103 只读 / 78 写）全量核查结果：

| 动作名 | 读写 | 路径 | 会议室 / 地点能力核实 |
|---|---|---|---|
| `GetInterviewLocationList` | 只读 | `GET Setting/GetInterviewLocationList` | **唯一**返回面试地点及其绑定第三方会议室（`meetingRooms`）元信息的官方接口；`ArrangeSingleInterview` 与 `EditSingleInterview` 的 `meetingRoomId`、`meetingRoomName`、`thirdMeetingAccountId` 均指明由此接口获取。 |
| `ArrangeSingleInterview` | 写 | `POST Interview/ArrangeSingleInterview` | 支持传入 `meetingRoomId`、`meetingRoomName`、`thirdMeetingAccountId` 三元组，联动预约第三方会议室。 |
| `EditSingleInterview` | 写 | `POST Interview/EditSingleInterview` | 支持传入三元组与 `isRemoveMeetingRoom`（默认 `false` 保留原会议室；`true` 且三元组为空时清空；三元组有值时无论 `isRemoveMeetingRoom` 真假均按 `false` 处理）。 |
| `GetByOwnerAndTime` | 只读 | `POST Calendar/GetByOwnerAndTime` | 仅按员工整型 `ownerIds` 查询**面试官个人日历**（`eventType: 2` 钉钉），**不支持**查询会议室空闲或会议室占用日程。 |
| `GetInterviewsByDate` / `GetInterviewsByIds` / `GetInterviewArrangementById` | 只读 | `Interview/*` | 仅回读面试记录与安排详情，不提供第三方会议室实时闲忙查询能力。 |

**接口能力边界结论**：北森 181 官方 OpenAPI 注册表中**不存在独立的第三方会议室实时闲忙/冲突查询接口**；即便租户未来在北森后台绑定了钉钉会议室，也仅能通过 `GetInterviewLocationList` 拉取静态地点与会议室元信息，实际冲突校验须依赖 `ArrangeSingleInterview`/`EditSingleInterview` 时北森联动钉钉侧返回或人工在钉钉侧核验。

---

## 二、国仪量子真实北森租户只读实测证据（脱敏）

通过本机知遇托管代理（`https://zhiyu.ciqtek.com/api/beisen-proxy/status?probe=1` 与 `/api/beisen-proxy/call`，严格 `executeWrite: false`、**0 写操作**）实测国仪真实北森租户：

### 1. 代理探活
- `GET /api/beisen-proxy/status?probe=1` -> `HTTP 200`, `{"ok": true, "ready": true}`。

### 2. `GetInterviewLocationList` 实测（全量 / `isEnable=true` / `isEnable=false` / `nameKeyword`）
- 不带过滤与 `isEnable=true` 均返回 **1 条**记录；`isEnable=false` 返回 **0 条**；按关键词 `nameKeyword="希尔伯特"` / `"合肥"` 均返回 **0 条**，`nameKeyword="量子"` 返回同 1 条。
- **脱敏返回 JSON**（已脱敏 `staticMap` 临时签名路径）：

```json
{
  "summary": {
    "action": "GetInterviewLocationList",
    "interfaceId": "3e4d103f-91bf-4d0c-b558-4640ca7068c2",
    "http": 200,
    "code": 200,
    "status": "DATA_RETURNED",
    "count": 1,
    "complete": true,
    "fieldNames": [
      "id",
      "code",
      "name",
      "enable",
      "mapLink",
      "coordinate",
      "staticMap",
      "meetingRooms"
    ]
  },
  "data": [
    {
      "id": "5bb391d1-0a36-4277-a788-386da148c2ae",
      "code": "P001",
      "name": "量子科仪谷",
      "enable": true,
      "mapLink": "B0K6YA8L45",
      "coordinate": ["117.090743", "31.843372"],
      "staticMap": "//dfiles.italent.cn/download/recruitmentfile/[REDACTED_SIGNED_URL]",
      "meetingRooms": null
    }
  ]
}
```

### 3. 近期真实面试样本交叉核验（脱敏汇总）
- 只读调用 `GetInterviewsByDate`（`2026-12-01` ~ `2026-12-26`，共返回 200 条面试 ID）+ `GetInterviewsByIds`（抽查最近 60 场）+ `GetInterviewArrangementById`（抽查 3 场现场面试安排）：
  - 分布：现场面试（`interviewWayId=1`）**21 场**、视频面试（`interviewWayId=3`）**39 场**；
  - 全部 21 场现场面试中，`meetingRoomId` / `meetingRoomName` / `thirdMeetingAccountId` / `interviewLocationCode` 均为 **0/21**，地点均为纯手写文本（如「合肥市高新区量子科仪谷3楼希尔伯特南301」「合肥市高新区量子科仪谷3楼跃迁303」「合肥市高新区量子科仪谷3楼隧穿南305」等）。

### 4. 判定结论（命中「情况 B」并兼顾未来「情况 A」）
- **当前国仪北森租户尚未在北森后台绑定钉钉会议室**（`GetInterviewLocationList` 返回 `meetingRooms: null`，无 `meetingRoomId`/`thirdMeetingAccountId`，亦无 `合肥-希尔伯特-南301/302/303` 等绑定条目）。
- 昨天（2026-12-22）约面事故根因：在北森 `interviewLocation` 仅填写会议室名称文本，北森不会在钉钉日历创建或占用会议室，而 Bot 既未拦截提醒、也未明确告知 HR 须在钉钉另订并核实空闲。
- 若后续管理侧决定在北森后台配置「钉钉会议室集成」并绑定至面试地点，本次落地的代码级三元组护栏与双分支 SOP 可**零改代码直接平滑承接**。

---

## 三、改动清单

| 文件 | 改动说明 |
|---|---|
| `packages/dsh-plugin-recruiting/src/host/services/beisen-service.ts` | 新增 `validateBeisenInterviewMeetingRoomParams` 代码级护栏与 `BEISEN_MEETING_ROOM_TRIPLET_FIELDS` / `BEISEN_TENANT_ONSITE_MEETING_ROOMS_BOUND` / `BEISEN_NO_MEETING_ROOM_RUNTIME_NOTICE`：<br>1. 对 `ArrangeSingleInterview` & `EditSingleInterview` 强制三元组完整校验：半截三元组（1/3 或 2/3 字段）无条件 fail-closed（`BEISEN_MEETING_ROOM_TRIPLET_INCOMPLETE`，不可被 `confirmNoMeetingRoom` 绕过），空串/非字符串/非 GUID `thirdMeetingAccountId` 报错（`BEISEN_MEETING_ROOM_FIELD_INVALID`），非现场面试误传会议室三元组报错（`BEISEN_MEETING_ROOM_WAY_MISMATCH`）；<br>2. 现场面试（`interviewWayId=1`）或 `EditSingleInterview` 显式清空会议室（`isRemoveMeetingRoom=true`）且未提供三元组时，若未传 `confirmNoMeetingRoom: true` 则 0 网络硬拦截（`BEISEN_MEETING_ROOM_CONFIRMATION_REQUIRED`），引导先查 `GetInterviewLocationList` 或向 HR 显式提醒在钉钉另订会议室后再传 `confirmNoMeetingRoom: true` 放行；<br>3. 显式 `confirmNoMeetingRoom: true` 放行时在 `BeisenCallResult` 附加 `meetingRoomNotice` 运行时提醒，且本地参数**绝不透传**进北森 OpenAPI 请求体；<br>4. `describeAction` 内存中增强 `meetingRoomId`/`meetingRoomName`/`thirdMeetingAccountId` 说明及 `tenantInterviewDefaults`（绝不改动磁盘冻结 JSON）。 |
| `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts` | 在 `recruit_beisen_call`（工具总数保持 **59/59**）补充 `confirmNoMeetingRoom` / `noMeetingRoomReason` 可选参数并透传至 `beisenService.callAction`，同步更新 `params` 工具描述。 |
| `presets/skills/beisen-flow-manual/SKILL.md` | 在场景 2 新增「现场面试会议室防漏订红线（国仪租户实测结论）」，诚实写明国仪北森当前 `meetingRooms: null` 暂未绑定钉钉会议室、写文本地点不会在钉钉占房，明确未绑定态（必在 HITL-2 确认卡与回执显式提醒 HR 在钉钉另订并核实空闲 + 传 `confirmNoMeetingRoom: true`）与未来已绑定态（必传完整三元组 + 严禁半截参数）双分支 SOP，并更新确认卡模板。 |
| `presets/skills/zp-dispatch-playbook/SKILL.md` | 在「六、后半程闭环」补充现场面试防漏订业务提醒口径（诚实提醒 HR 在钉钉另订并核实会议室空闲）。 |
| `presets/bots-team.json` | 同步更新 `@beisen` `specificRules` 中固定时段面试邀约的现场面试会议室防漏订与 `confirmNoMeetingRoom: true` 规则。 |
| `packages/dsh-plugin-recruiting/tests/beisen-service.test.ts` | 新增 Item #614 定向单测（完整三元组放行、漏传会议室拦截、半截三元组与非法 GUID/方式错配 fail-closed 拦截、显式 `confirmNoMeetingRoom: true` 放行与 `meetingRoomNotice` 提醒且不污染请求体、`EditSingleInterview` 兼容、视频/电话面试回归不受影响、`recruit_beisen_call` 端到端接线、59/59 工具数与 `@xs tools.deny=59/59`、冻结 JSON SHA-256 零变动、手册口径断言）；同步为原有 3 处 `interviewWayId: 1` HITL 测试用例补传 `confirmNoMeetingRoom: true`。 |
| `packages/dsh-plugin-recruiting/tests/beisen-control-4bugs-regression.test.ts` | 补充验证字符串化 `{"body": ...}` 包装下的现场面试同样触发 `BEISEN_MEETING_ROOM_CONFIRMATION_REQUIRED`（0 网络），并为原 HITL 回归用例补传 `confirmNoMeetingRoom: true`。 |
| `packages/dsh-plugin-recruiting/eval/beisen-eval-suite.ts` | 为 `E-BS-07` 原 `interviewWayId: 1` HITL 评测用例补传 `confirmNoMeetingRoom: true`。 |

---

## 四、验证结果

1. **定向 Vitest 单测**：7 个测试文件 / **58/58 用例全部通过**（`beisen-service.test.ts`、`beisen-control-4bugs-regression.test.ts`、`beisen-proxy-transport.test.ts`、`beisen-interview-readback.test.ts`、`beisen-offer-protocol.test.ts`、`beisen-web-protocol.test.ts`、`item-238-ux-and-zp-soul.test.tsx`）。
2. **ESLint**：改动涉及的 5 个 `.ts` 文件 `--max-warnings 0` 全部通过（0 errors / 0 warnings）。
3. **构建**：`packages/dsh-plugin-recruiting` 执行 `npm run build`（`tsc -p tsconfig.build.json && node scripts/build-client.mjs`）通过，产物 `dist/client.js`（1143.9 kB）+ `dist/recruiting.css`（150.3 kB）+ 完整宿主 `dist/` 编译零报错。
4. **安全审计**：`bash scripts/security-audit.sh` -> `ALL CHECKS PASSED (0 findings)`。
5. **冻结资产 SHA-256 核验（零变动）**：
   - `recruitment_workflows.json`: `3b9a980348b2adad0c6c4a58156823463460833c998359b6646487d4867e64f2`
   - `recruitment_readonly.json`: `4dab344c3d20509a408988d562cc2196aea66e88ade723d68f2270ac3a2cb702`
6. **工具数与 `@xs` 隔离核验**：`ALL_RECRUITING_TOOL_NAMES = 59`，`buildRecruitingDshToolSpecs = 59`，`@xs tools.deny = 59`（零增删）。

---

## 五、Gate 3 待审批与热挂范围

- **当前状态**：已完成本地独立提交，**未 `git push`，未热挂任何本机或远端 HR 设备**，等待主人 Gate 3 审批。
- **批准后建议热挂范围（极简最小面，零侵入）**：
  1. `packages/dsh-plugin-recruiting/dist/`（更新宿主机 `beisen-service.js` 与 `dsh-plugin.js` 代码级护栏与工具参数）；
  2. `presets/skills/beisen-flow-manual/SKILL.md`（必挂：全员 `@beisen` 流程手册生效）；
  3. 可选同步：`presets/skills/zp-dispatch-playbook/SKILL.md`（`@zp` 派单口径）与 `presets/bots-team.json`（新装/重建 Bot 预设）。
- **给主人的决策参考**：如需彻底实现「北森约面自动占钉钉会议室」，需由北森/钉钉管理员在北森后台完成「第三方钉钉会议室账号与面试地点绑定」（使 `GetInterviewLocationList` 的 `meetingRooms` 返回真实三元组）；绑定完成后，本护栏将自动要求传入完整三元组，无需再改代码。
