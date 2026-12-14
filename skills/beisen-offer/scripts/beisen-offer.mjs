#!/usr/bin/env node
/**
 * Standalone Beisen Personal-Web Offer Lifecycle CLI (Codex / Hermes / DSH universal).
 * Zero external npm dependencies (pure Node 20+/24 ESM).
 *
 * Exit codes:
 *   0 = success
 *   1 = generic/usage error
 *   2 = auth expired / identity mismatch / Quark drift
 *   3 = HITL-2 confirmation required / hash mismatch / preflight / anti-bypass / duplicate blocked
 *   4 = outcome_unknown (network timeout/disconnect — NEVER retry blindly, read back first!)
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { BeisenOfferProtocolClient } from './lib/offer-protocol.mjs'
import { BeisenOfferError } from './lib/quark.mjs'
import { redactText } from './lib/redact.mjs'
import { defaultBeisenSessionPath, importBeisenCookiesToFile } from './lib/session.mjs'

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positionals.push(arg)
      continue
    }
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 2) {
      flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1)
    } else {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    }
  }
  return { positionals, flags }
}

async function readJsonFile(filePath) {
  if (!filePath) return {}
  const raw = await fs.readFile(path.resolve(String(filePath)), 'utf8')
  return JSON.parse(raw)
}

async function readStdinText() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function usagePayload() {
  return {
    ok: true,
    cli: 'beisen-offer',
    exitCodes: {
      0: 'success',
      1: 'usage/general error',
      2: 'auth expired / identity mismatch / quark drift',
      3: 'HITL-2 confirmation required / hash mismatch / preflight / duplicate blocked',
      4: 'outcome_unknown (timeout/network drop — NEVER retry, read back first)'
    },
    commands: [
      'beisen-offer status [--session-file <path>]',
      'beisen-offer auth import-cookies --from-stdin [--session-file <path>] [--tenant-id <num>] [--operator-user-id <num>]',
      'beisen-offer locate --candidate-code <C00...>',
      'beisen-offer meta --offer-type <social|campus|intern|parttime> [--apply-id <GUID>] [--applicant-id <GUID>] [--no-enums] [--no-templates]',
      'beisen-offer list --apply-id <GUID> --applicant-id <GUID> [--with-comm] [--with-approval]',
      'beisen-offer get --offer-id <GUID> [--view <edit|send|approval|status>] [--offer-type <...>]',
      'beisen-offer draft create --offer-type <...> --apply-id <GUID> --applicant-id <GUID> [--fields-file <json>] [--fields-json <json>] [--execute --purpose <text>]',
      'beisen-offer draft update --offer-id <GUID> [--offer-type <...>] [--fields-file <json>] [--fields-json <json>] [--execute --purpose <text>]',
      'beisen-offer draft delete --offer-id <GUID> [--apply-id <GUID> --applicant-id <GUID>] [--execute --purpose <text>]',
      'beisen-offer preview --offer-id <GUID> [--template-code <code>] [--language <zh_CN>] [--pdf-template <code>] [--no-pdf]',
      'beisen-offer approver-predict --offer-id <GUID> [--offer-type <...>] [--fields-file <json>]',
      'beisen-offer approve submit|revoke|urge|transfer --offer-id <GUID> [--approval-object-id <GUID>] [--execute --confirmed-by-user --confirm-hash <16hex> --purpose <text>]',
      'beisen-offer send --offer-id <GUID> --template-code <code> [--notify-types <1,2>] [--resend] [--execute --confirmed-by-user --confirm-hash <16hex> --purpose <text>]',
      'beisen-offer void --offer-id <GUID> --reason <text> [--execute --confirmed-by-user --confirm-hash <16hex> --purpose <text>]',
      'beisen-offer status-transfer --offer-id <GUID> --status <3|4|5|6> [--entry-date <YYYY-MM-DD>] [--refuse-reason-id <GUID>] [--reason <text>] [--execute --confirmed-by-user --confirm-hash <16hex> --purpose <text>]',
      'beisen-offer stage-transfer --apply-id <GUID> --applicant-id <GUID> --target-phase-id <GUID> [--process-id <GUID>] [--before-phase-id <GUID>] [--before-status-id <GUID>] [--target-status-id <GUID>] [--execute --confirmed-by-user --confirm-hash <16hex> --purpose <text>]'
    ]
  }
}

async function resolveFieldsFromFlags(flags) {
  if (flags['fields-file']) {
    return readJsonFile(flags['fields-file'])
  }
  if (typeof flags['fields-json'] === 'string' && flags['fields-json'].trim()) {
    return JSON.parse(flags['fields-json'])
  }
  return {}
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const { positionals, flags } = parseArgs(argv)
  const cmd = positionals[0] || 'help'
  const sub = positionals[1] || ''

  if (cmd === 'help' || flags.help || flags.h) {
    return { exitCode: 0, payload: usagePayload() }
  }

  if (cmd === 'auth' && sub === 'import-cookies') {
    const rawText = flags['from-stdin']
      ? await (deps.readStdin ?? readStdinText)()
      : flags.file
        ? await fs.readFile(path.resolve(String(flags.file)), 'utf8')
        : ''
    if (!rawText.trim()) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        '请通过 --from-stdin 或 --file <json> 传入 italent.cn Cookie 数组 JSON。'
      )
    }
    const parsed = JSON.parse(rawText)
    const rawCookies = Array.isArray(parsed) ? parsed : parsed.cookies
    const targetFile =
      typeof flags['session-file'] === 'string'
        ? flags['session-file']
        : defaultBeisenSessionPath()
    const res = await importBeisenCookiesToFile({
      filePath: targetFile,
      rawCookies,
      userAgent: typeof flags['user-agent'] === 'string' ? flags['user-agent'] : undefined,
      identity: {
        tenantId: flags['tenant-id'] ? Number(flags['tenant-id']) : parsed.identity?.tenantId,
        operatorUserId: flags['operator-user-id']
          ? Number(flags['operator-user-id'])
          : parsed.identity?.operatorUserId,
        operatorName: parsed.identity?.operatorName ?? null
      }
    })
    return { exitCode: 0, payload: { ok: true, imported: res } }
  }

  const client =
    deps.client ??
    new BeisenOfferProtocolClient({
      ...(typeof flags['session-file'] === 'string' ? { sessionFilePath: flags['session-file'] } : {}),
      ...(typeof flags['ledger-dir'] === 'string' ? { ledgerDir: flags['ledger-dir'] } : {})
    })

  if (cmd === 'status') {
    const res = await client.getStatus()
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'locate') {
    const res = await client.locateCandidate({ candidateCode: flags['candidate-code'] })
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'apply-detail') {
    const res = await client.getApplyDetail({
      applyId: flags['apply-id'],
      applicantId: flags['applicant-id']
    })
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'meta') {
    const res = await client.getMeta({
      offerType: flags['offer-type'] || 'intern',
      applyId: typeof flags['apply-id'] === 'string' ? flags['apply-id'] : undefined,
      applicantId: typeof flags['applicant-id'] === 'string' ? flags['applicant-id'] : undefined,
      withEnums: !flags['no-enums'],
      withTemplates: !flags['no-templates'],
      withPrintTemplates: !flags['no-print-templates']
    })
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'list') {
    const res = await client.listOffers({
      applyId: flags['apply-id'],
      applicantId: flags['applicant-id'],
      includeCommunications: Boolean(flags['with-comm']),
      includeApprovalRecords: Boolean(flags['with-approval'])
    })
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'get') {
    const res = await client.getOffer({
      offerId: flags['offer-id'],
      view: typeof flags.view === 'string' ? flags.view : 'edit',
      offerType: typeof flags['offer-type'] === 'string' ? flags['offer-type'] : undefined
    })
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'draft') {
    const execute = Boolean(flags.execute) && !flags.preview
    const purpose = typeof flags.purpose === 'string' ? flags.purpose : ''
    if (sub === 'create') {
      const fields = await resolveFieldsFromFlags(flags)
      const res = await client.createDraft({
        offerType: flags['offer-type'],
        applyId: flags['apply-id'],
        applicantId: flags['applicant-id'],
        fields,
        execute,
        purpose
      })
      return { exitCode: 0, payload: res }
    }
    if (sub === 'update') {
      const fields = await resolveFieldsFromFlags(flags)
      const res = await client.updateDraft({
        offerId: flags['offer-id'],
        offerType: typeof flags['offer-type'] === 'string' ? flags['offer-type'] : 'intern',
        fields,
        execute,
        purpose
      })
      return { exitCode: 0, payload: res }
    }
    if (sub === 'delete') {
      const res = await client.deleteDraft({
        offerId: flags['offer-id'],
        applyId: typeof flags['apply-id'] === 'string' ? flags['apply-id'] : undefined,
        applicantId: typeof flags['applicant-id'] === 'string' ? flags['applicant-id'] : undefined,
        execute,
        purpose
      })
      return { exitCode: 0, payload: res }
    }
    throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `未知 draft 子命令：${sub}`)
  }

  if (cmd === 'preview') {
    const res = await client.previewOffer({
      offerId: flags['offer-id'],
      templateCode:
        typeof flags['template-code'] === 'string'
          ? flags['template-code']
          : 'TenantBase.202605191421492722',
      language: typeof flags.language === 'string' ? flags.language : 'zh_CN',
      pdfTemplateCode:
        typeof flags['pdf-template'] === 'string' ? flags['pdf-template'] : 'OfferSocialRecruitment',
      generatePdf: !flags['no-pdf']
    })
    return { exitCode: 0, payload: res }
  }

  if (cmd === 'approver-predict') {
    const fields = await resolveFieldsFromFlags(flags)
    const res = await client.predictApprovers({
      offerId: flags['offer-id'],
      offerType: typeof flags['offer-type'] === 'string' ? flags['offer-type'] : 'intern',
      fields
    })
    return { exitCode: 0, payload: res }
  }

  // Tier 2 HITL-2 actions
  const execute = Boolean(flags.execute) && !flags.preview
  const confirmedByUser = Boolean(flags['confirmed-by-user']) || Boolean(flags['confirm-hash'])
  const confirmationHash = typeof flags['confirm-hash'] === 'string' ? flags['confirm-hash'] : ''
  const purpose = typeof flags.purpose === 'string' ? flags.purpose : ''

  if (cmd === 'approve') {
    const actionMap = {
      submit: 'submit_approval',
      revoke: 'revoke_approval',
      urge: 'urge_approval',
      transfer: 'transfer_approval'
    }
    const action = actionMap[sub]
    if (!action) {
      throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `未知 approve 子命令：${sub}`)
    }
    const fields = await resolveFieldsFromFlags(flags)
    const res = await client.runTier2Action({
      action,
      offerId: flags['offer-id'],
      offerType: typeof flags['offer-type'] === 'string' ? flags['offer-type'] : undefined,
      approvalObjectId: flags['approval-object-id'],
      fields,
      execute,
      confirmedByUser,
      confirmationHash,
      purpose
    })
    return { exitCode: res.mode === 'hitl_blocked' ? 3 : 0, payload: res }
  }

  if (cmd === 'send') {
    const fields = await resolveFieldsFromFlags(flags)
    const res = await client.runTier2Action({
      action: flags.resend ? 'resend_offer' : 'send_offer',
      offerId: flags['offer-id'],
      templateCode: flags['template-code'],
      notifyTypes: flags['notify-types'] ?? '1',
      notifyLanguage: typeof flags.language === 'string' ? flags.language : 'zh_CN',
      fields,
      execute,
      confirmedByUser,
      confirmationHash,
      purpose
    })
    return { exitCode: res.mode === 'hitl_blocked' ? 3 : 0, payload: res }
  }

  if (cmd === 'void') {
    const res = await client.runTier2Action({
      action: 'void_offer',
      offerId: flags['offer-id'],
      reason: flags.reason,
      execute,
      confirmedByUser,
      confirmationHash,
      purpose
    })
    return { exitCode: res.mode === 'hitl_blocked' ? 3 : 0, payload: res }
  }

  if (cmd === 'status-transfer') {
    const fields = await resolveFieldsFromFlags(flags)
    const res = await client.runTier2Action({
      action: 'transfer_offer_status',
      offerId: flags['offer-id'],
      status: flags.status,
      entryDate: typeof flags['entry-date'] === 'string' ? flags['entry-date'] : undefined,
      refuseReasonId:
        typeof flags['refuse-reason-id'] === 'string' ? flags['refuse-reason-id'] : undefined,
      reason: typeof flags.reason === 'string' ? flags.reason : undefined,
      fields,
      execute,
      confirmedByUser,
      confirmationHash,
      purpose
    })
    return { exitCode: res.mode === 'hitl_blocked' ? 3 : 0, payload: res }
  }

  if (cmd === 'stage-transfer') {
    const res = await client.runTier2Action({
      action: 'enter_official_hire',
      applyId: flags['apply-id'],
      applicantId: flags['applicant-id'],
      targetPhaseId: flags['target-phase-id'],
      targetStatusId:
        typeof flags['target-status-id'] === 'string' ? flags['target-status-id'] : undefined,
      processId: typeof flags['process-id'] === 'string' ? flags['process-id'] : undefined,
      beforePhaseId:
        typeof flags['before-phase-id'] === 'string' ? flags['before-phase-id'] : undefined,
      beforeStatusId:
        typeof flags['before-status-id'] === 'string' ? flags['before-status-id'] : undefined,
      reason: typeof flags.reason === 'string' ? flags.reason : undefined,
      execute,
      confirmedByUser,
      confirmationHash,
      purpose
    })
    return { exitCode: res.mode === 'hitl_blocked' ? 3 : 0, payload: res }
  }

  throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `未知命令：${cmd}`)
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)

if (isDirectRun) {
  runCli()
    .then(({ exitCode, payload }) => {
      console.log(JSON.stringify(payload, null, 2))
      process.exitCode = exitCode
    })
    .catch((err) => {
      const code = err?.code || 'CLI_ERROR'
      const exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : 1
      const message = redactText(err instanceof Error ? err.message : String(err))
      const remediation = err?.remediation ? redactText(String(err.remediation)) : null
      console.error(JSON.stringify({ ok: false, errorCode: code, message, remediation }, null, 2))
      process.exitCode = exitCode
    })
}
