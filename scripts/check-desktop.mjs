// Run with the installed DSH Desktop executable in Node mode. Only a synthetic
// credential and an isolated loopback listener are used; no identity calls.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RenduStore } from '../lib/store.js'

const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const load = name => import(require.resolve(`@deepseek-ai/${name}`))
const { Context } = await load('cordis')
const { WebServer } = await load('dsh-host-webserver')
const ctx = new Context()
const handles = []
const add = async (...args) => {
  const handle = ctx.plugin(...args)
  handles.push(handle)
  await handle
}
const scratch = await mkdtemp(join(tmpdir(), 'rendu-desktop-check-'))
const openStore = RenduStore.open
RenduStore.open = () => openStore(join(scratch, 'rendu.sqlite'))

try {
  const secret = randomBytes(32).toString('base64url')
  await add(WebServer, { host: '127.0.0.1', port: 0 })
  await add(await load('dsh-client-connection'))
  await add(await load('dsh-host-authentication-desktop'), { readSecret: () => secret })
  await add((await load('dsh-credentials-local')).default, { path: join(scratch, 'credentials.yaml'), watch: false })
  await add(ctx => {
    ctx.provide('profileContext', { name: 'desktop' })
    ctx.provide('tools', { register: () => () => {} })
    ctx.provide('systemPrompt', { section: () => () => {} })
    ctx.provide('sessionController', { list: async () => ({ items: [] }) })
    ctx.provide('llm', {})
  })
  await add(await import('../lib/rendu.js'))
  const origin = ctx.webServer.getOrigin()
  const call = (url, init) => fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2000), ...init })
  const rpc = (action, mode, init = {}) => call(`${origin}/api/rendu/${action}`, {
    ...init, headers: { cookie: `dsh-desktop-session=${secret}`, 'x-dsh-rendu-request': '1', 'x-dsh-rendu-mode': mode, ...init.headers },
  })
  const { status: unauthenticated } = await call(`${origin}/api/rendu/state`)
  assert.equal(unauthenticated, 401)
  const local = await rpc('state', 'local')
  assert.equal(local.status, 200)
  assert.deepEqual((await local.json()).projects, [])
  const state = await rpc('oidc/status', 'saas')
  assert.equal(state.status, 200)
  assert.deepEqual(await state.json(), { authenticated: false, saasAvailable: true, renewalVersion: 3, refreshable: false, persistent: process.platform === 'darwin' })
  assert.equal((await rpc('state', 'saas')).status, 401)

  const start = await rpc('oidc/start', 'saas', { method: 'POST' })
  assert.equal(start.status, 200)
  const launch = new URL((await start.json()).launchUrl)
  assert.equal(launch.origin, origin)
  const opened = await call(launch)
  assert.equal(opened.status, 303)
  const provider = new URL(opened.headers.get('location'))
  assert.equal(provider.origin, 'https://auth.stephenyang.site')
  assert.equal(provider.searchParams.get('code_challenge_method'), 'S256')
  const callback = new URL(provider.searchParams.get('redirect_uri'))
  assert.equal(callback.origin, origin)
  callback.search = new URLSearchParams({ state: provider.searchParams.get('state'), iss: 'https://auth.stephenyang.site/auth/v1/', error: 'access_denied' })
  const returned = await call(callback, { headers: { 'sec-fetch-site': 'cross-site', cookie: opened.headers.get('set-cookie').split(';')[0] } })
  assert.equal(returned.status, 303)
  const completion = await call(new URL(returned.headers.get('location'), origin), { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(completion.status, 200)
  assert.equal((await (await rpc('oidc/status', 'saas')).json()).authResult, 'failed')
  console.log('DSH Desktop: local state 200, SaaS status 200 and login available, unauthenticated data 401, native callback reports denial')
} finally {
  for (const handle of handles.reverse()) await handle.dispose()
  RenduStore.open = openStore
  await rm(scratch, { recursive: true, force: true })
}
