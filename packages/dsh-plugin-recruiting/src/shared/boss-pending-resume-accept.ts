/**
 * Single Source of Truth (DSH-side mirror of upstream `packages/boss/protocol/scripts/boss/domain/chat-events.mjs`)
 * for classifying BOSS pending attachment-resume accept cards.
 *
 * Strictly requires `dialog.type === 2` + button containing "同意" with `type=sendaction` + `aid=41` + `extends.resumeId`
 * and verifies that no later staff `aid=41` action has settled the dialog.
 * NEVER treats `dialog.type === 1` or broad `/是否同意/` text (e.g. WeChat / contact exchange dialogs) as pending resume accept.
 */

export type BossPendingResumeAcceptStatus = 'valid' | 'invalid' | 'insufficient_evidence'

export type BossPendingResumeAcceptReason =
  | 'valid_resume_offer'
  | 'settled_by_staff'
  | 'non_resume_exchange_dialog'
  | 'no_resume_accept_dialog'
  | 'history_incomplete'
  | 'missing_dialog_structure'

export type BossNonResumeExchangeKind = 'wechat_exchange' | 'contact_exchange' | null

export interface BossPendingResumeAcceptOffer {
  securityId: string
  uid: string
  aid: string
  resumeId: string
  annexType: string
  resumeName: string
  mid: string
  acceptType: number
}

export interface BossPendingResumeAcceptEvaluation {
  status: BossPendingResumeAcceptStatus
  offer: BossPendingResumeAcceptOffer | null
  reason: BossPendingResumeAcceptReason
  nonResumeExchangeKind: BossNonResumeExchangeKind
  matchedMessageIndex: number | null
}

function asRec(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asStr(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

export function parseBossSendActionUrl(url: string): {
  uid: string
  aid: string
  extends: Record<string, unknown>
} | null {
  const s = asStr(url)
  if (!s.includes('type=sendaction')) return null
  const qIndex = s.indexOf('?')
  if (qIndex === -1) return null
  const params = new URLSearchParams(s.slice(qIndex + 1))
  let ext: Record<string, unknown> = {}
  try {
    const rawExt = params.get('extends') || '{}'
    const parsed = JSON.parse(decodeURIComponent(rawExt)) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      ext = parsed as Record<string, unknown>
    }
  } catch {
    ext = {}
  }
  return {
    uid: params.get('uid') || '',
    aid: params.get('aid') || '',
    extends: ext
  }
}

function detectNonResumeExchangeKind(text: string): BossNonResumeExchangeKind {
  const clean = text.trim()
  if (!clean) return null
  if (/交换微信|加微信|微信号|微信/.test(clean) && !/附件简历|发送.*简历|简历附件/.test(clean)) {
    return 'wechat_exchange'
  }
  if (/交换联系方式|联系方式|交换电话|手机号/.test(clean) && !/附件简历|发送.*简历|简历附件/.test(clean)) {
    return 'contact_exchange'
  }
  return null
}

/**
 * Evaluates a single raw BOSS message object to determine whether it is a strict
 * `type=2 && type=sendaction && aid=41 && extends.resumeId` pending resume accept dialog.
 */
export function extractStrictBossResumeAcceptOfferFromMessage(
  rawMessage: unknown,
  expectedCandidateUid = ''
): BossPendingResumeAcceptOffer | null {
  const m = asRec(rawMessage)
  if (!m) return null
  const body = asRec(m.body)
  const dialog = asRec(body?.dialog)
  if (!dialog) return null
  if (Number(dialog.type) !== 2) return null
  const buttons = dialog.buttons
  if (!Array.isArray(buttons)) return null
  const cleanExpected = expectedCandidateUid.trim()
  for (const b of buttons) {
    const bRec = asRec(b)
    if (!bRec) continue
    const text = asStr(bRec.text)
    const url = asStr(bRec.url)
    if (!text.includes('同意') || !url.includes('type=sendaction')) continue
    const action = parseBossSendActionUrl(url)
    if (!action || action.aid !== '41') continue
    const resumeId = asStr(action.extends.resumeId)
    if (!resumeId) continue
    if (cleanExpected && action.uid && action.uid !== cleanExpected) continue
    return {
      securityId: asStr(m.securityId),
      uid: action.uid,
      aid: action.aid,
      resumeId,
      annexType: asStr(action.extends.annexType),
      resumeName: asStr(action.extends.resumeName),
      mid: asStr(m.mid ?? m.msgId ?? m.messageId),
      acceptType: 3
    }
  }
  return null
}

/**
 * Parses an upstream `pendingResumeAcceptState` structure emitted by `recruit-boss history`
 * (when available) so DSH trusts the single authoritative upstream verdict without re-guessing.
 */
export function readUpstreamPendingResumeAcceptState(
  rawPayload: unknown
): BossPendingResumeAcceptEvaluation | null {
  const root = asRec(rawPayload)
  if (!root) return null
  const stateObj =
    asRec(root.pendingResumeAcceptState) ??
    asRec(asRec(root.data)?.pendingResumeAcceptState) ??
    asRec(asRec(root.response)?.pendingResumeAcceptState)
  if (!stateObj) return null
  const statusRaw = asStr(stateObj.status)
  if (statusRaw !== 'valid' && statusRaw !== 'invalid' && statusRaw !== 'insufficient_evidence') {
    return null
  }
  const offerRec = asRec(stateObj.offer)
  const offer: BossPendingResumeAcceptOffer | null =
    statusRaw === 'valid' && offerRec && asStr(offerRec.resumeId)
      ? {
          securityId: asStr(offerRec.securityId),
          uid: asStr(offerRec.uid),
          aid: asStr(offerRec.aid) || '41',
          resumeId: asStr(offerRec.resumeId),
          annexType: asStr(offerRec.annexType),
          resumeName: asStr(offerRec.resumeName),
          mid: asStr(offerRec.mid),
          acceptType: Number.isFinite(Number(offerRec.acceptType)) ? Number(offerRec.acceptType) : 3
        }
      : null
  const reasonRaw = asStr(stateObj.reason) as BossPendingResumeAcceptReason
  const validReasons = new Set<BossPendingResumeAcceptReason>([
    'valid_resume_offer',
    'settled_by_staff',
    'non_resume_exchange_dialog',
    'no_resume_accept_dialog',
    'history_incomplete',
    'missing_dialog_structure'
  ])
  const exchangeRaw = asStr(stateObj.nonResumeExchangeKind)
  const nonResumeExchangeKind: BossNonResumeExchangeKind =
    exchangeRaw === 'wechat_exchange' || exchangeRaw === 'contact_exchange' ? exchangeRaw : null
  return {
    status: statusRaw,
    offer,
    reason: validReasons.has(reasonRaw)
      ? reasonRaw
      : statusRaw === 'valid'
        ? 'valid_resume_offer'
        : statusRaw === 'insufficient_evidence'
          ? 'history_incomplete'
          : 'no_resume_accept_dialog',
    nonResumeExchangeKind,
    matchedMessageIndex: null
  }
}

/**
 * Evaluates a BOSS chat history message list (oldest-first) into a 3-state verdict:
 *  - `valid`: verified unsettled `dialog.type === 2 && type=sendaction && aid=41 && extends.resumeId`
 *  - `invalid`: fresh complete history with no valid unsettled resume-accept dialog
 *  - `insufficient_evidence`: incomplete history or missing structured dialog/button evidence
 */
export function evaluateBossPendingResumeAccept(
  messages: readonly unknown[],
  options: {
    candidateUid?: string | null
    ownUid?: string | null
    historyComplete?: boolean | null
    rawPayload?: unknown
  } = {}
): BossPendingResumeAcceptEvaluation {
  const expectedUid = asStr(options.candidateUid)
  const ownUid = asStr(options.ownUid)
  const upstream = options.rawPayload
    ? readUpstreamPendingResumeAcceptState(options.rawPayload)
    : null

  // Check explicit local incompleteness BEFORE trusting an upstream `invalid` verdict:
  // truncated / incomplete history MUST NEVER authorize negative self-heal as `invalid`.
  if (options.historyComplete === false) {
    if (upstream?.status === 'valid' && upstream.offer) {
      const matchedIdx = findExactOfferMessageIndex(messages, upstream.offer, expectedUid)
      return { ...upstream, matchedMessageIndex: matchedIdx }
    }
    // Still scan fetched messages for a positive unsettled resume-accept offer so partial
    // history NEVER drops a genuine visible card; only negative verdicts become insufficient_evidence.
    if (Array.isArray(messages) && messages.length > 0) {
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const offer = extractStrictBossResumeAcceptOfferFromMessage(messages[index], expectedUid)
        if (!offer) continue
        const peerUid = expectedUid || offer.uid
        const settled = messages.slice(index + 1).some((laterRaw) => {
          const later = asRec(laterRaw)
          if (!later) return false
          const laterFrom = asRec(later.from)
          const sender = asStr(laterFrom?.uid ?? later.fromUid)
          if (!sender) return false
          const laterBody = asRec(later.body)
          const laterAction = asRec(laterBody?.action)
          if (Number(laterAction?.aid) !== 41) return false
          if (peerUid && sender !== peerUid) return true
          if (ownUid && sender === ownUid) return true
          return false
        })
        if (!settled) {
          return {
            status: 'valid',
            offer,
            reason: 'valid_resume_offer',
            nonResumeExchangeKind: null,
            matchedMessageIndex: index
          }
        }
      }
    }
    return {
      status: 'insufficient_evidence',
      offer: null,
      reason: 'history_incomplete',
      nonResumeExchangeKind: upstream?.nonResumeExchangeKind ?? null,
      matchedMessageIndex: null
    }
  }

  if (upstream) {
    if (upstream.status === 'valid' && upstream.offer) {
      const matchedIdx = findExactOfferMessageIndex(messages, upstream.offer, expectedUid)
      return { ...upstream, matchedMessageIndex: matchedIdx }
    }
    if (upstream.status === 'invalid' && (!Array.isArray(messages) || messages.length === 0)) {
      // Empty history list is never sufficient evidence for negative self-heal
      return {
        status: 'insufficient_evidence',
        offer: null,
        reason: 'history_incomplete',
        nonResumeExchangeKind: upstream.nonResumeExchangeKind,
        matchedMessageIndex: null
      }
    }
    return upstream
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      status: 'insufficient_evidence',
      offer: null,
      reason: 'history_incomplete',
      nonResumeExchangeKind: null,
      matchedMessageIndex: null
    }
  }

  let detectedExchangeKind: BossNonResumeExchangeKind = null
  let sawSettledOffer = false
  let sawAmbiguousUnstructuredResumeDialog = false

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const raw = messages[index]
    const m = asRec(raw)
    if (!m) continue
    const body = asRec(m.body)
    const dialog = asRec(body?.dialog)
    const dialogText = asStr(dialog?.text ?? dialog?.title ?? dialog?.desc ?? m.text ?? m.cardSummary)
    const fromRec = asRec(m.from)
    const fromUid = asStr(fromRec?.uid ?? m.fromUid)
    const isStaff = Boolean(ownUid && fromUid && fromUid === ownUid)

    const offer = extractStrictBossResumeAcceptOfferFromMessage(m, expectedUid)
    if (offer) {
      const peerUid = expectedUid || offer.uid
      const settled = messages.slice(index + 1).some((laterRaw) => {
        const later = asRec(laterRaw)
        if (!later) return false
        const laterFrom = asRec(later.from)
        const sender = asStr(laterFrom?.uid ?? later.fromUid)
        if (!sender) return false
        const laterBody = asRec(later.body)
        const laterAction = asRec(laterBody?.action)
        if (Number(laterAction?.aid) !== 41) return false
        if (peerUid && sender !== peerUid) return true
        if (ownUid && sender === ownUid) return true
        return false
      })
      if (settled) {
        sawSettledOffer = true
        continue
      }
      return {
        status: 'valid',
        offer,
        reason: 'valid_resume_offer',
        nonResumeExchangeKind: null,
        matchedMessageIndex: index
      }
    }

    if (!isStaff) {
      const exchangeKind = detectNonResumeExchangeKind(dialogText)
      if (exchangeKind && !detectedExchangeKind) {
        detectedExchangeKind = exchangeKind
      }
      // If a message has a dialog.type === 2 without a `buttons` array at all (whether text is
      // missing or mentions resume), structural button evidence is missing -> `insufficient_evidence`.
      // Note: explicit empty `buttons: []` IS an array and represents a non-actionable dialog (`invalid`).
      if (dialog && !Array.isArray(dialog.buttons) && Number(dialog.type) === 2 && !exchangeKind) {
        sawAmbiguousUnstructuredResumeDialog = true
      }
    }
  }

  if (sawAmbiguousUnstructuredResumeDialog) {
    return {
      status: 'insufficient_evidence',
      offer: null,
      reason: 'missing_dialog_structure',
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null
    }
  }

  if (sawSettledOffer) {
    return {
      status: 'invalid',
      offer: null,
      reason: 'settled_by_staff',
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null
    }
  }

  if (detectedExchangeKind) {
    return {
      status: 'invalid',
      offer: null,
      reason: 'non_resume_exchange_dialog',
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null
    }
  }

  return {
    status: 'invalid',
    offer: null,
    reason: 'no_resume_accept_dialog',
    nonResumeExchangeKind: null,
    matchedMessageIndex: null
  }
}

function findExactOfferMessageIndex(
  messages: readonly unknown[],
  offer: BossPendingResumeAcceptOffer,
  expectedUid: string
): number | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  const midMatches: number[] = []
  const resumeIdMatches: number[] = []
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const raw = messages[idx]
    const extracted = extractStrictBossResumeAcceptOfferFromMessage(raw, expectedUid)
    if (!extracted) continue
    if (offer.mid && extracted.mid && extracted.mid === offer.mid) {
      midMatches.push(idx)
      continue
    }
    if (offer.resumeId && extracted.resumeId === offer.resumeId) {
      resumeIdMatches.push(idx)
    }
  }
  if (midMatches.length === 1) return midMatches[0]
  if (midMatches.length === 0 && resumeIdMatches.length === 1) return resumeIdMatches[0]
  return null
}
