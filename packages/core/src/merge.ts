import type { ChangeRecord, Fact } from './types.js'
import type { Store } from './store.js'

/**
 * 多端合并内核。
 *
 * 文件导入、在线推送、在线拉取本质是同一件事：把另一份副本的变更并进来。
 * 三条路径共用这一份代码，裁决规则也就只有一套。
 *
 * 裁决规则：版本序最大者胜（LWW）。
 *   版本序 = (clock, deviceId)：clock 大者新；clock 相同则 deviceId 字典序大者新。
 *   落败的一方不删除，降级成历史（写 valid_to），与项目既有「旧值不删只封口」一致。
 *
 * 这个模块只管数据，不碰权限：授权由调用方（服务端端点）在合并前逐条判定。
 */

export interface VersionStamp {
  clock: number
  deviceId: string
}

/** 比较两个版本：a 更新返回 1，a 更旧返回 -1，完全相同返回 0 */
export function compareVersion(a: VersionStamp, b: VersionStamp): number {
  if (a.clock !== b.clock) return a.clock > b.clock ? 1 : -1
  if (a.deviceId === b.deviceId) return 0
  return a.deviceId > b.deviceId ? 1 : -1
}

export type MergeOutcome =
  /** 远端版本胜出，已写入本地 */
  | 'applied'
  /** 本地版本更新或相同，远端变更被丢弃 */
  | 'kept_local'
  /** 远端这条是删除 */
  | 'deleted'
  /** 远端版本胜出，同时顶掉了本地当前值 */
  | 'conflict_resolved'
  /** 记录本身不合法或已失效 */
  | 'skipped'

export interface MergeResult {
  outcome: MergeOutcome
  factId: string
  /** 被顶掉的本地当前值 */
  supersededId?: string | null
  reason: string
}

export interface MergeOptions {
  /** 本副本的设备标识；用于版本序 tie-break */
  localDeviceId?: string
  /** 合并时间戳（便于测试注入） */
  now?: () => number
}

function stampOf(fact: Fact): VersionStamp {
  return { clock: fact.clock ?? 0, deviceId: fact.deviceId ?? '' }
}

/**
 * 把一条变更并进本地存储。
 *
 * 关键约束：同一 (tenant, scope, subject, predicate) 只能有一条当前有效。
 * 所以远端版本胜出时，先把本地当前值封口，再落远端版本，顺序不能反——
 * 反了会撞 one_current_fact 唯一索引。
 */
export function mergeRecord(
  store: Store,
  record: ChangeRecord,
  options: MergeOptions = {},
): MergeResult {
  const now = options.now ?? (() => Date.now())

  if (record.op === 'delete') {
    const local = store.getFact(record.factId, record.tenantId)
    if (!local) return { outcome: 'skipped', factId: record.factId, reason: '本地没有这条' }
    const cmp = compareVersion({ clock: record.clock, deviceId: record.deviceId }, stampOf(local))
    if (cmp <= 0) {
      return { outcome: 'kept_local', factId: record.factId, reason: '本地版本不旧于远端' }
    }
    const deleted = store.softDelete(record.factId, now(), record.tenantId)
    if (!deleted) {
      return { outcome: 'skipped', factId: record.factId, reason: '删除失败' }
    }
    return { outcome: 'deleted', factId: record.factId, reason: '已按远端版本删除' }
  }

  const incoming = record.fact
  if (!incoming) {
    return { outcome: 'skipped', factId: record.factId, reason: 'upsert 缺少条目内容' }
  }

  // 同 id 已存在：比版本序决定是覆盖还是丢弃
  const sameId = store.getFact(incoming.id, record.tenantId)
  if (sameId) {
    const cmp = compareVersion(
      { clock: record.clock, deviceId: record.deviceId },
      stampOf(sameId),
    )
    if (cmp <= 0) {
      return { outcome: 'kept_local', factId: incoming.id, reason: '本地版本不旧于远端' }
    }
  }

  const hasSubject = Boolean(incoming.subject && incoming.predicate)
  const current = hasSubject
    ? store.findCurrentFact(
        record.tenantId,
        incoming.scopeType,
        incoming.scopeId,
        incoming.subject!,
        incoming.predicate!,
      )
    : null

  // 当前值存在且不是同一条：按版本序裁决
  if (current && current.id !== incoming.id) {
    const cmp = compareVersion(
      { clock: record.clock, deviceId: record.deviceId },
      stampOf(current),
    )
    if (cmp <= 0) {
      // 本地更新：远端这条降级成历史留痕，不进当前视图
      store.insertFact({
        id: incoming.id,
        tenantId: incoming.tenantId,
        scopeType: incoming.scopeType,
        scopeId: incoming.scopeId,
        kind: incoming.kind,
        subject: incoming.subject ?? null,
        predicate: incoming.predicate ?? null,
        object: incoming.object ?? null,
        content: incoming.content,
        confidence: incoming.confidence,
        importance: incoming.importance,
        owner: incoming.owner,
        classification: incoming.classification,
        sourceSession: incoming.sourceSession ?? null,
        sourceEvent: incoming.sourceEvent ?? null,
        status: incoming.status,
        validFrom: incoming.validFrom ?? now(),
        validTo: now(),
        supersededBy: current.id,
        deviceId: incoming.deviceId ?? '',
        clock: incoming.clock ?? record.clock,
      })
      return {
        outcome: 'kept_local',
        factId: incoming.id,
        supersededId: null,
        reason: '本地当前值版本更新，远端降级为历史',
      }
    }
    // 远端胜出：先封口本地当前值，再落远端版本（顺序反了会撞唯一索引）
    store.supersede(current.id, now(), incoming.id)
    const fact = store.insertFact({
      id: incoming.id,
      tenantId: incoming.tenantId,
      scopeType: incoming.scopeType,
      scopeId: incoming.scopeId,
      kind: incoming.kind,
      subject: incoming.subject ?? null,
      predicate: incoming.predicate ?? null,
      object: incoming.object ?? null,
      content: incoming.content,
      confidence: incoming.confidence,
      importance: incoming.importance,
      owner: incoming.owner,
      classification: incoming.classification,
      sourceSession: incoming.sourceSession ?? null,
      sourceEvent: incoming.sourceEvent ?? null,
      status: incoming.status,
      validFrom: incoming.validFrom ?? now(),
      deviceId: incoming.deviceId ?? '',
      clock: incoming.clock ?? record.clock,
    })
    return {
      outcome: 'conflict_resolved',
      factId: fact.id,
      supersededId: current.id,
      reason: '远端版本更新，顶替本地当前值',
    }
  }

  // 没有冲突：直接落库（同 id 已存在时走覆盖）
  if (sameId) {
    const updated = store.updateFact(
      incoming.id,
      {
        content: incoming.content,
        object: incoming.object ?? null,
        confidence: incoming.confidence,
        importance: incoming.importance,
        classification: incoming.classification,
        status: incoming.status,
        clock: incoming.clock ?? record.clock,
        deviceId: incoming.deviceId ?? record.deviceId,
      },
      undefined,
      record.tenantId,
    )
    if (!updated) {
      return { outcome: 'skipped', factId: incoming.id, reason: '覆盖失败' }
    }
    return { outcome: 'applied', factId: incoming.id, reason: '按远端版本覆盖' }
  }

  const fact = store.insertFact({
    id: incoming.id,
    tenantId: incoming.tenantId,
    scopeType: incoming.scopeType,
    scopeId: incoming.scopeId,
    kind: incoming.kind,
    subject: incoming.subject ?? null,
    predicate: incoming.predicate ?? null,
    object: incoming.object ?? null,
    content: incoming.content,
    confidence: incoming.confidence,
    importance: incoming.importance,
    owner: incoming.owner,
    classification: incoming.classification,
    sourceSession: incoming.sourceSession ?? null,
    sourceEvent: incoming.sourceEvent ?? null,
    status: incoming.status,
    validFrom: incoming.validFrom ?? now(),
    deviceId: incoming.deviceId ?? '',
    clock: incoming.clock ?? record.clock,
  })
  return { outcome: 'applied', factId: fact.id, reason: '新增' }
}

/**
 * 批量应用变更：合并数据 + 记入本地变更底账。
 *
 * markSynced 的语义：
 *   - false（文件导入 / 本地写入）：这些变更还没到服务端，要进待推送队列；
 *   - true（从服务端拉来）：服务端已经有了，不用再推回去，避免回环。
 */
export function applyRecords(
  store: Store,
  records: ChangeRecord[],
  options: MergeOptions & { markSynced?: boolean } = {},
): MergeResult[] {
  const out: MergeResult[] = []
  const markSynced = options.markSynced ?? false
  for (const record of records) {
    const result = mergeRecord(store, record, options)
    const touched =
      result.outcome === 'applied' ||
      result.outcome === 'conflict_resolved' ||
      result.outcome === 'deleted'
    if (touched) {
      const fact = store.getFact(record.factId, record.tenantId)
      if (fact) {
        store.appendChange(
          {
            tenantId: record.tenantId,
            principal: record.principal,
            deviceId: record.deviceId,
            clock: record.clock,
            op: result.outcome === 'deleted' ? 'delete' : 'upsert',
            factId: record.factId,
            fact: result.outcome === 'deleted' ? null : fact,
            at: fact.updatedAt,
          },
          markSynced,
        )
      }
    }
    out.push(result)
  }
  return out
}

/** 批量合并：逐条应用，返回每条的结果 */
export function mergeRecords(
  store: Store,
  records: ChangeRecord[],
  options: MergeOptions = {},
): MergeResult[] {
  const out: MergeResult[] = []
  for (const record of records) {
    out.push(mergeRecord(store, record, options))
  }
  return out
}
