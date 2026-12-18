# 销售提成专属持续工作区（Sales Commission Workspace）

本目录是 **销售提成专员**（`@commission` / `@xs`）的独立持久化文件工作区，与「AI 寻聘」工作区（`zhiyu-recruiting`）完全物理隔离，供 HR 长期持续开展月度销售提成核算、对账与异议复核。

## 推荐目录约定

- `exports/`：Horizon 合同与回款只读取数原始导出（按 `YYYY-MM/` 归档）
- `drafts/`：月度提成核算草稿、测算表与临时脚本输出
- `reports/`：中台上传前 `validate` 强校验 JSON、核算明细说明与异议复核报告
- `ledgers/`：历期实发（`payout-history` / `ledger`）快照与跨月台账对账记录

## 新 HR 首次上手 3 步指引

1. **首次必做**：进入 `@xs` →「连接」页，依次完成「销售提成中台」与「Horizon」登录，并点击一键拉取/更新 `sales-commission-ai-rules`（v1.3.0）技能包。
2. **传表方法**：发送 `.xlsx` / `.csv` 提成表须点击聊天输入框的**「文件引用按钮」或直接拖进输入框**（不要点图片按钮，顶部「资料」页签是 Bot 设置页不能传文件；旧版 `.xls` 请先另存为 `.xlsx`）。
3. **审批放行**：首次运行核算命令时如弹出终端命令确认框，点「允许」即可（高频使用可在 `@xs` →「资料 → 审批」开启自动批准工具调用）。

## 严格隔离与安全红线

1. **文件工作区物理隔离**：所有提成相关文件一律保留在本目录内，严禁读写 `zhiyu-recruiting` 招聘工作目录。
2. **禁止跨团队外泄薪酬数据**：严禁向招聘团队 Bot（`@zp` / `@liepin` / `@boss` / `@zhilian` / `@job51` / `@beisen`）或跨 Bot 共享的团队公共记忆写入任何合同金额、回款记录或个人提成明细。
3. **政策原件来源唯一**：严格依赖已安装并经 SHA-256 验签的 `sales-commission-ai-rules` 技能（由 `https://commission.ciqtek.com` 凭当前 HR 本人 Token 鉴权热拉取），不凭记忆猜政策；若提示需更新，请在「连接」标签页一键热更新。
4. **凭据仅存系统钥匙串**：中台 Token 与 Horizon OAuth 凭据统一保存在 macOS 系统钥匙串（`keyring`），严禁在本目录任何文件中写入明文 Token 或密码。
5. **写入前人工确认**：未经 HR 明确确认，绝不向 `https://commission.ciqtek.com` 正式提成批次执行 `submit` 覆盖提交。
