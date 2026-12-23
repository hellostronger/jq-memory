import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type {
  AuditRecord,
  Classification,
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
  deleted_at      INTEGER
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
  rank?: number
  /** 向量相似度（0..1），仅向量召回分支填充 */
  vec_sim?: number
  vec_vector?: Uint8Array | null
  vec_dim?: number | null
  vec_model?: string | null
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

/** 把策略推导出的过滤条件翻译成 SQL 片段（权限与失效过滤同在一条 WHERE 里） */
export function buildFilterWhere(filter: RecallFilter): WhereClause {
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
  } else {
    sql += ' AND m.valid_to IS NULL'
  }

  sql += " AND m.deleted_at IS NULL AND m.status = 'active'"
  if (filter.minConfidence != null) {
    sql += ' AND m.confidence >= ?'
    params.push(filter.minConfidence)
  }
  return { sql, params }
}

export class MemoryStore {
  readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(SCHEMA)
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

  getFact(id: string): Fact | null {
    const row = this.stmt('SELECT * FROM memory WHERE id = ?').get(id) as StoredRow | undefined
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
  }): Fact {
    const id = input.id ?? randomUUID()
    const now = Date.now()
    this.stmt(
      'INSERT INTO memory (id, tenant_id, scope_type, scope_id, kind, subject, predicate, object,' +
        ' content, confidence, importance, owner, classification, source_session, source_event,' +
        ' created_at, updated_at, valid_from, valid_to, superseded_by, status, deleted_at)' +
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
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
    )
    if (input.embedding) {
      this.upsertVector(id, input.embedding.model, input.embedding.vector)
    }
    return this.getFact(id)!
  }

  /** 写入/覆盖一条条目的向量 */
  upsertVector(factId: string, model: string, vector: number[]): void {
    this.stmt(
      'INSERT INTO memory_vectors (fact_id, model, dim, vector, updated_at) VALUES (?,?,?,?,?)' +
        ' ON CONFLICT(fact_id) DO UPDATE SET model = excluded.model, dim = excluded.dim,' +
        ' vector = excluded.vector, updated_at = excluded.updated_at',
    ).run(factId, model, vector.length, encodeVector(vector), Date.now())
  }

  deleteVector(factId: string): void {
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
    },
    embedding?: { model: string; vector: number[] },
  ): Fact | null {
    const current = this.getFact(id)
    if (!current) return null
    this.stmt(
      'UPDATE memory SET content = ?, object = ?, confidence = ?, importance = ?,' +
        ' classification = ?, status = ?, valid_to = ?, updated_at = ? WHERE id = ?',
    ).run(
      patch.content ?? current.content,
      patch.object === undefined ? (current.object ?? null) : patch.object,
      patch.confidence ?? current.confidence,
      patch.importance ?? current.importance,
      patch.classification ?? current.classification,
      patch.status ?? current.status,
      patch.validTo === undefined ? (current.validTo ?? null) : patch.validTo,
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

  softDelete(id: string, at: number = Date.now()): Fact | null {
    const current = this.getFact(id)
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
          vector = decodeVector(row.vec_vector)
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
  provenance(id: string): { fact: Fact; superseded: Fact[]; supersedes: Fact[] } | null {
    const fact = this.getFact(id)
    if (!fact) return null
    const supersededRows = this.stmt(
      'SELECT * FROM memory WHERE superseded_by = ? ORDER BY updated_at DESC',
    ).all(id) as unknown as StoredRow[]
    const supersedesRows = this.stmt('SELECT * FROM memory WHERE id = ?').all(
      fact.supersededBy ?? '',
    ) as unknown as StoredRow[]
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
}
