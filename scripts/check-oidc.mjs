import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { CALLBACK_PATH, DESKTOP_DONE, DESKTOP_START, makeProvider, makeRenduAccess } from '../lib/oidc.js'
import { modelCatalog } from '../lib/rendu.js'
import { CloudError, createCloud } from '../lib/cloud.js'

const local = 'http://127.0.0.1:19003'
const publicOrigin = 'https://dsh.stephenyang.site'
const issuer = 'https://auth.stephenyang.site/auth/v1/'
const dsh = `dsh_session=v1.test.${'x'.repeat(43)}`
const peer = { id: 'fixture-browser', principal: { kind: 'owner' }, signal: new AbortController().signal }
const browserIdentity = value => value === peer ? value.id : undefined
const checkAdmin = async (_listener, value) => value === dsh.slice('dsh_session='.length)
const makeAccess = (listener, options = {}) => makeRenduAccess(listener, { browserIdentity, revalidateBrowser: () => true, checkAdmin, ...options })
const verifyIdentity = async () => 'fixture-user'
const grantResult = expiresAt => ({ kind: 'ok', expiresAt, accessToken: 'test', subject: 'fixture-user' })
function req(action, { method = 'GET', origin = local, cookies, admitted = true, mode = 'saas', generation, query = '' } = {}) {
  const proxied = origin === publicOrigin
  const listener = new URL(proxied ? local : origin)
  return {
    method, url: `/api/rendu/${action}${query}`, admitted,
    headersDistinct: { host: [listener.host] },
    headers: { host: listener.host, cookie: cookies, 'x-dsh-rendu-request': '1',
      ...(mode && { 'x-dsh-rendu-mode': mode }), ...(generation && { 'x-dsh-rendu-connection': generation }),
      ...(proxied && { 'x-dsh-rendu-host': 'dsh.stephenyang.site', 'x-forwarded-proto': 'https',
        'x-dsh-rendu-origin': method === 'POST' ? origin : undefined }),
      ...(method === 'POST' && { origin: proxied ? 'https://127.0.0.1:19003' : origin }) },
    socket: { localAddress: '127.0.0.1', remoteAddress: proxied ? '127.0.0.2' : '127.0.0.1', localPort: Number(listener.port || 80) },
  }
}
async function invoke(access, action, request = req(action), next = key => key) {
  const result = {}
  await access.handle(request, {
    writeHead(status, headers) { Object.assign(result, { status, headers }) },
    end(body) { result.body = body },
  }, action, request.admitted ? request.peer ?? peer : undefined, async key => { result.next = await next(key) })
  return result
}
function cookie(res, at = 0) {
  const value = [res.headers['Set-Cookie']].flat()[at]
  return value?.split(';')[0]
}
async function start(access, origin = local) {
  const binding = origin === publicOrigin ? dsh : undefined
  const response = await invoke(access, 'oidc/start', req('oidc/start', { method: 'POST', origin, cookies: binding }))
  assert.equal(response.status, 200)
  const url = new URL(JSON.parse(response.body).url)
  assert.equal(url.origin, new URL(issuer).origin)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('redirect_uri'), `${origin}${CALLBACK_PATH}`)
  const state = url.searchParams.get('state')
  const cookies = [cookie(response), binding].filter(Boolean).join('; ')
  const callback = req('oidc/callback', { origin, cookies, admitted: false, mode: null, query: `?iss=${encodeURIComponent(issuer)}&state=${state}&code=test` })
  delete callback.headers['x-dsh-rendu-request']
  return { url, callback }
}

test('Host denies unauthenticated, untrusted, and cross-origin operations', async () => {
  const access = makeAccess(local)
  for (const action of ['state', 'outputs', 'output', 'sessions', 'workspaces', 'models', 'command']) {
    const request = req(action, { method: action === 'command' ? 'POST' : 'GET' })
    const response = await invoke(access, action, request)
    assert.equal(response.status, 401)
    assert.equal(response.next, undefined)
  }
  assert.equal((await invoke(access, 'state', req('state', { admitted: false }))).status, 403)
  const forged = req('state', { origin: publicOrigin, cookies: dsh })
  forged.socket.remoteAddress = '127.0.0.1'
  assert.equal((await invoke(access, 'state', forged)).status, 403)
  const cross = req('oidc/start', { method: 'POST' })
  cross.headers.origin = 'https://example.invalid'
  assert.equal((await invoke(access, 'oidc/start', cross)).status, 403)
  assert.equal((await invoke(access, 'state', req('state', { mode: null }))).status, 400)
  assert.deepEqual((await invoke(access, 'state', req('state', { mode: 'local' }))).next, { mode: 'local' })
  assert.equal((await invoke(access, 'state', req('state', { mode: 'local', admitted: false }))).status, 403)
  access.dispose()
})

test('local access works on other loopback ports without an OAuth callback', async () => {
  const listener = 'http://127.0.0.1:18123'
  const access = makeAccess(listener)
  for (const origin of [listener, 'http://localhost:18123']) {
    assert.deepEqual((await invoke(access, 'state', req('state', { origin, mode: 'local' }))).next, { mode: 'local' })
    const status = await invoke(access, 'oidc/status', req('oidc/status', { origin }))
    assert.deepEqual(JSON.parse(status.body), { authenticated: false, saasAvailable: false })
    assert.equal((await invoke(access, 'oidc/start', req('oidc/start', { origin, method: 'POST' }))).status, 400)
  }
  access.dispose()
})

test('private Web callback revalidates the initiating browser before saving', async () => {
  let valid = true
  const access = makeAccess(local, {
    revalidateBrowser: (_headers, identity) => valid && identity === peer.id,
    verifyIdentity: async () => { valid = false; return 'fixture-user' },
    exchange: async () => grantResult(Date.now() + 60_000),
  })
  try {
    const { callback } = await start(access)
    callback.headers['sec-fetch-site'] = 'cross-site'
    const failed = await invoke(access, 'oidc/callback', callback)
    assert.equal(failed.status, 200, 'a cross-site return must not redirect through the DSH source fence')
    assert.match(failed.body, /#rendu-oidc=failed/)
    assert.equal(cookie(failed), undefined)
  } finally { access.dispose() }
})

test('actual code exchange validates S256, signature, nonce, audience and exact role', async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA')
  const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'Ed25519' }
  let keyCalls = 0
  let exchangeCalls = 0
  let pending
  let mode = 'ok'
  const provider = makeProvider(async (url, options) => {
    if (url === `${issuer}oidc/certs`) {
      keyCalls += 1
      return Response.json({ keys: [jwk] })
    }
    exchangeCalls += 1
    assert.equal(url, `${issuer}oidc/token`)
    const body = new URLSearchParams(options.body)
    assert.equal(body.get('client_id'), 'rendu')
    assert.equal(body.get('redirect_uri'), `${local}${CALLBACK_PATH}`)
    assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), pending.get('code_challenge'))
    const roles = mode === 'role' ? ['admin', 'redu', 'RENDU', 'rendu-admin'] : mode === 'malformed' ? ['rendu', 1] : ['rendu']
    let token = await new SignJWT({ nonce: mode === 'nonce' ? 'wrong' : pending.get('nonce'), azp: 'rendu', typ: 'Id', roles })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'fixture' }).setIssuer(issuer).setAudience(mode === 'aud' ? 'todo' : 'rendu')
      .setSubject('fixture-user').setIssuedAt().setExpirationTime('2m').sign(privateKey)
    if (mode === 'signature') {
      const [a, b, signature] = token.split('.')
      token = `${a}.${b}.${signature.replace(/^./, s => s === 'A' ? 'B' : 'A')}`
    }
    return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 120, id_token: token, refresh_token: 'initial-refresh' })
  })
  const access = makeAccess(local, { exchange: provider, verifyIdentity: async (token) => {
    assert.equal(token, 'test')
    return mode === 'subject' ? 'another-user' : 'fixture-user'
  } })
  for (const [variant, expected] of [['ok', 'ok'], ['role', 'role'], ['malformed', 'role'], ['nonce', 'failed'], ['aud', 'failed'], ['signature', 'failed'], ['subject', 'failed']]) {
    mode = variant
    const { url, callback } = await start(access)
    pending = url.searchParams
    const response = await invoke(access, 'oidc/callback', callback)
    assert.equal(response.headers.Location, `/#rendu-oidc=${expected}`, variant)
    if (variant === 'ok') assert.match(cookie(response), /^dsh_rendu_session=/)
    else assert.equal(cookie(response), undefined)
  }
  assert.equal(exchangeCalls, 7)
  assert.equal(keyCalls, 1)
  access.dispose()
})

test('DSH cookie binding, single-spend callback, account generation and logout', async () => {
  let calls = 0
  let release
  const latch = new Promise(resolve => { release = resolve })
  const access = makeAccess(local, { verifyIdentity, exchange: async () => {
    calls += 1
    await latch
    return grantResult(Date.now() + 30_000)
  } })
  const { callback } = await start(access, publicOrigin)
  const different = { ...callback, headers: { ...callback.headers, cookie: callback.headers.cookie.replace('v1.test.', 'v1.other.') } }
  assert.equal((await invoke(access, 'oidc/callback', different)).headers.Location, '/#rendu-oidc=failed')
  const winner = invoke(access, 'oidc/callback', callback)
  const others = await Promise.all(Array.from({ length: 100 }, () => invoke(access, 'oidc/callback', callback)))
  assert(others.every(item => item.headers.Location === '/#rendu-oidc=failed'))
  assert.equal(calls, 1)
  release()
  const response = await winner
  assert.equal(response.headers.Location, '/#rendu-oidc=ok')
  assert.match(response.headers['Set-Cookie'][0], /__Host-dsh_rendu_session=.*HttpOnly.*Secure/)
  const cookies = `${cookie(response)}; ${dsh}`
  const request = (action, method, generation) => req(action, { origin: publicOrigin, cookies, method, generation })
  const status = JSON.parse((await invoke(access, 'oidc/status', request('oidc/status'))).body)
  assert.equal(status.authenticated, true)
  assert.equal(status.saasAvailable, true)
  assert.match(status.connection, /^[A-Za-z0-9_-]{43}$/)
  assert(!cookies.includes(status.connection))
  assert(!Object.hasOwn(status, 'accessToken'))
  assert.equal((await invoke(access, 'state', request('state'))).status, 401)
  assert.equal((await invoke(access, 'oidc/logout', request('oidc/logout', 'POST', 'stale'))).status, 401)
  assert.equal((await invoke(access, 'state', request('state', 'GET', 'stale'))).status, 401)
  const admitted = await invoke(access, 'state', request('state', 'GET', status.connection))
  assert.deepEqual(admitted.next, { mode: 'saas', accessToken: 'test' })
  assert.deepEqual((await invoke(access, 'state', req('state', { origin: publicOrigin, cookies, mode: 'local', generation: status.connection }))).next, { mode: 'local' })
  assert.equal((await invoke(access, 'oidc/logout', request('oidc/logout', 'POST', status.connection))).status, 204)
  assert.equal((await invoke(access, 'state', request('state', 'GET', status.connection))).status, 401)
  access.dispose()
})

test('refresh uses the public client flow and validates refreshed ID tokens when supplied', async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA')
  let variant = 'absent'
  const provider = makeProvider(async (url, options) => {
    if (url === `${issuer}oidc/certs`) return Response.json({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture', alg: 'Ed25519' }] })
    assert.equal(url, `${issuer}oidc/token`)
    const form = new URLSearchParams(options.body)
    assert.equal(form.get('client_id'), 'rendu')
    assert.equal(form.get('grant_type'), 'refresh_token')
    assert.equal(form.get('refresh_token'), 'old-refresh')
    assert.equal(form.has('client_secret'), false)
    const id_token = variant === 'absent' ? undefined : await new SignJWT({ azp: 'rendu', typ: 'Id', roles: ['rendu'], ...(variant === 'nonce' && { nonce: 'wrong' }) })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'fixture' }).setIssuer(issuer).setAudience('rendu')
      .setSubject(variant === 'subject' ? 'other-user' : 'fixture-user').setIssuedAt().setExpirationTime('2m').sign(privateKey)
    return Response.json({ access_token: 'new-access', token_type: 'Bearer', expires_in: 120, refresh_token: 'new-refresh', id_token })
  })
  const refresh = () => provider.refresh('old-refresh', 'fixture-user', 'original-nonce', new AbortController().signal)
  assert.equal((await refresh()).refreshToken, 'new-refresh')
  variant = 'valid'
  assert.equal((await refresh()).accessToken, 'new-access')
  variant = 'nonce'
  await assert.rejects(refresh(), /invalid claims/)
  variant = 'subject'
  await assert.rejects(refresh(), /invalid refreshed identity/)
})

test('rotation uses the actual JWT expiry if Rauthy clips the advertised lifetime', async () => {
  const expiry = Math.floor(Date.now() / 1000) + 60
  const payload = Buffer.from(JSON.stringify({ exp: expiry })).toString('base64url')
  const provider = makeProvider(async () => Response.json({
    access_token: `e30.${payload}.test`, token_type: 'Bearer', expires_in: 900, refresh_token: 'replacement',
  }))
  const tokens = await provider.refresh('old', 'fixture-user', 'nonce', new AbortController().signal)
  assert.equal(tokens.expiresAt, expiry * 1000)
})

async function refreshFixture(t, options = {}) {
  let time = 1_800_000_000_000
  const access = makeAccess(local, {
    verifyIdentity, now: () => time,
    exchange: async () => ({ ...grantResult(time + 60_000), refreshToken: 'old-refresh' }),
    ...options,
  })
  t.after(() => access.dispose())
  const { callback } = await start(access)
  const response = await invoke(access, 'oidc/callback', callback)
  assert.match(response.headers['Set-Cookie'][0], /Max-Age=43200/)
  const cookies = cookie(response)
  const status = async () => JSON.parse((await invoke(access, 'oidc/status', req('oidc/status', { cookies }))).body)
  const { connection: generation } = await status()
  const call = (action = 'state', method = 'GET') => invoke(access, action, req(action, { cookies, method, generation }))
  return { call, status, advance: (ms) => { time += ms }, now: () => time }
}

test('16 requests share one rotation; status stays read-only and connection generation is stable', async t => {
  const spends = []
  const checked = []
  const f = await refreshFixture(t, {
    verifyIdentity: async token => { checked.push(token); return 'fixture-user' },
    refresh: async (token, subject) => {
      spends.push(token)
      assert.equal(subject, 'fixture-user')
      return { accessToken: `access-${spends.length}`, refreshToken: `refresh-${spends.length}`, expiresAt: f.now() + 60_000 }
    },
  })
  const before = await f.status()
  f.advance(61_000)
  assert.deepEqual(await f.status(), before)
  assert.deepEqual(spends, [])
  const responses = await Promise.all(Array.from({ length: 16 }, () => f.call()))
  assert(responses.every(r => r.next?.accessToken === 'access-1'))
  assert.deepEqual(spends, ['old-refresh'])
  assert.deepEqual(checked, ['test', 'access-1'])
  f.advance(61_000)
  assert.equal((await f.call()).next.accessToken, 'access-2')
  assert.deepEqual(spends, ['old-refresh', 'refresh-1'])
  f.advance(12 * 60 * 60_000)
  assert.equal((await f.call()).status, 401)
  assert.equal(spends.length, 2)
})

test('a temporarily unavailable identity check retries only verification, not the refresh token', async t => {
  let spends = 0, checks = 0
  const f = await refreshFixture(t, {
    refresh: async () => { spends += 1; return { accessToken: 'candidate', expiresAt: f.now() + 60_000 } },
    verifyIdentity: async token => {
      if (token === 'candidate' && ++checks === 1) throw new CloudError(502, 'unavailable')
      return 'fixture-user'
    },
  })
  f.advance(61_000)
  assert.equal((await f.call()).status, 503)
  assert.equal((await f.call()).status, 503)
  f.advance(5000)
  assert.equal((await f.call()).next.accessToken, 'candidate')
  assert.deepEqual([spends, checks], [1, 2])
})

test('Rauthy not-before window prevents early rotation', async t => {
  const startAt = 1_800_000_000_000
  const payload = Buffer.from(JSON.stringify({ nbf: (startAt + 55_000) / 1000 })).toString('base64url')
  let spends = 0
  const f = await refreshFixture(t, {
    exchange: async () => ({ ...grantResult(startAt + 60_000), refreshToken: `e30.${payload}.test` }),
    refresh: async () => { spends += 1; return { accessToken: 'rotated', expiresAt: f.now() + 60_000 } },
  })
  f.advance(55_000)
  assert.equal((await f.call()).next.accessToken, 'test')
  assert.equal(spends, 0)
  f.advance(1000)
  assert.equal((await f.call()).next.accessToken, 'rotated')
  assert.equal(spends, 1)
})

test('uncertain refresh outcome never reuses the old credential', async t => {
  let spends = 0
  const f = await refreshFixture(t, { refresh: async () => { spends += 1; throw new Error('unknown outcome') } })
  f.advance(61_000)
  assert.equal((await f.call()).status, 401)
  assert.equal((await f.call()).status, 401)
  assert.equal((await f.status()).authenticated, false)
  assert.equal(spends, 1)
})

test('offline wake does not spend a refresh token and recovers after network returns', async t => {
  let online = false, probes = 0, spends = 0
  const f = await refreshFixture(t, {
    preflight: async () => { probes++; if (!online) throw new Error('offline') },
    refresh: async token => {
      assert.equal(token, 'old-refresh')
      spends++
      return { accessToken: 'recovered', refreshToken: 'next-refresh', expiresAt: f.now() + 60_000 }
    },
  })
  f.advance(61_000)
  assert.equal((await f.call()).status, 503)
  assert.equal((await f.status()).authenticated, true)
  assert.equal((await f.call()).status, 503)
  assert.deepEqual([probes, spends], [1, 0])
  online = true
  f.advance(15_000)
  assert.equal((await f.call()).next.accessToken, 'recovered')
  assert.deepEqual([probes, spends], [2, 1])
})

test('logout wins over in-flight refresh; another subject cannot take over', async t => {
  let finish, started
  const refreshing = new Promise(resolve => { started = resolve })
  const f = await refreshFixture(t, { refresh: () => new Promise(resolve => { finish = resolve; started() }) })
  f.advance(61_000)
  const request = f.call()
  await refreshing
  assert.equal((await f.call('oidc/logout', 'POST')).status, 204)
  finish({ accessToken: 'new', expiresAt: f.now() + 60_000 })
  assert.equal((await request).status, 401)
  assert.equal((await f.status()).authenticated, false)

  const other = await refreshFixture(t, {
    refresh: async () => ({ accessToken: 'other', expiresAt: other.now() + 60_000 }),
    verifyIdentity: async token => token === 'other' ? 'second-user' : 'fixture-user',
  })
  other.advance(61_000)
  assert.equal((await other.call()).status, 401)
  assert.equal((await other.status()).authenticated, false)
})

test('authorized API concurrency capped and expired grants fail closed', async () => {
  let time = Date.now()
  const access = makeAccess(local, { verifyIdentity, now: () => time, exchange: async () => grantResult(time + 3000) })
  const { callback } = await start(access)
  const granted = await invoke(access, 'oidc/callback', callback)
  const cookies = cookie(granted)
  const { connection: generation } = JSON.parse((await invoke(access, 'oidc/status', req('oidc/status', { cookies }))).body)
  const request = req('state', { cookies, generation })
  let release
  const latch = new Promise(resolve => { release = resolve })
  let admitted = 0
  const burst = Array.from({ length: 128 }, () => invoke(access, 'state', request, async () => {
    admitted += 1
    await latch
  }))
  assert.equal(admitted, 16)
  assert.deepEqual((await invoke(access, 'state', req('state', { mode: 'local' }))).next, { mode: 'local' })
  release()
  assert.equal((await Promise.all(burst)).filter(row => row.status === 429).length, 112)
  time += 3000
  assert.equal((await invoke(access, 'state', request)).status, 401)
  assert.deepEqual((await invoke(access, 'state', req('state', { mode: 'local', cookies, generation }))).next, { mode: 'local' })
  access.dispose()
})

test('Desktop hands off to the dynamic loopback callback and binds the grant to its admitted Peer', async () => {
  const origin = 'http://127.0.0.1:49870'
  const abort = new AbortController()
  const nativePeer = { ...peer, id: 'native', signal: abort.signal }
  const credential = `dsh-desktop-session=${'d'.repeat(43)}`
  let exchanges = 0
  let exchangeOutcome = 'ok'
  let time = Date.now(), refreshes = 0
  const access = makeAccess(origin, { desktop: true, verifyIdentity, now: () => time, refresh: async () => {
    refreshes++
    return { accessToken: 'rotated', refreshToken: 'next-refresh', expiresAt: time + 60_000 }
  }, exchange: async () => {
    exchanges++
    return exchangeOutcome === 'role' ? { kind: 'role' } : { ...grantResult(time + 60_000), refreshToken: 'first-refresh' }
  } })
  const native = (action, options = {}) => {
    const request = req(action, { origin, cookies: credential, ...options })
    delete request.headers.origin
    return { ...request, peer: nativePeer }
  }
  const invokeNative = (action, options) => invoke(access, action, native(action, options))
  const status = () => invokeNative('oidc/status').then(result => JSON.parse(result.body))
  assert.equal((await status()).saasAvailable, true)
  assert.deepEqual((await invokeNative('state', { mode: 'local' })).next, { mode: 'local' })
  assert.equal((await invokeNative('state', { mode: 'local', admitted: false })).status, 403)
  const web = await invoke(access, 'oidc/status', req('oidc/status', { origin }))
  assert.equal(JSON.parse(web.body).saasAvailable, false, 'only the Desktop carrier uses dynamic loopback callbacks')
  async function launch() {
    const started = await invokeNative('oidc/start', { method: 'POST' })
    assert.equal(started.status, 200)
    assert.equal(cookie(started), undefined)
    const url = new URL(JSON.parse(started.body).launchUrl)
    assert.equal(url.origin, origin)
    assert.equal(url.pathname, DESKTOP_START)
    const navigation = req('oidc/desktop/start', { origin, admitted: false, query: url.search })
    const opened = await invoke(access, 'oidc/desktop/start', navigation)
    assert.equal(opened.status, 303)
    assert.equal((await invoke(access, 'oidc/desktop/start', navigation)).status, 400)
    const authorization = new URL(opened.headers.Location)
    assert.equal(authorization.searchParams.get('redirect_uri'), origin + CALLBACK_PATH)
    const query = '?' + new URLSearchParams({ state: authorization.searchParams.get('state'), iss: issuer, code: 'test' })
    const callback = req('oidc/callback', { origin, query, cookies: cookie(opened), admitted: false })
    callback.headers['sec-fetch-site'] = 'cross-site'
    return callback
  }
  exchangeOutcome = 'role'
  const denied = await launch()
  assert.equal((await invoke(access, 'oidc/callback', denied)).headers.Location, DESKTOP_DONE)
  assert.equal((await status()).authResult, 'role')
  exchangeOutcome = 'ok'
  const callback = await launch()
  assert.equal((await status()).authResult, undefined)
  const completed = await invoke(access, 'oidc/callback', callback)
  assert.equal(completed.headers.Location, DESKTOP_DONE)
  assert.equal(completed.headers['Set-Cookie'].length, 1, 'external browser only receives attempt cookie cleanup')
  assert.match(completed.headers['Set-Cookie'][0], /Max-Age=0$/)
  await invoke(access, 'oidc/callback', callback)
  assert.equal(exchanges, 2)
  const { connection } = await status()
  assert.equal(typeof connection, 'string')
  const different = { ...native('state', { generation: connection }), peer: { ...nativePeer, id: 'other-native' } }
  assert.equal((await invoke(access, 'state', different)).status, 401)
  assert.deepEqual((await invokeNative('state', { generation: connection })).next, { mode: 'saas', accessToken: 'test' })
  time += 61_000
  await access.maintain()
  assert.equal(refreshes, 1, 'Host renews without a panel request')
  assert.equal((await status()).renewal.stage, 'refresh-ok')
  assert.equal((await status()).renewalVersion, 3)
  assert.equal((await status()).refreshable, true)
  time += 13 * 60 * 60_000
  await access.maintain()
  assert.equal(refreshes, 2, 'Desktop has no artificial 12-hour sign-in limit')
  assert.deepEqual((await invokeNative('state', { generation: connection })).next, { mode: 'saas', accessToken: 'rotated' })
  assert.equal((await invokeNative('oidc/logout', { method: 'POST', generation: connection })).status, 204)
  time += 61_000
  await access.maintain()
  assert.equal(refreshes, 2, 'logout stops background renewal')
  assert.equal((await status()).authenticated, false)
  const revoked = await launch()
  abort.abort()
  assert.equal((await invoke(access, 'oidc/callback', revoked)).headers.Location, DESKTOP_DONE)
  assert.equal(exchanges, 2)
  access.dispose()
})

test('Desktop login survives replacement Host and port; logout is durable', async t => {
  let grant, generation, time = Date.now(), exchanges = 0, refreshes = 0
  let releaseRotation, rotationStarted
  const rotationEntered = new Promise(resolve => { rotationStarted = resolve })
  const rotationGate = new Promise(resolve => { releaseRotation = resolve })
  const store = {
    async readVersion() { return { generation, grant: structuredClone(grant) } },
    async compareGeneration(expected, next) {
      if (generation !== expected) return false
      grant = next ? structuredClone(next) : undefined
      generation = next?.generation ?? `logout-${time}`
      return true
    },
    async compareAndSet(expected, next) {
      if (JSON.stringify(expected) !== JSON.stringify(grant)) return false
      return this.compareGeneration(expected?.generation, next)
    },
  }
  function host(port) {
    const origin = `http://127.0.0.1:${port}`
    const nativePeer = { ...peer, id: `native-${port}`, signal: new AbortController().signal }
    const credential = `dsh-desktop-session=${'d'.repeat(43)}`
    const access = makeAccess(origin, { desktop: true, desktopStore: store, now: () => time, verifyIdentity,
      exchange: async () => { exchanges++; return { ...grantResult(time + 60_000), refreshToken: 'first-refresh' } },
      refresh: async token => {
        assert.equal(token, 'first-refresh'); refreshes++
        assert.equal(grant.tokens.refreshToken, undefined, 'persist spent marker before network')
        rotationStarted()
        await rotationGate
        return { accessToken: 'rotated', refreshToken: 'next-refresh', expiresAt: time + 60_000 }
      },
    })
    t.after(() => access.dispose())
    const call = (action, options = {}) => {
      const request = req(action, { origin, cookies: credential, ...options })
      delete request.headers.origin
      return invoke(access, action, { ...request, peer: nativePeer })
    }
    const status = async () => JSON.parse((await call('oidc/status')).body)
    const login = async () => {
      const started = await call('oidc/start', { method: 'POST' })
      const launch = new URL(JSON.parse(started.body).launchUrl)
      const opened = await invoke(access, 'oidc/desktop/start', req('oidc/desktop/start', { origin, admitted: false, query: launch.search }))
      const authorization = new URL(opened.headers.Location)
      const query = '?' + new URLSearchParams({ state: authorization.searchParams.get('state'), iss: issuer, code: 'test' })
      await invoke(access, 'oidc/callback', req('oidc/callback', { origin, query, cookies: cookie(opened), admitted: false }))
    }
    return { access, call, status, login, origin }
  }
  const first = host(49871)
  await first.login()
  assert.equal((await first.status()).authenticated, true)
  assert.equal(grant.tokens.refreshToken, 'first-refresh')
  first.access.dispose()
  time += 61_000
  const second = host(49872)
  const concurrent = host(49874)
  assert.equal(JSON.parse((await invoke(second.access, 'oidc/status', req('oidc/status', { origin: second.origin }))).body).authenticated, false)
  // Agent can restore the same Desktop grant before the user opens the panel.
  const agentRead = second.access.withDesktopGrant(async (token, assertCurrent) => {
    await assertCurrent()
    return { token }
  })
  await rotationEntered
  await assert.rejects(concurrent.access.withDesktopGrant(async () => 'must not run'), { status: 401 })
  assert.equal(refreshes, 1, 'another Host cannot spend the reserved refresh token')
  releaseRotation()
  assert.equal((await agentRead).token, 'rotated')
  const restored = await second.status()
  assert.equal(restored.authenticated, true)
  assert.equal(restored.renewal.stage, 'refresh-ok')
  assert.equal(refreshes, 1, 'Agent restores and rotates before panel opens')
  const otherStatus = await concurrent.status()
  const result = await second.call('state', { generation: restored.connection })
  assert.equal(result.next.accessToken, 'rotated')
  assert.equal(grant.tokens.refreshToken, 'next-refresh')
  assert.equal(refreshes, 1)
  assert.equal(exchanges, 1)
  assert.equal((await concurrent.status()).authenticated, true, 'other Host can adopt the committed replacement')
  const forbidden = makeAccess(local, { desktopStore: store, verifyIdentity })
  t.after(() => forbidden.dispose())
  await assert.rejects(forbidden.withDesktopGrant(async () => 'must not run'), { status: 403 })
  let assertCurrent
  const pendingOperation = second.access.withDesktopGrant(async (_token, check) => {
    assertCurrent = check
    return 'ok'
  })
  assert.equal(await pendingOperation, 'ok')
  assert.equal((await second.call('oidc/logout', { method: 'POST', generation: restored.connection })).status, 204)
  await assert.rejects(assertCurrent(), { status: 409 })
  await assert.rejects(second.access.withDesktopGrant(async () => 'must not run'), { status: 401 })
  second.access.dispose()
  assert.equal((await host(49873).status()).authenticated, false)
  assert.equal((await concurrent.status()).authenticated, false, 'logout propagates to another Host')
  assert.equal(grant, undefined)
})

test('concurrent model catalog reads share one provider lookup and reuse the cached result', async () => {
  let release
  const latch = new Promise(resolve => { release = resolve })
  let listCalls = 0
  let resolveCalls = 0
  const ctx = { llm: {
    listProviders: () => [{ id: 'test', name: 'Test' }],
    async listModels() { listCalls += 1; await latch; return [{ id: 'model', name: 'Model' }] },
    async resolveModelInfo() { resolveCalls += 1; return { reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' } } },
  } }
  const reads = Array.from({ length: 128 }, () => modelCatalog(ctx))
  release()
  const results = await Promise.all(reads)
  assert.equal(listCalls, 1)
  assert.equal(resolveCalls, 1)
  assert.equal(results[0].models[0].defaultEffort, 'low')
  assert(results.every(result => result === results[0]))
  assert.equal(await modelCatalog(ctx), results[0])
  assert.equal(listCalls, 1)
})

test('cloud operations reuse the graph reducer, while conflicts never retry a write', async () => {
  let state = null
  let revision = 0
  let writes = 0
  let conflict = false
  const cloud = createCloud(async (url, init) => {
    assert.equal(url, 'https://apis.stephenyang.site/rendu/api/v1/state')
    assert.equal(init.headers.get('authorization'), 'Bearer test')
    if (init.method !== 'PUT') return Response.json({ revision, state })
    writes += 1
    const next = JSON.parse(init.body)
    assert.equal(next.revision, revision)
    if (conflict) return new Response(null, { status: 409 })
    state = next.state
    revision += 1
    return Response.json({ revision, state })
  })
  assert.equal((await cloud.snapshot('test')).projects.length, 0)
  const created = await cloud.mutate('test', { action: 'create_project', title: 'Cloud', vision: 'Keep it separate' })
  assert.equal(created.snapshot.projects[0].title, 'Cloud')
  await assert.rejects(cloud.mutate('test', { action: 'update_project', projectId: '__proto__', title: 'Not a project' }), /找不到这个项目/)
  conflict = true
  await assert.rejects(cloud.mutate('test', { action: 'delete_project', projectId: created.result.projectId }), { status: 409 })
  assert.equal(writes, 2)
  await assert.rejects(cloud.mutate('test', { action: 'dispatch' }), { status: 400 })
  assert.equal(writes, 2)
  const first = Object.values(state.nodes)[0]
  first.parentId = first.id
  await assert.rejects(cloud.snapshot('test'), { status: 502 })
})
