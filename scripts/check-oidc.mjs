import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { CALLBACK_PATH, makeProvider, makeRenduAccess } from '../lib/oidc.js'
import { modelCatalog } from '../lib/rendu.js'

const local = 'http://127.0.0.1:19003'
const publicOrigin = 'https://dsh.stephenyang.site'
const issuer = 'https://auth.stephenyang.site/auth/v1/'
const dsh = `dsh_session=v1.test.${'x'.repeat(43)}`
const peer = {}
const connection = { browserPeer: peer, admit: req => req.admitted ? { peer } : { rejection: 401 } }
const checkAdmin = async (_listener, value) => value === dsh.slice('dsh_session='.length)
function req(action, { method = 'GET', origin = local, cookies, admitted = true, query = '' } = {}) {
  const proxied = origin === publicOrigin
  return {
    method, url: `/api/rendu/${action}${query}`, admitted,
    headersDistinct: { host: ['127.0.0.1:19003'] },
    headers: { host: '127.0.0.1:19003', cookie: cookies, 'x-dsh-rendu-request': '1',
      ...(proxied && { 'x-dsh-rendu-host': 'dsh.stephenyang.site', 'x-forwarded-proto': 'https',
        'x-dsh-rendu-origin': method === 'POST' ? origin : undefined }),
      ...(method === 'POST' && { origin: proxied ? 'https://127.0.0.1:19003' : origin }) },
    socket: { localAddress: '127.0.0.1', remoteAddress: proxied ? '127.0.0.2' : '127.0.0.1', localPort: 19003 },
  }
}
async function invoke(access, action, request = req(action), next = key => key) {
  const result = {}
  await access.handle(request, {
    writeHead(status, headers) { Object.assign(result, { status, headers }) },
    end(body) { result.body = body },
  }, action, async key => { result.next = await next(key) })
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
  return { url, callback: req('oidc/callback', { origin, cookies, admitted: false, query: `?iss=${encodeURIComponent(issuer)}&state=${state}&code=test` }) }
}

test('Host denies unauthenticated, untrusted, and cross-origin operations', async () => {
  const access = makeRenduAccess(local, connection, { checkAdmin })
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
  assert.throws(() => access.assertDelegated('untrusted-agent'))
  access.dispose()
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
    return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 120, id_token: token })
  })
  const access = makeRenduAccess(local, connection, { exchange: provider, checkAdmin })
  for (const [variant, expected] of [['ok', 'ok'], ['role', 'role'], ['malformed', 'role'], ['nonce', 'failed'], ['aud', 'failed'], ['signature', 'failed']]) {
    mode = variant
    const { url, callback } = await start(access)
    pending = url.searchParams
    const response = await invoke(access, 'oidc/callback', callback)
    assert.equal(response.headers.Location, `/#rendu-oidc=${expected}`, variant)
    if (variant === 'ok') assert.match(cookie(response), /^dsh_rendu_session=/)
    else assert.equal(cookie(response), undefined)
  }
  assert.equal(exchangeCalls, 6)
  assert.equal(keyCalls, 1)
  access.dispose()
})

test('DSH cookie binding, single-spend callback, and logout revoke delegation', async () => {
  let calls = 0
  let release
  const latch = new Promise(resolve => { release = resolve })
  const access = makeRenduAccess(local, connection, { checkAdmin, exchange: async () => {
    calls += 1
    await latch
    return { kind: 'ok', expiresAt: Date.now() + 30_000 }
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
  const request = (action, method) => req(action, { origin: publicOrigin, cookies, method })
  const admitted = await invoke(access, 'state', request('state'))
  assert(admitted.next)
  access.delegate('assigned-agent', admitted.next)
  access.assertDelegated('assigned-agent')
  assert.equal((await invoke(access, 'oidc/logout', request('oidc/logout', 'POST'))).status, 204)
  assert.equal((await invoke(access, 'state', request('state'))).status, 401)
  assert.throws(() => access.assertDelegated('assigned-agent'))
  access.dispose()
})

test('authorized API concurrency capped and expired grants fail closed', async () => {
  let time = Date.now()
  const access = makeRenduAccess(local, connection, { now: () => time, exchange: async () => ({ kind: 'ok', expiresAt: time + 3000 }) })
  const { callback } = await start(access)
  const granted = await invoke(access, 'oidc/callback', callback)
  const request = req('state', { cookies: cookie(granted) })
  let release
  const latch = new Promise(resolve => { release = resolve })
  let admitted = 0
  const burst = Array.from({ length: 128 }, () => invoke(access, 'state', request, async () => {
    admitted += 1
    await latch
  }))
  assert.equal(admitted, 16)
  release()
  assert.equal((await Promise.all(burst)).filter(row => row.status === 429).length, 112)
  time += 3000
  assert.equal((await invoke(access, 'state', request)).status, 401)
  access.dispose()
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
