/**
 * Multi-tenant isolation helpers for `@ciqtek/dsh-plugin-recruiting`.
 *
 * Default policy:
 * - `zhiyuOrigin` host === `zhiyu.ciqtek.com` (or unset default): CIQTEK internal tenant
 *   (`enableCommission = true`, `enableBeisen = true`, 100% backward compatible).
 * - Any other `zhiyuOrigin` host (e.g. `https://zhiyu.gamstek.com`): external tenant
 *   (`enableCommission = false`, `enableBeisen = false`, neutral brand name `"知遇 AI 招聘"`).
 */

export const DEFAULT_CIQTEK_ZHIYU_ORIGIN = 'https://zhiyu.ciqtek.com'
export const DEFAULT_EXTERNAL_TENANT_BRAND_NAME = '知遇 AI 招聘'

export function normalizeZhiyuOriginUrl(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (!trimmed) return DEFAULT_CIQTEK_ZHIYU_ORIGIN
  try {
    const parsed = new URL(trimmed)
    return parsed.origin
  } catch {
    return trimmed
  }
}

export function isCiqtekZhiyuOrigin(origin?: string | null): boolean {
  const trimmed = typeof origin === 'string' ? origin.trim() : ''
  if (!trimmed) return true
  try {
    return new URL(trimmed).hostname.toLowerCase() === 'zhiyu.ciqtek.com'
  } catch {
    return trimmed.toLowerCase().includes('zhiyu.ciqtek.com')
  }
}

export function isExternalTenantOrigin(origin?: string | null): boolean {
  return !isCiqtekZhiyuOrigin(origin)
}

export function resolveEnableCommission(
  zhiyuOrigin?: string | null,
  explicit?: boolean | null
): boolean {
  if (typeof explicit === 'boolean') return explicit
  return isCiqtekZhiyuOrigin(zhiyuOrigin)
}

export function resolveEnableBeisen(
  zhiyuOrigin?: string | null,
  explicit?: boolean | null
): boolean {
  if (typeof explicit === 'boolean') return explicit
  return isCiqtekZhiyuOrigin(zhiyuOrigin)
}

export function resolveTenantBrandName(
  zhiyuOrigin?: string | null,
  explicit?: string | null
): string {
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim()
  }
  return isCiqtekZhiyuOrigin(zhiyuOrigin)
    ? DEFAULT_EXTERNAL_TENANT_BRAND_NAME
    : DEFAULT_EXTERNAL_TENANT_BRAND_NAME
}

export interface NeutralizeExternalTenantOptions {
  readonly brandName?: string
  readonly enableCommission?: boolean
  readonly enableBeisen?: boolean
}

/**
 * Deterministically strips CIQTEK-only branding, employee names, office locations,
 * and disabled feature tokens (`@xs`, `@beisen`, `commission.ciqtek.com`, etc.)
 * from Bot personas, skills, AGENTS.md, and system prompts for external tenants.
 */
export function neutralizeExternalTenantText(
  rawText: string,
  options: NeutralizeExternalTenantOptions = {}
): string {
  const brand =
    typeof options.brandName === 'string' && options.brandName.trim()
      ? options.brandName.trim()
      : DEFAULT_EXTERNAL_TENANT_BRAND_NAME
  const enableCommission = options.enableCommission === true
  const enableBeisen = options.enableBeisen === true

  let text = String(rawText ?? '')

  // 1. Replace CIQTEK company / package / location / internal reviewer examples
  text = text
    .replace(/国仪量子（CIQTEK）/g, brand)
    .replace(/国仪量子\(CIQTEK\)/g, brand)
    .replace(/国仪量子/g, brand)
    .replace(/合肥市高新区量子科仪谷[^）)"'」\n]*/g, '公司面试地点')
    .replace(/P001\s*量子科仪谷/g, '公司面试地点')
    .replace(/量子科仪谷/g, '公司面试地点')
    .replace(/宋效明/g, '用人部门面试官')
    .replace(/国仪北森/g, '企业北森')
    .replace(/国仪当前/g, '当前租户')
    .replace(/国仪默认/g, '默认')
    .replace(/国仪租户/g, '当前租户')
    .replace(/国仪/g, brand)
    .replace(/`@ciqtek\/dsh-plugin-recruiting`/gi, `${brand}插件`)
    .replace(/@ciqtek\/dsh-plugin-recruiting/gi, `${brand}插件`)

  // 2. Strip CIQTEK internal domains / IPs / commission workspace tokens / CIQTEK-only freeze wording
  text = text
    .replace(/https?:\/\/commission\.ciqtek\.com[^\s)`"']*/gi, '')
    .replace(/https?:\/\/horizon\.ciqtek\.com[^\s)`"']*/gi, '')
    .replace(/https?:\/\/cas\.ciqtek\.com[^\s)`"']*/gi, '')
    .replace(/https?:\/\/zhiyu\.ciqtek\.com/gi, '知遇平台')
    .replace(/commission\.ciqtek\.com/gi, '')
    .replace(/horizon\.ciqtek\.com/gi, '')
    .replace(/cas\.ciqtek\.com/gi, '')
    .replace(/zhiyu\.ciqtek\.com/gi, '知遇平台')
    .replace(/121\.40\.171\.92(?::\d+)?/g, '')
    .replace(/cas\/glm-5\.3(?:-flash)?/gi, '')
    .replace(/~\/\.local\/share\/zhiyu-commission[^\s)`"'，。；]*/gi, '')
    .replace(/zhiyu-commission/gi, '')
    .replace(/\bCIQTEK\b/g, brand)
    .replace(/@?ciqtek/gi, brand)
    .replace(/并严守猎聘冻结与\s*/g, '并严守 ')
    .replace(/且严格遵守猎聘冻结与本机/g, '且严格遵守本机')
    .replace(/猎聘冻结与/g, '')
    .replace(/猎聘冻结/g, '')

  // 3. Remove sales commission references when commission domain is disabled
  if (!enableCommission) {
    text = text
      .replace(/[；;，,]?\s*销售提成专员\s*`?@xs`?\s*与招聘域完全隔离/g, '')
      .replace(/[；;，,]?\s*销售提成专员\s*`?@xs`?\s*完全隔离/g, '')
      .replace(/[；;，,]?\s*`?@xs`?\s*完全隔离/g, '')
      .replace(/[；;，,]?\s*销售提成\s*Bot（`?@xs`?）[^。；\n]*/g, '')
      .replace(/[、/／]\s*`?@xs`?(?:（[^）]*）)?/g, '')
      .replace(/`?@xs`?\s*[、/／]/g, '')
      .replace(/与\s*`?@xs`?\s*销售提成域/g, '')
      .replace(/`?@xs`?\s*销售提成域/g, '')
      .replace(/（?不含\s*`?@xs`?[^）]*）?/g, '')
      .replace(/如科技早报、销售提成等/g, '如科技早报等')
      .replace(/排除科技早报、销售提成/g, '排除科技早报等非招聘定时任务')
      .replace(/、?销售提成等非招聘定时任务/g, '等非招聘定时任务')
      .replace(/销售提成专员/g, '')
      .replace(/[、，,]?\s*销售提成/g, '')
      .replace(/[、，,]?\s*提成中台/g, '')
      .replace(/销售提成/g, '')
      .replace(/提成中台/g, '')
      .replace(/`?@xs`?/gi, '')
  }

  // 4. Remove Beisen references when Beisen domain is disabled
  if (!enableBeisen) {
    text = text
      .replace(/\n---\n+\s*## 六、后半程闭环：[\s\S]*?(?=\n---\n+\s*## 七、|\n## 七、|$)/g, '')
      .replace(/^\s*## 六、后半程闭环：[\s\S]*?(?=\n---\n|\n## 七、|$)/gm, '')
      .replace(/^\s*-\s*\*\*北森后半程[^\n]*\n?/gm, '')
      .replace(/^\s*-\s*\*\*北森\s*Mavens\+[\s\S]*?(?=\n\s*-\s*\*\*|\n### |\n## |$)/gm, '')
      .replace(/^\s*5\.\s*后半程北森推动[^\n]*\n?/gm, '')
      .replace(/与后半程北森衔接手册/g, '手册')
      .replace(/与知遇\/北森流转/g, '与知遇流转')
      .replace(/审阅台、知遇与北森/g, '审阅台与知遇')
      .replace(/及北森\/钉钉工具/g, '及钉钉工具')
      .replace(/、北森衔接/g, '')
      .replace(/与北森后半程/g, '')
      .replace(/、推知遇与北森写/g, '与推知遇')
      .replace(/[、，,]?\s*北森真发面试邀约\/AI\s*电话外呼\/Offer\s*提审发放(?:\/正式录用)?(?:与|\/)(?:正式)?入职/g, '')
      .replace(/[、，,]?\s*北森\s*15\s*工具（含[^）]*）/g, '')
      .replace(/\s*北森业务筛选、Offer\s*全生命周期与\s*AI\s*电话外呼（[^）]*）统一派\s*`?@beisen`?[。；]?/g, '')
      .replace(/[，,、]?\s*北森支持\s*AI\s*电话外呼/g, '')
      .replace(/\s*\+\s*北森[^。\n]*?(?=团队|[。；\n]|$)/g, '')
      .replace(/[；;，,]?\s*北森双引擎[^\n。；]*[。；]?/g, '')
      .replace(/、?北森\s*AI\s*电话外呼\s*3\s*工具[^）]*）/g, '')
      .replace(/与北森流程专员（`?@beisen`?）/g, '')
      .replace(/、北森流程专员（`?@beisen`?）/g, '')
      .replace(/→北森业务筛选、固定时段约面与评价回读闭环/g, '闭环')
      .replace(/[、/／]\s*`?@beisen`?/g, '')
      .replace(/`?@beisen`?\s*[、/／]/g, '')
      .replace(/`?@beisen`?/gi, '')
      .replace(/北森流程专员/g, '')
      .replace(/④\s*\*\*北森\s*AI\s*电话外呼\*\*[^⑤\n]*/g, '')
      .replace(/⑤\s*\*\*手机端与华为安装排障\*\*/g, '④ **手机端与华为安装排障**')
      .replace(/\/AI\s*电话/g, '')
      .replace(/北森\s*AI\s*电话外呼[^；。\n]*[；。]?/g, '')
      .replace(/、?北森\s*HITL-2?\s*确认/g, '')
      .replace(/或任何北森写操作/g, '')
      .replace(/或北森写操作/g, '')
      .replace(/及一切北森个人\/写操作/g, '')
      .replace(/绝不跳过北森\s*HITL\s*门禁对外发通知\/入职[；;]?/g, '')
      .replace(/绝不静默把知遇筛选通过候选人自动导入北森（留待独立规划项）[；;]?/g, '')
      .replace(/北森\s*Mavens\+\s*AI\s*电话/g, '')
      .replace(/[、，,]?\s*`?recruit_beisen_[a-z0-9_*-]+(?:\/`?[a-z0-9_*-]+`?)*`?/gi, '')
      .replace(/北森/g, '')
      .replace(/@?beisen/gi, '')
  }

  // 5. Clean up minor punctuation artifacts left by removals
  text = text
    .replace(/（\s*）/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[；;]{2,}/g, '；')
    .replace(/、{2,}/g, '、')
    .replace(/，{2,}/g, '，')
    .replace(/\/{2,}/g, '/')
    .replace(/[，,、；;]\s*([。；;）)])/g, '$1')
    .replace(/([（(])\s*[，,、；;]/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')

  return text
}
