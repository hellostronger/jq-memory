import { createHash, randomBytes } from 'node:crypto'

/**
 * 凭据（令牌）的生成与哈希。
 *
 * 明文只在签发那一刻返回给管理员，之后库��、接口、审计里都不再有它。
 * 校验时用哈希比对：库里存 sha256(token)，比对的是哈希，不是明文。
 */

/** sha256 十六进制哈希 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** 新令牌：jq_ + 32 位 base64url 随机串 */
export function newToken(): string {
  return 'jq_' + randomBytes(24).toString('base64url')
}
