#!/usr/bin/env node
/**
 * 幂等初始化/更新「招聘总控 (@zp) + 四平台寻聘专员 (@liepin/@boss/@zhilian/@job51)」团队及其精准 CLI 手册技能。
 * 无损保留既有 Bot 的 connections / tools / model / sessionId 及用户自建 skills。
 * 用法：node scripts/setup-recruiting-bots.mjs [--profile desktop] [--auto-approve=true] [--dry-run]
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const args = process.argv.slice(2);
const profileArg = args.find((a) => a.startsWith('--profile='))?.split('=')[1]
  ?? (args.includes('--profile') ? args[args.indexOf('--profile') + 1] : 'desktop');
const autoApprove = args.find((a) => a.startsWith('--auto-approve='))?.split('=')[1] !== 'false';
const dryRun = args.includes('--dry-run');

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

const preset = JSON.parse(readFileSync(join(repoRoot, 'presets', 'bots-team.json'), 'utf8'));
const primarySkills = loadPresetSkills(preset.primary.skillDirs ?? []);
const specialistSkillsMap = new Map(
  preset.specialists.map((sp) => [sp.handle, loadPresetSkills(sp.skillDirs ?? [])])
);

if (dryRun) {
  console.log(`[dry-run] primary @${preset.primary.handle}: persona=${preset.primary.persona.length} chars, skills=${primarySkills.map((s) => `${s.name}(${s.content.length}c)`).join(', ')}`);
  for (const sp of preset.specialists) {
    const sks = specialistSkillsMap.get(sp.handle) ?? [];
    const persona = sp.skipCommonRules ? sp.specificRules : `${sp.specificRules}\n\n${preset.commonRules}`;
    console.log(`[dry-run] specialist @${sp.handle}: persona=${persona.length} chars, skills=${sks.map((s) => `${s.name}(${s.content.length}c)`).join(', ')}`);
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

const state = await api('state');
const bots = state.bots ?? [];
const primaryExisting = bots.find((b) => b.role === 'primary') ?? bots.find((b) => b.handle === preset.primary.handle);

const primaryRes = await api('save', {
  bot: {
    ...(primaryExisting ? { id: primaryExisting.id } : {}),
    name: preset.primary.name,
    handle: preset.primary.handle,
    role: 'primary',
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
console.log(`[ok] dispatcher: @${primaryRes.bot.handle} (${primaryRes.bot.name}) · skills=${(primaryRes.bot.skills ?? []).map((s) => s.name).join(',')}`);

const refreshed = await api('state');
const byHandle = new Map((refreshed.bots ?? []).map((b) => [b.handle, b]));
const memberIds = [];

for (const sp of preset.specialists) {
  const existing = byHandle.get(sp.handle);
  const spSkills = specialistSkillsMap.get(sp.handle) ?? [];
  const res = await api('save', {
    bot: {
      ...(existing ? { id: existing.id } : {}),
      name: sp.name,
      handle: sp.handle,
      role: 'bot',
      avatar: { kind: 'initials', color: sp.color },
      bio: sp.bio,
      persona: sp.skipCommonRules ? sp.specificRules : `${sp.specificRules}\n\n${preset.commonRules}`,
      skills: mergeBotSkills(existing?.skills, spSkills),
      ...(existing?.connections ? { connections: existing.connections } : {}),
      ...(existing?.tools ? { tools: existing.tools } : {}),
      ...(existing?.model !== undefined ? { model: existing.model } : {}),
      autoApprove,
    },
  });
  memberIds.push(res.bot.id);
  console.log(`[ok] specialist: @${res.bot.handle} (${res.bot.name}) · skills=${(res.bot.skills ?? []).map((s) => s.name).join(',')}`);
}

const afterBots = await api('state');
const teamName = preset.team.name;
const legacyTeamNames = new Set([teamName, '四平台寻聘团队']);
const existingTeam = (afterBots.teams ?? []).find((t) => {
  const nameVal = typeof t.name === 'string' ? t.name : t.name?.zh;
  return legacyTeamNames.has(nameVal);
});
if (!existingTeam) {
  const created = await api('teams/create', {
    name: teamName,
    description: preset.team.description,
    color: preset.team.color,
    members: memberIds,
  });
  console.log(`[ok] team created: ${created.team.id}`);
} else {
  const mergedMembers = Array.from(new Set([...(existingTeam.members ?? []), ...memberIds]));
  const updated = await api('teams/update', {
    id: existingTeam.id,
    name: teamName,
    description: preset.team.description,
    color: preset.team.color,
    members: mergedMembers,
  });
  console.log(`[ok] team updated: ${updated.team?.id ?? existingTeam.id} (${mergedMembers.length} members)`);
}
