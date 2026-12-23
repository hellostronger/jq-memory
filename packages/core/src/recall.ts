import type {
  Classification,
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

export interface RecallRequest {
  query: string
  /** 客户端请求的作用域，只是请求，权限由服务端收敛 */
  scope?: string | null
  topK?: number
  asOf?: number | null
  /** token 预算 */
  budgetTokens?: number
  minConfidence?: number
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
  const filter: RecallFilter = {
    tenantId: principal.tenant,
    scopes,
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
  if (!rows.length) return out
  const ranks = rows.map((r) => (typeof r.rank === 'number' ? r.rank : 0))
  const min = Math.min(...ranks)
  const max = Math.max(...ranks)
  for (let i = 0; i < rows.length; i++) {
    const norm = max === min ? 0.5 : (max - ranks[i]!) / (max - min)
    out.set(rows[i]!.id, norm)
  }
  return out
}

/**
 * 读取链：构造查询 -> 混合召回 -> 重排打分 -> 预算裁剪 -> 渲染。
 * 过滤发生在 SQL 的 WHERE 里，应用层只做打分、裁剪与打决策轨迹。
 */
export function recall(
  store: MemoryStore,
  policy: Policy,
  principal: Principal,
  request: RecallRequest,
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
    const permitted = filter.scopes.some(
      (s) => s.scopeType === requested.scopeType && s.scopeId === requested.scopeId,
    )
    const wildcard = (filter.wildcardClassifications ?? []).length > 0
    if (!permitted && !wildcard) {
      trace.push({
        factId: null,
        scope: requested.key,
        effect: 'deny',
        ruleId: null,
        reason: 'scope_not_readable',
      })
      return { entries: [], trace, usedTokens: 0, budgetTokens, truncated: false, candidates: 0 }
    }
    if (!wildcard) {
      filter.scopes = filter.scopes.filter(
        (s) => s.scopeType === requested.scopeType && s.scopeId === requested.scopeId,
      )
    }
  }

  const terms = buildSearchTerms(request.query)
  const rows = store.search(filter, {
    ftsQuery: terms.ftsQuery,
    likeTerms: terms.likeTerms,
    topK,
    candidateFactor: 4,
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
  const now = Date.now()
  const scored = rows
    .map((row) => {
      const fact = rowToFact(row)
      const bm25 = norm.get(fact.id) ?? 0.5
      const decay = timeDecay(fact.createdAt, now)
      const score = 0.6 * bm25 + 0.25 * decay + 0.15 * (fact.importance ?? 0.5)
      return { fact, score }
    })
    .sort((a, b) => b.score - a.score)

  const entries: RecallEntry[] = []
  let usedTokens = 0
  let truncated = false

  for (const { fact, score } of scored) {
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
    }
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
