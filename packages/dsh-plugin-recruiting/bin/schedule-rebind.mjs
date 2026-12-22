import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const clean = value => typeof value === 'string' ? value.trim() : ''
const handle = value => clean(value).replace(/^@/, '').toLowerCase()

// A stronger-looking identity must never override contradictory evidence in a different field.
export function matchScheduleTarget(candidates, ...records) {
  const signals = records.filter(r => !!r)
  const values = key => signals.flatMap(r => r[key] == null ? [] : [clean(r[key])])
  const ids = values('botId')
  const handles = values('botHandle').map(handle)
  const sessions = values('sessionId')
  const platforms = values('platform')
  const slots = [...values('accountId'), ...values('slotId'), ...values('slotKey'), ...values('account')]
  for (const row of signals) {
    if (row.involvedSessionIds == null) continue
    if (!Array.isArray(row.involvedSessionIds)) return null
    sessions.push(...row.involvedSessionIds.map(clean))
  }
  if ([...ids, ...handles, ...sessions, ...platforms, ...slots].some(v => !v)) return null
  if (!ids.length && !handles.length && !sessions.length && !platforms.length) return null
  const owners = session => candidates.filter(c => c.history.has(session))
  if (sessions.some(s => owners(s).length !== 1)) return null
  const matches = candidates.filter(c =>
    ids.every(id => c.id === id) &&
    handles.every(h => handle(c.handle) === h) &&
    sessions.every(s => c.history.has(s)) &&
    platforms.every(p => c.platform === p) &&
    slots.every(s => c.accountId === s || (c.platform && c.accountId && s === `${c.platform}:${c.accountId}`))
  )
  if (matches.length !== 1) return null
  const owner = matches[0]
  if (!owner.valid || !owner.current || owners(owner.current).length !== 1 ||
      candidates.filter(c => c.id === owner.id).length !== 1 ||
      candidates.filter(c => handle(c.handle) === handle(owner.handle)).length !== 1) return null
  return {
    index: candidates.indexOf(owner),
    bindingSource: ids.length ? 'bot_id' : sessions.length
      ? (sessions[0] === owner.current ? 'current_session' : 'topic_history')
      : handles.length ? 'bot_handle' : 'account_binding'
  }
}

function read(file) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('SCHEDULE_UNSAFE_FILE')
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function ownedSessions(bot, topic) {
  const ids = [bot.sessionId, topic.current?.sessionId]
  for (const rows of [topic.history, topic.topics, topic.sessions]) {
    for (const row of rows ?? []) ids.push(typeof row === 'string' ? row : row?.sessionId)
  }
  return new Set(ids.map(clean).filter(Boolean))
}

// A retired Bot or an older slot may still own a recorded session. Include these rows even
// when their Bot is no longer visible in bots.json.
export function consistentTopicEvidence(topics, owner, ...records) {
  const sessions = new Set([owner.current])
  for (const row of records) {
    if (row?.sessionId) sessions.add(clean(row.sessionId))
    for (const sid of row?.involvedSessionIds ?? []) sessions.add(clean(sid))
  }
  for (const [id, topic] of Object.entries(topics)) {
    const rows = [topic.current, ...topic.history ?? [], ...topic.topics ?? [], ...topic.sessions ?? []]
    for (const row of rows) {
      const sid = clean(typeof row === 'string' ? row : row?.sessionId)
      if (!sid || !sessions.has(sid)) continue
      if (id !== owner.id || (row.botId && row.botId !== id) ||
          (row.botHandle && handle(row.botHandle) !== handle(owner.handle)) ||
          (row.platform && row.platform !== owner.platform) ||
          (row.accountId && row.accountId !== owner.accountId) ||
          (row.slotKey && row.slotKey !== owner.platform + ':' + owner.accountId)) return false
    }
  }
  return true
}

function candidatesFor(bots, topics, bindings, config) {
  const active = Object.values(bindings.bindings ?? {}).filter(b => b.state === 'active')
  return bots.map(bot => {
    const name = handle(bot.handle)
    const topic = topics.bots?.[bot.id] ?? {}
    const current = clean(topic.current?.sessionId)
    const canonical = name === 'boss' || name === 'zhilian'
    const rows = active.filter(b => b.botId === bot.id || handle(b.handle) === name)
    const bound = rows[0]
    const platform = canonical ? name : bound?.platform
    const accountId = canonical ? 'default' : bound?.accountId
    const sameSlot = active.filter(b => b.platform === platform && b.accountId === accountId)
    const valid = !!bot.id && !!current && current === bot.sessionId &&
      (!bot.status || bot.status === 'idle') && !bot.executionActive && !topic.current?.executionActive &&
      !topic.current?.pendingConfirmation && !topic.current?.awaitingUserReply &&
      (platform === 'boss' || platform === 'zhilian') && !config.disabledPlatforms?.includes(platform) &&
      (canonical || (name.startsWith(platform + '-') && accountId !== 'default' &&
        config.channelAccounts?.[platform]?.some(s => s.accountId === accountId))) &&
      !bindings.retiredHandles?.[name] &&
      (bound ? rows.length === 1 && sameSlot.length === 1 && bound.botId === bot.id &&
        handle(bound.handle) === name && bound.platform === platform && bound.accountId === accountId &&
        bound.slotKey === platform + ':' + accountId : canonical && sameSlot.length === 0)
    return { id: bot.id, handle: name, platform, accountId, current, valid, history: ownedSessions(bot, topic) }
  })
}

function safeToMove(task, owner, tickets) {
  return ['active', 'paused'].includes(task.status) &&
    (!task.target.kind || task.target.kind === 'session') &&
    !task.executionActive && !task.record?.executionActive && !task.activeExecution &&
    !task.running && !task.pendingDelivery && !task.lastDelivery?.executionActive &&
    !/^(?:running|pending|active|started|queued|in_progress)$/i.test(task.lastDelivery?.status ?? '') &&
    !tickets.some(t => (t.botId === owner.id || owner.history.has(t.sessionId)) &&
      !t.ended && !/^(?:done|closed|stopped|resolved|cancelled)$/i.test(t.status))
}

// Rewrite only the value tokens belonging to selected target objects. Never reserialize unrelated
// rows (including large numeric IDs), prompts, timestamps, delivery history or involvedSessionIds.
function patchSessionTokens(raw, doc, replacements) {
  const positions = new WeakMap()
  let ordinal = 0
  const parsed = JSON.parse(raw, function (key, value) {
    if (key === 'sessionId' && typeof value === 'string') positions.set(this, ordinal++)
    return value
  })
  const byPosition = new Map()
  for (const [id, newId] of replacements) {
    byPosition.set(positions.get(parsed.tables.tasks[id].target), newId)
    doc.tables.tasks[id].target.sessionId = newId
  }
  let index = 0
  const next = raw.replace(/("sessionId"\s*:\s*)("(?:[^"\\]|\\.)*")|"(?:[^"\\]|\\.)*"/g, (token, key) => {
    if (!key) return token
    const value = byPosition.get(index++)
    return value ? key + JSON.stringify(value) : token
  })
  if (index !== ordinal || !isDeepStrictEqual(JSON.parse(next), doc)) throw new Error('SCHEDULE_PATCH_UNSAFE')
  return next
}

function atomicReplace(file, bytes, beforeRename) {
  const tmp = file + '.tmp.' + randomUUID()
  fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx', flush: true })
  try {
    beforeRename()
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// Called only by the packaged pre-backend launcher, never by a running host or a dispatch request.
// Same backup, fsync and atomic rename discipline as scripts/migrate-recruiting-schedules.mjs.
export function rebindOfflineSchedules({ dshHome, home, assertOffline }) {
  const file = path.join(dshHome, 'storages', 'schedule.json')
  if (!fs.existsSync(file)) return { changed: [] }
  assertOffline()
  const lease = file + '.recruiting-dispatch'
  const fd = fs.openSync(lease, 'wx', 0o600)
  try {
    const raw = read(file)
    const doc = JSON.parse(raw)
    const cache = path.join(dshHome, 'cache', 'bots')
    const workbench = path.join(home, '.local', 'share', 'zhiyu-workbench', '.workbench')
    const evidence = new Map()
    function snapshot(base, name) {
      const f = path.join(base, name + '.json')
      const bytes = read(f)
      evidence.set(f, bytes)
      return JSON.parse(bytes ?? '{}')
    }
    const bots = snapshot(cache, 'bots')
    const topics = snapshot(cache, 'topics')
    const tickets = snapshot(cache, 'tickets')
    const config = snapshot(workbench, 'config')
    const bindings = snapshot(workbench, 'account-bot-bindings')
    const candidates = candidatesFor(Array.isArray(bots) ? bots : bots.bots ?? [], topics, bindings, config)
    const replacements = new Map()
    for (const [id, task] of Object.entries(doc?.tables?.tasks ?? {})) {
      const old = task?.target?.sessionId
      if (!old || !task.record || (task.record.id && task.record.id !== id)) continue
      // v2 interprets a legacy receipt lacking targetSessionId using the current target.
      // Rebinding it would falsely attribute an old message to the new conversation.
      const receipts = [task.lastDelivery, ...(task.deliveryHistory?.records ?? [])]
      if (receipts.some(r => r?.messageId && !r.targetSessionId)) continue
      const match = matchScheduleTarget(candidates, task.target, task.record, task)
      if (!match) continue
      const owner = candidates[match.index]
      if (!consistentTopicEvidence(topics.bots ?? {}, owner, task.target, task.record, task)) continue
      if (owner.current === old || !safeToMove(task, owner, Array.isArray(tickets) ? tickets : tickets.tickets ?? [])) continue
      replacements.set(id, owner.current)
    }
    if (!replacements.size) return { changed: [] }
    const next = patchSessionTokens(raw, doc, replacements)
    const verify = expected => {
      assertOffline()
      if (read(file) !== expected || [...evidence].some(([f, bytes]) => read(f) !== bytes)) {
        throw new Error('SCHEDULE_BINDING_CHANGED')
      }
    }
    verify(raw)
    const backup = file + '.bak.rebind-' + randomUUID()
    fs.writeFileSync(backup, raw, { mode: 0o600, flag: 'wx', flush: true })
    if (read(backup) !== raw) throw new Error('SCHEDULE_BACKUP_FAILED')
    atomicReplace(file, next, () => verify(raw))
    try {
      verify(next)
    } catch (error) {
      // Never overwrite a new external writer's edits during rollback.
      atomicReplace(file, raw, () => {
        assertOffline()
        if (read(file) !== next) throw new Error('SCHEDULE_RECOVERY_REQUIRED')
      })
      throw error
    }
    return { changed: [...replacements.keys()], backup }
  } finally {
    fs.closeSync(fd)
    fs.unlinkSync(lease)
  }
}
