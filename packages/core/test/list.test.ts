import { describe, expect, it, beforeEach } from 'vitest'
import { MemoryBackend, MemoryStore } from '@jq-memory/core'

// 管理台浏览的权限口径必须与召回完全一致：
// 「能浏览」不能比「能召回」多看到一条。
const policy = {
  version: 1,
  principals: [
    { id: 'agent:reader', kind: 'agent' as const, roles: ['reader'] },
    { id: 'user:owner', kind: 'user' as const, roles: ['owner'] },
    { id: 'service:auditor', kind: 'service' as const, roles: ['audit'] },
  ],
  rules: [
    {
      id: 'deny-secret-for-agent',
      effect: 'deny' as const,
      principals: ['role:reader'],
      actions: ['recall', 'history'],
      resources: ['classification:secret'],
    },
    {
      id: 'reader-read-project',
      effect: 'allow' as const,
      principals: ['role:reader'],
      actions: ['recall', 'history'],
      resources: ['scope:project:acme'],
      conditions: { classification: ['public', 'internal'] as const },
    },
    {
      id: 'audit-read',
      effect: 'allow' as const,
      principals: ['role:audit'],
      actions: ['audit'],
      resources: ['*'],
    },
    {
      id: 'owner-read-project',
      effect: 'allow' as const,
      principals: ['role:owner'],
      actions: ['recall', 'history', 'write', 'publish', 'forget'],
      resources: ['scope:project:acme'],
      conditions: { classification: ['public', 'internal', 'secret'] as const },
    },
  ],
}

const reader = { id: 'agent:reader', kind: 'agent' as const, roles: ['reader'], tenant: 't_acme' }
const owner = { id: 'user:owner', kind: 'user' as const, roles: ['owner'], tenant: 't_acme' }
const auditor = { id: 'service:auditor', kind: 'service' as const, roles: ['audit'], tenant: 't_acme' }

function makeBackend() {
  const store = new MemoryStore(':memory:')
  const backend = new MemoryBackend({ policy, store })
  return { store, backend }
}

describe('管理台浏览：可见范围与召回同源', () => {
  let store: MemoryStore
  let backend: MemoryBackend

  beforeEach(() => {
    const made = makeBackend()
    store = made.store
    backend = made.backend
  })

  it('列出当前主体可见的条目', () => {
    backend.writeFact(owner, { scope: 'project:acme', content: '导出用 CSV' })
    backend.writeFact(owner, { scope: 'project:acme', content: '部署走蓝鲸流水线' })
    const listed = backend.listFacts(reader)
    expect(listed.facts.length).toBe(2)
    expect(listed.total).toBe(2)
  })

  it('密级红线照常生效：reader 看不到 secret', () => {
    backend.writeFact(owner, {
      scope: 'project:acme',
      content: '这是密级条目',
      classification: 'secret',
    })
    backend.writeFact(owner, { scope: 'project:acme', content: '普通条目' })
    const readerView = backend.listFacts(reader)
    expect(readerView.facts.map((f) => f.content)).toEqual(['普通条目'])
    const ownerView = backend.listFacts(owner)
    expect(ownerView.facts.length).toBe(2)
  })

  it('看不到别的作用域的条目', () => {
    backend.writeFact(owner, { scope: 'project:acme', content: '本项目的事实' })
    const listed = backend.listFacts(reader, { scope: 'project:other' })
    expect(listed.facts.length).toBe(0)
  })

  it('待批条目默认不列出；显式要且有发布权时才列出', () => {
    backend.writeFact(owner, {
      scope: 'project:acme',
      content: '要不要切到新方案',
      kind: 'decision',
    })
    expect(backend.listFacts(owner).facts.length).toBe(0)
    const withPending = backend.listFacts(owner, { includePending: true })
    expect(withPending.facts.length).toBe(1)
    expect(withPending.facts[0]!.status).toBe('pending')
    expect(backend.listFacts(reader, { includePending: true }).facts.length).toBe(0)
  })

  it('关键词过滤生效，且不影响权限', () => {
    backend.writeFact(owner, { scope: 'project:acme', content: '导出用 CSV' })
    backend.writeFact(owner, { scope: 'project:acme', content: '部署走蓝鲸流水线' })
    const hit = backend.listFacts(reader, { query: '蓝鲸' })
    expect(hit.facts.length).toBe(1)
    expect(hit.facts[0]!.content).toBe('部署走蓝鲸流水线')
  })

  it('分页与总数一致', () => {
    for (let i = 0; i < 5; i += 1) {
      backend.writeFact(owner, { scope: 'project:acme', content: '条目 ' + i })
    }
    const page = backend.listFacts(reader, { limit: 2, offset: 0 })
    expect(page.facts.length).toBe(2)
    expect(page.total).toBe(5)
    const page2 = backend.listFacts(reader, { limit: 2, offset: 4 })
    expect(page2.facts.length).toBe(1)
  })

  it('已失效（被顶替）的旧版本默认不列出，显式要才列出', () => {
    backend.writeFact(owner, {
      scope: 'project:acme',
      subject: 'editor',
      predicate: 'choice',
      object: 'vscode',
      content: '编辑器用 vscode',
    })
    backend.writeFact(owner, {
      scope: 'project:acme',
      subject: 'editor',
      predicate: 'choice',
      object: 'cursor',
      content: '编辑器改用 cursor',
    })
    expect(backend.listFacts(owner).facts.length).toBe(1)
    const all = backend.listFacts(owner, { includeExpired: true })
    expect(all.facts.length).toBe(2)
  })

  it('浏览会写审计', () => {
    backend.writeFact(owner, { scope: 'project:acme', content: '可审计的事实' })
    backend.listFacts(reader)
    const records = backend.auditQuery(auditor, { limit: 50 })
    expect(records.some((r) => r.action === 'browse')).toBe(true)
  })
})
