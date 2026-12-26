import type { Policy, Principal } from './types.js'

export interface TokenBinding {
  principal: string
  tenant?: string
}

export interface AuthConfig {
  /** token -> 主体 */
  tokens: Record<string, TokenBinding>
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthError'
  }
}

/**
 * 解析 auth.yaml：token 到主体的绑定。
 * token 只出现在服务端配置里，永远不进请求体。
 */
export function parseAuthConfig(input: unknown): AuthConfig {
  if (!input || typeof input !== 'object') throw new AuthError('auth 配置必须是对象')
  const doc = input as Record<string, unknown>
  const raw = (doc.tokens ?? {}) as Record<string, unknown>
  const tokens: Record<string, TokenBinding> = {}
  for (const [token, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      tokens[token] = { principal: value }
    } else if (value && typeof value === 'object') {
      const item = value as Record<string, unknown>
      if (typeof item.principal !== 'string') {
        throw new AuthError('token ' + token + ' 缺少 principal')
      }
      tokens[token] = {
        principal: item.principal,
        ...(typeof item.tenant === 'string' ? { tenant: item.tenant } : {}),
      }
    }
  }
  return { tokens }
}

export function extractBearerToken(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  const raw = headers['authorization'] ?? headers['Authorization']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) return null
  const match = /^Bearer\s+(.+)$/i.exec(value.trim())
  return match ? match[1]!.trim() : null
}

/**
 * 主体解析：token -> 主体 ID -> policy 中的角色与类型。
 * 主体身份完全来自请求头，调用方无法在请求体里自称。
 */
export function resolvePrincipal(
  token: string | null,
  policy: Policy,
  auth: AuthConfig,
  /**
   * 可选的凭据台账查询（派发出来的令牌存在库里，不是 yaml 里的静态绑定）。
   * 查得到就用它当绑定；已吊销的凭据查不到，等价于没有这个令牌。
   */
  lookupCredential?: (token: string) => { principalId: string; tenant: string } | null,
): Principal | null {
  if (!token) return null
  let binding = auth.tokens[token]
  if (!binding && lookupCredential) {
    const found = lookupCredential(token)
    if (found) binding = { principal: found.principalId, tenant: found.tenant }
  }
  if (!binding) return null
  const declared = policy.principals.find((p) => p.id === binding.principal)
  const kind = declared?.kind ?? 'service'
  const roles = declared?.roles ?? []
  const tenant = binding.tenant ?? declared?.tenant ?? 'default'
  return { id: binding.principal, kind, roles, tenant }
}
