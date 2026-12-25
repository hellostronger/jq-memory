import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  MemoryBackend,
  MemoryStore,
  parseAuthConfig,
  parsePolicy,
  type AuthConfig,
  type Policy,
} from '@jq-memory/core'
import { createApp } from '../../packages/server/src/app.js'
import { createMcpServer } from '../../packages/mcp/src/index.js'

/**
 * MCP 接入面 canary：自定义 agent 能用哪些参数，这些参数到核心层发生了什么。
 * 回路：agent -> MCP 工具 -> REST -> 核心层。第一段用打桩 REST 抓请求体，
 * 第二段打真实服务看行为（合并键顶替、旧值留档、归属不可伪造）。
 */

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const policy: Policy = parsePolicy(parseYaml(readFileSync(ROOT + 'policy.yaml', 'utf-8')))
const auth: AuthConfig = parseAuthConfig(parseYaml(readFileSync(ROOT + 'auth.yaml', 'utf-8')))

const OWNER = 'tok_user_1024'

// ---- 打桩 REST：抓 MCP 发出去的请求体 ----
let stub: Server
let stubPort: number
const captured: Array<{ path: string; method: string; body: any }> = []

// ---- 真实服务 ----
let server: Server
let port: number
let store: MemoryStore
let client: Client

async function api(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch('http://127.0.0.1:' + port + path, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + OWNER,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : {} }
}

async function toolText(c: Client, name: string, args: Record<string, unknown>) {
  const res: any = await c.callTool({ name, arguments: args })
  const text = (res.content ?? []).map((x: any) => x.text).join('\n')
  return { isError: Boolean(res.isError), text }
}

async function connectClient(baseUrl: string, token: string) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const mcp = createMcpServer({ baseUrl, token })
  await mcp.connect(serverTransport)
  const c = new Client({ name: 'mcp-canary', version: '1.0.0' })
  await c.connect(clientTransport)
  return c
}

beforeAll(async () => {
  stub = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      captured.push({
        path: req.url ?? '',
        method: req.method ?? '',
        body: raw ? JSON.parse(raw) : {},
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'fact_stub',
          op: 'add',
          status: 'active',
          scope: 'project:jq-memory',
          entries: [],
          block: '[记忆] 空',
        }),
      )
    })
  })
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve))
  stubPort = (stub.address() as { port: number }).port

  store = new MemoryStore(':memory:')
  const backend = new MemoryBackend({ policy, store })
  const app = createApp({ backend, policy, auth })
  server = createServer((req, res) => {
    void app.handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port

  client = await connectClient('http://127.0.0.1:' + port, OWNER)
})

afterAll(async () => {
  await client.close()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await new Promise<void>((resolve) => stub.close(() => resolve()))
  store.close()
})

describe('MCP 入参映射：agent 传的参数要真的到 REST', () => {
  it('memory_remember 把合并键与类型原样转发', async () => {
    const stubClient = await connectClient('http://127.0.0.1:' + stubPort, 'tok_stub')
    await toolText(stubClient, 'memory_remember', {
      text: 'staging 的对外端口是 10.0.0.9:8080',
      scope: 'project:jq-memory',
      source_event: 'mcp:1',
      kind: 'fact',
      subject: 'staging',
      predicate: 'host',
      object: '10.0.0.9:8080',
    })
    await stubClient.close()

    expect(captured.length).toBe(1)
    expect(captured[0].path).toBe('/v1/facts')
    expect(captured[0].method).toBe('POST')
    expect(captured[0].body.subject).toBe('staging')
    expect(captured[0].body.predicate).toBe('host')
    expect(captured[0].body.object).toBe('10.0.0.9:8080')
    expect(captured[0].body.kind).toBe('fact')
    expect(captured[0].body.source_event).toBe('mcp:1')
  })

  it('身份字段不会被转发（工具 schema 里没有它们）', async () => {
    const stubClient = await connectClient('http://127.0.0.1:' + stubPort, 'tok_stub')
    await toolText(stubClient, 'memory_remember', {
      text: '冒充写入',
      scope: 'project:jq-memory',
      source_event: 'mcp:2',
      owner: 'user:u_2048',
      tenant_id: 't_other',
    } as any)
    await stubClient.close()

    const body = captured[captured.length - 1].body
    expect(body.owner).toBeUndefined()
    expect(body.tenant_id).toBeUndefined()
  })

  it('memory_recall 把预算与条数转发', async () => {
    const stubClient = await connectClient('http://127.0.0.1:' + stubPort, 'tok_stub')
    await toolText(stubClient, 'memory_recall', {
      query: '导出',
      top_k: 5,
      budget_tokens: 400,
    })
    await stubClient.close()

    const body = captured[captured.length - 1].body
    expect(body.query).toBe('导出')
    expect(body.top_k).toBe(5)
    expect(body.budget_tokens).toBe(400)
  })

  it('memory_recall 把 block_style 转发给 REST', async () => {
    const stubClient = await connectClient('http://127.0.0.1:' + stubPort, 'tok_stub')
    await toolText(stubClient, 'memory_recall', { query: '导出', block_style: 'lean' })
    await stubClient.close()
    expect(captured[captured.length - 1].body.block_style).toBe('lean')
  })
})

describe('MCP 行为：合并键顶替与归属', () => {
  it('同一 subject+predicate 再写会顶替旧值，旧值封口留档', async () => {
    const first = await toolText(client, 'memory_remember', {
      text: 'staging 的对外端口是 10.0.0.9:8080',
      scope: 'project:jq-memory',
      source_event: 'mcp:10',
      subject: 'staging',
      predicate: 'host',
      object: '10.0.0.9:8080',
    })
    expect(first.isError).toBe(false)
    const firstId = /已写入 ([A-Za-z0-9_-]+)/.exec(first.text)?.[1]
    expect(firstId).toBeTruthy()

    const second = await toolText(client, 'memory_remember', {
      text: 'staging 的对外端口改成 10.0.0.10:8080',
      scope: 'project:jq-memory',
      source_event: 'mcp:11',
      subject: 'staging',
      predicate: 'host',
      object: '10.0.0.10:8080',
    })
    expect(second.isError).toBe(false)
    expect(second.text).toContain('supersede')

    // 旧条目被封口：valid_to 有值，supersedes 指向顶替它的新条目
    const prov = await api('GET', '/v1/facts/' + firstId + '/provenance')
    expect(prov.status).toBe(200)
    expect(prov.body.valid_to).not.toBeNull()
    expect(prov.body.supersedes.length).toBe(1)
    expect(prov.body.supersedes[0].content).toContain('10.0.0.10:8080')

    // 召回只看得到新值
    const recalled = await toolText(client, 'memory_recall', { query: 'staging 对外端口' })
    expect(recalled.text).toContain('10.0.0.10:8080')
    expect(recalled.text).not.toContain('10.0.0.9:8080')

    // 历史视图按时间点取：当时看到旧值，现在只看新值
    const historyThen = await api('POST', '/v1/history', {
      subject: 'staging',
      predicate: 'host',
      as_of: prov.body.created_at,
    })
    const thenContents = (historyThen.body.entries ?? []).map((e: any) => e.content).join('\n')
    expect(thenContents).toContain('10.0.0.9:8080')
    expect(thenContents).not.toContain('10.0.0.10:8080')

    const historyNow = await api('POST', '/v1/history', {
      subject: 'staging',
      predicate: 'host',
    })
    const nowContents = (historyNow.body.entries ?? []).map((e: any) => e.content).join('\n')
    expect(nowContents).toContain('10.0.0.10:8080')
    expect(nowContents).not.toContain('10.0.0.9:8080')
  })

  it('写入归属由 token 决定，请求里塞 owner 改不了', async () => {
    const written = await toolText(client, 'memory_remember', {
      text: '归属不可伪造的用例条目',
      scope: 'project:jq-memory',
      source_event: 'mcp:20',
      owner: 'user:u_2048',
    } as any)
    expect(written.isError).toBe(false)
    const id = /已写入 ([A-Za-z0-9_-]+)/.exec(written.text)?.[1]
    const prov = await api('GET', '/v1/facts/' + id + '/provenance')
    expect(prov.body.owner).toBe('user:u_1024')
  })
})