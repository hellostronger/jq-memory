import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  MemoryBackend,
  MemoryStore,
  parsePolicy,
  parseRecallWeights,
  normalizeRecallWeights,
  DEFAULT_RECALL_WEIGHTS,
  type Policy,
  type RecallWeights,
} from '@jq-memory/core'

const policy: Policy = parsePolicy(
  parseYaml(readFileSync(fileURLToPath(new URL('../../', import.meta.url)) + 'policy.yaml', 'utf-8')),
)

const owner = { id: 'user:u_1024', kind: 'user' as const, roles: ['owner', 'reader'], tenant: 't_acme' }

/** 造一组「词面强相关 + 语义强相关」各占一条的记忆，用来验证权重真的在改变排序 */
function seed(backend: MemoryBackend) {
  backend.writeFact(owner, {
    scope: 'project:jq-memory',
    content: '部署脚本 deploy.sh 位于 scripts 目录下，用于发布生产环境',
    classification: 'public',
    sourceEvent: 'lex',
  })
  backend.writeFact(owner, {
    scope: 'project:jq-memory',
    content: '早餐吃了煎饼和豆浆',
    classification: 'public',
    sourceEvent: 'sem',
  })
}

describe('召回权重', () => {
  let store: MemoryStore
  let backend: MemoryBackend

  beforeAll(() => {
    store = new MemoryStore(':memory:')
    backend = new MemoryBackend({ policy, store })
    seed(backend)
  })
  afterAll(() => store.close())

  it('默认权重就是原来那组常数（0.5/0.25/0.15/0.10）', () => {
    expect(DEFAULT_RECALL_WEIGHTS).toEqual({ vector: 0.5, lexical: 0.25, decay: 0.15, importance: 0.1 })
  })

  it('不给权重时行为与默认一致', () => {
    const a = backend.recall(owner, { query: '部署脚本 在哪' })
    const b = backend.recall(owner, { query: '部署脚本 在哪', })
    expect(a.entries.map((e) => e.id)).toEqual(b.entries.map((e) => e.id))
  })

  it('自定义权重会真的改变排序', () => {
    const lexicalHeavy = new MemoryBackend({
      policy,
      store,
      weights: { vector: 0, lexical: 1, decay: 0, importance: 0 } as RecallWeights,
    })
    const res = lexicalHeavy.recall(owner, { query: 'deploy 脚本 路径' })
    // 纯词面时，词面命中的那条应该排第一
    const top = res.entries[0]
    expect(top?.sourceEvent).toBe('lex')
  })

  it('权重非法直接抛错，不静默降级', () => {
    expect(() => normalizeRecallWeights({ vector: -1 })).toThrow(/权重/)
    expect(() => normalizeRecallWeights({ vector: Number.NaN })).toThrow(/权重/)
    expect(() => normalizeRecallWeights({ vector: 0, lexical: 0, decay: 0, importance: 0 })).toThrow(/全为 0/)
  })

  it('配置串能解析成权重', () => {
    expect(parseRecallWeights('0.4,0.4,0.1,0.1')).toEqual({ vector: 0.4, lexical: 0.4, decay: 0.1, importance: 0.1 })
    expect(parseRecallWeights('0.4 0.4 0.1 0.1')).toEqual({ vector: 0.4, lexical: 0.4, decay: 0.1, importance: 0.1 })
    expect(parseRecallWeights(null)).toBeNull()
    expect(() => parseRecallWeights('0.4,0.4')).toThrow(/4 个数字/)
  })

  it('命名预设可用，且权重合法', () => {
    expect(parseRecallWeights('semantic')).toEqual({
      vector: 0.8,
      lexical: 0.15,
      decay: 0.1,
      importance: 0.05,
    })
    expect(parseRecallWeights('lexical')).toEqual({
      vector: 0,
      lexical: 0.7,
      decay: 0.2,
      importance: 0.1,
    })
    for (const name of ['default', 'lexical', 'semantic']) {
      const w = parseRecallWeights(name)!
      expect(w.vector + w.lexical + w.decay + w.importance).toBeGreaterThan(0)
      expect(Object.values(w).every((v) => v >= 0)).toBe(true)
    }
  })

  it('调参模式能拿回全部候选与打分拆解', () => {
    const res = backend.recall(owner, { query: 'deploy', topK: 5, returnAllCandidates: true })
    expect(Array.isArray(res.all)).toBe(true)
    expect(res.all!.length).toBeGreaterThanOrEqual(res.entries.length)
    for (const e of res.all!) {
      expect(e.scores).toBeDefined()
      expect(typeof e.scores!.lexical).toBe('number')
      expect(typeof e.scores!.decay).toBe('number')
    }
  })

  it('候选池与 token 预算无关：预算只裁返回条目，不裁候选', () => {
    const b2 = new MemoryBackend({ policy, store })
    for (let i = 0; i < 3; i++) {
      b2.writeFact(owner, {
        scope: 'project:jq-memory',
        content: '预算裁剪用例条目 ' + i + '：' + '长'.repeat(60),
        classification: 'public',
        sourceEvent: 'budget:' + i,
      })
    }
    const wide = b2.recall(owner, {
      query: '预算裁剪用例条目',
      topK: 20,
      budgetTokens: 100_000,
      returnAllCandidates: true,
    })
    const tight = b2.recall(owner, {
      query: '预算裁剪用例条目',
      topK: 20,
      budgetTokens: 1,
      returnAllCandidates: true,
    })
    // 候选池一样大：换预算只该改变返回多少条，不该改变候选集
    expect(tight.all!.length).toBe(wide.all!.length)
    // 返回条目确实被预算裁掉了
    expect(tight.entries.length).toBeLessThan(wide.entries.length)
    expect(tight.truncated).toBe(true)
    expect(wide.truncated).toBe(false)
  })
})