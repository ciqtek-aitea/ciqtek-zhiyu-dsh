import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE } from './cold-start-turn-guard.js'

export interface OutboundIntent {
  action: string
  input?: Record<string, unknown>
  requestId: string
  explicit: boolean
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function businessKey(intent: OutboundIntent): string {
  const input = intent.input ?? {}
  const sources = [input, input.candidate, input.conversation].filter(
    (x): x is Record<string, unknown> => !!x && typeof x === 'object'
  )
  const read = (...keys: string[]): string => {
    for (const key of keys) {
      for (const source of sources) {
        const v = source[key]
        if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim()
      }
    }
    return ''
  }
  const peer = read('uid', 'userId', 'geekId', 'candidateId', 'candidateRef', 'resumeNumber', 'conversationId', 'securityId')
  const job = read('jobId', 'jobNumber', 'encryptJobId', 'roleKey', 'jobName')
  const text = read('message', 'text', 'greetingText', 'template')
  const plan = read('plan')
  const reference = read('messageId', 'invitationId', 'sourceMessageId', 'roundId')
  if (!peer && !plan && !intent.explicit) {
    throw Object.assign(new Error('无法确定外发对象，请先核对原请求。'), { code: 'OUTBOUND_INTENT_UNRESOLVED' })
  }
  return digest([peer, job, text, reference, plan && path.resolve(plan), !peer && !plan ? intent.requestId : ''])
}

// The initial exclusive create is the decision point, shared by processes. Even a torn or
// unreadable receipt remains a stop signal. No expiration, lock repair or automatic resend.
export async function claimOutboundIntent(root: string, slot: string, intent: OutboundIntent) {
  const dir = path.join(root, '.workbench', 'outbound-intents', digest([slot, intent.action]))
  const file = path.join(dir, businessKey(intent) + '.json')
  const receipt = { version: 1, requestId: intent.requestId, createdAt: Date.now(), status: 'pending' }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const exclusive = async (target: string) => {
    try {
      await fs.writeFile(target, JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      throw Object.assign(new Error('已有相同外发意图，未重复执行。请核对原单结果。'), {
        code: RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE
      })
    }
  }
  await exclusive(file)
  const byId = path.join(dir, 'id-' + digest(intent.requestId))
  const abandon = async () => {
    if (intent.explicit) await fs.unlink(byId)
    await fs.unlink(file)
  }
  if (intent.explicit) {
    try { await exclusive(byId) } catch (error) {
      // This invocation owns the just-created business file, but never the existing ID.
      await fs.unlink(file)
      throw error
    }
  }
  return {
    abandon,
    async observe(ok: boolean, data: unknown) {
      const result = data as { status?: string; requestId?: string } | null
      const status = ok && result?.status === 'confirmed' && result.requestId === receipt.requestId
        ? 'confirmed' : 'dispatched_unverified'
      const tmp = file + '.' + randomUUID()
      await fs.writeFile(tmp, JSON.stringify({ ...receipt, status }), { flag: 'wx', mode: 0o600, flush: true })
      await fs.rename(tmp, file)
    }
  }
}
