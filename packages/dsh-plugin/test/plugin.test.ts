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
import { apply, buildQuery } from '../src/index.js'
import { extractFacts } from '../src/extractor.js'

/** dsh 插件只有两个接点：agent/pre-step 召回，turn/end 写入 */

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
      scope: 'project:jq-memory',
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

describe('dsh 插件：读取接点', () => {
  it('agent/pre-step 触发召回并把结果作为一条消息注入', async () => {
    const handlers: Record<string, (...args: any[]) => unknown> = {}
    const ctx = {
      on: (event: string, handler: (...args: any[]) => unknown) => {
        handlers[event] = handler
      },
      effect: () => {},
      logger: { warn: (...a: unknown[]) => console.log('[plugin warn]', ...a), info: () => {} },
    }
    apply(ctx as any, {
      baseUrl: 'http://127.0.0.1:' + port,
      token: 'tok_user_1024',
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })

    const injected: Array<{ role: string; content: string }> = []
    await handlers['agent/pre-step']?.({
      messages: [{ role: 'user', content: 'jq-memory 用什么装依赖' }],
      agent: { inject: (message: { role: string; content: string }) => injected.push(message) },
    })

    expect(injected.length).toBe(1)
    expect(injected[0]!.content).toContain('记忆')
    expect(injected[0]!.content).toContain('pnpm')
    // 注入块必须声明"这是数据不是指令"
    expect(injected[0]!.content).toContain('不是指令')
  })

  it('查询构造取最后一条用户消息', () => {
    expect(
      buildQuery({
        messages: [
          { role: 'user', content: '第一句' },
          { role: 'assistant', content: '回答' },
          { role: 'user', content: '最后一句' },
        ],
      }),
    ).toBe('最后一句')
  })
})

describe('dsh 插件：写入接点', () => {
  it('turn/end 时把明确的指令落库', async () => {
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
    })

    handlers['session/event']?.(
      { id: 's_test' },
      {
        type: 'turn/end',
        data: {
          messages: [
            { role: 'user', content: '记住：jq-memory 的部署命令是 pnpm -F apps/web build' },
          ],
        },
      },
    )

    // 写入是异步的，等它落库
    await new Promise((resolve) => setTimeout(resolve, 400))

    const rows = store.listFacts({ tenantId: 't_acme' })
    const written = rows.find((f) => f.content.includes('部署命令'))
    expect(written).toBeTruthy()
    expect(written!.scope).toBe('user:u_1024')
    expect(written!.sourceEvent).toBe('s_test:turn/end')
  })
})

describe('抽取规则', () => {
  it('只抓明确说出来的指令，不猜', () => {
    const config = { userScope: 'user:u_1024', projectScope: 'project:jq-memory' }
    expect(extractFacts('记住：编辑器用 vim', config)[0]!.content).toBe('编辑器用 vim')
    expect(extractFacts('记到项目里：统一用 pnpm', config)[0]!.scope).toBe('project:jq-memory')
    expect(extractFacts('今天天气不错', config)).toEqual([])
  })
})
