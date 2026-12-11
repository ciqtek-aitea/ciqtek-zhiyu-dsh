# Item #229 — Embedded Multi-Page Navigation & Controlled Popup Spec

## 1. Problem Statement & Root Cause
All 7 embedded browser views in `@ciqtek/dsh-plugin-recruiting` (猎聘 / BOSS直聘 / 智联招聘 / 前程无忧 / 北森 / 知遇 / 提成中台) mount Electron `<webview allowpopups="">` inside isolated persistent partitions (`persist:dsh-recruit-*` and `persist:dsh-commission`).

Before Item #229:
1. Main-process `DesktopBrowserGuests` (`apps/desktop/src/browser-guests.ts`) intercepted `guest.setWindowOpenHandler`, forwarded `http:`/`https:` GET requests over IPC (`dsh-desktop:browser-open-requested`), and returned `{ action: 'deny' }`.
2. None of the 4 plugin tab components (`ChannelBrowserTab`, `BeisenBrowserTab`, `ZhiyuPlatformTab`, `CommissionPlatformTab`) subscribed to `window.dshDesktop.browser.onOpenRequested(...)`, so every `<a target="_blank">`, Cmd/Middle-click, and `window.open(url)` was **silently dropped**.
3. `POST <form target="_blank">`, two-phase `window.open("", "_blank")` + `window.opener`, `blob:` new-tab previews, and `disposition === 'new-window'` popups were unconditionally denied in main process.
4. Platform toolbars lacked Back / Forward / Reload controls and did not call `webview.clearHistory()` after leaving the `about:blank#<lease>` bootstrap URL.

## 2. Two-Layer Architecture

### Layer 1 — Plugin Renderer (`packages/dsh-plugin-recruiting`, all 7 platforms)
- **`src/client/types.ts`**: Extends `DesktopBrowserBridge` with optional `onOpenRequested` (accepting `string` from upstream `preload-browser.ts` or `{ lease, url }`) and optional `setPartitionLocked?(partition, locked)`.
- **`src/client/components/MultiPageWebviewStack.tsx`**:
  - Manages a pinned primary `<webview>` plus up to **6** dynamic same-partition sub-tabs (each acquiring its own lease via `browserBridge.acquire(partition)`).
  - Subscribes to `onOpenRequested` on the primary tab AND every sub-tab (chained multi-hop opens supported).
  - **Zero-bloat conditional 28px sub-tab strip**: completely hidden (`0px` height) when only 1 tab is open; appears automatically once `>= 1` sub-tab opens, with live `page-title-updated` titles, URL dedupe/focus, LRU cap = 6 (releasing evicted lease), and `visibility: hidden` + `inert` keep-alive (never `display: none`).
  - Calls `webview.clearHistory()` once after the first non-`about:` navigation commits so Back never lands on `about:blank#<lease>`.
  - Exports compact `<WebviewNavControls />` (Back / Forward / Reload) placed inline beside existing Home in `ChannelBrowserTab`, `BeisenBrowserTab`, `ZhiyuPlatformTab`, and `CommissionPlatformTab` (`0px` added toolbar height).
  - **Commission download guard**: `CommissionPlatformTab` supplies `shouldOpenInPlace={isCommissionInPlaceDownloadUrl}` so `/api/` and export/download links load in-place on the active `https://commission.ciqtek.com/...` tab instead of a fresh `about:blank#<lease>` sub-tab, keeping main-process `isCommissionDownloadAllowed(pageUrl, itemUrl)` satisfied.

### Layer 2 — Electron Main-Process Patch (`patches/dsh-desktop-recruiting-bridge.patch`)
Updated files in upstream DSH Desktop (`da0d9842`):
- `apps/desktop/src/browser-guests.ts`
- `apps/desktop/src/ipc.ts`
- `apps/desktop/src/main.ts`
- `apps/desktop/src/preload-browser.ts`
- `packages/client/ui-sidebar-browser/src/types.ts`
- `apps/desktop/tests/browser-guests.spec.ts`

Key additions:
- `lockedPartitions: Set<string>` and `partitionPopups: Map<string, Set<BrowserWindow>>` with hard cap `MAX_PARTITION_POPUPS = 6`.
- IPC `dsh-desktop:browser-set-partition-locked` (`setPartitionLocked(partition, locked)`), validated against `isPersistentIsolatedPartition(partition)`.
- Recursive `installWindowOpenPolicy` + `did-create-window` hardening applied to both guest `<webview>`s and any child `BrowserWindow`s.
- Cleanup hooks in `clearPartition`, owner `releaseAll`, and `dispose()` (`app.on('will-quit')`).

## 3. Routing Truth Table

| Trigger | AI Locked? | Ephemeral Partition | Persistent Recruiting / Commission Partition |
| :--- | :---: | :--- | :--- |
| `<a target="_blank" href="https://...">` / Cmd-Click / GET `<form target="_blank">` | Yes | `deny` (no IPC) | `deny` (no IPC) |
| `<a target="_blank" href="https://...">` / Cmd-Click / GET `<form target="_blank">` | No | `browserOpenRequested` → `deny` | `browserOpenRequested` → **in-platform sub-tab** (same `persist:*` partition) |
| `window.open("https://...", "_blank")` (no features) | No | `browserOpenRequested` → `deny` | `browserOpenRequested` → **in-platform sub-tab** |
| Commission `/api/` or export/download GET link | No | N/A | `shouldOpenInPlace` → **loaded in active tab** (`isCommissionDownloadAllowed` passes) |
| `<form method="POST" target="_blank">` (`postBody !== undefined`) | No | `deny` | `allow` → **hardened same-partition child `BrowserWindow`** (cap 6) |
| `window.open("", "_blank")` / `about:blank` + `window.opener` | No | `deny` | `allow` → **hardened same-partition child `BrowserWindow`** (cap 6) |
| `blob:https://...` / `blob:http://...` (non-hostUrl, no user:pass) | No | `deny` | `allow` → **hardened same-partition child `BrowserWindow`** (cap 6) |
| `window.open(url, name, features)` (`disposition === 'new-window'`) | No | `deny` | `allow` → **hardened same-partition child `BrowserWindow`** (cap 6) |
| `file:`, `javascript:`, `data:`, `blob:file:`, `blob:<hostUrl>`, DSH `hostUrl`, `user:pass@` | Any | `deny` | `deny` |
| Any popup when `partitionPopups.get(partition).size >= 6` | Any | `deny` | `deny` |

## 4. Security & Mutex Invariants
1. **Hardened child `BrowserWindow` `webPreferences`**: exact same `session: session.fromPartition(partition)`, `nodeIntegration: false`, `nodeIntegrationInWorker: false`, `nodeIntegrationInSubFrames: false`, `contextIsolation: true`, `sandbox: true`, `webSecurity: true`, `allowRunningInsecureContent: false`, `webviewTag: false`, `plugins: false`, `navigateOnDragDrop: false`, `devTools: !app.isPackaged`, non-modal (`1180×780`), `autoHideMenuBar: true`.
2. **Recursive `did-create-window` hardening**: clean Chrome macOS UA (`cleanRecruitUserAgent`), `will-navigate` / `will-frame-navigate` / `will-redirect` restricted to `http(s)` / `about:blank` / safe `blob:http(s)`, nested `<webview>` & HTTP `login` blocked, and recursive `installWindowOpenPolicy` sharing the same partition cap & lock state.
3. **Human/AI Mutex Exclusivity**:
   - All in-platform sub-tabs sit inside the pane beneath the single `z-30` lock overlay; when locked, every sub-tab receives `pointerEvents: 'none'` + `inert`, nav/sub-tab controls disable, and `onOpenRequested` is ignored.
   - `MultiPageWebviewStack` calls `browserBridge?.setPartitionLocked?.(partition, true)` on lock (and `false` on unlock/unmount), which in main process denies all new-window attempts AND immediately closes all floating child `BrowserWindow`s for that partition.
4. **Session Snapshot & Partition Cleanup**:
   - `readSessionSnapshot`, auto-sync, and URL memory stay pinned to the primary tab lease (for Beisen, preferring primary or active `cloud.italent.cn` tab for read-only identity probe), avoiding N× duplicate syncs.
   - Unmounting a secondary account slot releases primary + all sub-tab leases before `clearPartition` runs, and main-process `clearPartition` closes any tracked popups before clearing storage.
   - `will-download` remains unconditionally blocked on recruiting/Beisen/Zhiyu partitions and strictly origin-scoped on `persist:dsh-commission`.

## 5. Backward Compatibility & Gate 3 DMG Rollout
- **Hot-update safety (before DMG upgrade)**: All new main-process IPC calls (`setPartitionLocked`) use optional chaining (`?.`), and `onOpenRequested` is already present in deployed `DeepSeek Harness.app`. Hot-mounting `@ciqtek/dsh-plugin-recruiting` on existing HR Macs immediately enables **Layer 1** (in-platform sub-tabs + Back/Forward/Reload + Commission export guard) with zero crashes.
- **Gate 3 DMG rebuild requirement**: To enable **Layer 2** (`window.opener`, `POST <form target="_blank">`, `blob:` new-tab previews, `new-window` popups, and main-process `setPartitionLocked` popup auto-close), rebuild and distribute the HR DMG at Gate 3:
  1. Apply `patches/dsh-desktop-recruiting-bridge.patch` onto upstream DSH (`bash scripts/apply-dsh-patch.sh`).
  2. Rebuild upstream `DeepSeek Harness.app` under Node `v24.14.1`.
  3. Package `知遇AI招聘-macOS-arm64.dmg` via `bash scripts/build-hr-dmg.sh` and upgrade HR Macs.
