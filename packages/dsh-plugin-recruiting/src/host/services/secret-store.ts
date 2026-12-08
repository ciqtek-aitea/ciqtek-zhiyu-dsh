import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export interface SafeStorageAdapter {
  isEncryptionAvailable: () => boolean
  encryptString: (plainText: string) => Buffer
  decryptString: (encrypted: Buffer) => string
}

export interface StoredZhiyuCredential {
  origin: string
  token: string
  userId: string
  userName: string
  agentId: string
  role: 'admin' | 'member'
  expiresAt: string
}

interface SecretEnvelope {
  schemaVersion: 1
  encoding: 'safeStorage-base64' | 'private-file-0600'
  updatedAt: string
  entries: Record<string, string>
}

export type SecretStoreMode = 'file0600' | 'safeStorage' | 'memory'

export interface SecretStoreOptions {
  filePath?: string
  safeStorage?: SafeStorageAdapter
  mode?: SecretStoreMode
}

const SECRET_KEYS = {
  ZHIYU_CREDENTIAL: 'zhiyu.credential'
} as const

export function getDefaultSecretFilePath(): string {
  return path.join(os.homedir(), '.config', 'zhiyu', 'dsh-recruiting-secrets.json')
}

export function maskSecret(value: string | null | undefined): string | null {
  if (!value || !value.trim()) return null
  const trimmed = value.trim()
  if (trimmed.startsWith('sk_screening_')) {
    return `sk_screening_***${trimmed.slice(-4)}`
  }
  if (trimmed.length <= 8) {
    return '***'
  }
  return `${trimmed.slice(0, 4)}***${trimmed.slice(-4)}`
}

/**
 * Redacts sensitive tokens, cookies, and auth headers from logs and error messages.
 */
export function redactSecrets(text: string): string {
  if (!text) return text
  let output = text

  // Authorization / Bearer tokens
  output = output.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')

  // Zhiyu personal screening tokens
  output = output.replace(/\bsk_screening_[A-Za-z0-9._~+/=-]+/gi, 'sk_screening_[REDACTED]')

  // OpenAI-style API keys (sk-...)
  output = output.replace(/\bsk-(?!screening_)[A-Za-z0-9._~+/=-]{12,}/g, 'sk-[REDACTED]')

  // Cookie / query key=value pairs: UniqueKey=, XSRF-TOKEN=, lt_auth=, AccessToken=
  output = output.replace(
    /\b(UniqueKey|XSRF-TOKEN|lt_auth|AccessToken)\s*=\s*([^\s;,'"&}\]]+)/gi,
    '$1=[REDACTED]'
  )

  // HTTP header style: X-XSRF-TOKEN: <value> / AccessToken: <value>
  output = output.replace(
    /\b(X-XSRF-TOKEN|XSRF-TOKEN|AccessToken)\s*:\s*([^\s;,'"&}\]]+)/gi,
    '$1: [REDACTED]'
  )

  // JSON key/value style: "UniqueKey": "..." etc.
  output = output.replace(
    /("(?:UniqueKey|XSRF-TOKEN|lt_auth|AccessToken)"\s*:\s*")([^"]*)(")/gi,
    '$1[REDACTED]$3'
  )

  return output
}

export class SecretStore {
  private readonly mode: SecretStoreMode
  private readonly filePath: string | null
  private readonly safeStorage: SafeStorageAdapter | null
  private readonly memoryEntries = new Map<string, string>()

  constructor(options: SecretStoreOptions = {}) {
    if (options.mode) {
      this.mode = options.mode
    } else if (options.safeStorage) {
      this.mode = 'safeStorage'
    } else if (options.filePath) {
      this.mode = 'file0600'
    } else {
      this.mode = 'memory'
    }

    this.filePath =
      this.mode === 'memory' ? null : (options.filePath ?? getDefaultSecretFilePath())
    this.safeStorage = options.safeStorage ?? null
  }

  getBackend(): SecretStoreMode {
    return this.mode
  }

  getFilePath(): string | null {
    return this.filePath
  }

  async getZhiyuCredential(): Promise<StoredZhiyuCredential | null> {
    const raw = await this.getRaw(SECRET_KEYS.ZHIYU_CREDENTIAL)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as StoredZhiyuCredential
      if (!parsed || typeof parsed.token !== 'string' || !parsed.token) {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }

  async setZhiyuCredential(credential: StoredZhiyuCredential | null): Promise<void> {
    if (!credential) {
      await this.deleteRaw(SECRET_KEYS.ZHIYU_CREDENTIAL)
      return
    }
    await this.setRaw(SECRET_KEYS.ZHIYU_CREDENTIAL, JSON.stringify(credential))
  }

  async getSecretsStatus(): Promise<{
    zhiyuTokenPresent: boolean
    zhiyuTokenPreview: string | null
    backend: SecretStoreMode
  }> {
    const zhiyu = await this.getZhiyuCredential()
    return {
      zhiyuTokenPresent: Boolean(zhiyu?.token),
      zhiyuTokenPreview: maskSecret(zhiyu?.token),
      backend: this.mode
    }
  }

  private async getRaw(key: string): Promise<string | null> {
    if (this.mode === 'memory') {
      return this.memoryEntries.get(key) ?? null
    }
    const envelope = await this.readEnvelope()
    const stored = envelope.entries[key]
    if (!stored) return null

    if (this.mode === 'safeStorage') {
      if (!this.safeStorage?.isEncryptionAvailable()) {
        throw new Error('MACOS_KEYCHAIN_UNAVAILABLE')
      }
      return this.safeStorage.decryptString(Buffer.from(stored, 'base64'))
    }
    return stored
  }

  private async setRaw(key: string, plainText: string): Promise<void> {
    if (this.mode === 'memory') {
      this.memoryEntries.set(key, plainText)
      return
    }
    const envelope = await this.readEnvelope()
    if (this.mode === 'safeStorage') {
      if (!this.safeStorage?.isEncryptionAvailable()) {
        throw new Error('MACOS_KEYCHAIN_UNAVAILABLE')
      }
      envelope.encoding = 'safeStorage-base64'
      envelope.entries[key] = this.safeStorage.encryptString(plainText).toString('base64')
    } else {
      envelope.encoding = 'private-file-0600'
      envelope.entries[key] = plainText
    }
    envelope.updatedAt = new Date().toISOString()
    await this.writeEnvelope(envelope)
  }

  private async deleteRaw(key: string): Promise<void> {
    if (this.mode === 'memory') {
      this.memoryEntries.delete(key)
      return
    }
    const envelope = await this.readEnvelope()
    if (!(key in envelope.entries)) return
    delete envelope.entries[key]
    envelope.updatedAt = new Date().toISOString()
    await this.writeEnvelope(envelope)
  }

  private async readEnvelope(): Promise<SecretEnvelope> {
    const defaultEncoding =
      this.mode === 'safeStorage' ? 'safeStorage-base64' : 'private-file-0600'
    if (!this.filePath) {
      return {
        schemaVersion: 1,
        encoding: defaultEncoding,
        updatedAt: new Date().toISOString(),
        entries: {}
      }
    }
    try {
      const content = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(content) as Partial<SecretEnvelope>
      if (
        parsed &&
        parsed.schemaVersion === 1 &&
        parsed.entries &&
        typeof parsed.entries === 'object'
      ) {
        return {
          schemaVersion: 1,
          encoding: parsed.encoding ?? defaultEncoding,
          updatedAt: parsed.updatedAt ?? new Date().toISOString(),
          entries: { ...parsed.entries }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }
    return {
      schemaVersion: 1,
      encoding: defaultEncoding,
      updatedAt: new Date().toISOString(),
      entries: {}
    }
  }

  private async writeEnvelope(envelope: SecretEnvelope): Promise<void> {
    if (!this.filePath) return
    const dir = path.dirname(this.filePath)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      await fs.chmod(dir, 0o700).catch(() => undefined)
    }
    const tmpFile = `${this.filePath}.tmp-${randomUUID()}`
    const payload = `${JSON.stringify(envelope, null, 2)}\n`
    const handle = await fs.open(tmpFile, 'wx', 0o600)
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmpFile, this.filePath)
    if (process.platform !== 'win32') {
      await fs.chmod(this.filePath, 0o600)
    }
  }
}
