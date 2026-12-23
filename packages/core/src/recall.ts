import type {
  Classification,
  ConflictRef,
  DecisionTraceEntry,
  Fact,
  Policy,
  Principal,
  RecallFilter,
} from './types.js'
import { computeScopePermissions, evaluate } from './policy.js'
import { parseScope } from './scope.js'
import { estimateTokens } from './render.js'
import type { MemoryStore, StoredRow } from './store.js'
import { rowToFact } from './store.js'
import type { EmbeddingProvider } from './embedding.js'

export interface RecallRequest {
  query: string
  /** 客户端请求的作用域，只是请求，权限由服务端收敛 */
  scope?: string | null
  topK?: number
  asOf?: number | null
  /** token 预算 */
  budgetTokens?: number
  minConfidence?: number
  /** 调用方预先算好的查询向量（服务端异步嵌入模型用） */
  queryVector?: number[] | null
}

export interface RecallEntry {
  id: string
  content: string
  scope: string
  classification: Classification
  confidence: number
  importance: number
  owner: string
  sourceEvent: string | null
  sourceSession: string | null
  createdAt: number
  score: number
  /** 放行这条的规则 */
  ruleId: string | null
  /** 打分拆解，便于调参与 benchmark */
  scores?: {
    vector: number | null
    lexical: number
    decay: number
    importance: number
  }
  /** 同 subject + predicate 但取值不同的其它可见条目（分歧并列展示，不自动裁决） */
  conflicts?: ConflictRef[]
}

export interface RecallRuntime {
  /** 同步嵌入器；提供时用于查询向量与历史条目惰性补算 */
  embedding?: EmbeddingProvider | null
  /** 无同步嵌入器（如异步远程模型）时，声明查询向量对应的模型 id */
  vectorModel?: string
}

export interface RecallResult {
  entries: RecallEntry[]
  trace: DecisionTraceEntry[]
  usedTokens: number
  budgetTokens: number
  truncated: boolean
  /** 命中候选总数（含被裁掉的） */
  candidates: number
}

export const DEFAULT_TOP_K = 8
export const DEFAULT_BUDGET_TOKENS = 1200
export const HALF_LIFE_DAYS = 30

/** 把查询拆成 FTS5 可用的词面与 LIKE 兜底词 */
export function buildSearchTerms(query: string): { ftsQuery: string | null; likeTerms: string[] } {
  const text = (query ?? '').trim()
  if (!text) return { ftsQuery: null, likeTerms: [] }
  const ascii = text.match(/[A-Za-z0-9_]{2,}/g) ?? []
  const cjk = text.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  const likeTerms = cjk.slice(0, 5)
  if (ascii.length) {
    const ftsQuery = ascii.slice(0, 12).map((t) => '"' + t + '"').join(' OR ')
    return { ftsQuery, likeTerms }
  }
  return { ftsQuery: null, likeTerms }
}

/** 由策略推导召回过滤条件（服务端生成的作用域谓词） */
export function buildRecallFilter(
  policy: Policy,
  principal: Principal,
  request: RecallRequest,
): { filter: RecallFilter; denyAll: boolean } {
  const perms = computeScopePermissions(policy, principal, 'recall')
  const scopes = [...perms.scopes.entries()].map(([key, classes]) => {
    const parsed = parseScope(key)
    return {
      scopeType: parsed?.scopeType ?? ('project' as const),
      scopeId: parsed?.scopeId ?? key,
      classifications: [...classes],
    }
  })
  const deniedScopes = [...perms.deniedScopes].map((key) => {
    const parsed = parseScope(key)
    return {
      scopeType: parsed?.scopeType ?? ('project' as const),
      scopeId: parsed?.scopeId ?? key,
    }
  })
  const scopePrefixes = [...perms.scopePrefixes.entries()].map(([prefix, classes]) => ({
    prefix,
    classifications: [...classes],
  }))
  const filter: RecallFilter = {
    tenantId: principal.tenant,
    scopes,
    ...(scopePrefixes.length ? { scopePrefixes } : {}),
    ...(perms.deniedPrefixes.size ? { deniedPrefixes: [...perms.deniedPrefixes] } : {}),
    deniedScopes,
    deniedClassifications: [...perms.deniedClassifications],
    ...(perms.wildcard ? { wildcardClassifications: [...perms.wildcard] } : {}),
    ...(request.asOf != null ? { validAt: request.asOf } : {}),
    ...(request.minConfidence != null ? { minConfidence: request.minConfidence } : {}),
  }
  return { filter, denyAll: perms.denyAll }
}

/** 时间衰减：半衰期 30 天 */
export function timeDecay(createdAt: number, now: number = Date.now()): number {
  const ageDays = Math.max(0, (now - createdAt) / 86_400_000)
  return Math.pow(0.5, ageDays / HALF_LIFE_DAYS)
}

function normalizeRanks(rows: StoredRow[]): Map<string, number> {
  const out = new Map<string, number>()
  const ranked = rows.filter((r) => typeof r.rank === 'number')
  if (!ranked.length) return out
  const ranks = ranked.map((r) => r.rank as number)
  const min = Math.min(...ranks)
  const max = Math.max(...ranks)
  for (const row of ranked) {
    const rank = row.rank as number
    const norm = max === min ? 0.5 : (max - rank) / (max - min)
    out.set(row.id, norm)
  }
  return out
}

/** 找出同 subject + predicate 但取值不同的其它可见条目；不可见的绝不泄漏 */
export function collectConflicts(
  store: MemoryStore,
  policy: Policy,
  principal: Principal,
  fact: Fact,
): ConflictRef[] {
  if (!fact.subject || !fact.predicate) return []
  const others = store.listActiveBySubjectPredicate(principal.tenant, fact.subject, fact.predicate)
  const conflicts: ConflictRef[] = []
  const selfValue = fact.object ?? fact.content
  for (const other of others) {
    if (other.id === fact.id) continue
    const decision = evaluate(policy, principal, 'recall', {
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

/**
 * 读取链：构造查询 -> 混合召回（词面 + 向量）-> 重排打分 -> 预算裁剪 -> 冲突标注 -> 渲染。
 * 过滤发生在 SQL 的 WHERE 里，应用层只做打分、裁剪与打决策轨迹。
 */
export function recall(
  store: MemoryStore,
  policy: Policy,
  principal: Principal,
  request: RecallRequest,
  runtime: RecallRuntime = {},
): RecallResult {
  const topK = Math.max(1, Math.min(64, request.topK ?? DEFAULT_TOP_K))
  const budgetTokens = request.budgetTokens ?? DEFAULT_BUDGET_TOKENS
  const trace: DecisionTraceEntry[] = []

  const { filter, denyAll } = buildRecallFilter(policy, principal, request)
  if (denyAll) {
    return { entries: [], trace, usedTokens: 0, budgetTokens, truncated: false, candidates: 0 }
  }

  // 客户端指定的作用域只是请求：与可读作用域取交集，空集即拒绝
  const requested = request.scope ? parseScope(request.scope) : null
  if (request.scope && !requested) {
    trace.push({
      factId: null,
      scope: request.scope,
      effect: 'deny',
      ruleId: null,
      reason: 'invalid_scope',
    })
    return { entries: [], trace, usedTokens: 0, budgetTokens, truncated: false, candidates: 0 }
  }
  if (requested) {
    // 客户端指定的作用域只是请求：取该作用域与可读权限的交集（显式 scope / 前缀通配 / 全局通配）
    const allowedClasses = new Set<Classification>()
    for (const s of filter.scopes) {
      if (s.scopeType === requested.scopeType && s.scopeId === requested.scopeId) {
        for (const c of s.classifications) allowedClasses.add(c)
      }
    }
    for (const p of filter.scopePrefixes ?? []) {
      if (requested.key.startsWith(p.prefix)) {
        for (const c of p.classifications) allowedClasses.add(c)
      }
    }
    for (const c of filter.wildcardClassifications ?? []) allowedClasses.add(c)
    for (const c of filter.deniedClassifications ?? []) allowedClasses.delete(c)
    if ((filter.deniedPrefixes ?? []).some((p) => requested.key.startsWith(p))) {
      allowedClasses.clear()
    }
    if (
      (filter.deniedScopes ?? []).some(
        (s) => s.scopeType === requested.scopeType && s.scopeId === requested.scopeId,
      )
    ) {
      allowedClasses.clear()
    }
    if (!allowedClasses.size) {
      trace.push({
        factId: null,
        scope: requested.key,
        effect: 'deny',
        ruleId: null,
        reason: 'scope_not_readable',
      })
      return { entries: [], trace, usedTokens: 0, budgetTokens, truncated: false, candidates: 0 }
    }
    // 请求了具体作用域就收敛到该作用域，不再被通配规则放大到全库
    filter.scopes = [
      {
        scopeType: requested.scopeType,
        scopeId: requested.scopeId,
        classifications: [...allowedClasses],
      },
    ]
    filter.wildcardClassifications = undefined
    filter.scopePrefixes = undefined
    filter.deniedScopes = []
    filter.deniedPrefixes = undefined
  }

  const terms = buildSearchTerms(request.query)
  const embedding = runtime.embedding ?? null
  const queryVector =
    request.queryVector ??
    (embedding && request.query.trim() ? embedding.embed(request.query) : null)
  const vectorModel = embedding?.id ?? runtime.vectorModel

  const rows = store.search(filter, {
    ftsQuery: terms.ftsQuery,
    likeTerms: terms.likeTerms,
    topK,
    candidateFactor: 4,
    ...(queryVector && queryVector.length
      ? {
          queryVector,
          ...(vectorModel ? { vectorModel } : {}),
          ...(embedding ? { embed: (text: string) => embedding.embed(text) } : {}),
        }
      : {}),
  })

  // 被裁掉的候选：按密级统计，并指出是哪条规则裁的
  const cuts = store.countByClassification(principal.tenant, {
    ftsQuery: terms.ftsQuery,
    likeTerms: terms.likeTerms,
    ...(request.asOf != null ? { validAt: request.asOf } : {}),
  })
  const allowedClasses = new Set<string>()
  for (const scope of filter.scopes) for (const c of scope.classifications) allowedClasses.add(c)
  for (const c of filter.wildcardClassifications ?? []) allowedClasses.add(c)
  for (const cut of cuts) {
    if (allowedClasses.has(cut.classification)) continue
    const decision = evaluate(policy, principal, 'recall', {
      scope: null,
      classification: cut.classification,
    })
    trace.push({
      factId: null,
      classification: cut.classification,
      effect: 'deny',
      ruleId: decision.ruleId,
      reason: decision.reason + ':' + cut.count,
    })
  }

  const norm = normalizeRanks(rows)
  const hasLexical = rows.some((r) => typeof r.rank === 'number')
  const useVector = Boolean(queryVector && queryVector.length) && rows.some((r) => typeof r.vec_sim === 'number')
  const now = Date.now()
  const scored = rows
    .map((row) => {
      const fact = rowToFact(row)
      const lexical = hasLexical ? (norm.get(fact.id) ?? 0) : 0.5
      const vector = typeof row.vec_sim === 'number' ? row.vec_sim : null
      const decay = timeDecay(fact.createdAt, now)
      const importance = fact.importance ?? 0.5
      // 有向量时按设计权重 0.5/0.25/0.15/0.10；无向量时退化为 0.6/0.25/0.15
      const score = useVector
        ? 0.5 * (vector ?? 0) + 0.25 * lexical + 0.15 * decay + 0.1 * importance
        : 0.6 * lexical + 0.25 * decay + 0.15 * importance
      return {
        fact,
        score,
        scores: { vector: useVector ? vector : null, lexical, decay, importance },
      }
    })
    .sort((a, b) => b.score - a.score)

  const entries: RecallEntry[] = []
  let usedTokens = 0
  let truncated = false

  for (const { fact, score, scores } of scored) {
    if (entries.length >= topK) {
      truncated = true
      break
    }
    // 兜底再判一次：SQL 放行的，逐条复核，命中 deny 规则就剔除
    const decision = evaluate(policy, principal, 'recall', {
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
    const entry: RecallEntry = {
      id: fact.id,
      content: fact.content,
      scope: fact.scope,
      classification: fact.classification,
      confidence: fact.confidence,
      importance: fact.importance,
      owner: fact.owner,
      sourceEvent: fact.sourceEvent ?? null,
      sourceSession: fact.sourceSession ?? null,
      createdAt: fact.createdAt,
      score: Number(score.toFixed(4)),
      ruleId: decision.ruleId,
      scores: {
        vector: scores.vector === null ? null : Number(scores.vector.toFixed(4)),
        lexical: Number(scores.lexical.toFixed(4)),
        decay: Number(scores.decay.toFixed(4)),
        importance: Number(scores.importance.toFixed(4)),
      },
    }
    const conflicts = collectConflicts(store, policy, principal, fact)
    if (conflicts.length) entry.conflicts = conflicts
    const cost = estimateTokens(fact.content) + 16
    if (usedTokens + cost > budgetTokens && entries.length > 0) {
      truncated = true
      break
    }
    entries.push(entry)
    usedTokens += cost
    trace.push({
      factId: fact.id,
      scope: fact.scope,
      classification: fact.classification,
      effect: 'allow',
      ruleId: decision.ruleId,
      reason: decision.reason,
    })
  }

  return {
    entries,
    trace,
    usedTokens,
    budgetTokens,
    truncated,
    candidates: rows.length,
  }
}
