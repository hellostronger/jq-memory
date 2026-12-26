#!/usr/bin/env node
/**
 * 会话层记忆的生命周期回收——按 scope 退役。
 *
 * 为什么不用 TTL：
 * TTL 按墙钟时间过期，会误伤「隔几天回来继续同一场对话」——dsh 的会话是持久的，
 * session id 永不变，同一场对话第二天、第三天还是同一把作用域键，记忆理应还在。
 * TTL 只能当兜底，不能当隔离机制；隔离靠 scope 键本身。
 *
 * 回收的单位是 scope：
 *   会话目录还在 → 这个 scope 还活着 → 条目留着（隔几天回来照样读得到）
 *   会话被删了   → 这个 scope 退役 → POST /v1/scopes/:scope/retire 一次性清掉
 *                  （服务端判策略、写审计；这里不偷偷删库）
 *
 * 用法：
 *   node packages/server/scripts/gc-session-memories.mjs [--dry-run]
 *     [--base-url http://127.0.0.1:8790] [--token tok_auditor]
 *     [--db .git/dsh-test.db] [--dsh-home %USERPROFILE%\.dsh] [--grace-hours 24]
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) continue
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else { out[key] = next; i++ }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const baseUrl = String(args['base-url'] || 'http://127.0.0.1:8790').replace(/\/+$/, '')
const token = String(args.token || process.env.JQ_MEMORY_AUDIT_TOKEN || 'tok_auditor')
const dbPath = path.resolve(String(args.db || '.git/dsh-test.db'))
const dshHome = String(args['dsh-home'] || path.join(os.homedir(), '.dsh'))
const graceHours = Number(args['grace-hours'] ?? 24)
const dryRun = Boolean(args['dry-run'])

/** dsh 里还活着的会话 id：会话目录还在，这场对话就还算存在。 */
function liveSessionIds(root) {
  const ids = new Set()
  const sessionsRoot = path.join(root, 'sessions')
  let workspaces = []
  try {
    workspaces = fs.readdirSync(sessionsRoot, { withFileTypes: true }).filter((d) => d.isDirectory())
  } catch {
    return ids
  }
  for (const ws of workspaces) {
    let entries = []
    try {
      entries = fs.readdirSync(path.join(sessionsRoot, ws.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (/^session-[0-9a-fA-F-]+$/.test(entry.name)) ids.add(entry.name)
    }
  }
  return ids
}

/** 只读地列出库里的会话层条目。 */
async function readSessionFacts(file) {
  let DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch (err) {
    throw new Error('node:sqlite 不可用（需要 Node >= 22.5）: ' + err.message)
  }
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
  } catch {
    db = new DatabaseSync(file)
  }
  try {
    return db
      .prepare(
        "SELECT id, scope_type, scope_id, source_session, created_at FROM memory" +
          " WHERE scope_type = 'session' AND deleted_at IS NULL",
      )
      .all()
  } finally {
    db.close()
  }
}

/** 让服务端把这个 scope 退役：一次判定、一次审计、一次清理。 */
async function retireScope(scopeKey) {
  const res = await fetch(baseUrl + '/v1/scopes/' + encodeURIComponent(scopeKey) + '/retire', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: '{}',
  })
  const text = await res.text()
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 160))
  try {
    return JSON.parse(text)
  } catch {
    return { scope: scopeKey, retired: 0 }
  }
}

const live = liveSessionIds(dshHome)
const rows = await readSessionFacts(dbPath)
const now = Date.now()
const dead = new Map()
let kept = 0
let grace = 0
for (const row of rows) {
  const sessionId = row.scope_id || row.source_session || ''
  if (!sessionId) continue
  if (live.has(sessionId)) {
    kept += 1
    continue
  }
  const ageHours = (now - (row.created_at || 0)) / 3600000
  if (ageHours < graceHours) {
    // 刚创建的会话目录可能还没落盘，给一段宽限期，避免误删新会话的记忆
    grace += 1
    continue
  }
  const scopeKey = row.scope_type + ':' + sessionId
  const bucket = dead.get(scopeKey) || { count: 0 }
  bucket.count += 1
  dead.set(scopeKey, bucket)
}

let retired = 0
const failures = []
for (const [scopeKey, bucket] of dead) {
  if (dryRun) {
    retired += bucket.count
    continue
  }
  try {
    const res = await retireScope(scopeKey)
    retired += Number(res?.retired ?? bucket.count)
  } catch (err) {
    failures.push(scopeKey + ': ' + err.message)
  }
}

console.log(
  '[jq-memory-gc] 会话层条目 ' + rows.length +
    ' 条：活会话保留 ' + kept +
    '，宽限期内跳过 ' + grace +
    '，退役 scope ' + dead.size +
    ' 个 / 条目 ' + retired +
    '（' + (dryRun ? 'dry-run' : '已软删') + '）' +
    (failures.length ? '，失败 ' + failures.length : ''),
)
for (const f of failures) console.log('[jq-memory-gc] 失败 ' + f)
