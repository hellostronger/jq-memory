import { randomUUID } from 'node:crypto'
import type {
  AuditRecord,
  Decision,
  DecisionTraceEntry,
  Fact,
  FactPatch,
  Policy,
  Principal,
  Provenance,
  WriteFactInput,
  WriteResult,
} from './types.js'
import { evaluate, writableScopes } from './policy.js'
import { isSharedScope, parseScope } from './scope.js'
import { detectInjection, redact } from './redact.js'
import { MemoryStore } from './store.js'
import { buildRecallFilter, recall, type RecallRequest, type RecallResult } from './recall.js'
import { LOCAL_HASH_EMBEDDER, type EmbeddingProvider } from './embedding.js'
import type { ConflictRef } from './types.js'

export type BackendErrorKind =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'invalid'
  | 'conflict'
  | 'injection'
  | 'internal'

export class BackendError extends Error {
  status: number
  code: string
  decision?: Decision
  trace?: DecisionTraceEntry[]

  constructor(
    kind: BackendErrorKind,
    message: string,
    options?: { decision?: Decision; trace?: DecisionTraceEntry[] },
  ) {
    super(message)
    this.name = 'BackendError'
    this.status =
      kind === 'unauthenticated'
        ? 401
        : kind === 'forbidden'
          ? 403
          : kind === 'not_found'
            ? 404
            : kind === 'invalid' || kind === 'injection'
              ? 422
              : kind === 'conflict'
                ? 409
                : 500
    this.code = kind
    this.decision = options?.decision
    this.trace = options?.trace
  }
}

export interface Whoami {
  principal: string
  kind: string
  tenant: string
  roles: string[]
  readableScopes: string[]
  writableScopes: string[]
  maxClassification: string
}

export interface PolicyCheckRequest {
  action: string
  scope?: string | null
  classification?: string | null
  owner?: string | null
}

export interface AuditFilter {
  principal?: string
  action?: string
  since?: number
  limit?: number
}

export interface BackendOptions {
  policy: Policy
  store: MemoryStore
  /** 脱敏策略：mask 打码写入，reject 命中即拒写 */
  redactMode?: 'mask' | 'reject'
  /** 共享作用域写入是否走提议制 */
  proposalMode?: boolean
  /** 同步嵌入器；默认本地哈希嵌入，传 null 关闭向量检索 */
  embedding?: EmbeddingProvider | null
  /** 异步嵌入模型（服务端预先算好向量）对应的模型 id */
  vectorModel?: string
  now?: () => number
}

/**
 * 记忆网关：权限层在存储之上。
 * 换后端（SQLite / Hindsight / Mem0 / Cognee）不换这一层。
 */
export class MemoryBackend {
  readonly policy: Policy
  readonly store: MemoryStore
  readonly embedding: EmbeddingProvider | null
  readonly vectorModel: string | undefined
  private readonly redactMode: 'mask' | 'reject'
  private readonly proposalMode: boolean
  private readonly now: () => number

  constructor(options: BackendOptions) {
    this.policy = options.policy
    this.store = options.store
    this.embedding = options.embedding === undefined ? LOCAL_HASH_EMBEDDER : options.embedding
    this.vectorModel = options.vectorModel ?? this.embedding?.id
    this.redactMode = options.redactMode ?? 'mask'
    this.proposalMode = options.proposalMode ?? true
    this.now = options.now ?? (() => Date.now())
  }

  private audit(record: {
    principal: Principal
    action: string
    scope?: string | null
    decision: Decision
    query?: string | null
    resultCount?: number | null
    trace?: DecisionTraceEntry[] | null
  }): void {
    const entry: Omit<AuditRecord, 'id'> = {
      at: this.now(),
      tenantId: record.principal.tenant,
      principal: record.principal.id,
      action: record.action,
      scope: record.scope ?? null,
      effect: record.decision.effect,
      ruleId: record.decision.ruleId,
      reason: record.decision.reason,
      query: record.query ?? null,
      resultCount: record.resultCount ?? null,
      trace: record.trace ? JSON.stringify(record.trace) : null,
    }
    this.store.insertAudit(entry)
  }

  /** 写入链：脱敏 -> 注入拦截 -> 归并 -> 冲突顶替 -> 落库 -> 审计 */
  writeFact(principal: Principal, input: WriteFactInput): WriteResult {
    const scope = parseScope(input.scope)
    if (!scope) throw new BackendError('invalid', 'scope 必须是 scope_type:scope_id 形式')
    const classification = input.classification ?? 'internal'

    const decision = evaluate(this.policy, principal, 'write', {
      scope: scope.key,
      classification,
    })
    if (decision.effect !== 'allow') {
      this.audit({ principal, action: 'write', scope: scope.key, decision })
      throw new BackendError('forbidden', '没有对该作用域的写权限', { decision })
    }

    const injection = detectInjection(input.content)
    if (injection.length) {
      this.audit({ principal, action: 'write', scope: scope.key, decision })
      throw new BackendError('injection', '内容命中注入模式，已拒写')
    }
    const cleaned = redact(input.content)
    if (this.redactMode === 'reject' && cleaned.hits.length) {
      this.audit({ principal, action: 'write', scope: scope.key, decision })
      throw new BackendError('invalid', '内容命中敏感信息规则，已拒写')
    }

    // 共享层提议制：普通成员写入先落 pending
    const shared = isSharedScope(scope.scopeType)
    let status: Fact['status'] = input.status ?? 'active'
    if (shared && this.proposalMode && status === 'active') {
      const publish = evaluate(this.policy, principal, 'publish', {
        scope: scope.key,
        classification,
      })
      const highRisk = input.kind === 'decision' || input.kind === 'procedure'
      if (publish.effect !== 'allow' || highRisk) status = 'pending'
    }

    const now = this.now()
    const validFrom = input.validFrom ?? now
    const validTo = input.ttlMs ? now + input.ttlMs : null
    const embedding =
      input.embedding ??
      (this.embedding
        ? { model: this.embedding.id, vector: this.embedding.embed(cleaned.text) }
        : undefined)

    const result = this.store.transaction((): WriteResult => {
      if (input.subject && input.predicate) {
        const current = this.store.findCurrentFact(
          principal.tenant,
          scope.scopeType,
          scope.scopeId,
          input.subject,
          input.predicate,
        )
        if (current) {
          if (input.object != null && current.object === input.object) {
            return { fact: current, op: 'noop' as const }
          }
          const id = randomUUID()
          // 先给旧记录封口，再插新的：绕不开部分唯一索引，也留得住历史
          this.store.supersede(current.id, now, id)
          const fact = this.store.insertFact({
            id,
            tenantId: principal.tenant,
            scopeType: scope.scopeType,
            scopeId: scope.scopeId,
            kind: input.kind ?? 'fact',
            subject: input.subject ?? null,
            predicate: input.predicate ?? null,
            object: input.object ?? null,
            content: cleaned.text,
            confidence: input.confidence ?? 0.6,
            importance: input.importance ?? 0.5,
            owner: principal.id,
            classification,
            sourceSession: input.sourceSession ?? null,
            sourceEvent: input.sourceEvent ?? null,
            status,
            validFrom,
            ...(validTo ? { validTo } : {}),
            ...(embedding ? { embedding } : {}),
          })
          return {
            fact,
            op: status === 'pending' ? ('pending' as const) : ('supersede' as const),
            supersededId: current.id,
          }
        }
      }
      const fact = this.store.insertFact({
        tenantId: principal.tenant,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        kind: input.kind ?? 'fact',
        subject: input.subject ?? null,
        predicate: input.predicate ?? null,
        object: input.object ?? null,
        content: cleaned.text,
        confidence: input.confidence ?? 0.6,
        importance: input.importance ?? 0.5,
        owner: principal.id,
        classification,
        sourceSession: input.sourceSession ?? null,
        sourceEvent: input.sourceEvent ?? null,
        status,
        validFrom,
        ...(validTo ? { validTo } : {}),
        ...(embedding ? { embedding } : {}),
      })
      return { fact, op: status === 'pending' ? ('pending' as const) : ('add' as const) }
    })

    if (input.subject && input.predicate) {
      const conflicts = this.collectVisibleConflicts(principal, result.fact)
      if (conflicts.length) result.conflicts = conflicts
    }

    this.audit({
      principal,
      action: 'write',
      scope: scope.key,
      decision,
      resultCount: 1,
    })
    return result
  }

  /** 同 subject + predicate 不同取值的可见条目（写入后提示分歧，并列保留） */
  private collectVisibleConflicts(principal: Principal, fact: Fact): ConflictRef[] {
    if (!fact.subject || !fact.predicate) return []
    const others = this.store.listActiveBySubjectPredicate(
      principal.tenant,
      fact.subject,
      fact.predicate,
    )
    const conflicts: ConflictRef[] = []
    const selfValue = fact.object ?? fact.content
    for (const other of others) {
      if (other.id === fact.id) continue
      const decision = evaluate(this.policy, principal, 'recall', {
        scope: other.scope,
        classification: other.classification,
      })
      if (decision.effect !== 'allow') continue
      const otherValue = other.object ?? other.content
      if (otherValue === selfValue) continue
      conflicts.push({
        id: other.id,
        scope: other.scope,
        owner: other.owner,
        object: other.object ?? null,
        content: other.content,
        createdAt: other.createdAt,
      })
    }
    return conflicts
  }

  /** 改对象 / 标失效 / 批准或拒绝共享层提议 */
  updateFact(
    principal: Principal,
    id: string,
    patch: FactPatch,
    embedding?: { model: string; vector: number[] },
  ): Fact {
    const fact = this.store.getFact(id)
    if (!fact || fact.deletedAt) throw new BackendError('not_found', '记忆不存在')

    const action = patch.approve || patch.reject ? 'publish' : 'write'
    const decision = evaluate(this.policy, principal, action, {
      scope: fact.scope,
      classification: patch.classification ?? fact.classification,
    })
    if (decision.effect !== 'allow') {
      this.audit({ principal, action, scope: fact.scope, decision })
      throw new BackendError('forbidden', '没有修改该条记忆的权限', { decision })
    }

    const now = this.now()
    const nextEmbedding =
      embedding ??
      (patch.content !== undefined && this.embedding
        ? { model: this.embedding.id, vector: this.embedding.embed(patch.content) }
        : undefined)
    const updated = this.store.updateFact(
      id,
      {
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.object !== undefined ? { object: patch.object } : {}),
        ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
        ...(patch.importance !== undefined ? { importance: patch.importance } : {}),
        ...(patch.classification !== undefined ? { classification: patch.classification } : {}),
        ...(patch.approve ? { status: 'active' as const } : {}),
        ...(patch.reject ? { status: 'rejected' as const } : {}),
        ...(patch.invalidate ? { validTo: now } : {}),
      },
      nextEmbedding,
    )
    this.audit({ principal, action, scope: fact.scope, decision, resultCount: 1 })
    return updated!
  }

  /** 软删：owner 或 admin，写审计，不进任何召回 */
  softDelete(principal: Principal, id: string): Fact {
    const fact = this.store.getFact(id)
    if (!fact || fact.deletedAt) throw new BackendError('not_found', '记忆不存在')
    const decision = evaluate(this.policy, principal, 'forget', {
      scope: fact.scope,
      classification: fact.classification,
    })
    const isOwner = fact.owner === principal.id
    const isAdmin = principal.roles.includes('admin')
    if (decision.effect !== 'allow' || !(isOwner || isAdmin)) {
      this.audit({ principal, action: 'forget', scope: fact.scope, decision })
      throw new BackendError('forbidden', '只有条目 owner 或 admin 可以删除', { decision })
    }
    const deleted = this.store.softDelete(id, this.now())!
    this.audit({ principal, action: 'forget', scope: fact.scope, decision, resultCount: 1 })
    return deleted
  }

  /** 召回：过滤在 SQL 里完成，应用层只打分裁剪并打决策轨迹 */
  recall(principal: Principal, request: RecallRequest): RecallResult {
    const result = recall(this.store, this.policy, principal, request, {
      embedding: this.embedding,
      vectorModel: this.vectorModel,
    })
    const denied = result.trace.find((t) => t.effect === 'deny')
    this.audit({
      principal,
      action: 'recall',
      scope: request.scope ?? null,
      decision: {
        effect: denied ? 'deny' : 'allow',
        ruleId: denied?.ruleId ?? result.entries[0]?.ruleId ?? null,
        reason: denied?.reason ?? 'allow_rule_matched',
      },
      query: request.query,
      resultCount: result.entries.length,
      trace: result.trace,
    })
    return result
  }

  /** 历史视图：回答"当时是什么"，不返回被删除的条目 */
  history(
    principal: Principal,
    subject: string,
    predicate: string,
    asOf: number,
  ): { entries: Fact[]; trace: DecisionTraceEntry[] } {
    const trace: DecisionTraceEntry[] = []
    const { filter } = buildRecallFilter(this.policy, principal, { query: subject, asOf })
    const allowed: Fact[] = []
    for (const scope of filter.scopes) {
      const rows = this.store.history(
        principal.tenant,
        scope.scopeType,
        scope.scopeId,
        subject,
        predicate,
        asOf,
      )
      for (const fact of rows) {
        const decision = evaluate(this.policy, principal, 'history', {
          scope: fact.scope,
          classification: fact.classification,
        })
        if (decision.effect !== 'allow') {
          trace.push({
            factId: fact.id,
            scope: fact.scope,
            classification: fact.classification,
            effect: 'deny',
            ruleId: decision.ruleId,
            reason: decision.reason,
          })
          continue
        }
        allowed.push(fact)
        trace.push({
          factId: fact.id,
          scope: fact.scope,
          classification: fact.classification,
          effect: 'allow',
          ruleId: decision.ruleId,
          reason: decision.reason,
        })
      }
    }
    this.audit({
      principal,
      action: 'history',
      decision: { effect: 'allow', ruleId: null, reason: 'history_view' },
      query: subject + '/' + predicate,
      resultCount: allowed.length,
      trace,
    })
    return { entries: allowed, trace }
  }

  /** 溯源：回溯到原文与源事件 */
  provenance(principal: Principal, id: string): Provenance {
    const found = this.store.provenance(id)
    if (!found) throw new BackendError('not_found', '记忆不存在')
    const decision = evaluate(this.policy, principal, 'recall', {
      scope: found.fact.scope,
      classification: found.fact.classification,
    })
    if (decision.effect !== 'allow') {
      this.audit({ principal, action: 'provenance', scope: found.fact.scope, decision })
      throw new BackendError('forbidden', '没有读取该条记忆的权限', { decision })
    }
    this.audit({
      principal,
      action: 'provenance',
      scope: found.fact.scope,
      decision,
      resultCount: 1,
    })
    return found
  }

  /** 试算：只返回 allow/deny 与命中规则，不返回任何内容 */
  policyCheck(principal: Principal, request: PolicyCheckRequest): Decision {
    const decision = evaluate(this.policy, principal, request.action, {
      scope: request.scope ?? null,
      classification: request.classification ?? null,
      owner: request.owner ?? null,
    })
    this.audit({ principal, action: 'policy_check', scope: request.scope ?? null, decision })
    return decision
  }

  auditQuery(principal: Principal, filter: AuditFilter): AuditRecord[] {
    const decision = evaluate(this.policy, principal, 'audit', {})
    if (decision.effect !== 'allow') {
      throw new BackendError('forbidden', '没有审计权限', { decision })
    }
    return this.store.queryAudit({ tenantId: principal.tenant, ...filter })
  }

  whoami(principal: Principal): Whoami {
    const { filter } = buildRecallFilter(this.policy, principal, { query: '' })
    const readable = filter.scopes.map((s) => s.scopeType + ':' + s.scopeId)
    const classes = new Set<string>()
    for (const s of filter.scopes) for (const c of s.classifications) classes.add(c)
    for (const c of filter.wildcardClassifications ?? []) classes.add(c)
    const order = ['public', 'internal', 'secret']
    let max = 'none'
    for (const c of order) if (classes.has(c)) max = c
    return {
      principal: principal.id,
      kind: principal.kind,
      tenant: principal.tenant,
      roles: principal.roles,
      readableScopes: readable,
      writableScopes: writableScopes(this.policy, principal),
      maxClassification: max,
    }
  }
}
