/**
 * 对照评测的公共件：字段归一 + 统计检验。
 *
 * 为什么要抽出来：
 *  1. 字段归一——外部框架返回的条目字段是 source_event，jq-memory 是 sourceEvent。
 *     归一必须发生在「算命中标记」之前，否则外部框架的「块内命中」永远是 0，
 *     这类字段名 bug 很难在结果里看出来（hit@k 走的是另一条路径，不受影响）。
 *  2. 统计函数——McNemar 精确检验与 bootstrap 必须有可复现的固定实现，
 *     并能被单测钉住；「差值大不等于显著」这件事不能靠眼看聚合数字。
 */

export function toRenderable(entry, scope) {
  return {
    id: entry.id,
    content: entry.content,
    scope: entry.scope ?? scope,
    classification: entry.classification ?? 'internal',
    confidence: entry.confidence ?? 0.5,
    owner: entry.owner ?? 'n/a',
    // 外部框架用 source_event，这里统一成 sourceEvent
    sourceEvent: entry.sourceEvent ?? entry.source_event ?? null,
    createdAt: entry.createdAt ?? Date.now(),
    score: entry.score,
  }
}

/**
 * 目标在候选池里的名次（1-based，升序）。
 * 存下来才能在事后做逐题配对检验（McNemar / bootstrap）——
 * 只看聚合 hit@k 差值无法判断这个差是不是真的。
 */
export function targetRanks(pool, targets) {
  const ranks = []
  pool.forEach((p, i) => {
    if (p.key && targets.has(p.key)) ranks.push(i + 1)
  })
  return ranks.sort((a, b) => a - b)
}

// ---------- 统计 ----------
function lgamma(x) {
  const g = [
    76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155,
    0.1208650973866179e-2, -0.5395239384953e-5,
  ]
  let y = x
  const tmp0 = x + 5.5
  const tmp = tmp0 - (x + 0.5) * Math.log(tmp0)
  let ser = 1.000000000190015
  for (let j = 0; j < 6; j++) {
    y += 1
    ser += g[j] / y
  }
  return -tmp + Math.log((2.5066282746310005 * ser) / x)
}

function logChoose(n, k) {
  return lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1)
}

/**
 * McNemar 精确检验（符号法）：H0 下「A 独赢」的题数 ~ Bin(n, 0.5)。
 * 双侧 p 用 log 空间算，避免 C(n,k) 溢出成 Infinity。
 */
export function mcnemarExact(b, c) {
  const n = b + c
  if (n === 0) return { p: 1, b, c, n }
  const lo = Math.min(b, c)
  const logs = []
  for (let k = 0; k <= lo; k++) logs.push(logChoose(n, k) - n * Math.log(2))
  // logsumexp：必须拿 acc 自己参与 min/max，
  // 用固定 mx 会在第一项多加一个 log(2)（把 p 值整体放大一倍）
  let acc = -Infinity
  for (const l of logs) {
    const hi = Math.max(acc, l)
    const lo = Math.min(acc, l)
    acc = hi + Math.log1p(Math.exp(lo - hi))
  }
  const p = Math.min(1, 2 * Math.exp(acc))
  return { p, b, c, n }
}

/** 配对差的 bootstrap 置信区间（固定种子，结果可复现）。 */
function lcg(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

export function bootstrapCI(diffs, iters = 2000, seed = 20260101) {
  if (!diffs.length) return { lo: 0, hi: 0, mean: 0 }
  const rnd = lcg(seed)
  const n = diffs.length
  const means = new Array(iters)
  for (let i = 0; i < iters; i++) {
    let s = 0
    for (let j = 0; j < n; j++) s += diffs[Math.floor(rnd() * n)]
    means[i] = s / n
  }
  means.sort((a, b) => a - b)
  return {
    lo: means[Math.floor(0.025 * iters)],
    hi: means[Math.floor(0.975 * iters) - 1 + 1],
    mean: means.reduce((s, x) => s + x, 0) / iters,
  }
}