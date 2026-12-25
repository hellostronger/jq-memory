#!/usr/bin/env node
/**
 * 多系统对照评测（head-to-head）：jq-memory vs 开源记忆框架。
 *
 * 公平性由代码保证，不靠自觉：
 *   1. 同一批题（同一数据集、同一抽样）；
 *   2. 同一份语料（同一 scope 分组、同一批种子条目）；
 *   3. 同一份向量（预计算向量注入各框架，没有向量时双方都用本地哈希嵌入）；
 *   4. 同一块预算（同一 top_k / budget_tokens / 同一裁剪口径）；
 *   5. 同一份记忆块渲染（e2e_common.mjs 的 renderBlock）；
 *   6. 同一个 reader 与同一个 judge（e2e_common.mjs，与单系统端到端 harness 共用同一份实现）。
 *
 * 用法：
 *   node benchmarks/run_head2head_bench.mjs --dataset locomo --systems jq-memory,mem0 \
 *     --embeddings benchmarks/embedded/locomo.json --stride 8 --limit 40 --dry-run
 *
 *   node benchmarks/run_head2head_bench.mjs --dataset locomo --systems jq-memory,mem0,langmem,lexical-baseline \
 *     --embeddings benchmarks/embedded/locomo.json --stride 8 --limit 40 --llm gateway \
 *     --out benchmarks/embedded/h2h-locomo.json
 *
 * 说明：
 *   --dry-run 只跑检索层与块统计，不调 LLM（用来验证链路与调参，不烧 token）；
 *   外部框架的写入统一走「原文入库」，不走它们各自的 LLM 抽取路径（理由见 adapters/README.md）。
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import {
  arg,
  hasFlag,
  parseWeights,
  loadEmbeddings,
  loadLocomo,
  loadLongmemeval,
  collect,
  addDistractors,
  principal,
  DEFAULT_RECALL_WEIGHTS,
} from './bench_common.mjs'
import {
  resolveProvider,
  createChat,
  locomoF1,
  JUDGE_TEMPLATE,
  systemPrompt,
  parseYesNo,
  mapWithConcurrency,
  renderBlock,
  cropToBudget,
} from './e2e_common.mjs'
import { toRenderable, targetRanks } from './h2h_common.mjs'

// ---- 系统登记表 ----
const REGISTRY = {
  'jq-memory': { kind: 'builtin', label: 'jq-memory（混合检索 + 可配权重）' },
  mem0: { kind: 'adapter', script: 'mem0_adapter.py', label: 'mem0 1.0.0（纯向量检索）' },
  'mem0-hybrid': {
    kind: 'adapter',
    script: 'mem0_hybrid_adapter.py',
    label: 'mem0 2.2.1（语义 + BM25 混合检索）',
    // mem0 2.x 装在独立 venv（.venv-gh），与 1.0.0 的依赖互不干扰
    python: join('benchmarks', '.venv-gh', 'Scripts', 'python.exe'),
  },
  langmem: { kind: 'adapter', script: 'langmem_adapter.py', label: 'LangGraph Store 语义检索（LangMem 底座）' },
  'lexical-baseline': { kind: 'adapter', script: 'stub_adapter.py', label: '词面基线（无框架依赖）' },
}

const DATASET = arg('dataset', 'locomo')
const SYSTEM_NAMES = String(arg('systems', 'jq-memory,mem0'))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const TOPK = Number(arg('topk', '16'))
const BUDGET = Number(arg('budget', '2500'))
const POOL = Number(arg('pool', String(TOPK * 4)))
const LIMIT = Number(arg('limit', '0'))
const STRIDE = Math.max(1, Number(arg('stride', '1')))
const DISTRACTORS = Number(arg('distractors', '0'))
const EMB = loadEmbeddings(arg('embeddings', null))
const WEIGHTS = parseWeights(arg('weights', null)) ?? DEFAULT_RECALL_WEIGHTS
const BLOCK_STYLE = arg('block-style', 'lean')
const PROMPT_STYLE = arg('prompt-style', 'jqeval')
const CONCURRENCY = Number(arg('concurrency', '4'))
const RPM = Number(arg('rpm', '45'))
const DRY = hasFlag('dry-run')
const OUT_FILE = arg('out', '')
const RESUME = hasFlag('resume')
const KS = [1, 5, 10, 20].filter((k) => k <= Math.max(TOPK, POOL))

function defaultPython() {
  const venv = join('benchmarks', '.venv', 'Scripts', 'python.exe')
  if (existsSync(venv)) return venv
  return process.platform === 'win32' ? 'python' : 'python3'
}

const PYTHON = arg('python', defaultPython())

// ---- 外部框架适配器（JSONL 管道）----
class Adapter {
  constructor(name, script, python) {
    this.name = name
    this.script = join('benchmarks', 'adapters', script)
    this.python = python ?? PYTHON
    this.pending = []
    this.buffer = ''
    this.stderr = ''
    this.exited = null
  }

  async start() {
    this.proc = spawn(this.python, [this.script], { stdio: ['pipe', 'pipe', 'pipe'] })
    this.proc.stdout.setEncoding('utf8')
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += chunk
      let idx
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx)
        this.buffer = this.buffer.slice(idx + 1)
        const waiter = this.pending.shift()
        if (!waiter) continue
        try {
          waiter.resolve(JSON.parse(line))
        } catch (err) {
          waiter.reject(new Error('适配器返回的不是合法 JSON：' + line.slice(0, 200)))
        }
      }
    })
    this.proc.stderr.setEncoding('utf8')
    this.proc.stderr.on('data', (c) => {
      this.stderr += c
    })
    this.proc.on('error', (err) => {
      // 找不到 python 之类的 spawn 失败：必须把挂起的请求全部.reject，
      // 否则这里会永远等下去（exit 事件在 spawn 失败时不会触发）
      this.exited = 'spawn-error'
      while (this.pending.length) {
        this.pending.shift().reject(new Error('适配器进程启动失败：' + String(err.message ?? err)))
      }
    })
    this.proc.on('exit', (code) => {
      this.exited = code
      while (this.pending.length) {
        this.pending.shift().reject(
          new Error('适配器进程退出（code=' + code + '）\n' + this.stderr.slice(-800)),
        )
      }
    })
  }

  send(req, timeoutMs = 300000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('适配器超时（' + req.op + '）'))
      }, timeoutMs)
      this.pending.push({
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.proc.stdin.write(JSON.stringify(req) + '\n')
    })
  }

  async stop() {
    try {
      await this.send({ op: 'close' }, 20000)
    } catch {
      /* 关不掉就直接杀 */
    }
    try {
      this.proc.kill()
    } catch {
      /* 已经退了 */
    }
  }
}

// ---- 名次口径（与 bench_common.evaluate 的语义一致）----
/**
 * 按候选池的名次算 hit@k / recall@k / mrr@k。
 * pool 已按分数降序；同一个目标出现多次时取最好的名次。
 */
function rankMetrics(pool, targets, ks) {
  const rankOf = new Map()
  pool.forEach((p, i) => {
    if (!p.key || !targets.has(p.key)) return
    if (!rankOf.has(p.key)) rankOf.set(p.key, i + 1)
  })
  const ranks = [...rankOf.values()]
  const total = targets.size || 1
  const agg = {}
  for (const k of ks) agg[k] = { hit: 0, recall: 0, mrr: 0, n: 0 }
  for (const k of ks) {
    const inTop = ranks.filter((r) => r <= k)
    const best = inTop.length ? Math.min(...inTop) : Infinity
    const b = agg[k]
    b.hit += inTop.length > 0 ? 1 : 0
    b.recall += inTop.length / total
    b.mrr += Number.isFinite(best) ? 1 / best : 0
    b.n += 1
  }
  return agg
}

function groupBy(cases, keyFn) {
  const groups = new Map()
  for (const c of cases) {
    const k = keyFn(c)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(c)
  }
  return groups
}

// ---- 主流程 ----
async function main() {
  const t0 = Date.now()
  const datasets = DATASET === 'all' ? ['locomo', 'longmemeval'] : [DATASET]
  const provider = DRY ? null : resolveProvider({
    mode: arg('llm', 'auto'),
    readerModel: arg('reader-model', null),
    judgeModel: arg('judge-model', null),
  })
  const { chat } = provider ? createChat(provider, { rpm: RPM }) : { chat: null }

  console.log('对照评测：' + SYSTEM_NAMES.join(' vs '))
  console.log(
    '嵌入 ' +
      (EMB ? EMB.model : '本地哈希（无语义）') +
      '  top_k=' +
      TOPK +
      '  budget=' +
      BUDGET +
      '  候选池=' +
      POOL +
      '  块样式=' +
      BLOCK_STYLE +
      '  提示词=' +
      PROMPT_STYLE +
      (DRY ? '  [dry-run：不调 LLM]' : '  reader=' + provider.model),
  )
  if (BLOCK_STYLE !== 'lean') {
    console.log(
      '⚠ 块样式不是 lean：full/marked 里的 scope/密级/置信度 是 jq-memory 独有的元数据，' +
        '别的框架没有，塞进去会让对照失真。对照请用 lean。',
    )
  }

  const dump = {
    dataset: datasets,
    topK: TOPK,
    budget: BUDGET,
    pool: POOL,
    blockStyle: BLOCK_STYLE,
    promptStyle: PROMPT_STYLE,
    weights: WEIGHTS,
    embeddings: EMB ? EMB.model : null,
    stride: STRIDE,
    limit: LIMIT,
    dryRun: DRY,
    systems: {},
  }

  for (const name of datasets) {
    const cases0 =
      name === 'locomo'
        ? loadLocomo(EMB)
        : addDistractors(loadLongmemeval(EMB), EMB, DISTRACTORS)
    const sampled = STRIDE > 1 ? cases0.filter((_, i) => i % STRIDE === 0) : cases0
    const cases = LIMIT > 0 ? sampled.slice(0, LIMIT) : sampled
    const groups = groupBy(cases, (c) => c.scope)
    console.log('\n=== ' + name + '：' + cases.length + ' 题 / ' + groups.size + ' 组 ===')

    const seen = new Map()
    for (const sysName of SYSTEM_NAMES) {
      const spec = REGISTRY[sysName]
      if (!spec) {
        console.error('未知系统：' + sysName + '（可用：' + Object.keys(REGISTRY).join(', ') + '）')
        continue
      }
      // 同名系统可以重复出现：第二遍用来量噪声地板（同一套记忆、同一段提示词，
      // 只因 reader 自身随机性而不同）
      const seenCount = seen.get(sysName) ?? 0
      seen.set(sysName, seenCount + 1)
      const dumpKey = seenCount === 0 ? sysName : sysName + '#' + (seenCount + 1)
      const sysT0 = Date.now()
      const perCase = new Map()
      let adapter = null
      let failed = null
      try {
        if (spec.kind === 'adapter') {
          adapter = new Adapter(sysName, spec.script, spec.python)
          await adapter.start()
          const init = await adapter.send({
            op: 'init',
            config: { dim: EMB?.dim ?? 256, model: EMB?.model ?? 'local-hash-v1' },
          })
          if (!init.ok) throw new Error(init.error || '初始化失败')
        }
        if (spec.kind === 'builtin') {
          // jq-memory 走现有 harness 的同一条路径（collect），保证数字口径一致
          const { collected } = collect(cases, EMB, {
            topK: TOPK,
            budgetTokens: BUDGET,
            weights: WEIGHTS,
          })
          for (const item of collected) {
            perCase.set(item.case.question, {
              entries: item.entries,
              pool: item.pool ?? [],
            })
          }
        } else {
          for (const [scope, group] of groups) {
            const first = group[0]
            const items = first.seedItems.map((item, idx) => ({
              id: item.source_event ?? String(idx),
              content: item.content,
              source_event: item.source_event ?? null,
              vector: first.itemVectors ? first.itemVectors[idx] : null,
            }))
            const setupRes = await adapter.send({ op: 'setup', scope, items })
            if (!setupRes.ok) throw new Error('写入失败：' + setupRes.error)
            for (const c of group) {
              const res = await adapter.send({
                op: 'recall',
                scope,
                query: c.question,
                query_vector: c.queryVector,
                top_k: TOPK,
                pool: POOL,
              })
              if (!res.ok) throw new Error('召回失败：' + res.error)
              // 归一化候选池字段名：各框架返回的键不一样，统一成 {key, score}
              const pool = (res.pool ?? []).map((p) => ({
                key: p.key ?? p.source_event ?? null,
                score: p.score ?? 0,
              }))
              perCase.set(c.question, { entries: res.entries ?? [], pool })
            }
          }
        }
      } catch (err) {
        failed = String(err.message ?? err)
        console.error('  [系统不可用] ' + sysName + '：' + failed.split('\n')[0])
      } finally {
        if (adapter) await adapter.stop()
      }
      if (failed) {
        dump.systems[dumpKey] = { label: spec.label, error: failed }
        continue
      }

      // 检索层指标 + 记忆块
      const items = []
      for (const c of cases) {
        const got = perCase.get(c.question)
        const entries = got ? got.entries : []
        const pool = got ? got.pool : []
        const cropped = cropToBudget(entries, BUDGET)
        // 先归一化字段名再算命中标记：外部框架返回的是 source_event，
        // 直接读 e.sourceEvent 会永远是 undefined，导致它们的「块内命中」被记成 0
        const rendered = cropped.entries.map((e) => toRenderable(e, c.scope))
        const block = rendered.length ? renderBlock(rendered, BLOCK_STYLE) : ''
        items.push({
          question: c.question,
          scope: c.scope,
          type: c.type,
          groundTruth: c.groundTruth ?? c.answer,
          targets: c.targets,
          block,
          nEntries: cropped.entries.length,
          usedTokens: cropped.usedTokens,
          pool,
          // 逐题命中标记：块内（top_k）与候选池，供配对检验（McNemar）用
          hitTop: rendered.some((e) => e.sourceEvent && c.targets.has(e.sourceEvent)),
          hitPool: pool.some((p) => p.key && c.targets.has(p.key)),
          // 目标在候选池里的名次：事后可算任意 hit@k 的配对检验
          targetRanks: targetRanks(pool, c.targets),
        })
      }
      // 各题分别算再平均：候选池是逐题的，不能拍平成一条
      const perQ = items.map((it) => rankMetrics(it.pool, it.targets, KS))
      const merged = {}
      for (const k of KS) {
        let hit = 0
        let recall = 0
        let mrr = 0
        for (const m of perQ) {
          hit += m[k].hit
          recall += m[k].recall
          mrr += m[k].mrr
        }
        const n = perQ.length || 1
        merged[k] = { hit: hit / n, recall: recall / n, mrr: mrr / n, n }
      }
      const avgTokens = items.reduce((s, it) => s + it.usedTokens, 0) / (items.length || 1)
      console.log(
        '  ' +
          sysName.padEnd(18) +
          ' 检索 hit@1=' +
          merged[1].hit.toFixed(3) +
          '  hit@5=' +
          merged[5].hit.toFixed(3) +
          '  hit@20=' +
          merged[20].hit.toFixed(3) +
          '  mrr@20=' +
          merged[20].mrr.toFixed(3) +
          '  块 token=' +
          avgTokens.toFixed(0),
      )

      // 端到端：同一个 reader、同一段提示词、同一套打分
      const f1s = []
      const verdicts = []
      let tokens = 0
      let readerFail = 0
      if (!DRY) {
        const answered = await mapWithConcurrency(items, CONCURRENCY, async (it) => {
          const messages = [
            { role: 'system', content: systemPrompt(PROMPT_STYLE) },
            {
              role: 'user',
              content: it.block
                ? it.block + '\n\n问题：' + it.question
                : '记忆里没有任何相关内容。\n\n问题：' + it.question,
            },
          ]
          try {
            const r = await chat(messages)
            tokens += r.usage?.total_tokens ?? 0
            return r.text
          } catch (err) {
            readerFail++
            return ''
          }
        })
        items.forEach((it, i) => {
          f1s.push(locomoF1(answered[i] ?? '', it.groundTruth ?? ''))
          it.answer = answered[i] ?? ''
        })
        if (name === 'longmemeval' && !hasFlag('no-judge')) {
          const judged = await mapWithConcurrency(items, CONCURRENCY, async (it) => {
            const prompt = JUDGE_TEMPLATE.replace('{question}', it.question)
              .replace('{answer}', it.groundTruth ?? '')
              .replace('{response}', it.answer ?? '')
            try {
              const r = await chat([{ role: 'user', content: prompt }], { maxTokens: 16, model: provider.judgeModel })
              return parseYesNo(r.text)
            } catch {
              return null
            }
          })
          verdicts.push(...judged)
        }
      }
      const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0)
      const f1 = avg(f1s)
      const judge = verdicts.length ? verdicts.filter((v) => v === 1).length / verdicts.length : null
      if (!DRY) {
        console.log(
          '  ' +
            ' '.repeat(18) +
            ' 端到端 F1=' +
            f1.toFixed(4) +
            (judge === null ? '' : '  judge=' + judge.toFixed(4)) +
            '  误拒答=' +
            items.filter((it) => /no information available/i.test(it.answer ?? '')).length +
            '  token=' +
            tokens,
        )
      }
      dump.systems[dumpKey] = {
        label: spec.label,
        retrieval: merged,
        f1: DRY ? null : f1,
        judge,
        avgBlockTokens: avgTokens,
        tokens,
        readerFail,
        seconds: (Date.now() - sysT0) / 1000,
        items: items.map((it) => ({
          question: it.question,
          scope: it.scope,
          type: it.type,
          groundTruth: it.groundTruth,
          nEntries: it.nEntries,
          hitTop: it.hitTop,
          hitPool: it.hitPool,
          targetRanks: it.targetRanks,
          answer: it.answer,
          f1: DRY ? null : locomoF1(it.answer ?? '', it.groundTruth ?? ''),
        })),
      }
    }
    if (OUT_FILE) writeFileSync(OUT_FILE, JSON.stringify(dump, null, 2), 'utf-8')
  }

  printTable(dump)
  if (OUT_FILE) {
    writeFileSync(OUT_FILE, JSON.stringify(dump, null, 2), 'utf-8')
    console.log('\n明细已写入 ' + OUT_FILE)
  }
  console.log('总耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's')
}

function printTable(dump) {
  const names = Object.keys(dump.systems)
  if (!names.length) return
  console.log('\n================ 对照结果 ================')
  const head =
    '系统'.padEnd(18) +
    'hit@1'.padStart(8) +
    'hit@5'.padStart(8) +
    'hit@20'.padStart(8) +
    'mrr@20'.padStart(8) +
    '块token'.padStart(9) +
    '端到端F1'.padStart(10) +
    'judge'.padStart(8) +
    '秒'.padStart(8)
  console.log(head)
  console.log('-'.repeat(head.length + 8))
  for (const n of names) {
    const s = dump.systems[n]
    if (s.error) {
      console.log(n.padEnd(18) + '  不可用：' + String(s.error).split('\n')[0])
      continue
    }
    console.log(
      n.padEnd(18) +
        (s.retrieval[1].hit.toFixed(3)).padStart(8) +
        (s.retrieval[5].hit.toFixed(3)).padStart(8) +
        (s.retrieval[20].hit.toFixed(3)).padStart(8) +
        (s.retrieval[20].mrr.toFixed(3)).padStart(8) +
        String(Math.round(s.avgBlockTokens)).padStart(9) +
        (s.f1 === null || s.f1 === undefined ? '-' : s.f1.toFixed(4)).padStart(10) +
        (s.judge === null || s.judge === undefined ? '-' : s.judge.toFixed(4)).padStart(8) +
        s.seconds.toFixed(0).padStart(8),
    )
  }
  console.log('===========================================')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
