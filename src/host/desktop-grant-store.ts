/** Host-only desktop SaaS grant persistence. Credentials holds ciphertext, not OAuth secrets. */
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'

type Tokens = { accessToken: string; expiresAt: number; refreshToken?: string }
export type StoredGrant = {
  generation: string; subject: string; nonce: string; tokens: Tokens;
  pending?: Tokens; blocked?: boolean;
}

export interface DesktopGrantVersion {
  /** An epoch for a grant or tombstone; absent only if no record has ever been written. */
  generation?: string
  grant?: StoredGrant
}

export interface DesktopGrantStore {
  read(): Promise<StoredGrant | undefined>
  readVersion(): Promise<DesktopGrantVersion>
  replace(value: StoredGrant): Promise<void>
  compareAndSet(expected: StoredGrant | undefined, value: StoredGrant | null): Promise<boolean>
  compareGeneration(expected: string | undefined, value: StoredGrant | null): Promise<boolean>
}

// Structural subset of the DSH credential service; the two methods follow its
// readRecord/modifyRecord contract, including undefined meaning "leave untouched".
type CredentialRecord = { kind: 'grant'; payload: unknown } | {
  kind: 'api-key'; key?: string; env?: Readonly<Record<string, string>>
}
export interface DesktopGrantCredentials {
  readRecord(key: string): Promise<CredentialRecord | undefined>
  modifyRecord(key: string, mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined>
}

/** Test seam. Each call returns a fresh key buffer owned by its caller. */
export interface DesktopGrantKeySource {
  read(): Promise<Buffer | undefined>
  getOrCreate(): Promise<Buffer>
}

const SERVICE = 'site.stephenyang.rendu.desktop-grant.v1'
const unavailable = () => new Error('Desktop grant storage unavailable')
const invalid = () => new Error('Invalid desktop grant record')

/** Run directly, with private pipes (never a shell or terminal). Do not retain
 * stderr or surface child-process errors, which may contain sensitive content. */
function security(args: string[], input?: Buffer): Promise<{ code: number; output: Buffer }> {
  if (process.platform !== 'darwin') return Promise.reject(unavailable())
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', args, { stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let length = 0
    let failed = false
    const fail = () => {
      failed = true
      child.kill('SIGKILL')
    }
    const timer = setTimeout(fail, 5000)
    child.on('error', () => {
      failed = true
    })
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > 4096) { chunk.fill(0); fail() }
      else chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      const output = failed || code === null ? undefined : Buffer.concat(chunks)
      for (const chunk of chunks) chunk.fill(0)
      if (output === undefined || code === null) reject(unavailable())
      else resolve({ code, output })
    })
    child.stdin.end(input)
  })
}

function macKeychain(account: string): DesktopGrantKeySource {
  async function read() {
    const { code, output } = await security(['find-generic-password', '-s', SERVICE, '-a', account, '-w'])
    try {
      // The Security tool returns OSStatus as its exit code; POSIX exposes
      // the low byte of errSecItemNotFound (-25300). Other errors fail closed.
      if (code === (-25300 & 255) && output.length === 0) return undefined
      if (code !== 0) throw unavailable()
      const text = output.toString('ascii')
      if (!/^[0-9a-f]{64}\n$/.test(text)) throw unavailable()
      return Buffer.from(text.trim(), 'hex')
    } finally { output.fill(0) }
  }
  return {
    read,
    async getOrCreate() {
      const existing = await read()
      if (existing) return existing
      const key = randomBytes(32)
      // Interactive security accepts a command from stdin. The key is never
      // an OS process argument, in an environment variable, or in a temp file.
      // Do not use -U: concurrent creation must never replace an existing key.
      const command = Buffer.from(`add-generic-password -s ${SERVICE} -a ${account} -w ${key.toString('hex')}\n`)
      key.fill(0)
      try {
        const { output } = await security(['-i'], command)
        output.fill(0)
        // Always read back: a concurrent create may have won, and a successful
        // command must be usable from a fresh process before writing ciphertext.
        const created = await read()
        if (!created) throw unavailable()
        return created
      } finally { command.fill(0) }
    },
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  return value as Record<string, unknown>
}
function keys(record: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(record).some(key => !allowed.includes(key))) throw invalid()
}
function nonempty(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw invalid()
  return value
}
function tokens(value: unknown): Tokens {
  const record = object(value)
  keys(record, ['accessToken', 'expiresAt', 'refreshToken'])
  const { expiresAt } = record
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) throw invalid()
  return {
    accessToken: nonempty(record.accessToken), expiresAt,
    ...(record.refreshToken !== undefined && { refreshToken: nonempty(record.refreshToken) }),
  }
}

/** Validate and canonicalize field ordering and absent optional fields for CAS. */
function grant(value: unknown): StoredGrant {
  const record = object(value)
  keys(record, ['generation', 'subject', 'nonce', 'tokens', 'pending', 'blocked'])
  if (record.blocked !== undefined && typeof record.blocked !== 'boolean') throw invalid()
  return {
    generation: nonempty(record.generation), subject: nonempty(record.subject), nonce: nonempty(record.nonce),
    tokens: tokens(record.tokens), ...(record.pending !== undefined && { pending: tokens(record.pending) }),
    ...(record.blocked !== undefined && { blocked: record.blocked }),
  }
}
function bytes(value: unknown, size?: number): Buffer {
  const text = nonempty(value)
  const result = Buffer.from(text, 'base64url')
  if (result.toString('base64url') !== text || (size !== undefined && result.length !== size)) throw invalid()
  return result
}

export function createDesktopGrantStore(
  credentials: DesktopGrantCredentials, profileKey?: string,
  source?: DesktopGrantKeySource,
): DesktopGrantStore {
  // Profiles can share one DSH credential file. The same stable profile key
  // selects a record, a Keychain item, and an authenticated encryption context.
  const scope = profileKey === undefined ? 'default' : createHash('sha256').update(profileKey).digest('hex')
  const recordKey = profileKey === undefined ? 'rendu/desktop-grant' : `rendu/desktop-grant-${scope}`
  const aad = Buffer.from(`${SERVICE}/${recordKey}`)
  const keySource = source ?? macKeychain(scope)

  async function decode(current: CredentialRecord | undefined): Promise<DesktopGrantVersion> {
    if (current === undefined) return {}
    if (current.kind !== 'grant') throw invalid()
    const payload = object(current.payload)
    if (payload.version !== 1) throw invalid()
    if (payload.type === 'tombstone') {
      keys(payload, ['version', 'type', 'generation'])
      return { generation: nonempty(payload.generation) }
    }
    if (payload.type !== 'encrypted') throw invalid()
    keys(payload, ['version', 'type', 'iv', 'tag', 'ciphertext'])
    const key = await keySource.read() // Never create a key when decrypting.
    if (!key) throw unavailable()
    let clear: Buffer | undefined
    try {
      if (key.length !== 32) throw invalid()
      const decipher = createDecipheriv('aes-256-gcm', key, bytes(payload.iv, 12))
      decipher.setAAD(aad)
      decipher.setAuthTag(bytes(payload.tag, 16))
      clear = Buffer.concat([decipher.update(bytes(payload.ciphertext)), decipher.final()])
      const value = grant(JSON.parse(clear.toString('utf8')))
      return { generation: value.generation, grant: value }
    } catch { throw invalid() }
    finally { key.fill(0); clear?.fill(0) }
  }

  async function encode(value: StoredGrant | null, allowCreateKey: boolean): Promise<CredentialRecord> {
    if (value === null) return { kind: 'grant', payload: { version: 1, type: 'tombstone', generation: randomUUID() } }
    const key = allowCreateKey ? await keySource.getOrCreate() : await keySource.read()
    if (!key) throw unavailable()
    const clear = Buffer.from(JSON.stringify(value), 'utf8')
    try {
      if (key.length !== 32) throw invalid()
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad)
      const ciphertext = Buffer.concat([cipher.update(clear), cipher.final()])
      return { kind: 'grant', payload: {
        version: 1, type: 'encrypted', iv: iv.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'), ciphertext: ciphertext.toString('base64url'),
      } }
    } finally { key.fill(0); clear.fill(0) }
  }

  async function readVersion(): Promise<DesktopGrantVersion> {
    try {
      // credentials-local's readRecord serves a watcher-cached snapshot. A
      // no-op modifyRecord reconciles from disk under the cross-process lock
      // and returns the current record without writing it.
      return await decode(await credentials.modifyRecord(recordKey, async () => undefined))
    }
    catch { throw unavailable() }
  }

  async function mutate(value: StoredGrant | null, match: (current: DesktopGrantVersion) => boolean): Promise<boolean> {
    try {
      const next = value === null ? null : grant(value)
      let accepted = false
      await credentials.modifyRecord(recordKey, async record => {
        const current = await decode(record)
        if (!match(current)) return undefined
        const replacement = await encode(next, current.grant === undefined)
        accepted = true
        return replacement
      })
      return accepted
    } catch { throw unavailable() }
  }

  return {
    readVersion,
    async read() { return (await readVersion()).grant },
    async replace(value) { await mutate(value, () => true) },
    async compareAndSet(expected, value) {
      try {
        const canonical = expected === undefined ? undefined : JSON.stringify(grant(expected))
        // This includes spent refresh tokens, pending rotations and blocked state.
        return await mutate(value, current => canonical === (current.grant === undefined ? undefined : JSON.stringify(current.grant)))
      } catch { throw unavailable() }
    },
    compareGeneration(expected, value) {
      return mutate(value, current => current.generation === expected)
    },
  }
}
