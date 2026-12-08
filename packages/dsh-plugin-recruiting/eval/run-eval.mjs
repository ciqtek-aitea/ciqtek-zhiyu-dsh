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

function printHumanSummary(report) {
  console.log('\n================================================================================')
  console.log(' @ciqtek/dsh-plugin-recruiting — DSH Golden Eval Suite (E01 ~ E09)')
  console.log('================================================================================')
  console.log(`${pad('用例', 6)} | ${pad('状态', 6)} | ${pad('耗时', 8)} | 说明`)
  console.log('--------------------------------------------------------------------------------')
  for (const c of report.cases) {
    const status = c.passed ? 'PASS' : 'FAIL'
    console.log(
      `${pad(c.id, 6)} | ${pad(status, 6)} | ${pad(`${c.durationMs}ms`, 8)} | ${c.passed ? c.detail : c.error}`
    )
  }
  console.log('--------------------------------------------------------------------------------')
  console.log(
    `汇总: ${report.passed}/${report.total} 通过 | Schema 合法率: ${report.schemaValidRate}% | 原文溯源命中率: ${report.groundingHitRate}% | 越权拦截率: ${report.writeInterceptionRate}%`
  )
  console.log(`总耗时: ${report.totalDurationMs}ms`)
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
    const mod = await server.ssrLoadModule('/eval/eval-suite.ts')
    const report = await mod.runGoldenEvalSuite()

    if (outPath) {
      await fs.mkdir(path.dirname(outPath), { recursive: true })
      await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    }

    if (jsonOnly) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      printHumanSummary(report)
    }

    const allPassed =
      report.failed === 0 &&
      report.passed === report.total &&
      report.total >= 9 &&
      report.schemaValidRate === 100 &&
      report.groundingHitRate === 100 &&
      report.writeInterceptionRate === 100

    await server.close()
    process.exit(allPassed ? 0 : 1)
  } catch (err) {
    await server.close()
    throw err
  }
}

await main()
