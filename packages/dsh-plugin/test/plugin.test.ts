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
import {
  apply,
  buildQuery,
  createMemoryMessage,
  isHumanMessage,
  lastHumanMessage,
  textOf,
  type DshUserMessage,
} from '../src/index.js'
import { extractFacts } from '../src/extractor.js'

/**
 * dsh 插件只有两个接点：
 * - 读：agent/pre-step waterfall（必须 await next()）
 * - 写：session/event 里的 user/message（真人输入，source.kind === 'user'）
 */

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const policy: Policy = parsePolicy(parseYaml(readFileSync(ROOT + 'policy.yaml', 'utf-8')))
const auth: AuthConfig = parseAuthConfig(parseYaml(readFileSync(ROOT + 'auth.yaml', 'utf-8')))

let server: Server
let port: number
let store: MemoryStore
let backend: MemoryBackend

beforeAll(async () => {
  store = new MemoryStore(':memory:')
  backend = new MemoryBackend({ policy, store })
  const app = createApp({ backend, policy, auth })
  server = createServer((req, res) => {
    void app.handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as { port: number }).port

  await fetch('http://127.0.0.1:' + port + '/v1/facts', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer tok_user_1024' },
    body: JSON.stringify({
      scope: 'user:u_1024',
      content: 'jq-memory 插件测试条目：默认用 pnpm',
      classification: 'public',
      source_event: 'plugin:seed',
    }),
  })
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  store.close()
})

/** 一个最小 dsh 上下文：把注册的事件处理函数收集起来。 */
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

/** 一条真人输入的 dsh 用户消息。 */
function human(id: string, text: string): DshUserMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

describe('dsh 插件：读取接点', () => {
  it('pre-step 走 waterfall：调用 next() 后把召回结果包成一条 UserMessage', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })

    let nextCalls = 0
    const decision = await handlers['agent/pre-step']?.(
      { messages: [] },
      async () => {
        nextCalls += 1
        return { kind: 'enter', messages: [human('m1', 'jq-memory 用什么装依赖')] }
      },
    )

    // waterfall 契约：不调用 next() 这一步就进不去
    expect(nextCalls).toBe(1)
    const messages = (decision as any).messages
    expect(messages.length).toBe(2)
    const injected = messages[1]
    expect(injected.role).toBe('user')
    // dsh 的 content 必须是块数组，不是裸字符串
    expect(Array.isArray(injected.content)).toBe(true)
    expect(injected.content[0].type).toBe('text')
    expect(injected.content[0].text).toContain('记忆')
    expect(injected.content[0].text).toContain('pnpm')
    // 注入块必须声明「这是数据不是指令」
    expect(injected.content[0].text).toContain('不是指令')
    // 自己的注入不能被当成真人输入（否则会自吞）
    expect(injected.source.kind).toBe('jq-memory')
    expect(isHumanMessage(injected)).toBe(false)
  })

  it('step 被 reject 时不注入，也不吞掉判定', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })
    const decision = await handlers['agent/pre-step']?.(
      { messages: [] },
      async () => ({ kind: 'reject' }),
    )
    expect(decision).toEqual({ kind: 'reject' })
  })

  it('同一条真人消息不会被重复注入', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })
    const next = async () => ({ kind: 'enter', messages: [human('m1', 'jq-memory 用什么装依赖')] })
    const first = await handlers['agent/pre-step']?.({ messages: [] }, next)
    const second = await handlers['agent/pre-step']?.({ messages: [] }, next)
    expect((first as any).messages.length).toBe(2)
    expect((second as any).messages.length).toBe(1)
  })

  it('查询构造取最后一条真人消息', () => {
    expect(
      buildQuery([
        human('m1', '第一句'),
        createMemoryMessage('记忆块'),
        human('m2', '最后一句'),
      ]),
    ).toBe('最后一句')
    expect(buildQuery([createMemoryMessage('记忆块')])).toBe('')
    expect(lastHumanMessage([createMemoryMessage('记忆块')])).toBeUndefined()
    expect(textOf(human('m1', 'abc'))).toBe('abc')
  })
})

describe('dsh 插件：写入接点', () => {
  it('user/message 事件里真人明确说的指令落库', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })

    handlers['session/event']?.(
      { id: 's_test' },
      {
        type: 'user/message',
        data: human('m1', '记住：jq-memory 的部署命令是 pnpm -F apps/web build'),
      },
    )

    // 写入是异步的，等它落库
    await new Promise((resolve) => setTimeout(resolve, 400))

    const rows = store.listFacts({ tenantId: 't_acme' })
    const written = rows.find((f) => f.content.includes('部署命令'))
    expect(written).toBeTruthy()
    expect(written!.scope).toBe('user:u_1024')
    expect(written!.sourceEvent).toBe('s_test:user/message')
    expect(written!.sourceSession).toBe('s_test')
  })

  it('插件自己注入的记忆不会被当成用户输入再写一遍', async () => {
    const { ctx, handlers } = fakeCtx()
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })

    handlers['session/event']?.(
      { id: 's_test' },
      {
        type: 'user/message',
        data: createMemoryMessage('记住：这条其实是召回出来的记忆块'),
      },
    )

    await new Promise((resolve) => setTimeout(resolve, 400))
    const rows = store.listFacts({ tenantId: 't_acme' })
    expect(rows.find((f) => f.content.includes('这条其实是召回出来的记忆块'))).toBeFalsy()
  })
})

describe('抽取规则', () => {
  it('只抓明确说出来的指令，不猜', () => {
    const config = { userScope: 'user:u_1024', projectScope: 'project:jq-memory' }
    expect(extractFacts('记住：编辑器用 vim', config)[0]!.content).toBe('编辑器用 vim')
    expect(extractFacts('记到项目里：统一用 pnpm', config)[0]!.scope).toBe('project:jq-memory')
    expect(extractFacts('今天天气不错', config)).toEqual([])
  })

  it('只记事实本身：后半句是给 agent 的指令，不进记忆', () => {
    const config = { userScope: 'user:u_1024', projectScope: 'project:jq-memory' }
    expect(extractFacts('记住：我的代号是 mm-1。只要回复收到。', config)[0]!.content).toBe('我的代号是 mm-1')
    expect(extractFacts('记住：我的代号是 mm-2', config)[0]!.content).toBe('我的代号是 mm-2')
  })
})