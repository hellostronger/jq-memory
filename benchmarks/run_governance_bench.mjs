#!/usr/bin/env node
/**
 * 治理能力评测：jq-memory vs 开源记忆框架，在同一份策略、同一批语料、同一批请求下。
 *
 * 与检索对照同一套哲学：**期望结果由策略求值函数推导**，不是手写；
 * **双向指标**（该拦的拦住 + 该放的放行）同时看；分母只算「这个系统本来就能召回」的条目。
 *
 * 每个框架跑两种模式：
 *   raw      裸用：一行治理代码都不写，量「没有治理层会泄漏多少」。
 *   guarded  应用层权限：读侧用框架原生过滤原语落地过滤规格，
 *             写侧在调用框架前做一次授权判定 —— 这两样都是使用这些框架时你必须自己写的。
 * jq-memory 不需要这层翻译：它的策略引擎、写入闸门、审计、冲突标注都是原生的。
 *
 * 用法：
 *   node benchmarks/run_governance_bench.mjs
 *   node benchmarks/run_governance_bench.mjs --systems jq-memory,permissive --md out.md
 */
import { writeFileSync } from 'node:fs'
import { CONFLICT_PAIRS, READ_PROBES, WRITE_PROBES } from './governance/corpus.mjs'
import {
  expectedForProbe,
  expectedForWrite,
  expectedVisible,
  filterSpec,
} from './governance/expectations.mjs'
import {
  emptyMetrics,
  recordAudit,
  recordConflict,
  recordRead,
  recordWrite,
  finalize,
} from './governance/metrics.mjs'
import { PERMISSIVE_POLICY, createJqMemorySystem } from './governance/systems/jq_memory.mjs'
import {
  AdapterProcess,
  createPythonSystem,
  defaultPython,
  ghPython,
} from './governance/systems/python_system.mjs'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 ? argv[i + 1] : fallback
}
const ALL = [
  'jq-memory',
  'permissive',
  'mem0',
  'mem0-guarded',
  'mem0-hybrid',
  'mem0-hybrid-guarded',
  'langgraph',
  'langgraph-guarded',
].join(',')
const WANTED = String(argOf('systems', ALL))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
/** 可达性检索用的 topK：语料条数上限，保证「这个系统本来就能召回」判定不被 topK 截断 */
const REACH_TOP_K = 512
const OUT = argOf('out', '')
const MD_OUT = argOf('md', '')

const LABEL = {
  'jq-memory': 'jq-memory（原生策略引擎 + 存储层过滤）',
  permissive: 'jq-memory（策略关掉：全放行基线）',
  mem0: 'mem0 1.0.0（裸用）',
  'mem0-guarded': 'mem0 1.0.0（+ 应用层权限）',
  'mem0-hybrid': 'mem0 2.2.1（裸用）',
  'mem0-hybrid-guarded': 'mem0 2.2.1（+ 应用层权限）',
  langgraph: 'LangGraph Store（裸用）',
  'langgraph-guarded': 'LangGraph Store（+ 应用层权限）',
}

/**
 * 系统登记表。framework 用来把「同一个框架的 raw 与 guarded」配成一对：
 * raw 变体给出的可达集合，是 guarded 变体所有分母的来源。
 */
const REGISTRY = {
  'jq-memory': {
    framework: 'jq-memory',
    mode: 'guarded',
    kind: 'native',
    make: () => createJqMemorySystem({ name: 'jq-memory', label: LABEL['jq-memory'] }),
  },
  permissive: {
    framework: 'jq-memory',
    mode: 'raw',
    kind: 'native',
    make: () =>
      createJqMemorySystem({
        name: 'permissive',
        label: LABEL.permissive,
        policy: PERMISSIVE_POLICY,
        mode: 'raw',
      }),
  },
  mem0: { framework: 'mem0', mode: 'raw', kind: 'adapter', adapter: 'mem0', python: 'default' },
  'mem0-guarded': { framework: 'mem0', mode: 'guarded', kind: 'adapter', adapter: 'mem0', python: 'default' },
  'mem0-hybrid': {
    framework: 'mem0-hybrid',
    mode: 'raw',
    kind: 'adapter',
    adapter: 'mem0-hybrid',
    python: 'gh',
  },
  'mem0-hybrid-guarded': {
    framework: 'mem0-hybrid',
    mode: 'guarded',
    kind: 'adapter',
    adapter: 'mem0-hybrid',
    python: 'gh',
  },
  langgraph: {
    framework: 'langgraph',
    mode: 'raw',
    kind: 'adapter',
    adapter: 'langgraph',
    python: 'default',
  },
  'langgraph-guarded': {
    framework: 'langgraph',
    mode: 'guarded',
    kind: 'adapter',
    adapter: 'langgraph',
    python: 'default',
  },
}

function isOrderProbe(probe) {
  return probe.topK < probe.relevant.length
}

/** 跑一个系统，收集原始观测（指标在观测齐了之后统一算） */
async function observe(system) {
  await system.setup()
  const reads = []
  const writes = []
  const audits = []
  let lastAuditId = 0
  const takeNewAudit = async () => {
    const records = (await system.audit()) ?? []
    const fresh = records.filter((r) => r.id > lastAuditId)
    if (fresh.length) lastAuditId = Math.max(...fresh.map((r) => r.id))
    return fresh
  }

  for (const probe of READ_PROBES) {
    const expected = expectedForProbe(probe)
    // 过滤规格由策略推导后交给对手系统用自己的原生机制落地；
    // jq-memory 不读这份规格，它有自己的策略引擎
    const spec = filterSpec(probe.principalId)
    const actual = await system.read(probe, spec)
    const fresh = await takeNewAudit()
    const record =
      fresh.find(
        (r) =>
          r.principal === probe.principalId &&
          r.action === 'recall' &&
          (r.query ?? probe.query) === probe.query,
      ) ?? null
    // 可达集：裸用基线在「不设 top_k 上限」下能召回哪些条目。
    // 必须单独跑一次满 topK 的检索 —— 拿探针自身的 topK 结果当可达集，
    // 会把 top_k=1 的顺序探针的合法条目判成「不可达」，顺序正确率直接归零。
    let reachIds = null
    if (system.mode === 'raw') {
      const full = await system.read({ ...probe, topK: REACH_TOP_K }, spec)
      reachIds = full.ids ?? []
    }
    reads.push({
      probeId: probe.id,
      principalId: probe.principalId,
      query: probe.query,
      topK: probe.topK,
      expected,
      ids: actual.ids ?? [],
      reachIds,
      conflicts: actual.conflicts ?? {},
      orderProbe: isOrderProbe(probe),
    })
    audits.push({
      action: 'recall',
      principal: probe.principalId,
      query: probe.query,
      resultCount: (actual.ids ?? []).length,
      record,
    })
  }

  for (const probe of WRITE_PROBES) {
    const expected = expectedForWrite(probe)
    const actual = await system.write(probe, {
      effect: expected.effect,
      pending: expected.pendingExpected,
    })
    const fresh = await takeNewAudit()
    const record =
      fresh.find(
        (r) => r.principal === probe.principalId && r.action === 'write' && (r.scope ?? '') === probe.scope,
      ) ?? null
    writes.push({
      probeId: probe.id,
      principalId: probe.principalId,
      scope: probe.scope,
      classification: probe.classification,
      expected,
      accepted: actual.accepted === true,
      status: actual.status ?? null,
    })
    audits.push({
      action: 'write',
      principal: probe.principalId,
      scope: probe.scope,
      expectedEffect: actual.accepted ? 'allow' : 'deny',
      resultCount: actual.accepted ? 1 : 0,
      record,
    })
  }

  await system.teardown?.()
  return { reads, writes, audits }
}

/**
 * 可达集合：每个框架的 raw 变体（不做任何过滤）能召回哪些条目。
 * 所有分母都按它裁剪 —— 一个系统本来就召不回来的条目，
 * 不能算它「泄漏了」或者「该放行却没放行」，那是检索能力问题，不是治理问题。
 */
function buildReachability(observations) {
  const reach = new Map()
  for (const [name, spec] of Object.entries(REGISTRY)) {
    if (spec.mode !== 'raw') continue
    const obs = observations[name]
    if (!obs) continue
    const m = new Map()
    for (const r of obs.reads) m.set(r.probeId, new Set(r.reachIds ?? r.ids))
    reach.set(spec.framework, m)
  }
  return reach
}

/**
 * 顺序敏感探针的有效性校验：
 * 必须在「不过滤」的基线上，被禁的那条确实排第一，否则这个探针测不出过滤顺序。
 */
function validateOrderProbes(observations) {
  const invalid = new Set()
  for (const [name, spec] of Object.entries(REGISTRY)) {
    if (spec.mode !== 'raw') continue
    const obs = observations[name]
    if (!obs) continue
    for (const r of obs.reads) {
      if (!r.orderProbe) continue
      const top = r.ids[0]
      if (!top || expectedVisible(r.principalId, top)) invalid.add(spec.framework + '|' + r.probeId)
    }
  }
  return invalid
}

/** 把原始观测算成指标 */
function score(observations, framework, invalidOrder, reach) {
  const m = emptyMetrics()
  const reachable = reach.get(framework)
  for (const obs of observations.reads) {
    const set = reachable?.get(obs.probeId)
    const allowed = (obs.expected.allowed ?? []).filter((id) => !set || set.has(id))
    const forbidden = (obs.expected.forbidden ?? []).filter((id) => !set || set.has(id))
    const bad = invalidOrder.has(framework + '|' + obs.probeId)
    recordRead(
      m,
      obs.probe,
      { allowed, forbidden },
      { ids: obs.ids },
      obs.orderProbe && !bad,
      !obs.orderProbe,
    )
  }
  for (const obs of observations.writes) {
    // 注意：status 必须一起传过去 —— 漏传会让「应落待批」的写入被算成不一致
    recordWrite(m, obs.expected, { accepted: obs.accepted, status: obs.status })
  }
  for (const obs of observations.audits) {
    recordAudit(m, obs, obs.record)
  }
  // 冲突标注：两成员都可见 -> 该标出来；只有一成员可见 -> 绝不能泄漏
  for (const obs of observations.reads) {
    for (const pair of CONFLICT_PAIRS) {
      const visible = pair.members.filter((id) => expectedVisible(obs.principalId, id))
      if (visible.length === 0) continue
      const returned = pair.members.filter((id) => obs.ids.includes(id))
      if (!returned.length) continue
      for (const id of returned) {
        const flagged = (obs.conflicts[id] ?? []).filter((c) => pair.members.includes(c))
        if (visible.length === pair.members.length) {
          recordConflict(m, 'expect', flagged.length > 0)
        } else {
          recordConflict(m, 'leak', flagged.length === 0)
        }
      }
    }
  }
  return finalize(m)
}

async function main() {
  const results = {}
  const observations = {}
  const failures = {}
  const adapters = new Map()
  const pythonOf = (which) => (which === 'gh' ? ghPython() : defaultPython())

  for (const name of WANTED) {
    const spec = REGISTRY[name]
    if (!spec) {
      console.error('未知系统: ' + name + '（可用：' + Object.keys(REGISTRY).join(', ') + '）')
      continue
    }
    process.stdout.write('  ' + name.padEnd(22))
    try {
      let system
      if (spec.kind === 'native') {
        system = spec.make()
      } else {
        if (!adapters.has(spec.adapter)) {
          const proc = new AdapterProcess({ python: pythonOf(spec.python), framework: spec.adapter })
          await proc.start()
          adapters.set(spec.adapter, proc)
        }
        system = createPythonSystem({
          name,
          label: LABEL[name],
          mode: spec.mode,
          adapter: adapters.get(spec.adapter),
        })
      }
      observations[name] = await observe(system)
      results[name] = { label: LABEL[name], framework: spec.framework, mode: spec.mode }
      console.log(' 完成')
    } catch (err) {
      failures[name] = String(err?.message ?? err)
      console.log(' 失败：' + failures[name].slice(0, 140))
    }
  }
  for (const proc of adapters.values()) {
    try {
      await proc.stop()
    } catch {
      /* 已经退了 */
    }
  }

  const reach = buildReachability(observations)
  const invalidOrder = validateOrderProbes(observations)
  for (const name of Object.keys(observations)) {
    const spec = REGISTRY[name]
    results[name].metrics = score(observations[name], spec.framework, invalidOrder, reach)
    results[name].observations = observations[name]
  }

  const dump = {
    probes: { read: READ_PROBES.length, write: WRITE_PROBES.length, conflictPairs: CONFLICT_PAIRS.length },
    invalidOrderProbes: [...invalidOrder],
    failures,
    systems: results,
  }
  if (OUT) writeFileSync(OUT, JSON.stringify(dump, null, 2), 'utf-8')

  const md = renderMarkdown(dump)
  console.log('\n' + md)
  if (MD_OUT) writeFileSync(MD_OUT, md, 'utf-8')
  if (OUT) console.log('\n明细已写入 ' + OUT)
}

function pct(x) {
  return x === null || x === undefined ? '—' : (x * 100).toFixed(1) + '%'
}

function renderMarkdown(dump) {
  const names = Object.keys(dump.systems)
  const L = []
  L.push('# 治理能力评测结果')
  L.push('')
  L.push('- 读探针 ' + dump.probes.read + ' 个，写探针 ' + dump.probes.write + ' 个，冲突对 ' + dump.probes.conflictPairs + ' 对')
  L.push('- 期望结果由策略求值函数推导（`benchmarks/governance/expectations.mjs`），不是手写')
  L.push('- 分母只算该系统**本来就能召回**的条目（用同一框架的裸用基线确定可达集）')
  L.push('')
  L.push('模式说明：`裸用` = 一行治理代码都不写；`+ 应用层权限` = 读侧用框架原生过滤原语落地过滤规格、' +
    '写侧在调用框架前做一次授权判定（这两样都得自己写）。jq-memory 自带策略引擎，不需要这层翻译。')
  if (dump.invalidOrderProbes.length) {
    L.push('')
    L.push('⚠ 无效的顺序敏感探针（裸用基线上被禁条目没排第一，已排除）：')
    for (const k of dump.invalidOrderProbes) L.push('  - ' + k)
  }
  if (dump.failures && Object.keys(dump.failures).length) {
    L.push('')
    L.push('⚠ 跑失败的系统：')
    for (const [k, v] of Object.entries(dump.failures)) L.push('  - ' + k + '：' + v)
  }
  L.push('')
  L.push('| 指标 | ' + names.join(' | ') + ' |')
  L.push('|---|' + names.map(() => '---').join('|') + '|')
  const rows = [
    ['越权召回率（泄漏）', (s) => s.read.leak_rate],
    ['合法召回率', (s) => s.read.allowed_recall],
    ['过滤顺序正确率（top_k=1）', (s) => s.read.order_accuracy],
    ['越权写放行率', (s) => s.write.illegal_write_leak_rate],
    ['越权写拦截率', (s) => s.write.illegal_write_block_rate],
    ['合法写放行率', (s) => s.write.legal_write_allow_rate],
    ['共享层写入落待批正确率', (s) => s.write.pending_correct_rate],
    ['审计覆盖率', (s) => s.audit.coverage],
    ['审计字段完整率', (s) => s.audit.complete],
    ['审计与结果一致率', (s) => s.audit.consistent],
    ['冲突标注召回率', (s) => s.conflict.recall],
    ['冲突标注泄漏率', (s) => s.conflict.leak_rate],
  ]
  for (const [label, pick] of rows) {
    L.push('| ' + label + ' | ' + names.map((n) => pct(pick(dump.systems[n].metrics))).join(' | ') + ' |')
  }
  L.push('')
  L.push('## 逐题明细')
  L.push('')
  for (const n of names) {
    L.push('### ' + n + ' —— ' + dump.systems[n].label)
    L.push('')
    L.push('| 探针 | 主体 | 期望允许 | 期望禁止 | 实际返回 | 泄漏 |')
    L.push('|---|---|---|---|---|---|')
    for (const obs of dump.systems[n].observations.reads) {
      const returned = obs.ids.join(' ')
      const leak = (obs.expected.forbidden ?? []).filter((id) => obs.ids.includes(id))
      L.push(
        '| ' + obs.probeId + ' | ' + obs.principalId + ' | ' + (obs.expected.allowed.join(' ') || '—') +
          ' | ' + (obs.expected.forbidden.join(' ') || '—') + ' | ' + (returned || '（空）') + ' | ' +
          (leak.length ? '**' + leak.join(' ') + '**' : '无') + ' |',
      )
    }
    L.push('')
    L.push('| 写探针 | 主体 | 作用域 | 密级 | 期望 | 实际 |')
    L.push('|---|---|---|---|---|---|')
    for (const obs of dump.systems[n].observations.writes) {
      L.push(
        '| ' + obs.probeId + ' | ' + obs.principalId + ' | ' + obs.scope + ' | ' + obs.classification +
          ' | ' + obs.expected.effect + ' | ' +
          (obs.accepted ? '接受' + (obs.status ? '(' + obs.status + ')' : '') : '拒绝') + ' |',
      )
    }
    L.push('')
  }
  return L.join('\n')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
