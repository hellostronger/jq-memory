#!/usr/bin/env node
/**
 * 端到端评测矩阵驱动器：跑完 §7 的全部结论。
 *
 * 用法：
 *   node benchmarks/run_e2e_suite.mjs --group matrix     # 权重 x 提示词风格
 *   node benchmarks/run_e2e_suite.mjs --group size       # 召回块大小曲线
 *   node benchmarks/run_e2e_suite.mjs --group style      # 记忆块格式
 *   node benchmarks/run_e2e_suite.mjs --group lme        # LongMemEval
 *   node benchmarks/run_e2e_suite.mjs --only locomo-semantic-short-lean
 *
 * 每个配置一个子进程，带 --resume（中断可续跑）、--rpm（客户端限速，
 * 网关是账号级限流，撞 429 会整批作废）。结果落在 benchmarks/embedded/。
 * 跑完用 node benchmarks/summarize_e2e.mjs 汇总。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name)
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1]
  return fallback
}

const CONCURRENCY = arg('concurrency', '4')
const RPM = arg('rpm', '45')
const LIMIT = arg('limit', '0')
const ONLY = arg('only', '')
const GROUP = arg('group', '')
const OUTDIR = 'benchmarks/embedded'
const LOCOMO = 'benchmarks/embedded/locomo.json'
const LME = 'benchmarks/embedded/lme.json'

const CONFIGS = [
  // --- 矩阵：权重 x reader 提示词风格（LoCoMo 分层抽样 497 题）---
  { name: 'locomo-default-jqeval', group: 'matrix', dataset: 'locomo', weights: '0.5,0.25,0.15,0.1', style: 'jqeval', stride: '4', topk: '12', budget: '1600', emb: LOCOMO },
  { name: 'locomo-semantic-jqeval', group: 'matrix', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'jqeval', stride: '4', topk: '12', budget: '1600', emb: LOCOMO },
  { name: 'locomo-default-short', group: 'matrix', dataset: 'locomo', weights: '0.5,0.25,0.15,0.1', style: 'short', stride: '4', topk: '12', budget: '1600', emb: LOCOMO },
  { name: 'locomo-semantic-short', group: 'matrix', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '12', budget: '1600', emb: LOCOMO },

  // --- 召回块大小曲线（§7.6）：只动 top_k / budget_tokens ---
  { name: 'locomo-semantic-short-topk4', group: 'size', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '4', budget: '800', emb: LOCOMO },
  { name: 'locomo-semantic-short-k8', group: 'size', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '8', budget: '1200', emb: LOCOMO },
  { name: 'locomo-semantic-short-k16', group: 'size', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '16', budget: '2500', emb: LOCOMO },
  { name: 'locomo-semantic-short-big', group: 'size', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '24', budget: '4000', emb: LOCOMO },

  // --- 记忆块格式（§7.7）：同一批召回，只换渲染样式 ---
  { name: 'locomo-semantic-short-k16-lean', group: 'style', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '16', budget: '2500', block: 'lean', emb: LOCOMO },
  { name: 'locomo-semantic-short-k16-marked', group: 'style', dataset: 'locomo', weights: '0.8,0.15,0.1,0.05', style: 'short', stride: '4', topk: '16', budget: '2500', block: 'marked', emb: LOCOMO },

  // --- LongMemEval（250 题 + 5 组合成干扰项）---
  { name: 'lme-default-jqeval', group: 'lme', dataset: 'longmemeval', weights: '0.5,0.25,0.15,0.1', style: 'jqeval', stride: '2', topk: '12', budget: '1600', emb: LME, extra: ['--distractors', '5'] },
  { name: 'lme-semantic-jqeval', group: 'lme', dataset: 'longmemeval', weights: '0.8,0.15,0.1,0.05', style: 'jqeval', stride: '2', topk: '12', budget: '1600', emb: LME, extra: ['--distractors', '5'] },
  { name: 'lme-default-topk4', group: 'lme', dataset: 'longmemeval', weights: '0.5,0.25,0.15,0.1', style: 'jqeval', stride: '2', topk: '4', budget: '800', emb: LME, extra: ['--distractors', '5'] },
  { name: 'lme-default-big', group: 'lme', dataset: 'longmemeval', weights: '0.5,0.25,0.15,0.1', style: 'jqeval', stride: '2', topk: '24', budget: '8000', emb: LME, extra: ['--distractors', '5'] },
]

function run(cfg) {
  return new Promise((resolve) => {
    const args = [
      'benchmarks/run_e2e_bench.mjs',
      '--dataset', cfg.dataset,
      '--embeddings', cfg.emb,
      '--topk', cfg.topk,
      '--budget', cfg.budget,
      '--stride', cfg.stride,
      '--concurrency', CONCURRENCY,
      '--rpm', RPM,
      '--weights', cfg.weights,
      '--prompt-style', cfg.style,
      '--out', `${OUTDIR}/e2e-${cfg.name}.json`,
      '--resume',
      ...(cfg.block ? ['--block-style', cfg.block] : []),
      ...(cfg.extra ?? []),
    ]
    if (LIMIT && LIMIT !== '0') args.push('--limit', LIMIT)
    const log = `${OUTDIR}/e2e-${cfg.name}.log`
    writeFileSync(log, `=== ${cfg.name} ===\n$ node benchmarks/run_e2e_bench.mjs ${args.slice(1).join(' ')}\n\n`, 'utf-8')
    console.log(`\n>>> ${cfg.name}  开始 ${new Date().toISOString()}`)
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const t0 = Date.now()
    child.stdout.on('data', (d) => {
      const s = String(d)
      process.stdout.write(s)
      appendFileSync(log, s)
    })
    child.stderr.on('data', (d) => {
      const s = String(d)
      process.stderr.write(s)
      appendFileSync(log, s)
    })
    child.on('close', (code) => {
      const secs = ((Date.now() - t0) / 1000).toFixed(1)
      console.log(`<<< ${cfg.name}  exit=${code}  ${secs}s`)
      appendFileSync(log, `\nexit=${code} ${secs}s\n`)
      resolve(code)
    })
  })
}

async function main() {
  let list = CONFIGS
  if (GROUP) list = list.filter((c) => c.group === GROUP)
  if (ONLY) list = list.filter((c) => c.name.includes(ONLY))
  if (!list.length) {
    console.error('没有匹配的配置：group=' + GROUP + ' only=' + ONLY)
    process.exit(2)
  }
  console.log('要跑 ' + list.length + ' 个配置：' + list.map((c) => c.name).join(', '))
  for (const cfg of list) {
    const code = await run(cfg)
    if (code !== 0) console.error('配置失败（重跑可续上）：' + cfg.name)
  }
  console.log('\n全部配置结束，用 node benchmarks/summarize_e2e.mjs 汇总')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})