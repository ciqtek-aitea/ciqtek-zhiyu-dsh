#!/usr/bin/env node
/**
 * 幂等初始化「招聘总控 (@zp) + 四平台寻聘专员 (@liepin/@boss/@zhilian/@job51)」团队。
 * 用法：node scripts/setup-recruiting-bots.mjs [--profile desktop] [--auto-approve=true]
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

const preset = JSON.parse(readFileSync(join(repoRoot, 'presets', 'bots-team.json'), 'utf8'));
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
    autoApprove,
  },
});
console.log(`[ok] dispatcher: @${primaryRes.bot.handle} (${primaryRes.bot.name})`);

const refreshed = await api('state');
const byHandle = new Map((refreshed.bots ?? []).map((b) => [b.handle, b]));
const memberIds = [];

for (const sp of preset.specialists) {
  const existing = byHandle.get(sp.handle);
  const res = await api('save', {
    bot: {
      ...(existing ? { id: existing.id } : {}),
      name: sp.name,
      handle: sp.handle,
      role: 'member',
      avatar: { kind: 'initials', color: sp.color },
      bio: sp.bio,
      persona: `${sp.specificRules}\n\n${preset.commonRules}`,
      autoApprove,
    },
  });
  memberIds.push(res.bot.id);
  console.log(`[ok] specialist: @${res.bot.handle} (${res.bot.name})`);
}

const afterBots = await api('state');
const teamName = preset.team.name;
const existingTeam = (afterBots.teams ?? []).find((t) => t.name === teamName || t.name?.zh === teamName);
if (!existingTeam) {
  const created = await api('teams/create', {
    name: teamName,
    description: preset.team.description,
    color: preset.team.color,
    members: memberIds,
  });
  console.log(`[ok] team created: ${created.team.id}`);
} else {
  console.log(`[ok] team already exists: ${existingTeam.id}`);
}
