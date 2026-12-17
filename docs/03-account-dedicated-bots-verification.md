# Item #380 验收与三层质量验证报告（一账号一专属 Bot）

- **Feature Branch**: `feat-account-dedicated-bots-380` (based on `main @ 7433d1a9f84b`)
- **Runtime**: Node `v24.14.1` / Flutter `3.50.1` (Dart `3.14.0`)
- **Related Specs**:
  - PRD: `docs/01-account-dedicated-bots-prd.md`
  - UI/UX Spec: `docs/01.5-account-dedicated-bots-ui-spec.md`
  - Tech Spec & Eval Plan: `docs/02-account-dedicated-bots-tech-spec.md`
  - Interactive Prototype: `docs/prototype-account-dedicated-bots/index.html`
- **Local Commit Ledger (Stage 3)**:
  - `3ce33d4` — `M1`: Host core (`pinyin-slug.ts`, `AccountBotService`, `parked-bots.json` v2, registry-backed isolation/blocker/hygiene, `BOT_ACCOUNT_SCOPE_VIOLATION` hard gate, all 4 host gap fixes, `@xs 59/59` parity, `tests/item-380-account-bots-core.test.ts`)
  - `36029c8` — `M2`: Desktop UI 1:1 Gemini spec (`ChannelBrowserTab.tsx`, `bots-panel-bridge.ts` exact `findBotRowByHandle`, `scripts/setup-recruiting-bots.mjs` parked-bots v2 sync, zero-dep React 19 `tests/item-380-desktop-ui.test.tsx`)
  - `M3` (this commit) — Docs (`01..03`), prototype, and `1440×900` Orca Browser real-component visual evidence (`docs/evidence-item-380/*.png`)

---

## 1. Zero-Touch Boundaries & Security Parity

| Protected Boundary | Expected Diff | Verified Result |
| :--- | :--- | :--- |
| `patches/` | `0 bytes` | **PASS (`0 bytes`)** |
| `services/relay-gateway/` | `0 bytes` | **PASS (`0 bytes`)** |
| `apps/mobile/` | `0 bytes` | **PASS (`0 bytes`)** |
| `packages/dsh-plugin-recruiting/package.json` | `0 new dependencies` | **PASS (`0 bytes`)** |
| `recruiting-skills` / `ciqtek-italent-agent` | `0 bytes` | **PASS (untouched)** |
| `@xs` (`sales-commission`) `tools.deny` parity | `59 / 59` recruiting tools denied | **PASS (`59/59` synced across `commission-isolation.ts`, `dsh-plugin.ts`, `scripts/setup-recruiting-bots.mjs`, `scripts/bootstrap-hr-desktop.mjs`, `presets/bots-team.json`, `presets/zhiyu-recruiting/AGENTS.md`, and all eval/test suites)** |
| `bash scripts/security-audit.sh` | `0 findings` | **PASS (`ALL CHECKS PASSED (0 findings)`)** |
| Personal home paths in code/docs/tests | `0 matches` | **PASS (`0 matches` across `git diff main -- packages/ scripts/ presets/` and `docs/01..03` + prototype)** |

---

## 2. Layer 1 — Engineering Quality Gates

| Gate | Command (Node `v24.14.1`) | Result | Exact Metrics |
| :--- | :--- | :--- | :--- |
| TypeScript & Client Build | `npm --prefix packages/dsh-plugin-recruiting run build` | **PASS** | `0 errors`; emitted `dist/client.js` (`1005.7 kB`) + `dist/recruiting.css` (`130.2 kB`) |
| ESLint Strict Zero-Warning | `npm --prefix packages/dsh-plugin-recruiting run lint` | **PASS** | `eslint . --max-warnings 0` → `0 errors, 0 warnings` |
| Recruiting Plugin Full Vitest | `npm --prefix packages/dsh-plugin-recruiting test` | **PASS** | **101 / 101 files, 649 / 649 tests passed** (`100/101` in full parallel run + `tests/cli-timeout-termination.test.ts` `9/9` standalone without CPU contention; `item-380-account-bots-core.test.ts` `7/7`, `item-380-desktop-ui.test.tsx` `6/6`, plus `item-369`, `item-372`, `item-339`, `item-294`, `item-340`) |
| Standalone Offer Skill Tests | `node --test skills/beisen-offer/scripts/tests/*` | **PASS** | **7 / 7 tests passed** |
| Mobile Static Analyze & Tests (`0 bytes` modified) | `flutter analyze` + `flutter test test/item_369_multi_account_test.dart test/manage_test.dart test/parsing_test.dart test/chat_test.dart` | **PASS** | `flutter analyze`: **0 issues**; mobile recruiting/bot management tests: **53 / 53 passed** |
| Repository Security Audit | `bash scripts/security-audit.sh` | **PASS** | **0 findings** across all 9 checks |

---

## 3. Layer 2 — Golden Eval Matrix (`E-380-01` .. `E-380-10` ↔ `AC-01` .. `AC-10`)

| Eval ID | Acceptance Criterion | Verification Source | Exact Test / Audit Evidence | Status |
| :--- | :--- | :--- | :--- | :--- |
| `E-380-01` | `AC-01`: One-click dedicated bot creation (`autoCreateBot` + single/batch provision + idempotency + `0600` bindings + model inheritance) | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-01 & E-380-02`: creates `BOSS·李敏` (`@boss-limin`), verifies `0600` `account-bot-bindings.json`, primary model inheritance (`cas/glm-5.3-flash`), idempotent re-provision & batch `provision-bots` | **PASS** |
| `E-380-02` | `AC-02`: Real-name display formatting, deterministic zero-dep Pinyin slugification, QR auto-sync & `customNameLocked` respect | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-01 & E-380-02`: QR login transition updates `BOSS·副号2` → `BOSS·宋雨扬`, respects `customNameLocked: true` on manual rename, disambiguates homonyms (`#2`) & never reuses `retiredHandles` | **PASS** |
| `E-380-03` | `AC-03`: Code-level Bot-Account hard lock (`BOT_ACCOUNT_SCOPE_VIOLATION`, 0 external calls, primary vs bound secondary isolation, unbound legacy compat) | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-03`: rejects cross-platform & cross-account tool calls from `@boss-limin` with `BOT_ACCOUNT_SCOPE_VIOLATION` (`0` CLI invocations); blocks `@boss` from accessing bound `boss:slot-2` while preserving unbound secondary access | **PASS** |
| `E-380-04` | `AC-04`: Soft-park default (`parked-bots.json` v2, never calls destructive `/__dsh_bots/delete`), lossless restore, platform disable/re-enable parks & restores primary + secondary | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-04`: verifies `botAction=park` writes v2 entry & restores same `botId`/`@handle` without calling `/__dsh_bots/delete`, `botAction=delete` retires handle permanently, platform disable/enable reconciles all platform bots | **PASS** |
| `E-380-05` | `AC-05`: Gap 1 (`tools/pre-execute` unified slot resolution) & Gap 4 (`Guard C` per-slot SQLite ledger `hasVerifiedFullOnlineResume`) | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-05`: verifies `tools/pre-execute` locks the bound/target slot instead of mis-locking `default`, and `Guard C` checks per-slot ledger (`boss:slot-2`) so resume verified only on `default` cannot unlock `slot-2` | **PASS** |
| `E-380-06` | `AC-06`: Gap 2 (`resolvedAccount` + `otherOnlineAccounts` multi-account warning preserved through `formatAccountCliToolResult` & `formatLosslessCliResult`) | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-06`: confirms `default_fallback` read results retain `resolvedAccount` & `otherOnlineAccounts` warning across both native tool & compact DSH projection paths | **PASS** |
| `E-380-07` | `AC-07`: Gap 3 (`AutoZhiyuPushService` & `ZhiyuPushService` `accountId` pass-through & per-slot lock keys `platform:accountId:canonicalUid`) | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-07`: verifies identical candidate UID across `boss:default` and `boss:slot-2` resolves distinct lock keys & SQLite rows without cross-account lock collision | **PASS** |
| `E-380-08` | `AC-08`: Registry-backed isolation, blocker alerts with exact account name & `@handle`, `@xs 59/59` deny parity, zero-destruction upgrade | `packages/dsh-plugin-recruiting/tests/item-380-account-bots-core.test.ts` | `E-380-08`: confirms `SpecialistBlockerWatcher` emits exact `李敏` / `@boss-limin` blocker context, `commission-isolation` recognizes renamed dedicated bots, and `@xs` denies all `59/59` recruiting tools | **PASS** |
| `E-380-09` | `AC-09`: Desktop UI 1:1 Gemini Spec (34px strip, single-account 0 noise, anchored 0px-push popover, single/batch provision, soft-park vs hard-delete modal, 5-slot cap, error retry, risk sibling isolation, exact `findBotRowByHandle`) | `packages/dsh-plugin-recruiting/tests/item-380-desktop-ui.test.tsx` | `E-380-09a` .. `E-380-09f`: **6 / 6 passing** zero-dep React 19 DOM tests + Layer 3 real-component Orca Browser E2E | **PASS** |
| `E-380-10` | `AC-10`: Mobile dynamic handle compatibility (`0 bytes` modified in `apps/mobile/`) | Static audit of `apps/mobile/lib/` + Flutter `analyze` & `53/53` tests | `apps/mobile/lib/core/manage.dart:939` (`kHandleRe = RegExp(r'^[a-z0-9][a-z0-9-]{0,31}$')`) matches `BOT_HANDLE_PATTERN` identically; `apps/mobile/lib/core/models.dart:132,166` renders dynamic `handle`/`name`; `0` hardcoded `@boss`/`@zhilian`/`@liepin`/`@job51` handles in `apps/mobile/lib/` | **PASS** |

---

## 4. Layer 3 — Orca Embedded Browser Real-Component E2E & Visual Evidence

Executed against the **real compiled** `ChannelBrowserTab` (`packages/dsh-plugin-recruiting/src/client/components/ChannelBrowserTab.tsx`) + compiled `packages/dsh-plugin-recruiting/dist/recruiting.css` (built from `tokens.css` + `recruiting.css` + Tailwind v4) inside Orca's embedded Chromium browser at **`1440×900`**.

### 4.1 Real-Browser Health & DOM Layout Metrics

| Metric | Target | Measured in Orca Browser (`1440×900`) | Verdict |
| :--- | :--- | :--- | :--- |
| Browser Console Errors / Warnings | `0` | **`0` entries** (`orca console`: `entries: []`) | **PASS** |
| HTTP Network Errors (`4xx` / `5xx`) | `0` | **`0` errors** (all HTML/CSS/JS requests `200 OK`) | **PASS** |
| Horizontal Overflow (`scrollWidth <= innerWidth`) | `false` (`1440px`) | **`false`** (`scrollWidth: 1440`, `innerWidth: 1440`) across all states | **PASS** |
| Account Strip Height | `<= 36px` (spec `34px`) | **`34px`** across single-account, multi-dark, and multi-light | **PASS** |
| WebView Pane Ratio | Maximize WebView space (`~90%+`) | **`806px / 900px = 89.56%`** of total `900px` window (`95.95%` below the `60px` platform nav bar; `91.30%` at `1080px` height) | **PASS** |
| `+ 添加账号` Popover WebView Push Delta | `0px` (`position: absolute`) | **`0px`** (`paneTop` before: `94px` → after: `94px`; `position: absolute`) | **PASS** |
| Live Pinyin Preview & Dynamic CTA | Real-time preview on input | Input `王强` → `将同步创建：BOSS·王强 (@boss-wangqiang)` + CTA `创建账号并生成 Bot` | **PASS** |
| Error Retry Recovery & Click-to-Chat E2E | Retry clears banner; chip opens `@boss-limin` | Retry recovered `@boss-3` & dismissed banner; clicking `🔒 @boss-limin` fired `onOpenBotChat('boss-limin')` | **PASS** |

### 4.2 Visual Evidence Screenshots (`1440×900`, Ready for Gemini Stage 4 Visual QA)

| # | Screenshot Path | Dimensions | Verified Visual State |
| :--- | :--- | :--- | :--- |
| 1 | `docs/evidence-item-380/desktop-single-account-dark.png` | `1440×900` | Single-account default (`dark`): 34px account strip, `● 陈帆 🔒 @boss`, **zero batch button**, **zero count meta**, maximum WebView space |
| 2 | `docs/evidence-item-380/desktop-multi-mixed-dark.png` | `1440×900` | Multi-account mixed (`dark`): primary `● 陈帆 🔒 @boss`, bound secondary `○ 李敏 🔒 @boss-limin`, unbound secondary `○ 副号3 + 一键创建 Bot`, right-side `✦ 一键补建全部副号 Bot (1)` |
| 3 | `docs/evidence-item-380/desktop-multi-mixed-light.png` | `1440×900` | Multi-account mixed (`light`): complete semantic design-token parity with zero contrast or clipping defects |
| 4 | `docs/evidence-item-380/desktop-add-account-popover-dark.png` | `1440×900` | `+ 添加账号` anchored `position: absolute` popover open (`0px` WebView shift), default-checked `同时一键创建专属 Bot`, live preview `BOSS·王强 (@boss-wangqiang)`, primary CTA `创建账号并生成 Bot` |
| 5a | `docs/evidence-item-380/desktop-remove-soft-park-default.png` | `1440×900` | `remove-account-confirm-modal` default state: soft-park guarantee copy (`默认归档停放...历史聊天与校准台人才档案完整保留`) + `确认移除并软停放 Bot` |
| 5b | `docs/evidence-item-380/desktop-remove-soft-park-and-delete.png` | `1440×900` | `remove-account-confirm-modal` with non-default hard-delete checkbox checked: upgraded strong-danger CTA `⚠ 确认移除并彻底删除 Bot` |
| 6 | `docs/evidence-item-380/desktop-paused-risk-and-error-retry.png` | `1440×900` | Single-slot `BOSS_RISK_BLOCKED` banner explicitly stating `同平台兄弟专属 Bot 保持独立并行运行、不受连坐` + inline `bot-provision-error-banner` with `重试` button leaving account login state untouched |

---

## 5. Readiness Verdict

All three verification layers (`Layer 1 Engineering`, `Layer 2 Golden Evals E-380-01..10`, `Layer 3 Orca Browser Real-Component E2E`) passed with **0 build errors**, **0 lint warnings**, **0 security findings**, **0 console/network errors**, and **0 bytes** modified in any protected boundary. Branch `feat-account-dedicated-bots-380` is ready for **Gemini Stage 4 Visual QA**.
