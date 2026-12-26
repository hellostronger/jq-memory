import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type {
  AuditRecord,
  ChangeRecord,
  Classification,
  Credential,
  Fact,
  FactStatus,
  RecallFilter,
  ScopeType,
} from './types.js'
import { cosineSimilarity, decodeVector, encodeVector } from './embedding.js'

/**
 * SQLite 存储层。
 *
 * 关键设计：
 * - 部分唯一索引 one_current_fact 锁住"同一主体同一谓词只有一条当前有效"，
 *   旧值不物理删除，只写 valid_to / superseded_by 退场；
 * - 权限与失效过滤写进同一条 SQL 的 WHERE，绝不先 top-k 再在应用层筛。
 */

/** node:sqlite 的语句类型只接受 SQLInputValue，这里放宽成 unknown 以便统一传参 */
interface Stmt {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS memory (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  scope_type      TEXT NOT NULL,
  scope_id        TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'fact',
  subject         TEXT,
  predicate       TEXT,
  object          TEXT,
  content         TEXT NOT NULL,
  confidence      REAL DEFAULT 0.6,
  importance      REAL DEFAULT 0.5,
  owner           TEXT NOT NULL,
  classification  TEXT DEFAULT 'internal',
  source_session  TEXT,
  source_event    TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  valid_from      INTEGER,
  valid_to        INTEGER,
  superseded_by   TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  deleted_at      INTEGER,
  device_id       TEXT NOT NULL DEFAULT '',
  clock           INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS one_current_fact
  ON memory (tenant_id, scope_type, scope_id, subject, predicate)
  WHERE valid_to IS NULL AND deleted_at IS NULL AND status = 'active'
    AND subject IS NOT NULL AND predicate IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS memory_scope_idx ON memory (tenant_id, scope_type, scope_id, valid_to)`,
  `CREATE INDEX IF NOT EXISTS memory_owner_idx ON memory (owner)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(content, subject, tokenize='unicode61')`,
  // 全文索引用普通 DELETE 维护：这个 SQLite 构建下 FTS5 的 'delete' 指令会报 SQL logic error
  `CREATE TRIGGER IF NOT EXISTS memory_fts_ai AFTER INSERT ON memory BEGIN
  INSERT INTO memory_fts(rowid, content, subject) VALUES (new.rowid, new.content, coalesce(new.subject, ''));
END`,
  `CREATE TRIGGER IF NOT EXISTS memory_fts_ad AFTER DELETE ON memory BEGIN
  DELETE FROM memory_fts WHERE rowid = old.rowid;
END`,
  `CREATE TRIGGER IF NOT EXISTS memory_fts_au AFTER UPDATE ON memory BEGIN
  DELETE FROM memory_fts WHERE rowid = old.rowid;
  INSERT INTO memory_fts(rowid, content, subject) VALUES (new.rowid, new.content, coalesce(new.subject, ''));
END`,
  `CREATE TABLE IF NOT EXISTS memory_vectors (
  fact_id    TEXT PRIMARY KEY,
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vector     BLOB NOT NULL,
  updated_at INTEGER NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS memory_subject_idx ON memory (tenant_id, subject, predicate, valid_to)`,
  `CREATE TABLE IF NOT EXISTS audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  tenant_id    TEXT NOT NULL,
  principal    TEXT NOT NULL,
  action       TEXT NOT NULL,
  scope        TEXT,
  effect       TEXT NOT NULL,
  rule_id      TEXT,
  reason       TEXT,
  query        TEXT,
  result_count INTEGER,
  trace        TEXT
)`,
  `CREATE INDEX IF NOT EXISTS audit_at_idx ON audit_log (at DESC)`,
  // 变更日志：多端同步与离线文件传输的共同底账
  `CREATE TABLE IF NOT EXISTS change_log (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id  TEXT NOT NULL,
  principal  TEXT NOT NULL,
  device_id  TEXT NOT NULL DEFAULT '',
  clock      INTEGER NOT NULL DEFAULT 0,
  op         TEXT NOT NULL,
  fact_id    TEXT NOT NULL,
  payload    TEXT,
  at         INTEGER NOT NULL,
  synced     INTEGER NOT NULL DEFAULT 0
)`,
  `CREATE INDEX IF NOT EXISTS change_log_tenant_seq ON change_log (tenant_id, seq)`,
  // 同步状态：游标等跨进程需要活下来的东西
  `CREATE TABLE IF NOT EXISTS sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT
)`,
  // 凭据台账：只存哈希，明文只在签发那一次交给管理员
  `CREATE TABLE IF NOT EXISTS credentials (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  principal_id  TEXT NOT NULL,
  tenant        TEXT NOT NULL,
  label         TEXT NOT NULL DEFAULT '',
  issued_by     TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  revoked_at    INTEGER
)`,
  `CREATE INDEX IF NOT EXISTS credentials_principal ON credentials (principal_id)`,
].join(';\n')

export interface StoredRow {
  id: string
  tenant_id: string
  scope_type: ScopeType
  scope_id: string
  kind: Fact['kind']
  subject: string | null
  predicate: string | null
  object: string | null
  content: string
  confidence: number
  importance: number
  owner: string
  classification: Classification
  source_session: string | null
  source_event: string | null
  created_at: number
  updated_at: number
  valid_from: number | null
  valid_to: number | null
  superseded_by: string | null
  status: FactStatus
  deleted_at: number | null
  device_id: string
  clock: number
  rank?: number
  /** 向量相似度（0..1），仅向量召回分支填充 */
  vec_sim?: number
  vec_vector?: Uint8Array | null
  vec_dim?: number | null
  vec_model?: string | null
}

export interface CredentialRow {
  id: string
  token_hash: string
  principal_id: string
  tenant: string
  label: string
  issued_by: string
  created_at: number
  last_used_at: number | null
  revoked_at: number | null
}

export function rowToCredential(row: CredentialRow): Credential {
  return {
    id: row.id,
    tokenHash: row.token_hash,
    principalId: row.principal_id,
    tenant: row.tenant,
    label: row.label,
    issuedBy: row.issued_by,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
  }
}

export function rowToFact(row: StoredRow): Fact {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    scope: row.scope_type + ':' + row.scope_id,
    kind: row.kind,
    subject: row.subject ?? null,
    predicate: row.predicate ?? null,
    object: row.object ?? null,
    content: row.content,
    confidence: row.confidence,
    importance: row.importance,
    owner: row.owner,
    classification: row.classification,
    sourceSession: row.source_session ?? null,
    sourceEvent: row.source_event ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    validFrom: row.valid_from ?? null,
    validTo: row.valid_to ?? null,
    supersededBy: row.superseded_by ?? null,
    status: row.status,
    deletedAt: row.deleted_at ?? null,
    deviceId: row.device_id ?? '',
    clock: row.clock ?? 0,
  }
}

export interface SearchOptions {
  /** 词面命中：FTS5 MATCH 表达式；为空则退化为 LIKE */
  ftsQuery?: string | null
  /** LIKE 兜底关键词（CJK 等分词不友好的场景） */
  likeTerms?: string[]
  topK: number
  /** 取候选的倍数，预算裁剪前先粗排 */
  candidateFactor?: number
  /** 查询向量；提供时启用向量候选分支（仍受同一 WHERE 权限过滤约束） */
  queryVector?: number[] | null
  /** 查询向量对应的模型 id */
  vectorModel?: string
  /** 为缺少向量的历史条目惰性补算向量（本地同步嵌入器用） */
  embed?: ((text: string) => number[] | null) | null
  /** 向量分支最多扫描多少条已授权的当前条目 */
  vectorScanLimit?: number
}

export interface WhereClause {
  sql: string
  params: unknown[]
}

/** WHERE 的可选形态。缺省与召回完全一致（只取当前有效的 active 条目） */
export interface FilterWhereOptions {
  /**
   * 要纳入的状态。缺省 ['active']。
   * 管理台浏览「待批」条目时显式传 ['active','pending']。
   */
  statuses?: FactStatus[]
  /**
   * 是否把已失效（valid_to 非空，即被顶替或被标失效）的旧版本也纳入。缺省 false。
   */
  includeExpired?: boolean
}

/** 把策略推导出的过滤条件翻译成 SQL 片段（权限与失效过滤同在一条 WHERE 里） */
export function buildFilterWhere(
  filter: RecallFilter,
  options: FilterWhereOptions = {},
): WhereClause {
  const allowed: string[] = []
  const denied: string[] = []
  const params: unknown[] = []

  const deniedClasses = filter.deniedClassifications ?? []
  for (const scope of filter.scopes) {
    const classes = scope.classifications.filter((c) => !deniedClasses.includes(c))
    if (!classes.length) continue
    allowed.push(
      '(m.scope_type = ? AND m.scope_id = ? AND m.classification IN (' +
        classes.map(() => '?').join(', ') +
        '))',
    )
    params.push(scope.scopeType, scope.scopeId, ...classes)
  }

  const scopeKeySql = "(m.scope_type || ':' || m.scope_id)"
  for (const item of filter.scopePrefixes ?? []) {
    const classes = item.classifications.filter((c) => !deniedClasses.includes(c))
    if (!classes.length) continue
    allowed.push(
      '(' + scopeKeySql + ' LIKE ? AND m.classification IN (' +
        classes.map(() => '?').join(', ') +
        '))',
    )
    params.push(item.prefix + '%', ...classes)
  }

  const wildcard = (filter.wildcardClassifications ?? []).filter((c) => !deniedClasses.includes(c))
  if (wildcard.length) {
    allowed.push('(m.classification IN (' + wildcard.map(() => '?').join(', ') + '))')
    params.push(...wildcard)
  }

  for (const scope of filter.deniedScopes ?? []) {
    denied.push('(NOT (m.scope_type = ? AND m.scope_id = ?))')
    params.push(scope.scopeType, scope.scopeId)
  }
  for (const prefix of filter.deniedPrefixes ?? []) {
    denied.push('(NOT (' + scopeKeySql + ' LIKE ?))')
    params.push(prefix + '%')
  }

  let sql = allowed.length ? '(' + allowed.join(' OR ') + ')' : '(1 = 0)'
  if (denied.length) sql += ' AND ' + denied.join(' AND ')

  sql += ' AND m.tenant_id = ?'
  params.push(filter.tenantId)

  if (filter.validAt != null) {
    sql += ' AND m.valid_from <= ? AND (m.valid_to IS NULL OR m.valid_to > ?)'
    params.push(filter.validAt, filter.validAt)
  } else if (!options.includeExpired) {
    sql += ' AND m.valid_to IS NULL'
  }

  // 状态维度：默认只取 active（与召回完全一致）。
  // 管理台要浏览待批条目时显式传 ['active','pending']。
  const statuses = options.statuses ?? (filter.includePending ? ['active', 'pending'] : ['active'])
  sql += ' AND m.deleted_at IS NULL'
  if (statuses.length === 1) {
    sql += ' AND m.status = ?'
    params.push(statuses[0]!)
  } else {
    sql += ' AND m.status IN (' + statuses.map(() => '?').join(', ') + ')'
    params.push(...statuses)
  }
  if (filter.minConfidence != null) {
    sql += ' AND m.confidence >= ?'
    params.push(filter.minConfidence)
  }
  return { sql, params }
}

export class MemoryStore {
  readonly db: DatabaseSync
  /** 解码后的向量缓存：key = model + ':' + factId。召回要反复解同一批 BLOB，缓存后省掉重复解码 */
  private readonly vecCache = new Map<string, number[]>()

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(SCHEMA)
    this.migrate()
  }

  /** 老库补列：SQLite 没有 ADD COLUMN IF NOT EXISTS，先查列名再补 */
  private migrate(): void {
    const cols = this.db.prepare('PRAGMA table_info(memory)').all() as Array<{ name: string }>
    const names = new Set(cols.map((c) => c.name))
    if (!names.has('device_id')) {
      this.db.exec("ALTER TABLE memory ADD COLUMN device_id TEXT NOT NULL DEFAULT ''")
    }
    if (!names.has('clock')) {
      this.db.exec('ALTER TABLE memory ADD COLUMN clock INTEGER NOT NULL DEFAULT 0')
    }
    const logCols = this.db.prepare('PRAGMA table_info(change_log)').all() as Array<{ name: string }>
    if (!logCols.some((c) => c.name === 'synced')) {
      this.db.exec('ALTER TABLE change_log ADD COLUMN synced INTEGER NOT NULL DEFAULT 0')
    }
  }

  close(): void {
    this.db.close()
  }

  private stmt(sql: string): Stmt {
    return this.db.prepare(sql) as unknown as Stmt
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * 按 ID 取条目。带 tenantId 时在 SQL 里做租户隔离：
   * 跨租户的主体拿着别人的条目 ID 也取不到内容。
   */
  getFact(id: string, tenantId?: string): Fact | null {
    const row =
      tenantId === undefined
        ? (this.stmt('SELECT * FROM memory WHERE id = ?').get(id) as StoredRow | undefined)
        : (this.stmt('SELECT * FROM memory WHERE id = ? AND tenant_id = ?').get(
            id,
            tenantId,
          ) as StoredRow | undefined)
    return row ? rowToFact(row) : null
  }

  findCurrentFact(
    tenantId: string,
    scopeType: ScopeType,
    scopeId: string,
    subject: string,
    predicate: string,
  ): Fact | null {
    const row = this.stmt(
      'SELECT * FROM memory WHERE tenant_id = ? AND scope_type = ? AND scope_id = ?' +
        ' AND subject = ? AND predicate = ? AND valid_to IS NULL AND deleted_at IS NULL' +
        " AND status = 'active'",
    ).get(tenantId, scopeType, scopeId, subject, predicate) as StoredRow | undefined
    return row ? rowToFact(row) : null
  }

  insertFact(input: {
    tenantId: string
    scopeType: ScopeType
    scopeId: string
    kind: Fact['kind']
    subject?: string | null
    predicate?: string | null
    object?: string | null
    content: string
    confidence: number
    importance: number
    owner: string
    classification: Classification
    sourceSession?: string | null
    sourceEvent?: string | null
    status: FactStatus
    validFrom: number
    validTo?: number | null
    supersededBy?: string | null
    id?: string
    embedding?: { model: string; vector: number[] }
    deviceId?: string
    clock?: number
  }): Fact {
    const id = input.id ?? randomUUID()
    const now = Date.now()
    this.stmt(
      'INSERT INTO memory (id, tenant_id, scope_type, scope_id, kind, subject, predicate, object,' +
        ' content, confidence, importance, owner, classification, source_session, source_event,' +
        ' created_at, updated_at, valid_from, valid_to, superseded_by, status, deleted_at, device_id, clock)' +
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      id,
      input.tenantId,
      input.scopeType,
      input.scopeId,
      input.kind,
      input.subject ?? null,
      input.predicate ?? null,
      input.object ?? null,
      input.content,
      input.confidence,
      input.importance,
      input.owner,
      input.classification,
      input.sourceSession ?? null,
      input.sourceEvent ?? null,
      now,
      now,
      input.validFrom,
      input.validTo ?? null,
      input.supersededBy ?? null,
      input.status,
      null,
      input.deviceId ?? '',
      input.clock ?? 0,
    )
    if (input.embedding) {
      this.upsertVector(id, input.embedding.model, input.embedding.vector)
    }
    return this.getFact(id)!
  }

  /** 写入/覆盖一条条目的向量 */
  upsertVector(factId: string, model: string, vector: number[]): void {
    this.vecCache.delete(model + ':' + factId)
    this.stmt(
      'INSERT INTO memory_vectors (fact_id, model, dim, vector, updated_at) VALUES (?,?,?,?,?)' +
        ' ON CONFLICT(fact_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,' +
        ' vector = excluded.vector, updated_at = excluded.updated_at',
    ).run(factId, model, vector.length, encodeVector(vector), Date.now())
  }

  deleteVector(factId: string): void {
    for (const key of this.vecCache.keys()) {
      if (key.endsWith(':' + factId)) this.vecCache.delete(key)
    }
    this.stmt('DELETE FROM memory_vectors WHERE fact_id = ?').run(factId)
  }

  /** 顶替：旧记录写 valid_to 与 superseded_by，不物理删除 */
  supersede(id: string, validTo: number, supersededBy: string): void {
    this.stmt('UPDATE memory SET valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ?').run(
      validTo,
      supersededBy,
      Date.now(),
      id,
    )
  }

  updateFact(
    id: string,
    patch: {
      content?: string
      object?: string | null
      confidence?: number
      importance?: number
      classification?: Classification
      status?: FactStatus
      validTo?: number | null
      /** 新版本号；改动后版本序必须比旧的大 */
      clock?: number
      deviceId?: string
    },
    embedding?: { model: string; vector: number[] },
    tenantId?: string,
  ): Fact | null {
    const current = this.getFact(id, tenantId)
    if (!current) return null
    this.stmt(
      'UPDATE memory SET content = ?, object = ?, confidence = ?, importance = ?,' +
        ' classification = ?, status = ?, valid_to = ?, device_id = ?, clock = ?, updated_at = ?' +
        ' WHERE id = ?',
    ).run(
      patch.content ?? current.content,
      patch.object === undefined ? (current.object ?? null) : patch.object,
      patch.confidence ?? current.confidence,
      patch.importance ?? current.importance,
      patch.classification ?? current.classification,
      patch.status ?? current.status,
      patch.validTo === undefined ? (current.validTo ?? null) : patch.validTo,
      patch.deviceId ?? current.deviceId ?? '',
      patch.clock ?? current.clock ?? 0,
      Date.now(),
      id,
    )
    if (embedding) {
      this.upsertVector(id, embedding.model, embedding.vector)
    } else if (patch.content !== undefined && patch.content !== current.content) {
      // 内容变了但没带新向量：删掉旧向量，召回时惰性补算（本地嵌入器）或退化到词面检索
      this.deleteVector(id)
    }
    return this.getFact(id)
  }

  softDelete(id: string, at: number = Date.now(), tenantId?: string): Fact | null {
    const current = this.getFact(id, tenantId)
    if (!current) return null
    this.stmt("UPDATE memory SET deleted_at = ?, status = 'deleted', updated_at = ? WHERE id = ?").run(
      at,
      Date.now(),
      id,
    )
    return this.getFact(id)
  }

  /**
   * 候选召回：过滤条件全部落在同一条 SQL 的 WHERE 里。
   * 全文检索与 LIKE 兜底分两条查询——FTS5 的 MATCH 不能跟非 FTS 条件 OR 在一起。
   */
  search(filter: RecallFilter, options: SearchOptions): StoredRow[] {
    const where = buildFilterWhere(filter)
    const limit = Math.max(1, Math.round(options.topK * (options.candidateFactor ?? 4)))
    const out: StoredRow[] = []
    const seen = new Set<string>()
    const push = (rows: StoredRow[]) => {
      for (const row of rows) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        out.push(row)
      }
    }

    const ftsQuery = options.ftsQuery
    if (ftsQuery) {
      const sql =
        'SELECT m.*, f.rank AS rank FROM memory m JOIN (SELECT rowid, bm25(memory_fts) AS rank' +
        ' FROM memory_fts WHERE memory_fts MATCH ?) f ON f.rowid = m.rowid' +
        ' WHERE ' + where.sql + ' ORDER BY f.rank LIMIT ?'
      push(this.stmt(sql).all(ftsQuery, ...where.params, limit) as unknown as StoredRow[])
    }

    const likeTerms = options.likeTerms ?? []
    if (likeTerms.length) {
      const sql =
        'SELECT m.*, 0 AS rank FROM memory m WHERE (' +
        likeTerms.map(() => 'm.content LIKE ?').join(' OR ') +
        ') AND ' + where.sql + ' ORDER BY m.importance DESC, m.updated_at DESC LIMIT ?'
      const likeParams = likeTerms.map((t) => '%' + t + '%')
      push(this.stmt(sql).all(...likeParams, ...where.params, limit) as unknown as StoredRow[])
    }

    // 向量候选分支：权限与失效过滤仍在同一条 SQL 的 WHERE 里，先授权后打分
    const queryVector = options.queryVector
    if (queryVector && queryVector.length) {
      const model = options.vectorModel ?? 'local-hash-v1'
      const scanLimit = Math.max(1, options.vectorScanLimit ?? 2000)
      const sql =
        'SELECT m.*, v.vector AS vec_vector, v.dim AS vec_dim, v.model AS vec_model' +
        ' FROM memory m LEFT JOIN memory_vectors v ON v.fact_id = m.id AND v.model = ?' +
        ' WHERE ' + where.sql + ' ORDER BY m.updated_at DESC LIMIT ?'
      const rows = this.stmt(sql).all(
        model,
        ...where.params,
        scanLimit,
      ) as unknown as StoredRow[]

      const scored: Array<{ row: StoredRow; sim: number }> = []
      for (const row of rows) {
        let vector: number[] | null = null
        if (row.vec_vector) {
          const cacheKey = model + ':' + row.id
          let cached = this.vecCache.get(cacheKey)
          if (!cached) {
            cached = decodeVector(row.vec_vector)
            if (this.vecCache.size > 50000) this.vecCache.clear()
            this.vecCache.set(cacheKey, cached)
          }
          vector = cached
        } else if (options.embed) {
          const computed = options.embed(row.content)
          if (computed && computed.length) {
            vector = computed
            // 惰性补写向量，下次召回直接复用
            try {
              this.upsertVector(row.id, model, computed)
            } catch {
              // 读路径上的缓存写入失败不影响本次召回
            }
          }
        }
        if (!vector) continue
        const sim = cosineSimilarity(queryVector, vector)
        if (sim <= 0) continue
        scored.push({ row, sim })
      }
      scored.sort((a, b) => b.sim - a.sim)

      const byId = new Map(out.map((r) => [r.id, r]))
      for (const { row, sim } of scored.slice(0, limit)) {
        const existing = byId.get(row.id)
        if (existing) {
          existing.vec_sim = sim
        } else {
          const next = { ...row, vec_sim: sim }
          delete next.vec_vector
          delete next.vec_dim
          delete next.vec_model
          byId.set(row.id, next)
          out.push(next)
        }
      }
    }

    return out.slice(0, queryVector && queryVector.length ? limit * 2 : limit)
  }

  /** 同租户内同 subject + predicate 的所有当前有效条目（用于冲突/分歧标注） */
  listActiveBySubjectPredicate(tenantId: string, subject: string, predicate: string): Fact[] {
    const rows = this.stmt(
      'SELECT * FROM memory WHERE tenant_id = ? AND subject = ? AND predicate = ?' +
        " AND valid_to IS NULL AND deleted_at IS NULL AND status = 'active'" +
        ' ORDER BY updated_at DESC',
    ).all(tenantId, subject, predicate) as unknown as StoredRow[]
    return rows.map(rowToFact)
  }

  /** 统计各类密级的候选数，用于给出"被哪条规则裁掉"的计数 */
  countByClassification(
    tenantId: string,
    options: { ftsQuery?: string | null; likeTerms?: string[]; validAt?: number },
  ): Array<{ classification: Classification; count: number }> {
    const validity =
      options.validAt != null
        ? ' AND m.valid_from <= ? AND (m.valid_to IS NULL OR m.valid_to > ?)'
        : ' AND m.valid_to IS NULL'
    const validParams: unknown[] =
      options.validAt != null ? [options.validAt, options.validAt] : []

    const tally = new Map<Classification, number>()
    const add = (rows: Array<{ classification: Classification; count: number }>) => {
      for (const row of rows) {
        tally.set(row.classification, (tally.get(row.classification) ?? 0) + row.count)
      }
    }

    const ftsQuery = options.ftsQuery
    if (ftsQuery) {
      const sql =
        'SELECT m.classification AS classification, COUNT(*) AS count FROM memory_fts' +
        ' JOIN memory m ON m.rowid = memory_fts.rowid WHERE memory_fts MATCH ?' +
        ' AND m.tenant_id = ? AND m.deleted_at IS NULL' + validity +
        " AND m.status = 'active' GROUP BY m.classification"
      add(
        this.stmt(sql).all(ftsQuery, tenantId, ...validParams) as unknown as Array<{
          classification: Classification
          count: number
        }>,
      )
    }

    const likeTerms = options.likeTerms ?? []
    if (likeTerms.length) {
      const sql =
        'SELECT m.classification AS classification, COUNT(*) AS count FROM memory m WHERE (' +
        likeTerms.map(() => 'm.content LIKE ?').join(' OR ') +
        ') AND m.tenant_id = ? AND m.deleted_at IS NULL' + validity +
        " AND m.status = 'active' GROUP BY m.classification"
      const likeParams = likeTerms.map((t) => '%' + t + '%')
      add(
        this.stmt(sql).all(...likeParams, tenantId, ...validParams) as unknown as Array<{
          classification: Classification
          count: number
        }>,
      )
    }

    return [...tally.entries()].map(([classification, count]) => ({ classification, count }))
  }

  /** 历史视图：按 subject + predicate 查"当时是什么" */
  history(
    tenantId: string,
    scopeType: ScopeType,
    scopeId: string,
    subject: string,
    predicate: string,
    asOf: number,
  ): Fact[] {
    const rows = this.stmt(
      'SELECT * FROM memory WHERE tenant_id = ? AND scope_type = ? AND scope_id = ?' +
        ' AND subject = ? AND predicate = ? AND valid_from <= ?' +
        ' AND (valid_to IS NULL OR valid_to > ?) AND deleted_at IS NULL' +
        " AND status IN ('active', 'rejected') ORDER BY valid_from DESC",
    ).all(tenantId, scopeType, scopeId, subject, predicate, asOf, asOf) as unknown as StoredRow[]
    return rows.map(rowToFact)
  }

  /**
   * 浏览模式：列出主体可见的条目（管理台用）。
   *
   * 权限过滤与召回同源：每个分组都走 buildFilterWhere，作用域、密级、租户、
   * 状态全部收敛在同一条 SQL 的 WHERE 里；多分组用 OR 拼在同一条语句里。
   * ⇒ 浏览不会看到召回看不到的东西。
   */
  listVisible(
    groups: Array<{ filter: RecallFilter; statuses?: FactStatus[] }>,
    options: {
      limit?: number
      offset?: number
      /** 关键词：content / subject / predicate / object 任一命中 */
      terms?: string[]
      subject?: string
      predicate?: string
      includeExpired?: boolean
    } = {},
  ): { facts: Fact[]; total: number } {
    const fragments: string[] = []
    const fragmentParams: unknown[] = []
    for (const group of groups) {
      const where = buildFilterWhere(group.filter, {
        ...(group.statuses ? { statuses: group.statuses } : {}),
        ...(options.includeExpired ? { includeExpired: true } : {}),
      })
      fragments.push('(' + where.sql + ')')
      fragmentParams.push(...where.params)
    }
    if (!fragments.length) return { facts: [], total: 0 }

    const extra: string[] = []
    const extraParams: unknown[] = []
    if (options.subject) {
      extra.push('m.subject = ?')
      extraParams.push(options.subject)
    }
    if (options.predicate) {
      extra.push('m.predicate = ?')
      extraParams.push(options.predicate)
    }
    const terms = (options.terms ?? []).filter((t) => t.trim().length)
    if (terms.length) {
      extra.push(
        '(' +
          terms
            .map(() => '(m.content LIKE ? OR m.subject LIKE ? OR m.predicate LIKE ? OR m.object LIKE ?)')
            .join(' OR ') +
          ')',
      )
      for (const term of terms) {
        const like = '%' + term + '%'
        extraParams.push(like, like, like, like)
      }
    }

    // ⚠️ OR 组必须整体加括号：'A OR B AND c' 会被解析成 'A OR (B AND c)'，
    // extra 条件就只作用于最后一个分支 ⇒ 等于对另一分支放行。
    const whereSql =
      '(' + fragments.join(' OR ') + ')' + (extra.length ? ' AND ' + extra.join(' AND ') : '')
    const params = [...fragmentParams, ...extraParams]

    const counted = this.stmt('SELECT COUNT(*) AS n FROM memory m WHERE ' + whereSql).get(
      ...params,
    ) as { n: number } | undefined
    const total = Number(counted?.n ?? 0)

    const limit = Math.max(1, Math.min(1000, options.limit ?? 100))
    const offset = Math.max(0, options.offset ?? 0)
    const rows = this.stmt(
      'SELECT m.* FROM memory m WHERE ' + whereSql + ' ORDER BY m.updated_at DESC LIMIT ? OFFSET ?',
    ).all(...params, limit, offset) as unknown as StoredRow[]
    return { facts: rows.map(rowToFact), total }
  }

  listFacts(filter: {
    tenantId: string
    scopeType?: ScopeType
    scopeId?: string
    limit?: number
  }): Fact[] {
    const where: string[] = ['tenant_id = ?', 'deleted_at IS NULL']
    const params: unknown[] = [filter.tenantId]
    if (filter.scopeType) {
      where.push('scope_type = ?')
      params.push(filter.scopeType)
    }
    if (filter.scopeId) {
      where.push('scope_id = ?')
      params.push(filter.scopeId)
    }
    const rows = this.stmt(
      'SELECT * FROM memory WHERE ' + where.join(' AND ') + ' ORDER BY updated_at DESC LIMIT ?',
    ).all(...params, filter.limit ?? 100) as unknown as StoredRow[]
    return rows.map(rowToFact)
  }

  /** 溯源：一条记忆顶替了谁、被谁顶替 */
  provenance(
    id: string,
    tenantId?: string,
  ): { fact: Fact; superseded: Fact[]; supersedes: Fact[] } | null {
    const fact = this.getFact(id, tenantId)
    if (!fact) return null
    const supersededRows = this.stmt(
      'SELECT * FROM memory WHERE superseded_by = ?' +
        (tenantId === undefined ? '' : ' AND tenant_id = ?') +
        ' ORDER BY updated_at DESC',
    ).all(...(tenantId === undefined ? [id] : [id, tenantId])) as unknown as StoredRow[]
    const supersedesRows = this.stmt(
      'SELECT * FROM memory WHERE id = ?' + (tenantId === undefined ? '' : ' AND tenant_id = ?'),
    ).all(...(tenantId === undefined ? [fact.supersededBy ?? ''] : [fact.supersededBy ?? '', tenantId])) as unknown as StoredRow[]
    return {
      fact,
      superseded: supersededRows.map(rowToFact),
      supersedes: supersedesRows.map(rowToFact),
    }
  }

  insertAudit(record: Omit<AuditRecord, 'id'>): void {
    this.stmt(
      'INSERT INTO audit_log (at, tenant_id, principal, action, scope, effect, rule_id, reason, query, result_count, trace)' +
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      record.at,
      record.tenantId,
      record.principal,
      record.action,
      record.scope ?? null,
      record.effect,
      record.ruleId ?? null,
      record.reason,
      record.query ?? null,
      record.resultCount ?? null,
      record.trace ?? null,
    )
  }

  insertCredential(rec: Credential): void {
    this.stmt(
      'INSERT INTO credentials (id, token_hash, principal_id, tenant, label, issued_by, created_at, last_used_at, revoked_at)' +
        ' VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(
      rec.id,
      rec.tokenHash,
      rec.principalId,
      rec.tenant,
      rec.label,
      rec.issuedBy,
      rec.createdAt,
      rec.lastUsedAt ?? null,
      rec.revokedAt ?? null,
    )
  }

  findCredentialByHash(tokenHash: string): Credential | undefined {
    const row = this.stmt('SELECT * FROM credentials WHERE token_hash = ?').get(tokenHash) as
      | unknown
      | undefined
    return row ? rowToCredential(row as CredentialRow) : undefined
  }

  getCredential(id: string): Credential | undefined {
    const row = this.stmt('SELECT * FROM credentials WHERE id = ?').get(id) as unknown as undefined
    return row ? rowToCredential(row as CredentialRow) : undefined
  }

  listCredentials(tenantId: string): Credential[] {
    const rows = this.stmt(
      'SELECT * FROM credentials WHERE tenant = ? ORDER BY created_at DESC',
    ).all(tenantId) as unknown as CredentialRow[]
    return rows.map(rowToCredential)
  }

  revokeCredential(id: string, at: number): Credential | undefined {
    if (!this.getCredential(id)) return undefined
    this.stmt('UPDATE credentials SET revoked_at = ? WHERE id = ?').run(at, id)
    return this.getCredential(id)
  }

  /** 最近一次使用时间：让管理员看得���「这张凭据到底用没在用」 */
  touchCredential(tokenHash: string, at: number): void {
    this.stmt('UPDATE credentials SET last_used_at = ? WHERE token_hash = ?').run(at, tokenHash)
  }

  queryAudit(filter: {
    tenantId: string
    principal?: string
    action?: string
    since?: number
    limit?: number
  }): AuditRecord[] {
    const where: string[] = ['tenant_id = ?']
    const params: unknown[] = [filter.tenantId]
    if (filter.principal) {
      where.push('principal = ?')
      params.push(filter.principal)
    }
    if (filter.action) {
      where.push('action = ?')
      params.push(filter.action)
    }
    if (filter.since) {
      where.push('at >= ?')
      params.push(filter.since)
    }
    const rows = this.stmt(
      'SELECT * FROM audit_log WHERE ' + where.join(' AND ') + ' ORDER BY at DESC, id DESC LIMIT ?',
    ).all(...params, filter.limit ?? 200) as unknown as Array<{
      id: number
      at: number
      tenant_id: string
      principal: string
      action: string
      scope: string | null
      effect: string
      rule_id: string | null
      reason: string | null
      query: string | null
      result_count: number | null
      trace: string | null
    }>
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      tenantId: r.tenant_id,
      principal: r.principal,
      action: r.action,
      scope: r.scope,
      effect: r.effect as AuditRecord['effect'],
      ruleId: r.rule_id,
      reason: r.reason ?? '',
      query: r.query,
      resultCount: r.result_count,
      trace: r.trace,
    }))
  }

  /**
   * 记一条变更。多端同步与离线文件传输的共同底账：
   * 本地写、改、删都留一条，推送与导出都从这里取。
   */
  appendChange(record: Omit<ChangeRecord, 'seq'>, synced = false): number {
    const result = this.stmt(
      'INSERT INTO change_log (tenant_id, principal, device_id, clock, op, fact_id, payload, at, synced)' +
        ' VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(
      record.tenantId,
      record.principal,
      record.deviceId,
      record.clock,
      record.op,
      record.factId,
      record.fact ? JSON.stringify(record.fact) : null,
      record.at,
      synced ? 1 : 0,
    ) as unknown as { lastInsertRowid?: number | bigint }
    const last = result?.lastInsertRowid
    return typeof last === 'bigint' ? Number(last) : (last ?? 0)
  }

  /** 取 seq 之后的变更（增量拉取用） */
  changesSince(tenantId: string, since: number, limit = 500): ChangeRecord[] {
    const rows = this.stmt(
      'SELECT seq, tenant_id, principal, device_id, clock, op, fact_id, payload, at' +
        ' FROM change_log WHERE tenant_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?',
    ).all(tenantId, since, limit) as unknown as Array<{
      seq: number
      tenant_id: string
      principal: string
      device_id: string
      clock: number
      op: string
      fact_id: string
      payload: string | null
      at: number
    }>
    return rows.map((r) => ({
      seq: r.seq,
      tenantId: r.tenant_id,
      principal: r.principal,
      deviceId: r.device_id,
      clock: r.clock,
      op: r.op === 'delete' ? 'delete' : 'upsert',
      factId: r.fact_id,
      fact: r.payload ? (JSON.parse(r.payload) as Fact) : null,
      at: r.at,
    }))
  }

  /** 本副本全部变更（导出离线文件用） */
  allChanges(tenantId: string): ChangeRecord[] {
    const out: ChangeRecord[] = []
    let since = 0
    for (;;) {
      const batch = this.changesSince(tenantId, since, 500)
      if (!batch.length) break
      out.push(...batch)
      since = batch[batch.length - 1]!.seq ?? since
      if (batch.length < 500) break
    }
    return out
  }

  /** 待推送队列：synced=0 的变更。本地写入与文件导入进这里，从服务端拉来的不进 */
  unsyncedChanges(tenantId: string, limit = 500, principal?: string): ChangeRecord[] {
    const where = principal
      ? 'tenant_id = ? AND synced = 0 AND principal = ?'
      : 'tenant_id = ? AND synced = 0'
    const params = principal ? [tenantId, principal, limit] : [tenantId, limit]
    const rows = this.stmt(
      'SELECT seq, tenant_id, principal, device_id, clock, op, fact_id, payload, at' +
        ' FROM change_log WHERE ' + where + ' ORDER BY seq ASC LIMIT ?',
    ).all(...params) as unknown as Array<{
      seq: number
      tenant_id: string
      principal: string
      device_id: string
      clock: number
      op: string
      fact_id: string
      payload: string | null
      at: number
    }>
    return rows.map((r) => ({
      seq: r.seq,
      tenantId: r.tenant_id,
      principal: r.principal,
      deviceId: r.device_id,
      clock: r.clock,
      op: r.op === 'delete' ? 'delete' : 'upsert',
      factId: r.fact_id,
      fact: r.payload ? (JSON.parse(r.payload) as Fact) : null,
      at: r.at,
    }))
  }

  /** 把已推送的变更标记为 synced（只标明确成功的那几条） */
  markSynced(tenantId: string, seqs: number[]): void {
    if (!seqs.length) return
    const marks = seqs.map(() => '?').join(', ')
    this.stmt(
      'UPDATE change_log SET synced = 1 WHERE tenant_id = ? AND seq IN (' + marks + ')',
    ).run(tenantId, ...seqs)
  }

  /** 同步状态：游标、设备标识等跨进程存活的东西 */
  getSyncState(key: string): string | null {
    const row = this.stmt('SELECT value FROM sync_state WHERE key = ?').get(key) as
      | { value: string | null }
      | undefined
    return row?.value ?? null
  }

  setSyncState(key: string, value: string): void {
    this.stmt(
      'INSERT INTO sync_state (key, value) VALUES (?, ?)' +
        ' ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value)
  }

  /** 本地最大逻辑时钟：新写入的版本号要在它之上 */
  maxClock(tenantId: string): number {
    const row = this.stmt(
      'SELECT COALESCE(MAX(clock), 0) AS clock FROM change_log WHERE tenant_id = ?',
    ).get(tenantId) as { clock: number } | undefined
    return row?.clock ?? 0
  }

  /** 当前租户的变更游标 */
  lastChangeSeq(tenantId: string): number {
    const row = this.stmt(
      'SELECT COALESCE(MAX(seq), 0) AS seq FROM change_log WHERE tenant_id = ?',
    ).get(tenantId) as { seq: number } | undefined
    return row?.seq ?? 0
  }
}

/**
 * 存储层契约。
 * 后端（权限层）只依赖这个接口，不依赖 SQLite 具体实现；
 * 换 Postgres、换远端存储、换文件存储时只替换实现，策略与审计一行不动。
 */
export type Store = Pick<
  MemoryStore,
  | 'getFact'
  | 'findCurrentFact'
  | 'insertFact'
  | 'upsertVector'
  | 'deleteVector'
  | 'supersede'
  | 'updateFact'
  | 'softDelete'
  | 'search'
  | 'listActiveBySubjectPredicate'
  | 'countByClassification'
  | 'history'
  | 'listFacts'
  | 'listVisible'
  | 'provenance'
  | 'insertAudit'
  | 'queryAudit'
  | 'transaction'
  | 'appendChange'
  | 'changesSince'
  | 'allChanges'
  | 'unsyncedChanges'
  | 'markSynced'
  | 'getSyncState'
  | 'setSyncState'
  | 'maxClock'
  | 'lastChangeSeq'
  | 'insertCredential'
  | 'findCredentialByHash'
  | 'getCredential'
  | 'listCredentials'
  | 'revokeCredential'
  | 'touchCredential'
>
