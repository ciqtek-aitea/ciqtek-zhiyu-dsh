# Tier 2 HITL-2 安全操作与故障对账手册

## 1. `confirmationHash` 双确认流程
1. 所有 Tier 2 写操作（审批提交/撤回/催办/转交、发放/重发、作废、状态转移、进入正式录用）默认处于预览模式。
2. 预览响应返回：
   - `confirmationCard`：结构化中文确认卡片（向 HR 完整呈现动作、目标 Offer/申请与关键变更摘要）；
   - `confirmationHash`：16 位十六进制 SHA-256 摘要，绑定 `tenantId + operatorUserId + action + applyId + offerId + canonicalPayloadSha256`。
3. HR 明确回复确认后，携带 `--execute --confirmed-by-user --confirm-hash <16hex> --purpose "<业务原因>"` 执行。若任何业务参数变化，哈希必然不匹配并返回 `BEISEN_OFFER_CONFIRM_HASH_MISMATCH`（退出码 `3`），必须重新预览确认。

## 2. 防绕审与防误删硬约束
- `send` / `--resend` 在发包前实时检查目标 Offer 的审批状态，未审批通过一律拒绝（`BEISEN_OFFER_APPROVAL_NOT_PASSED`）。
- `draft delete` 仅允许删除未发起审批的草稿态 Offer，对审批中/已通过/已发 Offer 返回 `BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED`。

## 3. `O_EXCL` 幂等账本与 `outcome_unknown`（退出码 4）对账
- Tier 2 执行前先以 `O_EXCL`（`0600`）写入本地防重账本（`~/.local/state/beisen-web/offer-ledger/<dedupeKey>.json`），初始状态 `outcome_unknown`。
- 若网络超时/断连返回退出码 `4`（`BEISEN_WEB_OUTCOME_UNKNOWN`）：
  - **严禁删除账本文件、严禁更换参数重试**；
  - 立即执行只读 `beisen-offer list` 与 `beisen-offer get` 核对服务端真实状态后向 HR 汇报。
