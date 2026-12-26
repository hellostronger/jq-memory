import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  BackendError,
  MemoryBackend,
  extractBearerToken,
  parseScope,
  renderMemoryBlock,
  MEMORY_BLOCK_HEADER,
  type MemoryBlockStyle,
  resolvePrincipal,
  type AuthConfig,
  type ChangeRecord,
  type FactPatch,
  type Policy,
  type Principal,
  type WriteFactInput,
} from '@jq-memory/core'
import type { AsyncEmbeddingProvider } from './embedding.js'

/**
 * REST 层。接口设计只有一条铁律：主体不进参数。
 * 身份只来自 Authorization: Bearer；请求体里出现身份字段直接拒收。
 */

const IDENTITY_FIELDS = [
  'user_id',
  'userId',
  'tenant_id',
  'tenantId',
  'owner',
  'owner_id',
  'principal',
  'actor',
  'as_user',
  'asUser',
  'identity',
]

export interface AppOptions {
  backend: MemoryBackend
  policy: Policy
  auth: AuthConfig
  /** 可选异步嵌入器；提供时写路径与查询向量在路由层预计算 */
  embedder?: AsyncEmbeddingProvider | null
}

interface Ctx {
  method: string
  path: string
  query: URLSearchParams
  body: Record<string, unknown>
  principal: Principal
  params: Record<string, string>
}

interface Route {
  method: string
  pattern: RegExp
  keys: string[]
  handler: (ctx: Ctx) => unknown | Promise<unknown>
  /** 公开端点：不需要 Authorization（探活、健康检查） */
  public?: boolean
}

const MAX_BODY = 1024 * 512

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new BackendError('invalid', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function toPathTemplate(pattern: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = []
  const source = pattern
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment.replace(/[.*+?^$(){}[\]|\\]/g, '\\$&')
      keys.push(segment.slice(1))
      return '([^/]+)'
    })
    .join('/')
  return { regex: new RegExp('^' + source + '$'), keys }
}

function num(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined
}

/**
 * session_scope 必须是 session:scope_id 形式。
 * 它是调用方声明的「我这一场会话」，只用来把会话层记忆收窄到这一场，
 * 不是身份参数（身份仍然只来自 Authorization: Bearer）。
 */
function assertSessionScope(value: string): void {
  const parsed = parseScope(value)
  if (!parsed || parsed.scopeType !== 'session') {
    throw new BackendError('invalid', 'session_scope 必须是 session:scope_id 形式')
  }
}

export function createApp(options: AppOptions) {
  const { backend, policy, auth } = options
  const embedder = options.embedder ?? null

  const routes: Route[] = []

  const route = (
    method: string,
    path: string,
    handler: Route['handler'],
    options: { public?: boolean } = {},
  ) => {
    const { regex, keys } = toPathTemplate(path)
    routes.push({
      method,
      pattern: regex,
      keys,
      handler,
      ...(options.public ? { public: true } : {}),
    })
  }

  /** 嵌入失败时降级为纯词面检索，不阻塞读写 */
  const safeEmbed = async (text: string): Promise<number[] | null> => {
    if (!embedder || !text.trim()) return null
    try {
      const vector = await embedder.embed(text)
      return vector.length ? vector : null
    } catch {
      return null
    }
  }

  // ---- 写入 ----
  route('POST', '/v1/facts', async (ctx) => {
    const body = ctx.body
    const input: WriteFactInput = {
      scope: String(body.scope ?? ''),
      content: String(body.content ?? ''),
      ...(str(body.kind) ? { kind: str(body.kind) as WriteFactInput['kind'] } : {}),
      ...(typeof body.subject === 'string' ? { subject: body.subject } : {}),
      ...(typeof body.predicate === 'string' ? { predicate: body.predicate } : {}),
      ...(typeof body.object === 'string' ? { object: body.object } : {}),
      ...(num(body.confidence) !== undefined ? { confidence: num(body.confidence)! } : {}),
      ...(num(body.importance) !== undefined ? { importance: num(body.importance)! } : {}),
      ...(str(body.classification)
        ? { classification: str(body.classification) as WriteFactInput['classification'] }
        : {}),
      ...(str(body.source_event) ? { sourceEvent: str(body.source_event) } : {}),
      ...(str(body.source_session) ? { sourceSession: str(body.source_session) } : {}),
      ...(num(body.ttl_ms) !== undefined ? { ttlMs: num(body.ttl_ms)! } : {}),
    }
    if (!input.scope) throw new BackendError('invalid', '缺少 scope')
    if (!input.content) throw new BackendError('invalid', '缺少 content')
    if (embedder) {
      const vector = await safeEmbed(input.content)
      if (vector) input.embedding = { model: embedder.id, vector }
    }
    const result = backend.writeFact(ctx.principal, input)
    return {
      id: result.fact.id,
      op: result.op,
      status: result.fact.status,
      scope: result.fact.scope,
      classification: result.fact.classification,
      superseded_id: result.supersededId ?? null,
      ...(result.conflicts?.length ? { conflicts: result.conflicts } : {}),
    }
  })

  // ---- 修改 / 失效 / 审批 ----
  route('PATCH', '/v1/facts/:id', async (ctx) => {
    const body = ctx.body
    const patch: FactPatch = {
      ...(typeof body.content === 'string' ? { content: body.content } : {}),
      ...(body.object === null ? { object: null } : {}),
      ...(typeof body.object === 'string' ? { object: body.object } : {}),
      ...(body.invalidate === true ? { invalidate: true } : {}),
      ...(body.approve === true ? { approve: true } : {}),
      ...(body.reject === true ? { reject: true } : {}),
      ...(num(body.confidence) !== undefined ? { confidence: num(body.confidence)! } : {}),
      ...(num(body.importance) !== undefined ? { importance: num(body.importance)! } : {}),
      ...(str(body.classification)
        ? { classification: str(body.classification) as FactPatch['classification'] }
        : {}),
    }
    const embedding =
      embedder && patch.content !== undefined
        ? await safeEmbed(patch.content).then((vector) =>
            vector ? { model: embedder.id, vector } : undefined,
          )
        : undefined
    const fact = backend.updateFact(ctx.principal, ctx.params.id!, patch, embedding)
    return {
      id: fact.id,
      status: fact.status,
      valid_to: fact.validTo ?? null,
      superseded_by: fact.supersededBy ?? null,
    }
  })

  // ---- 软删 ----
  route('DELETE', '/v1/facts/:id', (ctx) => {
    const fact = backend.softDelete(ctx.principal, ctx.params.id!)
    return { id: fact.id, deleted_at: fact.deletedAt ?? null, status: fact.status }
  })

  // ---- 按 scope 退役：这场对话没了，它的记忆一次性退场 ----
  // 回收的单位是作用域：一次判定、一次审计、一次清理。
  // 会话层不用 TTL：会话是持久的，scope 键不变，记忆就该一直在。
  route('POST', '/v1/scopes/:scope/retire', (ctx) => {
    const result = backend.retireScope(ctx.principal, ctx.params.scope ?? '')
    return { scope: result.scope, retired: result.retired }
  })

  // ---- 凭据派发（admin 专属）----
  // 请求体里的 principal_id 是「被授权人」，不是「调用方」：
  // 调用方身份仍然只来自 Authorization: Bearer，身份字段照旧一律 422。
  // 令牌明文只在签发那一次返回，之后库里只剩哈希，谁也读不出来。
  route('GET', '/v1/policy/principals', (ctx) => ({
    principals: backend.listPrincipals(ctx.principal),
  }))

  route('POST', '/v1/credentials', (ctx) => {
    const body = ctx.body
    const principalId = str(body.principal_id)
    if (!principalId) throw new BackendError('invalid', '缺少 principal_id（被授权主体）')
    const issued = backend.issueCredential(ctx.principal, {
      principalId,
      tenant: str(body.tenant) ?? '',
      label: str(body.label) ?? '',
    })
    return {
      id: issued.id,
      token: issued.token,
      principal_id: issued.principalId,
      tenant: issued.tenant,
      label: issued.label,
      issued_by: issued.issuedBy,
      created_at: issued.createdAt,
    }
  })

  route('GET', '/v1/credentials', (ctx) => ({
    credentials: backend.listCredentials(ctx.principal).map((c) => ({
      id: c.id,
      principal_id: c.principalId,
      tenant: c.tenant,
      label: c.label,
      issued_by: c.issuedBy,
      created_at: c.createdAt,
      last_used_at: c.lastUsedAt,
      revoked_at: c.revokedAt,
      status: c.revokedAt ? 'revoked' : 'active',
    })),
  }))

  route('DELETE', '/v1/credentials/:id', (ctx) => {
    const cred = backend.revokeCredential(ctx.principal, ctx.params.id!)
    return { id: cred.id, revoked_at: cred.revokedAt, status: 'revoked' }
  })

  // ---- 按 subject + predicate 定位（memory_forget 需要） ----
  route('GET', '/v1/facts', (ctx) => {
    const subject = ctx.query.get('subject') ?? ''
    const predicate = ctx.query.get('predicate') ?? ''
    if (!subject || !predicate) throw new BackendError('invalid', '需要 subject 与 predicate')
    const rows = backend.store.listFacts({
      tenantId: ctx.principal.tenant,
      limit: 200,
    })
    const matched = rows.filter((f) => f.subject === subject && f.predicate === predicate)
    const allowed = []
    for (const fact of matched) {
      const decision = backend.policyCheck(ctx.principal, {
        action: 'recall',
        scope: fact.scope,
        classification: fact.classification,
      })
      if (decision.effect === 'allow') allowed.push({ id: fact.id, scope: fact.scope })
    }
    return { facts: allowed }
  })

  // ---- 浏览（管理台用）：列出当前主体可见的条目 ----
  // 权限口径与召回同源（buildRecallFilter + buildFilterWhere），
  // 「能浏览」不会比「能召回」多看到一条。
  route('GET', '/v1/memories', (ctx) => {
    const result = backend.listFacts(ctx.principal, {
      ...(ctx.query.get('q') ? { query: ctx.query.get('q')! } : {}),
      ...(ctx.query.get('scope') ? { scope: ctx.query.get('scope')! } : {}),
      ...(num(ctx.query.get('limit')) !== undefined ? { limit: num(ctx.query.get('limit'))! } : {}),
      ...(num(ctx.query.get('offset')) !== undefined ? { offset: num(ctx.query.get('offset'))! } : {}),
      ...(ctx.query.get('include_pending') === '1' ? { includePending: true } : {}),
      ...(ctx.query.get('include_expired') === '1' ? { includeExpired: true } : {}),
    })
    return {
      facts: result.facts.map((f) => ({
        id: f.id,
        scope: f.scope,
        kind: f.kind,
        subject: f.subject ?? null,
        predicate: f.predicate ?? null,
        object: f.object ?? null,
        content: f.content,
        confidence: f.confidence,
        importance: f.importance,
        owner: f.owner,
        classification: f.classification,
        status: f.status,
        source_event: f.sourceEvent ?? null,
        source_session: f.sourceSession ?? null,
        created_at: f.createdAt,
        updated_at: f.updatedAt,
        valid_from: f.validFrom ?? null,
        valid_to: f.validTo ?? null,
        superseded_by: f.supersededBy ?? null,
      })),
      total: result.total,
      limit: num(ctx.query.get('limit')) ?? 50,
      offset: num(ctx.query.get('offset')) ?? 0,
      decision_trace: result.trace,
    }
  })

  // ---- 详情（管理台用）：单条 + 顶替链 ----
  route('GET', '/v1/memories/:id', (ctx) => {
    const found = backend.provenance(ctx.principal, ctx.params.id!)
    return {
      fact: {
        id: found.fact.id,
        scope: found.fact.scope,
        kind: found.fact.kind,
        subject: found.fact.subject ?? null,
        predicate: found.fact.predicate ?? null,
        object: found.fact.object ?? null,
        content: found.fact.content,
        confidence: found.fact.confidence,
        importance: found.fact.importance,
        owner: found.fact.owner,
        classification: found.fact.classification,
        status: found.fact.status,
        source_event: found.fact.sourceEvent ?? null,
        source_session: found.fact.sourceSession ?? null,
        created_at: found.fact.createdAt,
        updated_at: found.fact.updatedAt,
        valid_from: found.fact.validFrom ?? null,
        valid_to: found.fact.validTo ?? null,
        superseded_by: found.fact.supersededBy ?? null,
      },
      superseded: (found.superseded ?? []).map((f) => ({
        id: f.id,
        content: f.content,
        object: f.object ?? null,
        valid_to: f.validTo ?? null,
        created_at: f.createdAt,
      })),
      supersedes: (found.supersedes ?? []).map((f) => ({
        id: f.id,
        content: f.content,
        created_at: f.createdAt,
      })),
    }
  })

  // ---- 召回 ----
  // 记忆块样式：只影响给模型看的文本，不影响检索、权限过滤与审计
  const blockStyle = (v: unknown): MemoryBlockStyle =>
    v === 'lean' || v === 'marked' ? v : 'full'
  route('POST', '/v1/recall', async (ctx) => {
    const body = ctx.body
    if (str(body.session_scope)) assertSessionScope(str(body.session_scope)!)
    const query = String(body.query ?? '')
    const queryVector = embedder ? await safeEmbed(query) : null
    const result = backend.recall(ctx.principal, {
      query,
      ...(str(body.scope) ? { scope: str(body.scope)! } : {}),
      ...(str(body.session_scope) ? { sessionScope: str(body.session_scope)! } : {}),
      ...(num(body.top_k) !== undefined ? { topK: num(body.top_k)! } : {}),
      ...(num(body.as_of) !== undefined ? { asOf: num(body.as_of)! } : {}),
      ...(num(body.budget_tokens) !== undefined ? { budgetTokens: num(body.budget_tokens)! } : {}),
      ...(num(body.min_confidence) !== undefined
        ? { minConfidence: num(body.min_confidence)! }
        : {}),
      ...(queryVector ? { queryVector } : {}),
    })
    return {
      entries: result.entries,
      decision_trace: result.trace,
      used_tokens: result.usedTokens,
      budget_tokens: result.budgetTokens,
      truncated: result.truncated,
      candidates: result.candidates,
      block: renderMemoryBlock(result.entries, MEMORY_BLOCK_HEADER, blockStyle(ctx.body?.block_style)),
    }
  })

  // ---- 历史视图 ----
  route('POST', '/v1/history', (ctx) => {
    const body = ctx.body
    const subject = String(body.subject ?? '')
    const predicate = String(body.predicate ?? '')
    if (!subject || !predicate) throw new BackendError('invalid', '需要 subject 与 predicate')
    const asOf = num(body.as_of) ?? Date.now()
    const sessionScope = str(body.session_scope)
    if (sessionScope) assertSessionScope(sessionScope)
    const result = backend.history(ctx.principal, subject, predicate, asOf, sessionScope ?? null)
    return {
      entries: result.entries,
      decision_trace: result.trace,
      as_of: asOf,
    }
  })

  // ---- 溯源 ----
  route('GET', '/v1/facts/:id/provenance', (ctx) => {
    const found = backend.provenance(ctx.principal, ctx.params.id!)
    return {
      id: found.fact.id,
      content: found.fact.content,
      scope: found.fact.scope,
      classification: found.fact.classification,
      owner: found.fact.owner,
      source_event: found.fact.sourceEvent ?? null,
      source_session: found.fact.sourceSession ?? null,
      created_at: found.fact.createdAt,
      valid_from: found.fact.validFrom ?? null,
      valid_to: found.fact.validTo ?? null,
      superseded: (found.superseded ?? []).map((f) => ({ id: f.id, content: f.content, valid_to: f.validTo })),
      supersedes: (found.supersedes ?? []).map((f) => ({ id: f.id, content: f.content })),
    }
  })

  // ---- 策略试算：只返回 allow/deny 与命中规则，不返回内容 ----
  route('POST', '/v1/policy/check', (ctx) => {
    const body = ctx.body
    const action = String(body.action ?? '')
    if (!action) throw new BackendError('invalid', '缺少 action')
    const decision = backend.policyCheck(ctx.principal, {
      action,
      ...(str(body.scope) ? { scope: str(body.scope)! } : {}),
      ...(str(body.classification) ? { classification: str(body.classification)! } : {}),
    })
    return { effect: decision.effect, rule_id: decision.ruleId, reason: decision.reason }
  })

  // ---- 审计查询与导出 ----
  route('GET', '/v1/audit', (ctx) => {
    const records = backend.auditQuery(ctx.principal, {
      ...(ctx.query.get('principal') ? { principal: ctx.query.get('principal')! } : {}),
      ...(ctx.query.get('action') ? { action: ctx.query.get('action')! } : {}),
      ...(num(ctx.query.get('since')) !== undefined ? { since: num(ctx.query.get('since'))! } : {}),
      ...(num(ctx.query.get('limit')) !== undefined ? { limit: num(ctx.query.get('limit'))! } : {}),
    })
    if (ctx.query.get('format') === 'csv') {
      const header = 'id,at,tenant,principal,action,scope,effect,rule_id,reason,result_count'
      const lines = records.map((r) =>
        [
          r.id,
          new Date(r.at).toISOString(),
          r.tenantId,
          r.principal,
          r.action,
          r.scope ?? '',
          r.effect,
          r.ruleId ?? '',
          r.reason,
          r.resultCount ?? '',
        ].join(','),
      )
      return { csv: [header, ...lines].join('\n') }
    }
    return { records }
  })

  // ---- 同步：推送变更（在线同步的写方向） ----
  route('POST', '/v1/sync/push', (ctx) => {
    if (!backend.syncAllowed(ctx.principal)) {
      throw new BackendError('forbidden', '没有同步权限')
    }
    const records = Array.isArray(ctx.body.records)
      ? (ctx.body.records as ChangeRecord[])
      : []
    if (!records.length) throw new BackendError('invalid', '缺少 records')
    const results = backend.applyIncoming(ctx.principal, records)
    return {
      accepted: results.filter((r) => r.outcome !== 'skipped').length,
      rejected: results.filter((r) => r.outcome === 'skipped').length,
      cursor: backend.store.lastChangeSeq(ctx.principal.tenant),
      results,
    }
  })

  // ---- 同步：拉取变更（在线同步的读方向） ----
  route('GET', '/v1/sync/pull', (ctx) => {
    if (!backend.syncAllowed(ctx.principal)) {
      throw new BackendError('forbidden', '没有同步权限')
    }
    const since = num(ctx.query.get('since')) ?? 0
    const limit = num(ctx.query.get('limit')) ?? 200
    const { records, cursor } = backend.pullChanges(ctx.principal, since, limit)
    return { records, cursor }
  })

  // ---- 管理台页面（静态文件） ----
  // 页面本身不含任何记忆数据；所有读写仍走上面的鉴权端点。
  // 页面路径相对源码文件解析，打包（dist/）后依然找得到同名 ui/index.html。
  const uiFile = fileURLToPath(new URL('../ui/index.html', import.meta.url))
  route(
    'GET',
    '/ui',
    () => {
      let html: string
      try {
        html = readFileSync(uiFile, 'utf-8')
      } catch {
        throw new BackendError('not_found', '管理台页面不存在')
      }
      return { __html: html }
    },
    { public: true },
  )

  // ---- 主体自述 ----
  route('GET', '/v1/whoami', (ctx) => backend.whoami(ctx.principal))

  // 健康检查是公开端点：探针与负载均衡不该为了探活还要配 token
  route(
    'GET',
    '/v1/health',
    () => ({
      status: 'ok',
      policy_rules: policy.rules.length,
      embedding: embedder?.id ?? null,
    }),
    { public: true },
  )

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const method = req.method ?? 'GET'
    const path = url.pathname

    const send = (status: number, payload: unknown) => {
      // 静态页面（管理台）：直接按 HTML 返回，不做 JSON 包装
      if (payload && typeof payload === 'object' && '__html' in payload) {
        const html = String((payload as { __html: unknown }).__html)
        res.writeHead(status, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(html),
          'cache-control': 'no-store',
        })
        res.end(html)
        return
      }
      const text = JSON.stringify(payload ?? {})
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
      })
      res.end(text)
    }

    try {
      const matched = routes.find((r) => r.method === method && r.pattern.test(path))
      if (!matched) {
        send(404, { error: 'not_found', message: '未知端点' })
        return
      }

      let body: Record<string, unknown> = {}
      if (method === 'POST' || method === 'PATCH') {
        const raw = await readBody(req)
        if (raw.trim()) {
          try {
            body = JSON.parse(raw) as Record<string, unknown>
          } catch {
            send(422, { error: 'invalid', message: '请求体不是合法 JSON' })
            return
          }
        }
        // 铁律：主体不进参数
        for (const field of IDENTITY_FIELDS) {
          if (field in body) {
            send(422, {
              error: 'invalid',
              message: '请求体里不允许出现身份字段: ' + field,
            })
            return
          }
        }
      }

      const m = matched.pattern.exec(path)!
      const params: Record<string, string> = {}
      matched.keys.forEach((key, i) => {
        params[key] = decodeURIComponent(m[i + 1] ?? '')
      })

      // 公开端点不要求 Authorization
      if (matched.public) {
        const payload = await matched.handler({
          method,
          path,
          query: url.searchParams,
          body,
          principal: { id: 'public', kind: 'service', roles: [], tenant: '' },
          params,
        })
        send(200, payload)
        return
      }

      const token = extractBearerToken(req.headers as Record<string, string | string[] | undefined>)
      const principal = resolvePrincipal(token, policy, auth, (t) => backend.findCredentialByToken(t))
      if (!principal) {
        send(401, { error: 'unauthenticated', message: '缺少或无效的 Authorization: Bearer' })
        return
      }

      const ctx: Ctx = { method, path, query: url.searchParams, body, principal, params }
      const payload = await matched.handler(ctx)
      send(200, payload)
    } catch (err) {
      if (err instanceof BackendError) {
        send(err.status, {
          error: err.code,
          message: err.message,
          ...(err.decision ? { decision: err.decision } : {}),
          ...(err.trace ? { decision_trace: err.trace } : {}),
        })
        return
      }
      send(500, { error: 'internal', message: String((err as Error)?.message ?? err) })
    }
  }

  return { handler, routes }
}
