import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import { apply, type DshUserMessage } from '../src/index.js'

/**
 * 插件读侧必须把「我是哪一场会话」报给网关，
 * 否则服务端无从把会话层记忆收窄到本场（同一主体的所有会话会互相可见）。
 */

let server: Server
let port: number
const captured: Array<Record<string, unknown>> = []

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : {}
      captured.push(body as Record<string, unknown>)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          entries: [],
          decision_trace: [],
          used_tokens: 0,
          budget_tokens: 2500,
          truncated: false,
          candidates: 0,
          block: '',
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function fakeCtx() {
  const handlers: Record<string, (...args: any[]) => unknown> = {}
  const ctx = {
    on: (event: string, handler: (...args: any[]) => unknown) => {
      handlers[event] = handler
    },
    effect: () => {},
    logger: { warn: () => {}, info: () => {} },
  }
  return { ctx, handlers }
}

function human(id: string, text: string): DshUserMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

const baseConfig = {
  baseUrl: 'http://127.0.0.1:1',
  token: 'tok_test',
  userScope: 'user:u_1024',
  projectScope: 'project:jq-memory',
}

describe('插件读侧声明会话', () => {
  it('pre-step 从 agent.session.id 取会话 id，随召回上报 session_scope', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, { ...baseConfig, baseUrl: `http://127.0.0.1:${port}`, sessionScope: 'session:{sessionId}' })
    captured.length = 0
    await handlers['agent/pre-step']?.(
      {
        messages: [human('m1', '我的代号是什么？')],
        agent: { session: { id: 'session-abc' } },
      },
      async () => ({ kind: 'enter', messages: [human('m1', '我的代号是什么？')] }),
    )
    expect(captured.length).toBe(1)
    expect(captured[0]!.session_scope).toBe('session:session-abc')
  })

  it('拿不到会话 id 时不带 session_scope（退回旧行为，不乱猜）', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, { ...baseConfig, baseUrl: `http://127.0.0.1:${port}`, sessionScope: 'session:{sessionId}' })
    captured.length = 0
    await handlers['agent/pre-step']?.(
      { messages: [human('m2', '我的代号是什么？')] },
      async () => ({ kind: 'enter', messages: [human('m2', '我的代号是什么？')] }),
    )
    expect(captured.length).toBe(1)
    expect(captured[0]!.session_scope).toBeUndefined()
  })

  it('没配 sessionScope 的插件不上报会话（会话层本来就没启用）', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, { ...baseConfig, baseUrl: `http://127.0.0.1:${port}` })
    captured.length = 0
    await handlers['agent/pre-step']?.(
      {
        messages: [human('m3', '我的代号是什么？')],
        agent: { session: { id: 'session-abc' } },
      },
      async () => ({ kind: 'enter', messages: [human('m3', '我的代号是什么？')] }),
    )
    expect(captured.length).toBe(1)
    expect(captured[0]!.session_scope).toBeUndefined()
  })
})
