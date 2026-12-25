import { describe, expect, it } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

const VENV_PY = ROOT + 'benchmarks/.venv/Scripts/python.exe'

function pythonBin(): string | null {
  if (existsSync(VENV_PY)) return VENV_PY
  for (const cmd of ['python', 'python3']) {
    const r = spawnSync(cmd, ['--version'], { encoding: 'utf-8' })
    if (r.status === 0) return cmd
  }
  return null
}

const PY = pythonBin()

/**
 * 对照评测链路的回归测试。
 *
 * 这里守三件事：
 *  1. 适配器协议是稳定的（JSONL 管道 + setup/recall 的字段名）；
 *  2. 「同一把尺子」没有退化——单系统端到端 harness 与多系统对照必须共用 e2e_common.mjs；
 *  3. 协议文档与实现不脱节。
 */
describe('对照评测（head-to-head）', () => {
  it.skipIf(!PY)('词面基线适配器遵循 JSONL 协议', () => {
    const reqs = [
      JSON.stringify({ op: 'init', config: { dim: 8 } }),
      JSON.stringify({
        op: 'setup',
        scope: 'project:test',
        items: [
          { id: 'a', content: 'Caroline joined the LGBTQ support group on 8 May 2023.', source_event: 'D1:1' },
          { id: 'b', content: 'Maria joined a nearby church.', source_event: 'D1:2' },
        ],
      }),
      JSON.stringify({
        op: 'recall',
        scope: 'project:test',
        query: 'support group',
        query_vector: null,
        top_k: 2,
        pool: 8,
      }),
      JSON.stringify({ op: 'close' }),
    ]
    const res = spawnSync(PY!, [ROOT + 'benchmarks/adapters/stub_adapter.py'], {
      input: reqs.join('\n'),
      encoding: 'utf-8',
      timeout: 30000,
    })
    const linesOut = (res.stdout ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(linesOut).toHaveLength(4)
    expect(linesOut.every((l) => l.ok === true)).toBe(true)

    const recall = linesOut[2]
    expect(recall.entries.length).toBe(2)
    expect(recall.pool.length).toBe(2)
    // 协议字段名不能变：候选池必须带 source_event，runner 才能算 hit@k
    expect(recall.pool.map((p: any) => p.source_event).sort()).toEqual(['D1:1', 'D1:2'])
    // 词面基线必须真的按相关性排序
    expect(recall.pool[0].source_event).toBe('D1:1')
  })

  it('单系统与对照评测共用同一份打分与提示词', () => {
    const single = readFileSync(ROOT + 'benchmarks/run_e2e_bench.mjs', 'utf-8')
    const head2head = readFileSync(ROOT + 'benchmarks/run_head2head_bench.mjs', 'utf-8')
    for (const src of [single, head2head]) {
      expect(src).toContain("from './e2e_common.mjs'")
    }
    // 两边都不许自己再定义一份打分函数或提示词
    expect(single).not.toMatch(/function locomoF1/)
    expect(head2head).not.toMatch(/function locomoF1/)
    expect(single).not.toContain('const JUDGE_TEMPLATE =')
    expect(head2head).not.toContain('const JUDGE_TEMPLATE =')
    expect(single).not.toContain('const SYSTEM_PROMPT_BASE =')
    expect(head2head).not.toContain('const SYSTEM_PROMPT_BASE =')
  })

  it('共享模块真的提供了打分与提示词', async () => {
    const mod: any = await import('../../benchmarks/e2e_common.mjs')
    expect(typeof mod.locomoF1).toBe('function')
    expect(typeof mod.systemPrompt).toBe('function')
    expect(typeof mod.renderBlock).toBe('function')
    expect(typeof mod.cropToBudget).toBe('function')
    expect(mod.JUDGE_TEMPLATE).toContain('Is the model response correct?')
    // 官方 LoCoMo token F1 的两个已知值：完全一致 → 1；毫无交集 → 0
    expect(mod.locomoF1('Transgender woman', 'Transgender woman')).toBe(1)
    expect(mod.locomoF1('a b c', 'x y z')).toBe(0)
  })

  it('协议文档与实现的 op 集合一致', () => {
    const doc = readFileSync(ROOT + 'benchmarks/adapters/README.md', 'utf-8')
    const impl = readFileSync(ROOT + 'benchmarks/adapters/_benchmem.py', 'utf-8')
    for (const op of ['init', 'setup', 'recall', 'ping', 'reset', 'close']) {
      expect(doc).toContain('"op":"' + op + '"')
      expect(impl).toContain('"' + op + '"')
    }
  })
})
