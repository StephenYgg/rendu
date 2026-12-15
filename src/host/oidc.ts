import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as oauth from 'oauth4webapi'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { verifyCloudIdentity } from './cloud.js'

export const ROUTE_PREFIX = '/api/rendu'
export const CALLBACK_PATH = `${ROUTE_PREFIX}/oidc/callback`
export const DESKTOP_START = `${ROUTE_PREFIX}/oidc/desktop/start`
export const DESKTOP_DONE = `${ROUTE_PREFIX}/oidc/desktop/done`
const PUBLIC_ORIGIN = 'https://dsh.stephenyang.site'
const LOOPBACK_ORIGIN = 'http://127.0.0.1:19003'
const ISSUER = 'https://auth.stephenyang.site/auth/v1/'
const CLIENT_ID = 'rendu'
const ROLE = 'rendu'
const ALGORITHMS = ['EdDSA', 'Ed25519', 'RS256', 'RS384', 'RS512']
const ATTEMPT_MS = 5 * 60_000
const SESSION_MS = 15 * 60_000
const TOKEN = /^[A-Za-z0-9_-]{43}$/
const DSH_COOKIE = /^v1\.[A-Za-z0-9_-]{1,3000}\.[A-Za-z0-9_-]{43}$/
const random = () => randomBytes(32).toString('base64url')
const digest = (value: string) => createHash('sha256').update(value).digest('base64url')

const as: oauth.AuthorizationServer = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}oidc/authorize`,
  token_endpoint: `${ISSUER}oidc/token`,
  jwks_uri: `${ISSUER}oidc/certs`,
  authorization_response_iss_parameter_supported: true,
  id_token_signing_alg_values_supported: ALGORITHMS,
}
const client = { client_id: CLIENT_ID }

async function boundedFetch(url: string, init: RequestInit, limit = 65536): Promise<Response> {
  const timeout = AbortSignal.timeout(4000)
  const response = await fetch(url, {
    ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  })
  const reader = response.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new Error('response limit')
    if (reader) for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if ((size += value.byteLength) > limit) throw new Error('response limit')
      chunks.push(value)
    }
  } catch (error) {
    void reader?.cancel().catch(() => {})
    throw error
  } finally { reader?.releaseLock() }
  return new Response([204, 205, 304].includes(response.status) ? null : Buffer.concat(chunks, size), {
    status: response.status, headers: response.headers,
  })
}

export function makeProvider(fetchRequest = boundedFetch) {
  const jwks = createRemoteJWKSet(new URL(as.jwks_uri!), {
    [customFetch]: (url, init) => fetchRequest(url, init),
  })
  return async function exchange(attempt: Attempt, callback: URLSearchParams, signal: AbortSignal) {
    const params = oauth.validateAuthResponse(as, client, callback, attempt.state)
    const tokenRequestedAt = Date.now()
    const response = await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), params,
      `${attempt.origin}${CALLBACK_PATH}`, attempt.verifier, { signal, [oauth.customFetch]: fetchRequest })
    const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, {
      expectedNonce: attempt.nonce, requireIdToken: true,
    })
    if (!tokens.id_token || tokens.id_token.length > 16384) throw new Error('invalid ID token')
    const { payload } = await jwtVerify(tokens.id_token, async (header) => {
      if (!header.kid || header.kid.length > 256) throw new Error('invalid key id')
      try { return await jwks(header) } catch (error) {
        if ((header.alg !== 'EdDSA' && header.alg !== 'Ed25519') || !(error instanceof Error) ||
          !('code' in error) || error.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw error
        return jwks({ ...header, alg: header.alg === 'EdDSA' ? 'Ed25519' : 'EdDSA' })
      }
    }, { issuer: ISSUER, audience: CLIENT_ID, algorithms: ALGORITHMS, requiredClaims: ['sub', 'iat', 'exp', 'nonce'] })
    if (!payload.sub?.trim() || payload.sub.length > 255 || payload.nonce !== attempt.nonce ||
      (payload.typ !== undefined && payload.typ !== 'Id') || payload.azp !== CLIENT_ID ||
      (Array.isArray(payload.aud) && payload.aud.some(value => value !== CLIENT_ID)) ||
      typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 + 10 || typeof payload.exp !== 'number') {
      throw new Error('invalid claims')
    }
    if (!Array.isArray(payload.roles) || !payload.roles.every(role => typeof role === 'string') || !payload.roles.includes(ROLE)) {
      return { kind: 'role' } as const
    }
    if (tokens.token_type !== 'bearer' || !tokens.access_token || tokens.access_token.length > 16384 ||
        typeof tokens.expires_in !== 'number' || tokens.expires_in <= 0) throw new Error('invalid access token')
    return { kind: 'ok', subject: payload.sub, accessToken: tokens.access_token,
      expiresAt: Math.min(payload.exp * 1000, tokenRequestedAt + tokens.expires_in * 1000) } as const
  }
}

interface Attempt extends Binding {
  state: string
  nonce: string
  verifier: string
  expiresAt: number
  claimed: boolean
  ticket?: string
  result?: string
  verifyBrowser?: (signal: AbortSignal) => boolean
  desktopSignal?: AbortSignal
}
interface Binding { origin: string, dsh: string | undefined, desktop?: string }
interface Grant extends Binding { expiresAt: number, accessToken: string, connection: string }
type RouteAccess = { mode: 'local' } | { mode: 'saas', accessToken: string }
export interface RenduPeer {
  id: string
  principal: { kind: string }
  signal: AbortSignal
}

function readCookie(req: IncomingMessage, name: string, pattern = TOKEN) {
  const raw = req.headers.cookie ?? ''
  if (raw.length > 16384) return undefined
  const values = raw.split(';').map(value => value.trim()).filter(value => value.startsWith(`${name}=`))
  const value = values.length === 1 ? values[0]?.slice(name.length + 1) : undefined
  return value && pattern.test(value) ? value : undefined
}

function cookie(origin: string, kind: 'session' | 'attempt') {
  return `${origin === PUBLIC_ORIGIN ? '__Host-' : ''}dsh_rendu_${kind}`
}
function setCookie(origin: string, kind: 'session' | 'attempt', value: string, age: number) {
  return `${cookie(origin, kind)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${origin === PUBLIC_ORIGIN ? '; Secure' : ''}`
}
const nativeCookie = (state: string) => `dsh_rendu_desktop_${digest(state)}`
const setNativeCookie = (state: string, value: string, age: number) => `${nativeCookie(state)}=${value}; Path=${CALLBACK_PATH}; HttpOnly; SameSite=Lax; Max-Age=${age}`

function requestOrigin(req: IncomingMessage, listener: string) {
  if (req.headersDistinct?.host?.length !== 1 || req.headersDistinct.origin && req.headersDistinct.origin.length !== 1) return undefined
  const bound = new URL(listener)
  const secure = bound.protocol === 'https:'
  const host = req.headers.host
  if (req.socket.localPort !== Number(bound.port || (secure ? 443 : 80))) return undefined
  if (req.socket.remoteAddress === '127.0.0.2') {
    const publicHost = new URL(PUBLIC_ORIGIN).host
    if (listener === LOOPBACK_ORIGIN && req.socket.localAddress === '127.0.0.1' &&
        (host === publicHost || host === bound.host) && req.headers['x-dsh-rendu-host'] === publicHost &&
        req.headers['x-forwarded-proto'] === 'https') return PUBLIC_ORIGIN
    return undefined
  }
  if (!['127.0.0.1', '::1'].includes(req.socket.localAddress || '') ||
      !['127.0.0.1', '::1'].includes(req.socket.remoteAddress || '') ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(bound.hostname) ||
      Object.keys(req.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-') ||
        name === 'x-dsh-rendu-host' || name === 'x-dsh-rendu-origin')) return undefined
  if (host === bound.host) return bound.origin
  if (host === `localhost${bound.port ? `:${bound.port}` : ''}`) return `${bound.protocol}//${host}`
  return undefined
}

export function sendJson(res: ServerResponse, status: number, value: unknown) {
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8' }, `${JSON.stringify(value)}\n`)
}
function send(res: ServerResponse, status: number, headers: Record<string, string | string[]>, body?: string) {
  if (res.destroyed) return
  res.writeHead(status, { ...headers, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' })
  res.end(body)
}

async function remoteAdmin(listener: string, session: string, signal: AbortSignal) {
  try {
    const response = await boundedFetch(`${listener}/auth/me`, {
      headers: { cookie: `dsh_session=${session}`, accept: 'application/json' }, signal,
    }, 4096)
    if (!response.ok) return false
    const info = await response.json() as Record<string, unknown>
    return info.authEnabled === true && info.authenticated === true && info.adminOnly === true && info.role === 'admin'
  } catch { return false }
}

export function makeRenduAccess(listener: string, {
  exchange = makeProvider(), checkAdmin = remoteAdmin, verifyIdentity = verifyCloudIdentity, now = Date.now,
  desktop = false, browserIdentity = (_peer: RenduPeer): string | undefined => undefined,
  revalidateBrowser = (_headers: IncomingMessage['headers'], _identity: string, _signal: AbortSignal): boolean => false,
} = {}) {
  const attempts = new Map<string, Attempt>()
  const grants = new Map<string, Grant>()
  const nativeListener = desktop && /^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(listener)
  const shutdown = new AbortController()
  let callbacks = 0
  const apiRequests = { local: 0, saas: 0 }
  const current = (key: string | undefined) => key && (grants.get(key)?.expiresAt ?? 0) > now() ? grants.get(key) : undefined
  function prune() {
    const time = now()
    for (const [key, value] of attempts) if (value.expiresAt <= time) attempts.delete(key)
    for (const [key, value] of grants) if (value.expiresAt <= time) grants.delete(key)
  }
  const expiryTimer = setInterval(prune, 30_000)
  expiryTimer.unref()
  const same = (value: Binding | undefined, binding: Binding) => value?.origin === binding.origin && value.dsh === binding.dsh && value.desktop === binding.desktop
  const authorizationUrl = ({ origin, state, nonce, verifier }: Attempt) => {
    const url = new URL(as.authorization_endpoint!)
    url.search = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: `${origin}${CALLBACK_PATH}`, response_type: 'code',
      scope: 'openid', state, nonce, code_challenge_method: 'S256', code_challenge: digest(verifier), prompt: 'login' }).toString()
    return url.href
  }

  async function handle(req: IncomingMessage, res: ServerResponse, action: string, peer: RenduPeer | undefined, next: (access: RouteAccess) => Promise<void>) {
    const origin = requestOrigin(req, listener)
    if (!origin) return sendJson(res, 403, { error: 'rendu-origin' })
    const native = nativeListener && origin === listener && peer?.principal.kind === 'owner' && !peer.signal.aborted &&
      /^dsh-desktop-session=[A-Za-z0-9_-]{43}$/.test(req.headers.cookie ?? '') && req.headers.origin === undefined
    const saasAvailable = origin === PUBLIC_ORIGIN || origin === LOOPBACK_ORIGIN || native
    const dsh = origin === PUBLIC_ORIGIN ? readCookie(req, 'dsh_session', DSH_COOKIE) : undefined
    const browser = peer && browserIdentity(peer)
    const binding: Binding = { origin, dsh: dsh ? digest(dsh) : browser, ...(native && { desktop: peer.id }) }
    if (origin === PUBLIC_ORIGIN && !dsh) return sendJson(res, 403, { error: 'rendu-dsh-auth' })
    const attemptKey = readCookie(req, cookie(origin, 'attempt'))
    const sessionKey = native ? `desktop:${peer.id}` : readCookie(req, cookie(origin, 'session'))
    const session = () => {
      const grant = current(sessionKey)
      return same(grant, binding) ? grant : undefined
    }
    const cancel = () => {
      if (attemptKey && same(attempts.get(attemptKey), binding)) attempts.delete(attemptKey)
    }
    if (action === 'oidc/desktop/start' || action === 'oidc/desktop/done') {
      if (!nativeListener || origin !== listener || req.method !== 'GET') return sendJson(res, 404, { error: 'not found' })
      if (action === 'oidc/desktop/done') {
        return send(res, 200, { 'Content-Type': 'text/plain; charset=utf-8' },
          '请关闭此页，返回 DeepSeek Harness 查看任督登录状态。\nClose this page and return to DeepSeek Harness to check Rendu sign-in.')
      }
      const raw = req.url ?? ''
      const ticket = raw.startsWith(`${DESKTOP_START}?ticket=`) ? raw.slice(DESKTOP_START.length + 8) : ''
      const entry = TOKEN.test(ticket) && [...attempts].find(([, value]) => value.ticket === ticket && value.desktop && !value.desktopSignal?.aborted && !value.claimed && value.expiresAt > now())
      if (!entry) return send(res, 400, { 'Content-Type': 'text/plain; charset=utf-8' }, '授权链接已失效或已打开，请返回任督二脉重试。')
      const [key, attempt] = entry
      delete attempt.ticket
      return send(res, 303, { Location: authorizationUrl(attempt), 'Set-Cookie': setNativeCookie(attempt.state, key, Math.ceil((attempt.expiresAt - now()) / 1000)) })
    }
    if (action === 'oidc/callback') {
      const raw = req.url ?? ''
      if (!(saasAvailable || (nativeListener && origin === listener)) || req.method !== 'GET' || !raw.startsWith(`${CALLBACK_PATH}?`) || raw.length > 8192) {
        return sendJson(res, 400, { error: 'rendu-callback' })
      }
      const params = new URLSearchParams(raw.slice(CALLBACK_PATH.length + 1))
      const state = params.getAll('state')
      const desktopAttempt = origin === listener && nativeListener && state.length === 1 && TOKEN.test(state[0]!)
        ? readCookie(req, nativeCookie(state[0]!)) : undefined
      const key = desktopAttempt ?? attemptKey
      const attempt = key ? attempts.get(key) : undefined
      const back = (result: string, cookies?: string[]) => {
        if (attempt?.desktop || (!attempt && nativeListener && origin === listener)) {
          return send(res, 303, { Location: DESKTOP_DONE, ...(cookies && { 'Set-Cookie': cookies }) })
        }
        if (req.headers['sec-fetch-site'] === 'cross-site') {
          return send(res, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", ...(cookies && { 'Set-Cookie': cookies }) },
            `<!doctype html><meta charset="utf-8"><a href="/#rendu-oidc=${result}">返回任督二脉 / Return to Rendu</a>`)
        }
        return send(res, 303, { Location: `/#rendu-oidc=${result}`, ...(cookies && { 'Set-Cookie': cookies }) })
      }
      if (!attempt || attempt.origin !== origin || Boolean(desktopAttempt) !== Boolean(attempt.desktop) ||
          (origin === PUBLIC_ORIGIN && !same(attempt, binding)) || attempt.desktopSignal?.aborted || attempt.ticket || attempt.claimed || attempt.expiresAt <= now() ||
          state.length !== 1 || state[0] !== attempt.state) return back('failed')
      if (callbacks >= 8) {
        if (attempt.desktop) { attempt.claimed = true; attempt.result = 'busy' }
        return back('busy')
      }
      attempt.claimed = true // Claim synchronously, before any I/O; never retry a code exchange.
      callbacks += 1
      const complete = (result: string, cookies: string[] = []) => {
        if (attempt.desktop) {
          attempt.result = result
          cookies.push(setNativeCookie(attempt.state, '', 0))
        }
        return back(result, cookies.length ? cookies : undefined)
      }
      try {
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(8000), ...(attempt.desktopSignal ? [attempt.desktopSignal] : [])])
        const codes = params.getAll('code'), errors = params.getAll('error'), issuers = params.getAll('iss')
        if (issuers.length !== 1 || issuers[0] !== ISSUER || codes.length !== 1 || !codes[0] || errors.length) return complete('failed')
        if (dsh && !await checkAdmin(listener, dsh, signal)) return complete('failed')
        if (attempt.verifyBrowser && !attempt.verifyBrowser(signal)) return complete('failed')
        const result = await exchange(attempt, params, signal)
        if (result.kind === 'role') return complete('role')
        if (await verifyIdentity(result.accessToken, signal) !== result.subject) return complete('failed')
        const expiresAt = Math.min(result.expiresAt, now() + SESSION_MS)
        if (dsh && !await checkAdmin(listener, dsh, signal)) return complete('failed')
        if (attempt.verifyBrowser && !attempt.verifyBrowser(signal)) return complete('failed')
        if (signal.aborted || res.destroyed || (key && attempts.get(key)) !== attempt || attempt.expiresAt <= now()) return complete('failed')
        const age = Math.floor((expiresAt - now()) / 1000)
        if (age < 1) return complete('failed')
        prune()
        const desktopKey = attempt.desktop ? `desktop:${attempt.desktop}` : undefined
        const previous = desktopKey ?? (sessionKey && same(current(sessionKey), attempt) ? sessionKey : undefined)
        if (!(previous && grants.has(previous)) && grants.size >= 128) return complete('busy')
        if (previous) grants.delete(previous)
        const grantKey = desktopKey ?? random()
        grants.set(grantKey, { origin: attempt.origin, dsh: attempt.dsh, desktop: attempt.desktop, expiresAt, accessToken: result.accessToken, connection: random() })
        complete('ok', desktopKey ? [] : [setCookie(origin, 'session', grantKey, age), setCookie(origin, 'attempt', '', 0)])
      } catch { complete('failed') } finally {
        if (key && !attempt.desktop) attempts.delete(key)
        callbacks -= 1
      }
      return
    }
    if (peer?.principal.kind !== 'owner' || peer.signal.aborted || (!native && !browser && origin !== PUBLIC_ORIGIN)) {
      return sendJson(res, 403, { error: 'rendu-dsh-auth' })
    }
    // Prevent cross-origin forms/frames and avoid using the normalized Origin as public proof.
    const original = origin === PUBLIC_ORIGIN ? req.headers['x-dsh-rendu-origin'] : req.headers.origin
    if (req.headers['x-dsh-rendu-request'] !== '1' || (!native && (req.method === 'POST' ? original !== origin : original !== undefined && original !== '' && original !== origin))) {
      return sendJson(res, 403, { error: 'rendu-origin' })
    }
    if (origin === PUBLIC_ORIGIN && (!dsh || !await checkAdmin(listener, dsh, AbortSignal.any([peer.signal, shutdown.signal])))) {
      return sendJson(res, 403, { error: 'rendu-dsh-auth' })
    }
    const mode = req.headers['x-dsh-rendu-mode']
    if (mode !== 'local' && mode !== 'saas') return sendJson(res, 400, { error: 'rendu-mode' })
    const grant = mode === 'saas' ? session() : undefined
    const matched = grant && req.headers['x-dsh-rendu-connection'] === grant.connection ? grant : undefined
    if (action === 'oidc/status' && req.method === 'GET') {
      const attempt = native ? [...attempts.values()].find(value => value.expiresAt > now() && same(value, binding)) : undefined
      return sendJson(res, 200, { authenticated: !!grant, saasAvailable, ...(grant ? { connection: grant.connection } : {}),
        ...(attempt?.result && { authResult: attempt.result }),
        ...(attempt && !attempt.result && { authPendingMs: attempt.expiresAt - now() }) })
    }
    if (action === 'oidc/logout' && req.method === 'POST' && mode === 'saas') {
      if (!sessionKey || !matched) return sendJson(res, 401, { error: 'rendu-login' })
      cancel()
      if (native) for (const [key, value] of attempts) if (same(value, binding)) attempts.delete(key)
      grants.delete(sessionKey)
      return send(res, 204, { 'Set-Cookie': [setCookie(origin, 'session', '', 0), setCookie(origin, 'attempt', '', 0)] })
    }
    if (action === 'oidc/start' && req.method === 'POST' && mode === 'saas') {
      if (!saasAvailable) return sendJson(res, 400, { error: 'rendu-origin' })
      prune()
      cancel()
      if (native) for (const [key, value] of attempts) if (same(value, binding)) attempts.delete(key)
      if (attempts.size >= 64) return sendJson(res, 429, { error: 'rendu-busy' })
      const key = random()
      const ticket = native ? random() : undefined
      const headers = { host: req.headers.host, cookie: req.headers.cookie }
      const attempt: Attempt = { ...binding, state: random(), nonce: random(), verifier: random(), ticket, expiresAt: now() + ATTEMPT_MS, claimed: false,
        ...(native && { desktopSignal: peer.signal }),
        ...(origin !== PUBLIC_ORIGIN && !native && browser && { verifyBrowser: signal => revalidateBrowser(headers, browser, signal) }) }
      attempts.set(key, attempt)
      if (ticket) return sendJson(res, 200, { launchUrl: `${origin}${DESKTOP_START}?ticket=${ticket}`, authPendingMs: ATTEMPT_MS })
      return send(res, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': setCookie(origin, 'attempt', key, ATTEMPT_MS / 1000) }, JSON.stringify({ url: authorizationUrl(attempt) }))
    }
    if (action.startsWith('oidc/')) return sendJson(res, 404, { error: 'not found' })
    if (mode === 'saas' && !matched) return sendJson(res, 401, { error: 'rendu-login' })
    if (apiRequests[mode] >= 16) return sendJson(res, 429, { error: 'rendu-busy' })
    apiRequests[mode] += 1
    try { await next(matched ? { mode: 'saas', accessToken: matched.accessToken } : { mode: 'local' }) }
    finally { apiRequests[mode] -= 1 }
  }
  return {
    handle,
    dispose() { shutdown.abort(); clearInterval(expiryTimer); attempts.clear(); grants.clear() },
  }
}
