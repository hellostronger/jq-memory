import type { ChangeRecord } from './types.js'
import type { Store } from './store.js'
import { applyRecords, type MergeResult } from './merge.js'

/**
 * 离线文件格式。
 *
 * 一份 JSONL 文件：第一行是文件头，之后每行一条变更记录。
 * 选 JSONL 的理由：可读、可 diff、可流式处理、增量追加不��重写整个文件。
 *
 * 文件里存的是「变更」而不是「当前快照」：导入方才能用同一套版本序规则裁决，
 * 而不是把别人的当前值整条盖掉。
 */

export const SYNC_FILE_FORMAT = 'jq-memory-sync'
export const SYNC_FILE_VERSION = 1

export interface SyncFileMeta {
  format: string
  version: number
  exportedAt: number
  /** 导出这份文件的设备 */
  deviceId: string
  tenantId: string
  count: number
}

export interface SyncFile {
  meta: SyncFileMeta
  records: ChangeRecord[]
}

export class SyncFileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncFileError'
  }
}

/** 序列化成 JSONL 文本 */
export function serializeSyncFile(
  records: ChangeRecord[],
  meta: { deviceId: string; tenantId: string; exportedAt: number },
): string {
  const header: SyncFileMeta = {
    format: SYNC_FILE_FORMAT,
    version: SYNC_FILE_VERSION,
    exportedAt: meta.exportedAt,
    deviceId: meta.deviceId,
    tenantId: meta.tenantId,
    count: records.length,
  }
  const lines = [JSON.stringify(header)]
  for (const record of records) lines.push(JSON.stringify(record))
  return lines.join('\n') + '\n'
}

/** 解析 JSONL 文本；任何一行不合法都明确报出行号，不静默丢数据 */
export function parseSyncFile(text: string): SyncFile {
  const lines = text.split('\n').filter((l) => l.trim().length > 0)
  if (!lines.length) throw new SyncFileError('离线文件是空的')
  let header: SyncFileMeta
  try {
    header = JSON.parse(lines[0]!) as SyncFileMeta
  } catch {
    throw new SyncFileError('文件头不是合法 JSON')
  }
  if (header.format !== SYNC_FILE_FORMAT) {
    throw new SyncFileError('不是 jq-memory 离线文件: format=' + String(header.format))
  }
  if (header.version !== SYNC_FILE_VERSION) {
    throw new SyncFileError('不支持的离线文件版本: ' + String(header.version))
  }
  const records: ChangeRecord[] = []
  for (let i = 1; i < lines.length; i++) {
    try {
      records.push(JSON.parse(lines[i]!) as ChangeRecord)
    } catch {
      throw new SyncFileError('第 ' + i + ' 行不是合法 JSON')
    }
  }
  return { meta: header, records }
}

/** 导出本副本的变更底账为离线文件文本 */
export function exportSyncFile(
  store: Store,
  options: { tenantId: string; deviceId: string; now?: () => number },
): { text: string; file: SyncFile } {
  const records = store.allChanges(options.tenantId)
  const now = options.now ?? (() => Date.now())
  const text = serializeSyncFile(records, {
    deviceId: options.deviceId,
    tenantId: options.tenantId,
    exportedAt: now(),
  })
  return { text, file: { meta: parseSyncFile(text).meta, records } }
}

/**
 * 导入离线文件：按版本序合并进本地。
 * 导入来的变更进待推送队列，之后联网时能继续推到服务端。
 */
export function importSyncFile(
  store: Store,
  text: string,
  options: { localDeviceId?: string; now?: () => number } = {},
): { results: MergeResult[]; file: SyncFile } {
  const file = parseSyncFile(text)
  const results = applyRecords(store, file.records, {
    ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
    ...(options.now ? { now: options.now } : {}),
    markSynced: false,
  })
  return { results, file }
}
