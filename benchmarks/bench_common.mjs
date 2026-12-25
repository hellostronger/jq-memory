/**
 * 基准评测公共件：数据装载、灌库、检索、指标。
 * 检索层评测（run_retrieval_bench.mjs）与端到端评测（run_e2e_bench.mjs）共用同一套口径。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import {
  MemoryBackend,
  MemoryStore,
  parsePolicy,
  DEFAULT_RECALL_WEIGHTS,
} from '../packages/core/dist/index.js'

export function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) {
    return process.argv[i + 1]
  }
  return fallback
}
export const hasFlag = (name) => process.argv.includes('--' + name)

export function parseWeights(spec) {
  if (!spec) return null
  const nums = spec.split(/[,;\s]+/).filter(Boolean).map(Number)
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error('权重格式：vector,lexical,decay,importance，例如 0.4,0.4,0.1,0.1')
  }
  return { vector: nums[0], lexical: nums[1], decay: nums[2], importance: nums[3] }
}

export const policy = parsePolicy(parseYaml(readFileSync('benchmarks/policy.bench.yaml', 'utf-8')))
export const principal = {
  id: 'service:bench',
  kind: 'service',
  roles: ['bench', 'reader', 'owner'],
  tenant: 't_bench',
}

/**
 * 候选缓存：把一次检索产出的候选与打分拆解落盘，
 * 之后换权重重排不必重跑检索（检索是唯一的大头，向量扫描 + FTS 扫描）。
 */
export function saveCandidates(file, collected, embModel) {
  const payload = {
    embModel: embModel ?? null,
    cases: collected.map((item) => ({
      id: item.case.id,
      type: item.case.type,
      targets: [...item.case.targets],
      candidates: item.candidates,
    })),
  }
  writeFileSync(file, JSON.stringify(payload))
}

export function loadCandidates(file) {
  if (!file || !existsSync(file)) return null
  const payload = JSON.parse(readFileSync(file, 'utf-8'))
  return {
    collected: payload.cases.map((c) => ({
      case: { id: c.id, type: c.type, targets: new Set(c.targets) },
      candidates: c.candidates,
      entries: [],
    })),
    written: 0,
    rejected: 0,
  }
}

export function loadEmbeddings(file) {
  if (!file) return null
  if (!existsSync(file)) {
    throw new Error('嵌入文件不存在：' + file + '（先跑 benchmarks/embed_seeds.py）')
  }
  const emb = JSON.parse(readFileSync(file, 'utf-8'))
  return { ...emb, model: 'bench-embed:' + emb.model }
}

function makeCase({ id, question, targets, seedItems, scope, type, itemVectors, queryVector, answer, groundTruth }) {
  return {
    id,
    question,
    targets: new Set(targets),
    seedItems,
    scope,
    type,
    itemVectors,
    queryVector,
    answer,
    groundTruth,
  }
}

export function loadLocomo(emb) {
  const manifest = JSON.parse(readFileSync('benchmarks/converted/locomo/manifest.json', 'utf-8'))
  const cases = []
  manifest.datasets.forEach((ds, gi) => {
    const seed = JSON.parse(readFileSync(ds.seed_file, 'utf-8'))
    const lines = readFileSync(ds.qa_file, 'utf-8').split('\n').filter(Boolean)
    const g = emb ? emb.groups[gi] : null
    lines.forEach((line, qi) => {
      const qa = JSON.parse(line)
      cases.push(
        makeCase({
          id: ds.sample_id + '/' + (qa.target_chunk_ids ?? []).join('|'),
          question: qa.question,
          targets: qa.target_chunk_ids ?? [],
          seedItems: seed.items,
          scope: qa.memory_scope ?? seed.scope,
          type: qa.question_type ?? qa.metadata?.category ?? 'unknown',
          itemVectors: g ? g.items.map((i) => i.vector) : null,
          queryVector: g ? g.queries[qi].vector : null,
          answer: qa.answer,
          groundTruth: qa.ground_truth ?? qa.answer,
        }),
      )
    })
  })
  return cases
}

export function loadLongmemeval(emb) {
  const lines = readFileSync('benchmarks/converted/longmemeval/longmemeval.jsonl', 'utf-8')
    .split('\n')
    .filter(Boolean)
  const cases = []
  lines.forEach((line, gi) => {
    const qa = JSON.parse(line)
    const g = emb ? emb.groups[gi] : null
    const seed = qa.memory_seed ?? {}
    const items = Array.isArray(seed) ? seed : (seed.items ?? [])
    cases.push(
      makeCase({
        id: qa.metadata?.question_id ?? qa.question_id ?? 'lme-' + gi,
        question: qa.question,
        targets: qa.target_chunk_ids ?? qa.metadata?.answer_session_ids ?? [],
        seedItems: items,
        scope: qa.memory_scope,
        type: qa.question_type ?? qa.metadata?.question_type ?? 'unknown',
        itemVectors: g ? g.items.map((i) => i.vector) : null,
        queryVector: g ? g.queries[0].vector : null,
        answer: qa.answer,
        groundTruth: qa.ground_truth ?? qa.answer,
      }),
    )
  })
  return cases
}

/**
 * 给 LongMemEval 的 oracle 版加合成干扰项。
 *
 * 为什么必须加：oracle 版 haystack 里**只有答案 session**，检索几乎不可能失败，
 * hit@1 恒等于 1，指标没有区分度。官方 S 版（每题 ~40 个 session）有 277MB，
 * 本地重算向量代价过高；这里改成从其它题的 session 里取干扰项，
 * 让答案 session 淹没在同量级的噪声里。
 * 注意：这是**合成干扰项**，不是官方 S haystack，报告时要写明。
 */
export function addDistractors(cases, emb, count) {
  if (!count || count <= 0) return cases
  const withVec = cases.filter((c) => c.itemVectors && c.itemVectors.length)
  if (!withVec.length) return cases
  const out = []
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]
    const items = [...c.seedItems]
    const vectors = c.itemVectors ? [...c.itemVectors] : null
    for (let d = 1; d <= count; d++) {
      const other = withVec[(i + d * 37) % withVec.length]
      if (!other || other === c) continue
      other.seedItems.forEach((item, idx) => {
        items.push({ ...item, scope: c.scope })
        if (vectors) vectors.push(other.itemVectors[idx])
      })
    }
    out.push({ ...c, seedItems: items, itemVectors: vectors })
  }
  return out
}

/**
 * 按 scope 分组，每组一个独立库：既保证题间隔离，也让检索面小到能跑得快。
 * 产出每个候选的打分拆解，之后换权重只需重排，不必重跑检索。
 */
export function collect(cases, emb, opts = {}) {
  const groups = new Map()
  for (const c of cases) {
    if (!groups.has(c.scope)) groups.set(c.scope, [])
    groups.get(c.scope).push(c)
  }
  let written = 0
  let rejected = 0
  const collected = []
  const errors = []

  for (const group of groups.values()) {
    const store = new MemoryStore(':memory:')
    const backend = new MemoryBackend({
      policy,
      store,
      proposalMode: false,
      ...(emb ? { embedding: null, vectorModel: emb.model } : {}),
      ...(opts.weights ? { weights: opts.weights } : {}),
    })
    const first = group[0]
    first.seedItems.forEach((item, idx) => {
      try {
        backend.writeFact(principal, {
          scope: item.scope ?? first.scope,
          content: item.content,
          kind: item.kind ?? 'episode',
          sourceEvent: item.source_event ?? null,
          sourceSession: item.source_session ?? null,
          classification: 'internal',
          ...(first.itemVectors ? { embedding: { model: emb.model, vector: first.itemVectors[idx] } } : {}),
        })
        written++
      } catch (err) {
        rejected++
        errors.push(String(err.message ?? err))
      }
    })
    for (const c of group) {
      const res = backend.recall(principal, {
        query: c.question,
        scope: c.scope,
        topK: opts.topK ?? 20,
        budgetTokens: opts.budgetTokens ?? 1_000_000,
        returnAllCandidates: true,
        ...(c.queryVector ? { queryVector: c.queryVector } : {}),
      })
      const all = res.all ?? res.entries
      collected.push({
        case: c,
        entries: res.entries,
        // 候选池（已按当前权重排好序）：多系统对照评测用它算 hit@k，
        // 保证 jq-memory 与外部框架用同一套名次口径。
        pool: all.map((e) => ({ key: e.sourceEvent ?? null, score: e.score })),
        candidates: all.map((e) => ({
          key: e.sourceEvent ?? null,
          v: e.scores?.vector ?? null,
          l: e.scores?.lexical ?? 0,
          d: e.scores?.decay ?? 0,
          i: e.scores?.importance ?? 0,
        })),
      })
    }
    store.close()
  }
  return { collected, written, rejected, errors }
}

/**
 * 用「名次计数」而不是排序来算指标：
 * 某个目标候选的名次 = 1 + 分数比它高的候选数。
 * 目标只有 1~2 条，所以每组权重只要 O(目标数 × 候选数)，比整段排序便宜一个量级。
 */
export function evaluate(collected, weights, ks) {
  // 全零权重会让所有候选同分，排序退化成写入顺序——那不是「最优」，是度量假象
  if (weights.vector + weights.lexical + weights.decay + weights.importance <= 0) {
    throw new Error('权重全为 0，无法评估')
  }
  const agg = {}
  for (const k of ks) agg[k] = { hit: 0, recall: 0, mrr: 0, n: 0 }
  const byType = new Map()

  for (const item of collected) {
    const { case: c, candidates } = item
    const n = candidates.length
    const scores = new Float64Array(n)
    for (let j = 0; j < n; j++) {
      const x = candidates[j]
      scores[j] =
        weights.vector * (x.v ?? 0) +
        weights.lexical * x.l +
        weights.decay * x.d +
        weights.importance * x.i
    }
    // 同一 key 可能对应多条（LongMemEval 一个 session 多轮共用 source_event），取最好的名次
    const bestRank = new Map()
    for (let j = 0; j < n; j++) {
      const key = candidates[j].key
      if (!key || !c.targets.has(key)) continue
      let better = 0
      for (let m = 0; m < n; m++) if (scores[m] > scores[j]) better++
      const rank = better + 1
      const prev = bestRank.get(key)
      if (prev === undefined || rank < prev) bestRank.set(key, rank)
    }
    const ranks = [...bestRank.values()]
    // 退化检测：所有候选同分说明这个权重对候选没有区分度，
    // 排序会退化成写入顺序，从而伪造出「满分」。这类权重必须排除。
    if (n > 1) {
      let lo = Infinity
      let hi = -Infinity
      for (let j = 0; j < n; j++) {
        if (scores[j] < lo) lo = scores[j]
        if (scores[j] > hi) hi = scores[j]
      }
      if (hi - lo <= 1e-12) {
        throw new Error('权重对候选无区分度（所有候选同分）')
      }
    }
    const total = c.targets.size || 1
    for (const k of ks) {
      const inTop = ranks.filter((r) => r <= k)
      const hit = inTop.length > 0
      const best = inTop.length ? Math.min(...inTop) : Infinity
      const bucket = agg[k]
      bucket.hit += hit ? 1 : 0
      bucket.recall += inTop.length / total
      bucket.mrr += Number.isFinite(best) ? 1 / best : 0
      bucket.n++
      if (!byType.has(c.type)) byType.set(c.type, { hit: 0, n: 0 })
      const t = byType.get(c.type)
      t.hit += hit ? 1 : 0
      t.n++
    }
  }
  return { agg, byType }
}

export function fmt(metrics, ks) {
  return ks
    .map((k) => {
      const b = metrics.agg[k]
      return (
        'k=' +
        String(k).padStart(2) +
        ' hit=' +
        (b.hit / b.n).toFixed(3) +
        ' recall=' +
        (b.recall / b.n).toFixed(3) +
        ' mrr=' +
        (b.mrr / b.n).toFixed(3)
      )
    })
    .join('  |  ')
}

export { DEFAULT_RECALL_WEIGHTS }