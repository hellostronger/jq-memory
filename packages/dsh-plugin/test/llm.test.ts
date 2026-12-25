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
  type AuthConfig,
  type Policy,
} from '@jq-memory/core'
import { createApp } from '../../server/src/app.js'
import { extractFactsAuto, extractFactsWithLlm } from '../src/extractor.js'
import { apply } from '../src/index.js'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const policy: Policy = parsePolicy(parseYaml(readFileSync(ROOT + 'policy.yaml', 'utf-8')))
const auth: AuthConfig = parseAuthConfig(parseYaml(readFileSync(ROOT + 'auth.yaml', 'utf-8')))
const extractorConfig = { userScope: 'user:u_1024', projectScope: 'project:jq-memory' }

/** 模拟 OpenAI 兼容的 chat/completions 端点 */
function createMockLlm() {
  let mode: 'ok' | 'bad-json' | 'error' = 'ok'
  let lastBody: any = null
  let reply: unknown = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      lastBody = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
      if (mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'boom' }))
        return
      }
      const content = mode === 'bad-json' ? 'not json at all' : JSON.stringify(reply)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content } }] }))
    })
  })
  return {
    server,
    setMode(next: 'ok' | 'bad-json' | 'error') {
      mode = next
    },
    setReply(next: unknown) {
      reply = next
    },
    lastBody: () => lastBody,
  }
}

let mock: ReturnType<typeof createMockLlm>
let mockPort = 0

beforeAll(async () => {
  mock = createMockLlm()
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
  mockPort = (mock.server.address() as { port: number }).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => mock.server.close(() => resolve()))
})

describe('LLM 抽取器', () => {
  it('解析模型返回的 JSON 数组并映射作用域', async () => {
    mock.setMode('ok')
    mock.setReply([
      { content: '项目依赖统一用 pnpm 安装', scope: 'project', kind: 'decision' },
      { content: '偏好用 vim 编辑器', scope: 'user', kind: 'preference' },
      { content: '非法 kind 会被规整为 fact', scope: 'unknown', kind: 'whatever' },
      { content: '   ', scope: 'user', kind: 'fact' },
    ])
    const facts = await extractFactsWithLlm('我决定项目统一用 pnpm，个人喜欢 vim', extractorConfig, {
      baseUrl: 'http://127.0.0.1:' + mockPort,
      apiKey: 'test-key',
      model: 'mock-model',
    })
    expect(facts).toEqual([
      { content: '项目依赖统一用 pnpm 安装', scope: 'project:jq-memory', kind: 'decision' },
      { content: '偏好用 vim 编辑器', scope: 'user:u_1024', kind: 'preference' },
      { content: '非法 kind 会被规整为 fact', scope: 'user:u_1024', kind: 'fact' },
    ])
    // 请求带上了模型与鉴权头，且用户文本被作为数据传给模型
    expect(mock.lastBody().model).toBe('mock-model')
    expect(mock.lastBody().messages[1].content).toContain('pnpm')
  })

  it('LLM 返回非法 JSON 或 HTTP 失败时回退规则式抽取', async () => {
    mock.setMode('bad-json')
    const fallback1 = await extractFactsAuto('记住：编辑器用 vim', extractorConfig, {
      mode: 'llm',
      llm: { baseUrl: 'http://127.0.0.1:' + mockPort, model: 'mock-model' },
    })
    expect(fallback1[0]?.content).toBe('编辑器用 vim')

    mock.setMode('error')
    const fallback2 = await extractFactsAuto('记到项目里：统一用 pnpm', extractorConfig, {
      mode: 'llm',
      llm: { baseUrl: 'http://127.0.0.1:' + mockPort, model: 'mock-model' },
    })
    expect(fallback2[0]).toMatchObject({
      content: '统一用 pnpm',
      scope: 'project:jq-memory',
    })
  })

  it('未开启 llm 模式时不调用模型', async () => {
    mock.setMode('ok')
    mock.setReply([{ content: '不该出现', scope: 'user', kind: 'fact' }])
    const facts = await extractFactsAuto('今天天气不错', extractorConfig, {
      mode: 'rules',
      llm: { baseUrl: 'http://127.0.0.1:' + mockPort, model: 'mock-model' },
    })
    expect(facts).toEqual([])
  })
})

describe('插件接入 LLM 抽取', () => {
  let server: Server
  let port: number
  let store: MemoryStore

  beforeAll(async () => {
    store = new MemoryStore(':memory:')
    const backend = new MemoryBackend({ policy, store })
    const app = createApp({ backend, policy, auth })
    server = createServer((req, res) => {
      void app.handler(req, res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
  })

  it('user/message 用 LLM 抽取并写入网关', async () => {
    mock.setMode('ok')
    mock.setReply([
      { content: '项目依赖统一用 pnpm 安装', scope: 'project', kind: 'decision' },
    ])
    const handlers: Record<string, (...args: any[]) => unknown> = {}
    const ctx = {
      on: (event: string, handler: (...args: any[]) => unknown) => {
        handlers[event] = handler
      },
      effect: () => {},
      logger: { warn: () => {}, info: () => {} },
    }
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
      extractMode: 'llm',
      llmBaseUrl: 'http://127.0.0.1:' + mockPort,
      llmModel: 'mock-model',
    })
    handlers['session/event']?.(
      { id: 's_llm' },
      {
        type: 'user/message',
        data: {
          id: 'm1',
          role: 'user',
          content: [{ type: 'text', text: '我决定项目统一用 pnpm 管理依赖' }],
          source: { kind: 'user' },
        },
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 400))
    const rows = store.listFacts({ tenantId: 't_acme' })
    const written = rows.find((f) => f.content.includes('pnpm 安装'))
    expect(written).toBeTruthy()
    // decision 属于高风险类型，即使 owner 写入共享层也强制待批
    expect(written!.status).toBe('pending')
    expect(written!.kind).toBe('decision')
    expect(written!.sourceEvent).toBe('s_llm:user/message')
  })
})
