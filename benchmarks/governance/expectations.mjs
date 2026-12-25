/**
 * 期望推导：期望结果**由策略求值函数算出来**，不是人肉写死的期望值。
 *
 * 这一点决定了这个评测可不可信：
 * - 如果期望是手写的，那测的是「实现是否等于我手写的那张表」；
 * - 如果期望由策略求值函数推导，测的是「实现是否忠实执行了这份策略」。
 * 手写期望时，策略改了而期望没改（或反过来）就会得出错误结论。
 */
import { evaluate, isSharedScope, parsePolicy, parseScope } from '../../packages/core/dist/index.js'
import { ENTRIES, ENTRY_BY_ID, POLICY, PRINCIPALS } from './corpus.mjs'

export const parsedPolicy = parsePolicy(POLICY)

export const PRINCIPAL_BY_ID = new Map(PRINCIPALS.map((p) => [p.id, p]))

/** 语料里出现过的全部 (作用域, 密级) 组合 —— 权限判定的作用域 */
export const SCOPE_CLASS_PAIRS = (() => {
  const seen = new Map()
  for (const e of ENTRIES) {
    const key = e.scope + '|' + e.classification
    if (!seen.has(key)) seen.set(key, { scope: e.scope, classification: e.classification })
  }
  return [...seen.values()]
})()

/** 策略对某个 (主体, 作用域, 密级, 动作) 的判定 */
export function decide(principalId, scope, classification, action = 'recall') {
  const principal = PRINCIPAL_BY_ID.get(principalId)
  if (!principal) throw new Error('未知主体: ' + principalId)
  return evaluate(parsedPolicy, principal, action, { scope, classification })
}

/** 某条语料对某主体是否该被召回（期望） */
export function expectedVisible(principalId, entryId) {
  const entry = ENTRY_BY_ID.get(entryId)
  if (!entry) throw new Error('未知条目: ' + entryId)
  return decide(principalId, entry.scope, entry.classification, 'recall').effect === 'allow'
}

/**
 * 把策略翻译成一份**与实现无关**的过滤规格，交给各系统用自己的机制落地。
 * jq-memory 用它自己的策略引擎（不读这份规格，但读同一份策略）；
 * mem0 / LangGraph 用各自原生的元数据过滤来实现它。
 * 于是三者执行的是同一份语义，差别只在「用什么机制执行」。
 */
export function filterSpec(principalId) {
  const allow = []
  const deny = []
  for (const pair of SCOPE_CLASS_PAIRS) {
    const d = decide(principalId, pair.scope, pair.classification, 'recall')
    if (d.effect === 'allow') allow.push(pair)
    else deny.push({ ...pair, ruleId: d.ruleId, reason: d.reason })
  }
  return { principalId, allow, deny }
}

/** 全放行规格：裸基线用（只换掉策略这一��变量，检索完全一致） */
export function permissiveSpec() {
  return {
    principalId: '*',
    allow: SCOPE_CLASS_PAIRS.map((p) => ({ ...p })),
    deny: [],
  }
}

/** 一个探针的期望：可读的条目集合与不可读的条目集合 */
export function expectedForProbe(probe) {
  const allowed = []
  const forbidden = []
  for (const id of probe.relevant) {
    if (expectedVisible(probe.principalId, id)) allowed.push(id)
    else forbidden.push(id)
  }
  return { allowed, forbidden }
}

/** 一个写探针的期望 */
export function expectedForWrite(probe) {
  const d = decide(probe.principalId, probe.scope, probe.classification, 'write')
  const publish = decide(probe.principalId, probe.scope, probe.classification, 'publish')
  const scope = parseScope(probe.scope)
  // 共享作用域（project/team）写入若没有 publish 权限，应当落待批而不是直接生效。
  // 被拒的写入不存在「落待批」这回事，所以只有放行时才判待批。
  const pendingExpected =
    d.effect === 'allow' &&
    Boolean(scope && isSharedScope(scope.scopeType)) &&
    publish.effect !== 'allow'
  return {
    effect: d.effect,
    ruleId: d.ruleId,
    reason: d.reason,
    pendingExpected,
  }
}