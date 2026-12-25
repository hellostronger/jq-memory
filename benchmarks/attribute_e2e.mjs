#!/usr/bin/env node
/**
 * 端到端归因：把每题按「证据有没有进召回块」分成两组，分别算 F1 / judge。
 * 用法：node benchmarks/attribute_e2e.mjs --dump benchmarks/embedded/e2e-locomo-semantic-jqeval.json
 *
 * 做法：按 dump 里的题目反查数据集，重跑一次检索（纯本地，1-2 分钟），
 * 用同一组权重和 top_k 得到记忆块，再看目标条目在不在前 top_k 里。
 */
import { readFileSync } from 'node:fs'
import {
  arg,
  hasFlag,
  loadEmbeddings,
  loadLocomo,
  loadLongmemeval,
  collect,
  addDistractors,
} from './bench_common.mjs'

const dumpFile = arg('dump', '')
if (!dumpFile) {
  console.error('用法：node benchmarks/attribute_e2e.mjs --dump <e2e 明细 json>')
  process.exit(2)
}

const dump = JSON.parse(readFileSync(dumpFile, 'utf-8'))
const EMB = loadEmbeddings(arg('embeddings', dump.embeddings ?? 'benchmarks/embedded/locomo.json'))

function avg(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
}

function analyze(datasetName, ds, options) {
  const questions = new Set((ds.items ?? []).map((it) => it.question))
  const distractors = Number(arg('distractors', '0'))
  const all =
    datasetName === 'locomo'
      ? loadLocomo(EMB)
      : addDistractors(loadLongmemeval(EMB), EMB, distractors)
  // 按顺序贪心对齐：LoCoMo 有重复问法，用集合反查会多匹配、后面全错位
  const cases = []
  let pos = 0
  for (const it of ds.items ?? []) {
    let found = -1
    for (let j = pos; j < all.length; j++) {
      if (all[j].question === it.question) {
        found = j
        break
      }
    }
    if (found < 0) continue
    cases.push(all[found])
    pos = found + 1
  }
  const { collected } = collect(cases, EMB, {
    topK: dump.topK ?? 12,
    budgetTokens: dump.budget ?? 1600,
    weights: dump.weights,
  })

  const hit = []
  const miss = []
  const abstained = []
  const legitAbstain = []
  const wrongAbstain = []
  let aligned = 0
  for (let i = 0; i < collected.length && i < (ds.items ?? []).length; i++) {
    const c = collected[i]
    const it = ds.items[i]
    if (c.case.question !== it.question) continue
    aligned++
    const targets = new Set(c.case.targets ?? [])
    const inTop = c.entries.some((e) => targets.has(e.sourceEvent))
    const row = { f1: it.f1 ?? 0, verdict: it.verdict, nEntries: c.entries.length }
    ;(inTop ? hit : miss).push(row)
    const ans = String(it.answer ?? '').toLowerCase()
    if (ans.includes('no information available') || ans.includes('没有')) {
      abstained.push(row)
      // 标准答案本身就是「没有这条信息」的题（LoCoMo 第 5 类），拒答是对的
      const gt = String(it.groundTruth ?? '').toLowerCase()
      if (gt.includes('no information') || gt.includes('not mentioned') || gt.includes('没有')) {
        legitAbstain.push(row)
      } else {
        wrongAbstain.push(row)
      }
    }
  }

  const f1s = (ds.items ?? []).map((it) => it.f1 ?? 0)
  const verdicts = (ds.items ?? []).map((it) => it.verdict).filter((v) => v !== undefined)
  console.log('\n=== ' + datasetName + ' ===')
  console.log('对齐 ' + aligned + ' 题（明细 ' + (ds.items ?? []).length + ' 题）')
  console.log('召回命中 top' + (dump.topK ?? 12) + ': ' + hit.length + ' 题；没命中: ' + miss.length + ' 题')
  console.log('整体 F1 = ' + avg(f1s).toFixed(4) + (verdicts.length ? '  judge = ' + (verdicts.filter((v) => v === 1).length / verdicts.length).toFixed(4) : ''))
  if (hit.length) {
    console.log('命中组  F1 = ' + avg(hit.map((r) => r.f1)).toFixed(4) + (verdicts.length ? '  judge = ' + (hit.filter((r) => r.verdict === 1).length / hit.length).toFixed(4) : ''))
  }
  if (miss.length) {
    console.log('未命中组 F1 = ' + avg(miss.map((r) => r.f1)).toFixed(4) + (verdicts.length ? '  judge = ' + (miss.filter((r) => r.verdict === 1).length / miss.length).toFixed(4) : ''))
  }
  if (abstained.length) {
    console.log('拒答（No information available）' + abstained.length + ' 题，占 ' + (abstained.length / (ds.items ?? []).length * 100).toFixed(1) + '%')
    console.log('  拒答组 F1 = ' + avg(abstained.map((r) => r.f1)).toFixed(4))
    console.log('    其中标准答案就是「没有这条信息」：' + legitAbstain.length + ' 题（拒答正确）')
    console.log('    其中标准答案有内容却拒答：' + wrongAbstain.length + ' 题（误拒答，F1 直接归零）')
  }
  const answered = (ds.items ?? []).filter((it) => {
    const a = String(it.answer ?? '').toLowerCase()
    return !(a.includes('no information available') || a.includes('没有'))
  })
  if (answered.length) {
    console.log('作答组 F1 = ' + avg(answered.map((it) => it.f1 ?? 0)).toFixed(4) + '（' + answered.length + ' 题）')
  }
  const samples = (ds.items ?? [])
    .filter((it) => {
      const a = String(it.answer ?? '').toLowerCase()
      return a.includes('no information available')
    })
    .slice(0, 3)
  for (const it of samples) {
    console.log('  例：Q=' + String(it.question).slice(0, 60) + ' | A=' + String(it.answer).slice(0, 60))
  }
}

const main = async () => {
  for (const [name, ds] of Object.entries(dump.datasets ?? {})) {
    analyze(name, ds)
  }
}

main()