import type {
  Classification,
  Decision,
  Policy,
  PolicyRule,
  Principal,
} from './types.js'

export const ALL_CLASSIFICATIONS: Classification[] = ['public', 'internal', 'secret']

export class PolicyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PolicyError'
  }
}

/** 被检查对象的资源面 */
export interface PolicyTarget {
  scope?: string | null
  classification?: string | null
  owner?: string | null
}

function asArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []
}

/** 校验并归一化一份 policy 文档 */
export function parsePolicy(input: unknown): Policy {
  if (!input || typeof input !== 'object') throw new PolicyError('policy 必须是对象')
  const doc = input as Record<string, unknown>
  const version = typeof doc.version === 'number' ? doc.version : 1
  if (version !== 1) throw new PolicyError('不支持的 policy 版本: ' + version)

  const principalsRaw = Array.isArray(doc.principals) ? doc.principals : []
  const principals = principalsRaw.map((p, i) => {
    const item = (p ?? {}) as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id) throw new PolicyError('principals[' + i + '] 缺少 id')
    const kind = typeof item.kind === 'string' ? (item.kind as Principal['kind']) : 'service'
    return {
      id,
      kind,
      roles: asArray(item.roles),
      ...(typeof item.tenant === 'string' ? { tenant: item.tenant } : {}),
    }
  })

  const rulesRaw = Array.isArray(doc.rules) ? doc.rules : []
  const seen = new Set<string>()
  const rules = rulesRaw.map((r, i) => {
    const item = (r ?? {}) as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id : ''
    if (!id) throw new PolicyError('rules[' + i + '] 缺少 id')
    if (seen.has(id)) throw new PolicyError('规则 ID 重复: ' + id)
    seen.add(id)
    // effect 必须显式给出：拼错就报错，而不是静默当成 deny 掩盖配置意图
    if (item.effect !== 'allow' && item.effect !== 'deny') {
      throw new PolicyError('规则 ' + id + ' 的 effect 必须是 allow 或 deny')
    }
    const effect = item.effect
    // principals / actions 缺失会退化成 match-all（对所有人、所有动作放行），
    // 与「拒绝优先、默认拒绝」的铁律相反，一律 fail-closed 报错。
    const principals = asArray(item.principals)
    if (!principals.length) throw new PolicyError('规则 ' + id + ' 缺少 principals')
    const actions = asArray(item.actions)
    if (!actions.length) throw new PolicyError('规则 ' + id + ' 缺少 actions')
    const rule: PolicyRule = {
      id,
      effect,
      principals,
      actions,
    }
    const resources = asArray(item.resources)
    if (resources.length) rule.resources = resources
    const conditions = (item.conditions ?? undefined) as Record<string, unknown> | undefined
    if (conditions && typeof conditions === 'object') {
      const cls = asArray(conditions.classification) as Classification[]
      const sc = asArray(conditions.scope)
      rule.conditions = {}
      if (cls.length) rule.conditions.classification = cls
      if (sc.length) rule.conditions.scope = sc
    }
    return rule
  })

  return { version, principals, rules }
}

export function ruleMatchesPrincipal(rule: PolicyRule, principal: Principal): boolean {
  // 空 principals 视为不匹配：构造不出「这条规则对谁生效」时必须拒绝，而不是放行所有人
  if (!rule.principals || rule.principals.length === 0) return false
  return rule.principals.some((entry) => {
    if (entry === '*') return true
    if (entry === principal.id) return true
    if (entry.startsWith('role:')) return principal.roles.includes(entry.slice(5))
    return false
  })
}

export function ruleMatchesAction(rule: PolicyRule, action: string): boolean {
  // 空 actions 视为不匹配：同上，fail-closed
  if (!rule.actions || rule.actions.length === 0) return false
  return rule.actions.includes('*') || rule.actions.includes(action)
}

/** 单个资源面是否命中目标。self 表示主体自己的作用域（用户读自己的空间） */
export function facetMatches(
  entry: string,
  target: PolicyTarget,
  principal?: Principal,
  /**
   * 调用方声明的会话作用域键（如 session:session-abc）。
   * 给了它，「scope:session:*」只认这一场会话；不给就是旧行为（放行整个会话层）。
   */
  sessionScope?: string | null,
): boolean {
  if (entry === '*') return true
  if (entry === 'self') {
    if (!principal || !target.scope) return false
    return target.scope === principal.id
  }
  const sep = entry.indexOf(':')
  if (sep < 0) return false
  const kind = entry.slice(0, sep)
  const value = entry.slice(sep + 1)
  switch (kind) {
    case 'scope':
      // scope:project:* / scope:project:locomo-* 前缀通配（只允许尾部 *）
      if (value.endsWith('*')) {
        // 会话层：调用方声明了自己是哪一场，就只认这一场。
        // 不声明时退化成整个 session: 前缀 —— 同一主体的所有会话互相可见。
        if (value === 'session:*' && sessionScope) return target.scope === sessionScope
        return (target.scope ?? '').startsWith(value.slice(0, -1))
      }
      return target.scope === value
    case 'classification':
      return target.classification === value
    case 'owner':
      // owner:self = 条目属主就是当前主体。
      // 这是个动态面：会话层这类「每个主体一套作用域键」的场景，
      // 不然得给每个主体写一条规则。
      if (value === 'self') return Boolean(principal) && target.owner === principal!.id
      return target.owner === value
    default:
      return false
  }
}

/** 规则里的资源面必须全部命中目标（合取） */
export function ruleMatchesTarget(
  rule: PolicyRule,
  target: PolicyTarget,
  principal?: Principal,
  sessionScope?: string | null,
): boolean {
  if (!rule.resources || rule.resources.length === 0) return true
  return rule.resources.every((entry) => facetMatches(entry, target, principal, sessionScope))
}

/**
 * 条件里引用了目标没有的属性时不做判定：写入时还没有密级，
 * 召回时每条事实都有密级，条件照常生效。
 */
export function ruleMatchesConditions(rule: PolicyRule, target: PolicyTarget): boolean {
  const conditions = rule.conditions
  if (!conditions) return true
  if (conditions.classification && target.classification != null) {
    if (!conditions.classification.includes(target.classification as Classification)) return false
  }
  if (conditions.scope && target.scope != null) {
    if (!conditions.scope.includes(target.scope)) return false
  }
  return true
}

export function ruleMatches(
  rule: PolicyRule,
  principal: Principal,
  action: string,
  target: PolicyTarget,
  sessionScope?: string | null,
): boolean {
  return (
    ruleMatchesPrincipal(rule, principal) &&
    ruleMatchesAction(rule, action) &&
    ruleMatchesTarget(rule, target, principal, sessionScope) &&
    ruleMatchesConditions(rule, target)
  )
}

/**
 * 判定：拒绝优先、命中即停。
 * 先扫 deny 规则，命中即拒；再扫 allow 规则，命中即放行；都不命中则默认拒绝。
 */
export function evaluate(
  policy: Policy,
  principal: Principal,
  action: string,
  target: PolicyTarget,
  sessionScope?: string | null,
): Decision {
  for (const rule of policy.rules) {
    if (rule.effect !== 'deny') continue
    if (ruleMatches(rule, principal, action, target, sessionScope)) {
      return {
        effect: 'deny',
        ruleId: rule.id,
        reason: 'deny_rule_matched',
        matchedScope: target.scope ?? null,
        matchedClassification: target.classification ?? null,
      }
    }
  }
  for (const rule of policy.rules) {
    if (rule.effect !== 'allow') continue
    if (ruleMatches(rule, principal, action, target, sessionScope)) {
      return {
        effect: 'allow',
        ruleId: rule.id,
        reason: 'allow_rule_matched',
        matchedScope: target.scope ?? null,
        matchedClassification: target.classification ?? null,
      }
    }
  }
  return {
    effect: 'deny',
    ruleId: null,
    reason: 'no_matching_rule',
    matchedScope: target.scope ?? null,
    matchedClassification: target.classification ?? null,
  }
}

export interface ScopePermissions {
  /** scope key -> 允许的密级集合 */
  scopes: Map<string, Set<Classification>>
  /** scope 前缀（不含尾部 *）-> 允许的密级集合 */
  scopePrefixes: Map<string, Set<Classification>>
  /** 对所有作用域生效的密级限制 */
  wildcard: Set<Classification> | null
  deniedScopes: Set<string>
  deniedPrefixes: Set<string>
  deniedClassifications: Set<Classification>
  /** 命中全量拒绝规则 */
  denyAll: boolean
}

/**
 * 由策略推导主体的可读范围：每个作用域放行哪些密级。
 * 这份结果是服务端生成的作用域谓词，客户端传什么都要收敛到这里。
 */
export function computeScopePermissions(
  policy: Policy,
  principal: Principal,
  action: string = 'recall',
  /**
   * 调用方声明的会话作用域键。给了它，会话层（scope:session:*）就只放行这一场，
   * 不再是「同一主体的所有会话都可见」。这是收窄，不是放宽：
   * 不声明就退回旧行为，所以旧客户端不受影响。
   */
  sessionScope?: string | null,
): ScopePermissions {
  const scopes = new Map<string, Set<Classification>>()
  const scopePrefixes = new Map<string, Set<Classification>>()
  const deniedScopes = new Set<string>()
  const deniedPrefixes = new Set<string>()
  const deniedClassifications = new Set<Classification>()
  const wildcard = new Set<Classification>()
  let wildcardUsed = false
  let denyAll = false

  const addScope = (key: string, classes: Classification[]) => {
    let set = scopes.get(key)
    if (!set) {
      set = new Set()
      scopes.set(key, set)
    }
    for (const c of classes) set.add(c)
  }
  const addPrefix = (prefix: string, classes: Classification[]) => {
    let set = scopePrefixes.get(prefix)
    if (!set) {
      set = new Set()
      scopePrefixes.set(prefix, set)
    }
    for (const c of classes) set.add(c)
  }
  const addWildcard = (classes: Classification[]) => {
    wildcardUsed = true
    for (const c of classes) wildcard.add(c)
  }

  for (const rule of policy.rules) {
    if (rule.effect !== 'allow') continue
    if (!ruleMatchesPrincipal(rule, principal) || !ruleMatchesAction(rule, action)) continue
    const classes = rule.conditions?.classification ?? ALL_CLASSIFICATIONS
    const resources = rule.resources ?? []
    if (resources.length === 0) {
      addWildcard(classes)
      continue
    }
    // owner 面是逐条属性，SQL 谓词表达不了：
    // - 同时有 scope/密级面时，scope 部分照常进 SQL（作为超集候选），
    //   owner 部分交给逐条复核精确判定（SQL 过滤是超集，复核才是精确的）；
    // - 只有 owner 面时，SQL 必须先放行全部密级，
    //   否则条目在候选集阶段就被挡掉，永远走不到逐条复核。
    let ownerFacet = false
    let otherFacet = false
    for (const entry of resources) {
      if (entry === '*') {
        addWildcard(classes)
        otherFacet = true
        continue
      }
      const sep = entry.indexOf(':')
      const kind = sep < 0 ? '' : entry.slice(0, sep)
      const value = sep < 0 ? '' : entry.slice(sep + 1)
      if (entry === 'self') {
        if (principal.kind === 'user') addScope(principal.id, classes)
        otherFacet = true
      } else if (kind === 'scope') {
        if (value === '*') addWildcard(classes)
        else if (value === 'session:*' && sessionScope) {
          // 调用方声明了自己是哪一场会话：只放行这一场，不放行整个 session: 前缀
          addScope(sessionScope, classes)
        } else if (value.endsWith('*')) addPrefix(value.slice(0, -1), classes)
        else addScope(value, classes)
        otherFacet = true
      } else if (kind === 'classification') {
        addWildcard([value as Classification])
        otherFacet = true
      } else if (kind === 'owner') {
        ownerFacet = true
      }
    }
    if (ownerFacet && !otherFacet) addWildcard(classes)
  }

  for (const rule of policy.rules) {
    if (rule.effect !== 'deny') continue
    if (!ruleMatchesPrincipal(rule, principal) || !ruleMatchesAction(rule, action)) continue
    const resources = rule.resources ?? []
    if (resources.length === 0) {
      denyAll = true
      continue
    }
    // 带 owner 面的 deny 规则不能拆开落到 SQL 谓词上：
    // 「scope 命中 AND 属主是我」拆成「scope 命中」会把别人的条目也拒掉（过度拒绝）。
    // 这类规则整条留给逐条复核。
    if (resources.some((entry) => entry.startsWith('owner:'))) continue
    for (const entry of resources) {
      if (entry === '*') {
        scopes.clear()
        wildcard.clear()
        wildcardUsed = false
        denyAll = true
        continue
      }
      const sep = entry.indexOf(':')
      const kind = sep < 0 ? '' : entry.slice(0, sep)
      const value = sep < 0 ? '' : entry.slice(sep + 1)
      if (entry === 'self') {
        if (principal.kind === 'user') {
          deniedScopes.add(principal.id)
          scopes.delete(principal.id)
        }
      } else if (kind === 'scope') {
        if (value === '*') {
          scopes.clear()
          scopePrefixes.clear()
          wildcard.clear()
          wildcardUsed = false
          denyAll = true
        } else if (value === 'session:*' && sessionScope) {
          // 与 allow 侧对称：声明了会话就只拒这一场
          deniedScopes.add(sessionScope)
          scopes.delete(sessionScope)
        } else if (value.endsWith('*')) {
          const prefix = value.slice(0, -1)
          deniedPrefixes.add(prefix)
          for (const key of [...scopes.keys()]) {
            if (key.startsWith(prefix)) scopes.delete(key)
          }
          for (const key of [...scopePrefixes.keys()]) {
            if (key.startsWith(prefix)) scopePrefixes.delete(key)
          }
        } else {
          deniedScopes.add(value)
          scopes.delete(value)
        }
      } else if (kind === 'classification') {
        deniedClassifications.add(value as Classification)
        if (wildcardUsed) wildcard.delete(value as Classification)
        for (const set of scopes.values()) set.delete(value as Classification)
      }
    }
  }

  return {
    scopes,
    scopePrefixes,
    wildcard: wildcardUsed ? wildcard : null,
    deniedScopes,
    deniedPrefixes,
    deniedClassifications,
    denyAll,
  }
}

/** 主体可写的作用域（用于 memory_whoami） */
export function writableScopes(policy: Policy, principal: Principal): string[] {
  const perms = computeScopePermissions(policy, principal, 'write')
  return [...perms.scopes.keys()].filter((key) => (perms.scopes.get(key)?.size ?? 0) > 0)
}
