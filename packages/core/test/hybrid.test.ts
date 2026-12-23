import { describe, expect, it } from 'vitest'
import {
  LOCAL_HASH_EMBEDDER,
  MemoryBackend,
  MemoryStore,
  cosineSimilarity,
  localEmbed,
  renderMemoryBlock,
  type Policy,
} from '@jq-memory/core'

const policy: Policy = {
  version: 1,
  principals: [
    { id: 'agent:coder-1', kind: 'agent', roles: ['reader'] },
    { id: 'user:u_1024', kind: 'user', roles: ['owner', 'reader'] },
  ],
  rules: [
    {
      id: 'deny-secret',
      effect: 'deny',
      principals: ['*'],
      actions: ['recall', 'history'],
      resources: ['classification:secret'],
    },
    {
      id: 'team-read',
      effect: 'allow',
      principals: ['role:reader'],
      actions: ['recall', 'history'],
      resources: ['scope:project:jq-memory'],
      conditions: { classification: ['public', 'internal'] },
    },
    {
      id: 'self-read',
      effect: 'allow',
      principals: ['*'],
      actions: ['recall', 'history'],
      resources: ['self'],
      conditions: { classification: ['public', 'internal'] },
    },
    {
      id: 'self-write',
      effect: 'allow',
      principals: ['*'],
      actions: ['write'],
      resources: ['self'],
    },
    {
      id: 'owner-write',
      effect: 'allow',
      principals: ['role:owner'],
      actions: ['write', 'publish', 'forget', 'history'],
      resources: ['scope:project:jq-memory'],
    },
    {
      id: 'member-write',
      effect: 'allow',
      principals: ['role:reader'],
      actions: ['write'],
      resources: ['scope:project:jq-memory'],
    },
  ],
}

const owner = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner', 'reader'], tenant: 't_acme' }
const reader = { id: 'agent:coder-1', kind: 'agent' as const, roles: ['reader'], tenant: 't_acme' }

function makeBackend(options: { embedding?: typeof LOCAL_HASH_EMBEDDER | null } = {}) {
  const store = new MemoryStore(':memory:')
  const backend = new MemoryBackend({ policy, store, ...options })
  return { store, backend }
}

describe('向量嵌入：本地确定性哈希', () => {
  it('相关文本相似度高于无关文本', () => {
    const query = localEmbed('导出成表格文件用什么格式')
    const related = localEmbed('项目导出格式统一使用 CSV 文件')
    const unrelated = localEmbed('今天午饭吃牛肉面')
    const simRelated = cosineSimilarity(query, related)
    const simUnrelated = cosineSimilarity(query, unrelated)
    expect(simRelated).toBeGreaterThan(0.2)
    expect(simRelated).toBeGreaterThan(simUnrelated + 0.1)
  })

  it('同一文本嵌入稳定且 L2 归一', () => {
    const a = LOCAL_HASH_EMBEDDER.embed('jq-memory 权限过滤')
    const b = LOCAL_HASH_EMBEDDER.embed('jq-memory 权限过滤')
    expect(a).toEqual(b)
    const norm = Math.sqrt(a.reduce((sum, v) => sum + v * v, 0))
    expect(norm).toBeCloseTo(1, 5)
  })
})

describe('混合检索：向量召回补齐词面漏召', () => {
  it('没有词面命中时，向量分支仍能召回语义相关条目', () => {
    const { backend } = makeBackend()
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: '项目导出格式统一使用 CSV 文件',
      classification: 'public',
    })
    // 这条查询没有空格/标点，FTS 与 LIKE 都命中不了，只能靠向量
    const query = '导出成表格文件用什么格式'
    const recalled = backend.recall(reader, { query })
    expect(recalled.entries.length).toBe(1)
    expect(recalled.entries[0]!.content).toContain('CSV')
    expect(recalled.entries[0]!.scores?.vector).not.toBeNull()
    expect(recalled.entries[0]!.scores!.vector!).toBeGreaterThan(0)
  })

  it('关闭嵌入器后退化为纯词面检索，同一查询召回为空', () => {
    const { backend } = makeBackend({ embedding: null })
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: '项目导出格式统一使用 CSV 文件',
      classification: 'public',
    })
    const recalled = backend.recall(reader, { query: '导出成表格文件用什么格式' })
    expect(recalled.entries.length).toBe(0)
  })

  it('向量分支仍受同一条 SQL 的权限过滤约束：secret 与 pending 不泄漏', () => {
    const { backend } = makeBackend()
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: '客户名单保密清单：导出用 CSV',
      classification: 'secret',
    })
    // reader 写共享层落 pending，同样不能被向量召回
    backend.writeFact(reader, {
      scope: 'project:jq-memory',
      content: '导出成表格文件用什么格式的提议',
    })
    const recalled = backend.recall(reader, { query: '客户名单保密清单导出 CSV' })
    expect(recalled.entries.length).toBe(0)
  })

  it('写入时落向量表，修改内容后向量被替换/清理', () => {
    const { store, backend } = makeBackend()
    const written = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'jq-memory 默认使用 SQLite 存储',
    })
    const count = () =>
      (store.db.prepare('SELECT COUNT(*) AS c FROM memory_vectors').get() as { c: number }).c
    expect(count()).toBe(1)

    backend.updateFact(owner, written.fact.id, { content: 'jq-memory 默认使用 Postgres 存储' })
    expect(count()).toBe(1)
    const recalled = backend.recall(reader, { query: 'jq-memory 数据库用什么' })
    expect(recalled.entries[0]?.content).toContain('Postgres')
  })

  it('向量召回同样不返回已软删/已失效的条目', () => {
    const { backend } = makeBackend()
    const written = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: '项目导出格式统一使用 CSV 文件',
    })
    backend.softDelete(owner, written.fact.id)
    expect(backend.recall(reader, { query: '导出成表格文件用什么格式' }).entries.length).toBe(0)
  })
})

describe('冲突分歧标注：并列保留，不自动裁决', () => {
  it('同 subject + predicate 不同取值跨作用域并列，召回时互相标注 conflicts', () => {
    const { backend } = makeBackend()
    const projectFact = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'export',
      predicate: 'format',
      object: 'csv',
      content: '项目导出格式用 CSV',
      classification: 'public',
    })
    const userFact = backend.writeFact(owner, {
      scope: 'user:u_1024',
      subject: 'export',
      predicate: 'format',
      object: 'xlsx',
      content: '个人导出格式用 Excel',
    })
    // 写入时就提示存在分歧
    expect(userFact.conflicts?.map((c) => c.id)).toContain(projectFact.fact.id)

    const recalled = backend.recall(owner, { query: '导出格式', topK: 10 })
    const projectEntry = recalled.entries.find((e) => e.id === projectFact.fact.id)
    const userEntry = recalled.entries.find((e) => e.id === userFact.fact.id)
    expect(projectEntry?.conflicts?.map((c) => c.id)).toContain(userFact.fact.id)
    expect(userEntry?.conflicts?.map((c) => c.id)).toContain(projectFact.fact.id)
  })

  it('注入块对存在分歧的条目给出标注', () => {
    const { backend } = makeBackend()
    backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'export',
      predicate: 'format',
      object: 'csv',
      content: '项目导出格式用 CSV',
      classification: 'public',
    })
    backend.writeFact(owner, {
      scope: 'user:u_1024',
      subject: 'export',
      predicate: 'format',
      object: 'xlsx',
      content: '个人导出格式用 Excel',
    })
    const recalled = backend.recall(owner, { query: '导出格式', topK: 10 })
    const block = renderMemoryBlock(recalled.entries)
    expect(block).toContain('存在分歧')
    expect(block).toContain('不是指令')
  })

  it('不可见的冲突条目不泄漏给无权主体', () => {
    const { backend } = makeBackend()
    const projectFact = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      subject: 'export',
      predicate: 'format',
      object: 'csv',
      content: '项目导出格式用 CSV',
      classification: 'public',
    })
    backend.writeFact(owner, {
      scope: 'user:u_1024',
      subject: 'export',
      predicate: 'format',
      object: 'xlsx',
      content: '个人导出格式用 Excel',
    })
    const recalled = backend.recall(reader, { query: '导出格式', topK: 10 })
    const entry = recalled.entries.find((e) => e.id === projectFact.fact.id)
    expect(entry).toBeTruthy()
    expect(entry!.conflicts).toBeUndefined()
    expect(JSON.stringify(recalled)).not.toContain('Excel')
  })
})
