#!/usr/bin/env node
/**
 * Controlled personal-web CLI entrypoint for `@beisen` diagnostics & read-only protocol operations.
 * Consumes ONLY the local 0600 one-way snapshot synced from DSH Desktop (`persist:dsh-recruit-beisen`).
 * Never writes cookies back to the browser and never prints raw cookies or `quark_s` signatures.
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const distModuleUrl = pathToFileURL(
  path.resolve(here, '..', 'dist', 'host', 'services', 'beisen-web-protocol-service.js')
).href

function parseFlag(args, flag) {
  const eq = args.find((a) => a.startsWith(`${flag}=`))
  if (eq) return eq.slice(flag.length + 1)
  const idx = args.indexOf(flag)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return undefined
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0] ?? 'help'
  const rest = argv.slice(1)

  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(
      JSON.stringify(
        {
          ok: true,
          usage: [
            'recruit-beisen-web status [--no-live]',
            'recruit-beisen-web search-screener --keyword <姓名>',
            'recruit-beisen-web history --apply-id <GUID>',
            'recruit-beisen-web preflight --apply-id <GUID> --applicant-id <GUID> --process-id <GUID> --phase-id <GUID> --job-code <CODE> --screener-id <NUM> --screener-name <NAME>'
          ],
          note: '业务筛选提交（FilterResumeOperate）受控于 DSH 原生工具 recruit_beisen_web_screen_candidate，CLI 入口仅提供只读验明与预检。'
        },
        null,
        2
      )
    )
    return
  }

  const { BeisenWebProtocolService, redactBeisenWebText } = await import(distModuleUrl)
  const sessionPath = parseFlag(rest, '--session-file')
  const service = new BeisenWebProtocolService({
    ...(sessionPath ? { sessionFilePath: sessionPath } : {})
  })

  try {
    if (command === 'status') {
      await service.hydrateFromDisk()
      if (rest.includes('--no-live')) {
        console.log(JSON.stringify({ ok: true, personalWeb: service.getStatus() }, null, 2))
        return
      }
      const res = await service.verifyLive()
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 2
      return
    }

    if (command === 'search-screener') {
      const keyword = parseFlag(rest, '--keyword')
      if (!keyword) throw new Error('MISSING_ARG: --keyword 不能为空')
      const res = await service.searchScreener(keyword)
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 2
      return
    }

    if (command === 'history') {
      const applyId = parseFlag(rest, '--apply-id')
      if (!applyId) throw new Error('MISSING_ARG: --apply-id 不能为空')
      const res = await service.getScreeningHistory(applyId)
      console.log(JSON.stringify(res, null, 2))
      if (!res.ok) process.exitCode = 2
      return
    }

    if (command === 'preflight') {
      const applyId = parseFlag(rest, '--apply-id') ?? ''
      const applicantId = parseFlag(rest, '--applicant-id') ?? ''
      const processId = parseFlag(rest, '--process-id') ?? ''
      const phaseId = parseFlag(rest, '--phase-id') ?? ''
      const jobCode = parseFlag(rest, '--job-code') ?? ''
      const screenerUserId = Number(parseFlag(rest, '--screener-id') ?? '')
      const screenerName = parseFlag(rest, '--screener-name') ?? ''
      const filterPostscript = parseFlag(rest, '--postscript')
      const res = await service.preflightScreening({
        applyId,
        applicantId,
        processId,
        phaseId,
        jobCode,
        screenerUserId,
        screenerName,
        ...(filterPostscript !== undefined ? { filterPostscript } : {})
      })
      console.log(JSON.stringify({ ok: true, preflight: res.preview, ready: res.ready }, null, 2))
      return
    }

    throw new Error(`UNKNOWN_COMMAND: ${command}`)
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'CLI_ERROR'
    const message = redactBeisenWebText(err instanceof Error ? err.message : String(err))
    console.error(JSON.stringify({ ok: false, errorCode: code, message }))
    process.exitCode = 1
  }
}

void main()
