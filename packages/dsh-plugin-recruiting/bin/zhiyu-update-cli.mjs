#!/usr/bin/env node
/**
 * zhiyu-update-cli — 一键检查或原子更新知遇 AI 招聘内嵌四平台协议 CLI（liepin/boss/zhilian/51job）。
 *
 * 用法：
 *   zhiyu-update-cli                       # 从默认团队源（ciqtek-aitea/recruiting-skills#cli-dev）拉取并原子更新
 *   zhiyu-update-cli --check               # 仅检查当前 CLI 来源、版本、Commit 与 4 平台就绪状态
 *   zhiyu-update-cli --branch main         # 指定分支更新
 *   zhiyu-update-cli --repo <git-url>      # 指定仓库地址更新
 *   zhiyu-update-cli --source <local-dir>  # 从本地目录离线更新
 *   zhiyu-update-cli --reset-bundled       # 清除用户更新层，回退至安装包自带的内嵌四平台 CLI
 *   zhiyu-update-cli --workspace <dir>     # 指定 HR 工作区（默认 ~/.local/share/zhiyu-workbench）
 *   zhiyu-update-cli --json                # 输出机器可读 JSON
 */

import fsSync from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CliRuntimeManager,
  ConfigStore,
  resolveActiveRecruitingSkillsPathSync
} from '../dist/host/index.js'

function printHelp() {
  console.log(`zhiyu-update-cli — 知遇 AI 招聘四平台协议 CLI 一键更新工具

用法:
  zhiyu-update-cli [选项]

选项:
  --check                 仅检查当前 CLI 来源、Commit、Node 24 与 4 平台就绪状态（不修改文件）
  --branch <name>         指定更新分支（默认跟随当前清单或 cli-dev）
  --repo <url>            指定 Git 仓库地址（默认 https://github.com/ciqtek-aitea/recruiting-skills.git）
  --source <local-dir>    从本机目录离线更新（自动剔除测试/文档并做 4 平台冒烟校验）
  --reset-bundled         清除用户更新层，恢复安装包自带的内嵌四平台 CLI
  --workspace <dir>       指定 HR 工作区目录（默认 ~/.local/share/zhiyu-workbench）
  --json                  以 JSON 格式输出结果
  -h, --help              显示帮助
`)
}

function parseArgs(argv) {
  const opts = {
    check: false,
    resetToBundled: false,
    json: false,
    help: false,
    branch: undefined,
    repoUrl: undefined,
    sourceDir: undefined,
    workspace: undefined
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--check' || arg === 'status') {
      opts.check = true
    } else if (arg === '--reset-bundled') {
      opts.resetToBundled = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--branch' && argv[i + 1]) {
      opts.branch = argv[++i]
    } else if (arg === '--repo' && argv[i + 1]) {
      opts.repoUrl = argv[++i]
    } else if (arg === '--source' && argv[i + 1]) {
      opts.sourceDir = argv[++i]
    } else if (arg === '--workspace' && argv[i + 1]) {
      opts.workspace = argv[++i]
    } else {
      throw new Error(`未知参数: ${arg}（运行 zhiyu-update-cli --help 查看用法）`)
    }
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const configStore = new ConfigStore({
    ...(opts.workspace ? { hrWorkspace: opts.workspace } : {})
  })
  let savedConfigPath = null
  let savedNodeBin = ''
  try {
    const cfg = await configStore.getConfig()
    savedConfigPath = cfg.recruitingSkillsPath
    savedNodeBin = cfg.nodeBinaryPath || ''
  } catch {
    // No existing config yet
  }

  let activePath = resolveActiveRecruitingSkillsPathSync({
    savedConfigPath,
    hrWorkspace: configStore.getHrWorkspace()
  }).path

  const manager = new CliRuntimeManager({
    configStore,
    getActivePath: () => activePath,
    getNodeBinaryPath: () => savedNodeBin || 'node',
    onCliPathUpdated: (nextPath) => {
      activePath = nextPath
    }
  })

  if (opts.check) {
    const status = await manager.getStatus()
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2))
      return
    }
    console.log('=== 知遇 AI 招聘 · 四平台协议 CLI 状态 ===')
    console.log(`来源:        ${status.source}`)
    console.log(`当前路径:    ${status.activePath}`)
    console.log(`版本 / SHA:  ${status.manifest?.version ?? 'unknown'} @ ${status.manifest?.commitSha ?? 'unknown'} (${status.manifest?.branch ?? status.defaultBranch})`)
    console.log(`Node 运行时: ${status.nodeVersion ?? 'unknown'} (${status.nodeBinaryPath})`)
    console.log(`四平台就绪:  ${status.allPlatformsReady ? '4/4 全部就绪' : '存在缺失'}`)
    for (const [p, info] of Object.entries(status.platforms)) {
      console.log(`  - ${p.padEnd(7)}: ${info.ok ? 'OK' : 'MISSING'} (${info.entryPath})`)
    }
    console.log(`一键更新:    ${status.updateCommand}`)
    return
  }

  if (!opts.json) {
    console.log(
      opts.resetToBundled
        ? '[zhiyu-update-cli] 正在恢复安装包自带的内嵌四平台 CLI…'
        : `[zhiyu-update-cli] 正在更新四平台协议 CLI（${opts.sourceDir ? `本地源: ${opts.sourceDir}` : `${opts.repoUrl || 'ciqtek-aitea/recruiting-skills'}#${opts.branch || 'cli-dev'}`}）…`
    )
  }

  const result = await manager.updateCli({
    repoUrl: opts.repoUrl,
    branch: opts.branch,
    sourceDir: opts.sourceDir,
    resetToBundled: opts.resetToBundled
  })

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }

  console.log(
    `[zhiyu-update-cli] 完成 (${result.action})，耗时 ${result.durationMs}ms：`
  )
  console.log(`  生效路径: ${result.activePath}`)
  console.log(`  版本变化: ${result.previousCommitSha ?? 'none'} -> ${result.commitSha ?? 'unknown'} (${result.branch ?? 'n/a'})`)
  console.log(`  冒烟校验: ${result.verifiedPlatforms.join(', ')} (4/4 通过)`)
  console.log('  提示: 如客户端已打开，下次工具调用或刷新即自动使用新 CLI（无需手动配置路径）。')
}

let isDirectRun = false
if (process.argv[1]) {
  try {
    isDirectRun =
      fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    isDirectRun = path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  }
}

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[zhiyu-update-cli] 失败: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
