#!/usr/bin/env node
/**
 * 端到端评测：召回 -> 记忆块 -> LLM 作答 -> 官方口径打分。
 *
 * 用法：
 *   node benchmarks/run_e2e_bench.mjs --dataset locomo --embeddings benchmarks/embedded/locomo.json
 *   node benchmarks/run_e2e_bench.mjs --dataset longmemeval --embeddings benchmarks/embedded/lme.json --limit 100
 *   node benchmarks/run_e2e_bench.mjs --dataset locomo --weights 0.45,0.35,0.1,0.1
 *
 * LLM 接入（--llm，默认 auto）：
 *   deepseek : OpenAI 兼容端点，读 benchmarks/.env.local 的 DEEPSEEK_API_KEY / DEEPSEEK_BASE_URL / DEEPSEEK_MODEL
 *   gateway  : 本机 MCode 网关（Anthropic Messages 协议），模型默认 DeepSeek-Flash；
 *              凭据直接取 MCode 已登录的 OAuth token，不落盘、不打印、不外传
 *   minimax  : api.minimax.cn 自定义 provider（Anthropic Messages 协议），默认 MiniMax-M3.1-Flash
 *   auto     : 有 DEEPSEEK_API_KEY 用 deepseek，否则用 gateway，都没有就报错
 *
 * 打分口径与 jq-eval 完全一致（backend/app/services/metrics/memory_metrics.py）：
 *   - LoCoMo：官方 token F1（小写、去标点、去 a/an/the）
 *   - LongMemEval：官方 yes/no judge 模板
 * 另外同时报检索层指标（hit/mrr/recall@k），便于归因「是没召回到，还是召回到了没答对」。
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import {
  resolveProvider,
  createChat,
  locomoF1,
  JUDGE_TEMPLATE,
  systemPrompt,
  parseYesNo,
  mapWithConcurrency,
  renderBlock,
} from './e2e_common.mjs'
import {
  arg,
  hasFlag,
  parseWeights,
  loadEmbeddings,
  loadLocomo,
  loadLongmemeval,
  collect,
  addDistractors,
  evaluate,
  fmt,
  principal,
  DEFAULT_RECALL_WEIGHTS,
} from './bench_common.mjs'

// ---- 配置 ----
const DATASET = arg('dataset', 'locomo')
const TOPK = Number(arg('topk', '12'))
const BUDGET = Number(arg('budget', '1600'))
const LIMIT = Number(arg('limit', '0'))
const CONCURRENCY = Number(arg('concurrency', '6'))
const KS = [1, 5, 10, 20].filter((k) => k <= TOPK)
const EMB = loadEmbeddings(arg('embeddings', null))
const WEIGHTS = parseWeights(arg('weights', null)) ?? DEFAULT_RECALL_WEIGHTS
const BLOCK_STYLE = arg('block-style', 'full')

// ---- 官方口径的打分与提示词 ----
// 全部来自 e2e_common.mjs：端到端对照评测（run_head2head_bench.mjs）复用同一份，
// 这样「对照」不是两份长得像的代码，而是同一份代码跑两遍。
const PROMPT_STYLE = arg('prompt-style', 'jqeval')
const SYSTEM_PROMPT = systemPrompt(PROMPT_STYLE)

// ---- LLM 接入（与对照评测共用同一份实现）----
const PROVIDER = resolveProvider({
  mode: arg('llm', 'auto'),
  readerModel: arg('reader-model', null),
  judgeModel: arg('judge-model', null),
})

// ---- 限速（共享实现：撞 429 全局降速并暂停）----
const RPM = Number(arg('rpm', '30'))
const { chat } = createChat(PROVIDER, { rpm: RPM })

// ---- 主流程 ----
const OUT_FILE = arg('out', '')
const RESUME = hasFlag('resume')

async function main() {
  const t0 = Date.now()
  const all = DATASET === 'all' ? ['locomo', 'longmemeval'] : [DATASET]
  console.log('接入 ' + PROVIDER.kind + '  reader=' + PROVIDER.model + '  judge=' + PROVIDER.judgeModel)
  console.log('嵌入 ' + (EMB ? EMB.model : '本地哈希（无语义）'))
  console.log('权重 ' + JSON.stringify(WEIGHTS) + '  top_k=' + TOPK + '  budget=' + BUDGET + '  提示词=' + PROMPT_STYLE + '  块样式=' + BLOCK_STYLE + '  限速=' + RPM + ' RPM')

  // 续跑：上一轮做过的题直接复用，不重复烧 token
  const previous = new Map()
  if (OUT_FILE && RESUME && existsSync(OUT_FILE)) {
    try {
      const prev = JSON.parse(readFileSync(OUT_FILE, 'utf-8'))
      for (const ds of Object.values(prev.datasets ?? {})) {
        for (const it of ds.items ?? []) previous.set(it.question, it)
      }
      console.log('续跑：复用 ' + previous.size + ' 题的既有结果')
    } catch {
      /* 明细坏了就当没有，从头跑 */
    }
  }

  const dump = {
    provider: { kind: PROVIDER.kind, model: PROVIDER.model, judgeModel: PROVIDER.judgeModel },
    weights: WEIGHTS,
    topK: TOPK,
    budget: BUDGET,
    promptStyle: PROMPT_STYLE,
    blockStyle: BLOCK_STYLE,
    stride: Math.max(1, Number(arg('stride', '1'))),
    limit: LIMIT,
    datasets: {},
  }

  const writeDump = () => {
    if (OUT_FILE) writeFileSync(OUT_FILE, JSON.stringify(dump, null, 2), 'utf-8')
  }

  const DISTRACTORS = Number(arg('distractors', '0'))
  for (const name of all) {
    const cases0 =
      name === 'locomo'
        ? loadLocomo(EMB)
        : addDistractors(loadLongmemeval(EMB), EMB, DISTRACTORS)
    const stride = Math.max(1, Number(arg('stride', '1')))
    const sampled = stride > 1 ? cases0.filter((_, i) => i % stride === 0) : cases0
    const cases = LIMIT > 0 ? sampled.slice(0, LIMIT) : sampled
    // 权重必须真正作用在检索上：记忆块是按这组权重排出来的，
    // 只在指标里换权重会让「端到端」变成「端到端 + 指标重排」，不是同一个东西
    const { collected, written, rejected } = collect(cases, EMB, {
      topK: TOPK,
      budgetTokens: BUDGET,
      weights: WEIGHTS,
    })
    console.log('\n=== ' + name + (name === 'longmemeval' && DISTRACTORS ? '(+干扰项×' + DISTRACTORS + ')' : '') + ' ===')
    console.log('题目 ' + cases.length + '  写入 ' + written + '  拒写 ' + rejected)

    const retrieval = evaluate(collected, WEIGHTS, KS)
    console.log('检索层 ' + fmt(retrieval, KS))

    const items = collected.map((item, idx) => ({
      idx,
      question: item.case.question,
      groundTruth: item.case.groundTruth ?? item.case.answer,
      block: item.entries.length ? renderBlock(item.entries, BLOCK_STYLE) : '',
      nEntries: item.entries.length,
    }))

    // 续跑：上一轮已经做过的题直接复用
    const pending = items.filter((it) => !previous.has(it.question))
    console.log('待作答 ' + pending.length + ' 题（复用 ' + (items.length - pending.length) + ' 题）')

    let tokens = 0
    let readerFail = 0
    const newAnswers = await mapWithConcurrency(pending, CONCURRENCY, async (it) => {
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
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
        // 单题失败不拖垮整批：这题记 0 分继续跑
        readerFail++
        console.error('  [reader 失败] ' + String(err.message ?? err).slice(0, 140))
        return ''
      }
    })
    const answerMap = new Map()
    pending.forEach((it, i) => answerMap.set(it.question, newAnswers[i]))
    const answers = items.map(
      (it) => answerMap.get(it.question) ?? previous.get(it.question)?.answer ?? '',
    )

    const f1s = []
    const verdictMap = new Map()
    let judgeFail = 0
    let judgeError = 0
    const needJudge = name === 'longmemeval' && !hasFlag('no-judge')
    if (needJudge) {
      const toJudge = items.filter((it) => previous.get(it.question)?.verdict === undefined)
      const judged = await mapWithConcurrency(
        toJudge,
        CONCURRENCY,
        async (it) => {
          const prompt = JUDGE_TEMPLATE.replace('{question}', it.question)
            .replace('{answer}', it.groundTruth ?? '')
            .replace('{response}', answers[items.indexOf(it)] ?? '')
          try {
            const r = await chat([{ role: 'user', content: prompt }], { maxTokens: 16, model: PROVIDER.judgeModel })
            return parseYesNo(r.text)
          } catch (err) {
            judgeError++
            console.error('  [judge 失败] ' + String(err.message ?? err).slice(0, 140))
            return null
          }
        },
      )
      toJudge.forEach((it, i) => verdictMap.set(it.question, judged[i]))
      for (const it of items) {
        const v = previous.get(it.question)?.verdict
        if (v !== undefined) verdictMap.set(it.question, v)
      }
    }
    const verdicts = items.map((it) => (verdictMap.has(it.question) ? verdictMap.get(it.question) : null))
    judgeFail = verdicts.filter((v) => v === null).length - judgeError

    items.forEach((it, i) => {
      const a = answers[i] ?? ''
      f1s.push(locomoF1(a, it.groundTruth ?? ''))
    })

    const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0)
    console.log('端到端 locomo_f1 = ' + avg(f1s).toFixed(4) + '  (n=' + f1s.length + ')')
    if (needJudge) {
      const ok = verdicts.filter((v) => v === 1).length
      console.log(
        '端到端 memory_judge = ' + (ok / verdicts.length).toFixed(4) +
          '  (yes=' + ok + '/' + verdicts.length + '  解析失败=' + judgeFail + ')',
      )
    }
    const empty = items.filter((it) => it.nEntries === 0).length
    console.log('空召回 ' + empty + ' 题；LLM token 合计约 ' + tokens)
    console.log('本集耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's')
    if (readerFail || judgeError) {
      console.log('失败：reader ' + readerFail + ' 题，judge ' + judgeError + ' 题（已按 0 分计入）')
    }
    dump.datasets[name] = {
      n: cases.length,
      retrieval,
      f1: avg(f1s),
      judge: needJudge ? verdicts.filter((v) => v === 1).length / verdicts.length : null,
      tokens,
      readerFail,
      judgeError,
      items: items.map((it, i) => ({
        idx: it.idx,
        question: it.question,
        groundTruth: it.groundTruth,
        nEntries: it.nEntries,
        answer: answers[i] ?? '',
        f1: f1s[i],
        verdict: needJudge ? verdicts[i] : undefined,
      })),
    }
    writeDump()
  }

  writeDump()
  if (OUT_FILE) {
    console.log('\n明细已写入 ' + OUT_FILE)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})