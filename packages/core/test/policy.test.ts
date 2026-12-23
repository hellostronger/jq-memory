import { describe, expect, it } from 'vitest'
import {
  computeScopePermissions,
  evaluate,
  parsePolicy,
  type Principal,
} from '@jq-memory/core'

const policy = parsePolicy({
  version: 1,
  principals: [
    { id: 'agent:coder-1', kind: 'agent', roles: ['reader'] },
    { id: 'user:u_1024', kind: 'user', roles: ['owner'] },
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
      id: 'team-read',
      effect: 'allow',
      principals: ['role:reader'],
      actions: ['recall'],
      resources: ['scope:project:jq-memory'],
      conditions: { classification: ['public', 'internal'] },
    },
    {
      id: 'self-read',
      effect: 'allow',
      principals: ['*'],
      actions: ['recall'],
      resources: ['self'],
      conditions: { classification: ['public', 'internal'] },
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
})

const reader: Principal = { id: 'agent:coder-1', kind: 'agent', roles: ['reader'], tenant: 't_acme' }
const owner: Principal = { id: 'user:u_1024', kind: 'user', roles: ['owner'], tenant: 't_acme' }
const other: Principal = { id: 'user:u_2048', kind: 'user', roles: ['reader'], tenant: 't_acme' }

describe('策略判定：拒绝优先、命中即停', () => {
  it('没有匹配规则时默认拒绝', () => {
    const d = evaluate(policy, reader, 'recall', { scope: 'user:u_9999', classification: 'public' })
    expect(d.effect).toBe('deny')
    expect(d.reason).toBe('no_matching_rule')
  })

  it('密级红线优先于任何放行规则', () => {
    const d = evaluate(policy, owner, 'recall', {
      scope: 'scope:project:jq-memory',
      classification: 'secret',
    })
    expect(d.effect).toBe('deny')
    expect(d.ruleId).toBe('deny-secret')
  })

  it('角色放行：reader 可读项目层 public/internal', () => {
    const ok = evaluate(policy, reader, 'recall', {
      scope: 'project:jq-memory',
      classification: 'internal',
    })
    expect(ok.effect).toBe('allow')
    expect(ok.ruleId).toBe('team-read')
  })

  it('owner 可写项目层，普通 reader 只能写不能发布', () => {
    expect(evaluate(policy, owner, 'publish', { scope: 'project:jq-memory' }).effect).toBe('allow')
    expect(evaluate(policy, reader, 'publish', { scope: 'project:jq-memory' }).effect).toBe('deny')
    expect(evaluate(policy, reader, 'write', { scope: 'project:jq-memory' }).effect).toBe('allow')
  })

  it('self 资源面只命中主体自己的作用域', () => {
    expect(
      evaluate(policy, other, 'recall', { scope: 'user:u_2048', classification: 'public' }).effect,
    ).toBe('allow')
    expect(
      evaluate(policy, other, 'recall', { scope: 'user:u_1024', classification: 'public' }).effect,
    ).toBe('deny')
  })

  it('作用域权限推导：项目层只放行 public/internal，个人层放行自己', () => {
    const perms = computeScopePermissions(policy, reader, 'recall')
    expect([...perms.scopes.keys()]).toContain('project:jq-memory')
    expect([...perms.scopes.get('project:jq-memory')!]).toEqual(['public', 'internal'])
    expect([...perms.scopes.keys()]).not.toContain('user:u_1024')
  })
})

describe('scope 前缀通配', () => {
  const prefixPolicy = parsePolicy({
    version: 1,
    principals: [{ id: 'service:bench', kind: 'service', roles: ['bench'] }],
    rules: [
      {
        id: 'bench-prefix-allow',
        effect: 'allow',
        principals: ['role:bench'],
        actions: ['recall', 'write'],
        resources: ['scope:project:*'],
        conditions: { classification: ['public', 'internal'] },
      },
      {
        id: 'bench-prefix-deny',
        effect: 'deny',
        principals: ['role:bench'],
        actions: ['recall', 'write'],
        resources: ['scope:project:secret-*'],
      },
    ],
  })
  const bench: Principal = { id: 'service:bench', kind: 'service', roles: ['bench'], tenant: 't_bench' }

  it('scope:project:* 放行任意 project 作用域', () => {
    const d = evaluate(prefixPolicy, bench, 'recall', {
      scope: 'project:locomo-conv-0',
      classification: 'internal',
    })
    expect(d.effect).toBe('allow')
    expect(d.ruleId).toBe('bench-prefix-allow')
  })

  it('更具体的前缀拒绝优先于通配放行', () => {
    const d = evaluate(prefixPolicy, bench, 'recall', {
      scope: 'project:secret-x',
      classification: 'public',
    })
    expect(d.effect).toBe('deny')
    expect(d.ruleId).toBe('bench-prefix-deny')
  })

  it('前缀通配不越出自身作用域类型', () => {
    expect(
      evaluate(prefixPolicy, bench, 'recall', { scope: 'user:u_1', classification: 'public' }).effect,
    ).toBe('deny')
  })

  it('作用域权限推导带上允许前缀与拒绝前缀', () => {
    const perms = computeScopePermissions(prefixPolicy, bench, 'recall')
    expect([...perms.scopePrefixes.keys()]).toContain('project:')
    expect([...perms.scopePrefixes.get('project:')!]).toEqual(['public', 'internal'])
    expect([...perms.deniedPrefixes]).toContain('project:secret-')
  })
})

describe('policy 解析与校验', () => {
  it('拒绝重复的规则 ID', () => {
    expect(() =>
      parsePolicy({
        version: 1,
        rules: [
          { id: 'x', effect: 'deny', principals: ['*'], actions: ['recall'] },
          { id: 'x', effect: 'allow', principals: ['*'], actions: ['recall'] },
        ],
      }),
    ).toThrow(/重复/)
  })

  it('拒绝缺少 id 的主体', () => {
    expect(() => parsePolicy({ version: 1, principals: [{ kind: 'user' }], rules: [] })).toThrow(/id/)
  })
})
