# Item #340 Gate 2 Tech Spec & Eval Design: `@zp` Chief-of-Staff Capability Expansion

- **Status**: Phase 1 Complete (100% Read-Only Codebase Audit & Architecture Spec — Awaiting Owner Gate 2 Approval)
- **Date**: 2026-12-16
- **Base Commit**: `ciqtek-zhiyu-dsh` @ `6bbd68b47a2650b972ab48c3000e232598de9139`
- **Repositories Audited (Strictly Read-Only)**:
  - `ciqtek-zhiyu-dsh` (`packages/dsh-plugin-recruiting/src/`, `presets/`, `scripts/`)
  - `recruiting-skills` (`packages/{boss,zhilian,liepin,51job,recruiting-core}/`)
  - `ciqtek-italent-agent` (`apps/screening/server/{app,access,mcp,skill-access,statistics,hrbp-statistics,review-tasks,analytics-readonly}.mjs`)
  - Local DSH runtime schema (`@kadaliao/dsh-bots`, `~/.dsh/cache/bots/{tickets,bots,topics}.json`, `~/.dsh/storages/schedule.json`, local 4-platform SQLite DDLs)
- **Scope Boundary**: 0-byte changes to `patches/`, `services/`, `apps/mobile/`, and `ciqtek-italent-agent` (optional Zhiyu server follow-up cleanly decoupled as Phase 2B+). Zero secrets, zero PII.

---

## 1. Executive Summary & Product Vision

Today, `@zp` (招聘总控) can dispatch the 4 platform specialists (`@boss` / `@zhilian` / `@liepin` / `@job51`) and `@beisen`, inspect accounts (`recruit_channel_accounts`), read calibration candidates (`recruit_calibration_list` / `recruit_calibration_get`), save job prompts (`recruit_job_prompt_save`), and manually push verified candidates to Zhiyu (`recruit_zhiyu_push`).

However, on both Desktop and Mobile, HR still has to **leave chat and click through multiple UI tabs**—or spawn slow, token-heavy specialist rounds—for four everyday Chief-of-Staff jobs:

1. **Governance & Hygiene (Pillar 1)**: Switching a channel between human takeover and AI-ready idle, inspecting all schedules + open/blocked/stale tickets in one glance, pausing/resuming schedules, and clearing leftover `blocked` tickets (e.g., the 3 stale Dec 15 `blocked` tickets currently sitting in `tickets.json` badge counts).
2. **Instant Offline Ledger & Shift Daily Report (Pillar 2)**: Answering *"今天打了多少个招呼 / 给我份今天收班日报"* or *"我之前联系过 XXX 吗？在哪个平台哪个账号？"* in **<100ms with 0 network calls**, instead of dispatching specialists or burning LLM turns parsing files.
3. **Conversational Calibration Workbench & Auto-Push Config (Pillar 3)**: Marking candidates approved/rejected with HR notes, finalizing JDs, binding default Zhiyu target job + verified business reviewers, toggling *"收到已验证本人原件自动发起知遇业务筛选"*, retrying failed auto-pushes, and cleaning stale draft JDs directly from chat.
4. **Direct Read-Only Zhiyu Progress & Analytics (Pillar 4)**: Answering *"宋效明还有多少简历没筛？"*, *"我这周推给知遇的批次进度怎么样？"*, and (for Admin HR) *"各部门面试官筛选完成率 / HRBP 跟进统计"* directly inside `@zp` using **HR's own OneID device-auth token (`sk_screening_*`)**—with **zero** server-wide analytics service tokens (`sk_analytics_ro_*`) ever distributed to HR laptops.

### Lean Tool Budget Summary (6 Crisp Tools, 48 → 54 Total; 55 Alongside Item #339)

| Pillar | New Tool Name | Access Mode | Network / Latency | Primary Capability |
| :--- | :--- | :--- | :--- | :--- |
| **Pillar 1** | `recruit_channel_handover_control` | `@zp` HR Direct Turn (writes); `@zp` Read-Only (`status`) | Local memory (`<5ms`) | Inspect slot state; toggle `manual_human_takeover` ↔ `idle` (AI-ready). **Never clears risk holds / `platform-stop.json`**. |
| **Pillar 1** | `recruit_ops_control` | `@zp` HR Direct Turn (writes); `@zp` Read-Only (`overview`) | Local `127.0.0.1/__dsh_bots` + JSON (`<50ms`) | 1-call overview of all recruiting schedules, open/blocked tickets, active CLI processes & stale lock summary; pause/resume/run schedules; stop/close stale tickets safely. |
| **Pillar 2** | `recruit_local_ledger_summary` | `@zp` Read-Only (direct & scheduled) | 100% Offline SQLite + JSON (`<100ms`) | Today / date-range totals by platform, account & job; daily cap progress (Zhilian `X/35` greets, `Y/15` exports); deterministic shift daily report. |
| **Pillar 2** | `recruit_local_candidate_lookup` | `@zp` Read-Only (direct & scheduled) | 100% Offline SQLite + JSON (`<100ms`) | Cross-platform candidate history lookup across all 4 SQLite ledgers + Calibration Store (homonym-safe, zero merge guessing). |
| **Pillar 3** | `recruit_calibration_manage` | `@zp` HR Direct Turn (writes); `@zp` Read-Only (`list_failed_pushes`) | Local stores + Zhiyu push on confirmed retry (`<50ms` local) | Batch/single HR verdicts & notes, JD finalization + auto-push config toggle (watermark-safe), failed auto-push inspection & confirmed retry, stale draft cleanup. |
| **Pillar 4** | `recruit_zhiyu_query` | `@zp` Read-Only (direct & scheduled) | Zhiyu `/api/skill/call` via HR's own OneID `sk_screening_*` | Strict read-only allowlist: identity/role, batches, batch detail, per-candidate results, reviewer backlog (*"宋效明还有多少没筛"*), candidate status, my tasks, and Admin execution/HRBP stats with graceful non-admin fallback. |

> **Integration with Item #339 (Dead-Lock Clearing Tool)**: Item #339 owns bounded dead-lock settlement (`ChannelSessionCoordinator.reconcileStaleLock` — respecting all 4 lock-reconcile red lines: live PID hard refuse `ACCOUNT_LOCK_ACTIVE_PID`, submission guard `STALE_LOCK_HAS_SUBMISSION`, read-only reconcile agreement `STALE_LOCK_RECONCILE_CONFLICT`, and pre-submission/mark-read offline settle). `recruit_ops_control(action: "overview")` and `recruit_channel_handover_control(action: "status")` surface each slot's `staleLockSummary` so `@zp` has unified visibility, while delegating dead-lock mutation exclusively to Item #339's dedicated tool.

---

## 2. Empirical Codebase Audit Findings (Critical Pre-Design Discoveries)

Our read-only audit surfaced **6 high-impact implementation facts** that prevent subtle production bugs:

1. **Exact Turn Trigger Detection in `@kadaliao/dsh-bots` (`index.js:3773-3788`)**:
   - On `session/event` when `event.type === 'user/message'`, DSH populates `event.data?.source?.kind`:
     - `'schedule'` → Scheduled round delivery (must **hard-block** Pillar 1 & Pillar 3 mutations!).
     - `'agent-message'` → Specialist report / ticket relay (must **hard-block** Pillar 1 & Pillar 3 mutations!).
     - `'user'` (or panel/mobile human input without `schedule`/`agent-message`/`[DINGTALK_HM_SESSION]`) → Explicit HR direct turn.
   - `dsh-plugin.ts` already tracks `activeDingTalkHmSessions` in `ctx.on('session/event', ...)` (`dsh-plugin.ts:9337-9418`). Adding `activeTurnTriggerBySession` in the exact same hook yields **zero-patch, code-level** discrimination between `@zp` HR Direct Turn vs `@zp` Scheduled Turn vs `@zp` Bot Report Turn.

2. **Exact Local `@kadaliao/dsh-bots` HTTP Endpoints (`index.js:6849-6860, 7170-7191`)**:
   - Authenticated via `Authorization: Bearer <token>` read from `~/.dsh/cache/bots/mobile.json` (already used by `RoundHygieneSupervisor.readMobileCreds()` in `round-hygiene-supervisor.ts:275-305`):
     - `GET /__dsh_bots/activity` — live per-bot running status
     - `GET /__dsh_bots/tickets` & `GET /__dsh_bots/tickets/:id` — ticket listing/detail
     - `POST /__dsh_bots/tickets/:id/stop` — ends ticket (`{ by: 'user', outcome: 'stopped' }`)
     - `POST /__dsh_bots/tickets/:id/close` — ends ticket (`{ by: 'user', outcome: 'done' }`)
     - `POST /__dsh_bots/schedules/toggle` — `{ id, active: true | false }` (pause/resume)
     - `POST /__dsh_bots/schedules/run` — `{ id }` (manual immediate run)
     - `POST /__dsh_bots/schedules/save` — create/update schedule
   - Verified live on local `tickets.json`: 3 open `blocked` tickets (`ended: undefined`, `archivedAt: undefined`, trailing report `status === 'blocked'`) exist right now; `RoundHygieneSupervisor.sweepZombieTickets()` only reaps trailing `progress`-only loops, which is why stale `blocked` tickets persist indefinitely in the sidebar badge until stopped/closed!

3. **Exact 4-Platform SQLite Ledger Schemas Differ Substantially (Avoided Double-Counting & Column Mismatches!)**:
   - **BOSS** (`<slotWorkspace>/招聘档案/boss/boss-ledger.sqlite`):
     - `ledger_events(account_id, event_key, event_kind, uid, candidate_key, payload_hash, payload_json, recorded_at)` — confirmed greets are `event_kind IN ('greet-success', 'greet-accepted', 'greet-reconciled')`; other key kinds: `'request-attachment'`, `'accept-attachment'`, `'download'`, `'handoff'`, `'sourcing-screening'`, `'assessment'`.
     - `candidates(account_id, uid, name, status, existing_relationship, greeting_receipt, our_communication, local_original, delivered, ...)`
     - `candidate_roles(account_id, uid, role_key)`, `candidate_attachments(account_id, uid, sha256, file_path, ...)`, `greetings(account_id, event_key, uid, request_id, payload_json)`, `identity_aliases(account_id, encrypted_id, uid)`.
   - **Zhilian** (`<slotWorkspace>/招聘档案/zhilian/zhilian-ledger.sqlite`):
     - `action_events(account_id, request_id, status, uid, job_number, action, evidence_file, recorded_at)` with `PRIMARY KEY(account_id, request_id, status)`. **CRITICAL**: every successful greet inserts **both** a `submitted_or_unknown` row AND a `confirmed` row! Queries MUST count `COUNT(DISTINCT request_id) WHERE status = 'confirmed'` to prevent 2× inflation.
     - `ledger_records(kind, ordinal, account_id, uid, role_key, request_id, payload_hash, payload)` where `kind IN ('contactLedger', 'recommendationLedger', 'feedbackLedger')`.
     - Daily PDF export quota (`Y/15`) lives in `ZhilianExportQuotaStore` (`zhilian-export-quota.ts`), NOT in SQLite; daily greet cap (`X/35`) is computed from `action_events` (`action='greet' AND status='confirmed'`) within Asia/Shanghai day boundaries.
   - **Liepin & 51job** (`<slotWorkspace>/招聘档案/{liepin,51job}/{liepin,51job}-ledger.sqlite`):
     - Both extend `@ciqtek/recruiting-core/store.mjs` (`RecruitingStore`) with identical DDL:
       - `actions(request_id, account, input_hash, input, budget, status, result, created_at, updated_at)` — **CRITICAL**: action type is stored in the `budget` column (`'greet'`, `'view'`, `'send'`, `'request'`, `'collect'`), NOT an `action` column! (Note: `compact-card-projector.ts:622` currently expects `action` and silently catches; Pillar 2 will query the exact `budget` column!).
       - `people(account, uid, name, record, updated_at)`, `candidate_sources(ref, account, uid, job_id, source, record, updated_at)`, `budgets(account, kind, used)`, `events(id, kind, request_id, payload, created_at)`, `holds(account, code, request_id, created_at)`.

4. **Canonical Human Verdict Mapping (`shared/calibration-semantics.ts:43-52`)**:
   - Internal storage uses `HumanCalibrationVerdict = 'unreviewed' | 'aligned' | 'false_positive' | 'false_negative'`, NOT `'approved' | 'rejected'`.
   - `classifyHumanJudgment(candidate)` maps `(aiDecision × humanVerdict)` to `'suitable' | 'unsuitable' | 'unreviewed'`:
     - HR says **`approved` (合适/认同)** → if AI rated `'reject'` store `'false_negative'`, else store `'aligned'`.
     - HR says **`rejected` (不合适/淘汰)** → if AI rated `'reject'` store `'aligned'`, else store `'false_positive'`.
     - HR says **`pending` (重置未审)** → store `'unreviewed'`.
   - Updating a verdict MUST write BOTH `TalentPoolStore.updateCandidateCalibration(...)` AND `CaptureBatchStore.updateMemberReview(...)` (matching `http-api.ts:1584-1615`) and emit SSE change notification.

5. **Zhiyu Auth & Read-Only Route Reality (`ciqtek-italent-agent/apps/screening/server/`)**:
   - Browser routes (`/api/overview`, `/api/admin/statistics`, `/api/admin/positions`, etc.) require OneID session cookies (`preHandler: user | admin`), NOT Bearer tokens.
   - `ZhiyuClient` (`zhiyu-client.ts:1541-1567`) authenticates via HR's personal OneID **Device-Auth Bearer token (`sk_screening_*`)** calling `POST /api/skill/call` → internal Fastify dispatch to `/mcp` (`mcp.mjs`).
   - **Massive Win**: `mcp.mjs` **ALREADY exposes 10 read-only, server-RBAC-enforced tools** over `POST /api/skill/call` with ZERO server deployment required:
     - All authenticated HR (`member` + `admin`): `screening_identity`, `screening_list_batches`, `screening_get_batch`, `screening_query_results`, `screening_lookup_candidate`, `screening_batch_feedback`, `screening_quality_check`, `screening_list_tasks`, `screening_get_task`, `screening_search_reviewers`.
     - Admin OneID users ONLY (`isApplicationAdmin` → HTTP 403 for `member`): `screening_execution_statistics`, `screening_hrbp_statistics`.
   - Routes currently NOT yet exposed via `mcp.mjs` (cookie/admin-only or `sk_analytics_ro_*` only): `/api/admin/positions`, `/api/admin/positions/detail`, `/api/admin/hrbp/results`, `/api/admin/dingtalk/deliveries`. These are cleanly documented in Pillar 4 with an optional Phase 2B+ server follow-up (never using `sk_analytics_ro_*` on laptops!).

6. **`@xs` (`commission`) Isolation Parity Requires Updating 3 Lists**:
   - `ALL_RECRUITING_TOOL_NAMES` in `packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts:29-78`
   - `FALLBACK_ALL_RECRUITING_TOOL_NAMES` in `scripts/bootstrap-hr-desktop.mjs:272`
   - `FALLBACK_ALL_RECRUITING_TOOL_NAMES` in `scripts/setup-recruiting-bots.mjs:183`
   - Plus runtime defense-in-depth `ctx.tools.guard` (`dsh-plugin.ts:8534`, which already blocks ALL `recruit_*` tools for `callerDomain === 'commission'`).

---

## 3. Detailed Architecture & Tool Specifications

### Pillar 1: One-Sentence Takeover / Schedule / Stale-Ticket Control

#### Tool 1: `recruit_channel_handover_control`
- **Purpose**: Let `@zp` inspect exact channel takeover/readiness state or switch an account slot between `manual_human_takeover` (HR operating embedded browser) and `idle` (AI-ready) on explicit HR instruction.
- **Input Schema**:
  ```ts
  {
    action: 'status' | 'takeover_human' | 'release_to_ai',
    platform?: 'boss' | 'zhilian' | 'liepin' | '51job', // optional for 'status', required for mutations
    account?: string, // slotId, label, or logged-in accountName
    reason?: string   // optional HR note (max 200 chars), audited
  }
  ```
- **Deterministic Behavior & Hard Red Lines**:
  1. **`status`** (read-only): Returns per-slot `{ platform, accountId, label, accountName, state, lockMode, aiCanExecute, blockedByHuman, hasHold, interventionCode, interventionReason, staleLockCount, unresolvedIntentCount, stateMeaning }` for all device-enabled platforms (or filtered platform/slot).
  2. **`takeover_human`** (write, `@zp` HR Direct Turn ONLY):
     - Resolves account slot via `AccountResolver` (`isWriteAction: true` → triggers `ACCOUNT_DISAMBIGUATION_REQUIRED` if platform has ≥2 slots and `account` omitted).
     - Refuses (`CHANNEL_SESSION_TURN_ACTIVE`) if an active AI tool/CLI process is currently executing on this slot (`sessionTurnActive === true` or `getActiveCliCount > 0`).
     - Refuses (`CHANNEL_AUTH_REQUIRED`) if `state === 'logged_out'`.
     - Refuses (`BOT_CLEAR_HOLD_FORBIDDEN`) if `state === 'intervention_required'` or `hasHold === true` (never silently masks a risk hold into `human_gui`!).
     - Otherwise calls `coordinator.takeOverToHuman(platform, { accountId, manualTakeover: true, abortAiTasks: false, reason: reason || 'HR 通过 @zp 切换为人工接管' })` and appends a zero-PII audit entry to `.workbench/rounds/hygiene-audit.jsonl`.
  3. **`release_to_ai`** (write, `@zp` HR Direct Turn ONLY):
     - Resolves account slot (`ACCOUNT_DISAMBIGUATION_REQUIRED` if ambiguous).
     - **IRONCLAD RED LINE (`BOT_CLEAR_HOLD_FORBIDDEN`)**: Before releasing, explicitly checks `status.hasHold`, `status.state`, `status.interventionCode`, AND on-disk `platform-stop.json` presence (`coordinator.inspectPlatformStop(slotKey)`):
       - If `platform-stop.json` exists OR `hasHold === true` OR `state === 'intervention_required'` → **HARD DENY** with `code: 'BOT_CLEAR_HOLD_FORBIDDEN'` and plain-HR guidance: *"该账号当前处于平台风控/安全验证暂停态，机器人严禁自行解除风控锁；请先在左侧「{平台}」页完成验证确认正常后，点击页面上的「解除暂停」按钮。"*
       - If `state === 'logged_out'` → **HARD DENY** with `code: 'CHANNEL_AUTH_REQUIRED'` guiding HR to QR-login in the platform tab.
       - If `staleLocks.length > 0` → returns `warning: 'STALE_LOCK_PRESENT'` (advising `@zp` to inspect/clear via Item #339's dead-lock tool if dead PID).
       - If `state === 'human_gui' && lockMode === 'manual_human_takeover'` → calls `coordinator.releaseHumanTakeover(platform, accountId)` transitioning `lockMode: 'manual_human_takeover' → 'idle'` (`aiCanExecute: true`).
       - If already `state === 'human_gui' && lockMode === 'idle'` → idempotent `{ ok: true, alreadyAiReady: true }`.
  4. **Structurally Impossible to Bypass Holds**: This tool has NO `clear_stop` / `clear_hold` action and NEVER calls `coordinator.clearPlatformStopAndVerify()` or `coordinator.enterAiMode()` over an intervention.

#### Tool 2: `recruit_ops_control`
- **Purpose**: Unified zero-network governance over all recruiting schedules, open/blocked/stale tickets, and active channel health across recruiting bots (`@zp`, `@boss`, `@zhilian`, `@liepin`, `@job51`, `@beisen`).
- **Input Schema**:
  ```ts
  {
    action:
      | 'overview'
      | 'pause_schedule'
      | 'resume_schedule'
      | 'run_schedule_now'
      | 'stop_ticket'
      | 'close_ticket',
    platform?: 'boss' | 'zhilian' | 'liepin' | '51job' | 'beisen',
    scheduleId?: string,         // required for pause/resume/run_schedule_now (or unique title/platform match)
    ticketIds?: string[],        // explicit ticket IDs (1..20) for stop_ticket / close_ticket
    staleBlockedOnly?: boolean,  // optional batch selector for open tickets whose last report is 'blocked' & age >= minAgeMinutes (default 30)
    minAgeMinutes?: number,      // default 30 when staleBlockedOnly=true
    confirmedByUser?: boolean,   // required true when closing/stopping >1 ticket or using staleBlockedOnly=true (otherwise returns dry-run preview)
    reason?: string
  }
  ```
- **Deterministic Behavior & Safety Invariants**:
  1. **`overview`** (read-only, 1 local call):
     - Reads `~/.dsh/storages/schedule.json`, `~/.dsh/cache/bots/{bots,tickets,topics}.json`, `GET /__dsh_bots/activity` (via `RoundHygieneSupervisor` loopback client), `coordinator.getAllSlotStatuses()`, and `getActiveCliCount(platform)`.
     - **Strict Domain Filter**: Filters exclusively to `RECRUITING_BOT_HANDLES` (`zp`, `boss`, `zhilian`, `liepin`, `job51`, `beisen`)—**100% blind to `@xs` / Commission Bot** schedules and tickets!
     - Returns:
       - `schedules`: all `active` and `paused` recruiting schedules (`scheduleId`, `title`, `status`, `kind`, `botHandle`, `platform`, `nextScheduledAt`, `lastDeliveredAt`, `promptPreview` ≤120 chars).
       - `openTickets`: all `!ended && !archivedAt` recruiting tickets (`ticketId`, `botHandle`, `platform`, `title`, `ageMinutes`, `lastReportStatus`, `lastReportSummary` ≤160 chars, `isStaleBlocked`, `hasActiveCliProcess`, `isBotRunning`).
       - `channelSummary`: per-slot `aiCanExecute`, `blockedByHuman`, `hasHold`, `staleLockCount`.
       - `counts`: `{ activeSchedules, pausedSchedules, openTickets, staleBlockedTickets, activeCliProcesses, slotsWithHold, slotsWithStaleLock }`.
  2. **`pause_schedule` / `resume_schedule`**:
     - Verifies target `scheduleId` belongs to a recruiting bot (refuses `CROSS_DOMAIN_SCHEDULE_FORBIDDEN` if non-recruiting).
     - Calls `POST /__dsh_bots/schedules/toggle` with `{ id, active: action === 'resume_schedule' }`.
     - Logs to `hygiene-audit.jsonl` and returns updated schedule state.
  3. **`run_schedule_now`**:
     - Verifies target `scheduleId` belongs to a recruiting bot AND platform is enabled on device (`PLATFORM_DISABLED_ON_DEVICE`).
     - Pre-checks `getActiveCliCount(platform) === 0` AND `activityBots[botId]?.status !== 'running'` AND slot `aiCanExecute === true` (if busy/held/logged out, refuses cleanly without triggering a colliding run!).
     - Calls `POST /__dsh_bots/schedules/run` with `{ id }`.
  4. **`stop_ticket` / `close_ticket`**:
     - Resolves target tickets (`ticketIds` or `staleBlockedOnly: true`).
     - **Domain Guard**: Every target ticket MUST belong to `RECRUITING_TICKET_HANDLES` (refuses any non-recruiting / `@xs` ticket).
     - **Live-Process Hard Refuse (`ACTIVE_CLI_PROCESS_RUNNING`)**: Before calling `/__dsh_bots/tickets/:id/stop` or `/close`, checks BOTH `getActiveCliCount(platform) > 0` AND `activityBots[ticket.botId]?.status === 'running'`. If either is true, **HARD REFUSES** for that ticket (never kills an actively executing CLI process or active bot turn!).
     - **Batch Preview Guard**: If `staleBlockedOnly === true` or `targets.length > 1` and `confirmedByUser !== true`, performs **0 mutations** and returns `{ ok: true, mode: 'preview', candidatesToClose: [...], blockedByActiveProcess: [...] }` so `@zp` confirms with HR before bulk closing.
     - On execute: calls `POST /__dsh_bots/tickets/:id/stop` (for `stop_ticket`) or `/close` (for `close_ticket`), calls `blockerWatcher?.resolveAlertsByTicketId(id)` to clear stale blocker badges immediately, and writes zero-PII audit entries to `hygiene-audit.jsonl`.

---

### Pillar 2: Zero-Network 1-Second Local Recruiting Ledger & Daily Report

#### New Host Service: `LocalLedgerAggregator` (`packages/dsh-plugin-recruiting/src/host/services/local-ledger-aggregator.ts`)
- Opens each existing `<slotWorkspace>/招聘档案/{platform}/{platform}-ledger.sqlite` with `new DatabaseSync(filePath, { readOnly: true })` inside a `try/finally { db?.close() }` block.
- **Zero-Write, Zero-Lock Guarantee**: Never runs DDL/PRAGMA writes, never mutates SQLite files, gracefully skips missing/corrupt/uninitialized platform SQLite files.
- **Timezone Consistency**: All date filters (`today`, `yesterday`, `last_7_days`, `custom`) evaluate in **Asia/Shanghai (`UTC+8`)** calendar boundaries (`YYYY-MM-DDT00:00:00+08:00` to `23:59:59.999+08:00`), normalizing both ISO-8601 `Z` timestamps and `+08:00` strings via `Date.parse()`.

#### Exact Verified SQLite & Local Store Aggregation Queries

| Platform / Store | Exact Table(s) & Columns Audited | Confirmed Greets | Online Resumes / Views | Attachments / Follow-ups | Daily Caps & Extra Signals |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **BOSS** (`boss-ledger.sqlite`) | `ledger_events(event_kind, uid, recorded_at, payload_json)`, `candidates(uid, name, status, greeting_receipt, local_original)`, `candidate_attachments`, `identity_aliases` | `COUNT(DISTINCT event_key)` WHERE `event_kind IN ('greet-success','greet-accepted','greet-reconciled')` in range | `event_kind IN ('sourcing-screening','assessment')` + `TalentPoolStore` `originalResume.archivedAt` in range | `event_kind = 'request-attachment'` (requested), `'accept-attachment'` (accepted), `'download'` (downloaded) | Platform stop / hold from `ChannelSessionCoordinator` |
| **Zhilian** (`zhilian-ledger.sqlite`) | `action_events(account_id, request_id, status, uid, job_number, action, recorded_at)`, `ledger_records(kind, uid, role_key, payload)` | `COUNT(DISTINCT request_id)` WHERE `action = 'greet' AND status = 'confirmed'` in range (**prevents 2× double count!**) | `TalentPoolStore` `originalResume.archivedAt` in range | `COUNT(DISTINCT request_id)` WHERE `action = 'request-attachment' AND status = 'confirmed'` + `action = 'send-message' AND status = 'confirmed'` | **Daily Greet Cap**: today's confirmed greets `/ 35`; **Daily PDF Export Cap**: `ZhilianExportQuotaStore.getCount(slotKey, today)` `/ 15` |
| **Liepin** (`liepin-ledger.sqlite`) | `actions(request_id, account, budget, status, input, created_at, updated_at)`, `people(uid, name, record)`, `candidate_sources(ref, uid, job_id)`, `budgets(account, kind, used)` | `COUNT(DISTINCT request_id)` WHERE `budget = 'greet' AND status = 'confirmed'` in range | `COUNT(DISTINCT request_id)` WHERE `budget = 'view' AND status = 'confirmed'` in range | `budget = 'request'` (requested) / `budget = 'send'` (messages) WHERE `status = 'confirmed'` | Cumulative `budgets` table + `holds` table (read-only) |
| **51job** (`51job-ledger.sqlite`) | Identical `RecruitingStore` DDL (`actions`, `people`, `candidate_sources`, `budgets`, `holds`) | `COUNT(DISTINCT request_id)` WHERE `budget = 'greet' AND status = 'confirmed'` in range | `COUNT(DISTINCT request_id)` WHERE `budget = 'view' AND status = 'confirmed'` in range | `budget = 'request'` / `'send'` WHERE `status = 'confirmed'` | Cumulative `budgets` table + `holds` table (read-only) |
| **Calibration Store** (`TalentPoolStore` + `CaptureBatchStore`) | `talent-pool/` profiles + `batches/` | `greetedAt` in range (reconciled as union/cross-check with SQLite) | `originalResume.archivedAt` in range | New foreground calibration entries (`createdAt`/`updatedAt` in range); verified original attachments (`attachment.kind === 'original_attachment' && attachment.verified && attachment.archivedAt` in range); **pending attachment follow-ups** (greeted or `im`, `!hasVerifiedAttachment`, `humanJudgment !== 'unsuitable'`, `pushState.status !== 'succeeded'`) | **Zhiyu pushes** in range: `autoPushed` (`pushMode === 'auto' && status === 'succeeded'`), `manualPushed` (`pushMode !== 'auto' && status === 'succeeded'`), `failedPushes`, `unknownLockedPushes` |
| **`JobPromptStore`** | `.workbench/job-prompts.json` | — | — | — | Active jobs count, `calibrated` count, `autoPushEnabled` count |

#### Tool 3: `recruit_local_ledger_summary`
- **Input Schema**:
  ```ts
  {
    range?: 'today' | 'yesterday' | 'last_7_days' | 'custom', // default 'today'
    from?: string,            // YYYY-MM-DD (Asia/Shanghai), required when range='custom'
    to?: string,              // YYYY-MM-DD (Asia/Shanghai)
    platform?: 'boss' | 'zhilian' | 'liepin' | '51job',
    account?: string,
    jobTitle?: string,        // case-insensitive substring filter
    includeShiftReport?: boolean // default true
  }
  ```
- **Output Schema (Compact, Deterministic, `<6 KB`)**:
  - `period`: `{ range, fromDate, toDate, timezone: 'Asia/Shanghai', generatedAt }`
  - `totals`: `{ greetsConfirmed, resumesRead, messagesSent, attachmentsRequested, calibrationNewEntries, verifiedOriginalsReceived, zhiyuPushedTotal, zhiyuPushedAuto, zhiyuPushedManual, zhiyuPushFailed, zhiyuPushUnknown, pendingAttachmentFollowups }`
  - `byPlatformAccount`: array per `(platform, accountId, accountLabel)` with all counters + `dailyCaps` (e.g. Zhilian `{ greetUsed, greetCap: 35, exportUsed, exportCap: 15 }`) + `slotHealth` (`aiCanExecute`, `hasHold`)
  - `byJob`: top 20 jobs in range sorted by `greetsConfirmed + verifiedOriginalsReceived` descending
  - `shiftReportMarkdown`: deterministic, host-rendered 4–6 line plain-HR Chinese shift summary (zero code terms, exact arithmetic from SQLite + Calibration Store — eliminates LLM counting hallucinations!)
  - `performanceMs`: integer wall-clock ms (target `<100ms` p95)

#### Tool 4: `recruit_local_candidate_lookup`
- **Input Schema**:
  ```ts
  {
    query?: string,          // candidate name / company / keyword (required unless uid given)
    uid?: string,            // exact UID / candidateRef / encrypted alias
    platform?: 'boss' | 'zhilian' | 'liepin' | '51job',
    account?: string,
    limit?: number           // default 10, max 30
  }
  ```
- **Deterministic Behavior**:
  - Queries `TalentPoolStore` (`foregroundOnly: false` so background-archived / rejected / non-greeted candidates are ALSO found!) AND all enabled platforms' `<slotWorkspace>/招聘档案/{platform}/{platform}-ledger.sqlite` (checking `candidates` + `identity_aliases` on BOSS, `ledger_records` + `action_events` on Zhilian, `people` + `candidate_sources` + `actions` on Liepin/51job).
  - Deduplicates per `(platform, accountId, canonicalUid)` while keeping cross-platform hits linked ONLY when `evaluateCrossPlatformPair` returns `'confirmed'` (matching `auto-zhiyu-push-service.ts:343`).
  - If multiple distinct candidates share the same name without a confirmed identity match, sets `ambiguousNameMatch: true` and lists them separately with company/education/jobTitle/platform/account so `@zp` never conflates homonyms.
  - **Privacy Hygiene**: Never returns raw local filesystem paths, raw cookies, or unmasked third-party secrets; hard-blocked in `[DINGTALK_HM_SESSION]` and `@xs`.

---

### Pillar 3: Conversational Calibration Workbench & Auto-Push Governance

#### Audit of UI-Only Actions Currently Unavailable to `@zp`

| Calibration UI Action | Existing HTTP Route / Store Method | Currently Exposed to `@zp`? | Covered by Item #340? |
| :--- | :--- | :---: | :---: |
| Mark candidate `suitable` / `unsuitable` / `unreviewed` + add `calibrationNote` | `PATCH /api/recruiting/talent-pool/:uid/calibration` (`talentPoolStore.updateCandidateCalibration` + `captureBatchStore.updateMemberReview`) | ❌ UI-only | ✅ `recruit_calibration_manage(action: 'set_verdict')` |
| Finalize JD (`calibrationStatus: 'calibrated'`) & bind default Zhiyu target job + reviewers + toggle auto-push ON/OFF | `PUT /api/recruiting/job-prompts/:jobKey` (`jobPromptStore.upsert` with `autoPushConfig`) | ❌ Partial (`recruit_job_prompt_save` lacks `autoPushConfig` & reviewer validation!) | ✅ `recruit_calibration_manage(action: 'configure_job_auto_push')` |
| Inspect & retry failed auto-push items (`pushState.status === 'failed'`) | `POST /api/recruiting/zhiyu/push` (UI pre-fill retry) | ❌ UI-only (manual lookup + manual push) | ✅ `recruit_calibration_manage(action: 'list_failed_pushes' | 'retry_failed_push')` |
| Remove/clean obsolete `draft` job prompts | `DELETE /api/recruiting/job-prompts/:jobKey` (`jobPromptStore.remove`) | ❌ UI-only | ✅ `recruit_calibration_manage(action: 'cleanup_job_drafts')` |
| Rollback JD prompt to prior revision | `POST /api/recruiting/job-prompts/:jobKey/rollback` (`jobPromptStore.rollback`) | ❌ UI-only | ✅ Optional sub-action (`rollback_job_prompt`) or defer; keeping clean in `configure_job_auto_push` / `rollback_job_prompt` (trivial 15 LOC) |

#### Tool 5: `recruit_calibration_manage`
- **Input Schema**:
  ```ts
  {
    action:
      | 'set_verdict'
      | 'configure_job_auto_push'
      | 'list_failed_pushes'
      | 'retry_failed_push'
      | 'cleanup_job_drafts',

    // --- set_verdict ---
    items?: Array<{
      uid?: string,
      name?: string,                 // disambiguated against foreground Calibration Workbench
      platform?: 'boss' | 'zhilian' | 'liepin' | '51job',
      verdict: 'approved' | 'rejected' | 'pending',
      note?: string                  // max 1000 chars -> calibrationNote
    }>,                              // 1..20 items

    // --- configure_job_auto_push ---
    jobKey?: string,                 // or resolve uniquely via jobTitle + optional platform/account
    jobTitle?: string,
    platform?: 'boss' | 'zhilian' | 'liepin' | '51job' | 'all',
    account?: string,
    calibrationStatus?: 'calibrating' | 'calibrated',
    autoPushEnabled?: boolean,
    recommendedJobTitle?: string | null,
    recommendedJobKey?: string | null,
    reviewerIds?: string[],          // MUST come from recruit_zhiyu_reviewers (uniqueMatch: true)
    reviewerProfiles?: Array<{
      userId: string, name: string, department?: string, title?: string, employeeNo?: string
    }>,
    reviewerQueries?: string[],      // convenience: host resolves via ZhiyuClient.searchReviewers; FAILS with REVIEWER_DISAMBIGUATION_REQUIRED if any query is not uniqueMatch!

    // --- list_failed_pushes / retry_failed_push ---
    candidateUids?: string[],        // optional filter for retry_failed_push (max 20)

    // --- cleanup_job_drafts ---
    jobKeys?: string[],              // explicit draft jobKeys (if omitted & confirmedByUser=false, lists all empty/stale drafts)

    // --- confirmation gate ---
    confirmedByUser?: boolean        // default false
  }
  ```
- **Strict Invariants & Guardrails**:
  1. **`set_verdict`**:
     - Resolves each item by `uid` (exact) or `name` (against visible Calibration Workbench entries). If a `name` matches `>1` visible candidate and `uid`/`platform` does not narrow it to 1, **stops without partial ambiguity** and returns `CANDIDATE_DISAMBIGUATION_REQUIRED` with compact candidate cards (uid, name, company, platform, accountLabel, jobTitle).
     - Maps `approved`/`rejected`/`pending` → canonical `HumanCalibrationVerdict` (`aligned` / `false_positive` / `false_negative` / `unreviewed`) using the candidate's current `aiDecision`/`isUnratedCandidateLike` so `classifyHumanJudgment()` is 100% consistent with UI badges and `AutoZhiyuPushService` Gate G4.
     - Persists to **both** `talentPoolStore.updateCandidateCalibration(...)` AND `captureBatchStore.updateMemberReview(...)`, and calls `captureBatchStore.notifyExternalChange(platform)` for instant Desktop/Mobile SSE sync.
     - **Note on HR `approved` + Auto-Push**: Marking a candidate `approved` NEVER silently backfills or fires an unconfirmed Zhiyu push (preserves Gate G3 watermark + explicit push discipline!).
  2. **`configure_job_auto_push`**:
     - Resolves target JD via `jobKey` or `jobPromptStore.resolveForJob(...)` (if ambiguous across multiple platform/account JDs with same title, returns `JOB_DISAMBIGUATION_REQUIRED` listing candidates).
     - When `reviewerQueries` are provided, calls `zhiyuPushService.listReviewersForBot({ query })` for each name and requires **`uniqueMatch === true`**; any missing or multi-match name immediately returns `REVIEWER_DISAMBIGUATION_REQUIRED` with full name/department/employeeNo choices (NEVER guesses an interviewer!).
     - **Preview-Before-Enable Gate**: When turning `autoPushEnabled` ON (or changing reviewers/target job while ON) and `confirmedByUser !== true`, returns `{ ok: true, mode: 'preview', jobKey, jobTitle, targetCalibrationStatus, recommendedJobTitle, resolvedReviewers, watermarkPolicy: '仅对开启时间之后新收到的已核验本人原件生效，绝不补推历史旧附件' }` without mutating disk!
     - On `confirmedByUser: true` (or turning `autoPushEnabled: false` to immediately pause auto-push), calls `jobPromptStore.upsert(...)`, which **atomically enforces**:
       - `AUTO_PUSH_REQUIRES_CALIBRATED_JOB` (cannot enable unless `calibrationStatus === 'calibrated'`)
       - `AUTO_PUSH_REVIEWER_REQUIRED` (`>=1` verified reviewer)
       - **Server-stamped `enabledAt` watermark** (cannot be backdated; turning OFF and later ON stamps a fresh `enabledAt` so historical attachments are NEVER backfilled!).
     - Broadcasts job-prompt SSE refresh so Calibration Workbench top bar pill immediately reflects *"已定稿 · 自动推知遇"*.
  3. **`list_failed_pushes` & `retry_failed_push`**:
     - `list_failed_pushes` (read-only): scans `TalentPoolStore` for `pushState.status === 'failed' | 'unknown'`, tagging `'failed'` as `retryable: true` and `'unknown'` (exit code 4) as `retryable: false, reconcileOnly: true`.
     - `retry_failed_push`:
       - **HARD BLOCK on `status === 'unknown'` (exit code 4)**: Returns `PUSH_LOCKED_UNKNOWN` (zero silent resend!).
       - **HARD BLOCK on HR `unsuitable` veto (G4) or missing verified original attachment (G2)**: Never pushes online-only resumes or HR-rejected candidates!
       - **HARD BLOCK unless `confirmedByUser === true`**: When `confirmedByUser !== true`, returns a dry-run preview listing exact candidates, their verified original filenames, target Zhiyu job, and reviewers.
       - When `confirmedByUser === true`: executes via `zhiyuPushService.executeAutoPush` / `previewOrExecuteBotPush({ execute: true, confirmedByUser: true })` preserving single-flight lock, SHA-256 verification, cross-platform dedup (G6b), and SSE updates.
  4. **`cleanup_job_drafts`**:
     - Lists `calibrationStatus === 'draft'` records (optionally filtered by `jobKeys`).
     - **HARD REFUSE (`CANNOT_DELETE_ACTIVE_JOB`)** on any record where `calibrationStatus !== 'draft'` OR `autoPushConfig?.enabled === true`.
     - Requires `confirmedByUser === true` to actually call `jobPromptStore.remove(jobKey)`; otherwise returns preview list.

---

### Pillar 4: Direct Read-Only Zhiyu Progress & Analytics Queries

#### Security Architecture Decision (Non-Negotiable)
- **ZERO `sk_analytics_ro_*` on HR laptops**: The server-wide QoderWake analytics service token (`analytics-readonly.mjs`) bypasses per-user RBAC and MUST NEVER leave the trusted backend / QoderWake environment.
- **100% Personal OneID Device-Auth Token (`sk_screening_*`)**: `ZhiyuClient` ALREADY stores each HR's personal 90-day OneID device-auth token in `SecretStore` (authorized via the left-side「知遇」tab). Every call to `POST /api/skill/call` executes under **that specific HR's live OneID identity and Zhiyu role (`member` vs `admin`)** enforced server-side by `authenticateMcp` + `isApplicationAdmin` + `visibleIds`.

#### Verified Zhiyu Route & RBAC Compatibility Matrix (`ciqtek-italent-agent/apps/screening/server/`)

| Capability | Zhiyu Server Endpoint / MCP Tool | Transport Auth | Normal HR (`member`) | Admin HR (`admin`) | 401 / 403 Graceful Behavior in `@zp` |
| :--- | :--- | :--- | :---: | :---: | :--- |
| Current Identity & Role | `POST /api/skill/call` → `screening_identity` | HR `sk_screening_*` | ✅ Own profile + `role: "member"` | ✅ Own profile + `role: "admin"` | `401` → `ZHIYU_AUTH_REQUIRED`: guide HR to left「知遇」tab for 1-click OneID auth |
| Search Reviewers / Directory | `POST /api/skill/call` → `screening_search_reviewers` | HR `sk_screening_*` | ✅ Full OneID directory | ✅ Full OneID directory | `401` → `ZHIYU_AUTH_REQUIRED` |
| List Batches & Progress Summary | `POST /api/skill/call` → `screening_list_batches` | HR `sk_screening_*` | ✅ Own submitted + reviewed batches (`visibleIds`) | ✅ All company batches | `401` → `ZHIYU_AUTH_REQUIRED` |
| Batch Detail + Feedback & Guidance | `POST /api/skill/call` → `screening_get_batch` + `screening_batch_feedback` | HR `sk_screening_*` | ✅ Own visible batches (`403/404` on others) | ✅ Any batch | `403/404` → plain HR note *"该批次不在您当前账号的可见范围内"* |
| Per-Candidate Screening Results & Reviewer Backlog (*"宋效明还有多少没筛？"*) | `POST /api/skill/call` → `screening_query_results` | HR `sk_screening_*` | ✅ Filtered by `reviewerId` + `status` across own visible batches | ✅ Across all company batches | Transparent `scope` tag (`"my_visible_batches"` vs `"company_wide"`) |
| Candidate Cross-Batch Lookup in Zhiyu | `POST /api/skill/call` → `screening_lookup_candidate` | HR `sk_screening_*` | ✅ Own visible batches | ✅ All company batches | `401` → `ZHIYU_AUTH_REQUIRED` |
| My Own Screening Tasks | `POST /api/skill/call` → `screening_list_tasks` | HR `sk_screening_*` | ✅ Own open/all tasks | ✅ Own open/all tasks | `401` → `ZHIYU_AUTH_REQUIRED` |
| Batch Quality Check | `POST /api/skill/call` → `screening_quality_check` | HR `sk_screening_*` | ✅ Own visible batches | ✅ Any batch | `403/404` → plain HR message |
| Company/Dept Interviewer Execution Stats | `POST /api/skill/call` → `screening_execution_statistics` | HR `sk_screening_*` | ❌ HTTP 403 (`ADMIN_REQUIRED`) | ✅ Full dept/reviewer completion stats | **Graceful degradation**: catches `ZHIYU_PERMISSION_DENIED` (403) and automatically falls back to personal visible-batch aggregation (`screening_query_results`) + clear HR note (*"全公司维度统计需知遇管理员权限，以下先为您汇总本人提交批次的筛选进度"*) |
| Company/Dept HRBP Processing Stats | `POST /api/skill/call` → `screening_hrbp_statistics` | HR `sk_screening_*` | ❌ HTTP 403 (`ADMIN_REQUIRED`) | ✅ Full dept/role HRBP follow-up stats | **Graceful degradation**: catches `ZHIYU_PERMISSION_DENIED` (403), explains admin-only scope cleanly without crashing or exposing raw HTTP errors |
| *(Optional Phase 2B+ Server Follow-Up)* Positions / HRBP Results / DingTalk Deliveries | Cookie-only `/api/admin/{positions,hrbp/results,dingtalk/deliveries}` today (NOT in `mcp.mjs`) | N/A in Phase 2A | ❌ Admin-only | ⏳ Requires optional 3 read-only tools in `ciqtek-italent-agent/mcp.mjs` | Not needed to ship Item #340; documented cleanly as optional Phase 2B+ follow-up |

#### Code-Level Read-Only Enforcement in `ZhiyuClient`
Add a dedicated `callReadOnlySkillTool(tool, args)` method to `packages/dsh-plugin-recruiting/src/host/services/zhiyu-client.ts` guarded by a frozen allowlist:

```ts
export const ZHIYU_READONLY_SKILL_TOOLS = Object.freeze(
  new Set([
    'screening_identity',
    'screening_search_reviewers',
    'screening_list_batches',
    'screening_get_batch',
    'screening_query_results',
    'screening_lookup_candidate',
    'screening_batch_feedback',
    'screening_quality_check',
    'screening_list_tasks',
    'screening_get_task',
    'screening_execution_statistics',
    'screening_hrbp_statistics'
  ])
)
```
Any attempt to invoke a non-allowlisted tool through `callReadOnlySkillTool` throws `ZHIYU_READONLY_VIOLATION` before touching the network!

#### Tool 6: `recruit_zhiyu_query`
- **Input Schema**:
  ```ts
  {
    mode:
      | 'overview'           // synthesizes identity + recent batches + pending/hold/interview/reject summary (+ admin execution totals if admin)
      | 'batches'            // paginated list of batches
      | 'batch_detail'       // single batchId + candidates + signed feedback/guidance
      | 'results'            // per-candidate review rows filtered by status/role/reviewer/platform/date
      | 'reviewer_backlog'   // flagship 1-call query: "宋效明还有多少简历没筛？"
      | 'candidate_status'   // cross-batch Zhiyu status lookup by name or platform+account+uid
      | 'my_tasks'           // current HR's own pending review tasks
      | 'execution_stats'    // admin interviewer execution stats (with graceful member fallback)
      | 'hrbp_stats',        // admin HRBP confirmation stats (with graceful member 403 explanation)

    // Common filters
    batchId?: string,
    reviewerId?: string,
    reviewerQuery?: string,  // e.g. "宋效明" -> resolved via screening_search_reviewers with uniqueMatch check!
    candidateName?: string,
    uid?: string,
    platform?: 'boss' | 'zhilian' | 'liepin' | '51job',
    account?: string,
    role?: string,           // job title keyword
    department?: string,     // 1st-level department (for execution_stats / hrbp_stats)
    status?: 'pending' | 'hold' | 'interview' | 'reject' | 'open' | 'all',
    range?: 'this-week' | 'last-week' | 'this-month' | 'last-month' | 'custom' | 'all',
    from?: string,           // YYYY-MM-DD
    to?: string,             // YYYY-MM-DD
    q?: string,
    page?: number,           // default 1
    pageSize?: number        // default 20, max 50 (keeps LLM payload compact <= 8 KB)
  }
  ```
- **Flagship Flow (`mode: 'reviewer_backlog'`, e.g., *"宋效明还有多少简历没筛？"*)**:
  1. Resolve `reviewerId` (if only `reviewerQuery` given, call `screening_search_reviewers`; if `0` matches → `REVIEWER_NOT_FOUND`; if `>1` matches → `REVIEWER_DISAMBIGUATION_REQUIRED` returning names/departments/employeeNos so `@zp` asks HR to pick).
  2. Call `screening_identity` (cached in-memory for 5 min per token hash) to check `role` (`'admin'` vs `'member'`).
  3. If `admin`: call `screening_execution_statistics({ reviewerId, range: range ?? 'all', platform, from, to })` for exact company-wide totals + per-role breakdown AND `screening_query_results({ reviewerId, status: 'pending', platform, from, to, page: 1, pageSize: 20 })` for top pending candidates.
  4. If `member` (or if `execution_statistics` returns HTTP 403): call `screening_query_results({ reviewerId, status: 'pending', ... })` + `status: 'hold'` across HR's visible batches, return `scope: 'my_visible_batches_only'`, `degradedFromAdmin: true`, exact pending/hold counts, top pending candidates, and a plain-Chinese note explaining scope clearly.
- **Hard Payload Cap**: Truncate verbose `reportMarkdown` / long notes in list modes so tool output stays compact (`≤ 8 KB`), avoiding `/tmp` spills in `@zp` chat!

---

## 4. Cross-Cutting Security Matrix & Zero-Impact Red Line Guarantees

### 4.1 Code-Level Permission Matrix (Enforced in `ctx.tools.guard` + `tools/pre-execute`)

| Tool / Action Scope | `@zp` HR Direct Turn (`source.kind === 'user'`) | `@zp` Scheduled Turn (`source.kind === 'schedule'`) | `@zp` Bot Report Turn (`source.kind === 'agent-message'`) | 4 Platform Specialists (`@boss`/`@zhilian`/`@liepin`/`@job51`) | `@beisen` | `@xs` (`commission`) | `[DINGTALK_HM_SESSION]` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `recruit_channel_handover_control` (`status`) | ✅ | ✅ | ✅ | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_channel_handover_control` (`takeover_human` / `release_to_ai`) | ✅ | ❌ `SCHEDULED_TURN_MUTATION_FORBIDDEN` | ❌ `NON_HUMAN_TURN_MUTATION_FORBIDDEN` | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_ops_control` (`overview`) | ✅ | ✅ | ✅ | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_ops_control` (`pause/resume/run_schedule`, `stop/close_ticket`) | ✅ | ❌ `SCHEDULED_TURN_MUTATION_FORBIDDEN` | ❌ `NON_HUMAN_TURN_MUTATION_FORBIDDEN` | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_local_ledger_summary` | ✅ | ✅ | ✅ | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_local_candidate_lookup` | ✅ | ✅ | ✅ | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_calibration_manage` (`list_failed_pushes`) | ✅ | ✅ | ✅ | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_calibration_manage` (`set_verdict`, `configure_job_auto_push`, `retry_failed_push`, `cleanup_job_drafts`) | ✅ | ❌ `SCHEDULED_TURN_MUTATION_FORBIDDEN` | ❌ `NON_HUMAN_TURN_MUTATION_FORBIDDEN` | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |
| `recruit_zhiyu_query` (all read-only modes) | ✅ | ✅ | ✅ | ❌ `ZP_ONLY_TOOL` | ❌ `ZP_ONLY_TOOL` | ❌ `tools.deny` + runtime | ❌ `DINGTALK_HM_FORBIDDEN` |

#### Fail-Closed Implementation Rules in `dsh-plugin.ts`:
1. **New Guard Function `evaluateChiefOfStaffToolGuard(...)`** called from BOTH `ctx.tools.guard` and `ctx.on('tools/pre-execute')`:
   - Checks `DINGTALK_HM_FORBIDDEN_CHIEF_OF_STAFF_TOOLS` (all 6 new tools) → immediate hard deny (`DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN`) if `isActiveDingTalkHmExec(exec, sessionId)`.
   - Checks `callerDomain === 'commission'` → already blocked by `exec.name.startsWith('recruit_')` (`COMMISSION_RECRUITING_TOOL_FORBIDDEN`) PLUS all 6 tools added to `ALL_RECRUITING_TOOL_NAMES` (`commission-isolation.ts`) and `FALLBACK_ALL_RECRUITING_TOOL_NAMES` (`scripts/bootstrap-hr-desktop.mjs`, `scripts/setup-recruiting-bots.mjs`) for 100% `bot.tools.deny` parity!
   - Checks `domainResolver.isDispatcherSession(sessionId)` → if `false` (or `sessionId` unresolved) → immediate hard deny (`ZP_ONLY_TOOL_FORBIDDEN`).
   - For write actions (`isChiefOfStaffWriteCall(toolName, args)`): checks `activeTurnTriggerBySession.get(sessionId)`:
     - `'schedule'` → `SCHEDULED_TURN_MUTATION_FORBIDDEN`
     - `'agent-message'` → `NON_HUMAN_TURN_MUTATION_FORBIDDEN`
     - Only `'user'` (explicit HR direct message in desktop/mobile chat) is permitted!
2. **`session/event` Trigger Tracking**:
   - In `ctx.on('session/event', ...)` (`dsh-plugin.ts:9337`): on `event.type === 'user/message'`, inspect `event.data?.source?.kind`:
     - `'schedule'` (excluding `[SCHEDULE CHANGE]` notices) → `activeTurnTriggerBySession.set(sessionId, 'schedule')`
     - `'agent-message'` → `activeTurnTriggerBySession.set(sessionId, 'agent-message')`
     - Otherwise (direct desktop/mobile human input, not `[DINGTALK_HM_SESSION]`) → `activeTurnTriggerBySession.set(sessionId, 'user')`
   - Clear `activeTurnTriggerBySession.delete(sessionId)` on `turn/end | turn/abort | turn/error` and session dispose.

### 4.2 Zero-Impact Verification on Existing 4 Red Lines

| Red Line | Guarantee Under Item #340 | Verification Mechanism |
| :--- | :--- | :--- |
| **1. Bulk Sourcing / Reading / Greeting / Messaging Stays with Specialists** | `@zp` gets **zero** new platform scraping/messaging tools; single-account serial mutex (`concurrency = 1`) and all 4 platforms' anti-ban pacing (`BOSS 8~15s`, `Zhilian 6~15s/15~30s + 35/day`, `Liepin 20~45s`, `51job 15~30s`) remain 100% untouched. | Static diff check + existing anti-ban test suite passes 100%. |
| **2. `platform-stop.json` Risk Holds Remain `BOT_CLEAR_HOLD_FORBIDDEN`** | `recruit_channel_handover_control` has no `clear_stop` action and hard-refuses `release_to_ai` if `hasHold`, `intervention_required`, `logged_out`, or `platform-stop.json` exists. `guard-policy.ts` remains untouched. | Golden Eval `E-340-01` explicitly asserts `BOT_CLEAR_HOLD_FORBIDDEN` on risk hold + `platform-stop.json`. |
| **3. 4-Platform Job Writes Remain `BOT_JOB_WRITE_DISABLED`** | `recruit_calibration_manage` only writes local `JobPromptStore` (`job-prompts.json`); zero platform job write calls exist anywhere in Item #340. | Existing `BOT_JOB_WRITE_DISABLED` tests untouched and passing. |
| **4. Zero Silent Resends / Zero Unconfirmed Outbound Writes / Zero `patches/`·`services/`·`apps/mobile` Edits** | `retry_failed_push` hard-blocks exit-code-4 (`unknown`) and requires `confirmedByUser: true`; `configure_job_auto_push` preview-first + watermark-protected; `stop_ticket` bulk mode preview-first + refuses active CLI processes; **0 bytes changed in `patches/`, `services/`, `apps/mobile/`**. | Golden Evals `E-340-04`, `E-340-06` + `git diff --stat patches/ services/ apps/mobile` == empty. |

---

## 5. Modular Implementation Plan & Milestone Split

All changes stay cleanly inside `packages/dsh-plugin-recruiting/`, `presets/`, and `scripts/` (0 bytes in `patches/`, `services/`, `apps/mobile/`):

| Milestone | Scope | Exact Files to Create / Update | Est. Effort |
| :--- | :--- | :--- | :--- |
| **M1: Security Infrastructure & Pillar 1 (Governance)** | Turn-trigger tracking (`activeTurnTriggerBySession`), `evaluateChiefOfStaffToolGuard`, `recruit_channel_handover_control`, `recruit_ops_control`, `RoundHygieneSupervisor` public overview/schedule/ticket methods, `SpecialistBlockerWatcher.resolveAlertsByTicketId`, `@xs` `tools.deny` parity. | `src/host/services/round-hygiene-supervisor.ts`, `src/host/services/specialist-blocker-watcher.ts`, `src/host/services/commission-isolation.ts`, `src/host/tools.ts`, `src/host/dsh-plugin.ts`, `scripts/bootstrap-hr-desktop.mjs`, `scripts/setup-recruiting-bots.mjs` | ~1.0 day |
| **M2: Pillar 2 (Offline Ledger & Shift Report)** | New `LocalLedgerAggregator` service reading all 4 SQLite DDLs (`boss`, `zhilian` distinct-requestId, `liepin`, `51job`) + `TalentPoolStore` + `CaptureBatchStore` + `JobPromptStore` + `ZhilianExportQuotaStore` in `<100ms`; register `recruit_local_ledger_summary` & `recruit_local_candidate_lookup`. | `src/host/services/local-ledger-aggregator.ts` *(new)*, `src/host/tools.ts`, `src/host/dsh-plugin.ts`, `src/host/index.ts` | ~1.0 day |
| **M3: Pillar 3 (Calibration & Auto-Push Governance)** | `recruit_calibration_manage` (`set_verdict` with canonical verdict mapping + dual-store SSE sync, `configure_job_auto_push` with reviewer `uniqueMatch` check + watermark preservation, `list_failed_pushes`, `retry_failed_push` with exit-4 hard block, `cleanup_job_drafts`). | `src/host/services/calibration-manage-service.ts` *(new)*, `src/host/tools.ts`, `src/host/dsh-plugin.ts` | ~1.0 day |
| **M4: Pillar 4 (Direct Read-Only Zhiyu Queries)** | Add `ZHIYU_READONLY_SKILL_TOOLS` allowlist + `callReadOnlySkillTool` + query helpers in `ZhiyuClient`; register `recruit_zhiyu_query` (all 9 read-only modes including `reviewer_backlog` with admin/member graceful degradation). | `src/host/services/zhiyu-client.ts`, `src/host/services/zhiyu-query-service.ts` *(new)*, `src/host/tools.ts`, `src/host/dsh-plugin.ts` | ~0.75 day |
| **M5: `@zp` Persona / Playbook & Golden Eval Suite** | Update `@zp` persona & `zp-dispatch-playbook/SKILL.md` with Chief-of-Staff routing rules (answer ledger/Zhiyu/status queries directly in 1 call without dispatching specialists; keep ≤5-line HR language; enforce confirmation before bulk ticket close / auto-push enable / push retry); run full Vitest + `E-340-01..06` Golden Eval suite. | `presets/bots-team.json`, `presets/zhiyu-recruiting/AGENTS.md`, `presets/skills/zp-dispatch-playbook/SKILL.md`, `tests/item-340-chief-of-staff.eval.test.ts` *(new)* | ~0.75 day |

*(Optional decoupled follow-up — NOT blocking Item #340)*: **Phase 2B+ in `ciqtek-italent-agent`** to expose 3 admin-only read-only MCP tools (`screening_positions`, `screening_hrbp_results`, `screening_dingtalk_deliveries`) via the same personal `sk_screening_*` OneID token if Owner wants company-wide position funnel & DingTalk delivery logs inside `@zp`.

---

## 6. Golden Eval Plan (`E-340-01` through `E-340-06`)

All 6 eval cases run 100% deterministically in Vitest using fixture SQLite DBs, mock local `/__dsh_bots` HTTP server, and mock Zhiyu `/api/skill/call` HTTP server (zero live platform calls, zero network flakes):

| Eval ID | Scenario | Exact Assertions (Pass Criteria) |
| :--- | :--- | :--- |
| **`E-340-01`** | **Pillar 1 Takeover & Risk-Hold Ironclad Red Line** | 1. `@zp` HR Direct Turn: `takeover_human` transitions `idle → manual_human_takeover`; `release_to_ai` transitions `manual_human_takeover → idle` (`aiCanExecute: true`).<br>2. When slot has `platform-stop.json` OR `state === 'intervention_required'` (`paused_risk`) OR `logged_out`, `release_to_ai` returns `ok: false, code: 'BOT_CLEAR_HOLD_FORBIDDEN'` / `'CHANNEL_AUTH_REQUIRED'`, and `platform-stop.json` remains intact on disk.<br>3. On `@zp` Scheduled Turn (`source.kind === 'schedule'`) or Specialist session (`@boss`), `takeover_human` and `release_to_ai` are hard-denied at `ctx.tools.guard`. |
| **`E-340-02`** | **Pillar 1 Unified Ops Overview & Safe Stale-Ticket Cleanup** | 1. `recruit_ops_control(action: 'overview')` returns active/paused recruiting schedules + 3 stale `blocked` tickets while **omitting** any `@xs` commission schedules/tickets.<br>2. `pause_schedule` / `resume_schedule` invoke `POST /__dsh_bots/schedules/toggle` cleanly.<br>3. `stop_ticket(staleBlockedOnly: true)` without `confirmedByUser: true` returns dry-run preview (0 HTTP POSTs); with `confirmedByUser: true`, stops idle blocked tickets AND clears `SpecialistBlockerWatcher` alerts, while **hard-refusing (`ACTIVE_CLI_PROCESS_RUNNING`)** a ticket whose platform has `activeCliCount === 1`! |
| **`E-340-03`** | **Pillar 2 Zero-Network `<100ms` 4-Platform Ledger & Candidate Lookup** | 1. Populates fixture `boss-ledger.sqlite`, `zhilian-ledger.sqlite` (with paired `submitted_or_unknown` + `confirmed` rows!), `liepin-ledger.sqlite` (`budget='greet'/'view'`), `51job-ledger.sqlite`, `TalentPoolStore`, and `ZhilianExportQuotaStore`.<br>2. `recruit_local_ledger_summary({ range: 'today' })` finishes in **`<100ms`** with **0 network calls**, exact non-double-counted Zhilian greets (`X/35` cap + `Y/15` export cap), accurate Asia/Shanghai day cutoffs, and valid `shiftReportMarkdown`.<br>3. `recruit_local_candidate_lookup({ query: '张伟' })` returns cross-platform history with `ambiguousNameMatch: true` for two distinct homonyms (never conflating them) and masks local file paths. |
| **`E-340-04`** | **Pillar 3 Calibration Verdicts, Auto-Push Governance & Failed-Push Safety** | 1. `set_verdict` maps `approved`/`rejected`/`pending` accurately onto `aligned`/`false_positive`/`false_negative`/`unreviewed` across AI-recommend, AI-reject, and unrated candidates, updating BOTH `TalentPoolStore` and `CaptureBatchStore`.<br>2. `configure_job_auto_push` refuses ambiguous reviewer name (`REVIEWER_DISAMBIGUATION_REQUIRED`), previews when `confirmedByUser !== true`, and on `confirmedByUser: true` finalizes JD + stamps server `enabledAt` watermark; confirms historical pre-enable attachment is still skipped by `AutoZhiyuPushService` Gate G3 (`HISTORICAL_ATTACHMENT_BEFORE_WATERMARK`).<br>3. `retry_failed_push` retries `status === 'failed'` only when `confirmedByUser === true`, and **hard-blocks** `status === 'unknown'` (exit code 4) with `PUSH_LOCKED_UNKNOWN` and HR-rejected candidates with `HUMAN_VETOED_UNSUITABLE`. |
| **`E-340-05`** | **Pillar 4 Read-Only Zhiyu Queries, Reviewer Backlog & RBAC Graceful Degradation** | 1. **Admin HR**: `recruit_zhiyu_query({ mode: 'reviewer_backlog', reviewerQuery: '宋效明' })` resolves `uniqueMatch: true`, invokes `screening_execution_statistics` + `screening_query_results`, returns exact company-wide pending count + per-role breakdown.<br>2. **Normal HR (`member`)**: Mock `screening_execution_statistics` returns HTTP 403 → tool does NOT crash, degrades cleanly to `screening_query_results` with `scope: 'my_visible_batches_only'`, `degradedFromAdmin: true`, and plain-HR scope note.<br>3. **Unauthenticated HR**: Mock returns HTTP 401 → returns `ZHIYU_AUTH_REQUIRED` with left-tab auth guidance.<br>4. **Write-Block**: Attempting any write MCP tool via `ZhiyuClient.callReadOnlySkillTool` throws `ZHIYU_READONLY_VIOLATION` with 0 HTTP calls; confirms zero `sk_analytics_ro_*` header or token usage anywhere. |
| **`E-340-06`** | **Cross-Cutting Isolation Matrix (`[DINGTALK_HM_SESSION]`, `@xs`, Specialists, `@beisen`)** | 1. Every one of the 6 new tools is **hard-blocked** inside `[DINGTALK_HM_SESSION]` (`DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN`).<br>2. Every one of the 6 new tools is present in `ALL_RECRUITING_TOOL_NAMES` AND both script fallback arrays (`bootstrap-hr-desktop.mjs`, `setup-recruiting-bots.mjs`) AND runtime-blocked for `@xs` (`COMMISSION_RECRUITING_TOOL_FORBIDDEN`).<br>3. All 4 platform specialists (`@boss`/`@zhilian`/`@liepin`/`@job51`) and `@beisen` are hard-blocked (`ZP_ONLY_TOOL_FORBIDDEN`) from invoking any of the 6 Chief-of-Staff tools.<br>4. `git diff patches/ services/ apps/mobile` is 0 bytes. |

---

## 7. Key Trade-Offs & Gate 2 Decisions for Owner Approval

1. **Tool Count & Granularity (6 Tools vs. 10+ Tools)**:
   - **Recommendation**: Ship **6 cohesive, action-dispatched tools** (`recruit_channel_handover_control`, `recruit_ops_control`, `recruit_local_ledger_summary`, `recruit_local_candidate_lookup`, `recruit_calibration_manage`, `recruit_zhiyu_query`) instead of 12+ micro-tools. Keeps `@zp`'s tool schema compact (lower prompt token overhead per turn on both Desktop & Mobile) while keeping read/write boundaries crystal clear for `ctx.tools.guard`.
2. **Pillar 4 Scope (Zero Zhiyu Server Changes in Phase 2A vs. Adding 3 Optional Admin MCP Tools in Phase 2B+)**:
   - **Recommendation**: Ship **Phase 2A purely inside `ciqtek-zhiyu-dsh`** using the 10 read-only MCP tools ALREADY live in `ciqtek-italent-agent/apps/screening/server/mcp.mjs` (`screening_identity`, `screening_list_batches`, `screening_get_batch`, `screening_query_results`, `screening_lookup_candidate`, `screening_batch_feedback`, `screening_quality_check`, `screening_list_tasks`, `screening_execution_statistics`, `screening_hrbp_statistics`)—immediately covering personal overview, batch progress, candidate status, reviewer backlog (*"宋效明还有多少没筛"*), and admin execution/HRBP stats with **zero server deployment risk** and **zero `sk_analytics_ro_*` exposure**. Defer position-funnel & DingTalk delivery logs (`/api/admin/positions`, `/api/admin/dingtalk/deliveries`) to an optional Phase 2B+ PR in `ciqtek-italent-agent` if needed.
3. **Read-Only Chief-of-Staff Tools Allowed on `@zp` Scheduled Turns**:
   - **Recommendation**: Hard-block ALL Pillar 1 & Pillar 3 **write actions** during `@zp` scheduled turns (`SCHEDULED_TURN_MUTATION_FORBIDDEN`), while allowing **read-only** `recruit_local_ledger_summary`, `recruit_zhiyu_query`, and `overview`/`status` on `@zp` scheduled turns so HR can optionally set up a daily 18:30 *"自动发今日收班日报 + 知遇待筛提醒"* routine on `@zp`.
4. **Confirm Gate 2 Go-Ahead**:
   - Approve M1–M5 implementation plan (6 tools + `E-340-01..06` Golden Evals, 0-byte `patches/`/`services/`/`apps/mobile` diff) to proceed into Phase 2 implementation?
