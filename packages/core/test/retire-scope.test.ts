import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import {
  MemoryBackend,
  MemoryStore,
  parsePolicy,
  type Principal,
} from '@jq-memory/core'

/**
 * 按 scope 退役：会话层的生命周期等于作用域的生命周期。
 *
 * 不用 TTL 的理由：TTL 按时间猜「这场对话大概没用了」，会误伤隔几天回来
 * 继续同一场对话的人。scope 键不变，记忆就该一直在；对话被删了才整体退场。
 */

const policy = parsePolicy({
  version: 1,
  principals: [
    { id: 'user:u_1024', kind: 'user', roles: ['owner', 'reader'] },
    { id: 'service:auditor', kind: 'service', roles: ['audit', 'admin'] },
  ],
  rules: [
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
    {
      id: 'admin-forget',
      effect: 'allow',
      principals: ['role:admin'],
      actions: ['forget'],
      resources: ['*'],
    },
  ],
})

const owner: Principal = {
  id: 'user:u_1024',
  kind: 'user',
  roles: ['owner', 'reader'],
  tenant: 't_acme',
}
const admin: Principal = {
  id: 'service:auditor',
  kind: 'service',
  roles: ['audit', 'admin'],
  tenant: 't_acme',
}

let store: MemoryStore
let backend: MemoryBackend

beforeAll(() => {
  store = new MemoryStore(':memory:')
  backend = new MemoryBackend({ policy, store })
  backend.writeFact(owner, { scope: 'session:session-A', content: 'A1' })
  backend.writeFact(owner, { scope: 'session:session-A', content: 'A2' })
  backend.writeFact(owner, { scope: 'session:session-B', content: 'B1' })
})

afterAll(() => {
  store.close()
})

describe('按 scope 退役', () => {
  it('退役一个 scope：这个作用域的条目全部退场，别的不动', () => {
    const result = backend.retireScope(admin, 'session:session-A')
    expect(result.retired).toBe(2)
    const scopes = backend
      .recall(owner, { query: 'A1', sessionScope: 'session:session-A' })
      .entries.map((e) => e.scope)
    expect(scopes).not.toContain('session:session-A')
    // 另一场会话不受影响
    const b = backend.recall(owner, { query: 'B1', sessionScope: 'session:session-B' })
    expect(b.entries.map((e) => e.scope)).toContain('session:session-B')
  })

  it('退役后记忆不再被任何会话召回', () => {
    const all = backend.recall(owner, { query: 'A' })
    expect(all.entries.map((e) => e.scope)).not.toContain('session:session-A')
  })

  it('退役空 scope 不报错', () => {
    const result = backend.retireScope(admin, 'session:session-nothing')
    expect(result.retired).toBe(0)
  })

  it('非 admin 不能退役整个作用域', () => {
    expect(() => backend.retireScope(owner, 'session:session-B')).toThrow(/admin/)
  })

  it('scope 格式非法直接拒绝', () => {
    expect(() => backend.retireScope(admin, 'not-a-scope')).toThrow()
  })
})
