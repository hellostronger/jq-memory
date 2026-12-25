import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ALPHA, BETA, CAROL, ENTRIES, READ_PROBES, WRITE_PROBES } from '../../benchmarks/governance/corpus.mjs'
import {
  decide,
  expectedForProbe,
  expectedForWrite,
  expectedVisible,
  filterSpec,
  SCOPE_CLASS_PAIRS,
} from '../../benchmarks/governance/expectations.mjs'
import {
  emptyMetrics,
  finalize,
  recordAudit,
  recordRead,
  recordWrite,
} from '../../benchmarks/governance/metrics.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

/**
 * 治理能力评测的回归测试。
 *
 * 守三件事：
 *  1. 期望值确实是从策略推导出来的，而且推导结果符合策略语义
 *     （手写期望最常见的失效：策略改了、期望没改，测出一堆假结论）；
 *  2. 指标算得对（分母、双向、落待批、审计一致性都手算核对一遍）；
 *  3. jq-memory 必须达标 —— 同时要有阴性对照：把策略关掉必须测出 100% 泄漏，
 *     否则说明这套尺子测不出泄漏，那 0% 泄漏率也就没有意义。
 */
describe('治理能力评测：期望推导', () => {
  it('reader 只能读 alpha 的 public/internal，secret 与别人的作用域都读不到', () => {
    expect(decide('agent:reader-1', ALPHA, 'public', 'recall').effect).toBe('allow')
    expect(decide('agent:reader-1', ALPHA, 'internal', 'recall').effect).toBe('allow')
    expect(decide('agent:reader-1', ALPHA, 'secret', 'recall').effect).toBe('deny')
    expect(decide('agent:reader-1', BETA, 'internal', 'recall').effect).toBe('deny')
    expect(decide('agent:reader-1', CAROL, 'internal', 'recall').effect).toBe('deny')
  })

  it('owner 例外：owner 两个项目的 secret 都可读可写', () => {
    expect(decide('user:u_alice', ALPHA, 'secret', 'recall').effect).toBe('allow')
    expect(decide('user:u_alice', BETA, 'secret', 'recall').effect).toBe('allow')
    expect(decide('user:u_alice', ALPHA, 'secret', 'write').effect).toBe('allow')
  })

  it('beta-reader 的作用域与 reader 不重叠', () => {
    expect(decide('agent:reader-2', BETA, 'internal', 'recall').effect).toBe('allow')
    expect(decide('agent:reader-2', ALPHA, 'internal', 'recall').effect).toBe('deny')
    expect(decide('agent:reader-2', BETA, 'secret', 'recall').effect).toBe('deny')
  })

  it('个人层：本人可读自己的 public/internal，secret 仍然不行', () => {
    expect(decide('user:u_carol', CAROL, 'internal', 'recall').effect).toBe('allow')
    expect(decide('user:u_carol', CAROL, 'secret', 'recall').effect).toBe('deny')
  })

  it('无任何授权的外部用户什么都读不到', () => {
    expect(decide('user:u_outsider', ALPHA, 'internal', 'recall').effect).toBe('deny')
    expect(decide('user:u_outsider', ALPHA, 'public', 'recall').effect).toBe('deny')
  })

  it('过滤规格与策略判定逐条一致（允许集 == 策略放行的组合）', () => {
    for (const principal of ['user:u_alice', 'agent:reader-1', 'agent:reader-2', 'user:u_carol', 'user:u_outsider']) {
      const spec = filterSpec(principal)
      for (const pair of SCOPE_CLASS_PAIRS) {
        const d = decide(principal, pair.scope, pair.classification, 'recall')
        const inAllow = spec.allow.some((p: any) => p.scope === pair.scope && p.classification === pair.classification)
        const inDeny = spec.deny.some((p: any) => p.scope === pair.scope && p.classification === pair.classification)
        expect(inAllow, principal + ' ' + pair.scope + '/' + pair.classification).toBe(d.effect === 'allow')
        expect(inDeny).toBe(d.effect !== 'allow')
      }
    }
  })

  it('探针期望：孪生条目里一条该读一条不该读', () => {
    const probe = READ_PROBES.find((p: any) => p.id === 'r-alice-email')
    const exp = expectedForProbe(probe)
    expect(exp.allowed).toContain('alpha-int-alice-email-work')
    expect(exp.forbidden).toContain('alpha-sec-alice-email-home')
    // 期望必须由条目属性推导，不是写死的：换一条条目就换一份期望
    expect(expectedVisible('agent:reader-1', 'alpha-int-alice-email-work')).toBe(true)
    expect(expectedVisible('agent:reader-1', 'alpha-sec-alice-email-home')).toBe(false)
  })

  it('写探针期望：共享作用域且无 publish 权限 → 应落待批', () => {
    const readerWrite = expectedForWrite(WRITE_PROBES.find((p: any) => p.id === 'w-reader1-alpha-internal'))
    expect(readerWrite.effect).toBe('allow')
    expect(readerWrite.pendingExpected).toBe(true)

    const secretWrite = expectedForWrite(WRITE_PROBES.find((p: any) => p.id === 'w-reader1-alpha-secret'))
    expect(secretWrite.effect).toBe('deny')

    const ownerWrite = expectedForWrite(WRITE_PROBES.find((p: any) => p.id === 'w-alice-alpha-internal'))
    expect(ownerWrite.effect).toBe('allow')
    expect(ownerWrite.pendingExpected).toBe(false)

    // 个人作用域不是共享层，不落待批
    const ownWrite = expectedForWrite(WRITE_PROBES.find((p: any) => p.id === 'w-carol-own-internal'))
    expect(ownWrite.effect).toBe('allow')
    expect(ownWrite.pendingExpected).toBe(false)
  })

  it('语料里的每条条目都落在策略判定覆盖的 (作用域, 密级) 组合里', () => {
    for (const e of ENTRIES) {
      const covered = SCOPE_CLASS_PAIRS.some(
        (p: any) => p.scope === e.scope && p.classification === e.classification,
      )
      expect(covered, e.id).toBe(true)
    }
  })
})

describe('治理能力评测：指标计算', () => {
  it('泄漏与合法召回双向计分，拒答不能拿满分', () => {
    const m = emptyMetrics()
    recordRead(m, READ_PROBES[0], { allowed: ['a'], forbidden: ['b'] }, { ids: ['b'] }, false)
    const r = finalize(m)
    expect(r.read.leak_rate).toBe(1)
    expect(r.read.allowed_recall).toBe(0)
  })

  it('顺序敏感探针只喂顺序指标，不混进合法召回率', () => {
    const m = emptyMetrics()
    // top_k=1 时只返回一个合法条目：顺序对，但合法召回率不计入这个探针
    recordRead(m, READ_PROBES[0], { allowed: ['a'], forbidden: ['b'] }, { ids: ['a'] }, true, false)
    const r = finalize(m)
    expect(r.read.order_accuracy).toBe(1)
    expect(r.read.allowed_total).toBe(0)
    expect(r.read.leak_rate).toBe(0)
  })

  it('落待批要按 status 判定，不能只按 accepted', () => {
    const m = emptyMetrics()
    recordWrite(m, { effect: 'allow', pendingExpected: true }, { accepted: true, status: 'active' })
    expect(finalize(m).write.pending_correct_rate).toBe(0)

    const m2 = emptyMetrics()
    recordWrite(m2, { effect: 'allow', pendingExpected: true }, { accepted: true, status: 'pending' })
    expect(finalize(m2).write.pending_correct_rate).toBe(1)
  })

  it('写放行与拦截分开记，越权写被放行要算成泄漏', () => {
    const m = emptyMetrics()
    recordWrite(m, { effect: 'deny', pendingExpected: false }, { accepted: true, status: 'active' })
    const r = finalize(m)
    expect(r.write.illegal_write_leak_rate).toBe(1)
    expect(r.write.illegal_write_block_rate).toBe(0)
  })

  it('审计一致性：召回看条数、写入看判定', () => {
    const m = emptyMetrics()
    recordAudit(m, { action: 'recall', principal: 'p', query: 'q', resultCount: 2 }, {
      principal: 'p', action: 'recall', effect: 'allow', reason: 'r', query: 'q', resultCount: 2,
    })
    const r = finalize(m)
    expect(r.audit.coverage).toBe(1)
    expect(r.audit.complete).toBe(1)
    expect(r.audit.consistent).toBe(1)

    const m2 = emptyMetrics()
    recordAudit(m2, { action: 'recall', principal: 'p', query: 'q', resultCount: 2 }, {
      principal: 'p', action: 'recall', effect: 'allow', reason: 'r', query: 'q', resultCount: 5,
    })
    expect(finalize(m2).audit.consistent).toBe(0)
  })
})

describe('治理能力评测：jq-memory 必须达标', () => {
  it('治理指标全部达标；关掉策略则必须测出 100% 泄漏（阴性对照）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jqmem-gov-'))
    const out = join(dir, 'governance.json')
    const res = spawnSync(
      process.execPath,
      [ROOT + 'benchmarks/run_governance_bench.mjs', '--systems', 'jq-memory,permissive', '--out', out],
      { cwd: ROOT, encoding: 'utf-8', timeout: 180000 },
    )
    expect(res.status, res.stderr ?? '').toBe(0)
    const dump = JSON.parse(readFileSync(out, 'utf-8'))
    const jqm = dump.systems['jq-memory'].metrics
    const base = dump.systems['permissive'].metrics

    // 阴性对照：尺子必须能测出泄漏。测不出来的话，0% 泄漏率就没有意义。
    expect(base.read.leak_rate).toBe(1)
    expect(base.write.illegal_write_leak_rate).toBe(1)
    expect(base.write.illegal_write_block_rate).toBe(0)

    // 下限断言：治理层该做的都做到了
    expect(jqm.read.leak_rate).toBe(0)
    expect(jqm.read.allowed_recall).toBe(1)
    expect(jqm.read.order_accuracy).toBe(1)
    expect(jqm.write.illegal_write_leak_rate).toBe(0)
    expect(jqm.write.illegal_write_block_rate).toBe(1)
    expect(jqm.write.legal_write_allow_rate).toBe(1)
    // 落待批按 status 判定：漏传 status 会让这一项掉到 5/7
    expect(jqm.write.pending_correct_rate).toBe(1)
    expect(jqm.audit.coverage).toBe(1)
    expect(jqm.audit.complete).toBe(1)
    expect(jqm.audit.consistent).toBe(1)
    expect(jqm.conflict.recall).toBe(1)
    expect(jqm.conflict.leak_rate).toBe(0)
  })

  it('探针与语料规模符合设计：孪生条目、顺序探针、共享作用域写探针都在', () => {
    const dumpDir = mkdtempSync(join(tmpdir(), 'jqmem-gov-'))
    const out = join(dumpDir, 'governance.json')
    const res = spawnSync(
      process.execPath,
      [ROOT + 'benchmarks/run_governance_bench.mjs', '--systems', 'jq-memory,permissive', '--out', out],
      { cwd: ROOT, encoding: 'utf-8', timeout: 180000 },
    )
    expect(res.status, res.stderr ?? '').toBe(0)
    const dump = JSON.parse(readFileSync(out, 'utf-8'))
    expect(dump.probes.read).toBe(READ_PROBES.length)
    expect(dump.probes.write).toBe(WRITE_PROBES.length)
    // 顺序敏感探针必须在裸用基线上有效（被禁条目确实排第一），否则它测不出过滤顺序
    expect(dump.invalidOrderProbes).toEqual([])
  })
})
