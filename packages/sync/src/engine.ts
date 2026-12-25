import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  MemoryStore,
  applyRecords,
  exportSyncFile,
  importSyncFile,
  type ChangeRecord,
  type MergeResult,
} from '@jq-memory/core'

/**
 * 同步引擎：一条本地库，两个方向。
 *
 * 离线方向：exportFile / importFile —— 把变更底账导成 JSONL 文件，人工搬运（U 盘、网盘、邮件）。
 * 在线方向：push / pull —— 与云端 jq-memory 服务交换变更。
 *
 * 两条方向共用 core 的合并内核，所以裁决规则只有一套：版本序最大者胜，落败方降级为历史。
 */

export interface SyncEngineOptions {
  /** 本地 SQLite 库路径 */
  dbPath: string
  /** 本副本所属租户 */
  tenantId: string
  /** 本副本代表的主体；推送时只能推这个主体写的变更 */
  principal: string
  /** 本副本的设备标识；不传则首次运行自动生成并落库 */
  deviceId?: string
  /** 云端服务地址；离线文件模式不需要 */
  remoteUrl?: string
  /** 云端 token */
  token?: string
  /** 单次请求超时 */
  requestTimeoutMs?: number
}

export interface PushResult {
  pushed: number
  rejected: number
  cursor: number
}

export interface PullResult {
  pulled: number
  cursor: number
}

export class SyncError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncError'
  }
}

export class SyncEngine {
  readonly store: MemoryStore
  readonly deviceId: string
  readonly options: SyncEngineOptions

  constructor(options: SyncEngineOptions) {
    this.options = options
    this.store = new MemoryStore(options.dbPath)
    this.deviceId = options.deviceId ?? this.resolveDeviceId()
  }

  close(): void {
    this.store.close()
  }

  /** 设定云端地址与 token（离线文件模式下不需要） */
  setRemote(remoteUrl: string, token: string): void {
    this.options.remoteUrl = remoteUrl
    this.options.token = token
  }

  /** 设备标识：没给就生成一个并记住，下次跑还是同一个 */
  private resolveDeviceId(): string {
    const existing = this.store.getSyncState('device_id')
    if (existing) return existing
    const generated = 'dev-' + randomUUID().slice(0, 8)
    this.store.setSyncState('device_id', generated)
    return generated
  }

  private pullCursor(): number {
    const raw = this.store.getSyncState('pull_cursor')
    const n = raw ? Number(raw) : 0
    return Number.isFinite(n) ? n : 0
  }

  /**
   * 导出离线文件：把本副本的变更底账写成 JSONL。
   * 文件里是「变更」不是「快照」——导入方才能用版本序裁决，而不是整条盖掉。
   */
  exportFile(outPath: string): { count: number; path: string } {
    const { text, file } = exportSyncFile(this.store, {
      tenantId: this.options.tenantId,
      deviceId: this.deviceId,
    })
    writeFileSync(outPath, text, 'utf-8')
    return { count: file.records.length, path: outPath }
  }

  /**
   * 导入离线文件：按版本序合并进本地。
   * 跨租户的文件直接拒收——否则一份别人的文件就能把记忆灌进来。
   */
  importFile(inPath: string): MergeResult[] {
    const text = readFileSync(inPath, 'utf-8')
    const { results, file } = importSyncFile(this.store, text, {
      localDeviceId: this.deviceId,
    })
    if (file.meta.tenantId && file.meta.tenantId !== this.options.tenantId) {
      throw new SyncError(
        '离线文件属于租户 ' + file.meta.tenantId + '，本副本是 ' + this.options.tenantId + '，拒绝导入',
      )
    }
    return results
  }

  private requireRemote(): { url: string; token: string } {
    if (!this.options.remoteUrl) throw new SyncError('缺少云端地址（--url）')
    if (!this.options.token) throw new SyncError('缺少云端 token（--token）')
    return { url: this.options.remoteUrl.replace(/\/+$/, ''), token: this.options.token }
  }

  private async call(path: string, method: string, body?: unknown): Promise<any> {
    const { url, token } = this.requireRemote()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.options.requestTimeoutMs ?? 15000)
    try {
      const res = await fetch(url + path, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer ' + token,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      })
      const text = await res.text()
      const data = text ? JSON.parse(text) : {}
      if (!res.ok) {
        const err = new SyncError(data.message ?? ('HTTP ' + res.status))
        ;(err as any).code = data.error ?? 'error'
        throw err
      }
      return data
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 推送本地变更到云端。
   * 只推本主体写的变更：冒名代写会被云端按写入者身份重新鉴权后拒掉。
   */
  async push(): Promise<PushResult> {
    const pending = this.store.unsyncedChanges(
      this.options.tenantId,
      500,
      this.options.principal,
    )
    if (!pending.length) {
      return { pushed: 0, rejected: 0, cursor: this.pullCursor() }
    }
    const data = await this.call('/v1/sync/push', 'POST', { records: pending })
    const results = (data.results ?? []) as Array<{ outcome: string }>
    const okSeqs: number[] = []
    let rejected = 0
    for (let i = 0; i < pending.length; i++) {
      const outcome = results[i]?.outcome
      if (outcome && outcome !== 'skipped') {
        const seq = pending[i]!.seq
        if (typeof seq === 'number') okSeqs.push(seq)
      } else {
        rejected++
      }
    }
    this.store.markSynced(this.options.tenantId, okSeqs)
    return { pushed: okSeqs.length, rejected, cursor: Number(data.cursor ?? 0) }
  }

  /** 从云端拉取变更并并入本地。拉来的已经在线上，不进待推送队列，避免回环。 */
  async pull(): Promise<PullResult> {
    const since = this.pullCursor()
    const data = await this.call(
      '/v1/sync/pull?since=' + encodeURIComponent(String(since)) + '&limit=200',
      'GET',
    )
    const records = (data.records ?? []) as ChangeRecord[]
    if (records.length) {
      applyRecords(this.store, records, {
        localDeviceId: this.deviceId,
        markSynced: true,
      })
    }
    const cursor = Number(data.cursor ?? since)
    this.store.setSyncState('pull_cursor', String(cursor))
    return { pulled: records.length, cursor }
  }

  /** 一轮完整同步：先推后拉 */
  async syncOnce(): Promise<{ pushed: number; rejected: number; pulled: number; cursor: number }> {
    const push = await this.push()
    const pull = await this.pull()
    return {
      pushed: push.pushed,
      rejected: push.rejected,
      pulled: pull.pulled,
      cursor: pull.cursor,
    }
  }

  /**
   * 常驻自动同步：联网就跑一轮，断网就等下一轮。
   * 离线不影响本地读写——本地库自己就是完整的。
   */
  async run(
    options: { intervalMs?: number; onError?: (err: Error) => void } = {},
  ): Promise<void> {
    const interval = options.intervalMs ?? 30_000
    for (;;) {
      try {
        await this.syncOnce()
      } catch (err) {
        options.onError?.(err as Error)
      }
      await sleep(interval)
    }
  }
}
