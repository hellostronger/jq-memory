import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  MemoryBackend,
  MemoryStore,
  parseAuthConfig,
  parsePolicy,
  DEFAULT_TOP_K,
  DEFAULT_BUDGET_TOKENS,
  type AuthConfig,
  type Policy,
} from '@jq-memory/core'
import { createApp } from '../../packages/server/src/app.js'
import { createAsyncEmbedder } from '../../packages/server/src/embedding.js'

/** HTTP 面：混合检索、冲突标注、嵌入器配置在真实网关上的行为 */

/**
 * 召回默认档位是实测调出来的（2026-12，LoCoMo / LongMemEval）：
 * 块太小 → 证据不在块里 → reader 只能拒答 → 端到端分数被拖垮。
 * 曲线见 docs/recall-weights.md §7.6。要改默认，先看那张表。
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const policy: Policy = parsePolicy(parseYaml(readFileSync(ROOT + 'policy.yaml', 'utf-8')))
const auth: AuthConfig = parseAuthConfig(parseYaml(readFileSync(ROOT + 'auth.yaml', 'utf-8')))

const OWNER = 'tok_user_1024'
const READER = 'tok_agent_coder1'

let server: Server
let port: number
let store: MemoryStore
let projectFactId = ''

async function api(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch('http://127.0.0.1:' + port + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : {} }
}

beforeAll(async () => {
  store = new MemoryStore(':memory:')
  const backend = new MemoryBackend({ policy, store })
  const embedder = createAsyncEmbedder({ provider: 'local' })
  const app = createApp({ backend, policy, auth, embedder })
  server = createServer((req, res) => {
    void app.handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port

  const written = await api(OWNER, 'POST', '/v1/facts', {
    scope: 'project:jq-memory',
    content: '项目导出格式统一使用 CSV 文件',
    classification: 'public',
    subject: 'export',
    predicate: 'format',
    object: 'csv',
    source_event: 'hybrid:1',
  })
  projectFactId = written.body.id
  await api(OWNER, 'POST', '/v1/facts', {
    scope: 'project:jq-memory',
    content: '客户名单保密清单：导出格式也在这里',
    classification: 'secret',
    source_event: 'hybrid:2',
  })
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  store.close()
})

describe('HTTP：混合检索与冲突标注', () => {
  it('health 报告当前嵌入器', async () => {
    const res = await api(READER, 'GET', '/v1/health')
    expect(res.body.embedding).toBe('local-hash-v1')
  })

  it('词面无命中时向量召回生效，且 secret 条目不泄漏', async () => {
    const res = await api(READER, 'POST', '/v1/recall', { query: '导出成表格文件用什么格式' })
    expect(res.status).toBe(200)
    expect(res.body.entries.length).toBeGreaterThan(0)
    const hit = res.body.entries[0]
    expect(hit.content).toContain('CSV')
    expect(hit.scores.vector).not.toBeNull()
    expect(JSON.stringify(res.body.entries)).not.toContain('客户名单')
  })

  it('跨作用域冲突并列保留：owner 看到 conflicts，reader 看不到别人的条目', async () => {
    const userFact = await api(OWNER, 'POST', '/v1/facts', {
      scope: 'user:u_1024',
      content: '个人导出格式用 Excel',
      subject: 'export',
      predicate: 'format',
      object: 'xlsx',
      source_event: 'hybrid:3',
    })
    expect(userFact.status).toBe(200)
    expect(userFact.body.conflicts?.map((c: any) => c.id)).toContain(projectFactId)

    const ownerRecall = await api(OWNER, 'POST', '/v1/recall', { query: '导出格式', top_k: 10 })
    const ownerProject = ownerRecall.body.entries.find((e: any) => e.id === projectFactId)
    expect(ownerProject?.conflicts?.length).toBeGreaterThan(0)
    expect(String(ownerRecall.body.block)).toContain('存在分歧')

    const readerRecall = await api(READER, 'POST', '/v1/recall', { query: '导出格式', top_k: 10 })
    const readerProject = readerRecall.body.entries.find((e: any) => e.id === projectFactId)
    expect(readerProject?.conflicts).toBeUndefined()
    expect(JSON.stringify(readerRecall.body)).not.toContain('Excel')
  })
})

describe('召回默认档位', () => {
  it('默认 top_k=16 / budget_tokens=2500（实测调出来的，见 docs/recall-weights.md §7.6）', () => {
    expect(DEFAULT_TOP_K).toBe(16)
    expect(DEFAULT_BUDGET_TOKENS).toBe(2500)
  })

  it('HTTP 召回不传 top_k 时按默认预算走', async () => {
    const res = await api(OWNER, 'POST', '/v1/recall', { query: '导出格式' })
    expect(res.status).toBe(200)
    expect(res.body.budget_tokens).toBe(DEFAULT_BUDGET_TOKENS)
  })

  it('block_style=lean 的记忆块只给内容，默认 full 带元数据', async () => {
    const full = await api(OWNER, 'POST', '/v1/recall', { query: '导出格式' })
    const lean = await api(OWNER, 'POST', '/v1/recall', { query: '导出格式', block_style: 'lean' })
    expect(String(full.body.block)).toContain('scope=')
    expect(String(lean.body.block)).not.toContain('scope=')
    expect(String(lean.body.block)).toContain('CSV')
  })

  it('block_style=lean 也要保留冲突标注：治理承诺不能丢', async () => {
    const lean = await api(OWNER, 'POST', '/v1/recall', { query: '导出格式', block_style: 'lean' })
    expect(String(lean.body.block)).toContain('存在分歧')
  })
})
