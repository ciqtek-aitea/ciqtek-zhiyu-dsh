# Stage 5 Release Checklist：一账号一专属 Bot（Item #380）

- **Target Feature**: Item #380 — 一账号一专属 Bot：多账号一键创建、账号实名命名与代码级硬隔离
- **Source Branch**: `feat-account-dedicated-bots-380` (based on `main @ 7433d1a9f84b`)
- **Stage 4 Visual QA Verdict**: `PASS_WITH_MINOR` (`docs/03.5-account-dedicated-bots-visual-qa.md`) — 0 P0 blockers; P1-1 (`#dc2626` high-contrast solid danger CTA) & P2-1..P2-4 polish completed pre-Gate-3
- **Verification Report**: `docs/03-account-dedicated-bots-verification.md`

---

## 1. Release Scope & Zero-Touch Boundaries

| Dimension | Release Contract |
| :--- | :--- |
| **Git Integration** | Fast-forward merge `feat-account-dedicated-bots-380` → `main`, then dual-push `origin/main` + `team/main` (strictly **NO `--force`**) |
| **Zero-Touch Repo Paths** | `patches/` (**0 bytes**), `services/relay-gateway/` (**0 bytes**), `apps/mobile/` (**0 bytes**), `packages/dsh-plugin-recruiting/package.json` (**0 new dependencies**), `recruiting-skills` (**0 bytes**), `ciqtek-italent-agent` (**0 bytes**) |
| **Mobile App Release** | **NOT required** (`v1.2.10+17` already live on fleet; verified 100% compatible with dynamic handles `/^[a-z0-9][a-z0-9-]{0,31}$/` via `flutter analyze` 0 issues + `53/53` mobile tests) |
| **Gravity Wave (`yinlibo-*`) Macs** | **0 hosts touched** (strictly isolated outside CIQTEK HR rollout scope) |
| **Zero-Destruction Upgrade** | Existing primary bots (`@boss`, `@zhilian`, `@liepin`, `@job51`) preserve their handles, `sessionId`, `model`, and chat histories; existing secondary slots are NOT auto-mutated on startup without explicit HR/API action |

---

## 2. Fleet Rollout Plan (6/6 CIQTEK HR Macs — Direct Company LAN Sequential Pure Hot-Mount)

> **Transport & Hygiene Hard Rules**:
> - Strictly **direct Company LAN SSH** sequential pure hot-mount per host (**ZERO `zhiyu-jump`** relay hops, **ZERO `/tmp` staging**).
> - Never touch `cordis.patch.yml` with PyYAML or mutate Electron ASAR / `patches/`.
> - Relaunch DSH cleanly using each host's `DARWIN_USER_TEMP_DIR` launch hygiene.

### 2.1 Target Fleet Inventory (6/6 CIQTEK HR Macs)

| # | Host Alias / Operator | Direct LAN Address | Notes & Host-Specific Redlines |
| :---: | :--- | :--- | :--- |
| 1 | Local Owner Mac (Canary / Gray Host) | Local workstation | Always upgraded & verified first in Option 1 & Option 2 |
| 2 | 陈锦 Neo | `172.16.198.214` | Preserve Group A/B `disabledPlatforms`, CAS project key, existing mobile pairing |
| 3 | 传感 Neo | `172.16.196.226` | **Chuangan Redlines**: strictly preserve `schedule.json`, `liepin-ledger.sqlite`, `platform-stop.json`, and `disabledPlatforms` |
| 4 | 韦笑兰 Neo-2 | `172.16.197.208` | Preserve Group A/B `disabledPlatforms`, CAS project key, existing mobile pairing |
| 5 | 宗莹 Neo | `172.16.197.111` | Preserve Group A/B `disabledPlatforms`, CAS project key, existing mobile pairing |
| 6 | 蔡梦晴·供应链 Neo | `172.16.196.74` | Preserve Group A/B `disabledPlatforms`, CAS project key, existing mobile pairing |

### 2.2 Rollout Options (For Gate 3 Owner Selection)

- **Option 1 — Gray Launch (Canary First)**:
  1. Fast-forward merge `feat-account-dedicated-bots-380` → `main` and dual-push `origin/main` + `team/main`.
  2. Perform pure hot-mount on **Local Owner Mac (1/6)** only and verify all post-deploy health checks so Owner can try out one-click dedicated bot creation, QR real-name sync, click-to-chat, and soft-park live before expanding to the remaining 5 Macs.
- **Option 2 — Full Sequential Rollout (6/6 CIQTEK HR Macs)**:
  1. Fast-forward merge `feat-account-dedicated-bots-380` → `main` and dual-push `origin/main` + `team/main`.
  2. Perform sequential direct-LAN pure hot-mount across all **6/6 CIQTEK HR Macs** (Local Owner Mac → `172.16.198.214` → `172.16.196.226` → `172.16.197.208` → `172.16.197.111` → `172.16.196.74`), completing full read-only verification on each host before advancing to the next.

### 2.3 Per-Host Pure Hot-Mount Runbook & Strict Preservation Redlines

1. **Private Pre-Deploy Backup (`0700`)**:
   - Create `BACKUP_DIR="$HOME/.dsh/backups/pre-item380-20261217"` with `umask 077 && mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"`.
   - Snapshot current installed plugin `dist/` + `presets/` + `<dshHome>/cache/bots/bots.json` + `<dshHome>/cache/bots/parked-bots.json` (if present) into `$BACKUP_DIR` (NEVER under `/tmp`).
2. **Hot-Mount Built Recruiting Plugin (`dist/`)**:
   - Sync freshly built `packages/dsh-plugin-recruiting/dist/` (Node `v24.14.1` build) atomically into the host's installed `@ciqtek/dsh-plugin-recruiting/dist/` directory.
   - Do **NOT** modify `cordis.patch.yml`, Electron `patches/`, `relay-gateway`, or `apps/mobile/`.
3. **Sync `@xs 59/59` Deny Parity & `@zp` Multi-Account Playbook (Zero Model/Session Reset)**:
   - Run `node scripts/setup-recruiting-bots.mjs` (verified in source lines 417, 459-460, 497, 552, 584 to strictly preserve every existing bot's `model`, `sessionId`, `connections`, custom `team`, and user `skills` while upgrading `@xs` `tools.deny` to `59/59` and refreshing `@zp` prompt + `parked-bots.json` v2).
   - **Explicit Per-Host Model Routing Verification**:
     - `@zp` MUST remain on `cas/glm-5.3`
     - All other specialist bots (`@boss`, `@zhilian`, `@liepin`, `@job51`, `@beisen`, `@xs`, and any newly created dedicated bots) MUST remain on `cas/glm-5.3-flash`
     - Each host's **CAS project API key**, `disabledPlatforms` (Group A/B), mobile pairings, and Chuangan's `schedule.json` / `liepin-ledger.sqlite` / `platform-stop.json` MUST remain untouched.
4. **Clean DSH Desktop Relaunch**:
   - Gracefully restart DSH Desktop preserving `DARWIN_USER_TEMP_DIR` so the updated plugin `dist/index.js` + `dist/client.js` + `dist/recruiting.css` load cleanly without stale module caches.

---

## 3. Post-Deploy Read-Only Health Checks (Run Per Host)

Every upgraded host MUST pass ALL 7 read-only checks before marking complete:

| # | Check Item | Expected Result |
| :---: | :--- | :--- |
| 1 | `dist/` SHA-256 Parity | `dist/index.js`, `dist/client.js`, `dist/recruiting.css` SHA-256 match local release build byte-for-byte |
| 2 | DSH Core Loopback Auth Gate | `http://127.0.0.1:7878` responds `401` (`dsh_7878=401`, alive & auth-protected) |
| 3 | Recruiting Bridge Auth Gate | Bridge endpoint responds `401` (`bridge=401`, alive & auth-protected) |
| 4 | Mobile Relay Agent Health | `relay-agent` process alive & existing mobile pairing intact |
| 5 | `@xs` Tool Isolation Parity | `bots.json` `@xs` (`sales-commission`) `tools.deny` contains all **59 / 59** recruiting tools including `recruit_account_bot_provision` |
| 6 | Multi-Account Dedicated Bot API | Authenticated `GET /api/recruiting/channels/accounts` returns `200 OK` with `bot` summary field (`botId`, `handle`, `name`, `status`, `scopeMode`) on every slot |
| 7 | Active Model & Session Preservation | `@zp` active model = `cas/glm-5.3`, specialist bots = `cas/glm-5.3-flash`, existing `sessionId` values unchanged, Chuangan redline files (`schedule.json`, `liepin-ledger.sqlite`, `platform-stop.json`) intact |

---

## 4. Instant Rollback Procedure (Zero Data Loss)

If any host exhibits unexpected behavior after hot-mount, restore immediately from the host's `0700` backup (`$HOME/.dsh/backups/pre-item380-20261217`):

```sh
BACKUP_DIR="$HOME/.dsh/backups/pre-item380-20261217"
PLUGIN_DIR="<host-installed-plugin-dir>/packages/dsh-plugin-recruiting"
DSH_BOTS_DIR="<dshHome>/cache/bots"

# 1. Restore previous plugin dist/ atomically
rm -rf "${PLUGIN_DIR}/dist.rollback_tmp" \
  && cp -R "${BACKUP_DIR}/dist" "${PLUGIN_DIR}/dist.rollback_tmp" \
  && mv "${PLUGIN_DIR}/dist" "${PLUGIN_DIR}/dist.failed_item380" \
  && mv "${PLUGIN_DIR}/dist.rollback_tmp" "${PLUGIN_DIR}/dist" \
  && rm -rf "${PLUGIN_DIR}/dist.failed_item380"

# 2. Restore bots.json (and parked-bots.json if backed up) preserving 0600 permissions
install -m 600 "${BACKUP_DIR}/bots.json" "${DSH_BOTS_DIR}/bots.json"
[ -f "${BACKUP_DIR}/parked-bots.json" ] && install -m 600 "${BACKUP_DIR}/parked-bots.json" "${DSH_BOTS_DIR}/parked-bots.json"

# 3. Relaunch DSH Desktop cleanly (with DARWIN_USER_TEMP_DIR) and re-verify dsh_7878=401 & bridge=401
```

> Note: Existing `account-bot-bindings.json`, candidate SQLite ledgers, and calibration records are append-only/non-destructive and remain completely intact across rollback.
