import { brief, normalizeState, reduce, snapshot } from './model.js'

const BASE = 'https://apis.stephenyang.site/rendu/api/v1/'
const MAX_STATE_BYTES = 1_048_576

export class CloudError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function failure(status: number) {
  if (status === 401 || status === 403) return new CloudError(401, 'rendu-login')
  if (status === 409) return new CloudError(409, '云端有更新，请刷新后重试。')
  if (status === 413) return new CloudError(413, '云端愿景图已超过大小限制。')
  if (status === 429) return new CloudError(429, 'rendu-busy')
  return new CloudError(502, '云端服务暂不可用，本地数据没有变动。')
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const graphId = /^[a-f0-9-]{36}$/i

// The public storage API accepts owner-written JSON. Only a bounded tree reaches the shared reducer.
function cloudGraph(value: unknown) {
  if (!record(value) || !record(value.settings) || !record(value.projects) || !record(value.nodes)) throw failure(502)
  const projects = Object.entries(value.projects)
  const nodes = Object.entries(value.nodes)
  if (projects.length > 40 || nodes.length > 400) throw failure(413)
  for (const [id, project] of projects) {
    if (!graphId.test(id) || !record(project) || project.id !== id) throw failure(502)
  }
  const parents = new Map<string, { project: string, parent: string | null }>()
  const roots = new Set<string>()
  for (const [id, node] of nodes) {
    if (!graphId.test(id) || !record(node) || node.id !== id || typeof node.projectId !== 'string' ||
        !Object.hasOwn(value.projects, node.projectId) || (node.parentId !== null && typeof node.parentId !== 'string')) throw failure(502)
    if (node.parentId === null) {
      if (roots.has(node.projectId)) throw failure(502)
      roots.add(node.projectId)
    }
    parents.set(id, { project: node.projectId, parent: node.parentId })
    node.sessions = []
    delete node.assigneeSessionId
  }
  if (roots.size !== projects.length) throw failure(502)
  for (const node of parents.values()) {
    let current = node
    for (let depth = 1; current.parent !== null; depth += 1) {
      const parent = parents.get(current.parent)
      if (!parent || parent.project !== node.project || depth >= 8) throw failure(502)
      current = parent
    }
  }
  return normalizeState(value)
}

async function readResponse(res: Response, limit: number) {
  const reader = res.body?.getReader()
  if (!reader) throw failure(502)
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) throw failure(413)
      chunks.push(value)
    }
  } finally { void reader.cancel().catch(() => {}) }
  const result: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
  if (!record(result)) throw failure(502)
  return result
}

export function createCloud(fetchRequest = fetch) {
  async function request(path: 'me' | 'state', token: string, init: RequestInit = {}) {
    const timeout = AbortSignal.timeout(4000)
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    const headers = new Headers(init.headers)
    headers.set('authorization', `Bearer ${token}`)
    headers.set('accept', 'application/json')
    try {
      const res = await fetchRequest(`${BASE}${path}`, { ...init, headers, signal, redirect: 'error' })
      if (!res.ok) {
        void res.body?.cancel().catch(() => {})
        throw failure(res.status)
      }
      return await readResponse(res, path === 'me' ? 4096 : 2 * MAX_STATE_BYTES)
    } catch (error) {
      if (error instanceof CloudError) throw error
      throw failure(502)
    }
  }

  async function load(token: string) {
    const { state, revision } = await request('state', token)
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || (revision === 0) !== (state === null)) throw failure(502)
    return { revision, graph: state === null ? normalizeState(null) : cloudGraph(state) }
  }

  return {
    async verifyIdentity(token: string, signal: AbortSignal) {
      const { sub } = await request('me', token, { signal })
      if (typeof sub !== 'string' || !sub) throw failure(502)
      return sub
    },
    async snapshot(token: string) {
      return snapshot((await load(token)).graph)
    },
    async list(token: string) {
      const { graph } = await load(token)
      const roots = new Map(Object.values(graph.nodes).filter(node => node.parentId === null).map(node => [node.projectId, node.id]))
      return snapshot(graph).projects.map(project => ({ ...project, rootId: roots.get(project.id) }))
    },
    async brief(token: string, nodeId: string) {
      const { graph } = await load(token)
      const text = brief(graph, nodeId)
      return { text, nodeId, projectId: graph.nodes[nodeId]!.projectId }
    },
    async mutate(token: string, command: Record<string, unknown>, assertCurrent?: () => Promise<void>) {
      if (['dispatch', 'import_legacy', 'link_session', 'unlink_session', 'add_output'].includes(String(command.action))) {
        throw new CloudError(400, '此操作只在任督本地模式可用。')
      }
      const { revision, graph } = await load(token)
      const { state, result } = reduce(graph, command)
      cloudGraph(state)
      const body = JSON.stringify({ revision, state })
      if (Buffer.byteLength(body) > MAX_STATE_BYTES) throw failure(413)
      // Resolve the affected IDs/status without a second potentially stale read,
      // even if the node is outside the active project or has been deleted.
      const nodeId = typeof result.nodeId === 'string' ? result.nodeId : typeof result.rootId === 'string' ? result.rootId : undefined
      const node = nodeId ? state.nodes[nodeId] : undefined
      const projectId = node?.projectId ?? (nodeId ? graph.nodes[nodeId]?.projectId : undefined)
      if (projectId) result.projectId = projectId
      if (node) {
        result.status = node.status
        result.progress = node.progress
      }
      // The desktop grant may have changed while GET was in flight. Never issue
      // a write after that grant is invalidated, and never retry a conflict.
      if (assertCurrent) await assertCurrent()
      // Compare-and-swap: never reapply a stale command automatically.
      await request('state', token, { method: 'PUT', headers: { 'content-type': 'application/json' }, body })
      return { snapshot: snapshot(state), result }
    },
  }
}

export const cloud = createCloud()
export const verifyCloudIdentity = cloud.verifyIdentity
