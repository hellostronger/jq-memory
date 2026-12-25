import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync as read } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  MemoryBackend,
  MemoryStore,
  parseAuthConfig,
  parsePolicy,
  type Policy,
} from '@jq-memory/core'
import { createApp } from '../../packages/server/src/app.js'
import { SyncEngine } from '../../packages/sync/src/engine.js'

/** 多端共享：离线文件与在线同步的端到端用例 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const policy: Policy = parsePolicy(parseYaml(read(ROOT + 'policy.yaml', 'utf-8')))
const auth = parseAuthConfig(parseYaml(read(ROOT + 'auth.yaml', 'utf-8')))

const owner = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner', 'reader'], tenant: 't_acme' }

let dir: string

function makeDevice(name: string, deviceId: string) {
  const dbPath = join(dir, name + '.db')
  const store = new MemoryStore(dbPath)
  const backend = new MemoryBackend({ policy, store, deviceId })
  const engine = new SyncEngine({
    dbPath,
    tenantId: 't_acme',
    principal: 'user:u_1024',
    deviceId,
  })
  return { dbPath, store, backend, engine }
}

describe('多端共享：离线文件', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'jqm-sync-'))
  })
  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
  })

  it('A 导出离线文件，B 导入后拿到同一条记忆', () => {
    const a = makeDevice('devA', 'dev-a')
    const b = makeDevice('devB', 'dev-b')
    try {
      a.backend.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '手机写的记忆：会议改到下午三点',
        classification: 'public',
      })
      const out = join(dir, 'a.jsonl')
      const exported = a.engine.exportFile(out)
      expect(exported.count).toBeGreaterThan(0)

      const results = b.engine.importFile(out)
      expect(results.length).toBeGreaterThan(0)
      expect(results.some((r) => r.outcome === 'applied')).toBe(true)

      const recalled = b.backend.recall(owner, { query: '会议' })
      expect(recalled.entries.some((e) => e.content.includes('下午三点'))).toBe(true)
    } finally {
      a.store.close(); b.store.close(); a.engine.close(); b.engine.close()
    }
  })

  it('同一份文件导入两次是幂等的', () => {
    const a = makeDevice('idemA', 'dev-ia')
    const b = makeDevice('idemB', 'dev-ib')
    try {
      a.backend.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '幂等测试的记忆',
        classification: 'public',
      })
      const out = join(dir, 'idem.jsonl')
      a.engine.exportFile(out)
      const first = b.engine.importFile(out)
      const second = b.engine.importFile(out)
      expect(first.some((r) => r.outcome === 'applied')).toBe(true)
      expect(second.every((r) => r.outcome === 'kept_local' || r.outcome === 'skipped')).toBe(true)
      const recalled = b.backend.recall(owner, { query: '幂等测试' })
      expect(recalled.entries.filter((e) => e.content.includes('幂等测试的记忆')).length).toBe(1)
    } finally {
      a.store.close(); b.store.close(); a.engine.close(); b.engine.close()
    }
  })

  it('两台设备离线各写同一个 key，双向导入后收敛到同一个赢家', () => {
    const a = makeDevice('confA', 'dev-aa')
    const b = makeDevice('confB', 'dev-bb')
    try {
      a.backend.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '设备A写的值',
        subject: 'k',
        predicate: 'v',
        object: 'A',
        classification: 'public',
      })
      b.backend.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '设备B写的值',
        subject: 'k',
        predicate: 'v',
        object: 'B',
        classification: 'public',
      })

      const fileA = join(dir, 'confA.jsonl')
      const fileB = join(dir, 'confB.jsonl')
      a.engine.exportFile(fileA)
      b.engine.exportFile(fileB)
      a.engine.importFile(fileB)
      b.engine.importFile(fileA)

      const curA = a.store.findCurrentFact('t_acme', 'project', 'jq-memory', 'k', 'v')
      const curB = b.store.findCurrentFact('t_acme', 'project', 'jq-memory', 'k', 'v')
      // 两端必须收敛到同一条当前值
      expect(curA?.id).toBe(curB?.id)
      expect(curA?.object).toBe(curB?.object)
      // 版本序大者胜：clock 相同则 deviceId 字典序大者胜
      expect(curA?.deviceId).toBe('dev-bb')
      expect(curA?.object).toBe('B')
      // 落败方降级为历史而不是被删除
      const losers = a.store
        .listFacts({ tenantId: 't_acme' })
        .filter((f) => f.subject === 'k' && f.object === 'A')
      expect(losers.length).toBe(1)
      expect(losers[0]!.validTo).not.toBeNull()
    } finally {
      a.store.close(); b.store.close(); a.engine.close(); b.engine.close()
    }
  })

  it('跨租户的离线文件被拒收', () => {
    const a = makeDevice('crossA', 'dev-ca')
    const b = makeDevice('crossB', 'dev-cb')
    try {
      a.backend.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '租户A的记忆',
        classification: 'public',
      })
      const out = join(dir, 'cross.jsonl')
      a.engine.exportFile(out)
      const other = new SyncEngine({
        dbPath: join(dir, 'other.db'),
        tenantId: 't_other',
        principal: 'user:u_9999',
        deviceId: 'dev-other',
      })
      try {
        expect(() => other.importFile(out)).toThrow(/租户/)
      } finally {
        other.close()
      }
    } finally {
      a.store.close(); b.store.close(); a.engine.close(); b.engine.close()
    }
  })
})

describe('多端共享：在线同步', () => {
  let server: Server
  let port: number
  let cloudStore: MemoryStore

  beforeAll(async () => {
    cloudStore = new MemoryStore(':memory:')
    const backend = new MemoryBackend({ policy, store: cloudStore, deviceId: 'cloud' })
    const app = createApp({ backend, policy, auth })
    server = createServer((req, res) => {
      void app.handler(req, res)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as { port: number }).port
  })
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()))
    cloudStore.close()
  })

  it('A 推送到云端，B 从云端拉取后拿到 A 的记忆', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'jqm-on-'))
    const a = makeDeviceIn(dir2, 'onA', 'dev-oa')
    const b = makeDeviceIn(dir2, 'onB', 'dev-ob')
    try {
      a.backend.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '联网同步的记忆：上线时间改到十点',
        classification: 'public',
      })
      const url = 'http://127.0.0.1:' + port
      a.engine.setRemote(url, 'tok_user_1024')
      b.engine.setRemote(url, 'tok_user_1024')

      const pushed = await a.engine.push()
      expect(pushed.pushed).toBe(1)
      expect(pushed.rejected).toBe(0)

      const pulled = await b.engine.pull()
      expect(pulled.pulled).toBeGreaterThan(0)

      const recalled = b.backend.recall(owner, { query: '上线时间' })
      expect(recalled.entries.some((e) => e.content.includes('十点'))).toBe(true)

      // 幂等：B 再拉一次不会重复写入
      const again = await b.engine.pull()
      expect(again.pulled).toBe(0)
    } finally {
      a.store.close(); b.store.close(); a.engine.close(); b.engine.close()
      try { rmSync(dir2, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
  })

  it('推送方不能冒名代别人写入', async () => {
    const dir3 = mkdtempSync(join(tmpdir(), 'jqm-on2-'))
    const c = makeDeviceIn(dir3, 'onC', 'dev-oc')
    try {
      const url = 'http://127.0.0.1:' + port
      c.engine.setRemote(url, 'tok_agent_coder1')
      // 造一条声明是 user:u_1024 写的变更，但用 agent 的 token 推
      const res = await fetch(url + '/v1/sync/push', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok_agent_coder1',
        },
        body: JSON.stringify({
          records: [
            {
              tenantId: 't_acme',
              principal: 'user:u_1024',
              deviceId: 'dev-evil',
              clock: 9999,
              op: 'upsert',
              factId: 'evil-1',
              at: Date.now(),
              fact: {
                id: 'evil-1',
                tenantId: 't_acme',
                scopeType: 'project',
                scopeId: 'jq-memory',
                scope: 'project:jq-memory',
                kind: 'fact',
                content: '冒充 owner 写入的恶意记忆',
                confidence: 1,
                importance: 1,
                owner: 'user:u_1024',
                classification: 'public',
                createdAt: Date.now(),
                updatedAt: Date.now(),
                status: 'active',
              },
            },
          ],
        }),
      })
      const data = (await res.json()) as { rejected: number; results: Array<{ reason: string }> }
      expect(res.status).toBe(200)
      expect(data.rejected).toBe(1)
      expect(data.results[0]?.reason).toContain('不能代他人写入')
      // 恶意条目不能进云端库
      expect(cloudStore.getFact('evil-1', 't_acme')).toBeNull()
    } finally {
      c.store.close(); c.engine.close()
      try { rmSync(dir3, { recursive: true, force: true }) } catch { /* 忽略 */ }
    }
  })
})

function makeDeviceIn(baseDir: string, name: string, deviceId: string) {
  const dbPath = join(baseDir, name + '.db')
  const store = new MemoryStore(dbPath)
  const backend = new MemoryBackend({ policy, store, deviceId })
  const engine = new SyncEngine({
    dbPath,
    tenantId: 't_acme',
    principal: 'user:u_1024',
    deviceId,
  })
  return { dbPath, store, backend, engine }
}
