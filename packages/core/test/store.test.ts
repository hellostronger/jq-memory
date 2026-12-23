import { describe, expect, it, beforeEach } from 'vitest'
import { MemoryBackend, MemoryStore } from '@jq-memory/core'

const policy = {
  version: 1,
  principals: [
    { id: 'agent:coder-1', kind: 'agent' as const, roles: ['reader'] },
    { id: 'user:u_1024', kind: 'user' as const, roles: ['owner'] },
  ],
  rules: [
    {
      id: 'deny-secret',
      effect: 'deny' as const,
      principals: ['*'],
      actions: ['recall'],
      resources: ['classification:secret'],
    },
    {
      id: 'team-read',
      effect: 'allow' as const,
      principals: ['role:reader'],
      actions: ['recall'],
      resources: ['scope:project:jq-memory'],
      conditions: { classification: ['public', 'internal'] as const },
    },
    {
      id: 'self-read',
      effect: 'allow' as const,
      principals: ['*'],
      actions: ['recall', 'history'],
      resources: ['self'],
      conditions: { classification: ['public', 'internal'] as const },
    },
    {
      id: 'self-write',
      effect: 'allow' as const,
      principals: ['*'],
      actions: ['write'],
      resources: ['self'],
    },
    {
      id: 'owner-write',
      effect: 'allow' as const,
      principals: ['role:owner'],
      actions: ['write', 'publish', 'forget', 'history'],
      resources: ['scope:project:jq-memory'],
    },
    {
      id: 'member-write',
      effect: 'allow' as const,
      principals: ['role:reader'],
      actions: ['write'],
      resources: ['scope:project:jq-memory'],
    },
  ],
}

const owner = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner'], tenant: 't_acme' }
const reader = { id: 'agent:coder-1', kind: 'agent' as const, roles: ['reader'], tenant: 't_acme' }

function makeBackend() {
  const store = new MemoryStore(':memory:')
  const backend = new MemoryBackend({ policy, store })
  return { store, backend }
}

describe('写入链：幂等、替换、留痕', () => {
  let store: MemoryStore
  let backend: MemoryBackend

  beforeEach(() => {
    const made = makeBackend()
    store = made.store
    backend = made.backend
  })

  it('同值重写是 noop', () => {
    const first = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'editor',
      predicate: 'choice',
      object: 'vim',
      content: 'jq-memory 编辑器用 vim',
    })
    const second = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'editor',
      predicate: 'choice',
      object: 'vim',
      content: 'jq-memory 编辑器用 vim',
    })
    expect(second.op).toBe('noop')
    expect(second.fact.id).toBe(first.fact.id)
  })

  it('异值写入顶替旧记录，旧记录保留而不是抹掉', () => {
    const first = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'editor',
      predicate: 'choice',
      object: 'vim',
      content: 'jq-memory 编辑器用 vim',
    })
    const second = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'editor',
      predicate: 'choice',
      object: 'vscode',
      content: 'jq-memory 编辑器改用 vscode',
    })
    expect(second.op).toBe('supersede')
    const old = store.getFact(first.fact.id)!
    expect(old.validTo).not.toBeNull()
    expect(old.supersededBy).toBe(second.fact.id)
    const current = store.findCurrentFact('t_acme', 'project', 'jq-memory', 'editor', 'choice')
    expect(current!.object).toBe('vscode')
  })

  it('同一主体同一谓词只允许一条当前有效', () => {
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'editor',
      predicate: 'choice',
      object: 'vim',
      content: 'jq-memory 编辑器用 vim',
    })
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'editor',
      predicate: 'choice',
      object: 'vscode',
      content: 'jq-memory 编辑器改用 vscode',
    })
    const current = store.listFacts({ tenantId: 't_acme' }).filter(
      (f) => f.subject === 'editor' && f.validTo === null,
    )
    expect(current.length).toBe(1)
  })

  it('共享作用域的普通成员写入落 pending，默认不可召回', () => {
    const result = backend.writeFact(reader, {
      scope: 'project:jq-memory',
      content: 'jq-memory 提议：统一用 pnpm',
    })
    expect(result.op).toBe('pending')
    expect(result.fact.status).toBe('pending')
    const recalled = backend.recall(reader, { query: 'jq-memory pnpm' })
    expect(recalled.entries.length).toBe(0)
  })

  it('owner 写入直接生效', () => {
    const result = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'jq-memory 项目用 sqlite 存储',
    })
    expect(result.fact.status).toBe('active')
  })
})

describe('读取链：过滤在 SQL 里', () => {
  it('secret 条目对 reader 不可见', () => {
    const { backend } = makeBackend()
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'jq-memory 公开约定：导出用 CSV',
      classification: 'public',
    })
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'jq-memory 密级条目：客户名单在此',
      classification: 'secret',
    })
    const recalled = backend.recall(reader, { query: 'jq-memory' })
    expect(recalled.entries.length).toBe(1)
    expect(recalled.entries[0]!.classification).toBe('public')
    const denied = recalled.trace.filter((t) => t.effect === 'deny')
    expect(denied.length).toBeGreaterThan(0)
  })

  it('软删的条目不进任何召回', () => {
    const { backend } = makeBackend()
    const written = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'jq-memory 待删除条目 sqlite',
    })
    backend.softDelete(owner, written.fact.id)
    const recalled = backend.recall(owner, { query: 'jq-memory sqlite' })
    expect(recalled.entries.length).toBe(0)
  })

  it('请求别人的作用域时收敛为空并给出轨迹', () => {
    const { backend } = makeBackend()
    backend.writeFact(owner, {
      scope: 'user:u_1024',
      content: 'jq-memory 个人偏好 vim',
    })
    const recalled = backend.recall(reader, { query: 'jq-memory', scope: 'user:u_1024' })
    expect(recalled.entries.length).toBe(0)
    expect(recalled.trace.some((t) => t.reason === 'scope_not_readable')).toBe(true)
  })
})
