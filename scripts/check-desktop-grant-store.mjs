// Run after npm run build; no real Keychain, network,
// or DSH credential service is touched by this suite.
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { createDesktopGrantStore } from '../lib/desktop-grant-store.js'

class MemoryCredentials {
  records = new Map()
  queue = Promise.resolve()
  commits = 0
  async readRecord() { throw new Error('watcher snapshot must not be used') }
  modifyRecord(key, mutate) {
    const task = this.queue.then(async () => {
      const current = structuredClone(this.records.get(key))
      const next = await mutate(current)
      if (next === undefined) return current
      this.records.set(key, structuredClone(next))
      this.commits++
      return structuredClone(next)
    })
    this.queue = task.catch(() => undefined)
    return task
  }
}

class MemoryKeychain {
  key
  creations = 0
  failure
  async read() {
    if (this.failure) throw this.failure
    return this.key && Buffer.from(this.key)
  }
  async getOrCreate() {
    if (this.failure) throw this.failure
    if (!this.key) { this.key = randomBytes(32); this.creations++ }
    return Buffer.from(this.key)
  }
}

function fixture() {
  const credentials = new MemoryCredentials()
  const keychain = new MemoryKeychain()
  const get = (profile = 'test-profile') => createDesktopGrantStore(credentials, profile, keychain)
  const grant = (overrides = {}) => ({
    generation: randomUUID(), subject: 'subject-fake', nonce: 'nonce-fake',
    tokens: { accessToken: 'access-fake', refreshToken: 'refresh-fake', expiresAt: 1234 }, ...overrides,
  })
  return { credentials, keychain, get, grant }
}

test('encrypts entire snapshot at rest and reloads from separate store instance', async () => {
  const f = fixture(), a = f.get(), b = f.get(), before = f.grant()
  assert.deepEqual(await a.readVersion(), {})
  assert.equal(f.keychain.creations, 0)
  assert.equal(await a.compareGeneration(undefined, before), true)
  const serialized = JSON.stringify([...f.credentials.records])
  for (const fragment of [before.generation, before.subject, before.nonce, before.tokens.accessToken, before.tokens.refreshToken, f.keychain.key.toString('hex')]) {
    assert.ok(!serialized.includes(fragment))
  }
  assert.deepEqual(await b.readVersion(), { generation: before.generation, grant: before })
  assert.deepEqual(await b.read(), before)
  assert.equal(f.credentials.commits, 1, 'reads did not write')
  await a.replace(before)
  assert.notEqual(JSON.stringify([...f.credentials.records]), serialized, 'fresh AES-GCM IV on each write')
  assert.equal(f.keychain.creations, 1)
})

test('atomic CAS compares complete snapshot before and after spending a token', async () => {
  const f = fixture(), a = f.get(), b = f.get(), before = f.grant()
  await a.replace(before)
  const spent = { ...before, tokens: { accessToken: 'access-fake', expiresAt: 1234 } }
  assert.deepEqual((await Promise.all([a.compareAndSet(before, spent), b.compareAndSet(before, spent)])).sort(), [false, true])
  const pending = { ...spent, pending: { accessToken: 'rotated-fake', refreshToken: 'replacement-fake', expiresAt: 5678 } }
  assert.equal(await b.compareAndSet(spent, pending), true)
  assert.equal(await a.compareAndSet(spent, { ...spent, blocked: true }), false)
  const blocked = { ...pending, blocked: true }
  assert.equal(await b.compareAndSet(pending, blocked), true)
  assert.equal(await a.compareAndSet(pending, null), false)
  assert.deepEqual(await b.read(), blocked)
})

test('generation CAS survives token rotation; tombstones contain no secrets and prevent ABA', async () => {
  const f = fixture(), a = f.get(), b = f.get(), before = f.grant()
  await a.replace(before)
  const replacement = { ...before, tokens: { accessToken: 'new-fake', expiresAt: 4567 } }
  assert.equal(await b.compareAndSet(before, replacement), true)
  assert.equal(await a.compareGeneration(before.generation, null), true)
  const tombstone = await b.readVersion()
  assert.equal(await b.read(), undefined)
  assert.ok(tombstone.generation && tombstone.generation !== before.generation)
  const [record] = f.credentials.records.values()
  assert.deepEqual(record, { kind: 'grant', payload: { version: 1, type: 'tombstone', generation: tombstone.generation } })
  assert.equal(await b.compareGeneration(undefined, before), false)
  assert.equal(await b.compareGeneration(before.generation, before), false)
  const newLogin = f.grant()
  assert.equal(await b.compareGeneration(tombstone.generation, newLogin), true)
  assert.equal(await a.compareAndSet(replacement, null), false)
  assert.equal(await a.compareGeneration(tombstone.generation, null), false)
  assert.deepEqual(await b.read(), newLogin)
})

test('profile scoping and AAD prevent cross-profile record swapping', async () => {
  const f = fixture(), a = f.get('A'), b = f.get('B')
  await a.replace(f.grant())
  assert.equal(await b.read(), undefined)
  await b.replace(f.grant())
  const [first, second] = [...f.credentials.records.keys()]
  f.credentials.records.set(second, f.credentials.records.get(first))
  await assert.rejects(b.read(), /Desktop grant storage unavailable/)
})

test('missing key and corrupted data fail closed without replacing the grant or disclosing errors', async () => {
  const f = fixture(), a = f.get(), before = f.grant()
  await a.replace(before)
  const key = f.keychain.key
  f.keychain.key = undefined
  await assert.rejects(a.read(), /Desktop grant storage unavailable/)
  await assert.rejects(a.replace(f.grant()), /Desktop grant storage unavailable/)
  assert.equal(f.keychain.creations, 1)
  f.keychain.key = key
  f.keychain.failure = new Error('sensitive-token-from-upstream')
  await assert.rejects(a.read(), { message: 'Desktop grant storage unavailable' })
  await assert.rejects(a.compareAndSet(before, null), { message: 'Desktop grant storage unavailable' })
  f.keychain.failure = undefined
  const [record] = f.credentials.records.values()
  const ct = Buffer.from(record.payload.ciphertext, 'base64url')
  ct[0] ^= 1
  record.payload.ciphertext = ct.toString('base64url')
  await assert.rejects(a.read(), /Desktop grant storage unavailable/)
  await assert.rejects(a.compareGeneration(undefined, before), /Desktop grant storage unavailable/)
  assert.equal(f.credentials.commits, 1)
})

test('unavailable key service never falls back to cleartext or reports a committed grant', async () => {
  const f = fixture(), a = f.get(), before = f.grant()
  f.keychain.failure = new Error('secret-leaked-by-key-service')
  await assert.rejects(a.compareAndSet(undefined, before), { message: 'Desktop grant storage unavailable' })
  assert.equal(f.credentials.records.size, 0)
  f.keychain.failure = undefined
  assert.equal(await a.compareAndSet(undefined, before), true)
  assert.deepEqual(await a.read(), before)
})
