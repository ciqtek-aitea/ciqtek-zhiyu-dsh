// Build-time read only. Repacking an older app with a new suite does not update the shell.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const resources = path.join(process.argv[2], 'Contents/Resources')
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
