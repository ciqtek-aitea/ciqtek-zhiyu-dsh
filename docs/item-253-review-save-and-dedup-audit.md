# Item #253 Phase 1 — Root-Cause Audit & Fix Plan: Review-Save Channel Defect & Workbench Duplicate Resumes

- **Date**: 2026-12-12
- **Mode**: 100% Read-Only Investigation (zero business code edits, zero mutations to `~/.local/share/zhiyu-workbench/`, `~/.dsh/`, or host session files)
- **Privacy Guarantee**: **ZERO PII** — all candidate identifiers below use SHA-256 hash prefixes, UID length/format shapes, error codes, tool names, and aggregate counts only.

---

## Executive Summary

| Bug | Live Symptom | Verified Root Cause | Scope / Impact |
| :--- | :--- | :--- | :--- |
| **Bug 1: 评分回写校准台通道缺陷** | `@zhilian`（`ticket-tbvolltbi` 17:03）与 `@boss`（`ticket-tl0rk2coz` 12:14、`ticket-tzhkaptqk` 12-11）均在调用 `recruit_round_save_review` 时反复报错、0% 落盘 | **3 层叠加插件缺陷**：(1) `dsh-plugin.ts:4112-4123` 将 `jobContext` 与 `candidates.items` 声明为 `type: 'json'`，`compileValueSpecToJsonSchema`（`1624-1626`）编译为**无 `"type": "object"`** 的裸 schema，导致 `glm-5.3-flash` 100% 将 `jobContext` 序列化为 JSON 字符串；(2) `tools.ts:238-245` 的 `saveReviewInputSchema` 缺少 JSON 字符串预处理（其他工具已用 `optionalJsonObjectField`），直接触发 Zod `jobContext: Expected object, received string`；(3) `dsh-plugin.ts:4115` 描述误导为 `jobId`（实际必填 `key`），且 `reviewCandidateSchema` 强校验未文档化的 `attachment` / `pushState` 等必填项 | **全四平台（`@zhilian` / `@boss` / `@liepin` / `@job51`）共通缺陷**。全量 69 次历史调用失败 37 次（53.6%）；切换 `glm-5.3-flash` 后 **26/26 次全部失败（0% 成功率）** |
| **Bug 2: 审阅台看到相同简历（去重问题）** | 校准台侧栏可见重复简历卡片（含同一人跨多批次出现、同平台双 UID 拆分、甚至同一人一份显示「已推知遇」另一份显示「未推送」） | **两类实证根因**：<br>• **Category A（同 canonical `uid` 跨多 `#N` 批次重复展示）**：本机 **37 人 / +43 条重复行**（`210` 行 vs `167` 唯一人），`hr-chuangan-relay` **16 人 / +16 条重复行**（`129` 行 vs `113` 唯一人）。`recordAttachmentCapture(surfaceInFreshImBatch: true)` 与 `recordReviewBatch` 在新批次插入成员但不从旧批次移出，`ReviewWorkbench.tsx` 仅对计数器做 `dedupeCandidatesByUid` 而不对渲染列表去重。<br>• **Category B（同平台多 UID 别名拆分）**：本机 **10 对实证拆分**（智联 **8 对** + BOSS **2 对**，另有 BOSS `uid="0"` 碰撞隐患 1 条，全部在前台可见），源于 `extractGenericPlatformResume` 未提取智联 `user.id` / `resume.id`、BOSS 历史 748-char 轮换 `securityId` 未回填合并、`userId===0` 被转为 `"0"`，以及 `archiveVerifiedOriginalAttachment` / `consolidateAliasEntriesUnlocked` 未按 `attachment.sha256` / `originalResumeSha256` 合并。<br>• **Category C（跨平台重复）**：本机与 `hr-chuangan-relay` 当前均为 **0 对**（仍需设计非破坏性关联与防重推兜底） | 本机前台 `24` 个批次共渲染 `210` 行，实际去重后含 **43 行 Category A 重复** + **10 对 Category B 同人拆卡**（含 1 对高危知遇双推隐患 `attSha=cfedc5c78326`） |

---

## Part 1 — Bug 1 Root-Cause Investigation: `recruit_round_save_review` Channel Defect

### 1.1 Live Runtime Telemetry (Zero-PII Extraction from `~/.dsh/sessions/`)

Scanned all DSH recruiting workspace sessions (`~/.dsh/sessions/--Users-zhupeng-Documents-deepseek-harness-zhiyu-recruiting--/*/session.v4.jsonl.zstd`), totaling **69** `recruit_round_save_review` calls across 3 active platforms (`@job51` shares the exact same tool definition):

| Platform | Total Calls | Succeeded | Failed | Failure Rate | `jobContext` Sent as JSON String | `jobContext` Sent as Object |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `zhilian` | 35 | 19 | 16 | 45.7% | 8 | 27 |
| `boss` | 18 | 0 | 18 | **100.0%** | 17 (+1 omitted) | 0 |
| `liepin` | 16 | 13 | 3 | 18.8% | 0 | 16 |
| **Total** | **69** | **32** | **37** | **53.6%** | **25** | **43** |

**100% Failure Regime Since `glm-5.3-flash` Cutover (Dec 11–12)**:

| Session ID | Timestamp (UTC) | Model | Platform | Calls | OK | Failed | Exact Error Signature (`ToolArgsError` / `INVALID_ARGS`) |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
| `ticket-tbvolltbi` | `2026-12-12T08:56–08:58Z` (16:56–16:58 CST) | `glm-5.3-flash` | `zhilian` | 4 | 0 | **4** | `seq=378`: `jobContext: Expected object, received string; candidates.0.attachment.kind: Invalid enum value. Expected 'original_attachment' \| 'none', received 'pdf'`<br>`seq=383/395/400`: `jobContext: Expected object, received string` (all 4 sent valid JSON object string with parsed keys `["city","jobId","key","platform","title",...]`) |
| `ticket-tl0rk2coz` | `2026-12-12T03:58–04:01Z` (11:58–12:01 CST) | `glm-5.3-flash` | `boss` | 7 | 0 | **7** | `seq=279`: `jobContext: Expected object, received string; candidates.0..3.{score,evidence[].claim,draftReason,attachment,pushState}: Required`<br>`seq=305/310/315/325/335`: `jobContext: Expected object, received string` (note `seq=310/315/325/335` also omitted `jobContext.key`, sending `jobId` instead!)<br>`seq=320`: `missing required property "jobContext"` (probe without `jobContext`) |
| `ticket-t5ia75wsp` | `2026-12-11T06:30–06:31Z` (14:30–14:31 CST) | `glm-5.3-flash` | `zhilian` | 4 | 0 | **4** | `seq=466`: `jobContext: Expected object, received string; candidates.0..4.{attachment,pushState}: Required`<br>`seq=471`: `jobContext: Expected object, received string; candidates.0..4.pushState: Required`<br>`seq=476`: `jobContext: Expected object, received string`<br>`seq=481`: `jobContext: Expected object, received string; candidates: Array must contain at least 1 element(s)` |
| `ticket-tzhkaptqk` | `2026-12-11T06:04Z` (14:04 CST) | `glm-5.3-flash` | `boss` | 11 | 0 | **11** | All 11 calls sent `jobContext` as JSON string (`jcStr=11, jcObj=0`), failing with `jobContext: Expected object, received string` plus initial missing/enum errors on `decision`, `evidence[].claim`, `attachment.*`, `pushState` |

**Even prior to `glm-5.3-flash` (Dec 7–10)**, 11 additional failures occurred across `zhilian` & `liepin` due to undocumented strict candidate/jobContext fields:
- `jobContext.key: Required` (2×)
- `candidates.N.attachment: Required` / `attachment.kind: 'pdf' | 'online_resume'` / `attachment.localPath: ""` (min 1) / `attachment.sha256` regex
- `candidates.N.pushState: Required` (forcing bots to fabricate bogus `{ status: "not_pushed", requestId: "n/a", batchId: "n/a" }`!)
- `candidates.N.evidence.0.claim: Required` (bots guessed `field` instead of `claim`)
- `candidates.N.decision: Invalid enum value ('hold')`
- `candidates.N.experienceYears: Expected string, received number`

### 1.2 Exact Code-Level Root Cause Chain

1. **Primary Root Cause — `type: 'json'` strips `"type": "object"` from Tool JSON Schema** (`packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:1624-1626, 4112-4123`):
   - `dsh-plugin.ts:4112-4123` registers `recruit_round_save_review` parameters as:
     - `jobContext: { type: 'json', required: true, description: '职位上下文对象（含 jobId、title、city、requirements 等）。' }`
     - `candidates: { type: 'array', required: true, items: { type: 'json' }, ... }`
   - `compileValueSpecToJsonSchema` (`dsh-plugin.ts:1624-1626`) compiles `{ type: 'json' }` to `{ description: ... }` (**no `"type": "object"`, no `properties`**), and `items: { type: 'json' }` to `{}`.
   - Confirmed directly in `request/header` of `ticket-tbvolltbi` & `ticket-tl0rk2coz`:
     ```json
     "jobContext": { "description": "职位上下文对象（含 jobId、title、city、requirements 等）。" },
     "candidates": { "type": "array", "description": "...", "items": {} }
     ```
   - Under `glm-5.3-flash`'s tool-call generator, a typeless JSON parameter (unlike `type: "object"`, which `recruit_channel_recommend` at `dsh-plugin.ts:4506` and `recruit_channel_search` at `dsh-plugin.ts:4558` already use!) is **deterministically serialized as a JSON string** across all retries.

2. **Secondary Root Cause — `saveReviewInputSchema` lacks JSON-string coercion** (`packages/dsh-plugin-recruiting/src/host/tools.ts:157-174, 238-245`):
   - `tools.ts:157-174` already defines `optionalJsonObjectField` (`z.preprocess` parsing JSON object strings) for `recruit_channel_*` (`extraInput`, `input`, `downloadInput`, `candidate`, `conversation`).
   - `saveReviewInputSchema` (`tools.ts:238-245`) bypasses `z.preprocess` and directly validates raw `jobContextSchema` and `z.array(reviewCandidateSchema)` — immediately throwing `ToolArgsError('INVALID_ARGS')` at `dsh-plugin.ts:4164-4167` before `tools.ts:2266` is ever reached!
   - *(Adjacent hygiene finding)*: Legacy `recruit_liepin_{recommend,search,resume,attachments}` (`tools.ts:210, 216, 224, 234`) and `recruit_dingtalk_hm_ask` (`dsh-plugin.ts:6324, 6337`, `type: 'json'` for `staffIds`/`questions`) + `recruit_job_prompt_save` (`dsh-plugin.ts:6434`, `platformKeywords: { type: 'json' }`) share the same un-coerced `type: 'json'` exposure hazard on `glm-5.3-flash`.

3. **Tertiary Root Cause — Schema vs. Description Contradictions & Unnecessary Required Fields** (`dsh-plugin.ts:4101-4130`, `schemas.ts:301-339`):
   - `dsh-plugin.ts:4115` tells the LLM `含 jobId、title、city、requirements 等`, **omitting `key`**, while `jobContextSchema` (`schemas.ts:334-339`) hard-requires `key: z.string().min(1)` and ignores `jobId`.
   - `dsh-plugin.ts:4120` sends `"items": {}` (zero field hints for `candidates[]`), while `reviewCandidateSchema` (`schemas.ts:301-332`) hard-requires `attachment` (5 subfields including 64-hex `sha256` & `min(1)` nullable strings) and `pushState` (3 subfields) — even though `talentPoolStore.enrichRoundCandidates` (`tools.ts:2278-2284`) hydrates real verified attachments and `pushState` from disk! Forcing LLMs to pass `attachment` and `pushState` both causes validation loops and tricks bots into writing dummy `requestId: "n/a"` / `batchId: "n/a"`.
   - `dsh-plugin.ts:4101-4130` omits the optional `account` parameter (even though `saveReviewInputSchema` at `tools.ts:241` and `presets/bots-team.json:17` reference it), and `dsh-plugin.ts:4097` / `tools.ts:2263` still contain stale Liepin-only phrasing (`recruit_liepin_resume`) and outdated `绝不自动推送知遇` text (conflicts with Item #230 finalized-JD auto-push).
   - **Guard Policy check**: `guard-policy.ts` has no rejection rule on `recruit_round_save_review`; all 37 failures occurred at `dsh-plugin.ts:4164-4167` (`saveReviewInputSchema.safeParse(args)`).
   - **4-Platform Verification**: `@zhilian`, `@boss`, `@liepin`, and `@job51` all invoke the identical `recruit_round_save_review` registration in `dsh-plugin.ts:4095`. All 4 specialists are affected equally.

### 1.3 Surgical Fix Plan for Bug 1

1. **Tool Parameter Schema in `packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts:4095-4130`** (compliant with `assertExplicitAdditionalProperties` at `1588-1614`):
   - Replace `jobContext: { type: 'json' }` with an explicit `type: 'object', additionalProperties: true, properties: { key: { type: 'string', description: '岗位 key（或 jobId；缺省时自动回退 jobId/title）' }, jobId: { type: 'string' }, title: { type: 'string', required: true }, requirements: { type: 'string' }, recruitmentType: { type: 'string', enum: ['social', 'campus', 'unknown'] } }`.
   - Replace `candidates.items: { type: 'json' }` with an explicit `type: 'object', additionalProperties: true, properties: { uid: { type: 'string', required: true }, name: { type: 'string', required: true }, decision: { type: 'string', enum: ['recommend', 'review', 'reject'], required: true }, score: { type: 'number', required: true }, summary: { type: 'string', required: true }, evidence: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { claim: { type: 'string', required: true }, sourceQuote: { type: 'string', required: true } } } }, gaps: { type: 'array', items: { type: 'string' } }, draftReason: { type: 'string' }, sourcingChannel: { type: 'string', enum: ['recommend', 'search', 'im'] }, currentTitle/company/salary/experienceYears/education/city: { type: 'string' } }` — **explicitly document that `attachment` and `pushState` are optional and auto-hydrated by host!**
   - Add `account: ACCOUNT_PARAM_SPEC` to `recruit_round_save_review` parameters, and fix the stale description (`recruit_channel_resume`, Item #230 auto-push note).
   - *(Bonus hygiene)*: Also apply JSON-string preprocessing / explicit `type: 'object'` or `type: 'array'` to `recruit_dingtalk_hm_ask` (`staffIds`, `questions`), `recruit_job_prompt_save` (`platformKeywords`), and `recruit_liepin_*` `input`/`extraInput`/`downloadInput`.

2. **Defensive Input Normalization in `packages/dsh-plugin-recruiting/src/host/tools.ts:238-245`** (keep persisted `reviewRoundFileSchema` strict while making tool input `saveReviewInputSchema` forgiving):
   - Parse JSON-stringified `jobContext`, `candidates`, and individual `candidates[i]` via `z.preprocess` (handles double-serialized strings from any model).
   - Normalize `jobContext`: fallback `key = key ?? jobId ?? title` (trimmed non-empty), preserving `title`, `requirements`, `recruitmentType`.
   - Normalize each candidate input before producing strict `ReviewCandidate`:
     - `attachment`: optional; default `{ kind: 'none', verified: false, localPath: null, sha256: null, filename: null }`. If provided: coerce `kind` aliases (`'pdf'|'word'|'doc'|'docx'|'file'|'attachment'` → `'original_attachment'`, `'online_resume'|'online'|''` → `'none'`), coerce empty/placeholder strings (`""`, `"n/a"`, `"none"`, `"null"`) on `localPath`/`sha256`/`filename` → `null`, and ignore invalid/non-64-hex `sha256` (host `enrichRoundCandidates` will still attach the real verified file!).
     - `pushState`: optional; default `{ status: 'not_pushed', requestId: null, batchId: null }`. Strip placeholder `"n/a"` / `"none"` / `""` on `requestId`/`batchId` → `null`.
     - `evidence`: default `[]`; accept `{ field, sourceQuote }` or `{ point, sourceQuote }` as alias for `{ claim, sourceQuote }`.
     - `gaps`: default `[]`; `draftReason`: default to `summary` if omitted; `summary`: default `''`.
     - `decision`: normalize lowercase + safe synonyms (`'hold'|'maybe'|'pending'|'borderline'` → `'review'`, `'pass'|'strong_recommend'` → `'recommend'`, `'fail'|'no'` → `'reject'`).
     - `experienceYears` / `salary`: accept `number` or `string` (coerce finite number to string).
     - `score`: accept numeric string (e.g. `"72"` → `72`), clamp/validate `0..100`.
   - **Safety invariant preserved**: `enforceRoundGrounding` (`sourceQuote` verbatim verification) and `reviewRoundFileSchema.parse` (`tools.ts:2322`) remain 100% strict; `attachment` / `pushState` from disk always take precedence over untrusted LLM fields in `enrichRoundCandidates` and `recordRoundEvaluations`.

3. **Skill & Prompt Alignment (`presets/skills/{zhilian,boss,liepin,51job}-cli-manual/SKILL.md`, `presets/zhiyu-recruiting/AGENTS.md`)**:
   - Add a concise 10-line minimal JSON example for `recruit_round_save_review` showing exact `{ roundId, platform, mergeMode: "merge", jobContext: { key, title, requirements }, candidates: [{ uid, name, decision, score, summary, evidence: [{ claim, sourceQuote }], gaps, draftReason }] }` and explicitly noting **do NOT pass dummy `attachment` or `pushState`**.

4. **Unit Tests**:
   - Verify `compileValueSpecToJsonSchema` emits `"type": "object"` for `jobContext` and `candidates.items` and passes `assertExplicitAdditionalProperties`.
   - Verify `saveReviewInputSchema` succeeds on first attempt for: (a) clean minimal payload (no `attachment`/`pushState`), (b) stringified `jobContext` & stringified `candidates` (exact `glm-5.3-flash` payload replay from `ticket-tbvolltbi` & `ticket-tl0rk2coz`), (c) `jobContext` with `jobId` instead of `key`, (d) `evidence[].field`, `attachment.kind: "pdf"`, `pushState.requestId: "n/a"`, numeric `experienceYears`, `decision: "hold"`.
   - Verify all 4 platforms (`zhilian`, `boss`, `liepin`, `51job`) save cleanly and trigger `TalentPoolStore` + `CaptureBatchStore` + `AutoZhiyuPushService` without mutating or downgrading verified attachments/pushState.

---

## Part 2 — Bug 2 Root-Cause Audit: Calibration Workbench Duplicate Resumes

### 2.1 Zero-PII Quantitative Inventory (Local Workbench & `hr-chuangan-relay`)

| Metric | Local Workbench (`~/.local/share/zhiyu-workbench/.workbench`) | Chuangan Neo (`hr-chuangan-relay`) |
| :--- | ---: | ---: |
| `talent-pool/index.json` entries | `221` (`talent-pool/candidates/` dirs: `238`, 17 already merged/orphaned dirs) | `126` (`zhilian: 93`, `liepin: 33`) |
| `batches/index.json` persisted batches | `24` (`#1`–`#24`) | `11` (`#1`–`#11`) |
| Uncovered visible (`legacy_inferred`) candidates | `1` | `0` |
| Total foreground workbench rendered rows (`realBatches`) | `210` (`1` intra-batch alias duplicate collapsed by `listCaptureBatches`) | `129` |
| Unique canonical candidates in `realBatches` | `167` (+ `1` `legacy_inferred` = `168` visible: `zhilian: 144, liepin: 13, boss: 11`) | `113` |
| **Category A — Unique candidates appearing in `>= 2` batches** | **`37`** (`31` × 2 batches, `6` × 3 batches) → **`+43` extra duplicate rows** | **`16`** (`16` × 2 batches) → **`+16` extra duplicate rows** |
| **Category B — Intra-platform alias splits (same person, `>= 2` UIDs)** | **`10` confirmed split pairs** (Zhilian `8` + BOSS `2`, **all 20 entries visible**; plus `1` BOSS `uid="0"` collision hazard) | **`0`** |
| **Category C — Cross-platform duplicates** | **`0`** (across `attSha`, `origSha`, `phoneHash`, `emailHash`, `name+edu`, `name`) | **`0`** |

---

### 2.2 Category A Analysis — Same Canonical `uid` Appearing Across Multiple `#N` Batches

**Observed Distribution (Local: 37 unique candidates, +43 duplicate rows; Chuangan: 16 unique candidates, +16 duplicate rows)**:
1. **T0 Greet/Resume → T1 Attachment Arrival Re-Entry (live Dec 11–12 pattern)**:
   - `[zhilian] kxvQ7I..#837b`: `#22 (ch=recommend, att=false, Dec 11)` → `#24 (ch=im, att=true, Dec 12 16:54)`
   - `[zhilian] kxvQ7I..#47bb`: `#22 (ch=search, att=false, Dec 11)` → `#24 (ch=im, att=true, Dec 12 16:53)`
   - `[zhilian] kxvQ7I..#3650`: `#12 (zhilian-eo-20261209, att=false, Dec 09)` → `#17 (zhilian-unread-attach-20261210-eo, att=true, Dec 10)`
   - `[zhilian] u#06c385aa63`: `#2 (import, att=false, Dec 08)` → `#17 (im, att=true, Dec 10)`
   - `[zhilian] u#d0b645e514`: `#7 (att=true, Dec 09)` → `#17 (im, att=true, Dec 10)`
2. **Multi-Turn / Multi-Round Re-Review & Re-Fetch Overlap**:
   - Zhilian `#4` (`search`) → `#5` (`unread`) → `#6` (`jd20261208`) → `#12`: **27** unique candidates repeated 2×–3× across Dec 8–9 batches.
   - Liepin `#9` → `#10` → `#11`: **2** candidates repeated 2×–3× (`lp_285..#599b` in `#9, #10, #11`; `lp_87e..#ad7f` in `#10, #11`).
   - BOSS `#19` → `#20`: **1** candidate (`yV6ZFh..#cfe7`) repeated across two turns.

**Exact Code Trace**:
- `packages/dsh-plugin-recruiting/src/host/services/capture-batch-store.ts:1400-1409` (`recordAttachmentCapture`): sets `surfaceInFreshImBatch: true`, which (`1265-1275`) creates/reuses a fresh IM batch at the top of the timeline (`#24`), **without removing or marking superseded the candidate's prior entry in `#22` / `#12` / `#2`**.
- `capture-batch-store.ts:1287-1383` (`recordResumeCapture`) & `1416-1588` (`recordReviewBatch`): append/upsert the candidate into the current turn/round batch without deduplicating against older batches.
- `capture-batch-store.ts:2114-2335` (`listCaptureBatches`): deliberately keeps every batch occurrence and only sets `occurrenceCount` / `occurrenceIndex`.
- `packages/dsh-plugin-recruiting/src/client/components/ReviewWorkbench.tsx:490-588`: calls `dedupeCandidatesByUid` for *counters* (`totalUniqueCandidateCount`, `humanFilterCounts`, `filteredUniqueCandidates`), **but renders `filteredBatches.map(b => b.candidates)` directly** — so every Category A candidate visibly appears 2×–3× in the sidebar!

---

### 2.3 Category B Analysis — Intra-Platform Alias Splits (10 Confirmed Pairs + 1 `uid="0"` Hazard)

Every single Category B pair below is **cryptographically or structurally verified** on local disk (zero PII):

#### B-1. Zhilian Splits (8 Confirmed Pairs — 4 Colliding UID Namespaces)

| # | Evidence Signal (Zero-PII) | Copy 1 (`uid` shape, batches, state) | Copy 2 (`uid` shape, batches, state) | Exact Root Cause |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **Identical `attachment.sha256`** (`9ff70217daf8`) | `digits(9)` `u#06c385aa63` (`#2, #17`, `orig=true, att=true, evals=0`) | `token(32)` `kxvQ7I..#4bb1` (`#18`, `orig=false, att=true, evals=1`) | `archiveVerifiedOriginalAttachment` (`talent-pool-store.ts:2873`) & `consolidateAliasEntriesUnlocked` (`3543-3596`) never match/merge by same-platform `attachment.sha256` |
| 2 | **Identical `attachment.sha256`** (`cfedc5c78326`) — **⚠️ DOUBLE-PUSH HAZARD** | `digits(10)` `u#d0b645e514` (`#7, #17`, `att=true, evals=0, push=not_pushed`) | `token(32)` `kxvQ7I..#4a1a` (`#18`, `att=true, evals=1, push=succeeded`) | Same as #1. **Copy 2 was already pushed to Zhiyu (`push=succeeded`), while Copy 1 still shows `not_pushed`!** |
| 3 | **Identical `attachment.sha256`** (`fb5c0c67ca36`) — **BOTH IN `#17`** | `token(32)` `kxvQ7I..#3650` (`#12, #17`, `orig=true, att=true, cid=digits(9)`) | `token(33)` `kxvQ7I..#3a94` (`#17`, `orig=false, att=true, evals=1`; shares 11-char prefix `kxvQ7IuDBSm`) | Zhilian emitted two distinct encrypted tokens (`len=32` vs `len=33`) for the same candidate; no `attachment.sha256` dedup |
| 4 | **Identical `originalResumeSha256`** (`2c191a38283b`) + **`rdv.user.id === Copy2.uid`** | `token(32)` `kxvQ7I..#d992` (`#1`, `orig=true, cid=null`, `rdv.user.id=6eb18af8b1`) | `digits(9)` `u#6eb18af8b1` (`#2`, `orig=true, cid=6eb18af8b1`) | `extractGenericPlatformResume` (`2230-2235`) never extracted `rdv.response.data.user.id` into `candidateId`, AND no `originalResumeSha256` dedup |
| 5 | **`rdv.user.id === Copy2.uid`** (`cedb814730`) + same `name+edu+company` — **BOTH IN `#5`** | `token(32)` `kxvQ7I..#898a` (`#4, #5, #6`, `orig=true, cid=null`, `rdv.user.id=cedb814730`) | `digits(10)` `u#cedb814730` (`#5`, `orig=false, evals=1`) | `extractGenericPlatformResume` missed `rdv.response.data.user.id` & `candidate.userId` → `candidateId=null` → review stub with numeric `userId` failed alias lookup |
| 6 | **`rdv.user.id === Copy2.uid`** (`171f6d4f27`) + same `name+edu+company` — **BOTH IN `#5`** | `token(32)` `kxvQ7I..#00c6` (`#4, #5, #6`, `orig=true, cid=null`, `rdv.user.id=171f6d4f27`) | `digits(9)` `u#171f6d4f27` (`#5`, `orig=false, evals=1`) | Same as #5 |
| 7 | **`rdv.user.id === Copy2.uid`** (`5fa8fb4eaf`) + same `name+edu+company` — **BOTH IN `#5`** | `token(32)` `kxvQ7I..#b9c3` (`#4, #5`, `orig=true, cid=null`, `rdv.user.id=5fa8fb4eaf`) | `digits(10)` `u#5fa8fb4eaf` (`#5`, `orig=false, evals=1`) | Same as #5 |
| 8 | **Identical `rdv.user.id`** (`d198ae23b4`) + **Identical `rdv.resume.id`** (`573cbeb30b`) + identical `workExperiences` | `token(32)` `kxvQ..#aa0e` (`orig=true, cid=null, req_resumeNumber=aa0efcd267`) | `zl_r*(len=15)` `#5f33d079a0` (`orig=true, cid=null, req_resumeNumber=0eb38d0ef1`) | Proves Zhilian's `resumeNumber` can rotate across jobs/channels while `user.id` + `resume.id` remain 100% stable — yet neither `user.id` nor `resume.id` was extracted into `candidateId`/`resumeId`! |

#### B-2. BOSS Splits (2 Confirmed Pairs + 1 Critical `uid="0"` Collision Bug)

| # | Evidence Signal (Zero-PII) | Copy 1 (`uid` shape, batches, state) | Copy 2 (`uid` shape, batches, state) | Exact Root Cause |
| :-: | :--- | :--- | :--- | :--- |
| 9 | **Identical `geekBaseInfo.userId`** (`085d26aebb`) & **`encryptGeekId`** (`733a3ddbba`) | `token(748)` `YOFxMB..#5001` (`#19`, `orig=true, cid=null`) | `token(748)` `6Kvg_N..#30d6` (`#21`, `orig=true, cid=null`) | Legacy BOSS archives saved ephemeral 748-char `securityId` as `uid` with `candidateId=null`. Rotated `securityId` in `#21` created a second folder; `consolidateAliasEntriesUnlocked` (`3543-3596`) never backfilled `geekBaseInfo.userId`/`encryptGeekId` from `original-resume.json` (even though `4905-4921` already knew about this legacy pattern!) |
| 10 | **Identical `geekBaseInfo.userId`** (`9ecfb3079c`) | `token(748)` `3ngziI..#71ce` (`#19`, `orig=true, greet=false, cid=null`) | `digits(9)` `u#9ecfb3079c` (`#23`, `orig=false, greet=true, ref=token(748)`) | `recordCandidateGreeted` (`3908-4032`) passed numeric `userId` + rotated `securityId`; `findMatchingEntryKeyInIndex` couldn't match Copy 1 (`uid=old_securityId, cid=null`), creating a brand-new `orig=false, greet=true` stub! |
| **Hazard** | **BOSS `uid === "0"` sentinel bug** | `digits(1)` `uid="0"` (`keyHash=23d3bf96b4`, `geekBaseInfo.userId=0`, `encryptGeekId(len=28)` present!) | Any future BOSS candidate returning `userId: 0` will **overwrite `boss:0`**! | `asNonEmptyString(0)` (`talent-pool-store.ts:222-224`) returns `"0"`, and `bossStableNumericUid` (`3133`) checks `/^\d+$/.test("0")` → `true`! Must reject `"0"` / `<= 0` and fall back to `encryptGeekId`! |

#### B-3. Liepin Check
- All 35 `user:*` and 17 `lp_*` entries checked: **0 confirmed splits** (the 8 same-name groups are all masked surnames like `X先生`/`X女士`). Existing Liepin `lp_*` → `user:*` consolidation in `consolidateAliasEntriesUnlocked` works properly, proving that bringing BOSS & Zhilian up to the same canonical-ID + alias-consolidation architecture will eliminate Category B cleanly.

---

### 2.4 Category C Analysis — Cross-Platform Duplicates
- Checked across all 221 local entries and 126 `hr-chuangan-relay` entries using `attachment.sha256`, `originalResumeSha256`, `phoneHash`, `emailHash`, `name+school/edu`, and unmasked `name`: **0 confirmed cross-platform duplicates currently exist** on either deployment.
- **Forward-looking risk**: Once BOSS, Zhilian, and Liepin simultaneously source the same hot role, a candidate who applies on two platforms will upload the exact same PDF (`attachment.sha256`) or unlock the same phone/email. Destructively merging across platforms would break per-platform IM reply/attachment handles, **but leaving them unlinked risks HR reviewing twice and double-pushing the same person to Zhiyu**.

---

## Part 3 — Non-Destructive Root-Cause Fix Plan & Product Trade-Offs

### 3.1 Code Fixes for Category B (Prevention + Permanent Alias Integrity)

1. **Canonical ID & Multi-Alias Extraction in `packages/dsh-plugin-recruiting/src/host/services/talent-pool-store.ts`**:
   - **Add `aliases?: string[]` field** to `TalentPoolCandidateProfile` & `TalentPoolIndexEntry` (persisting all historical IDs/tokens, since a candidate can accumulate >3 tokens: e.g., BOSS `userId` + `encryptGeekId` + multiple rotated `securityId`s; Zhilian `userId` + `resumeId` + multiple rotated `resumeNumber`s + `zl_r*`).
   - **Fix BOSS canonical ID (`2215-2250`, `3132-3167`)**:
     - Introduce `isValidPositiveNumericId(v)` rejecting `"0"` / non-positive numbers so `geekBaseInfo.userId === 0` NEVER becomes `uid="0"`.
     - Canonical priority for BOSS: positive numeric `geekBaseInfo.userId` → `encryptGeekId` (28-char stable) → never prefer ephemeral 748-char `securityId` over stable IDs. Store `encryptGeekId` in `candidateId`, `securityId` in `candidateRef` + `aliases`.
   - **Fix Zhilian canonical ID & alias extraction (`2215-2250`, `3087-3168`)**:
     - Extract `response.data.user.id` / `response.data.candidate.userId` (positive numeric) into `candidateId` AND `aliases`; extract `response.data.resume.id` into `resumeId` AND `aliases`; store `resumeNumber` (`kxvQ...`) in `candidateRef` AND `aliases`.
     - Keep `uid` stable (existing `kxvQ...` or `user.id` when already canonicalized) while registering **all** extracted IDs in `aliases` so `findMatchingEntryKeyInIndex` hits 100% regardless of whether the next call comes from `search`/`recommend` (`resumeNumber`), `conversations`/`download` (`userId`), or `save_review`.
   - **Add Cryptographic Content Dedup in `findMatchingEntryKeyInIndex` (`2586-2705`), `archiveVerifiedOriginalAttachment` (`2873`), and `archiveOriginalResumeUnlocked` (`3141`)**:
     - Before creating a new folder, match existing same-platform (and same-account-compatible) entry by:
       1. Exact `uid` / `candidateRef` / `candidateId` / `resumeId` / `aliases[]` match;
       2. **Same-platform `attachment.sha256` match** (in `archiveVerifiedOriginalAttachment` — cryptographic 100% identity proof, immediately absorbs Zhilian `len=32` vs `len=33` vs `digits` splits!);
       3. **Same-platform `originalResumeSha256` match** (in `archiveOriginalResumeUnlocked` — immediately absorbs identical re-imported resumes under different IDs!).
   - **Expand `consolidateAliasEntriesUnlocked` (`3543-3596`) into a Safe Self-Heal Pass**:
     - Step 1 (Non-destructive backfill): For any BOSS/Zhilian entry with `hasOriginalResume: true` and missing `candidateId`/`resumeId`/`aliases` (or legacy BOSS `uid.length > 64` or `uid === "0"`), read `original-resume.json` to backfill stable `userId` / `encryptGeekId` / `resume.id` / `resumeNumber` into `aliases` (and promote BOSS `uid` from ephemeral 748-char `securityId` or `"0"` to positive `userId` / `encryptGeekId`).
     - Step 2 (Idempotent same-platform merge): Cluster same-platform entries connected by: (a) shared `uid`/`candidateRef`/`candidateId`/`resumeId`/`aliases`, (b) identical `attachment.sha256`, or (c) identical `originalResumeSha256`. Pick canonical winner (preferring `hasOriginalResume`, `pushState=succeeded/unknown`, positive stable `uid`, `attachment.verified`, richer evaluations) and merge stubs via `mergeStubProfileIntoCanonicalUnlocked` — **preserving 100% of `greetedAt`, `humanVerdict`, `calibrationNote`, `pushState` (monotonically keeping `unknown > succeeded > pushing > failed > not_pushed`), `attachment`, `originalResume`, `onlineResumeExport`, `unlockedContact`, `contactMeta`, `evaluations`, and union of `aliases[]`**.
     - Step 3 (Archive, never hard-delete): Keep backup snapshot before first migration (`.workbench/backups/dedup-pre-migration-<ts>/`) and rewrite `batches/index.json` + `rounds/*/review-candidates.json` UID references from merged `stubUid` → `canonicalUid` (or resolve via `aliases[]` at read time + persist canonical UID on next write).

### 3.2 Code Fixes for Category A (Batch-Level Deduplication)

1. **`CaptureBatchStore` (`packages/dsh-plugin-recruiting/src/host/services/capture-batch-store.ts`)**:
   - In `listCaptureBatches` (`1704-1735`): register `entry.aliases` alongside `candidateRef`/`candidateId`/`resumeId` in `aliasToCanonicalKey` so every merged Category B stub immediately collapses cleanly even before/after disk rewrite.
   - **Core Category A Fix (see Decision 1 below)**:
     - **Option A1 (Recommended — Latest-Batch-Wins View + Supersede on T0→T1 Promotion)**:
       - When `recordAttachmentCapture` (`surfaceInFreshImBatch: true`) or `recordReviewBatch` surfaces an already-existing candidate in a newer batch `#N`, keep full audit provenance (`occurrenceCount` / `priorBatchNumbers`) on the candidate object, **and in `listCaptureBatches` (default `dedupeMode: 'latest_wins'`) show each canonical `(platform, uid)` ONLY ONCE — in its newest/most-recent batch `#N`**, automatically removing empty superseded batches from the sidebar!
       - Also add a single-pass self-heal helper in `CaptureBatchStore` when `recordAttachmentCapture` / `recordReviewBatch` writes: merge any existing metadata (`greeted`, `greetedAt`, `sourcingChannel`, `hasArchivedOriginalResume`, `attachmentVerified`, `humanVerdict`) forward onto the newer batch member before pruning the redundant old-batch row (preserving audit trail in `talent-pool/candidates/*/profile.json` evaluations & timestamps with zero data loss).
       - Result on local workbench: `210` rows → **`157` unique, clean, non-duplicate cards** (eliminating all 43 Category A rows + 10 Category B splits!), and on `hr-chuangan-relay`: `129` rows → **`113` unique cards** (eliminating all 16 Category A rows!).
     - **Option A2 (UI-Only Collapse with Toggle)**: Keep raw multi-batch rows on disk and collapse duplicates in `ReviewWorkbench.tsx` by default ("每份简历仅在最新批次显示一次"), with an optional toggle to inspect historical batch occurrences.
     - *(Note: Option A1 at `listCaptureBatches` read-projection level ALSO covers mobile app `/recruiting-mobile/*` and `recruit_calibration_list` bot tool automatically — single source of truth across Desktop + Mobile + Bots!)*

### 3.3 Code Fixes for Category C (Future Cross-Platform Duplicates)

- **Recommended Policy (Non-Destructive Cross-Platform Link + Push Guard)**:
  - **Do NOT merge** two different `platform` records on disk (BOSS vs. Zhilian have separate IM threads, accounts, and contact-unlock semantics).
  - Instead, in `listCaptureBatches` + `ZhiyuPushService`:
    1. Detect cross-platform matches via strong fingerprints (`attachment.sha256`, or normalized `unlockedContact.phone` / `unlockedContact.email`).
    2. Attach `crossPlatformDuplicates: Array<{ platform, uid, batchNumber, pushStatus }>` badge to the card so HR sees `"已在 BOSS/智联 收录"` at a glance.
    3. In `ZhiyuPushService` / `AutoZhiyuPushService`: block duplicate Zhiyu upload if another platform's candidate with the **same `attachment.sha256`** already has `pushState.status === 'succeeded' | 'pushing' | 'unknown'`!

---

## Part 4 — 1-Click Decisions for Owner Approval (Before Phase 2 Implementation)

1. **Decision 1 (Category A — Multi-Batch Duplicates, 37 people locally / 16 on Chuangan)**:
   - **[Recommended] Option A1 — Latest-Batch-Wins Deduplication in `listCaptureBatches` (Desktop + Mobile + Bots unified)**: Each person appears **only once**, in their newest batch (e.g., T0 `#22` moves cleanly to T1 `#24` when attachment arrives; `occurrenceCount` badge still shows historical touchpoints, empty old batches auto-hide). Zero data loss because `TalentPoolStore` keeps complete evaluation/greet/attachment history.
   - **Option A2**: Keep candidates duplicated in older batches and add a UI-only filter toggle.
2. **Decision 2 (Category B — On-Disk Self-Heal Migration for Existing 10 Splits + BOSS `uid="0"`)**:
   - **[Recommended]**: Run idempotent one-time self-heal on startup (with automatic `.workbench/backups/dedup-pre-migration-<ts>/` backup first) to merge all 10 existing splits (8 Zhilian + 2 BOSS) and repair BOSS `uid="0"` → `encryptGeekId`, preserving 100% of `pushState` (including fixing the `cfedc5c78326` double-push risk!), `greetedAt`, `humanVerdict`, `attachment`, `originalResume`, and `evaluations`.
3. **Decision 3 (Category C — Cross-Platform Duplicates)**:
   - **[Recommended]**: Keep separate per-platform records, display a `"跨平台重复（已收录/已推知遇）"` badge via `attachment.sha256` / phone / email match, and hard-guard `ZhiyuPushService` against double-pushing the same `attachment.sha256` across platforms.

---

## Part 5 — Host Session File Integrity Verification (Read-Only Guarantee)

All 3 host session files verified **byte-identical** BEFORE and AFTER Phase 1 investigation:

| Host Session File | BEFORE SHA-256 | AFTER SHA-256 | Match |
| :--- | :--- | :--- | :---: |
| `~/.local/state/boss-operations/session.json` | `6dfc9b8fd51714005533e27144f8b2d9f257ff023af128d232b9a175dda69ef3` | `6dfc9b8fd51714005533e27144f8b2d9f257ff023af128d232b9a175dda69ef3` | ✅ |
| `~/.local/state/zhilian-operations/session.json` | `5fbbf0e5bad8626a1f18284c5d076225dff0b703666f74152ec21f79e2f68a3b` | `5fbbf0e5bad8626a1f18284c5d076225dff0b703666f74152ec21f79e2f68a3b` | ✅ |
| `~/.local/state/beisen-web/session.json` | `28a5daa3bbd3f642d0e2aeb83cbf934f67fb37e1823b6329ae854272ed234aef` | `28a5daa3bbd3f642d0e2aeb83cbf934f67fb37e1823b6329ae854272ed234aef` | ✅ |
