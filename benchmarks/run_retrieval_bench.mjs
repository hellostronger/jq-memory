#!/usr/bin/env node
/**
 * 检索层评测 harness：直接调核心层，不经过 HTTP、不需要任何 LLM。
 * 目的：把「召回权重」从拍脑袋的常数变成可测量的东西。
 *
 *   node benchmarks/run_retrieval_bench.mjs --dataset locomo
 *   node benchmarks/run_retrieval_bench.mjs --dataset locomo --grid
 *   node benchmarks/run_retrieval_bench.mjs --dataset locomo --weights 0.35,0.45,0.1,0.1
 *   node benchmarks/run_retrieval_bench.mjs --dataset locomo --embeddings benchmarks/embedded/locomo.json --grid
 *
 * 指标（只看检索层，不涉及生成）：
 *   hit_rate@k  至少一条证据进入 top-k 的题目占比
 *   recall@k    命中的证据条数 / 证据总条数（逐题平均）
 *   mrr@k       首个命中证据的倒数排名（逐题平均）
 *
 * 口径：LoCoMo 的证据是 dia_id（source_event），LongMemEval 的证据是 session_id；
 *      每题/每段对话用独立 scope 隔离；候选集由检索决定、与权重无关，
 *      所以同一批候选可以离线换任意权重重排，不必重跑检索。
 */
import {
  arg,
  hasFlag,
  parseWeights,
  loadEmbeddings,
  loadLocomo,
  loadLongmemeval,
  addDistractors,
  collect,
  evaluate,
  fmt,
  saveCandidates,
  loadCandidates,
  DEFAULT_RECALL_WEIGHTS,
} from './bench_common.mjs'

const DATASET = arg('dataset', 'all')
const TOPK = Number(arg('topk', '20'))
const LIMIT = Number(arg('limit', '0')) // 0 = 不限
const STRIDE = Math.max(1, Number(arg('stride', '1'))) // 分层抽样：与端到端 harness 对齐
const KS = [1, 5, 10, 20].filter((k) => k <= TOPK)
const WEIGHT_SPEC = arg('weights', null)
const EMB = loadEmbeddings(arg('embeddings', null))

/** 粗 -> 细两阶段搜索：先在子样本上粗搜，再在全集上精搜 */
function gridSearch(collected) {
  const coarse = {
    vectors: [0, 0.3, 0.6, 1],
    lexicals: [0.3, 0.6, 1],
    decays: [0, 0.15],
    importances: [0, 0.1],
  }
  const subset =
    collected.length > 400 ? collected.filter((_, i) => i % Math.ceil(collected.length / 400) === 0) : collected
  const run = (space, data) => {
    const results = []
    for (const v of space.vectors) {
      for (const l of space.lexicals) {
        for (const d of space.decays) {
          for (const i of space.importances) {
            const w = { vector: v, lexical: l, decay: d, importance: i }
            if (w.vector + w.lexical + w.decay + w.importance <= 0) continue
            let m
            try {
              m = evaluate(data, w, KS)
            } catch {
              continue // 退化权重：对候选无区分度，不能当最优
            }
            const kb = KS[KS.length - 1]
            results.push({ w, hit: m.agg[kb].hit / m.agg[kb].n, m })
          }
        }
      }
    }
    results.sort((a, b) => b.hit - a.hit)
    return results
  }
  const coarseResults = run(coarse, subset)
  const coarseBest = coarseResults[0].w
  const step = 0.15
  const near = (x) => [...new Set([Math.max(0, x - step), x, x + step].map((v) => Number(v.toFixed(2))))]
  // 细化时要覆盖「比例轴」：只围绕最优点做 ±0.15 的方框，会漏掉 vector/lexical 比例本身的差别
  const wide = [0, 0.15, 0.3, 0.45, 0.75, 1, 1.5, 2]
  const fine = {
    vectors: [...new Set([...near(coarseBest.vector), ...wide])],
    lexicals: [...new Set([...near(coarseBest.lexical), ...wide])],
    decays: near(coarseBest.decay),
    importances: near(coarseBest.importance),
  }
  const fineResults = run(fine, collected)
  return { coarseBest, fine: fineResults.slice(0, 10), fineAll: fineResults }
}

function main() {
  const t0 = Date.now()
  const datasets = []
  if (DATASET === 'all' || DATASET === 'locomo') datasets.push(['locomo', loadLocomo(EMB)])
  if (DATASET === 'all' || DATASET === 'longmemeval') {
    const lme = loadLongmemeval(EMB)
    const distractors = Number(arg('distractors', '0'))
    datasets.push([
      'longmemeval' + (distractors ? '(+干扰项×' + distractors + ')' : ''),
      addDistractors(lme, EMB, distractors),
    ])
  }

  console.log('嵌入：' + (EMB ? EMB.model : '本地哈希（无语义）') + '   权重默认：' + JSON.stringify(DEFAULT_RECALL_WEIGHTS))

  for (const [name, allCases] of datasets) {
    const sampled = STRIDE > 1 ? allCases.filter((_, i) => i % STRIDE === 0) : allCases
    const cases = LIMIT > 0 ? sampled.slice(0, LIMIT) : sampled
    const cacheFile = arg('cache', null)
    const cached = cacheFile ? loadCandidates(cacheFile) : null
    const { collected, written, rejected } =
      cached ?? collect(cases, EMB, { topK: TOPK })
    if (!cached && cacheFile) {
      saveCandidates(cacheFile, collected, EMB ? EMB.model : null)
      console.log('候选已缓存到 ' + cacheFile)
    }
    console.log('\n=== ' + name + ' ===')
    console.log(
      '题目 ' + cases.length + '  写入条目 ' + written + '  拒写 ' + rejected +
        '  平均候选 ' +
        Math.round(collected.reduce((s, x) => s + x.candidates.length, 0) / Math.max(1, collected.length)),
    )

    const defaultMetrics = evaluate(collected, DEFAULT_RECALL_WEIGHTS, KS)
    console.log('默认权重 ' + JSON.stringify(DEFAULT_RECALL_WEIGHTS) + '\n  ' + fmt(defaultMetrics, KS))

    if (WEIGHT_SPEC) {
      const w = parseWeights(WEIGHT_SPEC)
      const m = evaluate(collected, w, KS)
      console.log('指定权重 ' + JSON.stringify(w) + '\n  ' + fmt(m, KS))
      for (const [type, t] of [...defaultMetrics.byType].sort((a, b) => b[1].n - a[1].n)) {
        console.log(
          '    ' + type.padEnd(22) +
            ' hit@' + KS[KS.length - 1] + ' 默认=' + (defaultMetrics.byType.get(type).hit / t.n).toFixed(3) +
            ' 指定=' + (m.byType.get(type).hit / t.n).toFixed(3) + ' (n=' + t.n + ')',
        )
      }
    }

    if (hasFlag('grid')) {
      console.time('grid search')
      const g = gridSearch(collected)
      console.timeEnd('grid search')
      const kb = KS[KS.length - 1]
      const baseHit = defaultMetrics.agg[kb].hit / defaultMetrics.agg[kb].n
      console.log('\n粗搜最优（子样本）：' + JSON.stringify(g.coarseBest))
      console.log('精搜 top10（按 hit@' + kb + ' 排序）：')
      for (const r of g.fine) {
        console.log('  ' + JSON.stringify(r.w).padEnd(62) + ' ' + fmt(r.m, KS))
      }
      const best = g.fine[0]
      console.log(
        '\n最优权重 hit@' + kb + ' = ' + best.hit.toFixed(3) +
          '，默认权重 = ' + baseHit.toFixed(3) +
          '，提升 ' + ((best.hit - baseHit) * 100).toFixed(1) + ' 个百分点',
      )
      // 比例曲线：固定 decay/importance=0，只看 vector : lexical 的比例怎么影响排序
      console.log('\n比例曲线（decay=0, importance=0）：')
      for (const r of [0, 0.2, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]) {
        const w = { vector: r, lexical: 1 - r, decay: 0, importance: 0 }
        const m = evaluate(collected, w, KS)
        console.log('  vector:lexical = ' + r.toFixed(1) + ':' + (1 - r).toFixed(1) + '  ' + fmt(m, KS))
      }
    }
  }
  console.log('\n耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's')
}

main()