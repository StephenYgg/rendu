import { cloud, CloudError } from './cloud.js'

type WithToken = <T>(fn: (token: string, assertCurrent: () => Promise<void>) => Promise<T>) => Promise<T>
type ToolApi = Pick<typeof cloud, 'list' | 'brief' | 'mutate'>

const scope = '任督 SaaS 云端（已登录账号）'
const localOnly = new Set(['dispatch', 'import_legacy', 'link_session', 'unlink_session', 'add_output', 'list_outputs', 'set_refresh'])

function bad(message: string): never {
  throw new CloudError(400, message)
}

function text(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = Object.hasOwn(args, key) ? args[key] : undefined
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string' || (required && !value.trim())) bad(`请提供有效的 ${key}。`)
  return value
}

function id(args: Record<string, unknown>, key: string): string {
  const value = text(args, key, true)!
  if (!/^[a-f0-9-]{36}$/i.test(value)) bad(`请提供有效的 ${key}。`)
  return value
}

// Copy only fields that belong to this action. Do not forward source, session
// links, arbitrary reducer commands, or UI state as part of an agent mutation.
function mutation(args: Record<string, unknown>, action: string): Record<string, unknown> {
  const fields: Record<string, unknown> = { action }
  const copyText = (key: string, required = false) => {
    const value = text(args, key, required)
    if (value !== undefined) fields[key] = value
  }
  switch (action) {
    case 'create_project':
      copyText('title', true)
      copyText('vision', true)
      break
    case 'create_node':
      fields.parentId = id(args, 'parentId')
      copyText('title', true)
      copyText('intent')
      if (Object.hasOwn(args, 'side')) {
        if (args.side !== 'left' && args.side !== 'right') bad('side 只能是 left 或 right。')
        fields.side = args.side
      }
      break
    case 'evaluate':
      fields.action = 'update_project'
      fields.projectId = id(args, 'projectId')
      fields.evaluation = text(args, 'evaluation') ?? ''
      break
    case 'update_project':
      fields.projectId = id(args, 'projectId')
      copyText('title')
      copyText('evaluation')
      if (!Object.hasOwn(fields, 'title') && !Object.hasOwn(fields, 'evaluation')) bad('没有要更新的项目字段。')
      break
    case 'delete_project':
      fields.projectId = id(args, 'projectId')
      break
    case 'delete_node':
      fields.nodeId = id(args, 'nodeId')
      break
    case 'update_node':
    case 'set_status':
      fields.nodeId = id(args, 'nodeId')
      fields.source = 'agent'
      for (const key of ['title', 'intent', 'notes', 'dueAt', 'status']) copyText(key, key === 'status' && action === 'set_status')
      if (Object.hasOwn(args, 'progress')) {
        if (typeof args.progress !== 'number' || !Number.isInteger(args.progress) || args.progress < 0 || args.progress > 100) bad('进度要填 0 到 100 的整数。')
        fields.progress = args.progress
      }
      if (Object.keys(fields).length === 3) bad('没有要更新的节点字段。')
      break
    default:
      if (localOnly.has(action)) bad('此操作只在任督本地模式可用，SaaS 不支持。不会回退到本地。')
      bad('SaaS 不支持该操作。不会回退到本地。')
  }
  return fields
}

export async function runCloudTool(args: Record<string, unknown>, withToken: WithToken, api: ToolApi = cloud) {
  if (!Object.hasOwn(args, 'mode') || args.mode !== 'saas') bad('必须显式指定 mode=saas 才能操作任督 SaaS。')
  const action = typeof args.action === 'string' ? args.action : ''
  if (action === 'list') {
    return withToken(async (token, assertCurrent) => {
      await assertCurrent()
      const projects = await api.list(token)
      await assertCurrent()
      const lines = projects.map(project => `projectId：${project.id}｜rootId：${project.rootId}｜${project.title}｜${project.progressLabel}`)
      return { ok: true, mode: 'saas', text: `${scope}\n${lines.length ? lines.join('\n') : '还没有项目。'}`, projects }
    })
  }
  if (action === 'brief') {
    const nodeId = id(args, 'nodeId')
    return withToken(async (token, assertCurrent) => {
      await assertCurrent()
      const { text: summary, projectId } = await api.brief(token, nodeId)
      await assertCurrent()
      return { ok: true, mode: 'saas', text: `${scope}\nprojectId：${projectId}｜nodeId：${nodeId}\nSaaS 不支持本地会话关联或产出登记。\n${summary}`, nodeId, projectId }
    })
  }
  // Reject unsupported actions and malformed IDs before obtaining credentials.
  const command = mutation(args, action)
  return withToken(async (token, assertCurrent) => {
    await assertCurrent()
    const { result } = await api.mutate(token, command, assertCurrent)
    const description = action === 'evaluate' ? '项目评价已更新。'
      : action === 'delete_project' ? '项目已删除。'
      : action === 'delete_node' ? `已删除节点及其子树（共 ${String(result.removed ?? 1)} 个节点）。`
      : action === 'create_project' ? '项目已创建。'
      : action === 'create_node' ? '节点已创建。'
      : '已更新。'
    // The reducer result carries affected IDs, not credentials or raw state.
    return { ok: true, mode: 'saas', text: `${scope}\n${description}\n${JSON.stringify(result)}`, result }
  })
}
