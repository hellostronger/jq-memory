import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  MemoryBackend,
  MemoryStore,
  parsePolicy,
  type Policy,
} from '@jq-memory/core'
import { createApp } from '../../packages/server/src/app.js'

/**
 * 回归测试：之前实测复现过的三个缺陷，锁住不再犯。
 */

const policy: Policy = parsePolicy(
  parseYaml(readFileSync(fileURLToPath(new URL('../../', import.meta.url)) + 'policy.yaml', 'utf-8')),
)

describe('回归 1：跨租户读/写泄漏', () => {
  let store: MemoryStore
  let backend: MemoryBackend
  const a = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner', 'reader'], tenant: 'tenantA' }
  const b = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner', 'reader'], tenant: 'tenantB' }

  beforeAll(() => {
    store = new MemoryStore(':memory:')
    backend = new MemoryBackend({ policy, store })
  })
  afterAll(() => store.close())

  it('另一个租户的主体读不到本租户条目的内容', () => {
    const written = backend.writeFact(a, {
      scope: 'project:jq-memory',
      content: '租户A的机密内容 ABC123',
      classification: 'public',
    })
    expect(() => backend.provenance(b, written.fact.id)).toThrow(/记忆不存在/)
    expect(() => backend.updateFact(b, written.fact.id, { content: '被篡改' })).toThrow(/记忆不存在/)
    expect(() => backend.softDelete(b, written.fact.id)).toThrow(/记忆不存在/)
    // 本租户仍然正常
    expect(backend.provenance(a, written.fact.id).fact.content).toContain('机密内容')
  })

  it('召回链本来就按租户收敛（回归基线）', () => {
    backend.writeFact(a, { scope: 'project:jq-memory', content: '只属于租户A的记忆', classification: 'public' })
    const recalled = backend.recall(b, { query: '租户A' })
    expect(recalled.entries.length).toBe(0)
  })
})

describe('回归 2：策略解析 fail-closed', () => {
  it('缺 principals 的规则直接报错，不会变成放行给所有人', () => {
    expect(() =>
      parsePolicy({
        version: 1,
        principals: [{ id: 'user:a', kind: 'user', roles: ['reader'] }],
        rules: [{ id: 'typo', effect: 'allow', actions: ['recall'], resources: ['scope:project:x'] }],
      }),
    ).toThrow(/principals/)
  })

  it('缺 actions 的规则直接报错', () => {
    expect(() =>
      parsePolicy({
        version: 1,
        principals: [{ id: 'user:a', kind: 'user', roles: ['reader'] }],
        rules: [{ id: 'typo', effect: 'allow', principals: ['*'], resources: ['scope:project:x'] }],
      }),
    ).toThrow(/actions/)
  })

  it('effect 拼错直接报错，不静默当成 deny', () => {
    expect(() =>
      parsePolicy({
        version: 1,
        principals: [],
        rules: [{ id: 'typo', effect: 'Allow', principals: ['*'], actions: ['recall'] }],
      }),
    ).toThrow(/effect/)
  })

  it('正常的策略仍然能解析', () => {
    const p = parsePolicy({
      version: 1,
      principals: [{ id: 'user:a', kind: 'user', roles: ['reader'] }],
      rules: [{ id: 'ok', effect: 'allow', principals: ['role:reader'], actions: ['recall'] }],
    })
    expect(p.rules.length).toBe(1)
  })
})

describe('回归 3：共享层提议语义', () => {
  let store: MemoryStore
  let backend: MemoryBackend
  const owner = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner', 'reader'], tenant: 't_acme' }
  const member = { id: 'agent:coder-1', kind: 'agent' as const, roles: ['reader'], tenant: 't_acme' }

  beforeAll(() => {
    store = new MemoryStore(':memory:')
    backend = new MemoryBackend({ policy, store })
  })
  afterAll(() => store.close())

  it('未批准的提议不会顶掉 owner 的当前值', () => {
    const first = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'owner 的值 A',
      subject: 's',
      predicate: 'p',
      object: 'A',
      classification: 'public',
    })
    expect(first.op).toBe('add')

    const proposal = backend.writeFact(member, {
      scope: 'project:jq-memory',
      content: 'member 的提议 B',
      subject: 's',
      predicate: 'p',
      object: 'B',
      classification: 'public',
    })
    expect(proposal.op).toBe('pending')
    expect(proposal.supersededId).toBeNull()

    // owner 的当前值必须还在
    const current = store.findCurrentFact('t_acme', 'project', 'jq-memory', 's', 'p')
    expect(current?.id).toBe(first.fact.id)
    expect(current?.object).toBe('A')
    const recalled = backend.recall(owner, { query: 'owner 的值' })
    expect(recalled.entries.some((e) => e.content.includes('owner 的值 A'))).toBe(true)
  })

  it('批准提议时顶掉同 key 的当前值，且不报 500', () => {
    const proposal = backend.writeFact(member, {
      scope: 'project:jq-memory',
      content: 'member 的提议 C',
      subject: 's2',
      predicate: 'p2',
      object: 'C',
      classification: 'public',
    })
    expect(proposal.op).toBe('pending')
    const approved = backend.updateFact(owner, proposal.fact.id, { approve: true })
    expect(approved.status).toBe('active')
    const current = store.findCurrentFact('t_acme', 'project', 'jq-memory', 's2', 'p2')
    expect(current?.id).toBe(proposal.fact.id)
  })

  it('批准时同 key 已有 active 也不会撞唯一索引', () => {
    const ownerFact = backend.writeFact(owner, {
      scope: 'project:jq-memory',
      content: 'owner 的值 D',
      subject: 's3',
      predicate: 'p3',
      object: 'D',
      classification: 'public',
    })
    const proposal = backend.writeFact(member, {
      scope: 'project:jq-memory',
      content: 'member 的提议 E',
      subject: 's3',
      predicate: 'p3',
      object: 'E',
      classification: 'public',
    })
    expect(proposal.op).toBe('pending')
    // owner 的当前值仍然在（提议没顶替它），批准时才会顶替
    expect(store.findCurrentFact('t_acme', 'project', 'jq-memory', 's3', 'p3')?.id).toBe(ownerFact.fact.id)
    const approved = backend.updateFact(owner, proposal.fact.id, { approve: true })
    expect(approved.status).toBe('active')
    const current = store.findCurrentFact('t_acme', 'project', 'jq-memory', 's3', 'p3')
    expect(current?.id).toBe(proposal.fact.id)
    expect(current?.object).toBe('E')
  })
})
