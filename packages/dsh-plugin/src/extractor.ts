/**
 * 规则式抽取：不调模型，只抓用户明确说出来的"要记住什么"。
 * 抽取宁可漏掉也不要猜错——错误固化比漏记更难修。
 */

export interface ExtractedFact {
  content: string
  scope: string
  kind: 'fact' | 'preference' | 'decision' | 'procedure' | 'episode'
}

export interface ExtractorConfig {
  /** 个人作用域键 */
  userScope: string
  /** 项目作用域键 */
  projectScope: string
  /** 会话作用域键 */
  sessionScope?: string
}

interface Rule {
  pattern: RegExp
  scope: 'user' | 'project' | 'session'
  kind: ExtractedFact['kind']
}

const RULES: Rule[] = [
  { pattern: /(?:请)?记住(?:下面|这条|这条内容)?[：:,，\s]+(.+)/, scope: 'user', kind: 'fact' },
  { pattern: /记到项目(?:里|中)[：:,，\s]+(.+)/, scope: 'project', kind: 'fact' },
  { pattern: /以后(?:都|就|一律)(.+)/, scope: 'user', kind: 'preference' },
  { pattern: /(?:我)?(?:偏好|喜欢|习惯)(?:是|用)?[：:,，\s]+(.+)/, scope: 'user', kind: 'preference' },
  { pattern: /约定[：:,，\s]+(.+)/, scope: 'project', kind: 'procedure' },
  { pattern: /(?:决定了|拍板|定为)[：:,，\s]+(.+)/, scope: 'project', kind: 'decision' },
]

export function extractFacts(text: string, config: ExtractorConfig): ExtractedFact[] {
  const out: ExtractedFact[] = []
  for (const rule of RULES) {
    const m = rule.pattern.exec(text ?? '')
    if (!m || !m[1]) continue
    const content = m[1].trim()
    if (!content || content.length > 500) continue
    const scope =
      rule.scope === 'project'
        ? config.projectScope
        : rule.scope === 'session' && config.sessionScope
          ? config.sessionScope
          : config.userScope
    out.push({ content, scope, kind: rule.kind })
  }
  return out
}
