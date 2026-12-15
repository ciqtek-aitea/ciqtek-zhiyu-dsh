# Gate 1 + Gate 2 Spec: Per-Device Platform & Specialist Bot Visibility (`disabledPlatforms`) + Cold-Start Auto-Open Bots Panel

- **Item**: `#294` (`feat-hide-platforms-bots-294`)
- **Date**: `2026-12-15`
- **Owner Instructions**:
  1. 「国仪的设备，除了传感的设备和本机的，其他都把猎聘和前程平台隐藏，暂时不开放 bot 也隐藏」
  2. **Cold-Start Auto-Open Bots Panel** (all HR machines, 0-byte diff on `patches/`): automatically land on the unified Bots workspace (`PANEL_ID = "bots"`) once on cold start without ever fighting user navigation.
- **Hard Invariants**:
  - **Code Default = All 4 Platforms & Bots Open** (`disabledPlatforms: []`): 朱鹏本机 (`hr-zhupeng-mac`), 传感 Neo (`hr-chuangan-neo` / `22102`), and **ALL Gravity Wave devices (`引力波都开放`)** remain 100% open with zero config edits.
  - **Opt-In Per-Device Hiding** (`disabledPlatforms: ["liepin", "51job"]`): 宗莹 Neo (`22103`), 蔡梦晴·供应链 Neo (`22104`), 陈锦 Neo (`22105`), 韦笑兰 Neo (2) (`22106`).
  - **Cold-Start Auto-Open Bots Panel = Enabled by Default** (`autoOpenBotsOnStartup: true`) on all HR machines, strictly one-shot per renderer boot, never overriding user navigation.
  - **0-Byte Diff on `patches/`** (pure hot-mount of `@ciqtek/dsh-plugin-recruiting`, 0 DMG rebuild, 0 upstream fork of `@kadaliao/dsh-bots`, 0 mandatory Mobile APK rebuild).
  - **100% Reversible & Upgrade-Safe**: Zero destructive deletion of bot memory, DSH sessions, topics, browser partitions, or local platform files; future hot-mounts or `setup-recruiting-bots.mjs` runs never accidentally re-enable hidden platforms/bots.

---

## 1. Confirmed Runtime Mechanism (Zero-Patch Architecture)

### 1.1 How `@kadaliao/dsh-bots` (v0.24.2) Stores & Serves Bots (Verified Against Live Runtime)

Inspection of the deployed `@kadaliao/dsh-bots@0.24.2` (`~/.dsh/profiles/desktop/node_modules/@kadaliao/dsh-bots/`) confirms four decisive runtime properties:

1. **No native `hidden` / `disabled` flag on bots**: `lib/store.mjs` (`normalizeBot`, lines 215–256) strictly whitelists fields (`id, name, handle, role, avatar, bio, persona, skills, connections, apps, tools, model, sessionId, createdAt, updatedAt, createdBy, team, lead, autoApprove`) and strips any unknown keys.
2. **Never use `/__dsh_bots/delete` for reversible hiding**: `index.js` (`removeBot`, lines 4310–4341) destructively executes `memory.dropBot(bot.id)`, `topics.drop(bot.id)`, archives discussions/tickets, and deletes avatar files.
3. **Automatic live reload on `bots.json` mtime change**: `createStore` (`lib/store.mjs`, lines 289–299, 365–388) watches `~/.dsh/cache/bots/bots.json` via `statSync(file).mtimeMs` (`"Both are re-read when another process changed them"`) on every `store.list()`, `store.get()`, `store.find()`, `routes.state.get()`, and every turn's prompt assembly (`index.js:559`).
4. **Dynamic propagation to Desktop, Mobile, Teams, and `@zp` Roster**:
   - **Teams**: `teamsHere()` (`index.js:6184–6195`) computes `teams.team.members` dynamically from `store.list()` without touching `settings.json`.
   - **Desktop `BotsPanel`**: polls `GET /__dsh_bots/state` every `5000ms` (`STATE_POLL_MS = 5000`, `client.js:32, 247–249`) and on window `focus`.
   - **Mobile App (`apps/mobile`)**: subscribes to `GET /__dsh_bots/events` (`index.js:7358–7396`), which hashes `routes.state.get()` every `3000ms` and pushes `event: state` to connected phones.
   - **`@zp` Team Roster**: `lib/prompt.mjs` (`personaText`, lines 214–217) builds `## The bot team` dynamically from `store.list()` on every turn.

### 1.2 Reversible "Bot Parking" (`BotVisibilityReconciler`)

Introduce a dedicated host service `src/host/services/bot-visibility-reconciler.ts` (and a shared pure helper usable by `scripts/setup-recruiting-bots.mjs` and `scripts/bootstrap-hr-desktop.mjs`):

- **Platform → Specialist Handle Mapping**:
  - `liepin` ↔ `@liepin`
  - `51job` ↔ `@job51` (guard also blocks alias `@51job`)
  - `boss` ↔ `@boss`
  - `zhilian` ↔ `@zhilian`
- **Parking Store**: `~/.local/share/zhiyu-workbench/.workbench/parked-bots.json` (`0600`, atomic temp-file + `rename`), schema:
  ```json
  {
    "schemaVersion": 1,
    "updatedAt": "2026-12-15T08:00:00.000Z",
    "bots": {
      "liepin": {
        "platform": "liepin",
        "parkedAt": "2026-12-15T08:00:00.000Z",
        "reason": "disabledPlatforms",
        "record": { /* full untouched bots.json entry: id, sessionId, model, skills, connections, tools, persona, team, autoApprove, ... */ }
      }
    }
  }
  ```
- **Reconciliation Rules** (triggered at plugin startup, on `configStore.onConfigChange`, and inside `setup-recruiting-bots.mjs` / `bootstrap-hr-desktop.mjs`):
  - **Disable (`platform ∈ disabledPlatforms`)**: If `~/.dsh/cache/bots/bots.json` contains a non-primary bot with matching specialist handle, copy its full record into `parked-bots.json` first (fsync + atomic rename `0600`), then atomically write `bots.json` (`0600`, `version += 1`) with that entry removed. **Zero deletion** of `memory`, `topics`, DSH sessions, browser partition `persist:dsh-recruit-{platform}`, or session files.
  - **Re-enable (`platform ∉ disabledPlatforms`)**: If `parked-bots.json` holds a parked record for that handle and `bots.json` does not currently have that handle, atomically re-insert the exact original record into `bots.json` (`version += 1`) and remove it from `parked-bots.json`.
  - **Safety Invariant**: Never parks `role === 'primary'` (`@zp`), `@beisen`, `@xs`/`@commission`, or user-created custom bots.

### 1.3 Surface-by-Surface Enforcement Matrix

| Surface | Files | Exact Behavior When `disabledPlatforms: ["liepin", "51job"]` |
| --- | --- | --- |
| **Desktop Bots Sidebar & Team Drawer** | `bot-visibility-reconciler.ts` → `~/.dsh/cache/bots/bots.json` | `@liepin` & `@job51` absent from `bots.json` → disappear from Desktop rail & team drawer within ≤5s (immediate on restart). 0 DOM hacks, 0 `patches/` diff. |
| **Mobile App Bot List** | Same (`bots.json` → `/__dsh_bots/state` + `/__dsh_bots/events` SSE) | `@liepin` & `@job51` disappear on existing Mobile APKs within ≤3s via SSE. **0 Mobile APK rebuild required.** |
| **Left Sidebar Platform Tiles & Status Dots** | `src/client/lib/bots-panel-bridge.ts`, `src/client/dsh-client-plugin.tsx` | Fetch `disabledPlatforms` via `GET /api/recruiting/preferences` & `GET /api/recruiting/channels`. Hide `liepin`/`51job` tiles in `SUITE_TILE_SPECS`, skip status-dot polling/rendering for them, never mount their `ChannelBrowserTab` `<webview>`, close overlay to `'none'` if active view becomes disabled, and filter standalone outer sidebar `leftEntries` + `LEGACY_REDIRECT_PLATFORM_LINKS`. |
| **Channel Browser & Auto-Sync** | `src/client/components/ChannelBrowserTab.tsx`, `src/client/lib/channel-auto-sync.ts` | Derive visible tabs from server-filtered `descriptors`; default `initialPlatform` to first enabled platform (e.g., `'boss'`) instead of hardcoded `'liepin'`. If a disabled `singlePlatform` is ever rendered directly, show a clean static notice ("该招聘平台本机暂未开放") with **0 `<webview>` mount** and **0 auto-sync listeners**. |
| **Calibration / Review Workbench & Modals (Desktop)** | `ReviewWorkbench.tsx`, `RecruitingReviewTab.tsx`, `CalibrationDiffDrawer.tsx`, `JobPromptsModal.tsx` | Hide disabled platforms from platform filter strip (unless legacy candidates from that platform exist in loaded data, in which case keep read-only display safe), hide disabled platforms from `CalibrationDiffDrawer` keyword inputs (while preserving any stored `platformKeywords` untouched on save), filter `JobPromptsModal` platform tabs & replace hardcoded `'liepin'` defaults/placeholder copy with first enabled platform. |
| **Calibration Filter Chips (Mobile — Additive)** | `src/host/services/recruiting-mobile-bridge.ts` (+ optional future `apps/mobile`) | Add backward-compatible `disabledPlatforms` & `enabledPlatforms` fields to `GET /__dsh_bots/recruiting/health`. Existing Mobile APKs ignore unknown fields safely; optional follow-up PR can hide disabled chips in `recruiting_batches_view.dart` on next APK release. |
| **`@zp` Dynamic System Prompt** | `src/host/dsh-plugin.ts` (`buildRecruitingSystemPrompt`) | Inject highest-priority dynamic **Device Platform Availability** rule (hot-reloaded via `configStore.onConfigChange`, matching `dispatcherSummaryOnly` rule 9): explicitly lists enabled platforms/bots (`BOSS直聘 @boss`、`智联招聘 @zhilian`) and disabled ones (`猎聘 @liepin`、`前程无忧 @job51`), instructing `@zp` to dispatch default "全平台" tasks ONLY to enabled bots, NEVER ask HR to scan disabled platform QR codes, and politely explain in 1–2 plain business sentences if HR asks for a disabled platform. |
| **Code-Level Tool & Shell Hard Guard** | `src/host/dsh-plugin.ts` (`ctx.tools.guard`), `src/host/guard-policy.ts`, `src/host/tools.ts`, `src/host/services/node-cli-runner.ts` | Intercept and reject with clean `PLATFORM_DISABLED_ON_DEVICE`: (1) `recruit_channel_*` with disabled `platform`, (2) legacy `recruit_liepin_*` when `'liepin'` disabled, (3) `bot_send_message` targeting `@liepin` / `@job51` / `@51job`, (4) `bot_schedule` targeting disabled specialist handles, (5) shell invocations matching `detectShellPlatformCliInvocation` for disabled platforms, (6) `NodeCliRunner` defense-in-depth before spawning any child process. `recruit_channel_accounts` omits disabled platforms when `platform` is omitted (returns `PLATFORM_DISABLED_ON_DEVICE` if explicitly requested). |
| **Channel Coordinator** | `src/host/services/channel-coordinator.ts` | Inject `isPlatformDisabled` predicate. Skip disabled platforms in `hydrateExistingSessionsFromDisk()`, `verifyHydratedSessionsLive()` (0 startup `whoami` probes / 0 network!), `listChannels()`, `getAllStatuses()`, `getAllSlotStatuses()`, and reject disabled targets in sync/mode/lock actions with `PLATFORM_DISABLED_ON_DEVICE`. |
| **Blocker Watcher** | `src/host/services/specialist-blocker-watcher.ts` | Skip disabled platforms in `listMonitoredSlotDirs()`, `scanPlatformFilesOnce()`, and `scanTicketsOnce()`; add `PLATFORM_DISABLED_ON_DEVICE` to `BENIGN_NON_BLOCKER_CODE_RE`; auto-resolve any active alerts for newly disabled platforms on `onConfigChange`. Zero red-dot / banner / `@zp` noise! |
| **Diagnostics & Incident Reporter** | `src/host/services/diagnostics.ts`, `src/host/services/incident-reporter.ts` | `diagnostics.ts`: omit disabled platforms from health checks (never fail `allPassed` or warn "未登录猎聘"); probe first enabled platform CLI entry if `liepin` is disabled. `incident-reporter.ts`: skip `platform-stop.json` and lock polling for disabled platforms in `initializeBaseline()`, `pollOnce()`, and `collectSanitizedDiagnostics()`. |
| **Host HTTP API** | `src/host/http-api.ts` | `GET /api/recruiting/preferences` returns `disabledPlatforms`, `enabledPlatforms`, and `autoOpenBotsOnStartup`; `PATCH /api/recruiting/preferences` accepts optional `disabledPlatforms` (triggers `BotVisibilityReconciler.reconcile()`) and `autoOpenBotsOnStartup`. `GET /api/recruiting/channels` & `/channels/accounts` return only enabled platforms + `disabledPlatforms` metadata. `/api/recruiting/channels/:platform/*` rejects disabled platforms with HTTP `403 PLATFORM_DISABLED_ON_DEVICE`. |

### 1.4 Cold-Start Auto-Open Bots Panel (Pure Client Plugin, 0-Byte `patches/` Diff)

#### Verified Runtime Contract (`@kadaliao/dsh-bots@0.24.2` + `dsh-client-plugin.tsx`)
- `@kadaliao/dsh-bots/client.js` (lines `22`, `14368–14369`) registers `PANEL_ID = "bots"` on both `sidebar.panellist` (`id: "bots", order: 31`) and `main` (`key: "bots"`).
- `dsh-client-plugin.tsx` already injects `layout` (`ctx.inject(['layout'], ...)`) with `layout.selectPanel(panelId: string | null)`.
- `@kadaliao/dsh-bots/client.js` (lines `14188–14245`) verifies that `layout.panelInfo` is an observable supporting:
  - Snapshot reads: `panelInfo.getSnapshot?.()` (with `.get?.()` / `.value` fallback) → `{ activePanelId: string | null, ... }`.
  - Reactive updates: `panelInfo.subscribe?.(listener)` → unsubscribe function.

#### Race-Free One-Shot State Machine (`src/client/lib/cold-start-bots-panel.ts`)
Wired inside `ctx.inject(['layout'], ...)` in `src/client/dsh-client-plugin.tsx` (`DshLayoutServiceLike` extended with optional `panelInfo`):

1. **One-Shot Per Renderer Boot Guard**:
   - Guarded by a window/module-scoped sentinel (e.g., `hasAttemptedColdStartAutoOpen` reset only on full renderer reload/boot) so Cordis re-injections or hot client re-renders never fire twice.
   - Once disarmed (opened, user navigated, config disabled, or timed out), all timers and `panelInfo` subscriptions are immediately disposed.
2. **Never Fight the User**:
   - Immediately read `activePanelId` via `layout.panelInfo` and subscribe to `layout.panelInfo.subscribe(...)`.
   - If initial `activePanelId !== null` (already on `'bots'` or another panel) → **disarm immediately (no-op)**.
   - If `panelInfo` transitions to any non-null panel before auto-open fires (user clicked another sidebar item during boot) → **disarm immediately (no-op)**.
   - Once `layout.selectPanel('bots')` is called ONCE, immediately set `done = true` and unsubscribe. If the user later returns to normal conversation (`activePanelId === null`) or switches panels, **never** force-switch back.
3. **Config Gate (`autoOpenBotsOnStartup`, default `true`)**:
   - Fetch `GET /api/recruiting/preferences` (bounded `1500ms` timeout). If `autoOpenBotsOnStartup === false`, disarm immediately and no-op. If the preferences request fails transiently at boot, fall back to default `true`.
4. **Confirm `@kadaliao/dsh-bots` Registration Before Selecting (Zero Startup Race)**:
   - Because Cordis client plugins can activate in arbitrary order (`recruiting-client` may run before `@kadaliao/dsh-bots` registers `PANEL_ID = "bots"`), poll/subscribe with bounded backoff (`150ms` interval, `8000ms` max ceiling) checking:
     - **Signal A (Client Ready)**: `[data-dsh-bots-panel]` already mounted OR `ctx.slots` / `layout.panelInfo` snapshot reports `'bots'` registered (if exposed) OR `GET /__dsh_bots/state` returns HTTP `200` (proves `@kadaliao/dsh-bots` host is active; HTTP `404` immediately proves `@kadaliao/dsh-bots` is absent → disarm gracefully!).
     - **Signal B (Slot-Settling Micro-Delay + Safe Post-Select Guard)**: Once Signal A confirms `@kadaliao/dsh-bots` is active AND `activePanelId === null` AND `!disarmed`, call `layout.selectPanel('bots')` once. Wait `600ms` to confirm `[data-dsh-bots-panel]` mounted in the DOM:
       - If mounted → complete (0 flicker, 0 retry).
       - If `activePanelId === 'bots'` but `[data-dsh-bots-panel]` has not yet mounted (rare client-bundle lazy-load race), wait up to `1500ms` more for `[data-dsh-bots-panel]` via `MutationObserver`; if still absent after `1500ms` AND `activePanelId === 'bots'`, roll back via `layout.selectPanel(null)` so the user is **never** stranded on a blank panel.
5. **Graceful No-Op Guarantees**:
   - No-ops cleanly with zero console errors when `layout` is absent, `typeof layout.selectPanel !== 'function'`, `layout.panelInfo` is unavailable (optional fallback: still requires confirmed `bots` readiness and never runs if `[data-dsh-bots-panel]` already mounted), or `@kadaliao/dsh-bots` is uninstalled (`404`).

---

## 2. Exact Config Schema & Gate 1/2 Decision Point

### 2.1 `.workbench/config.json` Schema

File: `~/.local/share/zhiyu-workbench/.workbench/config.json` (`0600`)

```ts
// src/shared/types.ts
export interface RecruitingPluginConfig {
  // ...existing fields unchanged...
  /** 本机按配置隐藏/暂未开放的招聘平台（默认 [] = 四平台全开放） */
  disabledPlatforms?: PlatformId[]
  /** 客户端冷启动处于空对话页时，是否自动打开 Bots 统一工作台面板一次（默认 true） */
  autoOpenBotsOnStartup?: boolean
}
```

```ts
// src/shared/schemas.ts
export const platformIdSchema = z.enum(['liepin', 'boss', 'zhilian', '51job'])

export const recruitingPluginConfigSchema = z.object({
  // ...existing fields unchanged...
  disabledPlatforms: z.array(platformIdSchema).default([]),
  autoOpenBotsOnStartup: z.boolean().default(true)
})
```

- **Normalization in `ConfigStore`**:
  - Deduplicates and preserves canonical order; unknown entries in hand-edited JSON are safely ignored rather than crashing startup.
  - Synchronous helpers `getDisabledPlatformsSync()`, `getEnabledPlatformsSync()`, `isPlatformDisabledSync(platform)` hydrated at construction in `hydrateCachedPreferencesSync()` and refreshed on every `saveConfig()` / `updateConfig()` — ensuring `ctx.tools.guard` enforces visibility from tick 0.
- **Example on the 4 restricted CIQTEK HR Neos**:
  ```json
  {
    "disabledPlatforms": ["liepin", "51job"]
  }
  ```
- **Example on 朱鹏本机 / 传感 Neo / ALL Gravity Wave devices**:
  - Field omitted or `"disabledPlatforms": []` → all 4 platforms & bots remain 100% open.

### 2.2 Gate 1/2 Owner Decision Recommendation

> **Decision Needed**: What should the default `disabledPlatforms` be on brand-new HR desktop installs (`bootstrap-hr-desktop.mjs`)?

- **Option A (Recommended)**: Both code default AND `bootstrap-hr-desktop.mjs` default stay `disabledPlatforms: []` (all 4 platforms & bots open). Support an optional provisioning flag `--disabled-platforms=liepin,51job` (or env `ZHIYU_DISABLED_PLATFORMS`) for restricted CIQTEK HR machines.
  - **Why**: Single unified DMG & hot-mount bundle serves Gravity Wave (`引力波都开放`), CIQTEK Sensor (`传感`), and Owner's Mac without risking accidental hiding on Gravity Wave devices. Hiding on the 4 target CIQTEK Neos is strictly explicit opt-in in each machine's `.workbench/config.json`.
- **Option B**: Default new installs to `["liepin", "51job"]` and explicitly opt-in Gravity Wave/Sensor devices to `[]`.
  - **Trade-off**: Risks violating 「引力波都开放」 on any freshly provisioned Gravity Wave Mac unless extra config is pushed. **Not recommended.**

---

## 3. Reversibility & Upgrade-Safety Design

1. **Hot-Mount Safety (`scripts/mount-plugin-into-dsh.sh`)**:
   - Does not modify `.workbench/config.json`, `bots.json`, or `parked-bots.json`.
   - On DSH Desktop restart after hot-mount, `dsh-plugin.ts` startup runs `botVisibilityReconciler.reconcile()` against `config.json`'s `disabledPlatforms` → idempotently re-asserts parked state (0 drift).
2. **Bot Sync Script Safety (`scripts/setup-recruiting-bots.mjs`)**:
   - Reads `disabledPlatforms` from `~/.local/share/zhiyu-workbench/.workbench/config.json` before calling `/__dsh_bots/save`.
   - Enabled specialists (`@boss`, `@zhilian`, `@beisen`) + `@zp` sync normally via `/__dsh_bots/save`.
   - Disabled specialists (`@liepin`, `@job51`) are **never** saved to `/__dsh_bots/save`; instead, their latest preset `persona`/`skills` are merged into `parked-bots.json` (and any stray live copy in `bots.json` is parked first). Future persona/skill upgrades stay fresh without ever resurrecting hidden bots!
3. **Bootstrap Idempotency (`scripts/bootstrap-hr-desktop.mjs`)**:
   - `seedWorkbenchConfig()` preserves existing `disabledPlatforms` untouched on re-run (only initializes `disabledPlatforms` if creating a new `config.json` with `--disabled-platforms`).
   - `seedBotsStoreIfAbsent()` reads `disabledPlatforms` from `config.json` and places disabled specialists directly in `parked-bots.json` instead of `bots.json`.
4. **One-Command Re-Enable (Instant Rollback / Future Open-Up)**:
   - Provide a small idempotent helper `scripts/set-device-platforms.mjs` (supports `--disable liepin,51job`, `--enable liepin,51job`, `--enable-all`, `--status`, `--dry-run`) that atomically updates `.workbench/config.json` and runs the exact same `BotVisibilityReconciler` logic:
     - **Hide**: `node scripts/set-device-platforms.mjs --disable liepin,51job`
     - **Re-open all 4**: `node scripts/set-device-platforms.mjs --enable-all` (or `PATCH /api/recruiting/preferences {"disabledPlatforms":[]}`)
   - Restores `@liepin` & `@job51` with original `id`, `sessionId`, `model`, `skills`, `connections`, `team`, and immediately re-shows Desktop tiles, Desktop bots, and Mobile bots within ≤5s (0 data loss, 0 DMG rebuild).

---

## 4. Current Read-Only Fleet Inspection (4 Target CIQTEK HR Macs)

Audited read-only via parallel SSH (`BatchMode=yes`, `ConnectTimeout=6`) on `2026-12-15` (zero writes, zero PII):

| Target Device | SSH Alias / Port | Hostname | Status | `~/.dsh/cache/bots/bots.json` | `@liepin` / `@job51` Sessions | `~/.dsh/storages/schedule.json` | Local `liepin` / `51job` Sessions | `@kadaliao/dsh-bots` | `config.json` `disabledPlatforms` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **宗莹 Neo** | `hr-zongying-relay` (`22103`) | `ciqtek-002` | **ONLINE** | `v35`, 7 bots (`zp`, `zhilian`, `liepin`, `boss`, `job51`, `beisen`, `xs`) | `@liepin`: none, `@job51`: none (`zp`/`zhilian`/`boss` have sessions) | 3 schedules total, **0** referencing liepin/51job/job51 | `liepin`: absent, `51job`: absent | `0.24.2` | unset |
| **蔡梦晴·供应链 Neo** | `hr-wei-relay` (`22104`) | `weideMacBook-Neo.local` | **ONLINE** | `v38`, 7 bots (`zp`, `zhilian`, `liepin`, `boss`, `job51`, `beisen`, `xs`) | `@liepin`: none, `@job51`: none | No `schedule.json` (0 schedules) | `liepin`: absent, `51job`: absent | `0.24.2` | unset |
| **陈锦 Neo** | `hr-chenjin-relay` (`22105`) | `AIyuangong001deMacBook-Neo.local` | **ONLINE** | `v23`, 7 bots (`zp`, `zhilian`, `liepin`, `boss`, `job51`, `beisen`, `xs`) | `@liepin`: none, `@job51`: none | 3 schedules total, **0** referencing liepin/51job/job51 | `liepin`: absent, `51job`: absent | `0.24.2` | unset |
| **韦笑兰 Neo (2)** | `hr-weixiaolan-relay` (`22106`) | — | **OFFLINE** (`Connection refused` on relay port) | Pending online check at Gate 3 | Unknown (offline) | Unknown (offline) | Unknown (offline) | Unknown (offline) | Unknown (offline) |

**Fleet Finding**: All 3 online target devices are completely clean — zero active `@liepin`/`@job51` chat sessions, zero recurring schedules for Liepin/51job, and zero saved Liepin/51job cookie sessions. All run `@kadaliao/dsh-bots@0.24.2` storing bots at `~/.dsh/cache/bots/bots.json`.

---

## 5. Exact File Change List (Phase 2 Implementation)

**Zero changes to `patches/`** (`git diff patches/` = 0 bytes).

### Shared & Host (`packages/dsh-plugin-recruiting/src/`)
1. `src/shared/types.ts` — Add `disabledPlatforms?: PlatformId[]` to `RecruitingPluginConfig`, preferences view, and channel list response types.
2. `src/shared/schemas.ts` — Add `disabledPlatforms: z.array(platformIdSchema).default([])` to `recruitingPluginConfigSchema` + helper `normalizeDisabledPlatforms()`.
3. `src/shared/channels.ts` — Add canonical `PLATFORM_TO_BOT_HANDLE` / `BOT_HANDLE_TO_PLATFORM` mapping & `getEnabledPlatforms(disabledPlatforms)` helper.
4. `src/host/services/config-store.ts` — Hydrate & persist `disabledPlatforms` (default `[]`), expose `getDisabledPlatformsSync()`, `getEnabledPlatformsSync()`, `isPlatformDisabledSync(platform)`.
5. `src/host/services/bot-visibility-reconciler.ts` *(new)* — Atomic `0600` parking/restoring between `~/.dsh/cache/bots/bots.json` and `.workbench/parked-bots.json` (zero destructive drops, preserves `id`/`sessionId`/`model`/`skills`/`connections`/`team`).
6. `src/host/services/channel-coordinator.ts` — Inject `isPlatformDisabled`; skip disabled platforms in disk hydration, startup live `whoami` probe, `listChannels()`, `getAllStatuses()`, `getAllSlotStatuses()`; reject disabled platform operations with `PLATFORM_DISABLED_ON_DEVICE`.
7. `src/host/services/specialist-blocker-watcher.ts` — Skip disabled platforms in `listMonitoredSlotDirs()`, `scanPlatformFilesOnce()`, and ticket scans; classify `PLATFORM_DISABLED_ON_DEVICE` as benign non-blocker; auto-resolve active alerts when a platform becomes disabled.
8. `src/host/services/node-cli-runner.ts` — Defense-in-depth `isPlatformDisabled` check before spawning any platform CLI process.
9. `src/host/services/diagnostics.ts` — Skip disabled platforms in health checks; resolve CLI existence check against first enabled platform when `liepin` is disabled.
10. `src/host/services/incident-reporter.ts` — Skip disabled platforms in baseline/poll/diagnostics snapshots.
11. `src/host/services/recruiting-mobile-bridge.ts` — Expose additive `disabledPlatforms` & `enabledPlatforms` on `GET /recruiting-mobile/health`.
12. `src/host/guard-policy.ts` — Add `evaluateDisabledPlatformGuard()` covering `recruit_channel_*`, `recruit_liepin_*`, `bot_send_message`, `bot_schedule`, and shell CLI invocations (`PLATFORM_DISABLED_ON_DEVICE`).
13. `src/host/tools.ts` — Guard `resolveToolAccount()` / `runForResolvedAccount()` and filter `recruit_channel_accounts` by enabled platforms.
14. `src/host/http-api.ts` — Expose `disabledPlatforms` / `enabledPlatforms` on `GET/PATCH /api/recruiting/preferences` and `GET /api/recruiting/channels` & `/accounts`; reject `/api/recruiting/channels/:platform/*` for disabled platforms (`403 PLATFORM_DISABLED_ON_DEVICE`).
15. `src/host/index.ts` & `src/host/dsh-plugin.ts` — Wire `BotVisibilityReconciler` at startup + `onConfigChange`, inject dynamic Device Platform Availability section into `buildRecruitingSystemPrompt` (with live refresh on config change), and wire `evaluateDisabledPlatformGuard()` into `ctx.tools.guard`.

### Client UI (`packages/dsh-plugin-recruiting/src/client/`)
16. `src/client/types.ts` — Update `RecruitingPreferencesView` (`disabledPlatforms`, `enabledPlatforms`, `autoOpenBotsOnStartup`) & `RecruitingChannelsResponse` types.
17. `src/client/lib/cold-start-bots-panel.ts` *(new)* — Pure, testable one-shot cold-start auto-open controller (`installColdStartAutoOpenBots`) handling `layout.panelInfo` observation, `autoOpenBotsOnStartup` preference gate, `@kadaliao/dsh-bots` readiness verification, and blank-panel rollback guard.
18. `src/client/lib/bots-panel-bridge.ts` — Hide disabled platform tiles, skip dot updates/overlay mounting, auto-exit overlay if active view is disabled.
19. `src/client/dsh-client-plugin.tsx` — Extend `DshLayoutServiceLike` with optional `panelInfo`, wire `installColdStartAutoOpenBots()` inside `ctx.inject(['layout'], ...)`, and filter standalone outer sidebar `leftEntries` & `LEGACY_REDIRECT_PLATFORM_LINKS` by enabled platforms.
20. `src/client/components/ChannelBrowserTab.tsx` — Filter tabs to enabled `descriptors`, avoid `'liepin'` default when disabled, render static disabled notice (0 `<webview>`, 0 auto-sync) if `singlePlatform` is disabled.
21. `src/client/components/ReviewWorkbench.tsx`, `RecruitingReviewTab.tsx`, `CalibrationDiffDrawer.tsx`, `JobPromptsModal.tsx` — Filter disabled platforms from platform strips/tabs/keyword inputs (preserving legacy stored keywords & historical candidate badges safely), avoid hardcoded `'liepin'` defaults.

### Provisioning & Ops Scripts (`scripts/`)
22. `scripts/setup-recruiting-bots.mjs` — Read `disabledPlatforms` from `.workbench/config.json`; update parked bots in `parked-bots.json` instead of calling `/__dsh_bots/save` for disabled platforms.
23. `scripts/bootstrap-hr-desktop.mjs` — Preserve existing `disabledPlatforms` & `autoOpenBotsOnStartup`, accept optional `--disabled-platforms`, and seed disabled specialists into `parked-bots.json` instead of `bots.json`.
24. `scripts/set-device-platforms.mjs` *(new)* — One-command idempotent CLI to hide/re-enable platforms & bots per device (`--disable`, `--enable`, `--enable-all`, `--status`, `--dry-run`).

---

## 6. Test Plan (Vitest + Golden Eval)

### Unit & Integration Tests (Vitest)
1. **Config & Normalization (`config-store.test.ts`)**: Default `disabledPlatforms === []`; persists `["liepin", "51job"]`; deduplicates & strips unknown values; sync getters update immediately on `updateConfig`.
2. **Bot Parking & Reversibility (`bot-visibility-reconciler.test.ts`)**:
   - Disabling `["liepin", "51job"]` moves `@liepin` & `@job51` to `parked-bots.json` (`0600`) and removes them from `bots.json` (`version += 1`), leaving `@zp`, `@boss`, `@zhilian`, `@beisen`, `@xs` intact.
   - Re-enabling (`[]`) restores exact original `id`, `sessionId`, `model`, `skills`, `connections`, `team`, `autoApprove` back into `bots.json` with zero loss.
   - Idempotent repeated runs do not churn `bots.json` `version` or lose parked records.
3. **Host Coordinator, Watcher, Diagnostics, Incident Reporter**:
   - `ChannelCoordinator`: 0 disk hydration and 0 startup `whoami` calls for disabled platforms; `listChannels()` / `getAllStatuses()` omit disabled platforms; `sync` returns `PLATFORM_DISABLED_ON_DEVICE`.
   - `SpecialistBlockerWatcher`: `platform-stop.json` and `account.lock` inside `liepin-operations/` & `51job-operations/` emit **0** blocker alerts; `PLATFORM_DISABLED_ON_DEVICE` tool denial emits **0** blocker alerts.
   - `diagnostics.ts` & `incident-reporter.ts`: `allPassed` unaffected by disabled platforms; 0 incident reports from disabled platform stop/lock files.
4. **Hard Guards & Dynamic System Prompt (`dsh-plugin.test.ts`, `guard-policy.test.ts`)**:
   - `recruit_channel_search({ platform: "liepin" })`, `recruit_liepin_whoami`, `bot_send_message({ to: "liepin" })`, `bot_send_message({ to: "@job51" })`, `bot_schedule` targeting disabled bots, and shell `recruit-51job.mjs` all return `PLATFORM_DISABLED_ON_DEVICE`.
   - `boss` / `zhilian` / `beisen` remain 100% unaffected; default `disabledPlatforms: []` allows all 4 platforms unchanged.
   - `buildRecruitingSystemPrompt` includes the dynamic Device Platform Availability section ONLY when `disabledPlatforms.length > 0`, and hot-updates via `onConfigChange`.
5. **Client UI (`bots-panel-bridge.test.ts`, `cold-start-bots-panel.test.ts`, `channel-browser-tab.test.tsx`, `review-workbench.test.tsx`)**:
   - `liepin` & `51job` tiles hidden when disabled, restored when re-enabled; `ChannelBrowserTab` mounts 0 `<webview>` for disabled `singlePlatform`; filter chips & `JobPromptsModal` hide disabled platforms.
   - `cold-start-bots-panel.test.ts`:
     - Calls `layout.selectPanel('bots')` **exactly once** when `activePanelId === null`, `autoOpenBotsOnStartup !== false`, and `@kadaliao/dsh-bots` becomes ready after a delayed startup tick.
     - Does NOT re-select `'bots'` after the user subsequently navigates back to `activePanelId === null` or another panel.
     - Immediately disarms and calls `selectPanel` **0 times** when initial `activePanelId !== null`, when user switches panel mid-boot, when `autoOpenBotsOnStartup === false`, when `layout.selectPanel` is unavailable, or when `/__dsh_bots/state` returns `404`.
     - Rolls back via `layout.selectPanel(null)` if `[data-dsh-bots-panel]` never mounts after post-select timeout.
6. **Scripts (`setup-recruiting-bots` / `bootstrap-hr-desktop` / `set-device-platforms`)**:
   - Re-running `setup-recruiting-bots.mjs` with `disabledPlatforms: ["liepin", "51job"]` keeps `@liepin` & `@job51` absent from `bots.json` while updating their parked presets.

### Golden Eval Suite (`packages/dsh-plugin-recruiting/eval/item-294-eval-suite.ts`)
- End-to-end mocked harness verifying:
  - Default device (`[]`): all 4 platforms + 6 bots active (regression check for 朱鹏本机 / 传感 / 引力波).
  - Restricted device (`["liepin", "51job"]`): `@liepin`/`@job51` parked out of `bots.json`, 0 startup probes, 0 blocker noise even with synthetic `liepin-operations/platform-stop.json`, `PLATFORM_DISABLED_ON_DEVICE` on tool & `bot_send_message` delegation, `@zp` system prompt clearly states only BOSS & 智联 are open.
  - Re-enable transition (`["liepin", "51job"]` → `[]`): 100% lossless restoration of parked bots & platform availability.

---

## 7. Rollout Plan (Gate 3 — After Gate 1/2 Approval & Phase 2 Merge)

1. **Build & Verify Locally**: `npm run build`, full Vitest suite, Item #294 Golden Eval, confirm `git diff patches/` is empty (0 bytes).
2. **Canary on 1 Online Target Mac** (`hr-zongying-relay` / `22103`):
   - Hot-mount updated `@ciqtek/dsh-plugin-recruiting` via `scripts/mount-plugin-into-dsh.sh`.
   - Apply `node scripts/set-device-platforms.mjs --disable liepin,51job` (writes `disabledPlatforms: ["liepin", "51job"]` to `.workbench/config.json` and parks `@liepin`/`@job51`).
   - Restart DSH Desktop (or wait for live reconciliation) and verify read-only: `bots.json` has 5 bots (`zp`, `zhilian`, `boss`, `beisen`, `xs`), `parked-bots.json` has 2 bots (`liepin`, `job51`), `GET /api/recruiting/channels` returns only `boss` & `zhilian`, `GET /api/recruiting/health` passes with zero Liepin/51job warnings.
3. **Rollout to Remaining Online Target Macs**:
   - `hr-wei-relay` (`22104`) & `hr-chenjin-relay` (`22105`).
4. **Deferred Online Catch-Up**:
   - `hr-weixiaolan-relay` (`22106`) once back online.
5. **Non-Target Regression Guarantee**:
   - 朱鹏本机 (`hr-zhupeng-mac`), 传感 Neo (`hr-chuangan-neo` / `22102`), and ALL Gravity Wave (`引力波`) machines keep `disabledPlatforms: []` — hot-mounting the same plugin build leaves all 4 platforms & all 6 bots 100% visible and active.
