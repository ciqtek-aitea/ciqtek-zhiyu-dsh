#!/usr/bin/env node
/**
 * 仓库根目录快捷入口：转发至 packages/dsh-plugin-recruiting/bin/zhiyu-update-cli.mjs
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const target = path.resolve(here, '..', 'packages', 'dsh-plugin-recruiting', 'bin', 'zhiyu-update-cli.mjs')
const res = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(res.status ?? 1)
