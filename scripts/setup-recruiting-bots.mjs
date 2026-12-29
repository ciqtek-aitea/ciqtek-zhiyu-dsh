#!/usr/bin/env node
/**
 * 幂等初始化/更新「招聘总控 (@zp) + 知遇全流程招聘团队 5 专员 (@zhilian/@liepin/@boss/@job51/@beisen)」及其精准 CLI 手册技能，
 * 并无损写入 bots.json 分组（@zp role='primary' 无 team，5 专员默认 team='team'）与 settings.json 团队定义（dispatcher='router' + teams.team）。
 * 无损保留既有 Bot 的 connections / tools / model / sessionId / 自定义 team 及用户自建 skills，绝不覆盖既有 settings 字段。
 * 用法：node scripts/setup-recruiting-bots.mjs [--profile desktop] [--auto-approve=true] [--dry-run]
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const args = process.argv.slice(2);
const profileArg = args.find((a) => a.startsWith('--profile='))?.split('=')[1]
  ?? (args.includes('--profile') ? args[args.indexOf('--profile') + 1] : 'desktop');
const workspaceArg = args.find((a) => a.startsWith('--workspace='))?.split('=')[1]
  ?? (args.includes('--workspace') ? args[args.indexOf('--workspace') + 1] : null);
const zhiyuOriginArg = args.find((a) => a.startsWith('--zhiyu-origin='))?.slice('--zhiyu-origin='.length)
  ?? (args.includes('--zhiyu-origin') ? args[args.indexOf('--zhiyu-origin') + 1] : null);
const tenantArg = (args.find((a) => a.startsWith('--tenant='))?.slice('--tenant='.length)
  ?? (args.includes('--tenant') ? args[args.indexOf('--tenant') + 1] : null))?.trim().toLowerCase() ?? null;
const tenantBrandArg = args.find((a) => a.startsWith('--tenant-brand='))?.slice('--tenant-brand='.length)
  ?? (args.includes('--tenant-brand') ? args[args.indexOf('--tenant-brand') + 1] : null);
const explicitEnableCommission = args.includes('--disable-commission')
  ? false
  : args.includes('--enable-commission')
    ? true
    : null;
const explicitEnableBeisen = args.includes('--disable-beisen')
  ? false
  : args.includes('--enable-beisen')
    ? true
    : null;
const autoApprove = args.find((a) => a.startsWith('--auto-approve='))?.split('=')[1] !== 'false';
const dryRun = args.includes('--dry-run');

const DEFAULT_CIQTEK_ZHIYU_ORIGIN = 'https://zhiyu.ciqtek.com';
const DEFAULT_EXTERNAL_TENANT_BRAND_NAME = '知遇 AI 招聘';

function normalizeZhiyuOriginUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!trimmed) return DEFAULT_CIQTEK_ZHIYU_ORIGIN;
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
}

function isCiqtekZhiyuOrigin(origin) {
  const trimmed = typeof origin === 'string' ? origin.trim() : '';
  if (!trimmed) return true;
  try {
    return new URL(trimmed).hostname.toLowerCase() === 'zhiyu.ciqtek.com';
  } catch {
    return trimmed.toLowerCase().includes('zhiyu.ciqtek.com');
  }
}

function neutralizeExternalTenantText(rawText, options = {}) {
  const brand =
    typeof options.brandName === 'string' && options.brandName.trim()
      ? options.brandName.trim()
      : DEFAULT_EXTERNAL_TENANT_BRAND_NAME;
  const enableCommission = options.enableCommission === true;
  const enableBeisen = options.enableBeisen === true;

  let text = String(rawText ?? '');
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
    .replace(/猎聘冻结/g, '');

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
      .replace(/`?@xs`?/gi, '');
  }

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
      .replace(/@?beisen/gi, '');
  }

  return text
    .replace(/（\s*）/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[；;]{2,}/g, '；')
    .replace(/、{2,}/g, '、')
    .replace(/，{2,}/g, '，')
    .replace(/\/{2,}/g, '/')
    .replace(/[，,、；;]\s*([。；;）)])/g, '$1')
    .replace(/([（(])\s*[，,、；;]/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

const ALL_RECRUITING_PLATFORMS = ['liepin', 'boss', 'zhilian', '51job'];
const PLATFORM_TO_BOT_HANDLE = {
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  '51job': 'job51',
};
const BOT_HANDLE_TO_PLATFORM = {
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  job51: '51job',
  '51job': '51job',
};

function normalizeDisabledPlatforms(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const present = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase();
    if (ALL_RECRUITING_PLATFORMS.includes(clean)) present.add(clean);
  }
  return ALL_RECRUITING_PLATFORMS.filter((p) => present.has(p));
}

const hrWorkspaceDir = resolve(
  workspaceArg || process.env.ZHIYU_HR_WORKSPACE || join(homedir(), '.local', 'share', 'zhiyu-workbench')
);
const workbenchDir = join(hrWorkspaceDir, '.workbench');
const workbenchConfigPath = join(workbenchDir, 'config.json');
const parkedBotsPath = join(workbenchDir, 'parked-bots.json');

function readWorkbenchConfig() {
  if (!existsSync(workbenchConfigPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(workbenchConfigPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolveTenantConfig() {
  const cfg = readWorkbenchConfig();
  const zhiyuOrigin = normalizeZhiyuOriginUrl(
    zhiyuOriginArg ||
      (typeof cfg.zhiyuOrigin === 'string' && cfg.zhiyuOrigin.trim() ? cfg.zhiyuOrigin.trim() : null) ||
      process.env.ZHIYU_ORIGIN ||
      DEFAULT_CIQTEK_ZHIYU_ORIGIN
  );
  const isExternalTenant =
    tenantArg === 'external'
      ? true
      : tenantArg === 'ciqtek'
        ? false
        : !isCiqtekZhiyuOrigin(zhiyuOrigin);
  const enableCommission =
    typeof explicitEnableCommission === 'boolean'
      ? explicitEnableCommission
      : typeof cfg.enableCommission === 'boolean'
        ? cfg.enableCommission
        : !isExternalTenant;
  const enableBeisen =
    typeof explicitEnableBeisen === 'boolean'
      ? explicitEnableBeisen
      : typeof cfg.enableBeisen === 'boolean'
        ? cfg.enableBeisen
        : !isExternalTenant;
  const tenantBrandName =
    (typeof tenantBrandArg === 'string' && tenantBrandArg.trim()) ||
    (typeof cfg.tenantBrandName === 'string' && cfg.tenantBrandName.trim()) ||
    DEFAULT_EXTERNAL_TENANT_BRAND_NAME;
  return {
    zhiyuOrigin,
    isExternalTenant,
    enableCommission,
    enableBeisen,
    tenantBrandName,
    disabledPlatforms: normalizeDisabledPlatforms(cfg.disabledPlatforms),
  };
}

function readParkedBotsDoc() {
  if (!existsSync(parkedBotsPath)) {
    return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), bots: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(parkedBotsPath, 'utf8'));
    const bots = parsed && typeof parsed.bots === 'object' && !Array.isArray(parsed.bots) ? { ...parsed.bots } : {};
    return {
      schemaVersion: 1,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
      bots,
    };
  } catch {
    return { schemaVersion: 1, updatedAt: new Date(0).toISOString(), bots: {} };
  }
}

function removeHandlesFromBotsJson(botsJsonPath, handleSet) {
  if (!existsSync(botsJsonPath) || handleSet.size === 0) return false;
  try {
    const doc = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    const list = Array.isArray(doc?.bots) ? doc.bots : [];
    const filtered = list.filter((b) => {
      if (!b || typeof b !== 'object' || b.role === 'primary') return true;
      const h = String(b.handle ?? '').trim().replace(/^@+/, '').toLowerCase();
      return !handleSet.has(h);
    });
    if (filtered.length === list.length) return false;
    writePrivateJsonAtomic(botsJsonPath, {
      ...doc,
      version: (Number(doc?.version) || 0) + 1,
      bots: filtered,
    });
    return true;
  } catch {
    return false;
  }
}

function parseSkillMarkdown(rawText, fallbackName) {
  const src = String(rawText ?? '').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  const meta = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
      if (!kv) continue;
      meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
    }
  }
  const body = (match ? src.slice(match[0].length) : src).trim();
  return {
    name: meta.name || fallbackName,
    description: meta.description || '',
    content: body,
  };
}

function loadPresetSkills(skillDirs = []) {
  const loaded = [];
  for (const dirName of skillDirs) {
    const filePath = join(repoRoot, 'presets', 'skills', dirName, 'SKILL.md');
    if (!existsSync(filePath)) {
      throw new Error(`[setup-recruiting-bots] 缺少预设技能文件：${filePath}`);
    }
    const parsed = parseSkillMarkdown(readFileSync(filePath, 'utf8'), dirName);
    loaded.push({
      id: `preset-${parsed.name}`,
      name: parsed.name,
      source: 'own',
      description: parsed.description,
      content: parsed.content,
      enabled: true,
    });
  }
  return loaded;
}

/**
 * Losslessly merges preset skills into an existing bot's skill list by `name`:
 * updates matching managed skills in-place while preserving any user-added skills untouched.
 */
function mergeBotSkills(existingSkills = [], presetSkills = []) {
  const byName = new Map();
  const existingList = Array.isArray(existingSkills) ? existingSkills : [];
  for (const sk of existingList) {
    if (sk?.name) byName.set(sk.name.toLowerCase(), sk);
  }
  const presetNames = new Set();
  const merged = [];
  for (const ps of presetSkills) {
    const key = ps.name.toLowerCase();
    presetNames.add(key);
    const prev = byName.get(key);
    merged.push({
      ...ps,
      id: prev?.id || ps.id,
      enabled: true,
    });
  }
  for (const sk of existingList) {
    if (!sk?.name) continue;
    if (!presetNames.has(sk.name.toLowerCase())) {
      merged.push(sk);
    }
  }
  return merged;
}

const DEFAULT_RECRUITING_TEAM_ID = 'team';
const DEFAULT_RECRUITING_TEAM_META = {
  name: '知遇全流程招聘团队',
  tagline:
    '猎聘、BOSS直聘、智联招聘、前程无忧四平台专职寻聘 + 北森全流程推动（入库/转阶段/约面/Offer）团队，由 @zp 招聘总控统一调度。',
  color: '#24473c',
};

const FALLBACK_ALL_RECRUITING_TOOL_NAMES = [
  'recruit_liepin_whoami',
  'recruit_liepin_jobs',
  'recruit_liepin_quota',
  'recruit_liepin_recommend',
  'recruit_liepin_search',
  'recruit_liepin_resume',
  'recruit_liepin_attachments',
  'recruit_liepin_cursors',
  'recruit_round_save_review',
  'recruit_job_prompt_get',
  'recruit_workbench_import_resumes',
  'recruit_channel_accounts',
  'recruit_account_bot_provision',
  'recruit_channel_whoami',
  'recruit_channel_jobs',
  'recruit_channel_quota',
  'recruit_channel_recommend',
  'recruit_channel_search',
  'recruit_channel_inbox',
  'recruit_channel_conversations',
  'recruit_channel_history',
  'recruit_channel_resume',
  'recruit_channel_attachments',
  'recruit_channel_download',
  'recruit_channel_cursors',
  'recruit_channel_request_attachment',
  'recruit_channel_accept_attachment',
  'recruit_channel_send',
  'recruit_channel_greet',
  'recruit_channel_mark_read',
  'recruit_channel_clear_dead_lock',
  'recruit_channel_handover_control',
  'recruit_ops_control',
  'recruit_local_ledger_summary',
  'recruit_local_candidate_lookup',
  'recruit_calibration_manage',
  'recruit_zhiyu_query',
  'recruit_cli_update',
  'recruit_beisen_list_actions',
  'recruit_beisen_describe',
  'recruit_beisen_call',
  'recruit_beisen_web_status',
  'recruit_beisen_web_search_screener',
  'recruit_beisen_web_screen_candidate',
  'recruit_beisen_offer_meta',
  'recruit_beisen_offer_list',
  'recruit_beisen_offer_draft',
  'recruit_beisen_offer_preview',
  'recruit_beisen_offer_action',
  'recruit_beisen_interview_summary',
  'recruit_beisen_phone_status',
  'recruit_beisen_phone_readback',
  'recruit_beisen_phone_call',
  'recruit_dingtalk_ask_hm',
  'recruit_job_prompt_save',
  'recruit_zhiyu_reviewers',
  'recruit_zhiyu_push',
  'recruit_calibration_list',
  'recruit_calibration_get',
];

const DEFAULT_COMMISSION_BOT_MODEL = {
  provider: 'cas',
  model: 'glm-5.3',
  reasoningEffort: 'high',
};

function loadDefaultCommissionBotModel() {
  const presetPath = join(repoRoot, 'presets', 'commission-bot.json');
  if (existsSync(presetPath)) {
    try {
      const parsed = JSON.parse(readFileSync(presetPath, 'utf8'));
      const m = parsed?.template?.model;
      if (m && typeof m === 'object' && typeof m.provider === 'string' && typeof m.model === 'string') {
        return {
          provider: m.provider,
          model: m.model,
          reasoningEffort: typeof m.reasoningEffort === 'string' ? m.reasoningEffort : 'high',
        };
      }
    } catch {
      // Fallback to default
    }
  }
  return { ...DEFAULT_COMMISSION_BOT_MODEL };
}

function resolveCommissionBotModel(existingModel, defaultModel) {
  if (existingModel === null || existingModel === undefined) {
    return { ...defaultModel };
  }
  if (typeof existingModel === 'object' && !Array.isArray(existingModel)) {
    const provider = typeof existingModel.provider === 'string' ? existingModel.provider.trim() : '';
    const model = typeof existingModel.model === 'string' ? existingModel.model.trim() : '';
    if (!provider || !model) {
      return { ...defaultModel };
    }
    if (provider === 'cas' && model === 'glm-5.3-flash') {
      return {
        ...existingModel,
        provider: defaultModel.provider,
        model: defaultModel.model,
        reasoningEffort:
          typeof existingModel.reasoningEffort === 'string' && existingModel.reasoningEffort.trim()
            ? existingModel.reasoningEffort.trim()
            : defaultModel.reasoningEffort,
      };
    }
  }
  return existingModel;
}

function isCommissionBotRecord(bot) {
  if (!bot || typeof bot !== 'object') return false;
  const handle = String(bot.handle ?? '').trim().replace(/^@+/, '').toLowerCase();
  if (handle === 'commission' || handle === 'xs') return true;
  const skills = Array.isArray(bot.skills) ? bot.skills : [];
  if (skills.some((s) => String(s?.name ?? '').trim() === 'sales-commission-ai-rules')) return true;
  if (String(bot.name ?? '').includes('销售提成')) return true;
  const persona = String(bot.persona ?? '');
  return persona.includes('sales-commission-ai-rules') || persona.includes('commission.ciqtek.com');
}

async function resolveAllRecruitingToolNames() {
  const distPath = join(repoRoot, 'packages', 'dsh-plugin-recruiting', 'dist', 'host', 'services', 'commission-isolation.js');
  if (existsSync(distPath)) {
    try {
      const mod = await import(distPath);
      if (Array.isArray(mod?.ALL_RECRUITING_TOOL_NAMES) && mod.ALL_RECRUITING_TOOL_NAMES.length > 0) {
        return mod.ALL_RECRUITING_TOOL_NAMES.map(String);
      }
    } catch {
      // Fallback to static list
    }
  }
  return FALLBACK_ALL_RECRUITING_TOOL_NAMES;
}

function writePrivateJsonAtomic(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore chmod error on platforms without POSIX mode support
  }
  renameSync(tmpPath, filePath);
}

/**
 * Losslessly merges `dispatcher: 'router'` (if unset/default) and `teams.team` into
 * `<cacheDir>/settings.json`, preserving all existing user settings (`memory`/`tickets`/`topics`/other teams)
 * and existing `teams.team.at` timestamp.
 */
function ensureRecruitingTeamSettings(cacheDir, presetObj, now = Date.now()) {
  const settingsPath = join(cacheDir, 'settings.json');
  let existing = {};
  let hadFile = false;
  if (existsSync(settingsPath)) {
    hadFile = true;
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }

  const next = { ...existing };
  if (!next.dispatcher || next.dispatcher === 'default') {
    next.dispatcher = 'router';
  }

  const existingTeams =
    existing.teams && typeof existing.teams === 'object' && !Array.isArray(existing.teams)
      ? existing.teams
      : {};
  const prevTeam =
    existingTeams[DEFAULT_RECRUITING_TEAM_ID] &&
    typeof existingTeams[DEFAULT_RECRUITING_TEAM_ID] === 'object' &&
    !Array.isArray(existingTeams[DEFAULT_RECRUITING_TEAM_ID])
      ? existingTeams[DEFAULT_RECRUITING_TEAM_ID]
      : {};

  next.teams = {
    ...existingTeams,
    [DEFAULT_RECRUITING_TEAM_ID]: {
      ...prevTeam,
      name: presetObj?.team?.name || DEFAULT_RECRUITING_TEAM_META.name,
      tagline: presetObj?.team?.description || DEFAULT_RECRUITING_TEAM_META.tagline,
      color: presetObj?.team?.color || DEFAULT_RECRUITING_TEAM_META.color,
      custom: true,
      at: typeof prevTeam.at === 'number' && Number.isFinite(prevTeam.at) ? prevTeam.at : now,
    },
  };

  if (!hadFile || JSON.stringify(existing) !== JSON.stringify(next)) {
    writePrivateJsonAtomic(settingsPath, next);
    return { settingsPath, updated: true, team: next.teams[DEFAULT_RECRUITING_TEAM_ID] };
  }
  return { settingsPath, updated: false, team: next.teams[DEFAULT_RECRUITING_TEAM_ID] };
}

const tenantConfig = resolveTenantConfig();
const needsNeutralize =
  tenantConfig.isExternalTenant || !tenantConfig.enableCommission || !tenantConfig.enableBeisen;
const sanitizeText = (raw) =>
  needsNeutralize
    ? neutralizeExternalTenantText(raw, {
        brandName: tenantConfig.tenantBrandName,
        enableCommission: tenantConfig.enableCommission,
        enableBeisen: tenantConfig.enableBeisen,
      })
    : raw;
const sanitizeSkills = (skills) =>
  needsNeutralize
    ? skills.map((sk) => ({
        ...sk,
        description: sanitizeText(sk.description),
        content: sanitizeText(sk.content),
      }))
    : skills;

const rawPreset = JSON.parse(readFileSync(join(repoRoot, 'presets', 'bots-team.json'), 'utf8'));
const preset = {
  ...rawPreset,
  team: rawPreset.team
    ? {
        ...rawPreset.team,
        description: sanitizeText(rawPreset.team.description ?? DEFAULT_RECRUITING_TEAM_META.tagline),
      }
    : rawPreset.team,
  primary: {
    ...rawPreset.primary,
    bio: sanitizeText(rawPreset.primary.bio),
    persona: sanitizeText(rawPreset.primary.persona),
  },
  commonRules: sanitizeText(rawPreset.commonRules),
  specialists: (rawPreset.specialists ?? []).map((sp) => ({
    ...sp,
    bio: sanitizeText(sp.bio),
    specificRules: sanitizeText(sp.specificRules),
  })),
};
const primarySkills = sanitizeSkills(loadPresetSkills(preset.primary.skillDirs ?? []));
const specialistSkillsMap = new Map(
  preset.specialists.map((sp) => [sp.handle, sanitizeSkills(loadPresetSkills(sp.skillDirs ?? []))])
);
const disabledPlatforms = tenantConfig.disabledPlatforms;
const disabledHandles = new Set(disabledPlatforms.map((p) => PLATFORM_TO_BOT_HANDLE[p]).filter(Boolean));

if (dryRun) {
  const teamName = preset.team?.name || DEFAULT_RECRUITING_TEAM_META.name;
  const teamColor = preset.team?.color || DEFAULT_RECRUITING_TEAM_META.color;
  console.log(`[dry-run] tenant: zhiyuOrigin=${tenantConfig.zhiyuOrigin} external=${tenantConfig.isExternalTenant} enableCommission=${tenantConfig.enableCommission} enableBeisen=${tenantConfig.enableBeisen}`);
  console.log(`[dry-run] disabledPlatforms=[${disabledPlatforms.join(', ')}] (config=${workbenchConfigPath})`);
  console.log(`[dry-run] primary @${preset.primary.handle} (role=primary, team=<none>): persona=${preset.primary.persona.length} chars, skills=${primarySkills.map((s) => `${s.name}(${s.content.length}c)`).join(', ')}`);
  for (const sp of preset.specialists) {
    if (!tenantConfig.enableBeisen && sp.handle === 'beisen') {
      console.log(`[dry-run] specialist @beisen [SKIPPED -> enableBeisen=false]`);
      continue;
    }
    const sks = specialistSkillsMap.get(sp.handle) ?? [];
    const persona = sp.skipCommonRules ? sp.specificRules : `${sp.specificRules}\n\n${preset.commonRules}`;
    const stateTag = disabledHandles.has(sp.handle) ? ' [PARKED -> parked-bots.json]' : '';
    console.log(`[dry-run] specialist @${sp.handle} (role=bot, defaultTeam=${DEFAULT_RECRUITING_TEAM_ID})${stateTag}: persona=${persona.length} chars, skills=${sks.map((s) => `${s.name}(${s.content.length}c)`).join(', ')}`);
  }
  console.log(`[dry-run] settings.json: dispatcher=router, teams.${DEFAULT_RECRUITING_TEAM_ID}="${teamName}" (${teamColor}, custom=true)`);
  if (tenantConfig.enableCommission) {
    const commissionModel = loadDefaultCommissionBotModel();
    console.log(`[dry-run] commission @xs/@commission default model: ${commissionModel.provider}/${commissionModel.model} (reasoningEffort=${commissionModel.reasoningEffort})`);
  } else {
    console.log(`[dry-run] commission: disabled (enableCommission=false)`);
  }
  process.exit(0);
}

const discoveryCandidates = [
  join(homedir(), '.dsh', 'profiles', profileArg, 'cache', 'bots', 'mobile.json'),
  join(homedir(), '.dsh', 'cache', 'bots', 'mobile.json'),
];
const discoveryPath = discoveryCandidates.find((p) => existsSync(p));
if (!discoveryPath) {
  console.error(`[setup-recruiting-bots] 未找到运行中的 dsh-bots mobile.json（已查：${discoveryCandidates.join(', ')}）。请先启动 DSH Desktop 并启用 @kadaliao/dsh-bots。`);
  process.exit(1);
}

const meta = JSON.parse(readFileSync(discoveryPath, 'utf8'));
if (meta.off || !meta.port || !meta.token) {
  console.error('[setup-recruiting-bots] dsh-bots 本地手机端口未启用，请先在 Bots 设置 → 手机 开启本地连接。');
  process.exit(1);
}

const baseUrl = `http://127.0.0.1:${meta.port}/__dsh_bots`;
async function api(path, body) {
  const res = await fetch(`${baseUrl}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${meta.token}`,
      Host: `127.0.0.1:${meta.port}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok || json.ok === false) {
    throw new Error(`${path} failed (${res.status}): ${JSON.stringify(json)}`);
  }
  return json;
}

const cacheDir = dirname(discoveryPath);
const settingsSync = ensureRecruitingTeamSettings(cacheDir, preset);
console.log(`[ok] settings: ${settingsSync.settingsPath} (dispatcher=router, teams.${DEFAULT_RECRUITING_TEAM_ID}=${settingsSync.team.name}${settingsSync.updated ? ', updated' : ', unchanged'})`);

const state = await api('state');
const bots = state.bots ?? [];
const primaryExisting = bots.find((b) => b.role === 'primary') ?? bots.find((b) => b.handle === preset.primary.handle);

const primaryRes = await api('save', {
  bot: {
    ...(primaryExisting ? { id: primaryExisting.id } : {}),
    name: preset.primary.name,
    handle: preset.primary.handle,
    role: 'primary',
    team: null,
    avatar: { kind: 'initials', color: preset.primary.color },
    bio: preset.primary.bio,
    persona: preset.primary.persona,
    skills: mergeBotSkills(primaryExisting?.skills, primarySkills),
    ...(primaryExisting?.connections ? { connections: primaryExisting.connections } : {}),
    ...(primaryExisting?.tools ? { tools: primaryExisting.tools } : {}),
    ...(primaryExisting?.model !== undefined ? { model: primaryExisting.model } : {}),
    autoApprove,
  },
});
console.log(`[ok] dispatcher: @${primaryRes.bot.handle} (${primaryRes.bot.name}) · team=<none> · skills=${(primaryRes.bot.skills ?? []).map((s) => s.name).join(',')}`);

const refreshed = await api('state');
const byHandle = new Map((refreshed.bots ?? []).map((b) => [b.handle, b]));
const memberIds = [];
const parkedDoc = readParkedBotsDoc();
let parkedDirty = false;
const handlesToRemoveFromBotsJson = new Set();
const syncNowIso = new Date().toISOString();
const syncNowMs = Date.now();
const botsJsonPath = join(cacheDir, 'bots.json');

for (const sp of preset.specialists) {
  const existing = byHandle.get(sp.handle);
  const parkedEntry = parkedDoc.bots?.[sp.handle];
  const prevRecord = existing ?? parkedEntry?.record ?? null;
  const spSkills = specialistSkillsMap.get(sp.handle) ?? [];
  const targetTeam =
    typeof prevRecord?.team === 'string' && prevRecord.team.trim().length > 0
      ? prevRecord.team.trim()
      : DEFAULT_RECRUITING_TEAM_ID;
  const fullPersona = sp.skipCommonRules ? sp.specificRules : `${sp.specificRules}\n\n${preset.commonRules}`;

  if (!tenantConfig.enableBeisen && sp.handle === 'beisen') {
    if (existing) {
      parkedDoc.bots.beisen = {
        handle: 'beisen',
        parkedAt: parkedEntry?.parkedAt ?? syncNowIso,
        reason: 'beisen_disabled',
        reasons: ['beisen_disabled'],
        record: { ...existing },
      };
      parkedDirty = true;
      handlesToRemoveFromBotsJson.add('beisen');
      console.log(`[ok] specialist (parked): @beisen · hidden because enableBeisen=false`);
    } else {
      console.log(`[ok] specialist (skipped): @beisen · skipped because enableBeisen=false`);
    }
    continue;
  }

  if (disabledHandles.has(sp.handle)) {
    const platform = BOT_HANDLE_TO_PLATFORM[sp.handle];
    const updatedParkedRecord = {
      ...(prevRecord ?? {}),
      name: sp.name,
      handle: sp.handle,
      role: 'bot',
      team: targetTeam,
      avatar: prevRecord?.avatar ?? { kind: 'initials', color: sp.color },
      bio: sp.bio,
      persona: fullPersona,
      skills: mergeBotSkills(prevRecord?.skills, spSkills),
      connections: Array.isArray(prevRecord?.connections) ? prevRecord.connections : [],
      apps: Array.isArray(prevRecord?.apps) ? prevRecord.apps : [],
      tools: prevRecord?.tools ?? [],
      model: prevRecord?.model !== undefined ? prevRecord.model : null,
      sessionId: typeof prevRecord?.sessionId === 'string' ? prevRecord.sessionId : null,
      createdAt: typeof prevRecord?.createdAt === 'number' ? prevRecord.createdAt : syncNowMs,
      updatedAt: syncNowMs,
      createdBy: typeof prevRecord?.createdBy === 'string' ? prevRecord.createdBy : 'system',
      autoApprove,
    };
    parkedDoc.bots[sp.handle] = {
      platform,
      accountId: 'default',
      slotKey: `${platform}:default`,
      handle: sp.handle,
      parkedAt: parkedEntry?.parkedAt ?? syncNowIso,
      reason: 'disabledPlatforms',
      reasons: ['disabledPlatforms'],
      record: updatedParkedRecord,
    };
    parkedDirty = true;
    if (existing) {
      handlesToRemoveFromBotsJson.add(sp.handle);
    }
    console.log(`[ok] specialist (parked): @${sp.handle} (${sp.name}) · kept hidden in parked-bots.json · skills=${updatedParkedRecord.skills.map((s) => s.name).join(',')}`);
    continue;
  }

  const res = await api('save', {
    bot: {
      ...(existing ? { id: existing.id } : {}),
      name: sp.name,
      handle: sp.handle,
      role: 'bot',
      team: targetTeam,
      avatar: { kind: 'initials', color: sp.color },
      bio: sp.bio,
      persona: fullPersona,
      skills: mergeBotSkills(prevRecord?.skills, spSkills),
      ...(prevRecord?.connections ? { connections: prevRecord.connections } : {}),
      ...(prevRecord?.tools ? { tools: prevRecord.tools } : {}),
      ...(prevRecord?.model !== undefined ? { model: prevRecord.model } : {}),
      autoApprove,
    },
  });
  if (parkedEntry) {
    delete parkedDoc.bots[sp.handle];
    parkedDirty = true;
  }
  memberIds.push(res.bot.id);
  console.log(`[ok] specialist: @${res.bot.handle} (${res.bot.name}) · team=${res.bot.team ?? targetTeam} · skills=${(res.bot.skills ?? []).map((s) => s.name).join(',')}`);
}

if (parkedDirty) {
  writePrivateJsonAtomic(parkedBotsPath, {
    schemaVersion: 2,
    updatedAt: syncNowIso,
    bots: parkedDoc.bots,
  });
}
if (handlesToRemoveFromBotsJson.size > 0) {
  removeHandlesFromBotsJson(botsJsonPath, handlesToRemoveFromBotsJson);
}

const afterBots = await api('state');
const teamName = preset.team?.name || DEFAULT_RECRUITING_TEAM_META.name;
const teamTagline = preset.team?.description || DEFAULT_RECRUITING_TEAM_META.tagline;
const teamColor = preset.team?.color || DEFAULT_RECRUITING_TEAM_META.color;
const legacyTeamNames = new Set([teamName, '四平台寻聘团队']);
const existingTeam =
  (afterBots.teams ?? []).find((t) => t.id === DEFAULT_RECRUITING_TEAM_ID) ??
  (afterBots.teams ?? []).find((t) => {
    const nameVal = typeof t.name === 'string' ? t.name : t.name?.zh;
    return legacyTeamNames.has(nameVal);
  });
if (!existingTeam) {
  const created = await api('teams/create', {
    name: teamName,
    tagline: teamTagline,
    description: teamTagline,
    color: teamColor,
    members: memberIds,
  });
  console.log(`[ok] team created: ${created.team.id}`);
} else {
  const updated = await api('teams/update', {
    id: existingTeam.id,
    name: teamName,
    tagline: teamTagline,
    description: teamTagline,
    color: teamColor,
  });
  console.log(`[ok] team updated: ${updated.team?.id ?? existingTeam.id} (${memberIds.length} recruiting specialists)`);
}

// Losslessly align any existing Sales Commission Bot's `tools.deny` (59/59) and upgrade legacy
// default model (`null` / `cas/glm-5.3-flash` -> `cas/glm-5.3`, reasoningEffort='high')
// ONLY when commission domain is enabled (`enableCommission !== false`).
if (tenantConfig.enableCommission) {
const allRecruitingTools = await resolveAllRecruitingToolNames();
const defaultCommissionModel = loadDefaultCommissionBotModel();
for (const bot of afterBots.bots ?? []) {
  if (!isCommissionBotRecord(bot)) continue;
  const existingDeny = Array.isArray(bot.tools)
    ? []
    : Array.isArray(bot.tools?.deny)
      ? bot.tools.deny.map(String)
      : [];
  const existingRouterAllow =
    !Array.isArray(bot.tools) && Array.isArray(bot.tools?.routerAllow)
      ? bot.tools.routerAllow.map(String)
      : [];
  const mergedDeny = [...new Set([...existingDeny, ...allRecruitingTools])];
  const nextModel = resolveCommissionBotModel(bot.model, defaultCommissionModel);
  const modelChanged = JSON.stringify(bot.model ?? null) !== JSON.stringify(nextModel);
  const needsSync = mergedDeny.length !== existingDeny.length || Boolean(bot.team) || modelChanged;
  if (!needsSync) {
    const modelTag = nextModel?.provider && nextModel?.model ? `${nextModel.provider}/${nextModel.model}` : 'custom';
    console.log(`[ok] commission isolation: @${bot.handle} already denies all ${mergedDeny.length} recruiting tools (model=${modelTag})`);
    continue;
  }
  await api('save', {
    bot: {
      id: bot.id,
      name: bot.name,
      handle: bot.handle,
      role: bot.role || 'bot',
      team: null,
      ...(bot.avatar ? { avatar: bot.avatar } : {}),
      ...(bot.bio !== undefined ? { bio: bot.bio } : {}),
      ...(bot.persona !== undefined ? { persona: bot.persona } : {}),
      ...(Array.isArray(bot.skills) ? { skills: bot.skills } : {}),
      ...(Array.isArray(bot.connections) ? { connections: bot.connections } : {}),
      ...(Array.isArray(bot.apps) ? { apps: bot.apps } : {}),
      model: nextModel,
      ...(typeof bot.autoApprove === 'boolean' ? { autoApprove: bot.autoApprove } : {}),
      tools: {
        deny: mergedDeny,
        ...(existingRouterAllow.length > 0 ? { routerAllow: existingRouterAllow } : {}),
      },
    },
  });
  const modelNote = modelChanged
    ? `, model=${bot.model?.provider ?? 'unset'}/${bot.model?.model ?? 'unset'} -> ${nextModel.provider}/${nextModel.model}`
    : '';
  console.log(`[ok] commission isolation: @${bot.handle} synced (tools.deny ${existingDeny.length} -> ${mergedDeny.length}${modelNote})`);
}
}

// Re-assert lossless settings.json invariants after live API updates
ensureRecruitingTeamSettings(cacheDir, preset);
