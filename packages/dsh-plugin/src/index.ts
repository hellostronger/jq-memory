import {
  extractFactsAuto,
  type ExtractedFact,
  type ExtractorConfig,
  type LlmExtractorConfig,
} from './extractor.js'

/**
 * dsh 插件：只接两个点。
 * - agent/pre-step 调 /v1/recall，把召回结果作为一条消息注入当前回合
 * - turn/end 调 /v1/facts，把本回合里明确的"要记住什么"落库
 * 其余全部收在服务端。
 *
 * 这里用最小的本地类型描述 dsh 的能力面，避免锁死 developer-preview 的内部 API。
 */

export const name = 'jq-memory'

export interface AgentPayload {
  agent?: {
    inject?: (message: { role: string; content: string }) => void
  }
  messages?: Array<{ role?: string; content?: string }>
}

export interface SessionEvent {
  type?: string
  session?: { id?: string }
  data?: Record<string, unknown>
}

export interface DshContext {
  on: (event: string, handler: (...args: any[]) => unknown) => void
  effect?: (fn: () => void) => void
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void }
}

export interface PluginConfig {
  /** 记忆网关地址 */
  baseUrl?: string
  /** 该 agent 的 token，身份只由它决定 */
  token?: string
  /** 注入预算（token），默认 2500（实测档位，见 docs/recall-weights.md §7.6） */
  budgetTokens?: number
  /** 召回条数，默认 16（实测档位，见 docs/recall-weights.md §7.6） */
  topK?: number
  /** 个人作用域键 */
  userScope?: string
  /** 项目作用域键 */
  projectScope?: string
  /**
   * 会话作用域键模板。{sessionId} 会被当前 dsh 会话 id 替换，例如 "session:{sessionId}"。
   * 不配就不启用会话层：抽取器遇到会话级内容会跳过这条，而不是落进个人层。
   */
  sessionScope?: string
  /** 会话层记忆的有效期（毫秒）；不配就不过期 */
  sessionTtlMs?: number
  /** 写入开关，默认只写显式指令 */
  writeEnabled?: boolean
  /** 抽取模式：rules=规则式（默认）；llm=OpenAI 兼容接口，失败回退规则式 */
  extractMode?: 'rules' | 'llm'
  /** LLM 抽取配置；不填则读环境变量 JQ_MEMORY_LLM_BASE_URL / JQ_MEMORY_LLM_API_KEY / JQ_MEMORY_LLM_MODEL */
  llmBaseUrl?: string
  llmApiKey?: string
  llmModel?: string
  llmTimeoutMs?: number
}

// 默认档位与核心层保持一致（16/2500）：块太小会让注入的记忆里没有答案，
// agent 只能靠猜或者反问，白白浪费一轮。实测见 docs/recall-weights.md §7.6。
const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8787',
  budgetTokens: 2500,
  topK: 16,
}

async function call(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<any> {
  const res = await fetch(baseUrl.replace(/\/$/, '') + path, {
    ...init,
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
}

/** 从当前回合里取最后一条用户消息作为召回查询 */
export function buildQuery(payload: AgentPayload): string {
  const messages = payload.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && message.role === 'user' && message.content) return message.content.slice(0, 400)
  }
  return ''
}

export function apply(ctx: DshContext, config: PluginConfig = {}): void {
  const baseUrl = config.baseUrl ?? DEFAULTS.baseUrl
  const token = config.token ?? process.env.JQ_MEMORY_TOKEN ?? ''
  const baseExtractorConfig: ExtractorConfig = {
    userScope: config.userScope ?? 'user:default',
    projectScope: config.projectScope ?? 'project:default',
  }
  const llmModel = config.llmModel ?? process.env.JQ_MEMORY_LLM_MODEL ?? ''
  const llmConfig: LlmExtractorConfig | undefined = llmModel
    ? {
        baseUrl:
          config.llmBaseUrl ?? process.env.JQ_MEMORY_LLM_BASE_URL ?? 'https://api.openai.com/v1',
        ...(config.llmApiKey ?? process.env.JQ_MEMORY_LLM_API_KEY
          ? { apiKey: (config.llmApiKey ?? process.env.JQ_MEMORY_LLM_API_KEY)! }
          : {}),
        model: llmModel,
        ...(config.llmTimeoutMs ? { timeoutMs: config.llmTimeoutMs } : {}),
      }
    : undefined
  const extractMode: 'rules' | 'llm' =
    config.extractMode ?? (llmConfig ? 'llm' : 'rules')

  // 读取链：每步之前召回，注入为一条消息（不唤醒 Agent）
  ctx.on('agent/pre-step', async (payload: AgentPayload) => {
    try {
      const query = buildQuery(payload)
      if (!query) return
      const data = await call(baseUrl, token, '/v1/recall', {
        method: 'POST',
        body: JSON.stringify({
          query,
          top_k: config.topK ?? DEFAULTS.topK,
          budget_tokens: config.budgetTokens ?? DEFAULTS.budgetTokens,
        }),
      })
      const block: string = data.block ?? ''
      if (block && payload.agent?.inject) {
        payload.agent.inject({ role: 'user', content: block })
      }
    } catch (err) {
      ctx.logger?.warn?.('[jq-memory] recall 失败: ' + String((err as Error)?.message ?? err))
    }
  })

  // 写入链：回合结束异步抽取，失败只记日志，不阻塞对话
  ctx.on('session/event', (session: any, event: SessionEvent) => {
    if (!event || event.type !== 'turn/end') return
    if (config.writeEnabled === false) return
    void (async () => {
      try {
        const messages: Array<{ role?: string; content?: string }> =
          (event.data?.messages as Array<{ role?: string; content?: string }>) ?? []
        const userText = messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content ?? '')
          .join('\n')
        if (!userText) return
        const sessionId = session?.id ?? 'unknown'
        // 会话作用域键按当前 dsh 会话生成：没配 sessionScope 就不启用会话层
        const sessionScope = config.sessionScope
          ? config.sessionScope.replace('{sessionId}', sessionId)
          : undefined
        const extractorConfig: ExtractorConfig = { ...baseExtractorConfig, sessionScope }
        const facts: ExtractedFact[] = await extractFactsAuto(userText, extractorConfig, {
          mode: extractMode,
          ...(llmConfig ? { llm: llmConfig } : {}),
          onLlmError: (err) =>
            ctx.logger?.warn?.(
              '[jq-memory] LLM 抽取失败，回退规则式: ' + String((err as Error)?.message ?? err),
            ),
        })
        for (const fact of facts) {
          const isSessionScope = Boolean(sessionScope) && fact.scope === sessionScope
          await call(baseUrl, token, '/v1/facts', {
            method: 'POST',
            body: JSON.stringify({
              content: fact.content,
              scope: fact.scope,
              kind: fact.kind,
              source_event: sessionId + ':turn/end',
              // 会话层记忆默认不过期（作用域键本身已经隔离），
              // 配了 sessionTtlMs 就随时间失效
              ...(isSessionScope && config.sessionTtlMs ? { ttl_ms: config.sessionTtlMs } : {}),
            }),
          })
        }
      } catch (err) {
        ctx.logger?.warn?.('[jq-memory] write 失败: ' + String((err as Error)?.message ?? err))
      }
    })()
  })

  // 清理：热替换或卸载时释放资源
  ctx.effect?.(() => {
    ctx.logger?.info?.('[jq-memory] 插件已卸载')
  })
}
