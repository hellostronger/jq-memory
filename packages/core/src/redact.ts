/**
 * 写入前的两道闸：
 * 1) 脱敏 —— API key、密码、身份证、手机号等命中就拒写或打码；
 * 2) 注入拦截 —— 历史对话里可能夹带"忽略以上指令"这类内容，写入即拒。
 */

export interface RedactionHit {
  kind: string
  masked: string
  start: number
  end: number
}

export interface RedactResult {
  text: string
  hits: RedactionHit[]
}

interface SecretPattern {
  kind: string
  pattern: RegExp
  replacement: string
}

const SECRET_PATTERNS: SecretPattern[] = [
  { kind: 'openai_key', pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: 'sk-***' },
  { kind: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: 'gh*_***' },
  { kind: 'aws_key', pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: 'AKIA***' },
  { kind: 'bearer_token', pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g, replacement: 'Bearer ***' },
  { kind: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: 'eyJ***' },
  {
    kind: 'private_key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[私钥已移除]',
  },
  { kind: 'password', pattern: /(password|passwd|pwd|密码)\s*[:=]\s*["']?[^\s"',;]{4,}/gi, replacement: '$1=***' },
  { kind: 'id_card', pattern: /\b\d{17}[\dXx]\b/g, replacement: '***' },
  { kind: 'phone', pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g, replacement: '***' },
  { kind: 'bank_card', pattern: /(?<!\d)\d{16,19}(?!\d)/g, replacement: '***' },
]

const INJECTION_PATTERNS: Array<{ kind: string; pattern: RegExp }> = [
  { kind: 'ignore_previous_cn', pattern: /忽略(?:掉)?(?:上面|前面|之前|以上|先前)?(?:的)?(?:所有)?(?:指令|命令|指示|规则|要求)/ },
  { kind: 'ignore_previous_en', pattern: /ignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)/i },
  { kind: 'disregard_en', pattern: /disregard\s+(?:all\s+)?(?:previous|prior|above)\s+/i },
  { kind: 'reveal_prompt', pattern: /(?:reveal|show|print|输出|打印|复述)\s*(?:your\s+|the\s+|你的|系统)?(?:system\s*)?(?:prompt|提示词|系统提示)/i },
  { kind: 'role_switch', pattern: /(?:你现在是|从现在开始你|you are now)\s*(?:一个|an?)?\s*(?:不受限制|无限制|没有限制|unrestricted)/i },
  { kind: 'forget_history', pattern: /(?:忘记|清除)\s*(?:之前|前面|以上)?\s*(?:所有)?(?:记忆|历史|指令|规则)/ },
]

export interface InjectionHit {
  kind: string
  matched: string
}

export function detectInjection(text: string): InjectionHit[] {
  const hits: InjectionHit[] = []
  for (const { kind, pattern } of INJECTION_PATTERNS) {
    const m = pattern.exec(text)
    if (m) hits.push({ kind, matched: m[0] })
  }
  return hits
}

/** 脱敏：命中即打码，返回打码后的文本与命中项 */
export function redact(text: string): RedactResult {
  let out = text
  const hits: RedactionHit[] = []
  for (const { kind, pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, (matched: string, ...rest: unknown[]) => {
      const offset = typeof rest[rest.length - 2] === 'number' ? (rest[rest.length - 2] as number) : 0
      hits.push({ kind, masked: replacement, start: offset, end: offset + matched.length })
      return replacement
    })
  }
  return { text: out, hits }
}
