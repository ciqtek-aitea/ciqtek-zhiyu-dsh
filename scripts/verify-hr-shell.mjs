// Build-time read only. Repacking an older app with a new suite does not update the shell.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

function verifySignature(file) {
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=1', file], {
    stdio: 'inherit', env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
  })
}

// The ASAR can be intact even when an unsealed suite was added after signing.
verifySignature(path.resolve(process.argv[2]))

const resources = path.join(process.argv[2], 'Contents/Resources')
// Files in Resources are sealed as data. Verify the native code there independently.
const suite = path.join(resources, 'bundled-recruiting-suite')
if (fs.existsSync(suite)) {
  const root = fs.realpathSync(suite)
  for (const entry of fs.readdirSync(suite, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name)
    if (entry.isSymbolicLink()) {
      if (!fs.realpathSync(file).startsWith(root + path.sep)) throw Error(`External suite link: ${file}`)
      continue
    }
    if (!entry.isFile()) continue
    if (file === path.join(suite, 'commission-runtime', 'uv') || /\.(?:node|dylib|so)$/.test(entry.name)) {
      verifySignature(file)
    }
  }
  const manifestPath = path.join(suite, 'suite-manifest.json')
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (manifest.botsStartupGuard === 1) {
      const botsDir = path.join(suite, 'plugins', '@kadaliao', 'dsh-bots')
      const botsPkg = JSON.parse(fs.readFileSync(path.join(botsDir, 'package.json'), 'utf8'))
      const botsIndex = path.join(botsDir, 'index.js')
      const GUARDED_BOTS = 'ef17e7814f1bc02d922847cea1b15e06e526d6ed8b58873a0704e6e16865131f'
      if (botsPkg.version !== '0.24.2' || !fs.lstatSync(botsIndex).isFile() ||
          createHash('sha256').update(fs.readFileSync(botsIndex)).digest('hex') !== GUARDED_BOTS) {
        throw Error('Bundled @kadaliao/dsh-bots failed 0.24.2 guarded digest check')
      }
    }
    if (manifest.botsLocalLock === 1) {
      const embeddedZod = path.join(suite, 'plugins', '@ciqtek', 'dsh-plugin-recruiting', 'node_modules', 'zod', 'package.json')
      if (!fs.existsSync(embeddedZod) || !fs.lstatSync(embeddedZod).isFile()) {
        throw Error('Bundled recruiting plugin is missing embedded node_modules/zod')
      }
    }
  }
}

const locked = JSON.parse(fs.readFileSync(new URL('../patches/UPSTREAM_REF.json', import.meta.url)))
const archive = fs.openSync(path.join(resources, 'app.asar'), 'r')
function bytes(offset, length) {
  if (!Number.isSafeInteger(length) || length < 1 || length > 64 * 1024 * 1024) throw Error('Invalid ASAR size')
  const data = Buffer.alloc(length)
  if (fs.readSync(archive, data, 0, length, offset) !== length) throw Error('Incomplete ASAR')
  return data
}
try {
  const header = bytes(0, 16)
  const index = JSON.parse(bytes(16, header.readUInt32LE(12)))
  function read(name) {
    const entry = name.split('/').reduce((parent, key) => parent.files[key], index)
    const data = bytes(8 + header.readUInt32LE(4) + Number(entry.offset), entry.size)
    if (entry.integrity && createHash('sha256').update(data).digest('hex') !== entry.integrity.hash) {
      throw Error('ASAR integrity mismatch')
    }
    return data.toString()
  }
  const pkg = JSON.parse(read('package.json'))
  const main = read(pkg.main)
  if (pkg.version !== locked.version || pkg.dshBuildCommit !== locked.commitSha ||
      !['bootstrap-hr-desktop.mjs', '--desktop-start', 'DSH_RECRUITING_APPROVED_FOLDERS'].every(s => main.includes(s))) {
    throw Error(`Desktop ${pkg.version} (${pkg.dshBuildCommit}) lacks the verified startup guard. Rebuild the locked shell with patches/dsh-desktop-recruiting-bridge.patch.`)
  }
} finally {
  fs.closeSync(archive)
}
