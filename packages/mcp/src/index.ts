import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

/**
 * MCP server：五个工具，全部只走 REST 端点，不另开一条路。
 *
 * 刻意不提供的入参：owner、tenant_id、user_id、指定别人的 scope。
 * 身份由进程持有的 token 决定，模型没有机会自称是谁。
 */

export interface McpOptions {
  baseUrl?: string
  token?: string
  timeoutMs?: number
}

const IDENTITY_FIELDS = ['owner', 'tenant_id', 'tenantId', 'user_id', 'userId', 'principal']

function assertNoIdentity(args: Record<string, unknown>): void {
  for (const field of IDENTITY_FIELDS) {
    if (field in args) throw new Error('工具入参里不允许出现身份字段: ' + field)
  }
}

export function createMcpServer(options: McpOptions = {}): McpServer {
  const baseUrl = (options.baseUrl ?? process.env.JQ_MEMORY_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
  const token = options.token ?? process.env.JQ_MEMORY_TOKEN ?? ''
  const timeoutMs = options.timeoutMs ?? 10_000

  async function call(path: string, init: RequestInit = {}): Promise<any> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(baseUrl + path, {
        ...init,
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + token,
          ...(init.headers ?? {}),
        },
      })
      const text = await res.text()
      const data = text ? JSON.parse(text) : {}
      if (!res.ok) {
        const err = new Error(data.message ?? ('HTTP ' + res.status))
        ;(err as any).code = data.error ?? 'error'
        throw err
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  const server = new McpServer({ name: 'jq-memory', version: '0.1.0' })

  server.registerTool(
    'memory_recall',
    {
      title: '召回记忆',
      description:
        '在当前主体可见范围内召回记忆，返回带来源的条目。不接受指定别人空间的参数。' +
        '可选 as_of 走历史视图，回答"当时是什么"。',
      inputSchema: {
        query: z.string().describe('检索词'),
        as_of: z.number().optional().describe('时间戳，走历史视图'),
        top_k: z.number().optional().describe('返回条数，默认 8'),
      },
    },
    async (args: Record<string, unknown>) => {
      assertNoIdentity(args)
      const data = await call('/v1/recall', {
        method: 'POST',
        body: JSON.stringify({
          query: args.query,
          ...(args.as_of !== undefined ? { as_of: args.as_of } : {}),
          ...(args.top_k !== undefined ? { top_k: args.top_k } : {}),
        }),
      })
      const lines = (data.entries ?? []).map(
        (e: any) => '- (' + e.id + ') ' + e.content + ' [scope=' + e.scope + ' 密级=' + e.classification + ']',
      )
      const text = lines.length
        ? (data.block ?? '') + '\n'
        : '[记忆] 当前范围内没有可召回的条目。'
      return { content: [{ type: 'text', text }] }
    },
  )

  server.registerTool(
    'memory_remember',
    {
      title: '写入记忆',
      description:
        '写入一条事实，条目的 owner 与密级由服务端按主体身份打上。' +
        '不接受 owner、tenant_id 之类的身份参数。',
      inputSchema: {
        text: z.string().describe('要记住的内容'),
        scope: z.string().describe('作用域键，如 user:u_1024、project:jq-memory'),
        source_event: z.string().describe('来源事件标识，用于回溯'),
        ttl_ms: z.number().optional().describe('存活毫秒数'),
      },
    },
    async (args: Record<string, unknown>) => {
      assertNoIdentity(args)
      const data = await call('/v1/facts', {
        method: 'POST',
        body: JSON.stringify({
          content: args.text,
          scope: args.scope,
          source_event: args.source_event,
          ...(args.ttl_ms !== undefined ? { ttl_ms: args.ttl_ms } : {}),
        }),
      })
      return {
        content: [
          {
            type: 'text',
            text:
              '已写入 ' + data.id + '（' + data.op + '，状态=' + data.status +
              '，作用域=' + data.scope + '）',
          },
        ],
      }
    },
  )

  server.registerTool(
    'memory_forget',
    {
      title: '删除记忆',
      description: '软删一条记忆并留审计。可用 id，或用 subject + predicate 定位。不提供全库清空。',
      inputSchema: {
        id: z.string().optional().describe('记忆 ID'),
        subject: z.string().optional().describe('主语，配合 predicate 定位'),
        predicate: z.string().optional().describe('谓词，配合 subject 定位'),
      },
    },
    async (args: Record<string, unknown>) => {
      assertNoIdentity(args)
      let id = typeof args.id === 'string' && args.id ? args.id : null
      if (!id) {
        if (!args.subject || !args.predicate) {
          throw new Error('需要 id，或同时给出 subject 与 predicate')
        }
        const found = await call(
          '/v1/facts?subject=' + encodeURIComponent(String(args.subject)) +
            '&predicate=' + encodeURIComponent(String(args.predicate)),
        )
        const facts = found.facts ?? []
        if (!facts.length) throw new Error('没有匹配的条目')
        id = facts[0].id
      }
      const data = await call('/v1/facts/' + encodeURIComponent(String(id)), { method: 'DELETE' })
      return { content: [{ type: 'text', text: '已软删 ' + data.id }] }
    },
  )

  server.registerTool(
    'memory_history',
    {
      title: '历史视图',
      description: '走历史视图，回答"当时是什么"。不返回被删除的条目。',
      inputSchema: {
        subject: z.string().describe('主语'),
        predicate: z.string().describe('谓词'),
        as_of: z.number().optional().describe('时间戳，默认当前'),
      },
    },
    async (args: Record<string, unknown>) => {
      assertNoIdentity(args)
      const data = await call('/v1/history', {
        method: 'POST',
        body: JSON.stringify({
          subject: args.subject,
          predicate: args.predicate,
          ...(args.as_of !== undefined ? { as_of: args.as_of } : {}),
        }),
      })
      const lines = (data.entries ?? []).map((e: any) => '- ' + e.content + ' [scope=' + e.scope + ']')
      return {
        content: [
          {
            type: 'text',
            text: lines.length ? lines.join('\n') : '[记忆] 该时点没有对应记录。',
          },
        ],
      }
    },
  )

  server.registerTool(
    'memory_whoami',
    {
      title: '我是谁',
      description: '返回当前主体、可读作用域、可写作用域与密级上限。不返回其他主体的存在。',
      inputSchema: {},
    },
    async () => {
      const data = await call('/v1/whoami')
      return {
        content: [
          {
            type: 'text',
            text: [
              '主体: ' + data.principal + '（' + data.kind + '，租户 ' + data.tenant + '）',
              '角色: ' + (data.roles ?? []).join(', '),
              '可读作用域: ' + (data.readableScopes ?? []).join(', '),
              '可写作用域: ' + (data.writableScopes ?? []).join(', '),
              '密级上限: ' + data.maxClassification,
            ].join('\n'),
          },
        ],
      }
    },
  )

  return server
}
