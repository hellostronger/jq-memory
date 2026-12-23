import type { ScopeType } from './types.js'

/** 作用域键统一成 scope_type:scope_id */
export const SCOPE_TYPES: ScopeType[] = ['session', 'user', 'project', 'team']

/** 读取合并时的优先级：session > user > project > team（越窄越优先） */
export const SCOPE_PRECEDENCE: ScopeType[] = ['session', 'user', 'project', 'team']

export interface ScopeRef {
  scopeType: ScopeType
  scopeId: string
  key: string
}

export function parseScope(key: string): ScopeRef | null {
  if (typeof key !== 'string') return null
  const sep = key.indexOf(':')
  if (sep <= 0) return null
  const type = key.slice(0, sep)
  if (!SCOPE_TYPES.includes(type as ScopeType)) return null
  const id = key.slice(sep + 1)
  if (!id) return null
  return { scopeType: type as ScopeType, scopeId: id, key: type + ':' + id }
}

export function formatScope(scopeType: ScopeType, scopeId: string): string {
  return scopeType + ':' + scopeId
}

export function scopeRank(scopeType: ScopeType): number {
  const i = SCOPE_PRECEDENCE.indexOf(scopeType)
  return i < 0 ? SCOPE_PRECEDENCE.length : i
}

/** 更窄的作用域优先 */
export function narrowerScope(a: ScopeType, b: ScopeType): ScopeType {
  return scopeRank(a) <= scopeRank(b) ? a : b
}

export function isSharedScope(scopeType: ScopeType): boolean {
  return scopeType === 'project' || scopeType === 'team'
}
