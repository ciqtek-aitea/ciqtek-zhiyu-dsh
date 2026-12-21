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
  | 'empty_history'
  | 'missing_dialog_structure'
  | 'missing_dialog_buttons'
  | 'ambiguous_settlement_sender'
  | 'malformed_dialog_button'
  | 'missing_offer_uid'
  | 'ambiguous_dialog_buttons'
  | 'cross_application_offer_mismatch'
  | 'ambiguous_cross_application_offers'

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
  matchedMessageId?: string | null
  matchedMid?: string | null
  matchedMessageTs?: string | number | null
  matchedApplyId?: string | null
  matchedMessageIndex?: number | null
}

export interface BossPendingResumeAcceptEvaluation {
  status: BossPendingResumeAcceptStatus
  offer: BossPendingResumeAcceptOffer | null
  reason: BossPendingResumeAcceptReason
  nonResumeExchangeKind: BossNonResumeExchangeKind
  matchedMessageIndex: number | null
  hasAttachmentEvidence?: boolean
  hasPendingAttachment?: boolean
  hasVisibleResumeOfferClue?: boolean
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

const RESUME_DIALOG_HINT_RE = /附件简历|发送.{0,6}简历|接受简历|简历.{0,6}同意/

function messageHasVisibleResumeOfferClue(rawMessage: unknown): boolean {
  const m = asRec(rawMessage)
  if (!m) return false
  const body = asRec(m.body)
  const dialog = asRec(body?.dialog)
  if (!dialog || Number(dialog.type) !== 2) return false
  const dialogText = asStr(dialog.text ?? dialog.title ?? body?.text)
  const exchangeKind = detectNonResumeExchangeKind(dialogText)
  const hasResumeHint = RESUME_DIALOG_HINT_RE.test(dialogText)
  if (Array.isArray(dialog.buttons)) {
    for (const b of dialog.buttons) {
      const bRec = asRec(b)
      if (!bRec) continue
      const btnText = asStr(bRec.text)
      const btnUrl = asStr(bRec.url)
      if (btnText.includes('同意') && btnUrl.includes('type=sendaction')) {
        const action = parseBossSendActionUrl(btnUrl)
        if (action?.aid === '41') return true
      }
    }
  }
  return hasResumeHint && !exchangeKind
}

function detectVisibleResumeOfferClue(messages: readonly unknown[]): boolean {
  return Array.isArray(messages) && messages.some(messageHasVisibleResumeOfferClue)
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
    // B05: Mirror upstream `chat-events.mjs`: executable accept requires non-empty `action.uid`!
    if (!action.uid) continue
    if (cleanExpected && action.uid !== cleanExpected) continue
    const offerMid = asStr(m.mid ?? m.msgId ?? m.messageId ?? m.id)
    const rawTs = m.time ?? m.timestamp ?? m.ts ?? m.createTime ?? m.sendTime ?? null
    const matchedMessageTs =
      typeof rawTs === 'number' && Number.isFinite(rawTs)
        ? rawTs
        : typeof rawTs === 'string' && rawTs.trim()
          ? rawTs.trim()
          : null
    const matchedApplyId =
      asStr(
        action.extends.applyId ??
          action.extends.apply_id ??
          m.applyId ??
          body?.applyId ??
          dialog.applyId
      ) || null
    return {
      securityId: asStr(m.securityId),
      uid: action.uid,
      aid: action.aid,
      resumeId,
      annexType: asStr(action.extends.annexType),
      resumeName: asStr(action.extends.resumeName),
      mid: offerMid,
      acceptType: 3,
      matchedMessageId: offerMid || null,
      matchedMid: offerMid || null,
      matchedMessageTs,
      matchedApplyId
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
  const offerMatchedIdx =
    typeof offerRec?.matchedMessageIndex === 'number' &&
    Number.isInteger(offerRec.matchedMessageIndex) &&
    offerRec.matchedMessageIndex >= 0
      ? offerRec.matchedMessageIndex
      : null
  const offer: BossPendingResumeAcceptOffer | null =
    statusRaw === 'valid' && offerRec && asStr(offerRec.resumeId)
      ? {
          securityId: asStr(offerRec.securityId),
          uid: asStr(offerRec.uid),
          aid: asStr(offerRec.aid) || '41',
          resumeId: asStr(offerRec.resumeId),
          annexType: asStr(offerRec.annexType),
          resumeName: asStr(offerRec.resumeName),
          mid: asStr(offerRec.mid ?? offerRec.matchedMid ?? offerRec.matchedMessageId),
          acceptType: Number.isFinite(Number(offerRec.acceptType)) ? Number(offerRec.acceptType) : 3,
          matchedMessageId: asStr(offerRec.matchedMessageId ?? offerRec.mid) || null,
          matchedMid: asStr(offerRec.matchedMid ?? offerRec.mid) || null,
          matchedMessageTs:
            typeof offerRec.matchedMessageTs === 'number' ||
            typeof offerRec.matchedMessageTs === 'string'
              ? offerRec.matchedMessageTs
              : null,
          matchedApplyId: asStr(offerRec.matchedApplyId) || null,
          matchedMessageIndex: offerMatchedIdx
        }
      : null
  const reasonRaw = asStr(stateObj.reason) as BossPendingResumeAcceptReason
  const validReasons = new Set<BossPendingResumeAcceptReason>([
    'valid_resume_offer',
    'settled_by_staff',
    'non_resume_exchange_dialog',
    'no_resume_accept_dialog',
    'history_incomplete',
    'empty_history',
    'missing_dialog_structure',
    'missing_dialog_buttons',
    'ambiguous_settlement_sender',
    'malformed_dialog_button',
    'missing_offer_uid',
    'ambiguous_dialog_buttons',
    'cross_application_offer_mismatch',
    'ambiguous_cross_application_offers'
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
    matchedMessageIndex: offerMatchedIdx,
    ...(typeof stateObj.hasAttachmentEvidence === 'boolean'
      ? { hasAttachmentEvidence: stateObj.hasAttachmentEvidence }
      : {}),
    ...(typeof stateObj.hasPendingAttachment === 'boolean'
      ? { hasPendingAttachment: stateObj.hasPendingAttachment }
      : {})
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
    expectedApplyId?: string | null
    rawPayload?: unknown
  } = {}
): BossPendingResumeAcceptEvaluation {
  const expectedUid = asStr(options.candidateUid)
  const expectedApplyId = asStr(options.expectedApplyId)
  const ownUid = asStr(options.ownUid)
  const upstream = options.rawPayload
    ? readUpstreamPendingResumeAcceptState(options.rawPayload)
    : null

  const hasVisibleResumeOfferClue =
    typeof upstream?.hasVisibleResumeOfferClue === 'boolean'
      ? upstream.hasVisibleResumeOfferClue
      : detectVisibleResumeOfferClue(messages)

  // B05: Mirror upstream `chat-events.mjs:95-104` 1:1 — when `historyComplete === false`, NEVER return
  // executable `status: 'valid'` (truncated history cannot prove a later staff settlement or attachment
  // wasn't cut off!). Always return `insufficient_evidence` / `history_incomplete`, while preserving
  // visible clue flags (`hasVisibleResumeOfferClue` / `hasPendingAttachment`) if visible in the snippet.
  if (options.historyComplete === false) {
    const hasVisibleCue = Boolean(upstream?.hasPendingAttachment || hasVisibleResumeOfferClue)
    return {
      status: 'insufficient_evidence',
      offer: null,
      reason: 'history_incomplete',
      nonResumeExchangeKind: upstream?.nonResumeExchangeKind ?? null,
      matchedMessageIndex: null,
      hasVisibleResumeOfferClue,
      ...(hasVisibleCue ? { hasPendingAttachment: true } : {})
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
      reason: 'empty_history',
      nonResumeExchangeKind: null,
      matchedMessageIndex: null,
      hasVisibleResumeOfferClue: false
    }
  }

  let detectedExchangeKind: BossNonResumeExchangeKind = null
  let sawSettledOffer = false
  let sawAmbiguousUnstructuredResumeDialog = false
  let missingStructureReason: BossPendingResumeAcceptReason = 'missing_dialog_structure'
  let crossApplicationOfferSeen = false
  const unsettledOffers: Array<{ offer: BossPendingResumeAcceptOffer; index: number }> = []
  const resumeDialogHintRe = /附件简历|发送.{0,6}简历|接受简历|简历.{0,6}同意/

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

    if (dialog && Number(dialog.type) === 2) {
      const buttons = dialog.buttons
      const hasButtonsArray = Array.isArray(buttons)
      const exchangeKind = detectNonResumeExchangeKind(dialogText)
      const hasResumeHint = resumeDialogHintRe.test(dialogText)

      if (!dialogText && (!hasButtonsArray || buttons.length === 0)) {
        sawAmbiguousUnstructuredResumeDialog = true
        missingStructureReason = 'missing_dialog_structure'
        continue
      }
      if (!hasButtonsArray) {
        if (exchangeKind) {
          if (!detectedExchangeKind) detectedExchangeKind = exchangeKind
        } else {
          sawAmbiguousUnstructuredResumeDialog = true
          missingStructureReason = 'missing_dialog_structure'
        }
        continue
      }
      if (buttons.length === 0) {
        if (exchangeKind) {
          if (!detectedExchangeKind) detectedExchangeKind = exchangeKind
        } else if (hasResumeHint || !dialogText) {
          sawAmbiguousUnstructuredResumeDialog = true
          missingStructureReason = dialogText ? 'missing_dialog_buttons' : 'missing_dialog_structure'
        }
        continue
      }

      const validButtonOffers: BossPendingResumeAcceptOffer[] = []
      let damagedAgreeButton = false
      let damagedButtonReason: BossPendingResumeAcceptReason | null = null
      let hasOtherSendAction = false

      for (const b of buttons) {
        const bRec = asRec(b)
        if (!bRec) continue
        const btnText = asStr(bRec.text)
        const btnUrl = asStr(bRec.url)
        const isAgree = btnText.includes('同意')
        const isSendAction = btnUrl.includes('type=sendaction')
        if (isSendAction) {
          const action = parseBossSendActionUrl(btnUrl)
          if (isAgree && action?.aid === '41') {
            const resumeId = asStr(action.extends.resumeId)
            const offerUid = asStr(action.uid)
            if (!offerUid) {
              damagedAgreeButton = true
              damagedButtonReason = damagedButtonReason ?? 'missing_offer_uid'
            } else if (!resumeId) {
              damagedAgreeButton = true
              damagedButtonReason = damagedButtonReason ?? 'malformed_dialog_button'
            } else if (!expectedUid || offerUid === expectedUid) {
              const offerMid = asStr(m.mid ?? m.msgId ?? m.messageId ?? m.id)
              const rawTs = m.time ?? m.timestamp ?? m.ts ?? m.createTime ?? m.sendTime ?? null
              const matchedMessageTs =
                typeof rawTs === 'number' && Number.isFinite(rawTs)
                  ? rawTs
                  : typeof rawTs === 'string' && rawTs.trim()
                    ? rawTs.trim()
                    : null
              const matchedApplyId =
                asStr(
                  action.extends.applyId ??
                    action.extends.apply_id ??
                    m.applyId ??
                    body?.applyId ??
                    dialog.applyId
                ) || null
              validButtonOffers.push({
                securityId: asStr(m.securityId),
                uid: offerUid,
                aid: action.aid,
                resumeId,
                annexType: asStr(action.extends.annexType),
                resumeName: asStr(action.extends.resumeName),
                mid: offerMid,
                acceptType: 3,
                matchedMessageId: offerMid || null,
                matchedMid: offerMid || null,
                matchedMessageTs,
                matchedApplyId,
                matchedMessageIndex: index
              })
            }
          } else {
            hasOtherSendAction = true
          }
        } else if (isAgree && hasResumeHint) {
          damagedAgreeButton = true
          damagedButtonReason = damagedButtonReason ?? 'malformed_dialog_button'
        }
      }

      if (damagedAgreeButton && validButtonOffers.length === 0) {
        sawAmbiguousUnstructuredResumeDialog = true
        missingStructureReason = damagedButtonReason ?? 'malformed_dialog_button'
        continue
      }

      if (validButtonOffers.length > 1) {
        const distinctResumes = new Set(validButtonOffers.map((o) => o.resumeId))
        if (distinctResumes.size > 1) {
          sawAmbiguousUnstructuredResumeDialog = true
          missingStructureReason = 'ambiguous_dialog_buttons'
          continue
        }
      }

      if (validButtonOffers.length >= 1) {
        const offer = validButtonOffers[0]!
        const peerUid = expectedUid || offer.uid
        let settled = false
        let ambiguousSettlement = false
        for (const laterRaw of messages.slice(index + 1)) {
          const later = asRec(laterRaw)
          if (!later) continue
          const laterBody = asRec(later.body)
          const laterAction = asRec(laterBody?.action)
          const laterAid = Number(laterAction?.aid ?? laterBody?.aid)
          if (laterAid !== 41) continue
          const laterFrom = asRec(later.from)
          const sender = asStr(laterFrom?.uid ?? later.fromUid)
          if (!sender) {
            ambiguousSettlement = true
          } else if ((peerUid && sender !== peerUid) || (ownUid && sender === ownUid)) {
            settled = true
          }
        }
        if (settled) {
          if (unsettledOffers.length === 0) {
            sawSettledOffer = true
            break
          }
          continue
        }
        if (ambiguousSettlement) {
          return {
            status: 'insufficient_evidence',
            offer: null,
            reason: 'ambiguous_settlement_sender',
            nonResumeExchangeKind: null,
            matchedMessageIndex: null,
            hasPendingAttachment: true,
            hasVisibleResumeOfferClue: true
          }
        }
        if (expectedApplyId && offer.matchedApplyId && offer.matchedApplyId !== expectedApplyId) {
          crossApplicationOfferSeen = true
          continue
        }
        unsettledOffers.push({ offer, index })
        continue
      }

      if (exchangeKind) {
        if (!detectedExchangeKind) detectedExchangeKind = exchangeKind
        continue
      }
      if (hasOtherSendAction) continue
      if (hasResumeHint) {
        sawAmbiguousUnstructuredResumeDialog = true
        missingStructureReason = 'malformed_dialog_button'
      }
      continue
    }

    if (!isStaff) {
      const exchangeKind = detectNonResumeExchangeKind(dialogText)
      if (exchangeKind && !detectedExchangeKind) {
        detectedExchangeKind = exchangeKind
      }
    }
  }

  if (unsettledOffers.length > 0 && !sawAmbiguousUnstructuredResumeDialog) {
    if (!expectedApplyId) {
      const distinctApplyIds = new Set(
        unsettledOffers.map((item) => item.offer.matchedApplyId).filter((v): v is string => Boolean(v))
      )
      if (distinctApplyIds.size > 1) {
        return {
          status: 'insufficient_evidence',
          offer: null,
          reason: 'ambiguous_cross_application_offers',
          nonResumeExchangeKind: null,
          matchedMessageIndex: null,
          hasPendingAttachment: true
        }
      }
    }
    const chosen = unsettledOffers[0]!
    return {
      status: 'valid',
      offer: { ...chosen.offer, matchedMessageIndex: chosen.index },
      reason: 'valid_resume_offer',
      nonResumeExchangeKind: null,
      matchedMessageIndex: chosen.index,
      hasPendingAttachment: true,
      hasVisibleResumeOfferClue: true
    }
  }

  if (crossApplicationOfferSeen) {
    return {
      status: 'insufficient_evidence',
      offer: null,
      reason: 'cross_application_offer_mismatch',
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null,
      hasVisibleResumeOfferClue
    }
  }

  if (sawAmbiguousUnstructuredResumeDialog) {
    return {
      status: 'insufficient_evidence',
      offer: null,
      reason: missingStructureReason,
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null,
      hasVisibleResumeOfferClue
    }
  }

  if (sawSettledOffer) {
    return {
      status: 'invalid',
      offer: null,
      reason: 'settled_by_staff',
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null,
      hasVisibleResumeOfferClue
    }
  }

  if (detectedExchangeKind) {
    return {
      status: 'invalid',
      offer: null,
      reason: 'non_resume_exchange_dialog',
      nonResumeExchangeKind: detectedExchangeKind,
      matchedMessageIndex: null,
      hasVisibleResumeOfferClue
    }
  }

  return {
    status: 'invalid',
    offer: null,
    reason: 'no_resume_accept_dialog',
    nonResumeExchangeKind: null,
    matchedMessageIndex: null,
    hasVisibleResumeOfferClue
  }
}

function findExactOfferMessageIndex(
  messages: readonly unknown[],
  offer: BossPendingResumeAcceptOffer,
  expectedUid: string
): number | null {
  if (!Array.isArray(messages) || messages.length === 0) return null
  if (
    typeof offer.matchedMessageIndex === 'number' &&
    Number.isInteger(offer.matchedMessageIndex) &&
    offer.matchedMessageIndex >= 0 &&
    offer.matchedMessageIndex < messages.length
  ) {
    return offer.matchedMessageIndex
  }
  const targetMid = offer.matchedMid || offer.matchedMessageId || offer.mid
  const midMatches: number[] = []
  const resumeIdMatches: number[] = []
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const raw = messages[idx]
    const extracted = extractStrictBossResumeAcceptOfferFromMessage(raw, expectedUid)
    if (!extracted) continue
    const extMid = extracted.matchedMid || extracted.matchedMessageId || extracted.mid
    if (targetMid && extMid && extMid === targetMid) {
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
