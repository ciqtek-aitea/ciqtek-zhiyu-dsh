# 校准台同平台多账号全链路区分 — 技术方案与 Eval 规格（Stage 2 Tech Spec）

- **文档版本**：v1.0（Gate 2 待审）
- **关联任务**：Item #369（桌面端 `@ciqtek/dsh-plugin-recruiting` + 移动端 Flutter `apps/mobile` `v1.2.10+17`）
- **上游基准**：
  - PRD：`docs/01-calibration-multi-account-prd.md`（Gate 1 已批准）
  - UI/UX 规范：`docs/01.5-calibration-multi-account-ui-spec.md`（Gemini 主笔，主人已确认定稿）
  - 双端高保真交互原型：`docs/prototype-calibration-multi-account/index.html`
- **边界声明**：本方案仅修改 `packages/dsh-plugin-recruiting/` 与 `apps/mobile/`；`patches/`、`services/relay-gateway/`、`recruiting-skills`、`ciqtek-italent-agent` 均为 **0 字节改动**，不新增任何 Bot 工具（`@xs 58/58` 隔离基线零变化）。

---

## 1. 代码深审结论与根因清单（Read-Only Audit Findings）

除 PRD 已列出的 6 类界面与前端盲区外，本次只读源码深审在 Host 存储投影层、客户端选择/写回层与移动端模型层额外定位了 **7 处深层隔离缺陷**（若仅改 UI 仍会触发跨号吞人或写串）：

| 编号 | 模块与源码位置 | 现状缺陷 | 多账号真实后果 |
|---|---|---|---|
| **A-1** | `packages/dsh-plugin-recruiting/src/host/services/capture-batch-store.ts` (`L1728-1745`, `L1938-1948`, `L2003`, `L2147`, `L2228-2238`) | `toPoolEntryKey(entry.platform, entry.uid)` 与 `resolveCanonicalKey(platform, uid)` **未传入 `accountId`**；`liveByBatchId` 与 `uncoveredGroups` 分组键亦缺 `accountId` | 同一 `uid` 出现在 `boss:default` 与 `boss:slot2` 两批次时，`canonicalMap` 直接覆盖、`latest_wins` 静默隐藏先到账号记录，`totalUniqueCandidates` 少计；`running` 批与 `legacy_inferred` 批可能跨号合并 |
| **A-2** | `packages/dsh-plugin-recruiting/src/host/http-api.ts` (`filterAndProjectCaptureBatches`, `L723`, `L897`) | `humanJudgmentByKey`、`unreviewedKeys` 与 `uniqueFilteredKeys` 均按 `${platform}:${c.uid}` 去重 | 桌面 `GET /api/recruiting/batches` 与移动 `GET /recruiting-mobile/batches` 的 `totalUniqueCandidates`、`unreviewedCount`、`humanCounts` 在同平台跨号同人时统计漏人 |
| **A-3** | `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts` (`updateCandidateCalibration` `L4636`, `resolveIndexEntry` `L5484`, `getTalentPoolCandidate` `L5590`, `resolveArchivedAttachment` `L5953`) + `http-api.ts` (`patchCandidateBodySchema` `L222`, `pushBatchBodySchema` `L232`) | 写盘键 `toPoolEntryKey(platform, uid, accountId)` 已支持 `accountId`，但**读/改/附件检索入口均未接收 `accountId`**；`patchCandidateBodySchema` 与 `pushBatchBodySchema` 未透传 `accountId` | 当 `boss:default:uid` 与 `boss:slot2:uid` 同时存在时，对副号执行改判、看详情、看附件或推知遇，会优先命中 `boss:default:uid`，导致跨号写串 |
| **A-4** | `packages/dsh-plugin-recruiting/src/host/services/recruiting-mobile-bridge.ts` (`L70-86`, `L445-463`) + `src/host/index.ts` (`L546-557`) | `RecruitingMobileBridge` 未注入 `ChannelSessionCoordinator`，`/recruiting-mobile/batches` 未输出 `configuredAccounts` 且未做实名回填 | 手机端无法获知真实多号槽位（含 0 人/未登录副号）与实时登录实名 |
| **A-5** | `packages/dsh-plugin-recruiting/src/client/lib/review-utils.ts` (`L346-394`, `L936-958`) + `RecruitingReviewTab.tsx` (`L190`, `L865-884`, `L972-1022`) + `Modals.tsx` (`L30`, `L787`) | `dedupeCandidatesByUid` 按 `c.uid`、`countUniqueCandidatesInBatches` 按 `platform:uid`、`groupCandidatesByRoundForPush` 与 `buildDirectPushRoundId` 均缺 `accountId`；勾选集合 `selectedUids` 仅存裸 `uid` | 前端列表吞掉第二账号同人卡片；勾选副号候选人会同时勾选主号同人；直接推知遇会把同平台两账号同岗位混进同一个 `direct-push-boss-*` 批次 |
| **A-6** | `packages/dsh-plugin-recruiting/src/client/lib/calibration-utils.ts` (`aggregateUnifiedJobs` `L187-209`, `computeAccountFilterOptions` `L377-404`) + `CalibrationDiffDrawer.tsx` (`L1095`) + `JobPromptsModal.tsx` (`L595-621`) | 多账号检测仅扫描已有岗位数据、不消费 `configuredAccounts`；`CalibrationDiffDrawer` 仅在 `railSection === 'active'` 渲染账号条；`JobPromptsModal` 全程缺失账号筛选条、单号同步参数与手动建岗账号选择器 | 副号刚添加（0 岗/未登录）时抽屉与弹窗完全看不到副号；切到「过往标准库」账号条消失且卡片无账号标；弹窗同步忽略所选账号 |
| **A-7** | `apps/mobile/lib/core/recruiting_models.dart` (`L358`, `L609`, `L732`, `L789`) + `lib/state/recruiting_state.dart` (`L263`, `L347`, `L395`) + `lib/ui/candidate_resume_page.dart` (`L400-406`) | 模型完全未解析 `accountId / accountLabel / accountName / configuredAccounts`；`seenUids.add(c.uid)`、`findCandidate(uid)`、`_sessionQueueUids` 均按裸 `uid` 定位 | 移动端不仅看不见账号归属，当同平台两号触达同人时点击副号卡片可能打开/改判主号记录 |

---

## 2. 跨端数据契约与实名投影规范（Host & Bridge）

### 2.1 统一共享类型（`packages/dsh-plugin-recruiting/src/shared/types.ts`）

新增纯投影结构 `ConfiguredAccountProjection`（只读、零 PII 泄露、前后端与移动端同源）：

```ts
export interface ConfiguredAccountProjection {
  platform: PlatformId
  accountId: string
  /** Slot alias configured by HR (e.g. '主账号', '华东副号'). */
  accountLabel: string
  /** True when HR explicitly renamed the slot label. */
  labelCustomized?: boolean
  /** Live or cached verified recruiter real name (e.g. '陈帆', '孙雨若'), null if unknown. */
  accountName: string | null
  /** Deterministic resolved display name following PRD §3.1 + same-platform homonym disambiguation. */
  displayName: string
  isDefault: boolean
  /** Live session state from ChannelSessionCoordinator ('logged_out' | 'human_gui' | 'ai_running' | ...). */
  state: ChannelControlState
}

export type ConfiguredAccountsByPlatform = Partial<Record<PlatformId, ConfiguredAccountProjection[]>>
```

在现有响应与实体类型上**纯增量**补充可选字段（100% 向后兼容旧客户端与既有测试）：

- `CaptureBatchListResponse`（`types.ts` `L669`）：新增 `configuredAccounts?: ConfiguredAccountsByPlatform`
- `JobPromptListResponse`（`types.ts` `L1676`）：新增 `configuredAccounts?: ConfiguredAccountsByPlatform`
- `CaptureBatchView`（`types.ts` `L642`）与 `ReviewCandidate`（`types.ts` `L529`）：新增 `accountName?: string | null`、`accountDisplayName?: string | null`（保留既有 `accountId`、`accountLabel`）
- `HistoricalStandardEntry`（`types.ts` `L1442`）与 `JobPromptRecord` / `AvailableJobOption`：已有 `accountId / accountLabel / accountName`，只读投影层统一补齐 `accountName` 与消歧后的 `accountDisplayName?: string | null`

### 2.2 账号展示名解析与同平台重名消歧算法（纯确定性、0 Token）

新建共享纯函数模块 `packages/dsh-plugin-recruiting/src/shared/account-display.ts`（Host 与 Desktop Client 共用；Mobile Dart 端 1:1 镜像）：

1. **规范化槽位 ID**：`normalizeAccountId(accountId?: string | null): string` → `trimmed || 'default'`。
2. **基础名解析优先级（PRD §3.1 / UI Spec §2.1）**：
   - 第 1 优先：`accountName?.trim()`（实时或持久化实名，如 `陈帆`、`孙雨若`）；
   - 第 2 优先：`accountLabel?.trim()`（排除空字符串；若 `accountId === 'default'` 且 `accountLabel` 为空则落第 3 级；若为副号且 `accountLabel` 非空如 `华东副号` 则采用）；
   - 第 3 优先：`accountId === 'default' ? '主账号' : accountId`。
   - *注*：当 `labelCustomized === true` 时是否仍以实名优先？严格按 PRD §3.1 唯一口径：`accountName > accountLabel > default("主账号")/accountId`；若两个槽位同平台实名相同（罕见），自动触发第 3 步消歧。
3. **同平台重名消歧（Homonym Disambiguation）**：
   - 对同一 `platform` 下全部已配置槽位计算基础名 `baseName`；
   - 若某 `baseName` 出现次数 `>= 2`：对冲突槽位追加括号短后缀：
     - 优先使用与 `baseName` 不同的 `accountLabel`（如 `陈帆(华东副号)`）；
     - 否则使用槽位标识（`isDefault ? '主账号' : accountId`，如 `陈帆(主账号)` vs `陈帆(slot2)`）。
4. **平台+账号紧凑拼装**：
   - 单平台上下文（已锁定某平台）：显示 `displayName`（如 `陈帆`、`副号2`）；
   - 跨平台上下文（如 `全部` 视图、顶栏下拉、候选人卡片、抽屉标题、移动端 Tab 2）：显示 `${platformShortLabel(platform)}·${displayName}`（使用中点 `·`，**无多余空格**，严格对齐原型 `BOSS·陈帆`、`BOSS·副号2`、`智联·孙雨若`）。
5. **多账号模式触发判定（配置驱动 + 数据兜底，PRD §3.2）**：
   ```ts
   export function isMultiAccountPlatform(
     platform: PlatformId,
     configuredAccounts?: ConfiguredAccountsByPlatform | null,
     observedAccountIds?: ReadonlySet<string> | readonly (string | null | undefined)[]
   ): boolean
   ```
   满足以下任一条件即返回 `true`：
   - `(configuredAccounts?.[platform]?.length ?? 0) >= 2`（**即使副号 0 岗、0 人或 `state === 'logged_out'` 亦立即生效**）；
   - `observedAccountIds` 中存在 `normalizeAccountId(id) !== 'default'`，或去重后不同 `accountId` 数量 `>= 2`。

### 2.3 Host 统一投影器（只读投影，零破坏历史磁盘数据）

新增轻量辅助模块 `packages/dsh-plugin-recruiting/src/host/services/configured-accounts-projector.ts`：

1. **`buildConfiguredAccountsSnapshot({ configStore, coordinator })`**：
   - 读取 `enabledPlatforms = configStore.getEnabledPlatformsSync()`（严格尊重各 HR 机 Group A/B 隐藏平台策略，绝不泄露禁用平台槽位）；
   - 读取 `allSlots = await configStore.listAllAccountSlots()`；
   - 对每个已启用平台按配置顺序映射每个 `ResolvedChannelAccountSlot`：
     - 从 `coordinator?.getStatus(platform, slot.accountId)` 读取实时 `state`（无 coordinator 时降级为 `'human_gui'` 或从 slot 状态推断）与实时 `accountName`；
     - 结合同平台重名消歧生成 `ConfiguredAccountProjection[]`；
   - 返回 `ConfiguredAccountsByPlatform`。
2. **`enrichBatchesWithAccounts(response, configuredAccounts)`**：
   - 遍历 `response.batches` 与每个 `batch.candidates`（浅拷贝投影，**不回写磁盘**）：
     - 以 `(batch.platform, normalizeAccountId(batch.accountId))` 查找 `ConfiguredAccountProjection`；
     - 批次与候选人统一回填：若缺 `accountId` 且该平台处于多账号态则保持原值并在投影上补 `accountName` / `accountLabel` / `accountDisplayName`（若已有实名优先用实时 `slot.accountName`，回退记录自身 `accountName` / `accountLabel`）；
     - 顶层挂载 `configuredAccounts`。
3. **`enrichJobPromptsWithAccounts(payload, configuredAccounts)`**：
   - 对 `items`、`availableJobs`、`historicalStandards`、`archivedJobs` 统一只读回填 `accountName`、`accountLabel`、`accountDisplayName`，顶层挂载 `configuredAccounts`。
4. **三个核心 API 接入点**：
   - `GET /api/recruiting/batches`（`http-api.ts` `L1519`）：无论 `hasFilterQuery` 真假，均附带 `configuredAccounts` 并执行实名回填；
   - `GET /api/recruiting/job-prompts` 与 `POST /api/recruiting/job-prompts/sync-jobs`（`http-api.ts` `L2444`, `L2517`）：均附带 `configuredAccounts` 并对 `items` / `availableJobs` / `historicalStandards` / `archivedJobs` 执行实名回填；
   - `GET /recruiting-mobile/batches`（`recruiting-mobile-bridge.ts` `L445`）：在 `host/index.ts` `L546` 向 `RecruitingMobileBridge` 注入可选依赖 `coordinator?: ChannelSessionCoordinator`，`GET /recruiting-mobile/batches` 复用同一 `buildConfiguredAccountsSnapshot` + `enrichBatchesWithAccounts`，保证桌面与移动端 100% 同口径；当旧单测未传 `coordinator` 时仍基于 `configStore.listAllAccountSlots()` 正常工作（`state` 缺省回退 `'human_gui'`）。

---

## 3. 全链路 `platform:accountId:uid` 隔离与防风控审计

### 3.1 统一隔离键契约

全栈（Host / Desktop Client / Mobile Flutter）候选人唯一身份键统一升级为：

```text
candidateAccountKey = `${platform}:${normalizeAccountId(accountId)}:${uid}`
```

**历史兼容红线**：
- 任何缺失 `accountId`、为 `null` 或空串的历史记录，在内存归一化时视为 `'default'`；
- 磁盘存储格式（`talent-pool/index.json` 中主账号键 `${platform}:${uid}`、副账号键 `${platform}:${accountId}:${uid}`；`capture-batches.json` 旧批次）**不执行破坏性迁移**，读写全部兼容旧键。

### 3.2 逐路径隔离改造清单

| 路径 | 涉及文件 | 改造设计 | 向下兼容与安全护栏 |
|---|---|---|---|
| **1. 批次聚合与 `latest_wins` 去重** | `src/host/services/capture-batch-store.ts` (`L1720-2564`) | `resolveCanonicalKey(platform, uid, accountId)` 与 `registerPoolAlias(platform, alias, key, accountId)` 统一传 `accountId`（利用 `toPoolEntryKey(platform, uid, accountId)`）；`liveByBatchId` 匹配与 `uncoveredGroups` 分组键均加入 `normalizeAccountId(accountId)`；`legacyBatches` 回填批次与成员的 `accountId / accountLabel`；跨平台去重（L2467）保留跨平台比对，同平台不同 `accountId` 不触发跨平台误报 | 旧无 `accountId` 记录均归 `'default'`，生成与现版完全一致的 `platform:uid` 键，历史批次号与去重行为零漂移 |
| **2. HTTP 批次筛选与人数统计** | `src/host/http-api.ts` (`filterAndProjectCaptureBatches`, `L722-732`, `L894-898`) | `humanJudgmentByKey`、`unreviewedKeys` 与 `uniqueFilteredKeys` 全部改用 `${plat}:${normAccId}:${c.uid}` | 单账号平台仅 `'default'`，结果与现版 100% 一致；多账号同平台同 `uid` 两记录均保留且 `totalUniqueCandidates` / `unreviewedCount` / `humanCounts` 准确计为 2 |
| **3. 留痕库定位、改判、详情与附件** | `src/host/services/talent-pool-store.ts` (`resolveIndexEntry`, `findMatchingEntryKeyInIndex`, `updateCandidateCalibration`, `getTalentPoolCandidate`, `resolveArchivedAttachment`, `resolveArchivedOnlineResumeExport`) + `http-api.ts` + `recruiting-mobile-bridge.ts` | 上述方法新增可选 `accountId?: string | null` 参数；当传入 `accountId` 时优先精确查找 `toPoolEntryKey(platform, uid, accountId)`，未命中再安全回退同平台单记录兼容；`patchCandidateBodySchema` 新增可选 `accountId?: string`；`GET /api/recruiting/talent-pool/:uid`、`GET .../attachment`、`GET .../online-export` 及对应 `/recruiting-mobile/*` 路由支持可选 `?accountId=` 查询参数；`captureBatchStore.updateMemberReview` 新增可选 `accountId` 并在 `batchId` 缺省时按 `(platform, accountId)` 优先匹配 | 旧客户端不传 `accountId` 时行为与现版 100% 等价；新双端传 `accountId` + `batchId` 时副号改判/详情/附件绝不串写主号 |
| **4. 推知遇分组、直推轮次与账号归属** | `src/client/lib/review-utils.ts` (`groupCandidatesByRoundForPush`, `buildDirectPushRoundId`, `dedupeCandidatesByUid`, `countUniqueCandidatesInBatches`) + `http-api.ts` (`pushBatchBodySchema`, `buildHostDirectPushRoundId`) + `zhiyu-push-service.ts` + `RecruitingReviewTab.tsx` + `Modals.tsx` | `dedupeCandidatesByUid` 内部去重键改为 `${c.platform ?? ''}:${normalizeAccountId(c.accountId)}:${c.uid}`；`countUniqueCandidatesInBatches` 改为 `${platform}:${normalizeAccountId(c.accountId ?? batch.accountId)}:${c.uid}`；`buildDirectPushRoundId(platform, jobTitle, accountId?)` 与 `buildHostDirectPushRoundId` 对 `default` 保持 `direct-push-${platform}-${suffix}` 不变，对非 `default` 槽位追加短安全段 `direct-push-${platform}-${safeAcc}-${suffix}`；`groupCandidatesByRoundForPush` 分组键改为 `${roundId}::${plat}::${normAccId}` 并输出 `accountId` / `accountLabel` / `accountName`；`pushBatchBodySchema` 新增可选 `accountId`、`accountLabel` 并透传给 `ZhiyuPushService.executePushForHttp`；客户端勾选集与 `PushPreviewModal.selectedCandidates` 升级为 `candidateAccountKey`（保留旧 `uid` 查找兼容） | 跨账号同 `uid` 可独立勾选、独立推送、各自携带原号 `accountId` 与实名归属；`default` 槽位 `direct-push-*` ID 格式零破坏 |
| **5. 岗位同步与防风控串行不变量** | `src/host/http-api.ts` (`runLiveJobsSync`, `L2215-2440`) + `src/host/guard-policy.ts` (`L2044-2052`) | 保持「跨平台 `Promise.all` 并行、同平台多槽位 `for (const slot of slots)` 严格串行」防风控红线零变动；单槽位同步（传入 `platform + accountId`）前若 `status.state === 'logged_out'`，直接返回清晰中文扫码引导（`"${platformShort}·${displayName} 尚未登录，请先在左侧「${platformFull}」页签切换至该账号扫码登录后再同步。"`），且 `reconcileLiveJobs` 严格限定 `(syncPlatform, slot.accountId)`，绝不误将同平台其他槽位在招岗标记为 `offline` | 保留既有 `guard-policy.ts` 的 `logged_out` 拦截和 `skipOfflineReconcile: truncated` 保护，绝不放宽任何防风控节拍或禁写岗位红线 |
| **6. 原号回聊与会话归属校验** | `ReviewWorkbench.tsx` + `RecruitingReviewTab.tsx` + `account-resolver.ts` | 候选人卡片/右侧顶栏展示原号归属徽标；回聊/聚焦对话与交接指令（`buildBotHandoffCommand`）携带明确的 `(platform, accountId, displayName)` 参数，配合后端 `resolveChannelAccount`（Tier 1 显式 `account` / Tier 2.5 `candidateOwnerAccountIds`）确保原号回聊绝不串号 | `isWriteChannelTool` 的 `ACCOUNT_DISAMBIGUATION_REQUIRED` 强拦截保持原样 |

---

## 4. 桌面端 6 处全入口 1:1 实现方案（对齐 Gemini UI Spec）

### 4.1 共享账号徽标组件与样式（复用 `tokens.css` 零新增随机色）

在 `packages/dsh-plugin-recruiting/src/client/styles/recruiting.css` 中新增 `.er-acc-badge`、`.er-acc-dot`、`.er-acc-pill` 样式类，**100% 绑定 `tokens.css` 既有 4 平台语义色变量**（`--plat-boss-*`、`--plat-zhilian-*`、`--plat-liepin-*`、`--plat-51job-*`）与 `--status-warning*`：

- **主账号（`default`）**：实心圆点 `5px`（`background: currentColor`）+ `1px solid var(--plat-*-border)` + `var(--plat-*-bg)`；
- **副账号（`slot2+`）**：空心环点 `5px`（`background: transparent; border: 1.4px solid currentColor`）+ `1px dashed var(--plat-*-border)` + `color-mix(in srgb, currentColor 8%, transparent)`；
- **未登录槽位（`state === 'logged_out'`）**：中性底 `var(--bg-inset)` + 虚线边框 `var(--border-strong)` + 琥珀环点与 `未登录` 轻字（`var(--status-warning)`），选中态切 `var(--status-warning-bg)` / `var(--status-warning-border)`；
- **单账号平台**：隐藏 `.er-acc-dot`，保持既有简洁平台徽标风格；二级账号条直接不渲染（`0px`）。

提取轻量纯组件 `AccountAttributionBadge.tsx`（放于 `packages/dsh-plugin-recruiting/src/client/components/`），供全部 6 处入口复用，杜绝样式漂移。

### 4.2 状态与数据流接入（`RecruitingReviewTab.tsx` & `dsh-client-plugin.tsx`）

1. `RecruitingReviewTab.tsx`：
   - 新增 `configuredAccounts` 状态（`ConfiguredAccountsByPlatform`），由 `GET /api/recruiting/batches` 与 `GET /api/recruiting/job-prompts` 响应自动更新（并支持在仅有 `listChannelAccounts` 时兜底回填）；
   - 将 `configuredAccounts` 透传给 `ReviewWorkbench`、`CalibrationDiffDrawer`、`JobPromptsModal`；
   - 新增 `onFocusChannelSlot?: (platform: PlatformId, accountId?: string) => void` 回调：在 `dsh-client-plugin.tsx`（`L625-674`）通过现有 `navState.layout.selectPanel(RECRUITING_CHANNEL_{PLATFORM}_PANEL_ID)` 跳转至对应左侧招聘平台页签，支撑未登录副号空态的「前往 `BOSS·副号3` 扫码」按钮。
   - `handleUpdateCandidate` 新增接收候选人 `accountId`（从选中 `batchId` 或候选人对象提取）并随 `PATCH /api/recruiting/talent-pool/:uid/calibration` 一并发送；`handleConfirmPush` 透传 `group.accountId` / `group.accountLabel`；`handleOpenJobPromptsModal` 支持带 `(jobTitle, platform, tab, accountId)` 打开抽屉并锁定该账号。

### 4.3 桌面端 6 处入口逐一映射

| 入口 | 目标文件 | 精确实现规格（1:1 对齐 Gemini Spec §4.1–§4.6） |
|---|---|---|
| **入口 1：顶栏「按岗位筛选」下拉框** | `ReviewWorkbench.tsx` (`L564-610`, `L1522-1561`) + `review-utils.ts` (`computeJobTitleOptions`, `filterReviewCandidates`) | `computeJobTitleOptions(candidates, configuredAccounts)` 升级返回 `{ key, jobTitle, platform?, accountId?, displayPrefix?, count, isScoped }`：多账号平台下按 `(platform, accountId, jobTitle)` 独立拆项，`value` 编码为 `__scoped__:${platform}|${accountId}|${jobTitle}`，展示 `[BOSS·陈帆] 硬件工程师 (6)` / `[BOSS·副号2] 硬件工程师 (4)`；已下架分区展示 `[已下架 · BOSS·陈帆] 精密光电测试工程师 (1)`；单账号平台保持原简洁文案 `高级测试工程师 (3)`。选中多账号岗位选项时联动同步 `platform` + `accountId`，`ZhiyuAccuracyStrip` 同步按 `(platform, accountId, jobTitle)` 精确统计。 |
| **入口 2：顶栏「按抓取批次筛选」下拉框** | `ReviewWorkbench.tsx` (`L1581-1605`) + `review-utils.ts` (`formatBatchOptionLabel`) | `formatBatchOptionLabel(batch, nowMs, configuredAccounts)`：当 `isMultiAccountPlatform(batch.platform, configuredAccounts, ...)` 为真时，将原 `platformShortLabel(batch.platform)` 替换为 `BOSS·陈帆` / `BOSS·副号2`（含进行中 `running` 批次提示）；单账号平台保持现版 `#12 · 昨天 · 猎聘 · 高级测试工程师 (3人)`。 |
| **入口 3：左侧「账号筛选条」+ 0 人/未登录空态** | `ReviewWorkbench.tsx` (`L612-652`, `L2035-2077`, 列表空态区) + `review-utils.ts` (`ReviewFilterState`) | 废弃旧的“仅 `platform !== 'all'` 且凑齐 `>=2` 候选人账号才显示”逻辑，升级为 **配置驱动**：<br>• 平台分段条：对多账号平台渲染 `4px` `.er-seg-multi-dot` 轻指示点；<br>• **单平台视图**（`filters.platform !== 'all'` 且该平台为多账号模式）：渲染 `er-account-filter-row`：`账号 \| 全部 N \| ● 陈帆 6 \| ○ 副号2 4 \| ○ 副号3 未登录`（横向可滚动 `min-height: 26px`，不撑高左栏，0 候选人槽位以 `0` `tabular-nums` 常显）；<br>• **`全部` 平台视图**（`filters.platform === 'all'` 且存在任意多账号平台）：**不再隐藏**，展示跨平台多账号胶囊条（仅列多账号平台槽位，不塞单号平台）：`账号 \| 全部 \| ● BOSS·陈帆 6 \| ○ BOSS·副号2 4 \| ○ BOSS·副号3 未登录 \| ● 智联·孙雨若 5 \| ○ 智联·华东副号 0`；点击任一胶囊直接锁定 `(platform, accountId)` 并同步高亮上方平台分段；<br>• **空态引导卡**：选中 `logged_out` 副号呈现琥珀提示卡 + `前往 BOSS·副号3 扫码`（调用 `onFocusChannelSlot`）与 `返回全部账号`；选中已登录但 0 候选人副号呈现就绪引导卡 + `同步 智联·华东副号 在招岗`（打开校准抽屉并锁定该账号）与 `返回全部账号`；<br>• **单账号模式**：所有平台均为单号且无非 default 数据时，账号条返回 `null`（`0px`）。 |
| **入口 4：候选人 3 行卡片 + 右侧简历阅读顶栏** | `ReviewWorkbench.tsx` (`L2505-2670`, `L2746-2865`) | • 候选人 3 行卡片第 1 行：将原有纯文本 `.er-cand-platform` 替换为 `<AccountAttributionBadge>`（多账号平台显示 `● BOSS·陈帆` / `○ BOSS·副号2`，单账号平台维持简洁平台标），严格维持 3 行高度不膨胀；同人跨号两张卡片以 `${batchId}::${platform}:${accountId}:${uid}` 独立渲染、独立勾选；<br>• 右侧 `er-stage-header`（`~42px`）：在候选人姓名旁展示 `11px` `<AccountAttributionBadge>`；改判按钮 Tooltip 标明「记入 `平台·账号 · 岗位` 画像样本」、推知遇按钮 Tooltip 标明「以 `平台·账号` 归属推送至知遇」；**不新增任何独立横向条带，右侧简历正文垂直占比保持 `84%–86%`（`>= 80%` 红线）**。 |
| **入口 5：岗位校准抽屉（`CalibrationDiffDrawer.tsx`）** | `CalibrationDiffDrawer.tsx` (`L138-320`, `L879-1215`, 卡片与右侧标题/复用区) + `calibration-utils.ts` (`aggregateUnifiedJobs`, `computeAccountFilterOptions`) | • `aggregateUnifiedJobs(items, availableJobs, configuredAccounts)` 与 `computeAccountFilterOptions` 全面接入 `configuredAccounts`（含 0 岗与 `logged_out` 槽位）；<br>• **双分区常显账号条**：移除 `railSection === 'active'` 限制，在 **「在招岗位」与「过往标准库」双分区**、且在 `platformFilter === 'all'`（跨平台多号快捷胶囊）与单平台视图下均按配置驱动展示账号筛选条，并联动过滤 `filteredJobs` 与 `filteredHistoricalStandards`；平台计数严格跟随当前分区（修复过往库计数）；<br>• **双分区卡片与右侧标题徽标**：在招岗卡片、过往标准库卡片第 2 行及右侧编辑区主标题旁统一渲染 `<AccountAttributionBadge>`；同名岗位按 `(platform, accountId, normTitle)` 拆分独立维护；<br>• **动态单号同步按钮**：未限定显示 `同步全部在招岗`；选平台未选号显示 `同步 BOSS 全部账号`（Tooltip 注明同平台串行防风控）；选定具体账号显示 **`同步 BOSS·副号2`** 并仅同步该槽位；若选中 `logged_out` 副号，点击弹出中文扫码引导并支持空态内一键跳转扫码；<br>• **跨账号安全复用**：为副号未配置在招岗推荐过往标准库或同平台其他账号已校准标准，显式标出来源账号（`来自 ● BOSS·陈帆 · v3`），深拷贝复用通过现有 `POST /api/recruiting/job-prompts/bind-from-history`（复用 `job-prompt-store.ts` `L1694-1704` 安全阀），**强制 `autoPushConfig.enabled = false` 与 `calibrationStatus = 'calibrating'`**。 |
| **入口 6：独立「岗位提示词」弹窗（`JobPromptsModal.tsx`）** | `JobPromptsModal.tsx` (`L38-155`, `L545-750`, `L770-980`) | 与 `CalibrationDiffDrawer` 100% 视觉同源：<br>• `onSyncLiveJobs` 签名扩展为 `(platform?: PlatformId, accountId?: string) => Promise<void>`；<br>• 左栏在招/过往双分区均渲染配置驱动账号筛选条（单账号平台自动隐藏 `0px`），同步按钮动态显示 `同步 BOSS·副号2 岗位`（未登录副号点击给中文扫码提示）；<br>• 列表在招/过往卡片与右侧编辑主标题统一带 `<AccountAttributionBadge>`；<br>• 点击 `新增岗位` 时，若当前平台为多账号模式，表单内联展示「归属账号」下拉框（默认预选当前已选账号槽位，选「全部」时默认 `default` 主账号，允许切至副号），提交 `buildAccountScopedJobKey` + `accountId/accountLabel/accountName`；保存提示明确标出 `已保存 BOSS·副号2 · 岗位名 提示词`。 |

---

## 5. 移动端 Tab 2 校准台架构与发版方案（Mobile `v1.2.10+17`）

### 5.1 Android + iOS 同步版本号规划（`1.2.9+16` → `1.2.10+17`）

只读审计确认 4 处版本文件关联机制如下：
- `apps/mobile/pubspec.yaml` (`L19`)：当前 `version: 1.2.9+16` → 升级为 **`version: 1.2.10+17`**；
- `apps/mobile/android/app/build.gradle.kts` (`L35-36`)：已绑定 `versionCode = flutter.versionCode`、`versionName = flutter.versionName`（自动继承 `17` / `1.2.10`，无需硬编码改动）；
- `apps/mobile/ios/Runner/Info.plist` (`L26-27`, `L43-44`)：已绑定 `$(FLUTTER_BUILD_NAME)` / `$(FLUTTER_BUILD_NUMBER)`（自动继承 `1.2.10` / `17`）；
- `apps/mobile/ios/Runner.xcodeproj/project.pbxproj` (`L555`, `L766`, `L791`)：Runner Target 的 `CURRENT_PROJECT_VERSION = "$(FLUTTER_BUILD_NUMBER)"` 与 Flutter xcconfig 联动（构建验证阶段将核验 `Info.plist` 产物中的 `CFBundleShortVersionString == 1.2.10` 且 `CFBundleVersion == 17`）。
- **发版门禁（Stage 4 执行）**：严格同步构建并验签 Android APK + iOS IPA（`v1.2.10+17`），更新公网 `version.json`（保留 `v1.2.9+16` 回滚包）。

### 5.2 数据模型与旧桌面端容错解析（`apps/mobile/lib/core/recruiting_models.dart`）

1. **新增 `RecruitingConfiguredAccount`**：
   ```dart
   class RecruitingConfiguredAccount {
     const RecruitingConfiguredAccount({
       required this.platform,
       required this.accountId,
       this.accountLabel = '',
       this.accountName,
       this.displayName = '',
       this.isDefault = false,
       this.state = 'human_gui',
     });
     // parse() 容错：缺失或非法字段返回 null / 安全默认值，永不抛异常
     bool get isLoggedOut => state == 'logged_out';
     String get slotKey => '$platform:$accountId';
     String resolvedDisplayName({required bool zh}); // 镜像 PRD §3.1 优先级
   }
   ```
2. **扩展既有模型（全可选字段，100% 兼容旧桌面端 JSON）**：
   - `RecruitingCandidateCard`：新增 `accountId`、`accountLabel`、`accountName`、`accountDisplayName`；新增计算属性 `String get normalizedAccountId => (accountId ?? '').trim().isEmpty ? 'default' : accountId!.trim();` 与 `String get accountScopedKey => '$platform:$normalizedAccountId:$uid';`；`parse()` 从候选人 JSON 解析并支持继承 `fallbackAccountId` / `fallbackAccountLabel` / `fallbackAccountName` / `fallbackAccountDisplayName`。
   - `RecruitingBatch`：新增 `accountId`、`accountLabel`、`accountName`、`accountDisplayName` 并在 `parse()` 中向下传给子候选人。
   - `RecruitingBatchesResponse`：新增 `Map<String, List<RecruitingConfiguredAccount>> configuredAccounts`（默认 `const {}`）；`parse()` 容错解析 `data['configuredAccounts']`，**`seenUids` 改为 `seenAccountKeys.add(c.accountScopedKey)`** 修复跨号未审计数吞人。
   - `CalibrationUpdateRequest` & `ZhiyuPushRequest`：新增可选 `String? accountId`（`ZhiyuPushRequest` 同步可选 `String? accountLabel`、`String? account`），仅在非空时写入 `toJson()`，**向旧版桌面端提交时完全兼容（Zod 默认剥离未知字段）**。
3. **旧桌面端降级策略（UI Spec §5.4）**：
   - 当旧版桌面端未返回 `configuredAccounts` 时：移动端依据批次/候选人中观测到的 `accountId` 自动推断——若仅有 `default`/空值，则 `hasMultiAccount == false`，静默降级为单账号简洁模式，零报错、零提示条干扰；若观测到非 `default` 账号，则自动合成只读槽位以展示归属与筛选。

### 5.3 状态管理与离线缓存零破坏（`apps/mobile/lib/state/recruiting_state.dart`）

- `RecruitingFilter` 新增 `String accountKey = ''`（格式 `''` 或 `'$platform:$accountId'`）；`matches(c)` 当 `accountKey.isNotEmpty` 时精确校验 `c.platform == plat && c.normalizedAccountId == aid`；`hasActiveFilters` 纳入 `accountKey.isNotEmpty`。
- `RecruitingBatchesState` 新增 `Map<String, List<RecruitingConfiguredAccount>> configuredAccounts = const {}`：
  - 新增纯辅助方法 `bool isMultiAccountPlatform(String platform)` 与 `bool get hasAnyMultiAccountPlatform` 与 `List<RecruitingConfiguredAccount> get multiAccountSlots`；
  - `findCandidate(String uid, {String? platform, String? accountId, String? batchId})` 支持按 `(batchId, platform, accountId, uid)` 精确命中并向后兼容单 `uid` 调用；
  - `applyCalibration(...)` / `applyPushState(...)` 同样支持按 `platform + accountId` 精准更新目标账号卡片，绝不误改同平台另一账号同 `uid` 卡片。
- **离线缓存隔离不变**：`RecruitingBatchesNotifier` 缓存字段新增 `_cachedConfiguredAccounts`，严格绑定 `(computerId, oneIdSub, sessionEpoch)`，切换电脑/退出/会话轮换时同步清空；电脑离线时保留上次同步的 `configuredAccounts` 胶囊与卡片徽标，琥珀离线横幅（主 CTA 切「知遇」24×7）保持原样。

### 5.4 Tab 2 UI 与 360×800（1.0x / 1.15x）零溢出预算

- **零破坏范围**：`recruiting_hub_tab.dart` 顶栏 3 段胶囊（`校准台 | 知遇 | AI 电话`）与 `ComputerPill`、知遇 24×7 WebView 页、`beisen_ai_phone_view.dart` **零改动**。
- **新增共享组件 `_AccountAttributionBadge`（移动端，对齐 `theme.dart`）**：
  - 严格复用 4 平台语义色（明/暗主题自适应 `Brightness`）：BOSS 青绿 `#0F766E`/`#2DD4BF`、智联蓝 `#1D4ED8`/`#60A5FA`、猎聘橙 `#C2410C`/`#FB923C`、51job 紫 `#7E22CE`/`#C084FC`；
  - 主账号 `default`：`5px` 实心圆点 + 10% 底色 + 26% 实线边框；
  - 副账号 `slot2+`：`5px` 空心环点（`Border.all(width: 1.4)`）+ 6% 底色 + 轻描边（通过自定义轻虚线或浅描边 + 空心环点清晰区分）；
  - 未登录 `logged_out`：`cs.surfaceContainer` 底色 + `cs.outlineVariant` 描边 + 琥珀色 `未登录` 字样。
- **屏 1 `recruiting_batches_view.dart`**：
  1. `_FilterHeader`：仅当 `state.hasAnyMultiAccountPlatform` 为真时，在「搜索框 + 岗位下拉」下方、既有状态芯片条上方插入 **高度固定 `30px`** 的单行横向 `ListView(scrollDirection: Axis.horizontal)` 账号胶囊条（`全部账号` | `● BOSS·陈帆 6` | `○ BOSS·副号2 4` | `○ BOSS·副号3 未登录` | `● 智联·孙雨若 5`），全部胶囊 `maxLines: 1, softWrap: false`；单账号模式渲染 `SizedBox.shrink()`（`0px`）。
  2. 点击 `logged_out` 或 `0 人` 胶囊时，列表区展示简洁单卡空态（中文引导至电脑端左侧平台页签扫码/同步 + `查看全部账号` 按钮），手机端绝不提供扫码或槽位增删入口。
  3. `_BatchGroupSection`：多账号平台批次头在 `#14` 与 `Expanded(title)` 之间插入 `ConstrainedBox(constraints: BoxConstraints(maxWidth: 108), child: _AccountAttributionBadge(...))`（内部 `TextOverflow.ellipsis`），经 `360px` 在 `1.15x` 字体下核算：`32px padding + 32px #N + 108px badge + 52px count/arrow = 224px`，仍为岗位名保留 `>= 136px`（`>= 6~8` 汉字）可读宽度，**0 `RenderFlex overflow`**。
  4. `_CandidateListRow`：严格保持 **3 行布局**，仅将 Row 3 左侧首个 `_MiniTag(platform)` 在多账号平台下替换为 `_AccountAttributionBadge`，零新增行高。
- **屏 2 `candidate_resume_page.dart` & `zhiyu_push_sheet.dart`**：
  - `CandidateResumePage` 构造器支持保留 `initialCard` 的 `platform / accountId / batchId`，`_sessionQueue` 升级为记录 `(uid, platform, accountId, batchId)` 复合键，确保同人跨号上下翻页与详情拉取（`GET /recruiting-mobile/talent-pool/:uid?platform=...&accountId=...`）精准定位；
  - `_IdentityHero`（`L790`）：副标题改为 `Wrap(crossAxisAlignment: WrapCrossAlignment.center, spacing: 6, runSpacing: 4)` 嵌入紧凑 `_AccountAttributionBadge`（单账号平台保持原简洁文本）；
  - `ZhiyuPushSheet`（`zhiyu_push_sheet.dart`）：副标题在多账号平台下展示 `来源：BOSS·副号2 · 硬件工程师`，提交 `ZhiyuPushRequest` 时自动附带 `accountId`、`accountLabel` 与 `account`。
- **国际化（`apps/mobile/lib/l10n/app_zh.arb` & `app_en.arb`）**：
  - 增量添加 `recruitingAllAccounts`（`全部账号` / `All accounts`）、`recruitingAccountLoggedOut`（`未登录` / `Logged out`）、`recruitingAccountLoggedOutTitle`、`recruitingAccountLoggedOutBody`、`recruitingAccountEmptyTitle`、`recruitingAccountEmptyBody`、`recruitingViewAllAccounts`、`pushSourceAccountSubtitle`，运行 `flutter gen-l10n` 生成本地化类。

---

## 6. 零改动边界核验表（Zero-Byte Boundary Verification）

只读代码审计已逐项确认以下模块 **无需任何改动（0 字节 diff）**：

| 模块 / 仓库 | 审计结论 | 验证依据 |
|---|---|---|
| `patches/` | **0 字节改动** | `patches/dsh-desktop-recruiting-bridge.patch` 仅注册 Electron 桌面主进程桥与 `/api/recruiting/health` 探测，不解析 `/api/recruiting/batches` 或 `/api/recruiting/job-prompts` 响应体 |
| `services/relay-gateway/` | **0 字节改动** | 中继网关对 `/__dsh_bots/recruiting/*` 执行透明流式代理转发，不对 JSON 响应体做字段白名单裁剪 |
| `recruiting-skills` | **0 字节改动** | 渠道 CLI 工具协议不变，`channelJobsAllOnline` 与 `runWithAccountSlot` 已按槽位物理隔离 `stateRoot` / `workspaceDir` |
| `ciqtek-italent-agent` | **0 字节改动** | 知遇后端推送接口已有 `account` 字段，由 `ZhiyuPushService.resolveChannelAccount` 传入 `平台 · 账号实名` 即可 |
| Bot 工具集（`src/host/tools.ts`, `presets/bots-team.json`） | **0 新增工具，`@xs 58/58` 保持不变** | 本期全链路为确定性投影、筛选与隔离修复，零新增 LLM/Bot 工具，不触碰权限矩阵 |

---

## 7. Golden Eval 与测试门禁设计（`E-369-01` ~ `E-369-08`）

为防止“假通过”或视觉回归，制定 8 项端到端可自动验证的 Golden Eval 契约，覆盖 Host、Desktop Client、Mobile Flutter 与实机/Orca Browser 真实组件渲染证据：

| Eval ID | 测试层级 | 验收场景与精确断言 | 对应 AC |
|---|---|---|---|
| **E-369-01** | Vitest（Host：`capture-batch-store` + `http-api` + `talent-pool-store`） | **同平台跨号同人绝对不吞**：同一 `uid`（如 `cand_lin_haoran`）分别由 `boss:default` 与 `boss:slot2` 抓取并入批；断言 `CaptureBatchStore.listCaptureBatches`（`latest_wins`）与 `GET /api/recruiting/batches` 均返回 2 条独立记录、`totalUniqueCandidates === 2`、`unreviewedCount === 2`；对 `boss:slot2` 执行 `PATCH .../calibration`（带 `accountId: 'slot2'`）后断言 `boss:default` 记录完全未变 | AC 1 |
| **E-369-02** | Vitest（Host：`configured-accounts-projector` + `http-api` + `recruiting-mobile-bridge`） | **配置即显 + 实名回填 + 重名消歧 + 禁用平台隔离**：构造 BOSS 3 槽（`default` 实名陈帆、`slot2` 无实名别名副号2、`slot3` `logged_out`）、同平台重名 2 槽（均为 `陈帆`）、禁用 `51job`；断言 `/api/recruiting/batches`、`/api/recruiting/job-prompts`、`/recruiting-mobile/batches` 均输出一致的 `configuredAccounts`（不含 `51job`）、优先级 `accountName > accountLabel > default("主账号")/accountId`、重名自动消歧为 `陈帆(主账号)` / `陈帆(副号2)`，且磁盘原 JSON 零篡改 | AC 2, §3.1 |
| **E-369-03** | Vitest（Client Utils：`review-utils` + `calibration-utils`） | **去重、分组、岗位拆分纯函数回归**：断言 `dedupeCandidatesByUid`、`countUniqueCandidatesInBatches`、`groupCandidatesByRoundForPush`、`buildDirectPushRoundId` 对同 `uid` 不同 `accountId` 严格隔离；`computeJobTitleOptions` 将同名岗拆分为独立带前缀项；`aggregateUnifiedJobs` 在副号 0 岗时仍因 `configuredAccounts.boss.length >= 2` 激活多号模式 | AC 1, AC 2, AC 3 |
| **E-369-04** | Vitest + React Testing Library（`ReviewWorkbench` + `RecruitingReviewTab`） | **桌面审阅台入口 1–4 实测**：验证顶栏岗位下拉拆分 `[BOSS·陈帆] 硬件工程师` vs `[BOSS·副号2] 硬件工程师`、批次下拉含 `BOSS·陈帆`、左侧账号条在 `全部` 与单平台视图均渲染全部配置槽位（含 `0` 人与 `未登录` 空态引导卡）、候选人卡片与右侧顶栏主/副号徽标区分、单账号模式下账号条完全不存在（`0px`） | AC 2, AC 3, AC 4 |
| **E-369-05** | Vitest + React Testing Library（`CalibrationDiffDrawer` + `JobPromptsModal`） | **桌面抽屉 & 弹窗入口 5–6 实测**：验证在招岗位与**过往标准库双分区**均显示账号筛选条与卡片/标题徽标；选中 `BOSS·副号2` 时同步按钮文案变为 `同步 BOSS·副号2` 且仅调用 `onSyncLiveJobs('boss', 'slot2')`；选中 `logged_out` 副号点击同步弹出中文扫码指引；跨号深拷贝复用强制 `autoPushConfig.enabled === false`；弹窗「新增岗位」支持选择归属账号 | AC 2, AC 3, §3.3 |
| **E-369-06** | Vitest（Host：`runLiveJobsSync` 防风控串行与不误下架） | **单号同步隔离 + 同平台串行防风控**：并发同步 `boss`（2 槽）+ `zhilian`（2 槽）时，记录时间戳证明 `boss:slot2` 严格在 `boss:default` 结束后开始、而 `zhilian:default` 与 `boss:default` 并行；单槽位同步 `boss:slot2` 绝不将 `boss:default` 已有在招岗改为 `offline`；对 `logged_out` 槽位单号同步返回清晰中文扫码提示 | §3.3, §5 |
| **E-369-07** | Flutter Widget & Unit Tests（`apps/mobile/test/item_369_multi_account_test.dart`） | **移动端全场景与 360×800 防溢出**：<br>1) 多账号 360×800 在 `textScaler: 1.0` 与 `1.15` 下渲染 Tab 2 列表（含 30px 账号胶囊、批次头长岗位名、3 行卡片、未登录/0人空态）与候选人详情页，断言 **0 `RenderFlex overflow` / 0 FlutterError**；<br>2) 同平台跨号同 `uid` 两张卡片独立展示、点击副号卡打开并改判/推知遇携带 `accountId: 'slot2'`；<br>3) 单账号与旧桌面端 JSON（缺 `configuredAccounts` / `accountId`）静默降级、账号条 `0px` 隐藏；<br>4) 离线缓存保留账号胶囊，切换电脑/OneID 立即清空；知遇 24×7 与 AI 电话页零回归 | AC 4, AC 5 |
| **E-369-08** | Orca Browser 真实组件 Visual QA（Stage 4 证据） | **桌面 + 移动真实渲染核验**：在 `1440×900`（Dark-Warm + Light 双主题）对桌面 6 处入口（工作台多号/单号/空态 + 校准抽屉在招/过往 + 提示词弹窗）与移动端 `360×800`（`1.0x`/`1.15x`、离线、旧桌面降级）抓图存证，测量右侧简历正文垂直占比 `>= 80%`、0 Console Error、0 截断溢出，并联合执行全量 `build`、`eslint --max-warnings 0`、`vitest`、`flutter analyze`、`flutter test`、`security-audit.sh` 及 `git diff --stat` 零越界检查 | AC 5, AC 6 |

---

## 8. 实施里程碑（Milestones M1–M4）

| 里程碑 | 范围与核心交付 | 验证门禁 |
|---|---|---|
| **M1：Host & Bridge 数据契约与全链路隔离** | `shared/types.ts`、`shared/account-display.ts`、`host/services/configured-accounts-projector.ts`、`capture-batch-store.ts`、`talent-pool-store.ts`、`http-api.ts`、`recruiting-mobile-bridge.ts`、`host/index.ts` | E-369-01, E-369-02, E-369-06 全绿；既有 Host 单测 0 回归 |
| **M2：Desktop Client 6 处全入口 1:1 落地** | `review-utils.ts`、`calibration-utils.ts`、`AccountAttributionBadge.tsx`、`recruiting.css`、`ReviewWorkbench.tsx`、`CalibrationDiffDrawer.tsx`、`JobPromptsModal.tsx`、`RecruitingReviewTab.tsx`、`Modals.tsx`、`dsh-client-plugin.tsx`、`client/types.ts` | E-369-03, E-369-04, E-369-05 全绿；桌面 `npm run build` 0 错、`eslint --max-warnings 0` |
| **M3：Mobile Flutter Tab 2 改造与版本对齐** | `pubspec.yaml` (`1.2.10+17`)、`recruiting_models.dart`、`recruiting_api.dart`、`recruiting_state.dart`、`recruiting_batches_view.dart`、`candidate_resume_page.dart`、`zhiyu_push_sheet.dart`、`app_zh.arb` / `app_en.arb` + `gen-l10n` | E-369-07 全绿；`flutter analyze` 0 告警、全量 `flutter test` 通过 |
| **M4：Stage 4 全量验真、Orca Browser Visual QA 与双端发版** | 运行全量桌面 + 移动测试、`security-audit.sh`、Orca Browser 真实组件 Visual QA（E-369-08）、Android APK + iOS IPA（`v1.2.10+17`）同步构建验签与 `version.json` 原子发布、复核 `patches/` / `services/` / `recruiting-skills` 0 字节改动及 `@xs 58/58` | 全部 AC 1–6 与 E-369-01~08 100% 通过后提审交付 |
