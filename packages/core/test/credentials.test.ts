import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import {
  MemoryBackend,
  MemoryStore,
  parseAuthConfig,
  parsePolicy,
  resolvePrincipal,
} from '@jq-memory/core'

/**
 * 凭据派发：给已声明的主体签发令牌。
 *
 * 规矩：
 * - 只有 admin 能签（策略 + 代码双重判定）；
 * - 库里只存哈希，明文只在签发那一次返回；
 * - 吊销后立刻失效，不用重启进程；
 * - 每次签发/吊销都写审计。
 */

const policy = parsePolicy({
  version: 1,
  principals: [
    { id: 'user:u_1024', kind: 'user', roles: ['owner', 'reader'] },
    { id: 'user:u_2048', kind: 'user', roles: ['reader'] },
    { id: 'service:auditor', kind: 'service', roles: ['audit', 'admin'] },
  ],
  rules: [
    {
      id: 'admin-credential',
      effect: 'allow',
      principals: ['role:admin'],
      actions: ['issue_credential', 'revoke_credential', 'list_credentials'],
      resources: ['*'],
    },
    {
      id: 'self-read',
      effect: 'allow',
      principals: ['*'],
      actions: ['recall', 'history'],
      resources: ['self'],
    },
  ],
})

const auth = parseAuthConfig({
  tokens: { tok_auditor: { principal: 'service:auditor', tenant: 't_acme' } },
})

let store: MemoryStore
let backend: MemoryBackend

beforeAll(() => {
  store = new MemoryStore(':memory:')
  backend = new MemoryBackend({ policy, store })
})

afterAll(() => {
  store.close()
})

describe('凭据派发', () => {
  it('admin 签发：明文只给一次，库里只留哈希', () => {
    const issued = backend.issueCredential(
      { id: 'service:auditor', kind: 'service', roles: ['audit', 'admin'], tenant: 't_acme' },
      { principalId: 'user:u_2048', tenant: 't_acme', label: '给 u_2048 的令牌' },
    )
    expect(issued.token.startsWith('jq_')).toBe(true)
    expect(issued.principalId).toBe('user:u_2048')
    // 库里没有明文
    const stored = backend.store.getCredential(issued.id)!
    expect(stored.tokenHash).not.toBe(issued.token)
    expect(stored.tokenHash).toHaveLength(64)
    expect(stored.label).toBe('给 u_2048 的令牌')
  })

  it('签发的令牌可以直接当身份用（角色来自 policy）', () => {
    const issued = backend.issueCredential(
      { id: 'service:auditor', kind: 'service', roles: ['audit', 'admin'], tenant: 't_acme' },
      { principalId: 'user:u_2048', tenant: 't_acme' },
    )
    const principal = resolvePrincipal(issued.token, policy, auth, (t) =>
      backend.findCredentialByToken(t),
    )
    expect(principal?.id).toBe('user:u_2048')
    expect(principal?.roles).toEqual(['reader'])
    expect(principal?.tenant).toBe('t_acme')
  })

  it('非 admin 不能签发', () => {
    expect(() =>
      backend.issueCredential(
        { id: 'user:u_1024', kind: 'user', roles: ['owner', 'reader'], tenant: 't_acme' },
        { principalId: 'user:u_2048', tenant: 't_acme' },
      ),
    ).toThrow(/admin/)
  })

  it('没在策略里声明的主体拿不到令牌', () => {
    expect(() =>
      backend.issueCredential(
        { id: 'service:auditor', kind: 'service', roles: ['audit', 'admin'], tenant: 't_acme' },
        { principalId: 'user:不存在', tenant: 't_acme' },
      ),
    ).toThrow(/未在策略里声明/)
  })

  it('吊销后立刻失效，不用重启进程', () => {
    const admin = { id: 'service:auditor', kind: 'service' as const, roles: ['audit', 'admin'], tenant: 't_acme' }
    const issued = backend.issueCredential(admin, { principalId: 'user:u_2048', tenant: 't_acme' })
    expect(resolvePrincipal(issued.token, policy, auth, (t) => backend.findCredentialByToken(t))?.id).toBe(
      'user:u_2048',
    )
    backend.revokeCredential(admin, issued.id)
    expect(
      resolvePrincipal(issued.token, policy, auth, (t) => backend.findCredentialByToken(t)),
    ).toBeNull()
  })

  it('签发与吊销都留审计', () => {
    const admin = { id: 'service:auditor', kind: 'service' as const, roles: ['audit', 'admin'], tenant: 't_acme' }
    const issued = backend.issueCredential(admin, { principalId: 'user:u_2048', tenant: 't_acme' })
    backend.revokeCredential(admin, issued.id)
    const records = backend.store.queryAudit({ tenantId: 't_acme', limit: 50 })
    const actions = records.map((r) => r.action)
    expect(actions).toContain('issue_credential')
    expect(actions).toContain('revoke_credential')
  })

  it('台账只给 admin 看', () => {
    expect(() =>
      backend.listCredentials({ id: 'user:u_1024', kind: 'user', roles: ['owner'], tenant: 't_acme' }),
    ).toThrow(/admin/)
    const list = backend.listCredentials({
      id: 'service:auditor',
      kind: 'service',
      roles: ['audit', 'admin'],
      tenant: 't_acme',
    })
    expect(Array.isArray(list)).toBe(true)
    // 台账里也没有明文
    for (const c of list) { expect(c.tokenHash).toHaveLength(64) }
  })
})
