import { randomUUID } from 'node:crypto'

import {
  extractFactsAuto,
  type ExtractedFact,
  type ExtractorConfig,
  type LlmExtractorConfig,
} from './extractor.js'

/**
 * dsh（DeepSeek Harness）插件：把 jq-memory 接到 agent 的两个接点上。
 *
 * - 读：`agent/pre-step` 这条 waterfall。**必须先 `await next()`**——不调用
 *   next()，这一步就永远进不去，召回也就永远不会发生。拿到 decision 之后
 *   把召回结果包成一条 UserMessage（content 是块数组，不是裸字符串）追加进
 *   decision.messages。
 * - 写：`session/event` 里的 `user/message`。真人输入的 source.kind 是
 *   'user'；插件自己注入的记忆是 'jq-memory'，会被写侧过滤掉，不会自吞。
 *   turn/end 的 data 里没有 messages，拿不到任何输入，别指望它。
 *
 * 插件零运行时依赖（只用 node 内置的 fetch 与 crypto），所以可以被 dsh 以
 * 绝对路径直接 insert 加载，不需要装进 profile，也不需要解析 dsh 的内部包。
 */

export const name = 'jq-memory'

/** dsh 的内容块：文本块是 { type: 'text', text }。 */
export interface DshContentBlock {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export interface DshMessageSource {
  readonly kind?: string
  readonly [key: string]: unknown
}

/** dsh 的用户消息。id 是稳定标识，用来判断这条消息是不是已经召回过。 */
export interface DshUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly DshContentBlock[]
  readonly source?: DshMessageSource
}

export interface PreStepPayload {
  readonly agent?: { readonly session?: { readonly id?: string } }
  readonly messages?: readonly DshUserMessage[]
  readonly turn?: number
  readonly step?: number
  readonly signal?: AbortSignal
}

/** dsh 的 pre-step 判定：reject 表示这一步不进模型；enter 才带 messages。 */
export type PreStepDecision =
  | { readonly kind: 'reject' }
  | {
      readonly kind: 'enter'
      readonly messages?: readonly DshUserMessage[]
      readonly startsRequestSeries?: true
    }

export interface SessionEvent {
  readonly type?: string
  readonly data?: unknown
}

export interface DshContext {
  on: (
    event: string,
    handler: (...args: any[]) => unknown,
    options?: Record<string, unknown>,
  ) => void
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
  /** 个人作用域键；必须等于主体 id（策略里的 self 面按 scope == principal.id 判） */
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
  /** 召回开关，默认开 */
  recallEnabled?: boolean
  /** 写入开关，默认开（只写用户明确要求记住的内容） */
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

/** 单次网关调用的超时（毫秒）。超时不能拖死 agent 的一步。 */
const CALL_TIMEOUT_MS = 5000

function errorText(err: unknown): string {
  return String((err as Error)?.message ?? err)
}

async function call(
  baseUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<any> {
  const res = await fetch(baseUrl.replace(/\/+$/, '') + path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + token,
      ...(init.headers ?? {}),
    },
    signal: init.signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS),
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

/** 取一条消息里的全部文本块。非文本块（图片等）不参与召回与抽取。 */
export function textOf(message: DshUserMessage | undefined): string {
  const blocks = message?.content ?? []
  const parts: string[] = []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * 真人输入的判据：source.kind === 'user'。
 * 别的 kind 是别的生产者投进来的（runtime-context、session-reference、
 * 以及本插件自己的 jq-memory），都不能当成用户说的话。
 */
export function isHumanMessage(message: DshUserMessage | undefined): boolean {
  return message?.source?.kind === 'user'
}

/** 取最后一条真人消息，作为召回查询与抽取来源。 */
export function lastHumanMessage(
  messages: readonly DshUserMessage[] | undefined,
): DshUserMessage | undefined {
  const list = messages ?? []
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (!message || message.role !== 'user') continue
    if (!isHumanMessage(message)) continue
    return message
  }
  return undefined
}

/** 从消息列表构造召回查询：取最后一条真人消息的文本。 */
export function buildQuery(messages: readonly DshUserMessage[] | undefined): string {
  const target = lastHumanMessage(messages)
  if (!target) return ''
  return textOf(target).trim().slice(0, 400)
}

/**
 * 构造一条注入用的用户消息。
 * dsh 的 UserMessage 是 { id, role, content: ContentBlock[], source }，
 * content 必须是块数组；source.kind 用自己的 'jq-memory'，写侧据此把自己
 * 注入的东西排除掉，不会形成「注入 → 抽取 → 再注入」的自吞回路。
 */
export function createMemoryMessage(text: string, references: string[] = []): DshUserMessage {
  const content = Object.freeze([Object.freeze({ type: 'text', text })])
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content,
    source: Object.freeze({ kind: 'jq-memory', form: 'recall', version: 1, references }),
  })
}

export function apply(ctx: DshContext, config: PluginConfig = {}): void {
  const baseUrl = config.baseUrl ?? DEFAULTS.baseUrl
  const token = config.token ?? process.env.JQ_MEMORY_TOKEN ?? ''
  const recallEnabled = config.recallEnabled !== false
  const writeEnabled = config.writeEnabled !== false
  const topK = config.topK ?? DEFAULTS.topK
  const budgetTokens = config.budgetTokens ?? DEFAULTS.budgetTokens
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
  const extractMode: 'rules' | 'llm' = config.extractMode ?? (llmConfig ? 'llm' : 'rules')

  // 已经召回过的真人消息 id：同一条消息不重复注入，避免一次输入被灌多次。
  const recalled = new Set<string>()

  // 读取链：pre-step waterfall。
  ctx.on(
    'agent/pre-step',
    async (payload: PreStepPayload, next: () => Promise<PreStepDecision>) => {
      const decision = await next()
      if (!decision || decision.kind !== 'enter') return decision
      if (!recallEnabled) return decision
      const messages = decision.messages ?? []
      const target = lastHumanMessage(messages)
      if (!target || recalled.has(target.id)) return decision
      const query = buildQuery(messages)
      if (!query) return decision
      recalled.add(target.id)
      try {
        const data = await call(baseUrl, token, '/v1/recall', {
          method: 'POST',
          body: JSON.stringify({
            query,
            top_k: topK,
            budget_tokens: budgetTokens,
          }),
        })
        const block = typeof data.block === 'string' ? data.block : ''
        if (!block) return decision
        const entries: Array<{ id?: unknown }> = Array.isArray(data.entries) ? data.entries : []
        const references = entries.map((entry) => String(entry?.id ?? '')).filter(Boolean)
        return {
          ...decision,
          messages: [...messages, createMemoryMessage(block, references)],
        }
      } catch (err) {
        ctx.logger?.warn?.('[jq-memory] recall 失败: ' + errorText(err))
        return decision
      }
    },
    { prepend: true },
  )

  // 写入链：真人输入落到会话日志时抽取并写库。
  ctx.on('session/event', (session: { id?: string } | undefined, event: SessionEvent) => {
    if (!event || event.type !== 'user/message') return
    if (!writeEnabled) return
    const message = event.data as DshUserMessage | undefined
    if (!isHumanMessage(message)) return
    const text = textOf(message)
    if (!text.trim()) return
    const sessionId = session?.id ?? 'unknown'
    // 会话作用域键按当前 dsh 会话生成：没配 sessionScope 就不启用会话层
    const sessionScope = config.sessionScope
      ? config.sessionScope.replace('{sessionId}', sessionId)
      : undefined
    void (async () => {
      try {
        const extractorConfig: ExtractorConfig = { ...baseExtractorConfig, sessionScope }
        const facts: ExtractedFact[] = await extractFactsAuto(text, extractorConfig, {
          mode: extractMode,
          ...(llmConfig ? { llm: llmConfig } : {}),
          onLlmError: (err) =>
            ctx.logger?.warn?.(
              '[jq-memory] LLM 抽取失败，回退规则式: ' + errorText(err),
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
              source_event: sessionId + ':user/message',
              source_session: sessionId,
              // 会话层记忆默认不过期（作用域键本身已经隔离），
              // 配了 sessionTtlMs 就随时间失效
              ...(isSessionScope && config.sessionTtlMs ? { ttl_ms: config.sessionTtlMs } : {}),
            }),
          })
        }
      } catch (err) {
        ctx.logger?.warn?.('[jq-memory] write 失败: ' + errorText(err))
      }
    })()
  })

  // 清理：热替换或卸载时释放资源
  ctx.effect?.(() => {
    ctx.logger?.info?.('[jq-memory] 插件已卸载')
  })
}