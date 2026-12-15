# Item #306 Gate 2 Architecture Spec: High-Efficiency Recruiting Round Engine, Anti-Early-Stop & Automatic Session Hygiene

- **Status**: Phase 1 Complete (Local Stop-Bleeding Applied & Verified; Cross-Repo RCA Complete; Awaiting Gate 2 Approval for Phase 2A/2B Implementation)
- **Date**: 2026-12-15
- **Repositories Audited (Read-Only)**:
  - `ciqtek-zhiyu-dsh` (`main @ 84d5019bd2a2`, worktree `bunyip`)
  - `recruiting-skills` (`main @ f779e8874ce2`)
  - Local DSH runtime (`@kadaliao/dsh-bots v0.24.2`, `@deepseek-ai/dsh-schedule v2`)
- **PII Compliance**: Strictly Zero-PII (no candidate names, phone numbers, emails, cookies, session tokens, or private chat transcripts).

---

## 1. Executive Summary & Product Vision

### 1.1 Product North Star

> **Deterministic Fast Work in Engine/Code; Judgment Work in AI.**

Normal HR users will only say **one sentence** (e.g., *"帮我找 XX 岗位"*). They must never be expected to hand-craft 1,500-character anti-early-stop prompts, manually stop runaway zombie tickets, rotate bloated bot sessions, or debug `/tmp` JSON spills.

Today's empirical audit of production recruiting runs on **2026-12-15 (00:00–13:22 CST)** exposed a severe gap between **anti-ban pacing** (which is healthy and intentional) and **engine/protocol/lifecycle overhead** (which wastes 55–80% of wall time and >75% of LLM tokens):

| Dimension | Measured Baseline (2026-12-15, ~4.5h daytime + overnight zombie) | Target Product Engine (Post-Phase 2A/2B) | Driver |
| :--- | :--- | :--- | :--- |
| **Total Prompt Token Burn** | **189.17M** tokens (782 LLM calls) | **≤ 35–45M** tokens (**-76% to -82%**) | Auto session rotation + compact inline cards + zombie reaper |
| **Max Single-Call Context** | **584.0K** (`@boss`) / **542.3K** (zombie) / **404.0K** (`@zhilian`) | **≤ 60–80K** (auto-rotated) | `RoundHygieneSupervisor` topic rotation |
| **BOSS Greets / 30m Round** | **2.0 greets/round** (18 greets / 9 rounds; decays 17.6m → 5.4m) | **10–15+ greets/round** (**5–7x**) | Kill redundant HTTP + `RoundProgressTracker` + 0 `bash` loops |
| **Zhilian Greets / 30m Round** | **2.2 greets/round** (20 greets / 9 rounds; decays 16.5m → 4.4m) | **15–20+ greets/round** (**7–9x**) | Incremental inbox + kill redundant HTTP + 0 `bash` loops |
| **BOSS `whoami` Latency** | **37.9s avg / 41.1s p50 / 49.4s max** | **< 1.5s** (cold) / **0ms** (cached) | Eliminate double `whoami` + sync `quota` + idle handover wait |
| **Zhilian `inbox` Latency** | **52–62s avg / 68–70s p50 / 79.1s max** | **< 8–12s** (delta idle) | Watermark/page-1 delta stop instead of 25–27 historical pages |
| **BOSS `greet` Latency** | **45.3s avg / 48.5s p50 / 85.0s max** (7–11 HTTP reqs) | **15–22s** (2–3 HTTP reqs) | Eliminate duplicate dual-channel quota & redundant `getUserInfo` |
| **BOSS `resume` Latency** | **16.1s avg / 17.1s p50 / 20.7s max** (3 HTTP reqs) | **5–8s** (1 HTTP req) | Persist WASM challenge token (`maxUsage`) + TTL identity check |
| **`bash python3` Loops / Round** | **2–24 loops/round** (90 calls across 18 rounds) | **0 loops/round** | Compact pre-deduped inline candidate cards (≤ 6 KB) |
| **Anti-Ban Pacing Safety** | BOSS 5–10s / Zhilian 1–3s / Liepin 20–65s / 51job 15–30s | **100% UNCHANGED + 55–70% FEWER HTTP requests/greet** | Strictly fewer server hits; zero pacing/serial relaxation |

### 1.2 Phase 1 Step A: Immediate Local Stop-Bleeding (Completed & Verified)

Before designing Phase 2, immediate local-only stop-bleeding was executed on the local Mac via `@kadaliao/dsh-bots`'s sanctioned local HTTP API (`127.0.0.1:7878/__dsh_bots/...`), with **zero DSH restart**, **zero in-flight CLI interruption**, and `chmod 700` backups saved at `~/.local/share/recruiting-skills/backups/pre-item306-local-stopbleed-20261215/`:

1. **Zombie ticket `tzhkaptqk` (`ticket-tzhkaptqk`) stopped permanently** via `POST /__dsh_bots/tickets/tzhkaptqk/stop` (`ended: { by: "user", outcome: "stopped" }`), terminating the 25-minute watchdog nudge loop that burned **35.72M prompt tokens** (33 wakes today, 75 reports since 2026-12-11).
2. **Active BOSS & Zhilian schedules upgraded** via `POST /__dsh_bots/schedules/save` (`schedule-e5bb2fdd-50e8-4d22-8867-6d754a47aeae` & `schedule-5a6c3f28-ae37-432a-91fd-c612b5458d49`) with hard exit criteria (BOSS `≥10 greets` or `20m` or pool exhausted; Zhilian `≥15 greets` or `20m` or national 3-channel pool exhausted), zero-waste rules, and strict national multi-channel enforcement.
3. **Clean session rotation** via `POST /__dsh_bots/topic/new` for `@boss` (`session-a0ee4ab5-6fe8-4a78-acbb-3e7307c6cc87`) and `@zhilian` (`session-de2d4257-9cab-49c1-871e-610edd95f484`), automatically archiving the 404K–584K bloated sessions and retargeting both schedules cleanly.
4. **Post-change verification (5s persistence check)**: DSH `HTTP 401` alive, `com.ciqtek.dshbots-relay-agent` active, 7 bots intact, valid `nextScheduledAt` (`13:30` / `13:35`), 4-platform `slots` lock-inspector = `0 staleLocks / 0 activePidLocks / 0 unresolvedIntents / 0 stops / 0 holds`, and all 6 `session.json` SHA-256 checksums bit-for-bit unchanged.

---

## 2. Empirical Baseline Telemetry (2026-12-15 Production Audit)

### 2.1 Token Consumption Breakdown (`~/.dsh/cache/bots/usage.jsonl`, 2026-12-15 00:00–13:22 CST)

Total today: **782 LLM calls**, **189.17M prompt tokens** (12.93M uncached input + 176.22M cache-read), **391.7K output tokens**:

| Session / Ticket | Bot | Calls | Total Prompt Tokens | Max Single-Call Context | Output Tokens | Category |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| `session-44032976-...` | `@boss` | 161 | **56.97M** | **584.0K** | 86.0K | Bloated 9-round scheduled home session |
| `ticket-tzhkaptqk` | `@boss` | 69 | **35.72M** | **542.3K** | 5.2K | 4-day zombie ticket (33 watchdog nudges today) |
| `session-b0003f0d-...` | `@zhilian` | 129 | **32.13M** | **404.0K** | 66.3K | Bloated 5-round PM scheduled home session |
| `session-57bbb7e7-...` | `@zhilian` | 88 | **15.75M** | **270.3K** | 50.8K | Bloated 4-round AM scheduled home session |
| 6 ad-hoc `@zp` tickets (`tcy26glx2`, `tj5c8zksd`, `tv8tc147j`, `tg17na41k`, `tifinacv4`, `t14hs45aw`) | `@boss` / `@zhilian` | 259 | **42.54M** | 197K–321K | 166.7K | Parallel ad-hoc tickets colliding with active schedules |
| `session-c5cdedba-...` | `@zp` | 70 | **5.99M** | 132.2K | 8.6K | Dispatcher primary session (`glm-5.4` / `glm-5.3-flash`) |

**Key takeaway**: Over **81% of total prompt tokens** (153.1M / 189.2M) were burned by three non-value-adding artifacts: multi-round unrotated schedule sessions (104.9M), a single 4-day zombie ticket (35.7M), and colliding ad-hoc tickets (42.5M, partially overlapping with productive work).

### 2.2 Per-Tool Measured Latency & Spill Breakdown (DSH Session Logs, 2026-12-15)

#### BOSS Scheduled Session (`session-44032976-...`, 9 rounds, 69.6 min total wall time: 33.7m tool / 35.9m LLM)

| Tool | Calls | Spills | Total Time | Avg | p50 | Min | Max | Avg Output Chars |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `recruit_channel_greet` | 18 | 0 | 815s | **45.3s** | **48.5s** | 0.5s | **85.0s** | 3,247 |
| `recruit_channel_resume` | 29 | 1 | 468s | **16.1s** | **17.1s** | 0.0s | 20.7s | 1,879 |
| `recruit_channel_whoami` | 9 | 0 | 341s | **37.9s** | **41.1s** | 0.0s | **49.4s** | 722 |
| `recruit_channel_attachments` | 23 | 0 | 255s | **11.1s** | **11.1s** | 6.1s | 15.2s | 1,420 (**0/23 hits**) |
| `recruit_channel_inbox` | 2 | 1 | 174s | **86.8s** | 140.9s | 32.6s | **140.9s** | **37,187** (57K raw) |
| `recruit_channel_request_attachment` | 2 | 0 | 119s | **59.6s** | 60.6s | 58.6s | 60.6s | 1,878 |
| `recruit_channel_search` | 7 | **7/7** | 77s | 11.1s | 9.9s | 8.0s | 17.2s | **51,430** |
| `bash` (100% `/tmp/oacp` spill parsing) | **32** | 0 | 2s exec | 0.1s | 0.1s | — | — | +32 LLM turns! |

#### Zhilian Scheduled Sessions (`session-57bbb7e7-...` AM + `session-b0003f0d-...` PM, 9 rounds, 70.3m wall: 29.3m tool / 41.0m LLM)

| Tool | Calls | Total Time | Avg | p50 | Max | Avg Output Chars |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `recruit_channel_inbox` | 12 | **667s** | **55.6s** | **68.6s** | **79.1s** | 452–588 (path only) |
| `recruit_channel_greet` | 20 | **600s** | **30.0s** | **35.3s** | **45.9s** | 1,080 |
| `recruit_channel_send` | 8 | 179s | **22.4s** | **22.9s** | 29.0s | 1,105 |
| `recruit_channel_resume` | 34 | 104s | 3.1s | 2.8s | 7.3s | 700 |
| `recruit_channel_search` | 18 | 71s | 3.9s | 3.2s | 10.7s | 31,200 (saved file + summary) |
| `recruit_channel_whoami` | 2 | 34s | **16.9s** | 16.9s | 17.5s | 715 |
| `bash` (83% parsing saved JSON / SQLite ledger) | **58** | 6s exec | 0.1s | 0.1s | — | +58 LLM turns! |

### 2.3 Empirical Proof of Multi-Round Early-Stop Few-Shot Inertia

As each scheduled session accumulated prior short-round summaries in its context window, round duration and output monotonically decayed:

- **BOSS (`session-44032976-...`)**: `09:00` **17.6m** (4 greets) → `09:30` **9.8m** (2 greets) → `11:00` **9.8m** (4 greets) → `11:30` **7.1m** (2 greets) → `12:00` **5.4m** (2 greets) → `12:30` **5.5m** (2 greets) → `13:00` **5.4m** (2 greets).
- **Zhilian AM (`session-57bbb7e7-...`)**: `09:05` **15.2m** (4 greets, 24 bash) → `09:35` **8.2m** (4 greets) → `10:05` **1.0m** (0 greets) → `10:35` **2.8m** (0 greets).
- **Zhilian PM (`session-b0003f0d-...`)**: `11:05` **16.5m** (4 greets) → `11:35` **10.9m** (3 greets) → `12:05` **6.0m** (2 greets) → `12:35` **5.3m** (2 greets) → `13:05` **4.4m** (1 greet).

---

## 3. Root-Cause Analysis of All 6 Systemic Bottlenecks

### Bottleneck 1: BOSS `recruit_channel_whoami` Taking 40–49s Every Round (and Zhilian 16–18s)

**Exact Call Chain**:
1. `tools.ts:2803-2815` (`recruit_channel_whoami`) → `runForResolvedAccount` (`tools.ts:2095-2111`) → `executeWithPreExecuteGuard` → `ChannelSessionCoordinator.enterAiRunning` (`channel-coordinator.ts:3590-3867`).
2. Because the slot returns to `human_gui` after each scheduled turn completes, **every new round enters `enterAiRunning` cold**:
   - **Step A (`channel-coordinator.ts:3600, 3712`)**: Unconditionally arms and awaits a **5–10s (`~7.5s` avg)** silent handover cooldown (`waitForHandoverCooldown`) to drain Electron WebView XHR/WS — even when the embedded browser tab has been idle/closed for hours during unattended scheduled sourcing.
   - **Step B (`channel-coordinator.ts:3715`)**: Calls `await client.whoami()` → spawns `recruit-boss whoami` → `bridge.mjs:241` calls `GET /wapi/zpuser/wap/getUserInfo.json` (**1st BOSS HTTP req**, `~0.5–1s` cold).
   - **Step C (`channel-coordinator.ts:3832-3833`)**: **Synchronously calls `await client.quota()`** → spawns `recruit-boss quota` → `bridge.mjs:241` calls `GET getUserInfo.json` (**2nd paced HTTP req**, `5–10s`, avg `7.5s`) + `operations.mjs:507` `adapter.fetchCommunicationQuota()` calls **both** `communication` quota (**3rd paced HTTP req**, `7.5s`) and `search-chat` quota (**4th paced HTTP req**, `7.5s`) = **`~22.5s`!**
   - **Step D (`tools.ts:2813`)**: After `enterAiRunning` finishes, `recruit_channel_whoami` executes `cliRunner.channelWhoami('boss')` → spawns `recruit-boss whoami` **a second time** → `GET getUserInfo.json` (**5th paced HTTP req**, **`7.5s`**)!
3. **Exact Latency Sum**: `7.5s (handover) + 1.0s (whoami #1) + 22.5s (sync quota = 3 paced reqs) + 7.5s (whoami #2) = 38.5s` (range 31–49s), matching measured `37.9s avg / 41.1s p50 / 49.4s max`. Same root cause explains Zhilian's `16.2–17.5s` (`7.5s handover + 1s whoami + 5.5s quota + 2.7s whoami #2`).

**Engine Fix (`< 1.5s` cold, `0ms` cached, 0 anti-ban regression)**:
1. **Decouple `client.quota()` from `enterAiRunning`**: Never block AI handover on synchronous `quota()`. Keep last known `quotaSummary` in coordinator state; refresh quota only lazily when `recruit_channel_quota` is called, on explicit UI refresh, or when cached quota is `> 30m` old (and asynchronously outside the `whoami` critical path).
2. **Short-circuit `recruit_channel_whoami` using `enterAiRunning`'s fresh result**: When `enterAiRunning` just verified `client.whoami()` within TTL (e.g., `≤ 120s`, `state === 'ai_running'`, no auth/risk error), `recruit_channel_whoami` returns that exact verified identity payload directly (`0ms`, 0 extra HTTP requests!). Add `forceFresh: true` only for explicit human diagnostics.
3. **Smart WebView handover cooldown**: Track `lastWebviewActivityAt` per slot. Only sleep the 5–10s drain window when the embedded WebView actually had active DOM/network activity within the last `15s`; if idle/closed during scheduled rounds, drain time is `0ms` (while still severing partition connections).

---

### Bottleneck 2: Zhilian `recruit_channel_inbox` (68–79s Every 30m) & BOSS `inbox` (33–141s)

**Exact Call Chain (Zhilian)**:
1. `tools.ts:3410` → `node-cli-runner.ts:7831-7846` → `recruit-zhilian inbox` → `packages/zhilian/scripts/communication-inbox.mjs:7-60`.
2. `collectZhilianInbox` loops over **both** `origins` (`candidateInitiated`, `recruiterInitiated`) and paginates `for (let pageNo = 1; pageNo <= maxPages; pageNo++)` (`pageSize: 50`) calling `POST im/session/list` (`withUnread: true`) **until `page.length < 50`** (`communication-inbox.mjs:32-55`).
3. Empirical `request-audit.jsonl` proof (2026-12-15):
   - Today's Zhilian account holds ~1,200+ historical unread conversations, causing **25–27 pages of `im/session/list` EVERY 30 MINUTES** (`318` total `im/session/list` calls today = **622.7s** pacing + **120.5s** HTTP = **12.4 minutes**!).
   - Each call averages `1.96s` pacing + `0.38s` HTTP = `2.34s/page` × `26 pages` + `session` checks = **`68–79s`** even when **0 new messages** arrived since 30 minutes ago!
4. **Exact Call Chain (BOSS `inbox`, 32.6–140.9s)**:
   - `packages/boss/scripts/communication-inbox.mjs:59-74`: When `policy.unreadQueryAccount` is not configured, BOSS falls back to `contact-origin-index`, fetching `filterByLabel` (`labelId=8` & `9`) and then calling `contacts.hydrate(ctx.client, missing)` on **every contact lacking `unreadCount`**, issuing ~18 paced requests (`7.5s` each = `135–141s`) and dumping a `57KB` JSON blob.
5. **Sibling Platform Check (Liepin & 51job)**:
   - `liepin` and `51job` do not support `inbox` (`CAPABILITY_UNAVAILABLE`); they use `recruit_channel_conversations` (single paginated call, 1–2 HTTP requests). However, neither has watermark-based delta filtering yet.

**Engine Fix (`< 8–12s` incremental idle check, zero missed resumes)**:
1. **Incremental Watermark Mode (`mode: "incremental"` default for scheduled/routine checks; `mode: "full"` for explicit full audits)**:
   - `im/session/list` returns conversations ordered by latest activity (`lastMsgTime` / `lastSendTime` descending).
   - Persist a per-account watermark file (`inbox-watermark.json`: `{ lastCheckedAt, seenUnreadFingerprints: Map<sessionId, { lastMsgTime, unreadCount }> }`).
   - On `inbox --incremental` (default in `recruit_channel_inbox` when a valid `< 24h` baseline snapshot exists): fetch page 1 (`pageSize: 50`) per origin (2 HTTP requests total = **`~5s`** on Zhilian!). **Stop paginating immediately** as soon as every row on the page has `lastMsgTime <= watermark.lastCheckedAt - 120s` AND identical `(sessionId, unreadCount)` to the baseline snapshot!
   - If >50 new messages arrived in 30m, automatically continue to page 2, 3, ... until crossing the watermark (**zero missed resumes guaranteed**).
   - Run a `mode: "full"` baseline reconciliation automatically once per day (first morning round) or on explicit `full: true`.
2. **BOSS Fast Delta Inbox**:
   - In `boss/scripts/communication-inbox.mjs`: when `contact-origin-index` fallback runs, sort/slice to top-N recent contacts (or only hydrate contacts whose `updateTime`/`lastMsgTime` changed since the prior snapshot, rather than re-hydrating 500 unchanged historical contacts). Reduces BOSS `inbox` from **140.9s → ~15–22s**!

---

### Bottleneck 3: BOSS `greet` (45–85s), BOSS `resume` (16–21s), Zhilian `greet` (29–46s) & `send` (22–29s) — Pacing vs. Redundant Overhead

Every single platform's anti-ban pacing interval is **100% preserved**. The measured slowness comes overwhelmingly from **redundant HTTP calls per CLI invocation**, each multiplying the pacing interval!

#### Exact HTTP Call Audit Across All 4 Platforms

| Operation | Local Pacing (PRESERVED) | Current HTTP Requests / Call | Redundant Requests (Eliminable) | Current Latency | Target Latency (Same Pacing!) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **BOSS `resume`** | `5–10s` (avg `7.5s`) | **3 reqs**: (1) `getUserInfo.json` (`bridge.mjs:241`), (2) `wasm-auth/challenge` (`geek.mjs:33`), (3) `view/geek/info/v2` (`geek.mjs:105`) | **2/3 redundant**: `challengeCache = new WeakMap()` (`geek.mjs:5`) dies on every CLI process exit despite server granting multi-use `maxUsage` + `expireAt`; `getUserInfo.json` repeats every CLI spawn | **16.1s avg / 17.1s p50** | **5–8s** (**1 req**) |
| **BOSS `greet` (search)** | `5–10s` (avg `7.5s`) | **7–11 reqs**: (1) `getUserInfo`, (2) `preflight` search-chat quota (`operations.mjs:243`), (3)+(4) `adapter.mjs:680` `fetchBossCommunicationQuota(c)` fetches BOTH `communication` (unused!) + `search-chat` (duplicate!), (5) `useCard` (**real write**), (6)+(7..11) `adapter.mjs:697-705` polls BOTH quotas 1–3×! | **5–9 redundant**: Pass `preflight`'s `quotaBefore` into `adapter.greet`; post-verify ONLY single channel `search-chat` (or trust `useCard` `businessOk && uid` with 1 single-channel verify); TTL identity | **45.3s avg / 48.5s p50 / 85.0s max** | **15–22s** (**2–3 reqs**) |
| **BOSS `greet` (recommend)** | `5–10s` (avg `7.5s`) | **5 reqs**: (1) `getUserInfo`, (2) `communication` quota, (3) `startChat` (**real write**), (4) `contacts.hydrate` (`greeting-http.mjs:50`), (5) `history` (`greeting-http.mjs:70`) | **2–3 redundant**: TTL identity; reuse `quota` when fresh (<60s & `remaining > 5`) or single verify | **37–45s** | **15–22s** (**2–3 reqs**) |
| **Zhilian `greet`** | `1–3s` (avg `2.0s`) | **10–14 reqs** (`contact.mjs:222-324`): `session` + `job/detail` + `quota` + `getPersonalAssets` + `getSessionByTargetId` + `fastPay` (**real write**) + `getSessionByTargetId` + `getSessionMsgs` + `quota` + `getPersonalAssets` (+ `prepare`/wrapper overhead) | **5–7 redundant**: Cache `session` (TTL 5m) & `job/detail` (TTL 15m per round); skip `getPersonalAssets` on non-search-card quick greets unless `accountingMode` requires coin audit; collapse post-write `quota`+`assets` | **30.0s avg / 35.3s p50 / 45.9s max** | **10–15s** (**4–5 reqs**) |
| **Zhilian `send`** | `1–3s` (avg `2.0s`) | **9 reqs** (`contact.mjs:222-314`): `session` + `quota` (unused!) + `getSessionByTargetId` + `getSessionMsgs` + `sendText` (**real write**) + `getSessionMsgs` + `markRead` + `lastMsgRead` + `quota` (unused!) | **4 redundant**: Remove `quota` before & after free `send-message` (`contact.mjs:223,314`); TTL `session`; skip `markRead`+`lastMsgRead` when session `unreadCount === 0`! | **22.4s avg / 29.0s max** | **8–12s** (**3–4 reqs**) |
| **Liepin `resume`/`greet`** | `1.5–4s` req + `20–65s` action | `identity` + action endpoints (`packages/liepin/scripts/operations.mjs:29-40`) | Action pacing (`20–65s`) is intentional anti-ban & **MUST STAY**. Only eliminate double `whoami`+`quota` in `enterAiRunning` & redundant `identity` probes (~4–8s saved) | `25–70s` | `20–65s` (pure intentional pacing) |
| **51job `resume`/`greet`** | `15–30s` pacing + humanBreak | `auth.verify` (`runtime.mjs:54`) + action endpoints | Intentional pacing **MUST STAY**. Eliminate double `whoami`+`quota` in `enterAiRunning` & redundant `auth.verify` within TTL (~15–20s saved per round start) | `20–40s` | `15–30s` (pure intentional pacing) |

**Critical Insight on `bridge.mjs:241` & `zhilian/api.mjs:126` (Per-CLI `identity` Check)**:
- Today, Zhilian made **292 `GET session` calls** in 4.5 hours (**13.4 minutes** of pure pacing+HTTP!) solely because `withAccount()` (`packages/zhilian/scripts/api.mjs:126`) and `connectUnlocked()` (`packages/boss/scripts/bridge.mjs:241`) execute a live `whoami`/`session` HTTP call on **every single CLI subprocess spawn**!
- **Safe Session-Verified TTL Cache (`0600` private file per account slot, e.g., `5 min` TTL for read ops)**:
  - Stores `{ accountId, verifiedAt, sessionFileSha256, cookieHash }`.
  - If `session.json` SHA-256 is unchanged AND `now - verifiedAt < 5 * 60_000` AND no platform-stop exists AND operation is a read (`resume`, `search`, `recommend`, `history`, `attachments`), skip the pre-flight `getUserInfo.json` / `GET session` HTTP call!
  - **Zero safety regression**: Every actual API call ALREADY passes through `platformStopSignal` / `guardedRequest` — if the session expires mid-window, the platform returns HTTP 401 / code 7 / 1011, which immediately invalidates the cache and triggers `*_SESSION_INVALID` 0-retry stop!
  - For irreversible writes (`greet`, `send`, `request-attachment`, `accept-attachment`), keep identity verification either live OR bounded to a tight `≤ 60s` verified window (still checking `expectedUserId` against `session.json` hash).

**Critical Insight on BOSS WASM Challenge Disk Cache (`packages/boss/protocol/scripts/boss/api/geek.mjs:5-82`)**:
- BOSS `/wapi/zpjob/wasm-auth/challenge` returns `{ challenge, wasmVersion, expireAt, maxUsage }` specifically designed to be reused across multiple `view/geek/info/v2` calls.
- Persisting `{ challenge, wasmVersion, expireAt, maxUsage, usageCount, cookieHash }` in a `0600` slot-private file under `~/.local/state/boss-operations/account-sessions/<hash>.wasm-challenge.json` (protected by the existing account pacing lock, invalidated immediately on decrypt error or cookie change) cuts BOSS `resume` from **3 HTTP requests → 1 HTTP request** (`17.1s → 5–8s`), **doubling resume screening speed while making 66% FEWER requests to BOSS servers!**

---

### Bottleneck 4: Invalid / Blind `recruit_channel_attachments` Calls (23 Calls × 11.1s = 255s, 0% Hit Rate)

**Empirical Evidence**:
- In BOSS `session-44032976-...`, `@boss` called `recruit_channel_attachments` **23 times** (10× in turn 4, 5× in turn 5, 3× in turn 6, 2× in turns 7–8, 1× in turn 9), burning **255 seconds (4.25 minutes)** — and **23/23 returned `attachments: []` (0% hit rate)**!
- Why it happened:
  1. `node-cli-runner.ts:7539-7645` (`channelAttachments`) blindly spawns `recruit-boss attachments --uid <uid>` without checking whether a conversation exists in the local ledger or whether any inbound message arrived since the last check.
  2. For un-greeted candidates (or newly greeted candidates who have not replied), `recruit-boss attachments` still burns 2 paced HTTP requests (`getUserInfo` + `historyMsg` = **11.1s**).
  3. Neither `tools.ts:3289` (`recruit_channel_attachments` description) nor the 4-platform manuals (`presets/skills/*-cli-manual/SKILL.md`) explicitly forbade calling `attachments` on un-greeted candidates or re-polling unchanged conversations.

**Engine Fix (4-Platform Zero-HTTP Pre-Guard + Manual Fix)**:
1. **Zero-HTTP Guard in `dsh-plugin-recruiting` (`tools.ts` / `node-cli-runner.ts`)**:
   - Before invoking the CLI for `recruit_channel_attachments(mode !== 'conversations')`, query local `TalentPoolStore` + platform SQLite ledger + last `inbox` snapshot:
     - **Case 1 (Never greeted & no known inbound conversation)**: Short-circuit immediately (`0ms`, `0 HTTP`) with `{ ok: true, skippedByGuard: true, code: 'NO_CONVERSATION_WITH_CANDIDATE', attachments: [], message: '该候选人尚未建会话或未收到来信，禁止无效查附件；请先打招呼或等待对方回复。' }`.
     - **Case 2 (Greeted/chatted, checked recently `< 25m` ago, AND no new inbound/unread message since `lastAttachmentCheckedAt`)**: Short-circuit (`0ms`, `0 HTTP`) with `{ ok: true, skippedByGuard: true, code: 'NO_NEW_INBOUND_SINCE_LAST_CHECK', attachments: [] }`.
     - Provide explicit `force: true` parameter only when an HR explicitly says *"强行复查某人附件"*.
2. **4-Platform Manual & Tool Schema Update**:
   - Update `tools.ts` `recruit_channel_attachments` description and all 4 `presets/skills/{boss,zhilian,liepin,51job}-cli-manual/SKILL.md` files: *"仅限已建会话且有新来信/待收件提示的候选人调用；严禁对未打招呼陌生人或无新回复会话轮询"*.

---

### Bottleneck 5: Search / Recommend / Inbox JSON Spills → 90 `bash python3` Parsing Loops

**Empirical Evidence (Asymmetric Dual Defect Across Platforms)**:
- **BOSS**: `recruit_channel_search` returns raw `51.4 KB` JSON (7/7 calls = **100% spilled** to `/tmp/oacp-501/...`!), and `recruit_channel_inbox` returns `57.0 KB`. Every spill forced `@boss` to run **`bash python3`** (**32/32 = 100%** of BOSS `bash` calls today!), costing **32 extra LLM round-trips** at 300K–584K context each!
- **Zhilian**: `recruit-zhilian search` saves a **449 KB** JSON file to `_dsh-artifacts/` (where `searchExtendInfo` alone is `1,116 B/card`, plus `newUserActiveTag`, `displayTags`, `highlightResult`, `analyseWords`) and `inbox` returns only `{ saved: path, count }` (584 chars) with **zero inline cards**. This forced `@zhilian` to run **`bash python3` 48 times** (up to **24 bash calls in a single round at 09:05**, turning a 4.5m tool round into **15.2m wall time with 10.7m LLM wait**!) just to read the file and cross-check the local SQLite ledger!

**Engine Fix (Unified Compact Pre-Deduped Candidate Card Projection for ALL 4 Platforms)**:
1. In `dsh-plugin-recruiting` (`src/host/services/compact-card-projector.ts`, wired into `tools.ts` for `recruit_channel_search`, `recruit_channel_recommend`, `recruit_channel_inbox`, and `recruit_channel_jobs`):
   - **Keep the 100% lossless raw artifact on disk** (and indexed in `NodeCliRunner` cache for downstream `resume`/`greet` field hydration).
   - **Strip raw protocol junk** (`raw`, `geekCard`, `searchExtendInfo`, `newUserActiveTag`, `highlightResult`, `displayTags`, `analyseWords`, avatar URLs, tracking tokens) from the LLM-facing tool response.
   - **Pre-join against local SQLite ledger + `TalentPoolStore` in `0ms` local code** and annotate every card with:
     ```ts
     {
       idx: 0,
       uid: "123456",
       candidateRef: "sec_xxx",        // direct input for recruit_channel_resume
       age: 32,
       expYears: "8年",
       edu: "本科",
       city: "合肥",
       expectCity: "合肥",
       salary: "12-16K",
       active: "今日活跃",
       recentRole: "CNC编程工程师 @ 某精密制造 (2021-至今)",
       tags: ["UG编程", "立加", "非标打样"],
       ledgerStatus: "fresh" | "already_greeted" | "already_reviewed_reject" | "already_in_pool",
       skipReason?: "已于12-14打招呼" // LLM immediately skips without bash or SQLite!
     }
     ```
   - **Pre-filter / group summary header**:
     ```json
     {
       "totalReturned": 50,
       "freshCount": 14,
       "alreadyContactedOrReviewedCount": 36,
       "freshCards": [ /* only the 14 fresh compact cards (~3.5 KB total!) */ ],
       "skippedUidsCount": 36,
       "pagination": { "pageNo": 1, "hasMore": true, "hardExhausted": false }
     }
     ```
2. **Measured Impact**:
   - BOSS `search` output drops from **51.4 KB (spilled)** → **~3–5 KB (inline, 0 spills)**!
   - Zhilian `search` output changes from **`{saved: path}` (requiring 4–24 bash loops)** → **~4–6 KB inline pre-deduped fresh cards (0 bash loops)**!
   - Eliminates **~90 `bash` LLM round-trips per half-day** across BOSS & Zhilian, cutting LLM wall time and token consumption by **> 60%** on sourcing rounds!

---

### Bottleneck 6: Context Bloat (189M Tokens/4.5h), Early-Stop Inertia, Schedule/Ticket Collisions, and Multi-Day Zombie Nudges

**Exact Code-Level Root Causes in `@kadaliao/dsh-bots` (v0.24.2)**:
1. **Why scheduled bot sessions NEVER auto-rotate (`~/.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots/lib/topics.mjs:16, 24-33`)**:
   ```js
   export const PRESSURE_QUIET_MS = 30 * 60_000;
   export function rotationReason(topic, rules, { now = Date.now(), trigger = 'sweep' } = {}) {
     const quiet = now - (topic.lastActiveAt || now);
     if (rules.maxContextK > 0 && topic.lastPrompt >= rules.maxContextK * 1000) {
       if (trigger === 'user') return 'context';
       if (trigger === 'sweep' && quiet >= PRESSURE_QUIET_MS) return 'context';
     }
   }
   ```
   Because our daytime sourcing schedules fire **every 30 minutes**, and each round runs for 5–18 minutes, `quiet = now - lastActiveAt` is ALWAYS **12–25 minutes `< 30 * 60_000`**! Thus `rotationReason` NEVER returns `'context'` all day, even when `lastPrompt` reaches **584K** (4.5× the configured `maxContextK: 128` in `settings.json:29`)!
2. **Why zombie ticket `tzhkaptqk` woke up every 25 minutes for 4 days (`lib/watchdog.mjs:150-169` + `lib/tickets.mjs:583-597`)**:
   - Watchdog sweep runs every 5 min (`stallMinutes = 20`). When `now - lastEventAt >= 20m` and `nudgedAt` is unset, it sends a nudge (`index.js:3183-3185`).
   - The worker wakes up and calls `bot_send_message(status: "progress", ...)`, which calls `tickets.addReport(..., { status: 'progress' })` (`lib/tickets.mjs:583-597`).
   - Line 590 executes **`delete t.nudgedAt;`** and resets `t.lastEventAt = now`!
   - Twenty minutes later, `checkTickets` sees `nudgedAt === undefined` and nudges AGAIN — creating an **infinite 25-minute zombie loop** (`75` progress reports over 4 days, `35.72M` tokens burned today alone!).
3. **Why `@zp` spawned 6 colliding ad-hoc tickets (42.54M tokens) during active schedules**:
   - `@zp` has no machine-readable awareness of active schedules / in-flight scheduled rounds per `(platform, accountId)`, so whenever HR sends a tweak (*"下午多搜全国综合排序"*), `@zp` calls `bot_send_message` creating a brand-new ticket session (`ticket-tv8tc147j`, `ticket-tifinacv4`, etc.) instead of updating the active schedule via `bot_schedule(action: "update")`.

---

## 4. Product-Grade Target Architecture (Engine-First, For ALL HR Users)

```mermaid
flowchart TD
    HR["HR User: 1-Sentence Request"] --> ZP["@zp Dispatcher (Autopilot Policy)"]
    ZP -->|"Check active schedules & accounts"| SCHED_GUARD{"Active Schedule on Platform?"}
    SCHED_GUARD -->|"Yes: Policy/Target Tweak"| UPDATE_SCHED["bot_schedule update (Zero Collision)"]
    SCHED_GUARD -->|"No: New Sourcing"| CREATE_SCHED["Create Standardized Autopilot Schedule"]
    CREATE_SCHED --> RUN["Scheduled Round Trigger"]
    UPDATE_SCHED --> RUN

    subgraph ENGINE["dsh-plugin-recruiting High-Efficiency Engine (Deterministic Code)"]
        direction TB
        COORD["ChannelSessionCoordinator<br/>(Cached whoami TTL + Lazy Quota + Smart Handover)"]
        INBOX["Incremental Watermark Inbox<br/>(Page-1 Delta Stop, Zero Missed Resumes)"]
        CARD["Compact Pre-Deduped Card Projector<br/>(SQLite Ledger Pre-Join, <=6KB Inline, 0 bash)"]
        ATT_GUARD["Zero-HTTP Attachments Guard<br/>(Skip Un-greeted & Unchanged Chats)"]
        PROGRESS["RoundProgressTracker<br/>(Tracks Greets, Wall Time, Pool -> Injects Feedback)"]
        HYGIENE["RoundHygieneSupervisor<br/>(Auto Topic Rotation + Zombie Ticket Reaper)"]
        TELEM["Round Efficiency Telemetry Store<br/>(KPIs: Greets, Hit Rate, Wall/Tool/LLM Time, Tokens)"]
    end

    RUN --> COORD
    COORD --> INBOX
    COORD --> CARD
    COORD --> ATT_GUARD
    INBOX --> PROGRESS
    CARD --> PROGRESS
    PROGRESS -->|"Soft/Hard Goal Feedback to Specialist Bot"| BOT["Specialist Bot (@boss/@zhilian/@liepin/@job51)<br/>Pure Candidate Judgment & Outreach"]
    BOT --> CLI["recruiting-skills CLIs<br/>(Persisted WASM Cache + Single-Channel Quota + TTL Identity)"]
    CLI -->|"100% Preserved Serial Anti-Ban Pacing"| PLAT["Recruitment Platforms (BOSS / Zhilian / Liepin / 51job)"]
    PROGRESS --> TELEM
    HYGIENE -->|"Local HTTP API: /topic/new & /tickets/:id/stop (0-byte patches/)"| DSH_BOTS["@kadaliao/dsh-bots Runtime"]
```

### 4.1 Component 1: Product-Level Round Progress & Anti-Early-Stop Engine (`RoundProgressTracker`)

Instead of relying on brittle 1,500-character custom HR prompts to stop `glm-5.3-flash` from quitting after 2 candidates / 5 minutes, **`dsh-plugin-recruiting` itself tracks active round progress per `(platform, accountId, sessionId)`**:

- **State Tracked Automatically in Host Memory + `.workbench/rounds/telemetry.jsonl`**:
  - `roundId`, `startedAt`, `elapsedMinutes`, `targetGreets` (default by platform: BOSS `10`, Zhilian `15`, Liepin `8`, 51job `8`, overridable by HR/schedule), `timeBudgetMinutes` (default `20`), `pagesScanned`, `resumesRead`, `greetsSucceeded`, `attachmentsDownloaded`, `zhiyuPushed`, `streamsExhausted`.
- **Automatic Feedback Injection into Every Sourcing Tool Return** (`search`, `recommend`, `resume`, `greet`, `round_save_review`):
  - Appends a compact deterministic `roundProgress` object + 1-line `progressBanner`:
    - While below target & within budget:
      `[本轮进度: 已打招呼 2/10 · 已读简历 5 · 已耗时 4.2/20.0m · 目标未达标，请继续翻页/换词/串行切岗，勿提前结束]`
    - Once **any** hard exit condition is met (`greetsSucceeded >= targetGreets` OR `elapsedMinutes >= timeBudgetMinutes` OR `allTargetStreamsExhausted`):
      `[本轮达标: 已打招呼 11/10 · 已读简历 22 · 已耗时 16.8/20.0m · 可落盘并结束本轮向 @zp 汇报]`
- **Why this works for ALL HR users and ANY model**: Even when an HR only says *"帮我找 CNC 工程师"* with zero prompt engineering, the tool responses themselves provide a live deterministic scoreboard and exit gate at every step!

### 4.2 Component 2: Automatic Session Hygiene & Zombie Ticket Prevention (`RoundHygieneSupervisor`)

#### Architectural Trade-Off Analysis for Gate 2 Decision

| Option | Mechanism | `patches/` Diff | Pros | Cons / Risks |
| :--- | :--- | :--- | :--- | :--- |
| **Option A (Recommended): Plugin-Side `RoundHygieneSupervisor`** | New lightweight service inside `packages/dsh-plugin-recruiting/src/host/services/round-hygiene-supervisor.ts` (sibling to `specialist-blocker-watcher.ts`). Reads `~/.dsh/cache/bots/{mobile,topics,tickets,bots}.json` and calls official local HTTP API `POST /__dsh_bots/topic/new` & `POST /__dsh_bots/tickets/:id/stop`. | **0 bytes** (`patches/` untouched!) | Zero DSH upgrade friction; ships immediately to all HR Macs via standard plugin update; strictly scoped to recruiting bots/tickets (`@boss`, `@zhilian`, `@liepin`, `@job51`, `@beisen`); respects active CLI processes (`isAiRunning === false`). | Relies on local `mobile.json` port/token (already required by DSH Desktop mobile & relay). |
| **Option B (Optional Upstream Enhancement): Core `@kadaliao/dsh-bots` Fix** | Patch `lib/topics.mjs` (`rotationReason` accepts `trigger === 'schedule'` without 30m quiet floor) + `lib/watchdog.mjs` (cap consecutive `progress`-only nudge cycles at `MAX_NUDGE_CYCLES = 5`, then mark `stalled`). | Touches `@kadaliao/dsh-bots` (separate package; overwritten on DSH app/plugin upgrade unless upstreamed). | Fixes topic/watchdog semantics globally for all non-recruiting bots too. | Higher maintenance burden; gets clobbered if `@kadaliao/dsh-bots` auto-updates unless upstream accepts PR. |

**Recommendation**: Ship **Option A** in Phase 2B (0-byte `patches/` diff, immediate fleet rollout), and optionally file Option B as a clean upstream PR to `@kadaliao/dsh-bots`.

#### Exact Rules of `RoundHygieneSupervisor` (Option A):
1. **Scheduled Specialist Auto-Topic Rotation (Every 60s sweep)**:
   - Scope: Only recruiting specialists (`@boss`, `@zhilian`, `@liepin`, `@job51`) that own at least one `active` recurring schedule.
   - Safe preconditions (ALL must hold):
     - Bot status in `GET /__dsh_bots/activity` is `idle` (NOT `running`).
     - `ChannelSessionCoordinator` reports `state !== 'ai_running'` and `0` in-flight CLI processes for that platform.
     - Current topic in `topics.json` has **`tasks >= 2`** OR **`lastPrompt >= 80_000`** (80K tokens) AND `now - lastActiveAt >= 60_000` (1 min settle grace after round end).
   - Action: `POST /__dsh_bots/topic/new { id: botId }`. DSH Bots natively archives the old session, spawns a clean fresh session (carrying long-term memory!), and atomically migrates all `schedule.json` targets.
2. **Zombie Ticket Auto-Reaper (Every 5 min sweep)**:
   - Scope: Only open recruiting tickets (`!ticket.ended`, worker in recruiting specialist handles).
   - Trigger condition:
     - No human input (`lastHumanAt`) and no new requester input (`lastRequesterAt`) for **`>= 8 hours`**, AND
     - Either **`>= 10` consecutive `progress`-only reports** since last human/requester message, OR ticket age **`>= 24 hours`** with `0` active CLI executions in the last 2 hours.
   - Action: `POST /__dsh_bots/tickets/<id>/stop` + append zero-PII audit log + notify `@zp` passively if needed.
3. **Active-Schedule Collision Prevention**:
   - Add `activeSchedules` summary (read-only from `~/.dsh/storages/schedule.json`) into `recruit_channel_accounts` output (and `@zp` dispatch tool context).
   - Update `presets/skills/zp-dispatch-playbook/SKILL.md`: when an HR adjusts sourcing criteria/cities/jobs on a platform that already has an active recurring schedule, `@zp` MUST call `bot_schedule(action: "update")` instead of spawning a colliding ad-hoc `bot_send_message` ticket!

### 4.3 Component 3: Standardized 1-Sentence HR Autopilot & Built-In Round KPI Telemetry

1. **Standardized 1-Sentence Autopilot Template (Built into `@zp` Playbook & Presets)**:
   - Whenever any HR says *"帮我持续找 XX 岗位"* (or *"每天自动帮我招 XX"*), `@zp` automatically creates a standardized schedule with:
     - **National / Multi-Channel Default**: Zhilian `expectedCityIds: []` + `匹配优先 / 综合排序 / 推荐池` 3-channel rotation; BOSS `onlyThisCityCode: "0"` when cross-city allowed + `推荐池 / 搜索` single-short-keyword rotation.
     - **Daytime Window + Quiet Hours**: Default `09:00–19:30` staggered by platform (`:00/:30` BOSS, `:05/:35` Zhilian, `:10/:40` Liepin, `:15/:45` 51job), automatic overnight silence.
     - **Standardized Compact Prompt (< 400 chars)** — because hard exit criteria, compact cards, zero-HTTP attachment guards, and session rotation are now **enforced by the engine**, not fragile 1,500-char prompt prose!
2. **Built-In Round Efficiency Telemetry (`~/.local/share/zhiyu-workbench/.workbench/rounds/efficiency-telemetry.jsonl`)**:
   - Every completed round writes one zero-PII JSONL record:
     ```json
     {
       "at": "2026-12-15T06:18:00Z",
       "platform": "boss",
       "accountId": "default",
       "roundId": "boss-20261215-1400",
       "exitReason": "target_greets_reached",
       "wallSec": 1020,
       "toolSec": 760,
       "llmSec": 260,
       "pagesScanned": 3,
       "freshCards": 38,
       "resumesRead": 18,
       "greetsSucceeded": 11,
       "hitRate": 0.61,
       "bashCalls": 0,
       "spills": 0,
       "invalidAttachBlocked": 0,
       "promptTokens": 420000
     }
     ```
   - Exposed via `GET /api/recruiting/telemetry/rounds` (and `diagnostics.ts`) so product engineering can monitor efficiency regressions across all HR Macs (zero PII!).

---

## 5. Strict Anti-Ban Non-Regression Guarantees (NON-NEGOTIABLE)

Every optimization in Phase 2A & 2B obeys five hard invariants:

| Anti-Ban Red Line | Status Under Item #306 | Empirical Proof |
| :--- | :--- | :--- |
| **1. Per-Request / Per-Action Pacing Intervals** | **100% UNCHANGED** | BOSS `5–10s`/`8–15s`, Zhilian `1–3s`, Liepin `1.5–4s` req + `20–65s` action + `humanBreak`, 51job `15–30s` + `humanBreak` are **never shortened or bypassed**. |
| **2. Single-Account Strict Serialization** | **100% UNCHANGED** | Account locks (`account.lock`, `withAccountSession`, `ChannelSessionCoordinator`) remain strictly serial (`concurrency = 1` per `(platform, accountId)`). |
| **3. Zero Touch on `session.json` / Cookie Direction** | **100% UNCHANGED** | Read-only one-way sync from embedded browser remains intact; WASM challenge cache and identity TTL cache live in separate `0600` sidecar files and never mutate `session.json`. |
| **4. 0-Retry Hard Stop on Risk / Auth Loss** | **100% UNCHANGED** | Any 401/403/429/code 7/code 37/code 1011/captcha/slider immediately invalidates TTL caches, writes `platform-stop.json`, and stops with 0 retries. |
| **5. Net Server Request Volume (Anti-Ban Improvement!)** | **REDUCED BY 55–70%** | Eliminating redundant `getUserInfo`, duplicate dual-channel `quota`, volatile WASM challenge re-fetches, 25-page historical inbox scans, and 23 blind `attachments` polls makes bot traffic **quieter and MORE human-like** than before! |

---

## 6. Before vs. After Projected Impact (Per-Round & Half-Day)

### 6.1 Per-30-Minute Round Latency & Throughput Projection

| Metric | BOSS Before | BOSS After | Zhilian Before | Zhilian After |
| :--- | :--- | :--- | :--- | :--- |
| Round Startup (`whoami` + `inbox`) | `41s + 87s = 128s` | **`1.5s + 18s = 19.5s`** (-85%) | `17s + 69s = 86s` | **`1.5s + 6s = 7.5s`** (-91%) |
| Search + Card Dedup + Parse | `11s + 4×bash (~40s LLM)` | **`8s + 0 bash (~4s LLM)`** (-76%) | `4s + 6×bash (~60s LLM)` | **`3s + 0 bash (~4s LLM)`** (-89%) |
| Read 1 Resume | `17.1s` (3 HTTP reqs) | **`7.5s`** (1 HTTP req, -56%) | `3.1s` (2 HTTP reqs) | **`2.3s`** (1 HTTP req, -26%) |
| Send 1 Greet | `48.5s` (7–11 HTTP reqs) | **`18s`** (2–3 HTTP reqs, -63%) | `35.3s` (10–14 HTTP reqs) | **`12s`** (4–5 HTTP reqs, -66%) |
| Blind `attachments` Polling | `28–111s` (0% hit rate) | **`0s`** (zero-HTTP guard) | `0–15s` | **`0s`** (zero-HTTP guard) |
| **Effective Throughput in 20m Budget** | **2.0 greets/round** (early stop at 5.4m) | **12–16 greets/round** (**6–8x**) | **2.2 greets/round** (early stop at 4.4m) | **18–25 greets/round** (**8–11x**) |

### 6.2 Token Cost Projection (Per 4.5-Hour Half-Day, 2 Active Platforms)

| Cost Bucket | Before (2026-12-15 Measured) | After (Projected) | Reduction |
| :--- | ---: | ---: | ---: |
| BOSS Scheduled Home Session (9 rounds) | 56.97M | ~12–15M (rotated every 1–2 rounds, 0 bash spills) | **-75%** |
| Zhilian Scheduled Home Sessions (9 rounds) | 47.88M | ~12–15M (rotated every 1–2 rounds, 0 bash loops) | **-72%** |
| Zombie Ticket Watchdog Loop (`tzhkaptqk`) | 35.72M | **0M** (auto-reaped by `RoundHygieneSupervisor`) | **-100%** |
| Colliding Ad-Hoc `@zp` Tickets | 42.54M | ~5–8M (policy tweaks route to `bot_schedule update`) | **-82%** |
| `@zp` Dispatcher | 5.99M | ~4–5M | -20% |
| **TOTAL (4.5h Half-Day)** | **189.17M tokens** | **~33–43M tokens** | **-77% to -83%** |

---

## 7. Modular Implementation Roadmap & Exact File Change List

### Phase 2A: `recruiting-skills` (Protocol & CLI Redundancy Elimination — Zero Anti-Ban Regression)

| File | Concrete Change | Tests Required |
| :--- | :--- | :--- |
| `packages/boss/protocol/scripts/boss/api/geek.mjs` | Add optional disk-backed WASM challenge cache (`challenge`, `wasmVersion`, `expireAt`, `maxUsage`, `usageCount`, `cookieHash`, `0600`) with automatic invalidation on decrypt error or cookie drift. | `wasm-challenge-cache.test.mjs` (reuse within `maxUsage`/`expireAt`, invalidate on error/expiry/cookie change). |
| `packages/boss/scripts/bridge.mjs` | Add TTL identity verification cache (`5m` for read ops, `60s` for write ops, keyed by `session.json` SHA-256 + `expectedUserId`, bypassed on `whoami`/forced checks, immediately cleared on 401/code 7/1011). | `boss-identity-ttl-cache.test.mjs` (cache hit skips `getUserInfo`, auth error invalidates & hard-stops). |
| `packages/boss/protocol/src/platforms/boss/adapter.mjs` & `packages/boss/scripts/operations.mjs` | Pass `preflight`'s single-channel `quotaBefore` into `adapter.greet` (eliminating duplicate `fetchBossCommunicationQuota` pre-call); poll ONLY the relevant single channel (`search-chat` or `communication`) in post-write verification (instead of both channels × 3 iterations). | Update BOSS greet unit tests verifying `2–3` total HTTP calls instead of `7–11` while preserving journal & effect confirmation. |
| `packages/boss/scripts/communication-inbox.mjs` | Add `--incremental` / `--max-hydrate` delta mode for `contact-origin-index` fallback (only hydrate contacts whose timestamp changed since `--before` snapshot or top-N recent). | `boss-inbox-incremental.test.mjs`. |
| `packages/zhilian/scripts/communication-inbox.mjs` & `packages/zhilian/cli/dispatch.mjs` | Add `--incremental` watermark mode: stop paginating `im/session/list` once all items on a page match baseline `(sessionId, unreadCount)` with `lastMsgTime <= watermark - 120s`; retain `--full` for complete sweeps. | `zhilian-inbox-incremental.test.mjs` (page-1 stop on idle, multi-page scan when >50 new messages arrive, 0 missed resumes). |
| `packages/zhilian/scripts/api.mjs` & `packages/zhilian/scripts/contact.mjs` | (1) Add `5m` read-op / `60s` write-op `session` identity TTL cache keyed by `session.json` hash (cleared immediately on 401/session rotation); (2) Cache `job/detail` per `(accountId, jobNumber)` for `15m` in read-only slot cache; (3) Remove unused `quota` before & after free `send-message`; skip `markRead`/`lastMsgRead` when `unreadCount === 0`; skip `getPersonalAssets` on non-search-card greets unless `accountingMode` requires coin balance check. | `zhilian-contact-efficiency.test.mjs` (verify HTTP call count drop on `greet`/`send` + full budget/risk/ledger invariants preserved). |
| `packages/liepin/scripts/operations.mjs` & `packages/51job/scripts/runtime.mjs` | Add read-op identity TTL cache (`5m`, keyed by `session.json` hash, invalidated on auth error) while keeping all action pacing & `humanBreak` intervals 100% untouched. | Sibling contract tests for Liepin & 51job. |

### Phase 2B: `ciqtek-zhiyu-dsh` (Product Engine, Compact Cards, Progress Tracker, Hygiene Supervisor, Presets — 0-Byte `patches/` Diff)

| File | Concrete Change | Tests Required |
| :--- | :--- | :--- |
| `packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts` | (1) Remove synchronous `client.quota()` from `enterAiRunning` (keep cached quota, refresh asynchronously/lazily); (2) Track `lastWebviewActivityAt` per slot so `waitForHandoverCooldown` sleeps `5–10s` only when WebView had activity in the last `15s`; (3) Expose `getFreshWhoamiCache(slotKey, ttlMs)` for `recruit_channel_whoami`. | `item-306-whoami-and-handover.test.ts` (verify cold `whoami < 2s`, warm `whoami = 0ms`, WebView active still enforces `5–10s` drain!). |
| `packages/dsh-plugin-recruiting/src/host/services/compact-card-projector.ts` *(new)* & `src/host/tools.ts` | Project `recruit_channel_search`, `recruit_channel_recommend`, and `recruit_channel_inbox` into standardized compact inline candidate cards (≤ 6 KB, stripping raw protocol junk) pre-annotated with local SQLite ledger + `TalentPoolStore` dedup status (`fresh` vs `already_greeted` vs `already_reviewed`), eliminating `/tmp/oacp` spills and `bash python3` loops across all 4 platforms. | `item-306-compact-card-projector.test.ts` (BOSS/Zhilian/Liepin/51job projection size < 8 KB, exact `candidateRef`/`uid` fidelity, ledger dedup accuracy). |
| `packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts` & `src/host/tools.ts` | (1) Wire zero-HTTP pre-guard into `channelAttachments` rejecting un-greeted/no-conversation candidates & recently-checked unchanged chats (`force: true` override); (2) Pass `--incremental` by default on `recruit_channel_inbox` when baseline exists (`full: true` override); (3) Short-circuit `recruit_channel_whoami` when `enterAiRunning` verified within `120s`. | `item-306-attachments-guard-and-inbox.test.ts`. |
| `packages/dsh-plugin-recruiting/src/host/services/round-progress-tracker.ts` *(new)* & `src/host/tools.ts` | Track per-round KPIs (`startedAt`, `elapsedMinutes`, `resumesRead`, `greetsSucceeded`, `targetGreets`, `timeBudgetMinutes`, `streamsExhausted`), inject compact `roundProgress` + `[本轮进度]` banner into sourcing tool returns, and persist zero-PII round telemetry to `.workbench/rounds/efficiency-telemetry.jsonl`. | `item-306-round-progress-and-telemetry.test.ts`. |
| `packages/dsh-plugin-recruiting/src/host/services/round-hygiene-supervisor.ts` *(new)* & `src/host/index.ts` | Background supervisor calling `@kadaliao/dsh-bots` local HTTP API (`/topic/new`, `/tickets/:id/stop`, `/activity`) to (a) auto-rotate idle scheduled specialist sessions (`tasks >= 2` or `lastPrompt >= 80K`), (b) auto-reap multi-hour zombie `progress`-only tickets (`>= 8h` no human/requester + `>= 10` progress reports), and (c) expose active schedule state to `recruit_channel_accounts` for `@zp` collision avoidance. | `item-306-round-hygiene-supervisor.test.ts` (mock DSH bots HTTP server; verifies never rotates while running/CLI active, never reaps active human ticket, stops 4-day zombie cleanly). |
| `presets/bots-team.json`, `presets/zhiyu-recruiting/AGENTS.md`, `presets/skills/{zp-dispatch-playbook,boss-cli-manual,zhilian-cli-manual,liepin-cli-manual,51job-cli-manual}/SKILL.md` | (1) Standardized 1-sentence HR autopilot schedule template (national multi-channel default, staggered quiet hours, compact prompt); (2) `@zp` active-schedule collision rule (`bot_schedule update` instead of duplicate ad-hoc tickets); (3) 4-platform manual rule forbidding `attachments` on un-greeted candidates & `bash` JSON parsing. | Preset lint & golden prompt contract assertions. |

---

## 8. Verification & Staged Rollout Plan

1. **Unit & Contract Suite (Phase 2A + 2B)**:
   - `recruiting-skills`: `node --test` across all 4 packages (`boss`, `zhilian`, `liepin`, `51job`) + new caching/incremental-inbox/single-channel-quota tests.
   - `ciqtek-zhiyu-dsh`: Full Vitest suite (`packages/dsh-plugin-recruiting`) + `item-306-eval-suite.ts` Golden Eval testing all 6 bottlenecks end-to-end.
2. **Anti-Ban Non-Regression Gate (Mandatory Pre-Merge)**:
   - Assert every platform's `requestPacing` / `actionPacing` / `humanBreak` constants and serial lock tests remain 100% unchanged.
   - Assert `git diff patches/` is **0 bytes**.
   - Assert zero PII patterns in telemetry/logs/spec outputs.
3. **Staged Production Canary (Only After Gate 2 Approval & Implementation)**:
   - **Stage 1 (Local Mac, 24h soak)**: Re-bundle `recruiting-skills` CLI runtime + mount updated `dsh-plugin-recruiting` on local Mac; verify live telemetry confirms BOSS `whoami < 2s`, Zhilian `inbox < 12s`, `0` `bash` spill loops, `≥10–15` greets/round, automatic topic rotation keeping `max_ctx < 80K`, and `0` lock/risk regressions.
   - **Stage 2 (Pilot HR Mac)**: Roll out to 1 pilot HR Mac and compare 24h KPIs before fleet-wide deployment to all HR Macs.

---

## 9. Gate 2 Approval Checklist for Owner

1. **Approve Phase 2A (`recruiting-skills`)** redundant-HTTP eliminations (WASM challenge disk cache, read-op TTL identity cache, BOSS single-channel greet quota, Zhilian incremental watermark inbox & leaner `greet`/`send`, 100% unchanged anti-ban pacing)?
2. **Approve Phase 2B (`ciqtek-zhiyu-dsh`)** product engine upgrades (`CompactCardProjector`, `RoundProgressTracker`, `Zero-HTTP Attachments Guard`, `RoundHygieneSupervisor` via **Option A: 0-byte `patches/` diff**, and 1-sentence HR autopilot presets)?
3. **Confirm default round targets** (BOSS `10 greets / 20m`, Zhilian `15 greets / 20m`, Liepin `8 greets / 20m`, 51job `8 greets / 20m`) and **hygiene thresholds** (auto-rotate scheduled specialist at `tasks >= 2` or `lastPrompt >= 80K`; auto-reap zombie ticket at `>= 8h` quiet + `>= 10` progress-only nudges)?
