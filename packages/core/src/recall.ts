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
import type { Store, StoredRow } from './store.js'
import { rowToFact } from './store.js'
import type { EmbeddingProvider } from './embedding.js'

export interface RecallRequest {
  query: string
  /** 客户端请求的作用域，只是请求，权限由服务端收敛 */
  scope?: string | null
  /**
   * 调用方声明的会话作用域键（如 session:session-abc）。
   * 给了它，会话层记忆只在本场会话内可见；不给就是旧行为（同一主体的所有会话互相可见）。
   * 这是收窄不是放宽：不声明不会让谁多看到东西。
   */
  sessionScope?: string | null
  topK?: number
  asOf?: number | null
  /** token 预算 */
  budgetTokens?: number
  minConfidence?: number
  /** 调用方预先算好的查询向量（服务端异步嵌入模型用） */
  queryVector?: number[] | null
  /**
   * 调参/诊断用：把全部候选条目也带回来（不受 topK 与预算裁剪）。
   * 每条都带 scores 拆解，离线可以换任意权重重排，不用重跑检索。
   */
  returnAllCandidates?: boolean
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

/**
 * 召回权重：决定向量、词面、时间衰减、重要度各占多少分。
 * 默认值固定（见 DEFAULT_RECALL_WEIGHTS），可由部署方覆盖；用 benchmark 调过再上线。
 */
export interface RecallWeights {
  /** 向量相似度 */
  vector: number
  /** 词面命中（FTS5 / BM25 排名归一） */
  lexical: number
  /** 时间衰减 */
  decay: number
  /** 重要度 */
  importance: number
}

/** 默认权重（有向量时）：0.5 / 0.25 / 0.15 / 0.10 */
export const DEFAULT_RECALL_WEIGHTS: RecallWeights = {
  vector: 0.5,
  lexical: 0.25,
  decay: 0.15,
  importance: 0.1,
}

/** 无向量时的默认权重：词面 0.6 / 衰减 0.25 / 重要度 0.15 */
export const DEFAULT_RECALL_WEIGHTS_NO_VECTOR: RecallWeights = {
  vector: 0,
  lexical: 0.6,
  decay: 0.25,
  importance: 0.15,
}

/**
 * 命名权重预设。权重不是通用的——它依赖嵌入模型：
 * 哈希嵌入（无语义）下把向量权重拉高会让召回变差，真语义嵌入下才拉高。
 * 所以预设按「嵌入形态」给，不给一套放之四海皆准的数。
 */
export const RECALL_WEIGHT_PRESETS: Record<string, RecallWeights> = {
  /** 历史默认：本地哈希嵌入下的取值 */
  default: DEFAULT_RECALL_WEIGHTS,
  /** 纯词面：关掉向量那一路 */
  lexical: { vector: 0, lexical: 0.7, decay: 0.2, importance: 0.1 },
  /**
   * 真语义嵌入下实测调出来的配重（bge-small-en-v1.5）。
   * 在 LoCoMo / LongMemEval 上，向量占比从默认的 2:1 提到约 5:1，
   * hit@1 与 mrr 都有可观提升；decay 与 importance 保留小权重，
   * 让它们在「条目跨月、importance 由写入侧给出」的真实场景里仍然起作用。
   * 实测见 docs/recall-weights.md。
   */
  semantic: { vector: 0.8, lexical: 0.15, decay: 0.1, importance: 0.05 },
}

/**
 * 校验权重：非负、有限、不能全 0。
 * 非法权重直接抛错，不静默降级——权重算错会让召回整体失真，比启动失败更难查。
 */
export function normalizeRecallWeights(input: Partial<RecallWeights> | null | undefined): RecallWeights | null {
  if (input === null || input === undefined) return null
  const out: RecallWeights = { ...DEFAULT_RECALL_WEIGHTS, ...input }
  for (const key of ['vector', 'lexical', 'decay', 'importance'] as const) {
    const value = out[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('召回权重非法: ' + key + '=' + String(value))
    }
  }
  if (out.vector + out.lexical + out.decay + out.importance <= 0) {
    throw new Error('召回权重不能全为 0')
  }
  return out
}

/** 把 "0.5,0.25,0.15,0.1" 这样的配置串解析成权重 */
export function parseRecallWeights(spec: string | null | undefined): RecallWeights | null {
  if (!spec) return null
  const preset = RECALL_WEIGHT_PRESETS[spec.trim().toLowerCase()]
  if (preset) return { ...preset }
  const parts = spec.split(/[,;\s]+/).filter(Boolean)
  if (parts.length !== 4) {
    throw new Error('召回权重需要 4 个数字（vector,lexical,decay,importance），收到: ' + spec)
  }
  const nums = parts.map((p) => Number(p))
  for (const n of nums) {
    if (!Number.isFinite(n)) throw new Error('召回权重解析失败: ' + spec)
  }
  return normalizeRecallWeights({
    vector: nums[0]!,
    lexical: nums[1]!,
    decay: nums[2]!,
    importance: nums[3]!,
  })!
}

export interface RecallRuntime {
  /** 同步嵌入器；提供时用于查询向量与历史条目惰性补算 */
  embedding?: EmbeddingProvider | null
  /** 无同步嵌入器（如异步远程模型）时，声明查询向量对应的模型 id */
  vectorModel?: string
  /** 召回权重；不给时按有无向量取默认 */
  weights?: RecallWeights | null
}

export interface RecallResult {
  entries: RecallEntry[]
  trace: DecisionTraceEntry[]
  usedTokens: number
  budgetTokens: number
  truncated: boolean
  /** 命中候选总数（含被裁掉的） */
  candidates: number
  /** returnAllCandidates=true 时返回：全部候选条目（已按当前权重排序） */
  all?: RecallEntry[]
}

// 召回默认档位。8/1200 是拍脑袋定的，2026-12 用 LoCoMo / LongMemEval 实测调过：
// 证据进块率随块大小单调上升，块太小 reader 只能拒答，端到端分数被拖垮
// （LoCoMo F1：8/1200 → 0.5333，16/2500 → 0.5868，24/4000 → 0.6106）。
// 详见 docs/recall-weights.md §7.6。
export const DEFAULT_TOP_K = 16
export const DEFAULT_BUDGET_TOKENS = 2500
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
  /** 动作名：召回用 recall，历史视图用 history，作用域按动作分别推导 */
  action: string = 'recall',
): { filter: RecallFilter; denyAll: boolean } {
  const perms = computeScopePermissions(policy, principal, action, request.sessionScope)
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

/**
 * 把可读范围收敛到指定作用域：客户端请求的作用域只是请求，
 * 与可读作用域取交集，空集即拒。
 *
 * 管理台的浏览端点与召回共用这一份口径 ——
 * 「能浏览」不会比「能召回」多看到一条。
 */
export function narrowToScope(filter: RecallFilter, scopeKey: string): RecallFilter | null {
  const requested = parseScope(scopeKey)
  if (!requested) return null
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
  if ((filter.deniedPrefixes ?? []).some((p) => requested.key.startsWith(p))) allowedClasses.clear()
  if (
    (filter.deniedScopes ?? []).some(
      (s) => s.scopeType === requested.scopeType && s.scopeId === requested.scopeId,
    )
  ) {
    allowedClasses.clear()
  }
  if (!allowedClasses.size) return null
  return {
    ...filter,
    scopes: [
      {
        scopeType: requested.scopeType,
        scopeId: requested.scopeId,
        classifications: [...allowedClasses],
      },
    ],
    wildcardClassifications: undefined,
    scopePrefixes: undefined,
    deniedScopes: [],
    deniedPrefixes: undefined,
  }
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
  store: Store,
  policy: Policy,
  principal: Principal,
  fact: Fact,
  sessionScope?: string | null,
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
      owner: other.owner,
    }, sessionScope)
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
  store: Store,
  policy: Policy,
  principal: Principal,
  request: RecallRequest,
  runtime: RecallRuntime = {},
): RecallResult {
  const topK = Math.max(1, Math.min(64, request.topK ?? DEFAULT_TOP_K))
  const budgetTokens = request.budgetTokens ?? DEFAULT_BUDGET_TOKENS
  const trace: DecisionTraceEntry[] = []

  const built = buildRecallFilter(policy, principal, request)
  let { filter } = built
  const { denyAll } = built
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
    // 客户端指定的作用域只是请求：与可读权限取交集，空集即拒。
    // 收敛逻辑与管理台浏览共用 narrowToScope —— 两处口径不许漂移。
    const narrowed = narrowToScope(filter, requested.key)
    if (!narrowed) {
      trace.push({
        factId: null,
        scope: requested.key,
        effect: 'deny',
        ruleId: null,
        reason: 'scope_not_readable',
      })
      return { entries: [], trace, usedTokens: 0, budgetTokens, truncated: false, candidates: 0 }
    }
    filter = narrowed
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
  const weights = runtime.weights ?? (useVector ? DEFAULT_RECALL_WEIGHTS : DEFAULT_RECALL_WEIGHTS_NO_VECTOR)
  const now = Date.now()
  const scored = rows
    .map((row) => {
      const fact = rowToFact(row)
      const lexical = hasLexical ? (norm.get(fact.id) ?? 0) : 0.5
      const vector = typeof row.vec_sim === 'number' ? row.vec_sim : null
      const decay = timeDecay(fact.createdAt, now)
      const importance = fact.importance ?? 0.5
      // 权重可被部署方覆盖；没覆盖时保持历史默认（有向量 0.5/0.25/0.15/0.10，无向量 0.6/0.25/0.15）
      const score =
        weights.vector * (vector ?? 0) +
        weights.lexical * lexical +
        weights.decay * decay +
        weights.importance * importance
      return {
        fact,
        score,
        scores: { vector: useVector ? vector : null, lexical, decay, importance },
      }
    })
    .sort((a, b) => b.score - a.score)

  const entries: RecallEntry[] = []
  const allEntries: RecallEntry[] = []
  const collectAll = request.returnAllCandidates === true
  let usedTokens = 0
  let truncated = false

  for (const { fact, score, scores } of scored) {
    if (entries.length >= topK && !collectAll) {
      truncated = true
      break
    }
    // 兜底再判一次：SQL 放行的，逐条复核，命中 deny 规则就剔除
    const decision = evaluate(policy, principal, 'recall', {
      scope: fact.scope,
      classification: fact.classification,
      owner: fact.owner,
    }, request.sessionScope)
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
    const conflicts = collectConflicts(store, policy, principal, fact, request.sessionScope)
    if (conflicts.length) entry.conflicts = conflicts
    if (collectAll) allEntries.push(entry)
    if (entries.length >= topK) continue
    const cost = estimateTokens(fact.content) + 16
    if (usedTokens + cost > budgetTokens && entries.length > 0) {
      truncated = true
      // 预算只裁「返回给调用方的条目」。候选集必须完整：
      // 否则「权重只影响排序、不影响候选集」这条前提就不成立——
      // 换一个 token 预算就换了一个候选池，离线换权重重排也就不可信了。
      if (collectAll) continue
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
    ...(collectAll ? { all: allEntries } : {}),
  }
}
