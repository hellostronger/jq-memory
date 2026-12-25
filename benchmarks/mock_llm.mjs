#!/usr/bin/env node
/** 临时 mock：假装自己是 OpenAI 兼容端点，用来验证端到端管道的接线。
 *  reader 调用回 "Mock answer"，judge 调用回 "yes"。 */
import { createServer } from 'node:http'

let readerCalls = 0
let judgeCalls = 0

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let prompt = ''
    try {
      const parsed = JSON.parse(body)
      prompt = (parsed.messages ?? []).map((m) => m.content).join('\n')
    } catch {}
    const isJudge = /Is the model response correct\? Answer yes or no only\./.test(prompt)
    if (isJudge) judgeCalls++
    else readerCalls++
    const content = isJudge ? 'yes' : 'Mock answer'
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'mock',
        model: 'mock',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      }),
    )
  })
})

server.listen(8799, '127.0.0.1', () => {
  process.stdout.write('[mock-llm] listening on http://127.0.0.1:8799/v1\n')
})
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => {
  process.stdout.write('[mock-llm] reader=' + readerCalls + ' judge=' + judgeCalls + '\n')
  process.exit(0)
})