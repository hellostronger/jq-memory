import { randomUUID } from 'node:crypto'
import type {
  AuditRecord,
  ChangeOp,
  ChangeRecord,
  Credential,
  Decision,
  DecisionTraceEntry,
  Fact,
  FactPatch,
  FactStatus,
  Policy,
  Principal,
  Provenance,
  RecallFilter,
  WriteFactInput,
  WriteResult,
} from './types.js'
import { evaluate, writableScopes } from './policy.js'
import { hashToken, newToken } from './credentials.js'
import { isSharedScope, parseScope } from './scope.js'
import { detectInjection, redact } from './redact.js'
import { MemoryStore, type Store } from './store.js'
import { mergeRecord, type MergeResult } from './merge.js'
import {
  buildRecallFilter,
  narrowToScope,
  recall,
  type RecallRequest,
  type RecallResult,
  type RecallWeights,
} from './recall.js'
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
  store: Store
  /** 脱敏策略：mask 打码写入，reject 命中即拒写 */
  redactMode?: 'mask' | 'reject'
  /** 共享作用域写入是否走提议制 */
  proposalMode?: boolean
  /** 同步嵌入器；默认本地哈希嵌入，传 null 关闭向量检索 */
  embedding?: EmbeddingProvider | null
  /** 异步嵌入模型（服务端预先算好向量）对应的模型 id */
  vectorModel?: string
  /** 本副本的设备标识；多端同步时用于版本序的 tie-break */
  deviceId?: string
  /** 召回权重；不给时按有无向量取默认值 */
  weights?: RecallWeights | null
  now?: () => number
}

/**
 * 记忆网关：权限层在存储之上。
 * 换后端（SQLite / Hindsight / Mem0 / Cognee）不换这一层。
 */
export class MemoryBackend {
  readonly policy: Policy
  readonly store: Store
  readonly embedding: EmbeddingProvider | null
  readonly vectorModel: string | undefined
  readonly deviceId: string
  readonly weights: RecallWeights | null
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
    this.deviceId = options.deviceId ?? 'local'
    this.weights = options.weights ?? null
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

  /** 下一个逻辑时钟：本副本的版本号必须严格大于已见过的最大版本 */
  private nextClock(tenantId: string): number {
    return this.store.maxClock(tenantId) + 1
  }

  /** 记一条变更到同步底账；本地写入进待推送队列 */
  private recordChange(principal: Principal, op: ChangeOp, fact: Fact): void {
    this.store.appendChange({
      tenantId: principal.tenant,
      principal: principal.id,
      deviceId: this.deviceId,
      clock: fact.clock ?? 0,
      op,
      factId: fact.id,
      fact: op === 'upsert' ? fact : null,
      at: fact.updatedAt,
    })
  }

  /**
   * 写入链：脱敏 -> 注入拦截 -> 归并 -> 冲突顶替 -> 落库 -> 审计。
   */
  writeFact(principal: Principal, input: WriteFactInput): WriteResult {
    const scope = parseScope(input.scope)
    if (!scope) throw new BackendError('invalid', 'scope 必须是 scope_type:scope_id 形式')
    const classification = input.classification ?? 'internal'

    const decision = evaluate(this.policy, principal, 'write', {
      scope: scope.key,
      classification,
      // 写入者就是属主：owner 面（如 owner:self）在写入判定里要看得见属主
      owner: principal.id,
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
        owner: principal.id,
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
    const clock = this.nextClock(principal.tenant)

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
          // 提议制：pending 不顶替当前值，两条并存，等批准时再做顶替。
          // 否则一条还没批准的提议就能把 owner 的当前值挤掉。
          if (status !== 'pending') {
            this.store.supersede(current.id, now, id)
          }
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
            deviceId: this.deviceId,
            clock,
          })
          return {
            fact,
            op: status === 'pending' ? ('pending' as const) : ('supersede' as const),
            supersededId: status === 'pending' ? null : current.id,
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
        deviceId: this.deviceId,
        clock,
      })
      return { fact, op: status === 'pending' ? ('pending' as const) : ('add' as const) }
    })

    if (input.subject && input.predicate) {
      const conflicts = this.collectVisibleConflicts(principal, result.fact)
      if (conflicts.length) result.conflicts = conflicts
    }

    if (result.op !== 'noop') {
      this.recordChange(principal, 'upsert', result.fact)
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
        owner: other.owner,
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
    // 租户隔离：按 ID 取条目时带上租户，别的租户的条目根本取不到
    const fact = this.store.getFact(id, principal.tenant)
    if (!fact || fact.deletedAt) throw new BackendError('not_found', '记忆不存在')

    const action = patch.approve || patch.reject ? 'publish' : 'write'
    const decision = evaluate(this.policy, principal, action, {
      scope: fact.scope,
      classification: patch.classification ?? fact.classification,
      owner: fact.owner,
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
    const clock = this.nextClock(principal.tenant)

    const updated = this.store.transaction(() => {
      // 批准提议：这条要成为该 key 的当前值，先把同 key 的现有当前值封口。
      // 不封口会撞 one_current_fact 唯一索引，抛裸 SQLite 错误变成 500。
      if (patch.approve && fact.subject && fact.predicate) {
        const current = this.store.findCurrentFact(
          principal.tenant,
          fact.scopeType,
          fact.scopeId,
          fact.subject,
          fact.predicate,
        )
        if (current && current.id !== id) {
          this.store.supersede(current.id, now, id)
        }
      }
      return this.store.updateFact(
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
          clock,
          deviceId: this.deviceId,
        },
        nextEmbedding,
        principal.tenant,
      )
    })
    if (!updated) throw new BackendError('not_found', '记忆不存在')
    this.recordChange(principal, 'upsert', updated)
    this.audit({ principal, action, scope: fact.scope, decision, resultCount: 1 })
    return updated
  }

  /** 软删：owner 或 admin，写审计，不进任何召回 */
  softDelete(principal: Principal, id: string): Fact {
    const fact = this.store.getFact(id, principal.tenant)
    if (!fact || fact.deletedAt) throw new BackendError('not_found', '记忆不存在')
    const decision = evaluate(this.policy, principal, 'forget', {
      scope: fact.scope,
      classification: fact.classification,
      owner: fact.owner,
    })
    const isOwner = fact.owner === principal.id
    const isAdmin = principal.roles.includes('admin')
    if (decision.effect !== 'allow' || !(isOwner || isAdmin)) {
      this.audit({ principal, action: 'forget', scope: fact.scope, decision })
      throw new BackendError('forbidden', '只有条目 owner 或 admin 可以删除', { decision })
    }
    const deleted = this.store.softDelete(id, this.now(), principal.tenant)!
    this.recordChange(principal, 'delete', deleted)
    this.audit({ principal, action: 'forget', scope: fact.scope, decision, resultCount: 1 })
    return deleted
  }

  /**
   * 按 scope 退役：一次性软删这个作用域下的全部条目。
   *
   * 会话层的生命周期就是 scope 的生命周期：这场对话被删了，它的记忆整体退场。
   * 回收的单位是 scope（一次判定、一次审计、一次清理），
   * 而不是让每条记忆各自按时间过期——那会误伤「隔几天回来继续同一场对话」的人：
   * 会话还在、作用域键没变，记忆理应还在。
   */
  retireScope(principal: Principal, scopeKey: string): { scope: string; retired: number } {
    const scope = parseScope(scopeKey)
    if (!scope) throw new BackendError('invalid', 'scope 必须是 scope_type:scope_id 形式')
    const decision = evaluate(this.policy, principal, 'forget', { scope: scope.key })
    const isAdmin = principal.roles.includes('admin')
    if (decision.effect !== 'allow' || !isAdmin) {
      this.audit({ principal, action: 'forget', scope: scope.key, decision })
      throw new BackendError('forbidden', '只有 admin 可以退役整个作用域', { decision })
    }
    const facts = this.store.listFacts({
      tenantId: principal.tenant,
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      limit: 5000,
    })
    let retired = 0
    for (const fact of facts) {
      if (fact.deletedAt) continue
      const deleted = this.store.softDelete(fact.id, this.now(), principal.tenant)
      if (!deleted) continue
      this.recordChange(principal, 'delete', deleted)
      retired += 1
    }
    this.audit({ principal, action: 'forget', scope: scope.key, decision, resultCount: retired })
    return { scope: scope.key, retired }
  }

  /**
   * 签发凭据：给策略里声明过的某个主体一张令牌。
   *
   * 规矩：
   * - 只有 admin 能签（策略判定 + 代码判定双重把关）；
   * - 被授权人必须在 policy.yaml 的 principals 里声明过（角色从那里来）；
   * - 库里只存哈希，明文只在这里返回这一次；
   * - 每次签发/吊销都写审计。
   */
  issueCredential(
    principal: Principal,
    input: { principalId: string; tenant: string; label?: string },
  ): Credential & { token: string } {
    const decision = evaluate(this.policy, principal, 'issue_credential', { scope: 'credential:*' })
    if (decision.effect !== 'allow' || !principal.roles.includes('admin')) {
      this.audit({ principal, action: 'issue_credential', scope: 'credential:*', decision })
      throw new BackendError('forbidden', '只有 admin 可以签发凭据', { decision })
    }
    const target = this.policy.principals.find((p) => p.id === input.principalId)
    if (!target) {
      throw new BackendError('not_found', '被授权主体未在策略里声明：' + input.principalId)
    }
    const token = newToken()
    const cred: Credential = {
      id: randomUUID(),
      tokenHash: hashToken(token),
      principalId: target.id,
      tenant: input.tenant || target.tenant || 'default',
      label: input.label ?? '',
      issuedBy: principal.id,
      createdAt: this.now(),
      lastUsedAt: null,
      revokedAt: null,
    }
    this.store.insertCredential(cred)
    this.audit({
      principal,
      action: 'issue_credential',
      scope: 'credential:' + cred.id,
      decision,
      resultCount: 1,
    })
    return { ...cred, token }
  }

  /** 凭据台账（只给 admin 看元数据，明文谁也看不到） */
  listCredentials(principal: Principal): Credential[] {
    const decision = evaluate(this.policy, principal, 'list_credentials', { scope: 'credential:*' })
    if (decision.effect !== 'allow' || !principal.roles.includes('admin')) {
      this.audit({ principal, action: 'list_credentials', scope: 'credential:*', decision })
      throw new BackendError('forbidden', '只有 admin 可以查看凭据台账', { decision })
    }
    return this.store.listCredentials(principal.tenant)
  }

  /** 吊销凭据：立刻失效，不用等进程重启 */
  revokeCredential(principal: Principal, id: string): Credential {
    const decision = evaluate(this.policy, principal, 'revoke_credential', { scope: 'credential:*' })
    if (decision.effect !== 'allow' || !principal.roles.includes('admin')) {
      this.audit({ principal, action: 'revoke_credential', scope: 'credential:*', decision })
      throw new BackendError('forbidden', '只有 admin 可以吊销凭据', { decision })
    }
    const current = this.store.getCredential(id)
    if (!current || current.tenant !== principal.tenant) {
      throw new BackendError('not_found', '凭据不存在')
    }
    if (current.revokedAt) return current
    const revoked = this.store.revokeCredential(id, this.now())!
    this.audit({
      principal,
      action: 'revoke_credential',
      scope: 'credential:' + id,
      decision,
      resultCount: 1,
    })
    return revoked
  }

  /** 认证链用：按明文令牌查凭据；已吊销的不认，顺手记最近使用时间 */
  findCredentialByToken(token: string): { principalId: string; tenant: string } | null {
    const cred = this.store.findCredentialByHash(hashToken(token))
    if (!cred || cred.revokedAt) return null
    this.store.touchCredential(cred.tokenHash, this.now())
    return { principalId: cred.principalId, tenant: cred.tenant }
  }

  /** 策略里声明过的主体清单（派发界面用） */
  listPrincipals(principal: Principal): Array<{ id: string; kind: string; roles: string[] }> {
    const decision = evaluate(this.policy, principal, 'list_credentials', { scope: 'credential:*' })
    if (decision.effect !== 'allow' || !principal.roles.includes('admin')) {
      this.audit({ principal, action: 'list_credentials', scope: 'credential:*', decision })
      throw new BackendError('forbidden', '只有 admin 可以查看主体清单', { decision })
    }
    return this.policy.principals.map((p) => ({
      id: p.id,
      kind: p.kind ?? 'service',
      roles: p.roles ?? [],
    }))
  }

  /**
   * 管理台浏览：列出当前主体可见的条目。
   *
   * 权限口径与召回同源：作用域与密级都来自 buildRecallFilter('recall')，
   * SQL 的 WHERE 与召回用同一个 buildFilterWhere。
   * ⇒ 「能浏览」不会比「能召回」多看到一条。
   *
   * 待批条目（pending）单独一组：只有对该作用域有发布权（能批准）的主体才看得到，
   * 并且按 publish 动作逐条复核。
   */
  listFacts(
    principal: Principal,
    options: {
      scope?: string
      query?: string
      limit?: number
      offset?: number
      includePending?: boolean
      includeExpired?: boolean
    } = {},
  ): { facts: Fact[]; total: number; trace: DecisionTraceEntry[] } {
    const trace: DecisionTraceEntry[] = []
    const groups: Array<{ filter: RecallFilter; statuses: FactStatus[] }> = []

    const readable = buildRecallFilter(this.policy, principal, { query: '' }, 'recall')
    if (!readable.denyAll) {
      groups.push({ filter: readable.filter, statuses: ['active'] })
    }
    if (options.includePending) {
      const publishable = buildRecallFilter(this.policy, principal, { query: '' }, 'publish')
      if (!publishable.denyAll) {
        groups.push({ filter: publishable.filter, statuses: ['pending'] })
      }
    }

    // 请求指定作用域：与可读作用域取交集，空集即拒（与召回同一份 narrowToScope）
    const narrowed: typeof groups = []
    for (const group of groups) {
      if (!options.scope) {
        narrowed.push(group)
        continue
      }
      const scoped = narrowToScope(group.filter, options.scope)
      if (scoped) narrowed.push({ filter: scoped, statuses: group.statuses })
    }

    const terms = (options.query ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5)
    const listed = this.store.listVisible(narrowed, {
      limit: Math.max(1, Math.min(500, options.limit ?? 50)),
      offset: Math.max(0, options.offset ?? 0),
      terms,
      ...(options.includeExpired ? { includeExpired: true } : {}),
    })

    // 兜底再判一次：SQL 表达不了的 owner 面等规则，逐条精确复核
    const facts: Fact[] = []
    for (const fact of listed.facts) {
      const action = fact.status === 'pending' ? 'publish' : 'recall'
      const decision = evaluate(this.policy, principal, action, {
        scope: fact.scope,
        classification: fact.classification,
        owner: fact.owner,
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
      facts.push(fact)
    }

    this.audit({
      principal,
      action: 'browse',
      scope: options.scope ?? null,
      decision: { effect: 'allow', ruleId: null, reason: 'browse_visible_scope' },
      query: options.query ?? null,
      resultCount: facts.length,
    })
    return { facts, total: listed.total, trace }
  }

  /** 召回：过滤在 SQL 里完成，应用层只打分裁剪并打决策轨迹 */
  recall(principal: Principal, request: RecallRequest): RecallResult {
    const result = recall(this.store, this.policy, principal, request, {
      embedding: this.embedding,
      vectorModel: this.vectorModel,
      weights: this.weights,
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

  /** 历史视图：回答「当时是什么」，不返回被删除的条目 */
  history(
    principal: Principal,
    subject: string,
    predicate: string,
    asOf: number,
    sessionScope?: string | null,
  ): { entries: Fact[]; trace: DecisionTraceEntry[] } {
    const trace: DecisionTraceEntry[] = []
    // 用 history 动作推导可查作用域：只对 recall 开放、对 history 不开放的作用域也要能查
    const { filter } = buildRecallFilter(
      this.policy,
      principal,
      { query: subject, asOf, ...(sessionScope ? { sessionScope } : {}) },
      'history',
    )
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
          owner: fact.owner,
        }, sessionScope)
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
    const found = this.store.provenance(id, principal.tenant)
    if (!found) throw new BackendError('not_found', '记忆不存在')
    const decision = evaluate(this.policy, principal, 'recall', {
      scope: found.fact.scope,
      classification: found.fact.classification,
      owner: found.fact.owner,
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

  /**
   * 同步权限：只判定不写审计。
   * 每次同步都写一条 policy_check 审计会把真正的读写记录淹掉。
   */
  syncAllowed(principal: Principal): boolean {
    return evaluate(this.policy, principal, 'sync', {}).effect === 'allow'
  }

  /**
   * 收下一批变更（在线推送走这里）。
   *
   * 每条变更按它自己声明的写入者重新判定：
   *   - 跨租户的一律拒；
   *   - 推送方不能冒名代别人写入（record.principal 必须就是推送方）；
   *   - 写入者对该作用域没有写权限的拒。
   * 合并成功后记入服务端变更底账，别的设备才能拉到。
   */
  applyIncoming(pusher: Principal, records: ChangeRecord[]): MergeResult[] {
    const out: MergeResult[] = []
    for (const record of records) {
      if (record.tenantId !== pusher.tenant) {
        out.push({ outcome: 'skipped', factId: record.factId, reason: '跨租户变更被拒' })
        continue
      }
      if (record.principal !== pusher.id) {
        out.push({ outcome: 'skipped', factId: record.factId, reason: '推送方不能代他人写入' })
        continue
      }
      const scope = record.fact ? parseScope(record.fact.scope) : null
      if (!scope) {
        out.push({ outcome: 'skipped', factId: record.factId, reason: '变更缺少作用域' })
        continue
      }
      const decision = evaluate(this.policy, pusher, 'write', {
        scope: scope.key,
        classification: record.fact!.classification,
        owner: pusher.id,
      })
      if (decision.effect !== 'allow') {
        out.push({ outcome: 'skipped', factId: record.factId, reason: '没有写权限: ' + decision.reason })
        continue
      }
      const result = mergeRecord(this.store, record, { localDeviceId: this.deviceId })
      if (
        result.outcome === 'applied' ||
        result.outcome === 'conflict_resolved' ||
        result.outcome === 'deleted'
      ) {
        const fact = this.store.getFact(record.factId, record.tenantId)
        if (fact) {
          this.store.appendChange(
            {
              tenantId: record.tenantId,
              principal: record.principal,
              deviceId: record.deviceId,
              clock: record.clock,
              op: result.outcome === 'deleted' ? 'delete' : 'upsert',
              factId: record.factId,
              fact: result.outcome === 'deleted' ? null : fact,
              at: fact.updatedAt,
            },
            true,
          )
        }
      }
      out.push(result)
    }
    return out
  }

  /**
   * 拉取变更：只返回本主体有权召回的那部分。
   * 同步不能变成越权读取通道——别的作用域、别的密级的变更直接不返回。
   */
  pullChanges(
    principal: Principal,
    since: number,
    limit: number,
  ): { records: ChangeRecord[]; cursor: number } {
    const scanned = this.store.changesSince(principal.tenant, since, Math.max(1, limit) * 4)
    const out: ChangeRecord[] = []
    for (const record of scanned) {
      const scope = record.fact ? parseScope(record.fact.scope) : null
      if (!scope) continue
      const decision = evaluate(this.policy, principal, 'recall', {
        scope: scope.key,
        classification: record.fact!.classification,
        owner: record.fact!.owner,
      })
      if (decision.effect === 'allow') out.push(record)
    }
    const cursor = scanned.length ? (scanned[scanned.length - 1]!.seq ?? since) : since
    return { records: out, cursor }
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
