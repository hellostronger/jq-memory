#!/usr/bin/env node
/**
 * 对照评测结果分析：配对统计检验 + 分组拆解 + 数字对账。
 *
 * 为什么需要它：只看聚合 hit@k 差值，判断不了「这个差是真的」还是「噪声」。
 * 这里做四件事：
 *   1. 对账：用 dump 里的逐题 targetRanks 重新算 hit@k / mrr，跟 dump 里的聚合值对账；
 *   2. 配对检验：jq-memory 与每个对手逐题配对，McNemar 精确检验（块内命中 + 各 hit@k）；
 *   3. 不确定度：对配对差做 bootstrap，给出 95% 置信区间（固定随机种子，可复现）；
 *   4. 分组拆解：按题型、按会话(scope)拆开看，避免总体均值掩盖结构差异。
 *
 * 用法：node benchmarks/analyze_h2h.mjs <dump.json> [--md <out.md>]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { mcnemarExact, bootstrapCI } from './h2h_common.mjs'

const argv = process.argv.slice(2)
const FILE = argv.find((a) => !a.startsWith('--')) ?? 'benchmarks/embedded/e2e-h2h-retrieval-locomo-v2.json'
const mdIdx = argv.indexOf('--md')
const MD_OUT = mdIdx >= 0 ? argv[mdIdx + 1] : null
const BASE = 'jq-memory'
const KS = [1, 5, 10, 20]

function fmtP(p) {
  if (p === null || p === undefined) return '-'
  if (p < 1e-6) return '<1e-6'
  if (p < 0.001) return p.toExponential(2)
  return p.toFixed(4)
}

// ---------- 载入 ----------
const dump = JSON.parse(readFileSync(FILE, 'utf-8'))
const names = Object.keys(dump.systems).filter((n) => !dump.systems[n].error)
const hasRanks = names.some((n) => Array.isArray(dump.systems[n].items?.[0]?.targetRanks))

function itemsOf(name) {
  return dump.systems[name].items ?? []
}

/** 命中某题：块内 top_k 命中（hitTop）或候选池命中（hitPool）。 */
function flagOf(it, kind) {
  if (kind === 'hitPool') return it.hitPool ? 1 : 0
  if (Array.isArray(it.targetRanks)) {
    // 有逐题名次时，一律按名次推导：外部框架的条目字段是 source_event，
    // runner 里那条 hitTop 标记在旧 dump 上没归一化，只能靠名次重建。
    // 块预算 2500 > 实测块 token ~935，条目不会被裁掉，所以「名次 <= top_k」
    // 与「证据进了块」等价。
    const best = it.targetRanks.length ? it.targetRanks[0] : Infinity
    const k = kind === 'hitTop' ? (dump.topK ?? 16) : kind
    return best <= k ? 1 : 0
  }
  if (kind === 'hitTop') return it.hitTop ? 1 : 0
  return null
}

/** 用逐题 targetRanks 重算 hit@k / mrr@k，与 dump 聚合值对账。 */
function recompute(name) {
  const out = {}
  for (const k of KS) out[k] = { hit: 0, mrr: 0 }
  const its = itemsOf(name)
  for (const it of its) {
    const ranks = it.targetRanks ?? []
    for (const k of KS) {
      const best = ranks.length ? ranks[0] : Infinity
      if (best <= k) out[k].hit += 1
      out[k].mrr += Number.isFinite(best) && best <= k ? 1 / best : 0
    }
  }
  const n = its.length || 1
  for (const k of KS) {
    out[k].hit /= n
    out[k].mrr /= n
  }
  return out
}

// ---------- 输出缓冲 ----------
const L = []
const push = (s = '') => L.push(s)

push('# 对照评测统计检验：' + FILE)
push()
push('- 数据集：' + JSON.stringify(dump.dataset) + '，题数：' + (itemsOf(names[0])?.length ?? 0))
push('- 口径：top_k=' + dump.topK + '，budget=' + dump.budget + '，候选池=' + dump.pool + '，块样式=' + dump.blockStyle)
push('- 嵌入：' + (dump.embeddings ?? '本地哈希') + '，dry-run=' + !!dump.dryRun)
push()

// ---------- 1. 聚合表 ----------
push('## 1. 检索层聚合（检索是确定性的，没有 LLM 随机性）')
push()
push('| 系统 | hit@1 | hit@5 | hit@10 | hit@20 | mrr@20 | 块token |')
push('|---|---|---|---|---|---|---|')
for (const n of names) {
  const s = dump.systems[n]
  const r = s.retrieval
  push(
    '| ' + n + ' | ' + [1, 5, 10, 20].map((k) => (r[k] ? r[k].hit.toFixed(3) : '-')).join(' | ') +
      ' | ' + r[20].mrr.toFixed(3) + ' | ' + Math.round(s.avgBlockTokens) + ' |'
  )
}
push()

// ---------- 2. 对账 ----------
push('## 2. 对账：逐题重算 vs runner 聚合值')
push()
if (!hasRanks) {
  push('（该 dump 没有 targetRanks 字段，跳过重算对账）')
  push()
} else {
  push('| 系统 | hit@1 重算/聚合 | hit@5 重算/聚合 | hit@20 重算/聚合 | mrr@20 重算/聚合 | 一致 |')
  push('|---|---|---|---|---|---|')
  let allOk = true
  for (const n of names) {
    const rc = recompute(n)
    const ag = dump.systems[n].retrieval
    const eq = (a, b) => Math.abs(a - b) < 5e-4
    const ok =
      eq(rc[1].hit, ag[1].hit) && eq(rc[5].hit, ag[5].hit) && eq(rc[20].hit, ag[20].hit) &&
      eq(rc[20].mrr, ag[20].mrr)
    if (!ok) allOk = false
    push(
      '| ' + n + ' | ' +
        [1, 5, 20].map((k) => rc[k].hit.toFixed(3) + ' / ' + ag[k].hit.toFixed(3)).join(' | ') +
        ' | ' + rc[20].mrr.toFixed(3) + ' / ' + ag[20].mrr.toFixed(3) + ' | ' + (ok ? '是' : '否') + ' |'
    )
  }
  // 校验派生口径：用 targetRanks 推出的「块内命中」要和 runner 直接记的 hitTop 一致，
  // 否则说明「名次 <= top_k」不等于「证据进了块」，派生指标就不能用。
  let agree = 0
  let total = 0
  for (const it of itemsOf(BASE)) {
    if (!Array.isArray(it.targetRanks)) continue
    total++
    const derived = it.targetRanks.length ? it.targetRanks[0] <= (dump.topK ?? 16) : false
    if (derived === !!it.hitTop) agree++
  }
  if (total) {
    push('派生「块内命中」（名次 <= top_k）与 runner 记录的 hitTop 一致率：' + agree + ' / ' + total)
  }
  push()
  push('对账结果：' + (allOk ? '全部一致，说明 runner 聚合口径与逐题数据自洽。' : '存在不一致，需要排查。'))
  push()
}

// ---------- 3. 配对检验 ----------
const baseItems = itemsOf(BASE)
// LoCoMo 里有 12 组问题文本重复（跨会话），只用 question 做 key 会把它们折叠掉，
// 配对检验就少 12 题。带上 scope 做复合 key，一题不丢。

push('## 3. 配对检验：' + BASE + ' 对每个对手（逐题配对，McNemar 精确检验）')
push()
push('b = 只有 ' + BASE + ' 命中；c = 只有对手命中；p 为双侧精确 p 值。')
push()
const metrics = ['hitTop', 'hitPool', ...KS]
const metricLabel = {
  hitTop: '块内 top' + dump.topK + ' 命中',
  hitPool: '候选池 ' + dump.pool + ' 命中',
}
for (const k of KS) metricLabel[k] = 'hit@' + k

// runner 对每个系统都是按同一份 cases 顺序 push 的，所以 items[i] 一一对应同一道题。
// 用下标配对：题目文本会重复（LoCoMo 里有 12 组同文异标的题），按文本做 key 会丢题。
for (const other of names) {
  if (other === BASE) continue
  const otherItems = itemsOf(other)
  push('### ' + BASE + ' vs ' + other)
  push()
  push('| 指标 | ' + BASE + ' | ' + other + ' | 差值 | b（仅' + BASE + '） | c（仅对手） | McNemar p | bootstrap 95%CI |')
  push('|---|---|---|---|---|---|---|---|')
  for (const m of metrics) {
    const diffs = []
    let b = 0
    let c = 0
    let sa = 0
    let sb = 0
    let both = 0
    const nPairs = Math.min(baseItems.length, otherItems.length)
    for (let i = 0; i < nPairs; i++) {
      const fa = flagOf(baseItems[i], m)
      const fb = flagOf(otherItems[i], m)
      if (fa === null || fb === null) continue
      sa += fa
      sb += fb
      if (fa && !fb) b++
      else if (!fa && fb) c++
      else if (fa && fb) both++
      diffs.push(fa - fb)
    }
    const n = diffs.length
    const ha = sa / (n || 1)
    const hb = sb / (n || 1)
    const mc = mcnemarExact(b, c)
    const ci = bootstrapCI(diffs)
    push(
      '| ' + (metricLabel[m] ?? m) + ' | ' + ha.toFixed(3) + ' | ' + hb.toFixed(3) + ' | ' +
        (ha - hb >= 0 ? '+' : '') + (ha - hb).toFixed(3) + ' | ' + b + ' | ' + c + ' | ' + fmtP(mc.p) +
        ' | [' + ci.lo.toFixed(3) + ', ' + ci.hi.toFixed(3) + '] |'
    )
  }
  push()
}

// ---------- 4. 分组拆解 ----------
const types = [...new Set(baseItems.map((it) => it.type))].filter(Boolean).sort()
push('## 4. 按题型拆解（hit@1 / 块内命中率）')
push()
push('| 题型 | 题数 | ' + names.map((n) => n + ' hit@1').join(' | ') + ' | ' + names.map((n) => n + ' 块内命中').join(' | ') + ' |')
push('|---|---|' + names.map(() => '---').join('|') + '|' + names.map(() => '---').join('|') + '|')
for (const ty of types) {
  const idxs = baseItems.map((it, i) => (it.type === ty ? i : -1)).filter((i) => i >= 0)
  const hit1Cells = []
  const topCells = []
  for (const n of names) {
    const oItems = itemsOf(n)
    let hit1 = 0
    let top = 0
    for (const i of idxs) {
      const other = oItems[i]
      if (!other) continue
      if (flagOf(other, 1)) hit1++
      if (flagOf(other, 'hitTop')) top++
    }
    hit1Cells.push((hit1 / (idxs.length || 1)).toFixed(3))
    topCells.push((top / (idxs.length || 1)).toFixed(3))
  }
  push('| ' + ty + ' | ' + idxs.length + ' | ' + hit1Cells.join(' | ') + ' | ' + topCells.join(' | ') + ' |')
}
push()

const scopes = [...new Set(baseItems.map((it) => it.scope))].filter(Boolean).sort()
push('## 5. 按会话（scope）拆解：hit@1 与块内命中')
push()
push('| scope | 题数 | ' + names.map((n) => n + ' hit@1').join(' | ') + ' | ' + names.map((n) => n + ' 块内命中').join(' | ') + ' |')
push('|---|---|' + names.map(() => '---').join('|') + '|' + names.map(() => '---').join('|') + '|')
for (const sc of scopes) {
  const idxs = baseItems.map((it, i) => (it.scope === sc ? i : -1)).filter((i) => i >= 0)
  const hit1Cells = []
  const topCells = []
  for (const n of names) {
    const oItems = itemsOf(n)
    let hit1 = 0
    let top = 0
    for (const i of idxs) {
      const other = oItems[i]
      if (!other) continue
      if (flagOf(other, 1)) hit1++
      if (flagOf(other, 'hitTop')) top++
    }
    hit1Cells.push((hit1 / (idxs.length || 1)).toFixed(3))
    topCells.push((top / (idxs.length || 1)).toFixed(3))
  }
  push('| ' + sc + ' | ' + idxs.length + ' | ' + hit1Cells.join(' | ') + ' | ' + topCells.join(' | ') + ' |')
}
push()

// ---------- 6. 端到端（F1 / 误拒答 / 噪声地板 / 进块桥接）----------
const withF1 = names.filter((n) => typeof dump.systems[n].f1 === 'number')
if (withF1.length) {
  push('## 6. 端到端（同一 reader、同一提示词、同一打分函数）')
  push()
  push('| 系统 | F1 | 题数 | 误拒答 | 块 token |')
  push('|---|---|---|---|---|')
  for (const n of withF1) {
    const s = dump.systems[n]
    const its = itemsOf(n)
    const rej = its.filter((it) => /no information available/i.test(it.answer ?? '')).length
    push('| ' + n + ' | ' + s.f1.toFixed(4) + ' | ' + its.length + ' | ' + rej + ' | ' + Math.round(s.avgBlockTokens) + ' |')
  }
  push()
  push('### 6.1 配对 bootstrap：F1 差值的 95% 置信区间')
  push()
  push('| 对比 | F1 差 | 95%CI | 结论 |')
  push('|---|---|---|---|')
  for (const other of withF1) {
    if (other === BASE) continue
    const oItems = itemsOf(other)
    const diffs = []
    const nPairs = Math.min(baseItems.length, oItems.length)
    for (let i = 0; i < nPairs; i++) {
      const ia = baseItems[i]
      const ib = oItems[i]
      if (typeof ia.f1 !== 'number' || typeof ib.f1 !== 'number') continue
      diffs.push(ia.f1 - ib.f1)
    }
    const ci = bootstrapCI(diffs)
    const verdict = ci.lo > 0 ? 'jq 显著更高' : ci.hi < 0 ? 'jq 显著更低' : '差异落在噪声内（打平）'
    push(
      '| ' + BASE + ' - ' + other + ' | ' + (ci.mean >= 0 ? '+' : '') + ci.mean.toFixed(4) + ' | [' +
        ci.lo.toFixed(4) + ', ' + ci.hi.toFixed(4) + '] | ' + verdict + ' |'
    )
  }
  push()
  push('### 6.2 噪声地板：同一个系统跑两遍')
  push()
  const dup = withF1.filter((n) => n !== BASE && n.startsWith(BASE + '#'))
  if (dup.length) {
    const d = dup[0]
    const a = baseItems.map((it) => it.f1 ?? 0)
    const b = itemsOf(d).map((it) => it.f1 ?? 0)
    const n = Math.min(a.length, b.length)
    const diffs = []
    for (let i = 0; i < n; i++) diffs.push(b[i] - a[i])
    const mean = diffs.reduce((s, x) => s + x, 0) / (diffs.length || 1)
    const sd = Math.sqrt(diffs.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, diffs.length - 1))
    const se = sd / Math.sqrt(diffs.length || 1)
    const changed = diffs.filter((x) => Math.abs(x) > 1e-9).length
    const ci = bootstrapCI(diffs)
    push('- 同一系统两遍，逐题分数不同的题数：' + changed + ' / ' + diffs.length)
    push('- 配对差均值 ' + mean.toFixed(4) + '，标准差 ' + sd.toFixed(4) + '，均值标准误 ' + se.toFixed(4))
    push('- **配对差 95%CI = ±' + (1.96 * se).toFixed(4) + '**（bootstrap 区间 [' + ci.lo.toFixed(4) + ', ' + ci.hi.toFixed(4) + ']）')
    push('- 两次观测聚合差 = ' + (dump.systems[d].f1 - dump.systems[BASE].f1).toFixed(4))
    push()
    push('> 判读：系统间差值要小于上面这个 CI，才算「打平」；大于才算赢。')
  }
  push()
  push('### 6.3 桥接：证据进块 vs 没进块，端到端差多少')
  push()
  push('| 系统 | 分组 | 题数 | 平均 F1 |')
  push('|---|---|---|---|')
  for (const n of withF1) {
    const its = itemsOf(n)
    const hit = its.filter((it) => flagOf(it, 'hitTop') && typeof it.f1 === 'number')
    const miss = its.filter((it) => !flagOf(it, 'hitTop') && typeof it.f1 === 'number')
    const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + (x.f1 ?? 0), 0) / xs.length : 0)
    push('| ' + n + ' | 证据进块 | ' + hit.length + ' | ' + avg(hit).toFixed(4) + ' |')
    push('| ' + n + ' | 证据没进块 | ' + miss.length + ' | ' + avg(miss).toFixed(4) + ' |')
    push('| ' + n + ' | **差值（进块 - 没进块）** | | **' + (avg(hit) - avg(miss)).toFixed(4) + '** |')
  }
  push()
  push('> 读法：检索层多命中一题，端到端大约能多拿这么多 F1；把这个差乘以两系统的命中率差，' +
    '「检索优势」理论上能换来的端到端收益，再和 6.2 的噪声地板比。')
  push()
  push('### 6.4 按题型拆的桥接：为什么总体差值这么小')
  push()
  push('| 题型 | 进块题数 | 进块 F1 | 没进块题数 | 没进块 F1 | 差值 |')
  push('|---|---|---|---|---|---|')
  for (const ty of types) {
    const its = itemsOf(BASE)
    const hit = its.filter((it) => it.type === ty && flagOf(it, 'hitTop') && typeof it.f1 === 'number')
    const miss = its.filter((it) => it.type === ty && !flagOf(it, 'hitTop') && typeof it.f1 === 'number')
    const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + (x.f1 ?? 0), 0) / xs.length : 0)
    push('| ' + ty + ' | ' + hit.length + ' | ' + avg(hit).toFixed(4) + ' | ' + miss.length + ' | ' + avg(miss).toFixed(4) + ' | ' + (avg(hit) - avg(miss)).toFixed(4) + ' |')
  }
  push()
  push('> adversarial 题的标准答案本身就是「No information available」，' +
    '它天然落在「没进块」那一组且分数很高，把桥接差值往回拉；' +
    '所以看桥接要按题型拆开，别只看总体那一行。')
  push()
}

const text = L.join('\n')
console.log(text)
if (MD_OUT) {
  writeFileSync(MD_OUT, text, 'utf-8')
  console.log('\n已写入 ' + MD_OUT)
}