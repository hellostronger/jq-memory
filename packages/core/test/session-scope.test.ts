import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import {
  MemoryBackend,
  MemoryStore,
  parsePolicy,
  type Principal,
} from '@jq-memory/core'

/**
 * 会话层隔离：调用方声明自己哪一场会话后，会话层记忆只在本场可见。
 *
 * 修之前的漏洞：策略里 session-self-read 的「scope:session:*」在可读作用域里
 * 退化成前缀 session:，owner:self 只判「属主 == 主体」——
 * 于是同一主体的所有会话互相可见。会话 id 只写在 scope 键里做标记，读侧没人比。
 */

const policy = parsePolicy({
  version: 1,
  principals: [
    { id: 'user:u_1024', kind: 'user', roles: ['owner', 'reader'] },
    { id: 'user:u_2048', kind: 'user', roles: ['reader'] },
  ],
  rules: [
    {
      id: 'deny-secret',
      effect: 'deny',
      principals: ['*'],
      actions: ['recall'],
      resources: ['classification:secret'],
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
      id: 'session-self-read',
      effect: 'allow',
      principals: ['*'],
      actions: ['recall', 'history'],
      resources: ['scope:session:*', 'owner:self'],
    },
    {
      id: 'session-self-write',
      effect: 'allow',
      principals: ['*'],
      actions: ['write'],
      resources: ['scope:session:*', 'owner:self'],
    },
  ],
})

const owner: Principal = {
  id: 'user:u_1024',
  kind: 'user',
  roles: ['owner', 'reader'],
  tenant: 't_acme',
}
const other: Principal = {
  id: 'user:u_2048',
  kind: 'user',
  roles: ['reader'],
  tenant: 't_acme',
}

let store: MemoryStore
let backend: MemoryBackend

beforeAll(() => {
  store = new MemoryStore(':memory:')
  backend = new MemoryBackend({ policy, store })
  backend.writeFact(owner, { scope: 'session:session-A', content: '我的代号是 A' })
  backend.writeFact(owner, { scope: 'session:session-B', content: '我的代号是 B' })
  backend.writeFact(owner, { scope: 'user:u_1024', content: '我的长期代号是中文' })
})

afterAll(() => {
  store.close()
})

describe('会话层隔离', () => {
  it('声明会话后只召回本场会话的条目', () => {
    const result = backend.recall(owner, {
      query: '代号',
      sessionScope: 'session:session-A',
    })
    const scopes = result.entries.map((e) => e.scope)
    expect(scopes).toContain('session:session-A')
    expect(scopes).not.toContain('session:session-B')
    // 个人层不受影响：长期记忆照常可读
    expect(scopes).toContain('user:u_1024')
  })

  it('不声明会话时保持旧行为：同一主体的所有会话都可见', () => {
    const result = backend.recall(owner, { query: '代号' })
    const scopes = result.entries.map((e) => e.scope)
    expect(scopes).toContain('session:session-A')
    expect(scopes).toContain('session:session-B')
  })

  it('声明一个没有内容的会话：会话层召不到东西，个人层照旧', () => {
    const result = backend.recall(owner, {
      query: '代号',
      sessionScope: 'session:session-empty',
    })
    const scopes = result.entries.map((e) => e.scope)
    expect(scopes).not.toContain('session:session-A')
    expect(scopes).not.toContain('session:session-B')
    expect(scopes).toContain('user:u_1024')
  })

  it('声明会话也越不了权：别人的会话条目仍然读不到', () => {
    const result = backend.recall(other, {
      query: '代号',
      sessionScope: 'session:session-A',
    })
    expect(result.entries.map((e) => e.scope)).not.toContain('session:session-A')
  })

  it('决策轨迹里留下的也是本场会话那条', () => {
    const result = backend.recall(owner, {
      query: '代号',
      sessionScope: 'session:session-B',
    })
    const allowed = result.trace.filter((t) => t.effect === 'allow')
    for (const entry of allowed) {
      if (entry.scope?.startsWith('session:')) {
        expect(entry.scope).toBe('session:session-B')
      }
    }
  })
})
