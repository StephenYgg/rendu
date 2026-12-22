import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as oauth from 'oauth4webapi'
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from 'jose'
import { CloudError, verifyCloudIdentity } from './cloud.js'
import type { DesktopGrantStore, StoredGrant } from './desktop-grant-store.js'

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
const REFRESHABLE_SESSION_MS = 12 * 60 * 60_000
const TOKEN_MAX = 16384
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
  const timeout = AbortSignal.timeout(url === as.token_endpoint ? 15_000 : 4000)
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
  async function verifyId(token: string, nonce: string, initial: boolean) {
    if (token.length > TOKEN_MAX) throw new Error('invalid ID token')
    const { payload } = await jwtVerify(token, async (header) => {
      if (!header.kid || header.kid.length > 256) throw new Error('invalid key id')
      try { return await jwks(header) } catch (error) {
        if ((header.alg !== 'EdDSA' && header.alg !== 'Ed25519') || !(error instanceof Error) ||
          !('code' in error) || error.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw error
        return jwks({ ...header, alg: header.alg === 'EdDSA' ? 'Ed25519' : 'EdDSA' })
      }
    }, { issuer: ISSUER, audience: CLIENT_ID, algorithms: ALGORITHMS, requiredClaims: ['sub', 'iat', 'exp', ...(initial ? ['nonce'] : [])] })
    if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 255 ||
      ((initial || payload.nonce !== undefined) && payload.nonce !== nonce) ||
      (payload.typ !== undefined && payload.typ !== 'Id') || payload.azp !== CLIENT_ID ||
      (Array.isArray(payload.aud) && payload.aud.some(value => value !== CLIENT_ID)) ||
      typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 + 10 || typeof payload.exp !== 'number') {
      throw new Error('invalid claims')
    }
    const role = Array.isArray(payload.roles) && payload.roles.every(item => typeof item === 'string') && payload.roles.includes(ROLE)
    return { subject: payload.sub, expiresAt: payload.exp * 1000, role }
  }
  async function exchange(attempt: Attempt, callback: URLSearchParams, signal: AbortSignal) {
    const params = oauth.validateAuthResponse(as, client, callback, attempt.state)
    const started = Date.now()
    const response = await oauth.authorizationCodeGrantRequest(as, client, oauth.None(), params,
      `${attempt.origin}${CALLBACK_PATH}`, attempt.verifier, { signal, [oauth.customFetch]: fetchRequest })
    const tokens = await oauth.processAuthorizationCodeResponse(as, client, response, { expectedNonce: attempt.nonce, requireIdToken: true })
    if (!tokens.id_token) throw new Error('missing ID token')
    const id = await verifyId(tokens.id_token, attempt.nonce, true)
    if (!id.role) return { kind: 'role' } as const
    const access = accessTokens(tokens, started)
    return { kind: 'ok', subject: id.subject, ...access,
      expiresAt: Math.min(id.expiresAt, access.expiresAt) } as const
  }
  async function refresh(token: string, subject: string, nonce: string, signal: AbortSignal): Promise<AccessTokens> {
    const started = Date.now()
    const response = await oauth.refreshTokenGrantRequest(as, client, oauth.None(), token, { signal, [oauth.customFetch]: fetchRequest })
    const tokens = await oauth.processRefreshTokenResponse(as, client, response)
    const access = accessTokens(tokens, started)
    if (tokens.id_token !== undefined) {
      const id = await verifyId(tokens.id_token, nonce, false)
      if (id.subject !== subject || !id.role) throw new Error('invalid refreshed identity')
      access.expiresAt = Math.min(id.expiresAt, access.expiresAt)
    }
    // Rauthy rotates refresh tokens. Never reuse the submitted token after the response or an unknown outcome.
    return access
  }
  return Object.assign(exchange, { refresh })
}

const defaultProvider = makeProvider()

// Check connectivity without spending a refresh token. In particular, macOS
// may run timers during maintenance wakes before the network is available.
async function checkRefreshNetwork(signal: AbortSignal) {
  const response = await boundedFetch(`${ISSUER}.well-known/openid-configuration`, { signal })
  if (!response.ok) throw new Error('identity discovery unavailable')
  const metadata = await response.json() as { issuer?: unknown, token_endpoint?: unknown } | null
  if (metadata?.issuer !== ISSUER || metadata.token_endpoint !== as.token_endpoint) throw new Error('identity discovery mismatch')
}

interface AccessTokens { expiresAt: number, accessToken: string, refreshToken?: string }
function accessTokens(tokens: oauth.TokenEndpointResponse, started: number): AccessTokens {
  if (tokens.token_type !== 'bearer' || !tokens.access_token || tokens.access_token.length > TOKEN_MAX ||
      typeof tokens.expires_in !== 'number' || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0 ||
      !Number.isSafeInteger(started + tokens.expires_in * 1000)) throw new Error('invalid access token')
  const refreshToken = tokens.refresh_token
  if (refreshToken !== undefined && (!refreshToken || refreshToken.length > TOKEN_MAX)) throw new Error('invalid refresh token')
  let expiresAt = started + tokens.expires_in * 1000
  try {
    const { exp } = decodeJwt(tokens.access_token)
    // A decoded claim can only shorten the usable window; cloud verifies the token.
    if (typeof exp === 'number' && Number.isSafeInteger(exp * 1000)) expiresAt = Math.min(expiresAt, exp * 1000)
  } catch { /* opaque access token */ }
  return { accessToken: tokens.access_token, expiresAt, refreshToken }
}

function refreshAt(tokens: AccessTokens) {
  // Rauthy can revoke a grant for use before nbf. Unverified claims only delay use, never grant access.
  const token = tokens.refreshToken
  if (!token) return tokens.expiresAt
  try {
    const { nbf } = decodeJwt(token)
    if (typeof nbf === 'number' && Number.isSafeInteger(nbf * 1000)) return Math.max(tokens.expiresAt - 45_000, nbf * 1000 + 1000)
  } catch { /* opaque refresh token */ }
  return tokens.expiresAt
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
  storedGeneration?: string
}
interface Binding { origin: string, dsh: string | undefined, desktop?: string }
interface Grant extends Binding {
  hardExpiresAt: number
  tokens: AccessTokens
  subject: string
  nonce: string
  connection: string
  pending?: AccessTokens
  retryVerifyAt?: number
  retryRefreshAt?: number
  inFlight?: Promise<void>
  blocked?: boolean
  desktopSignal?: AbortSignal
  stored?: StoredGrant
}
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
  exchange = defaultProvider, refresh = defaultProvider.refresh, checkAdmin = remoteAdmin, verifyIdentity = verifyCloudIdentity, now = Date.now,
  desktop = false, browserIdentity = (_peer: RenduPeer): string | undefined => undefined,
  revalidateBrowser = (_headers: IncomingMessage['headers'], _identity: string, _signal: AbortSignal): boolean => false,
  reportRenewal = (_stage: string) => {},
  preflight: checkNetwork = undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
  desktopStore = undefined as DesktopGrantStore | undefined,
} = {}) {
  const preflight = checkNetwork ?? (refresh === defaultProvider.refresh ? checkRefreshNetwork : async (_signal: AbortSignal) => {})
  const attempts = new Map<string, Attempt>()
  const grants = new Map<string, Grant>()
  const nativeListener = desktop && /^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(listener)
  const shutdown = new AbortController()
  // Only the private Desktop transport and trusted local Host tools may use
  // this slot. It is not a Web cookie, peer identity or caller-controlled key.
  const persistentDesktop = nativeListener && !!desktopStore
  const desktopOwner = 'rendu-desktop-owner'
  const desktopBinding: Binding = { origin: listener, dsh: undefined, desktop: desktopOwner }
  const desktopKey = `desktop:${desktopOwner}`
  let nativePeer: RenduPeer | undefined
  let callbacks = 0
  let lastDesktopRenewal: { stage: string, at: number } | undefined
  function note(grant: Grant, stage: string) {
    if (grant.desktop) lastDesktopRenewal = { stage, at: now() }
    reportRenewal(stage)
  }
  const copyTokens = (tokens: AccessTokens): AccessTokens => ({ accessToken: tokens.accessToken, expiresAt: tokens.expiresAt,
    ...(tokens.refreshToken && { refreshToken: tokens.refreshToken }) })
  const storedSnapshot = (grant: Grant): StoredGrant => ({ generation: grant.stored!.generation, subject: grant.subject, nonce: grant.nonce,
    tokens: copyTokens(grant.tokens), ...(grant.pending && { pending: copyTokens(grant.pending) }), ...(grant.blocked && { blocked: true }) })
  async function persist(key: string, grant: Grant, value: StoredGrant | null) {
    if (!grant.stored || !desktopStore) return true
    try {
      if (await desktopStore.compareAndSet(grant.stored, value)) {
        if (value) grant.stored = value
        return true
      }
      note(grant, 'storage-generation-changed')
    } catch {
      note(grant, 'storage-unavailable')
    }
    if (grants.get(key) === grant) grants.delete(key)
    return false
  }
  // Rebind only after admission through the native Desktop credential. Never
  // persist the ephemeral port, owner peer ID, connection ID or DSH cookie.
  let syncChain: Promise<void> = Promise.resolve()
  function desktopTransaction<T>(fn: () => Promise<T>) {
    const work = syncChain.then(fn)
    syncChain = work.then(() => {}, () => {})
    return work
  }
  function syncDesktop(key: string, binding: Binding, signal: AbortSignal) {
    return desktopTransaction(async () => {
      if (!desktopStore || shutdown.signal.aborted || signal.aborted) return
      if ([...grants].some(([otherKey, value]) => otherKey !== key && value.desktop && !value.desktopSignal?.aborted)) return
      const existing = grants.get(key)
      if (existing?.inFlight) return // It owns the local rotation; CAS protects disk.
      const saved = await desktopStore.readVersion()
      if (shutdown.signal.aborted || signal.aborted || grants.get(key) !== existing || existing?.inFlight) return
      if (!saved.grant) { if (existing?.stored) grants.delete(key); return }
      if (existing?.stored && JSON.stringify(existing.stored) === JSON.stringify(saved.grant)) return
      const record = saved.grant
      if ((record.blocked && record.tokens.expiresAt <= now()) ||
          (record.tokens.expiresAt <= now() && !record.tokens.refreshToken && !(record.pending && record.pending.expiresAt > now()))) {
        if (existing?.stored) grants.delete(key)
        return
      }
      const restored: Grant = { ...binding, desktopSignal: signal, hardExpiresAt: Infinity,
        subject: record.subject, nonce: record.nonce, tokens: copyTokens(record.tokens),
        pending: record.pending && copyTokens(record.pending), blocked: record.blocked,
        stored: record, connection: existing?.stored?.generation === record.generation ? existing.connection : random() }
      grants.set(key, restored)
      note(restored, 'restored')
    })
  }
  const apiRequests = { local: 0, saas: 0 }
  const live = (grant: Grant) => !grant.desktopSignal?.aborted && grant.hardExpiresAt > now() && (grant.tokens.expiresAt > now() ||
    (!grant.blocked && Boolean(grant.tokens.refreshToken || grant.inFlight || (grant.pending && grant.pending.expiresAt > now()))))
  const current = (key: string | undefined) => {
    const grant = key ? grants.get(key) : undefined
    return grant && live(grant) ? grant : undefined
  }
  function prune() {
    const time = now()
    for (const [key, value] of attempts) if (value.expiresAt <= time) attempts.delete(key)
    for (const [key, value] of grants) if (!live(value)) grants.delete(key)
  }
  // Desktop grants are tied to the admitted native peer. Maintain them even when
  // the panel is hidden or unmounted; Web grants remain request-driven.
  function maintain() {
    prune()
    const jobs: Promise<void>[] = []
    for (const [key, grant] of grants) {
      if (grant.desktop && grant.desktopSignal && !grant.desktopSignal.aborted) {
        const job = renew(key, grant)
        if (job) jobs.push(job)
      }
    }
    return Promise.all(jobs)
  }
  const expiryTimer = setInterval(maintain, 5000)
  expiryTimer.unref()
  const same = (value: Binding | undefined, binding: Binding) => value?.origin === binding.origin && value.dsh === binding.dsh && value.desktop === binding.desktop
  function renew(key: string, grant: Grant) {
    const valid = () => !shutdown.signal.aborted && !grant.desktopSignal?.aborted && grants.get(key) === grant && grant.hardExpiresAt > now()
    if (!valid()) return
    if (grant.inFlight) return grant.inFlight
    if (grant.blocked || (grant.pending ? (grant.retryVerifyAt ?? 0) > now() : !grant.tokens.refreshToken || refreshAt(grant.tokens) > now() || (grant.retryRefreshAt ?? 0) > now())) return
    const job = Promise.resolve().then(async () => {
      if (!valid()) return
      if (!grant.pending) {
        try {
          await preflight(AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]))
        } catch {
          if (valid()) {
            grant.retryRefreshAt = now() + 15_000
            note(grant, 'network-unavailable')
          }
          return
        }
        if (!valid()) return
        const token = grant.tokens.refreshToken!
        delete grant.tokens.refreshToken // Spend before I/O, even when the outcome is unknown.
        if (grant.stored && !await persist(key, grant, storedSnapshot(grant))) return
        if (!valid()) return
        try {
          const candidate = await refresh(token, grant.subject, grant.nonce, AbortSignal.any([shutdown.signal, AbortSignal.timeout(20_000)]))
          if (!valid()) return
          grant.pending = candidate
          if (grant.stored && !await persist(key, grant, storedSnapshot(grant))) return
        } catch (error) {
          if (valid()) {
            grant.blocked = true
            if (grant.stored) await persist(key, grant, storedSnapshot(grant))
            note(grant, error instanceof oauth.ResponseBodyError ? 'refresh-rejected' : 'refresh-failed')
          }
          return
        }
      }
      const candidate = grant.pending
      if (candidate.expiresAt <= now()) {
        delete grant.pending
        grant.blocked = true
        if (grant.stored) await persist(key, grant, storedSnapshot(grant))
        return
      }
      try {
        const subject = await verifyIdentity(candidate.accessToken, AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]))
        if (!valid()) return
        delete grant.pending
        if (subject !== grant.subject) {
          note(grant, 'subject-mismatch')
          await persist(key, grant, null)
          if (grants.get(key) === grant) grants.delete(key)
          return
        }
        grant.tokens = candidate
        if (grant.stored && !await persist(key, grant, storedSnapshot(grant))) return
        delete grant.retryRefreshAt
        note(grant, candidate.refreshToken ? 'refresh-ok' : 'refresh-no-replacement')
      } catch (error) {
        if (!valid()) return
        if (error instanceof CloudError && error.status === 401) {
          note(grant, 'identity-rejected')
          await persist(key, grant, null)
          if (grants.get(key) === grant) grants.delete(key)
        } else {
          note(grant, 'identity-unavailable')
          grant.retryVerifyAt = now() + 5000 // Retry verification only, never the token exchange.
        }
      }
    })
    return grant.inFlight = job.finally(() => { delete grant.inFlight })
  }
  async function withDesktopGrant<T>(operation: (token: string, assertCurrent: () => Promise<void>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!persistentDesktop || !desktopStore) throw new CloudError(403, 'SaaS Agent 操作仅支持启用安全凭据存储的 Desktop；请先在任督面板登录。')
    const cancelled = () => shutdown.signal.aborted || signal?.aborted
    if (cancelled()) throw new CloudError(409, '操作已取消。')
    if (apiRequests.saas >= 16) throw new CloudError(429, 'rendu-busy')
    apiRequests.saas += 1
    try {
      try { await syncDesktop(desktopKey, desktopBinding, shutdown.signal) }
      catch { throw new CloudError(503, '任督本地安全凭据暂不可用，请稍后重试。') }
      const grant = current(desktopKey)
      if (!grant) throw new CloudError(401, '请先在任督 SaaS 面板登录。')
      const assertCurrent = async () => {
        if (cancelled()) throw new CloudError(409, '操作已取消。')
        if (current(desktopKey) !== grant) throw new CloudError(409, '任督登录状态已变化，请重新确认目标账号。')
        try {
          const saved = await desktopStore.readVersion()
          if (grant.stored ? saved.generation !== grant.stored.generation : !!saved.grant) {
            throw new CloudError(409, '任督登录状态已变化，请重新确认目标账号。')
          }
        } catch (error) {
          if (error instanceof CloudError) throw error
          throw new CloudError(503, '任督本地安全凭据暂不可用，请稍后重试。')
        }
        if (cancelled() || current(desktopKey) !== grant) throw new CloudError(409, '任督登录状态已变化或操作已取消。')
      }
      const renewal = renew(desktopKey, grant)
      if (renewal) await renewal
      await assertCurrent()
      if (grant.tokens.expiresAt <= now()) throw new CloudError(grant.tokens.refreshToken || grant.pending ? 503 : 401,
        grant.tokens.refreshToken || grant.pending ? '云端续期暂时不可用，将自动重试。' : '请在任督 SaaS 面板重新登录。')
      const value = await operation(grant.tokens.accessToken, assertCurrent)
      await assertCurrent()
      return value
    } finally { apiRequests.saas -= 1 }
  }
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
    const binding: Binding = native && persistentDesktop ? desktopBinding : { origin, dsh: dsh ? digest(dsh) : browser, ...(native && { desktop: peer.id }) }
    if (origin === PUBLIC_ORIGIN && !dsh) return sendJson(res, 403, { error: 'rendu-dsh-auth' })
    const attemptKey = readCookie(req, cookie(origin, 'attempt'))
    const sessionKey = native ? `desktop:${binding.desktop}` : readCookie(req, cookie(origin, 'session'))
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
        const tokens: AccessTokens = { expiresAt: result.expiresAt, accessToken: result.accessToken, refreshToken: result.refreshToken }
        const hardExpiresAt = tokens.refreshToken ? (attempt.desktop ? Infinity : now() + REFRESHABLE_SESSION_MS) : Math.min(tokens.expiresAt, now() + SESSION_MS)
        if (dsh && !await checkAdmin(listener, dsh, signal)) return complete('failed')
        if (attempt.verifyBrowser && !attempt.verifyBrowser(signal)) return complete('failed')
        if (signal.aborted || res.destroyed || (key && attempts.get(key)) !== attempt || attempt.expiresAt <= now()) return complete('failed')
        const age = Math.floor((hardExpiresAt - now()) / 1000)
        if (age < 1 || tokens.expiresAt <= now()) return complete('failed')
        prune()
        const desktopKey = attempt.desktop ? `desktop:${attempt.desktop}` : undefined
        const previous = desktopKey ?? (sessionKey && same(current(sessionKey), attempt) ? sessionKey : undefined)
        if (!(previous && grants.has(previous)) && grants.size >= 128) return complete('busy')
        const grantKey = desktopKey ?? random()
        const grant: Grant = { origin: attempt.origin, dsh: attempt.dsh, desktop: attempt.desktop,
          hardExpiresAt, tokens, subject: result.subject, nonce: attempt.nonce, connection: random(), desktopSignal: persistentDesktop && attempt.desktop ? shutdown.signal : attempt.desktopSignal }
        if (desktopKey && desktopStore) {
          const saved = await desktopTransaction(async () => {
            if (shutdown.signal.aborted || attempt.desktopSignal?.aborted || (key && attempts.get(key)) !== attempt) return false
            grant.stored = { generation: random(), subject: result.subject, nonce: attempt.nonce, tokens: copyTokens(tokens) }
            if (!await desktopStore.compareGeneration(attempt.storedGeneration, tokens.refreshToken ? grant.stored : null)) return false
            if (!tokens.refreshToken) delete grant.stored
            if (shutdown.signal.aborted || attempt.desktopSignal?.aborted) return false
            grants.set(grantKey, grant)
            return true
          })
          if (!saved) return complete('failed')
        } else {
          if (previous) grants.delete(previous)
          grants.set(grantKey, grant)
        }
        if (desktopKey) lastDesktopRenewal = { stage: tokens.refreshToken ? 'signed-in-refreshable' : 'signed-in-no-refresh-token', at: now() }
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
    if (mode === 'saas' && native && persistentDesktop) {
      if (nativePeer && !nativePeer.signal.aborted && nativePeer.id !== peer.id) return sendJson(res, 401, { error: 'rendu-login' })
      nativePeer = peer
    }
    if (mode === 'saas' && native && sessionKey && desktopStore) {
      try { await syncDesktop(sessionKey, binding, shutdown.signal) }
      catch { return sendJson(res, 503, { error: '任督本地安全凭据暂不可用，请稍后重试。' }) }
    }
    const grant = mode === 'saas' ? session() : undefined
    const matched = grant && req.headers['x-dsh-rendu-connection'] === grant.connection ? grant : undefined
    if (action === 'oidc/status' && req.method === 'GET') {
      const attempt = native ? [...attempts.values()].find(value => value.expiresAt > now() && same(value, binding)) : undefined
      return sendJson(res, 200, { authenticated: !!grant, saasAvailable, ...(grant ? { connection: grant.connection } : {}),
        ...(native && { renewalVersion: 3, renewal: lastDesktopRenewal, refreshable: !!(grant?.tokens.refreshToken || grant?.pending || grant?.inFlight), persistent: !!desktopStore }),
        ...(attempt?.result && { authResult: attempt.result }),
        ...(attempt && !attempt.result && { authPendingMs: attempt.expiresAt - now() }) })
    }
    if (action === 'oidc/logout' && req.method === 'POST' && mode === 'saas') {
      if (!sessionKey || !matched) return sendJson(res, 401, { error: 'rendu-login' })
      cancel()
      if (native) for (const [key, value] of attempts) if (same(value, binding)) attempts.delete(key)
      if (native && desktopStore && matched.stored) {
        try {
          if (!await desktopTransaction(async () => {
            if (grants.get(sessionKey) !== matched) return false
            if (!await desktopStore.compareGeneration(matched.stored?.generation, null)) return false
            grants.delete(sessionKey)
            return true
          })) return sendJson(res, 409, { error: '登录状态已变化，请刷新后重试。' })
        } catch { return sendJson(res, 503, { error: '无法清除安全凭据，请稍后重试退出。' }) }
      }
      if (grants.get(sessionKey) === matched) grants.delete(sessionKey)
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
      if (native && desktopStore) {
        try { await desktopTransaction(async () => {
          attempt.storedGeneration = (await desktopStore.readVersion()).generation
          for (const [key, value] of attempts) if (same(value, binding)) attempts.delete(key)
          attempts.set(key, attempt)
        }) }
        catch { return sendJson(res, 503, { error: '无法读取本地安全凭据，请稍后重试。' }) }
      } else attempts.set(key, attempt)
      if (ticket) return sendJson(res, 200, { launchUrl: `${origin}${DESKTOP_START}?ticket=${ticket}`, authPendingMs: ATTEMPT_MS })
      return send(res, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': setCookie(origin, 'attempt', key, ATTEMPT_MS / 1000) }, JSON.stringify({ url: authorizationUrl(attempt) }))
    }
    if (action.startsWith('oidc/')) return sendJson(res, 404, { error: 'not found' })
    if (mode === 'saas' && !matched) return sendJson(res, 401, { error: 'rendu-login' })
    if (apiRequests[mode] >= 16) return sendJson(res, 429, { error: 'rendu-busy' })
    apiRequests[mode] += 1
    try {
      if (matched && sessionKey) {
        const renewal = renew(sessionKey, matched)
        if (renewal) await renewal
        if (peer.signal.aborted || res.destroyed || shutdown.signal.aborted) return
        if (session() !== matched) return sendJson(res, 401, { error: 'rendu-login' })
        if (matched.tokens.expiresAt <= now()) {
          const retryable = !!(matched.pending || matched.tokens.refreshToken)
          return sendJson(res, retryable ? 503 : 401, { error: retryable ? '云端续期暂时不可用，将自动重试。' : 'rendu-login' })
        }
        await next({ mode: 'saas', accessToken: matched.tokens.accessToken })
      } else await next({ mode: 'local' })
    }
    finally { apiRequests[mode] -= 1 }
  }
  return {
    handle,
    maintain,
    withDesktopGrant,
    async renewalStatus() {
      const grant = [...grants.values()].find(value => value.desktop && live(value))
      let saved = false, storageAvailable = !!desktopStore
      if (desktopStore) {
        try { saved = !!(await desktopStore.readVersion()).grant }
        catch { storageAvailable = false }
      }
      return { renewalVersion: 3, desktop: nativeListener, persistent: !!desktopStore, authenticated: !!grant,
        saved, storageAvailable,
        refreshable: !!(grant?.tokens.refreshToken || grant?.pending || grant?.inFlight),
        renewal: lastDesktopRenewal ?? null }
    },
    dispose() { shutdown.abort(); clearInterval(expiryTimer); attempts.clear(); grants.clear() },
  }
}
