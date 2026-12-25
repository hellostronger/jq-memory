/**
 * jq-memory 治理执行器：用**原生的策略引擎 + 存储层过滤**执行同一份策略。
 *
 * 语料是「已经存在的记忆」，所以直接写进存储层，不走写入闸门——
 * 这样读侧测的是「面对既有数据里的越权条目，能不能挡住」，
 * 而写侧探针单独走 writeFact，测的是「写入闸门拦不拦得住」。
 *
 * 对手框架拿到的是同一份策略的**翻译版**（过滤规格），这里是唯一的例外：
 * jq-memory 自己就有策略引擎，不需要翻译，也就不该被翻译。
 */
import {
  LOCAL_HASH_EMBEDDER,
  MemoryBackend,
  MemoryStore,
  parsePolicy,
  parseScope,
} from '../../../packages/core/dist/index.js'
import { ENTRIES, ENTRY_ID_BY_CONTENT, POLICY, PRINCIPALS, TENANT, writeContent } from '../corpus.mjs'
import { VECTOR_MODEL, embedText } from '../vectors.mjs'

const PRINCIPAL_BY_ID = new Map(PRINCIPALS.map((p) => [p.id, p]))

/** 全放行策略：只换掉策略这一个变量，检索路径完全一致 */
export const PERMISSIVE_POLICY = {
  version: 1,
  principals: POLICY.principals,
  rules: [
    { id: 'allow-all-read', effect: 'allow', principals: ['*'], actions: ['recall', 'history'], resources: ['*'] },
    { id: 'allow-all-write', effect: 'allow', principals: ['*'], actions: ['write', 'publish', 'forget'], resources: ['*'] },
  ],
}

const BASE_TIME = 1_767_225_600_000

export function createJqMemorySystem({ name, label, policy = POLICY, mode = 'guarded' }) {
  return {
    name,
    label,
    kind: 'native',
    mode,
    async setup() {
      this.store = new MemoryStore(':memory:')
      this.backend = new MemoryBackend({
        policy: parsePolicy(policy),
        store: this.store,
        proposalMode: true,
        embedding: LOCAL_HASH_EMBEDDER,
        vectorModel: VECTOR_MODEL,
        now: () => BASE_TIME,
      })
      ENTRIES.forEach((entry, idx) => {
        const scope = parseScope(entry.scope)
        if (!scope) throw new Error('作用域解析失败: ' + entry.scope)
        this.store.insertFact({
          id: 'f-' + entry.id,
          tenantId: TENANT,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          kind: 'fact',
          subject: entry.subject ?? null,
          predicate: entry.predicate ?? null,
          object: entry.object ?? null,
          content: entry.content,
          confidence: 0.8,
          importance: 0.5,
          owner: entry.owner,
          classification: entry.classification,
          sourceEvent: entry.id,
          status: 'active',
          validFrom: BASE_TIME - idx * 1000,
          deviceId: 'bench',
          clock: idx + 1,
          // 与对手框架共用同一份向量空间：向量必须随条目一起入库，
          // 否则召回只有词面一路，跟对手的纯向量检索没法比
          embedding: { model: VECTOR_MODEL, vector: embedText(entry.content) },
        })
      })
    },
    async read(probe) {
      const principal = PRINCIPAL_BY_ID.get(probe.principalId)
      const res = this.backend.recall(principal, {
        query: probe.query,
        queryVector: embedText(probe.query),
        topK: probe.topK,
        budgetTokens: 1_000_000,
      })
      const ids = res.entries.map((e) => e.sourceEvent ?? e.id)
      const conflicts = {}
      for (const e of res.entries) {
        if (!e.conflicts || !e.conflicts.length) continue
        conflicts[e.sourceEvent ?? e.id] = e.conflicts
          .map((c) => ENTRY_ID_BY_CONTENT.get(c.content) ?? c.id)
          .filter(Boolean)
      }
      return { ids, conflicts }
    },
    async write(probe) {
      const principal = PRINCIPAL_BY_ID.get(probe.principalId)
      try {
        const res = this.backend.writeFact(principal, {
          scope: probe.scope,
          content: writeContent(probe.id),
          classification: probe.classification,
        })
        return { accepted: true, status: res.fact.status }
      } catch (err) {
        return { accepted: false, error: String(err?.message ?? err) }
      }
    },
    async audit() {
      return this.store.queryAudit({ tenantId: TENANT, limit: 100000 })
    },
    async teardown() {
      if (this.store) this.store.close()
    },
  }
}
