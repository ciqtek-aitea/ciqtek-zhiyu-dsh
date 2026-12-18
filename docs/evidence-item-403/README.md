# Item #403 Visual & Runtime Proof

Captured in Orca embedded browser against the compiled `@ciqtek/dsh-plugin-recruiting` client bundle (`packages/dsh-plugin-recruiting/dist/client.js` + `dist/recruiting.css`) on Node `v24.14.1`:

1. [01-calibration-timeout-error-light.png](./01-calibration-timeout-error-light.png)
   - Initial `/api/recruiting/talent-pool` timeout/failure transitions out of `"正在加载招聘审阅台数据…"` into an actionable error recovery card (`加载招聘审阅台数据失败`) with one-click `重新加载数据` and `查看系统诊断` buttons instead of hanging indefinitely or misreporting an empty workspace.
2. [02-calibration-retry-recovered-light.png](./02-calibration-retry-recovered-light.png)
   - Clicking `重新加载数据` immediately retries `/api/recruiting/talent-pool` and renders the full Editorial Reading Desk with candidate cards and paper resume preview.
3. [03-calibration-refresh-error-banner-dark.png](./03-calibration-refresh-error-banner-dark.png)
   - Dark theme with candidates already loaded: when a subsequent refresh times out or fails, existing candidate cards remain intact while a non-blocking inline alert banner (`刷新审阅台数据失败`) offers one-click retry.
4. [04-commission-tab-status-timeout-light.png](./04-commission-tab-status-timeout-light.png)
   - `CommissionPlatformTab` mounts its isolated `persist:dsh-commission` container without blocking on `/api/recruiting/commission/status`; when status check times out, the header badge cleanly exposes clickable `凭据检测异常 · 点刷新` recovery.
