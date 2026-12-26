/**
 * jq-memory 核心类型。
 *
 * 铁律：主体不进参数。谁在调用只由 Authorization: Bearer 决定，
 * 请求体、MCP 入参、召回结果里都不出现可由调用方指定的 user_id / tenant_id / owner。
 */

export type ScopeType = 'session' | 'user' | 'project' | 'team'

export type PolicyAction =
  | 'recall'
  | 'write'
  | 'publish'
  | 'forget'
  | 'history'
  | 'audit'
  | 'policy_check'
  | 'whoami'
  /** 管理台浏览：只读，权限基础是 recall/publish 作用域 */
  | 'browse'
  /** 多端同步：推送/拉取变更 */
  | 'sync'
  /** 凭据派发：签发 / 吊销 / 查看（admin 专属） */
  | 'issue_credential'
  | 'revoke_credential'
  | 'list_credentials'

export type Classification = 'public' | 'internal' | 'secret'

/**
 * 凭据（令牌）台账。
 *
 * 库里只存哈希：明文只在签发那一次交给管理员，之后谁也读不出来
 * （包括管理员自己）。丢了就再签一个，不存在「看一眼还能找回」。
 */
export interface Credential {
  id: string
  /** sha256(token) 的十六进制；不存明文 */
  tokenHash: string
  /** 被授权主体（policy.yaml 里声明过的） */
  principalId: string
  tenant: string
  /** 用途标签，如 "给张三的项目 agent" */
  label: string
  /** 签发人（管理员主体 id） */
  issuedBy: string
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}

export interface Principal {
  /** 主体 ID，如 agent:coder-1 / user:u_1024 */
  id: string
  kind: 'user' | 'agent' | 'service' | 'system'
  roles: string[]
  /** 租户 ID，共享记忆的隔离单位 */
  tenant: string
}

export interface PolicyPrincipal {
  id: string
  kind: Principal['kind']
  roles?: string[]
  tenant?: string
}

export interface PolicyRule {
  id: string
  effect: 'allow' | 'deny'
  /** '*' | 主体 ID | 'role:xxx' */
  principals: string[]
  /** 动作名或 '*' */
  actions: string[]
  /** 资源面：scope:xxx / classification:xxx / owner:xxx / '*' */
  resources?: string[]
  conditions?: {
    classification?: Classification[]
    scope?: string[]
  }
}

export interface Policy {
  version: number
  principals: PolicyPrincipal[]
  rules: PolicyRule[]
}

export type FactKind = 'fact' | 'preference' | 'decision' | 'procedure' | 'episode'

/** active=生效；pending=共享层提议待批；rejected=被拒；deleted=软删 */
export type FactStatus = 'active' | 'pending' | 'rejected' | 'deleted'

export interface Fact {
  id: string
  tenantId: string
  scopeType: ScopeType
  scopeId: string
  /** scopeType:scopeId */
  scope: string
  kind: FactKind
  subject?: string | null
  predicate?: string | null
  object?: string | null
  /** 给模型看的自然语言 */
  content: string
  confidence: number
  importance: number
  /** 写入主体 */
  owner: string
  classification: Classification
  sourceSession?: string | null
  sourceEvent?: string | null
  createdAt: number
  updatedAt: number
  validFrom?: number | null
  /** NULL 表示当前有效 */
  validTo?: number | null
  supersededBy?: string | null
  status: FactStatus
  deletedAt?: number | null
  /** 写入该版本的设备标识；多端同步时用于同值裁决的 tie-break */
  deviceId?: string
  /** 逻辑时钟；多端同步时与 deviceId 一起构成版本序（越大越新） */
  clock?: number
}

/** 同步动作：把一份副本的变更推给服务端 */
export type ChangeOp = 'upsert' | 'delete'

/**
 * 一条变更记录。多端同步与离线文件传输共用这一个结构：
 * 文件导入、在线推送、在线拉取都是同一批 ChangeRecord 的不同搬运方式。
 */
export interface ChangeRecord {
  /** 变更在源副本 change_log 里的序号；跨副本不保证唯一，仅用于本地游标 */
  seq?: number
  tenantId: string
  /** 写入这条的主体（同步时据此还原授权上下文） */
  principal: string
  /** 写入这条的设备 */
  deviceId: string
  /** 逻辑时钟 */
  clock: number
  op: ChangeOp
  factId: string
  /** upsert 时的完整条目；delete 时为 null */
  fact?: Fact | null
  at: number
}

/** 增量同步游标：change_log 的 seq */
export type SyncCursor = number

export interface Decision {
  effect: 'allow' | 'deny'
  ruleId: string | null
  reason: string
  matchedScope?: string | null
  matchedClassification?: string | null
}

export interface DecisionTraceEntry {
  factId: string | null
  scope?: string | null
  classification?: string | null
  effect: 'allow' | 'deny'
  ruleId: string | null
  reason: string
}

export interface AuditRecord {
  id: number
  at: number
  tenantId: string
  principal: string
  action: string
  scope?: string | null
  effect: 'allow' | 'deny'
  ruleId: string | null
  reason: string
  query?: string | null
  resultCount?: number | null
  trace?: string | null
}

/** 由策略推导出的召回过滤条件，交给后端翻译成自己的查询语言。 */
export interface RecallFilter {
  tenantId: string
  /** 显式放行的作用域及其允许密级 */
  scopes: Array<{ scopeType: ScopeType; scopeId: string; classifications: Classification[] }>
  /** 前缀通配放行（如 scope:project:* 或 scope:project:locomo-*） */
  scopePrefixes?: Array<{ prefix: string; classifications: Classification[] }>
  /** 被前缀通配拒绝的作用域 */
  deniedPrefixes?: string[]
  /** 对所有作用域生效的密级限制 */
  wildcardClassifications?: Classification[]
  /** 被显式拒绝的作用域 */
  deniedScopes?: Array<{ scopeType: ScopeType; scopeId: string }>
  /** 被显式拒绝的密级 */
  deniedClassifications?: Classification[]
  /** as-of 时间点；不传则只看当前视图 */
  validAt?: number
  /** 是否纳入提议中的共享条目 */
  includePending?: boolean
  /** 置信度下限，低于此值不注入 */
  minConfidence?: number
}

export interface WriteFactInput {
  scope: string
  kind?: FactKind
  subject?: string | null
  predicate?: string | null
  object?: string | null
  content: string
  confidence?: number
  importance?: number
  classification?: Classification
  sourceSession?: string | null
  sourceEvent?: string | null
  /** 提议制：共享作用域写入默认待批 */
  status?: FactStatus
  validFrom?: number
  ttlMs?: number
  /** 调用方预先算好的向量（服务端异步嵌入模型用）；缺省时由核心同步嵌入器计算 */
  embedding?: { model: string; vector: number[] }
}

/** 同 subject + predicate 但取值不同的另一条可见记忆 */
export interface ConflictRef {
  id: string
  scope: string
  owner: string
  object: string | null
  content: string
  createdAt: number
}

export interface WriteResult {
  fact: Fact
  /** noop=同值重写；add=新增；supersede=顶替旧值；pending=落待批 */
  op: 'noop' | 'add' | 'supersede' | 'pending'
  supersededId?: string | null
  /** 写入后与其它作用域/条目存在的分歧（并列保留，不自动裁决） */
  conflicts?: ConflictRef[]
}

export interface FactPatch {
  content?: string
  object?: string | null
  /** 直接标失效 */
  invalidate?: boolean
  /** 批准确认共享层提议 */
  approve?: boolean
  reject?: boolean
  confidence?: number
  importance?: number
  classification?: Classification
}

export interface Provenance {
  fact: Fact
  /** 被这条顶替掉的历史记录 */
  superseded?: Fact[]
  /** 顶替了哪些历史记录 */
  supersedes?: Fact[]
}
