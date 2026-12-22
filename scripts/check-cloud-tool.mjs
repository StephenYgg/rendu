import assert from 'node:assert/strict'
import test from 'node:test'
import { createCloud, CloudError } from '../lib/cloud.js'
import { runCloudTool } from '../lib/cloud-tool.js'

const token = 'credential-fixture-not-real'

function fixture() {
  let revision = 0
  let state = null
  let cancelled = false
  let conflicted = false
  let cancelOnRead = false
  let loggedOut = false
  let authCalls = 0
  const calls = []
  const api = createCloud(async (url, init) => {
    assert.equal(url, 'https://apis.stephenyang.site/rendu/api/v1/state')
    assert.equal(init.headers.get('authorization'), `Bearer ${token}`)
    calls.push(init.method || 'GET')
    if (init.method !== 'PUT') {
      if (cancelOnRead) cancelled = true
      return Response.json({ state, revision })
    }
    assert.equal(cancelled, false, 'a cancelled grant must not reach PUT')
    if (conflicted) return new Response(null, { status: 409 })
    const next = JSON.parse(init.body)
    assert.equal(next.revision, revision)
    state = next.state
    revision += 1
    return Response.json({ state, revision })
  })
  async function withToken(fn) {
    authCalls += 1
    if (loggedOut) throw new CloudError(401, 'rendu-login')
    return fn(token, async () => {
      if (cancelled) throw new CloudError(409, '登录已变更')
    })
  }
  return {
    run: args => runCloudTool({ mode: 'saas', ...args }, withToken, api),
    state: () => structuredClone(state),
    authCalls: () => authCalls,
    calls,
    conflict: () => { conflicted = true },
    cancelOnRead: () => { cancelOnRead = true },
    logout: () => { loggedOut = true },
  }
}

test('only explicitly scoped SaaS operations can acquire a grant or access state', async () => {
  const f = fixture()
  for (const mode of [undefined, 'local', 'auto', 'cloud']) {
    await assert.rejects(f.run({ action: 'create_project', mode, title: 'Project', vision: 'Vision' }), { status: 400 })
  }
  for (const action of ['dispatch', 'import_legacy', 'link_session', 'unlink_session', 'add_output', 'list_outputs', 'set_refresh', 'move_node', 'create_sample', 'select_project', 'constructor', '__proto__', 'renewal_status', '', 'unexpected']) {
    await assert.rejects(f.run({ action }), { status: 400 })
  }
  await assert.rejects(f.run({ action: 'delete_node', nodeId: '__proto__' }), { status: 400 })
  assert.equal(f.authCalls(), 0)
  assert.deepEqual(f.calls, [])
  assert.equal(f.state(), null)
  f.logout()
  await assert.rejects(f.run({ action: 'create_project', title: 'Project', vision: 'Vision' }), { status: 401 })
  assert.deepEqual(f.calls, [], 'no local or remote fallback on unavailable credentials')
  assert.equal(f.state(), null)
})

test('SaaS allowlisted graph operations return usable IDs for inactive projects and do not leak a grant', async () => {
  const f = fixture()
  const empty = await f.run({ action: 'list' })
  assert.equal(empty.mode, 'saas')
  assert.equal(empty.projects.length, 0)
  assert.match(empty.text, /SaaS/)

  const first = await f.run({ action: 'create_project', title: 'First project', vision: 'First vision' })
  const second = await f.run({ action: 'create_project', title: 'Second project', vision: 'Second vision', activate: true, source: 'human', evaluation: 'injected' })
  const { projectId, rootId } = second.result
  assert.equal(f.state().settings.activeProjectId, first.result.projectId, 'UI state is not an allowed agent mutation')
  assert.equal(f.state().projects[projectId].evaluation, '')
  assert.ok(projectId && rootId)

  const listed = await f.run({ action: 'list' })
  assert.equal(listed.projects.find(p => p.id === projectId).rootId, rootId)
  assert.ok(listed.text.includes(rootId))
  const child = await f.run({ action: 'create_node', parentId: rootId, title: 'Work', intent: 'Child intent', source: 'human', progress: 100, sessions: [{ sessionId: 'local session' }], side: 'left' })
  const { nodeId } = child.result
  assert.equal(child.result.projectId, projectId)
  assert.equal(f.state().nodes[nodeId].status, 'backlog')
  assert.deepEqual(f.state().nodes[nodeId].sessions, [])

  const updated = await f.run({ action: 'update_node', nodeId, notes: 'Agent note', progress: 100, dueAt: '2027-01-01', source: 'human', status: 'doing', sessions: [{}] })
  assert.equal(updated.result.projectId, projectId)
  assert.equal(updated.result.status, 'confirm')
  assert.equal(f.state().nodes[nodeId].progress, 100)
  assert.equal(f.state().nodes[nodeId].status, 'confirm')
  assert.deepEqual(f.state().nodes[nodeId].sessions, [])
  const status = await f.run({ action: 'set_status', nodeId, status: 'done', source: 'human' })
  assert.equal(status.result.status, 'confirm')

  const summary = await f.run({ action: 'brief', nodeId })
  assert.equal(summary.projectId, projectId)
  assert.equal(summary.nodeId, nodeId)
  for (const expected of ['SaaS', 'Second vision', 'Second project', 'Agent note', nodeId, projectId]) assert.ok(summary.text.includes(expected))
  await f.run({ action: 'update_project', projectId, title: 'Renamed', view: { zoom: 0.4 } })
  assert.equal(f.state().projects[projectId].title, 'Renamed')
  assert.equal(f.state().projects[projectId].view.zoom, 1)
  await f.run({ action: 'evaluate', projectId, evaluation: 'Useful evaluation' })
  assert.equal(f.state().projects[projectId].evaluation, 'Useful evaluation')
  assert.match((await f.run({ action: 'brief', nodeId })).text, /Useful evaluation/)

  const removed = await f.run({ action: 'delete_node', nodeId })
  assert.equal(removed.result.nodeId, nodeId)
  assert.equal(removed.result.projectId, projectId)
  assert.equal(f.state().nodes[nodeId], undefined)
  await assert.rejects(f.run({ action: 'delete_node', nodeId: rootId }), /主节点/)
  const deleted = await f.run({ action: 'delete_project', projectId })
  assert.equal(deleted.result.projectId, projectId)
  assert.equal(f.state().projects[projectId], undefined)
  assert.equal(f.state().projects[first.result.projectId].title, 'First project')
  for (const response of [empty, first, second, listed, child, updated, status, summary, removed, deleted]) {
    assert.equal(response.mode, 'saas')
    assert.ok(!JSON.stringify(response).includes(token))
  }
})

test('SaaS conflict does not retry CAS; revocation after GET prevents PUT', async () => {
  const f = fixture()
  f.conflict()
  await assert.rejects(f.run({ action: 'create_project', title: 'Project', vision: 'Vision' }), { status: 409 })
  assert.deepEqual(f.calls, ['GET', 'PUT'])
  assert.equal(f.state(), null)

  const cancelled = fixture()
  cancelled.cancelOnRead()
  await assert.rejects(cancelled.run({ action: 'create_project', title: 'Project', vision: 'Vision' }), /登录已变更/)
  assert.deepEqual(cancelled.calls, ['GET'])
  assert.equal(cancelled.state(), null)

  const read = fixture()
  read.cancelOnRead()
  await assert.rejects(read.run({ action: 'list' }), /登录已变更/)
  assert.deepEqual(read.calls, ['GET'])
})
