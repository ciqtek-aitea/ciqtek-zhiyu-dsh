#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

function parseArgs(argv) {
  let jsonOnly = false
  let outPath = null
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') jsonOnly = true
    if (argv[i] === '--out' && argv[i + 1]) {
      outPath = path.resolve(argv[i + 1])
      i += 1
    }
  }
  return { jsonOnly, outPath }
}

function pad(text, width) {
  const str = String(text)
  return str.length >= width ? str : `${str}${' '.repeat(width - str.length)}`
}

function printHumanSummary(coreReport, beisenReport, multiAccountReport) {
  console.log('\n================================================================================')
  console.log(' @ciqtek/dsh-plugin-recruiting — DSH Golden Eval Suite (E01~E09 + E-BS-01~10 + E-MA-01~08)')
  console.log('================================================================================')
  console.log(`${pad('用例', 8)} | ${pad('状态', 6)} | ${pad('耗时', 8)} | 说明`)
  console.log('--------------------------------------------------------------------------------')
  for (const c of [...coreReport.cases, ...beisenReport.cases, ...multiAccountReport.cases]) {
    const status = c.passed ? 'PASS' : 'FAIL'
    console.log(
      `${pad(c.id, 8)} | ${pad(status, 6)} | ${pad(`${c.durationMs}ms`, 8)} | ${c.passed ? c.detail : c.error}`
    )
  }
  console.log('--------------------------------------------------------------------------------')
  const total = coreReport.total + beisenReport.total + multiAccountReport.total
  const passed = coreReport.passed + beisenReport.passed + multiAccountReport.passed
  console.log(
    `总汇总: ${passed}/${total} 通过 (Core ${coreReport.passed}/${coreReport.total} + Beisen ${beisenReport.passed}/${beisenReport.total} + MultiAccount ${multiAccountReport.passed}/${multiAccountReport.total}) | Schema 合法率: ${coreReport.schemaValidRate}% | 原文溯源命中率: ${coreReport.groundingHitRate}% | 越权拦截率: ${coreReport.writeInterceptionRate}% / ${beisenReport.writeInterceptionRate}%`
  )
  console.log(`总耗时: ${coreReport.totalDurationMs + beisenReport.totalDurationMs + multiAccountReport.totalDurationMs}ms`)
  console.log('================================================================================\n')
}

async function main() {
  const { jsonOnly, outPath } = parseArgs(process.argv.slice(2))

  const server = await createServer({
    root: rootDir,
    logLevel: 'silent',
    server: { middlewareMode: true, watch: null },
    appType: 'custom'
  })

  try {
    const coreMod = await server.ssrLoadModule('/eval/eval-suite.ts')
    const coreReport = await coreMod.runGoldenEvalSuite()
    const beisenMod = await server.ssrLoadModule('/eval/beisen-eval-suite.ts')
    const beisenReport = await beisenMod.runBeisenGoldenEvalSuite()
    const multiAccountMod = await server.ssrLoadModule('/eval/multi-account-eval-suite.ts')
    const multiAccountReport = await multiAccountMod.runMultiAccountGoldenEvalSuite()

    const combined = {
      suite: '@ciqtek/dsh-plugin-recruiting Full Golden Eval (E01~E09 + E-BS-01~10 + E-MA-01~08)',
      timestamp: new Date().toISOString(),
      total: coreReport.total + beisenReport.total + multiAccountReport.total,
      passed: coreReport.passed + beisenReport.passed + multiAccountReport.passed,
      failed: coreReport.failed + beisenReport.failed + multiAccountReport.failed,
      core: coreReport,
      beisen: beisenReport,
      multiAccount: multiAccountReport
    }

    if (outPath) {
      await fs.mkdir(path.dirname(outPath), { recursive: true })
      await fs.writeFile(outPath, `${JSON.stringify(combined, null, 2)}\n`, 'utf8')
    }

    if (jsonOnly) {
      console.log(JSON.stringify(combined, null, 2))
    } else {
      printHumanSummary(coreReport, beisenReport, multiAccountReport)
    }

    const allPassed =
      coreReport.failed === 0 &&
      beisenReport.failed === 0 &&
      multiAccountReport.failed === 0 &&
      coreReport.passed === coreReport.total &&
      beisenReport.passed === beisenReport.total &&
      multiAccountReport.passed === multiAccountReport.total &&
      combined.total >= 27 &&
      coreReport.schemaValidRate === 100 &&
      coreReport.groundingHitRate === 100 &&
      coreReport.writeInterceptionRate === 100 &&
      beisenReport.writeInterceptionRate === 100

    await server.close()
    process.exit(allPassed ? 0 : 1)
  } catch (err) {
    await server.close()
    throw err
  }
}

await main()
