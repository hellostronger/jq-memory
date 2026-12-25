#!/usr/bin/env node
/**
 * 汇总端到端矩阵的结果：把 benchmarks/embedded/e2e-*.json 汇成一张 markdown 表。
 * 用法：node benchmarks/summarize_e2e.mjs [--only 前缀]
 */
import { readdirSync, existsSync, readFileSync } from 'node:fs'

const DIR = 'benchmarks/embedded'
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : ''

function fmt(n, digits = 4) {
  return typeof n === 'number' ? n.toFixed(digits) : '-'
}

const files = readdirSync(DIR)
  .filter((f) => f.startsWith('e2e-') && f.endsWith('.json') && !f.includes('pilot'))
  .filter((f) => !only || f.includes(only))
  .sort()

const rows = []
for (const f of files) {
  const d = JSON.parse(readFileSync(DIR + '/' + f, 'utf-8'))
  for (const [name, v] of Object.entries(d.datasets ?? {})) {
    const r = v.retrieval ?? {}
    const agg = r.agg ?? {}
    const k = (key) => (agg[key] && agg[key].n ? agg[key].hit / agg[key].n : null)
    const m = (key) => (agg[key] && agg[key].n ? agg[key].mrr / agg[key].n : null)
    rows.push({
      name: f.replace(/^e2e-/, '').replace(/\.json$/, ''),
      dataset: name,
      n: v.n,
      topK: d.topK,
      budget: d.budget,
      promptStyle: d.promptStyle,
      blockStyle: d.blockStyle ?? (f.includes('-lean') ? 'lean' : f.includes('-marked') ? 'marked' : 'full'),
      hit1: k(1),
      hit5: k(5),
      hit10: k(10),
      mrr: m(20) ?? m(10),
      f1: v.f1,
      judge: v.judge,
      tokens: v.tokens,
    })
  }
}

if (!rows.length) {
  console.log('没有结果文件')
  process.exit(0)
}

console.log('| 配置 | 数据集 | 题数 | top_k/budget | 提示词 | 块样式 | hit@1 | hit@5 | hit@10 | mrr@20 | F1 | judge | token |')
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  console.log(
    '| ' + r.name + ' | ' + r.dataset + ' | ' + r.n + ' | ' +
      (r.topK ?? '-') + '/' + (r.budget ?? '-') + ' | ' +
      (r.promptStyle ?? '-') + ' | ' + (r.blockStyle ?? 'full') + ' | ' +
      fmt(r.hit1, 3) + ' | ' + fmt(r.hit5, 3) + ' | ' + fmt(r.hit10, 3) + ' | ' +
      fmt(r.mrr, 3) + ' | ' + fmt(r.f1, 4) + ' | ' + fmt(r.judge, 4) + ' | ' + r.tokens + ' |',
  )
}