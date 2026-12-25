#!/usr/bin/env node
/**
 * 召回诊断：为什么证据没被召回。
 * 对每题区分两种失败：
 *   A. 证据根本不在候选池里（SQL 检索面没捞到）
 *   B. 证据在候选池里但排序靠后（打分/权重问题）
 */
import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { MemoryBackend, MemoryStore, parsePolicy } from '../packages/core/dist/index.js'

const policy = parsePolicy(parseYaml(readFileSync('benchmarks/policy.bench.yaml', 'utf-8')))
const principal = { id: 'service:bench', kind: 'service', roles: ['bench', 'reader', 'owner'], tenant: 't_bench' }

const manifest = JSON.parse(readFileSync('benchmarks/converted/locomo/manifest.json', 'utf-8'))
const ds = manifest.datasets[0]
const seed = JSON.parse(readFileSync(ds.seed_file, 'utf-8'))
const lines = readFileSync(ds.qa_file, 'utf-8').split('\n').filter(Boolean).slice(0, 12)

const store = new MemoryStore(':memory:')
const backend = new MemoryBackend({ policy, store, proposalMode: false })
for (const item of seed.items) {
  backend.writeFact(principal, {
    scope: item.scope,
    content: item.content,
    kind: item.kind,
    sourceEvent: item.source_event,
    sourceSession: item.source_session,
    classification: 'internal',
  })
}

for (const line of lines) {
  const qa = JSON.parse(line)
  const res = backend.recall(principal, {
    query: qa.question,
    scope: qa.memory_scope,
    topK: 20,
    budgetTokens: 1_000_000,
    returnAllCandidates: true,
  })
  const all = res.all ?? res.entries
  const targets = new Set(qa.target_chunk_ids)
  const poolRank = all.findIndex((e) => e.sourceEvent && targets.has(e.sourceEvent))
  const top = all.slice(0, 5)
  console.log('\nQ: ' + qa.question)
  console.log('  证据: ' + qa.target_chunk_ids.join(','))
  for (const t of qa.target_chunk_ids) {
    const ev = seed.items.find((i) => i.source_event === t)
    console.log('  证据内容: ' + (ev ? ev.content.slice(0, 110) : '(无)'))
  }
  console.log(
    '  候选池 ' + all.length + ' 条，证据在池中位置: ' + (poolRank === -1 ? '不在池里(A类失败)' : '#' + (poolRank + 1)),
  )
  top.forEach((e, i) => {
    const s = e.scores
    console.log(
      '   #' + (i + 1) + ' [' + (e.sourceEvent ?? '-') + '] v=' + s.vector + ' l=' + s.lexical + ' d=' + s.decay + ' i=' + s.importance +
        ' score=' + e.score + '  ' + e.content.slice(0, 80),
    )
  })
}
store.close()