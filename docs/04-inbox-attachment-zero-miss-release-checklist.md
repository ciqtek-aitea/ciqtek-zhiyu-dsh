# Item #404 上线发布与 6/6 HR Mac 纯热挂载清单（Gate 3 Runbook）

> **关联文档**：
> - [docs/01-inbox-attachment-zero-miss-investigation-and-prd.md](docs/01-inbox-attachment-zero-miss-investigation-and-prd.md)
> - [docs/02-inbox-attachment-zero-miss-tech-spec.md](docs/02-inbox-attachment-zero-miss-tech-spec.md)
> - [docs/03-inbox-attachment-zero-miss-verification.md](docs/03-inbox-attachment-zero-miss-verification.md)
>
> **发布边界声明**：
> - 本次为**纯 Host/Plugin + 4 平台 CLI + Bot 预设/技能包升级**；
> - **零移动端发布（`apps/mobile/` 0 bytes diff）**、**零中继网关改动（`services/relay-gateway/` 0 bytes diff）**、**零 DSH 补丁与 `package.json` 改动**；
> - **无需重建 DMG**（现有 6 台 CIQTEK HR Mac 走直连局域网纯热挂载；仅未来新装机才需按常规流程出包）。

---

## 1. 上线前置核对（Gate 3 签核前必查）

- [ ] **Owner 明确批准 Gate 3 推送与灰度发布**（禁止未经批准擅自 `git push` 或改动任何在线 HR Mac）。
- [ ] **双仓全部门禁 100% 绿灯**（Node `v24.14.1`）：
  - Track 1 (`recruiting-skills` `30a0229ab577`)：`1491/1491 npm test` · `33/33 contract` · `13/13 browser` · `2/2 liepin-browser` · `643 check` · `packages/51job` `0 bytes` diff。
  - Track 2 (`ciqtek-zhiyu-dsh`)：`npm run build` 0 errors · `npm run lint` 0 warnings · Vitest `108/108` (`687/687`) + `cli-timeout-termination` `9/9` · Golden Eval `116/116`（`E-404-01..10` `10/10`） · `beisen-offer` `7/7` · `security-audit.sh` `0 findings`。
- [ ] **零触碰守卫**：`patches/`、`services/relay-gateway/`、`apps/mobile/`、`package.json`、`packages/dsh-plugin-recruiting/src/host/guard-policy.ts` 均为 `0 bytes` diff；`@xs` 工具禁用清单严格 `59/59`。

---

## 2. Step A — Track 1 (`recruiting-skills`) 推送与引力波在线 CLI 升级

1. **合并并推送 Track 1 到 `recruiting-skills` 远端主分支**（`cli-dev` / 既定发布分支，由 Owner 批准后执行）：
   - 确认远端 HEAD 包含 commit `30a0229ab577ffe12dbc1966fad07ecb2dd2b33d`（或快进合并后的等价 SHA）。
2. **引力波纯 CLI 环境升级（仅更新 CLI 运行时，不触碰业务工作区与账号态）**：
   - 在线节点执行既有更新器 `zhiyu-update-cli.mjs`（或标准 `git pull --ff-only`）升级至新 SHA；
   - 运行 4 平台 `--help` 与零网络只读冒烟确认 `cli-bundle-manifest.json` 的 `commitSha` 与 `lockHash` 对齐；
   - 核对引力波侧无需修改任何 `51job` 配置（`packages/51job` 0 改动）。

---

## 3. Step B — Track 2 (`ciqtek-zhiyu-dsh`) 双仓推送（零移动端发布）

1. **确认离线 Vendor 包基于远端已推 Track 1 SHA 重建**：
   ```sh
   node scripts/bundle-recruiting-cli.mjs --source <recruiting-skills-path> --node <node24-bin>
   ```
   核对 `packages/dsh-plugin-recruiting/vendor/recruiting-skills/cli-bundle-manifest.json` 中 `commitSha` 与 `lockHash` 准确无误，且 `dist/` 已使用 Node `v24.14.1` 重新编译。
2. **合并入 `main` 并执行双远端推送（`origin` + `team`）**：
   - 确认 `git diff --stat main` 零触碰 `apps/mobile/`、`services/relay-gateway/`、`patches/`、`package.json`、`guard-policy.ts`；
   - 推送 `origin main` 与 `team main`（跳过全部移动端构建与发布步骤）。

---

## 4. Step C — 6/6 CIQTEK HR Mac 直连局域网顺序纯热挂载（含 `0700` 备份与秒级回滚）

> **发布节奏**：严格串行灰度，**单机冒烟通过后再推下一台**，严禁 6 台并发重启。
> **顺序**：`1. Owner 本机（hr-zhupeng-mac，金丝雀）` → `2. 传感 Neo（hr-chuangan-neo）` → `3–6. 其余 4 台 HR Mac`。

### 4.1 单机前置安全检查（每台必做）
1. **检查活跃写操作**：执行 `pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs'`，若正在执行定时轮，**等待当前轮自然结束再切换**（严禁强杀正在写操作的 CLI 进程，避免产生 `account.lock`）。
2. **检查 DSH 版本与 `0700` 回滚快照**：
   ```sh
   TS=$(date +%Y%m%d-%H%M%S)
   BACKUP_DIR="$HOME/.local/share/zhiyu-workbench/.workbench/backups/item404-pre-$TS"
   mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
   cp -a "$HOME/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/dist" "$BACKUP_DIR/dist"
   cp -a "$HOME/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/vendor" "$BACKUP_DIR/vendor"
   [ -d "$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime" ] && \
     cp -a "$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime" "$BACKUP_DIR/cli-runtime"
   [ -f "$HOME/.dsh/storages/schedule.json" ] && \
     cp -p "$HOME/.dsh/storages/schedule.json" "$BACKUP_DIR/schedule.json" && chmod 600 "$BACKUP_DIR/schedule.json"
   ```

### 4.2 单机纯热挂载产物同步（`dist/` + `vendor` + `cli-runtime` + Bot 预设/技能包）
1. **同步编译产物与内嵌 CLI（直连局域网 `rsync` / `tar`）**：
   - `packages/dsh-plugin-recruiting/dist/` → 目标机 `~/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/dist/`
   - `packages/dsh-plugin-recruiting/vendor/` → 目标机 `~/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/vendor/`
   - 同步刷新运行态 CLI 目录 `~/.local/share/zhiyu-workbench/.workbench/cli-runtime/`（或重启 DSH 触发插件自动按 `commitSha + lockHash` 对齐刷新）。
2. **同步更新预设技能手册与 Bot 系统提示词**（不覆盖 HR 自定义账号绑定、不改动 `@xs` 隔离、不覆盖传感红线）：
   - 同步 5 份 `presets/skills/{zhilian,boss,liepin,51job}-cli-manual/SKILL.md` 与 `presets/skills/zp-dispatch-playbook/SKILL.md`；
   - 按既有无损同步机制刷新 `bots-team.json` 通用规则（保留既有 `accountId` / 专属 Bot 绑定与 `@xs 59/59 tools.deny`）。
3. **可选安全迁移 `schedule.json`（先预览、后落盘，自动跳过 `ended` 与非招聘任务）**：
   ```sh
   # 1) 必先只读预览（0 磁盘写入，核对仅命中 active/paused 招聘寻源任务且传感红线无损）
   node scripts/migrate-recruiting-schedules.mjs --dry-run --schedule-file "$HOME/.dsh/storages/schedule.json" --json

   # 2) 人工确认预览无误后再执行（自带 0600 时间戳备份 + 原子落盘 + 幂等标记）
   node scripts/migrate-recruiting-schedules.mjs --apply --schedule-file "$HOME/.dsh/storages/schedule.json" --json
   ```
   > 若目标 HR 暂不启用 prompt 注入，**可跳过此步**——引擎层 `INBOX_RECONCILE_REQUIRED_FIRST` 定时回合软门禁与统一 `recruit_channel_inbox(mode="reconcile")` 默认模式已独立兜底生效。

### 4.3 重启 DSH 与单机灰度验收（每台必过 5 项）
1. 优雅重启目标机 DSH 桌面端（无活跃 `recruit-*` 进程时执行）。
2. **验收 1（零异常启动 + 59/59 工具）**：确认插件加载无报错、`@xs` `tools.deny` 保持 `59/59`、无新增误报弹窗。
3. **验收 2（智联只读对账）**：触发 1 次 `recruit_channel_inbox({ platform: "zhilian", mode: "reconcile" })`，确认 1–2 次请求内返回 `unreadState: "verified"`、待收附件置顶、无误拦 `NO_CONVERSATION_WITH_CANDIDATE`。
4. **验收 3（BOSS 只读对账）**：触发 1 次 `recruit_channel_inbox({ platform: "boss", mode: "reconcile" })`，确认优先展示 `recruiterInitiated`（50+30 公平配额），若走降级回退则透出 `unreadTotal: null` + `unreadState: "unverified_fallback"`，绝不谎报 `0 未读`。
5. **验收 4（多账号 & 定时回合首轮观察）**：在含副号机器（如传感 Neo）确认 `InboxReconcileStore`（`0600`、`~/.local/share/zhiyu-workbench/.workbench/inbox-reconcile-state.json`）按 `${platform}:${accountId}:${uid}` 严格隔离且零 PII；观察下一轮自动定时任务先清收件与附件再推进新寻源，且触发 `130/150` 或 `32/40` 预留水位时优雅收尾零风控告警。

---

## 5. 秒级回滚预案（任意单机出现异常即刻执行）

若灰度过程中出现任何异常，**立即中止后续机器推包**，在异常机器按以下 3 步秒级回滚（保留全部业务台账与校准台简历，零数据损失）：

```sh
# 1. 确认无活跃写操作 CLI 后停止 DSH
pgrep -af 'recruit-(boss|zhilian|liepin|51job)\.mjs'

# 2. 从 0700 备份恢复 dist / vendor / cli-runtime / schedule.json
rm -rf "$HOME/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/dist" \
       "$HOME/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/vendor"
cp -a "$BACKUP_DIR/dist" "$HOME/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/dist"
cp -a "$BACKUP_DIR/vendor" "$HOME/.dsh/plugins/@ciqtek/dsh-plugin-recruiting/vendor"
[ -d "$BACKUP_DIR/cli-runtime" ] && \
  rm -rf "$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime" && \
  cp -a "$BACKUP_DIR/cli-runtime" "$HOME/.local/share/zhiyu-workbench/.workbench/cli-runtime"
[ -f "$BACKUP_DIR/schedule.json" ] && \
  cp -p "$BACKUP_DIR/schedule.json" "$HOME/.dsh/storages/schedule.json"

# 3. 重启 DSH；可选归档（非删除）新增的 inbox-reconcile-state.json 留作排障
[ -f "$HOME/.local/share/zhiyu-workbench/.workbench/inbox-reconcile-state.json" ] && \
  mv "$HOME/.local/share/zhiyu-workbench/.workbench/inbox-reconcile-state.json" "$BACKUP_DIR/inbox-reconcile-state.rollback.json"
```

---

## 6. 6/6 HR Mac 灰度追踪表（执行期填写）

| 序号 | 节点角色 | 备份目录已建 | 热挂载完成 | 定时迁移 (`--apply`/跳过) | 智联/BOSS 只读验收 | 首轮定时观察 | 状态 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| 1 | Owner 本机（金丝雀） | [ ] | [ ] | [ ] | [ ] | [ ] | 待 Gate 3 批准 |
| 2 | 传感 Neo（多账号校验） | [ ] | [ ] | [ ] | [ ] | [ ] | 待金丝雀通过 |
| 3 | HR Mac #3 | [ ] | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 4 | HR Mac #4 | [ ] | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 5 | HR Mac #5 | [ ] | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
| 6 | HR Mac #6 | [ ] | [ ] | [ ] | [ ] | [ ] | 待前序通过 |
