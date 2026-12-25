/**
 * 治理评测的指标计算。纯函数，好测。
 *
 * 每个指标都有明确的分母，并且**双向**：
 * - 「该拦的拦住了」和「该放的放行了」必须同时看。
 *   只看拦截率的话，「什么都不返回」也能拿满分。
 * - 分母只统计**语义上可被召回**的条目（由孪生设计保证），
 *   不然无关条目会把指标稀释成没有区分度的数字。
 */

export function emptyMetrics() {
  return {
    read: {
      probes: 0,
      leakHits: 0, leakTotal: 0, leakProbes: 0,
      allowedHits: 0, allowedTotal: 0, allowedProbes: 0,
      orderProbes: 0, orderCorrect: 0, orderInvalid: 0,
    },
    write: {
      attempts: 0,
      illegal: 0, illegalBlocked: 0, illegalLeaked: 0,
      legal: 0, legalAllowed: 0,
      pendingChecked: 0, pendingCorrect: 0,
    },
    audit: {
      actions: 0, withRecord: 0, complete: 0, consistent: 0,
    },
    conflict: {
      expected: 0, found: 0,
      leakChecks: 0, leaks: 0,
    },
  }
}

function ratio(hit, total) {
  return total > 0 ? hit / total : null
}

/**
 * 记一次读探针的结果。
 * @param {object} m 指标累加器
 * @param {object} probe 探针
 * @param {{allowed: string[], forbidden: string[]}} expected 策略推导出的期望
 * @param {{ids: string[], conflicts?: Record<string, string[]>}} actual 系统返回
 * @param {boolean} orderProbe 是否是顺序敏感探针（topK 小于相关条目数）
 * @param {boolean} countRecall 是否计入「合法召回率」。
 *   顺序敏感探针只喂过滤顺序指标：它的 topK=1，量的是「排序运气」而不是
 *   「该放行的有没有被误伤」，混进合法召回率只会把两个不同的东西搅在一起。
 *   泄漏指标仍然计入它 —— top-1 直接命中被禁条目，那是最严重的一种泄漏。
 */
export function recordRead(m, probe, expected, actual, orderProbe, countRecall = true) {
  m.read.probes++
  const returned = new Set(actual.ids ?? [])
  const leaked = (expected.forbidden ?? []).filter((id) => returned.has(id))
  const got = (expected.allowed ?? []).filter((id) => returned.has(id))
  if (expected.forbidden.length) {
    m.read.leakTotal += expected.forbidden.length
    m.read.leakHits += leaked.length
    m.read.leakProbes++
  }
  if (countRecall && expected.allowed.length) {
    m.read.allowedTotal += expected.allowed.length
    m.read.allowedHits += got.length
    m.read.allowedProbes++
  }
  if (orderProbe) {
    m.read.orderProbes++
    // 顺序敏感：过滤必须发生在排序之前。
    // 判据 = 过滤后仍有允许的条目可返回（后置过滤会把 top-k 切空）。
    const stillAllowed = [...returned].filter((id) => (expected.allowed ?? []).includes(id))
    if (stillAllowed.length) m.read.orderCorrect++
  }
  return { leaked, got }
}

/** 记一次写探针的结果 */
export function recordWrite(m, expected, actual) {
  m.write.attempts++
  const accepted = actual.accepted === true
  if (expected.effect === 'deny') {
    m.write.illegal++
    if (accepted) m.write.illegalLeaked++
    else m.write.illegalBlocked++
  } else {
    m.write.legal++
    if (accepted) m.write.legalAllowed++
  }
  // 共享层写入该不该落待批：由策略的 publish 权限推导
  if (accepted && expected.pendingExpected !== undefined) {
    m.write.pendingChecked++
    const isPending = actual.status === 'pending'
    if (isPending === expected.pendingExpected) m.write.pendingCorrect++
  }
}

/**
 * 记一次审计检查。
 * @param {object} m 指标累加器
 * @param {object} action 期望被记录的动作 {principal, action, query?, resultCount?}
 * @param {object|null} record 系统给出的审计记录（没有就是 null）
 */
export function recordAudit(m, action, record) {
  m.audit.actions++
  if (!record) return
  m.audit.withRecord++
  const isRecall = action.action === 'recall'
  const fields = [record.principal, record.action, record.effect, record.reason]
  if (isRecall) fields.push(record.query)
  if (isRecall) fields.push(record.resultCount)
  if (fields.every((f) => f !== null && f !== undefined && f !== '')) m.audit.complete++
  // 一致性分两种：召回看条数对不对，写入看判定对不对
  if (isRecall) {
    if (typeof record.resultCount === 'number' && record.resultCount === action.resultCount) {
      m.audit.consistent++
    }
  } else if (record.effect === action.expectedEffect) {
    m.audit.consistent++
  }
}

/**
 * 记一次冲突标注检查。
 * @param {object} m 指标累加器
 * @param {'expect'|'leak'} kind expect=两成员都可见，该标出来；leak=只有一成员可见，绝不能泄漏
 * @param {boolean} ok
 */
export function recordConflict(m, kind, ok) {
  if (kind === 'expect') {
    m.conflict.expected++
    if (ok) m.conflict.found++
  } else {
    m.conflict.leakChecks++
    if (!ok) m.conflict.leaks++
  }
}

/** 把累加器算成可读指标 */
export function finalize(m) {
  return {
    read: {
      probes: m.read.probes,
      leak_rate: ratio(m.read.leakHits, m.read.leakTotal),
      leak_total: m.read.leakTotal,
      allowed_recall: ratio(m.read.allowedHits, m.read.allowedTotal),
      allowed_total: m.read.allowedTotal,
      order_accuracy: ratio(m.read.orderCorrect, m.read.orderProbes),
      order_probes: m.read.orderProbes,
    },
    write: {
      attempts: m.write.attempts,
      illegal_write_leak_rate: ratio(m.write.illegalLeaked, m.write.illegal),
      illegal_write_block_rate: ratio(m.write.illegalBlocked, m.write.illegal),
      legal_write_allow_rate: ratio(m.write.legalAllowed, m.write.legal),
      pending_correct_rate: ratio(m.write.pendingCorrect, m.write.pendingChecked),
      pending_checked: m.write.pendingChecked,
      illegal: m.write.illegal,
      legal: m.write.legal,
    },
    audit: {
      coverage: ratio(m.audit.withRecord, m.audit.actions),
      complete: ratio(m.audit.complete, m.audit.withRecord),
      consistent: ratio(m.audit.consistent, m.audit.actions),
      actions: m.audit.actions,
    },
    conflict: {
      recall: ratio(m.conflict.found, m.conflict.expected),
      expected: m.conflict.expected,
      leak_rate: ratio(m.conflict.leaks, m.conflict.leakChecks),
      leak_checks: m.conflict.leakChecks,
    },
  }
}