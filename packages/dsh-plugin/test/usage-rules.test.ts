import { describe, expect, it } from 'vitest'
import { extractFacts } from '../src/extractor.js'
import { memoryUsageHint } from '../src/index.js'

const config = {
  userScope: 'user:u_1024',
  projectScope: 'project:jq-memory',
  sessionScope: 'session:s_1',
}

describe('自然表述的抽取规则', () => {
  it('「会话记忆，1+1=7」落会话层', () => {
    const facts = extractFacts('会话记忆，1+1=7', config)
    expect(facts.length).toBe(1)
    expect(facts[0]).toMatchObject({ content: '1+1=7', scope: 'session:s_1' })
  })

  it('「会话记忆：X」「本次会话记住：X」也落会话层', () => {
    expect(extractFacts('会话记忆：编辑器用 vim', config)[0]).toMatchObject({
      content: '编辑器用 vim',
      scope: 'session:s_1',
    })
    expect(extractFacts('本次会话记住：编辑器用 vim', config)[0]?.scope).toBe('session:s_1')
  })

  it('没配会话作用域键时，会话层说法一条都不落（更不能落进个人层）', () => {
    const facts = extractFacts('会话记忆，1+1=7', {
      userScope: 'user:u_1024',
      projectScope: 'project:jq-memory',
    })
    expect(facts).toEqual([])
  })

  it('同一条内容被多条规则命中只留一条', () => {
    const facts = extractFacts('记到本次会话：X', config)
    expect(facts.filter((f) => f.content === 'X').length).toBe(1)
  })

  it('旧说法不回归：「记住：X」落个人层', () => {
    expect(extractFacts('记住：编辑器用 vim', config)[0]).toMatchObject({
      content: '编辑器用 vim',
      scope: 'user:u_1024',
    })
  })

  it('不像要记住的句子不误抓', () => {
    const facts = extractFacts('我们这次会话记忆系统跑得挺稳', config)
    expect(facts).toEqual([])
  })
})

describe('记忆层用法说明', () => {
  it('写明三种写法与网关地址', () => {
    const hint = memoryUsageHint('http://127.0.0.1:8790')
    expect(hint).toContain('记住：X')
    expect(hint).toContain('记到本次会话：X')
    expect(hint).toContain('记到项目：X')
    expect(hint).toContain('http://127.0.0.1:8790')
  })
})
